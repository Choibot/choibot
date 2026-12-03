// server/agents/headless/local.ts — the local transport (transport.ts): the console's own user
// runs a worker's program through holder.sh.
//
// Each worker runs in its own systemd user scope (<unitPrefix><id>.scope), in a new session
// (holder.sh), so a restart of the console does not end it. The worker's folder (mode 0700; the
// host makes it, as the folder of writer.lock):
//   <runDir>/<id>/    in.fifo, out.jsonl (out.1.jsonl: the last program's), gen, err.log, pid,
//                     exit, passed, env (holder.sh), writer.lock (the host's)
// The env file holds the program's environment (its secrets too): it lives from the write to the
// holder's read only. sweep() removes each env file that no live console holds.
// The FIFO fd is non-blocking: a worker that stopped reading never holds a thread of the console.
// out.jsonl is the program's stdout (an O_APPEND fd that the program holds: a rename does not move
// it). So it is not rotated during a run: each outTrimBytes that the host read, the disk blocks
// of the part that it read are freed (a punch-hole: the size and every offset stay, that part
// reads as NULs). At each start it moves to out.1.jsonl (a new generation).
import { execFile, execFileSync, spawn as spawnChild } from "node:child_process";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  BOOT_ID, CONSOLE_STOPS, SAFE_ID, atomicWrite, codeOf, processLives, sleep, warn,
  type Alive, type HolderTransport, type LaunchResult, type LaunchSpec, type Peeked,
} from "./transport.js";
import { testUnitTag } from "../../testseams.js";

const run = promisify(execFile);
export const HOLDER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "holder.sh");
export const DEFAULT_UNIT_PREFIX = "agent-headless-";
// The prefix of this console's local scopes: DEFAULT_UNIT_PREFIX; on a test instance with a unit
// tag (testseams.ts testUnitTag), agent-headless-<tag>-. Every local transport of the console takes
// it (headless/wiring.ts), so its launch, its stop of a stale unit and its kill name the same unit.
export function localUnitPrefix(env: Record<string, string | undefined> = process.env): string {
  const tag = testUnitTag(env);
  return tag === null ? DEFAULT_UNIT_PREFIX : `${DEFAULT_UNIT_PREFIX}${tag}-`;
}
// fallocate --punch-hole is fast; one that hangs (a stuck filesystem) is killed after this long.
const TRIM_TIMEOUT_MS = 2000;
const ERR_TAIL_BYTES = 64 << 10;

export type LocalOpts = {
  runDir: string;
  unitPrefix?: string;
  startTimeoutMs?: number;  // launch() waits this long for the program's pid (10 s)
  writeStallMs?: number;    // a write that makes no progress this long stops (60 s): the resend gives it again
  outTrimBytes?: number;    // the read part of out.jsonl is freed each time it grows by this much (64 MiB)
};

// The pid file of the holder: the program's pid, its start time and the boot id.
type Saved = { pid: number; start: string; boot: string };

export class LocalTransport implements HolderTransport {
  readonly kind = "local" as const;
  readonly unitPrefix: string;
  private runDir: string;
  private procs = new Map<string, { pid: number; start: string }>(); // id → the program of its last launch or attach
  private fds = new Map<string, number>();
  private gens = new Map<string, string>();
  private seen = new Map<string, { gen: string; ino: number }>();    // id → the out.jsonl of its last peek
  private trimmed = new Map<string, number>();                        // id → the end of the freed part of out.jsonl
  private noTrim = new Set<string>();                                 // ids whose trim failed in this out.jsonl
  private closed = false;                                             // close() ran

  constructor(private opts: LocalOpts) {
    this.unitPrefix = opts.unitPrefix ?? DEFAULT_UNIT_PREFIX;
    if (!/^[A-Za-z0-9_-]*$/.test(this.unitPrefix)) throw new Error(`bad unit prefix ${JSON.stringify(this.unitPrefix)}`);
    this.runDir = resolve(opts.runDir);
  }

  private paths(id: string) {
    if (!SAFE_ID.test(id)) throw new Error(`bad agent id ${JSON.stringify(id)}`);
    const run = join(this.runDir, id);
    return {
      run, fifo: join(run, "in.fifo"), out: join(run, "out.jsonl"), old: join(run, "out.1.jsonl"),
      gen: join(run, "gen"), err: join(run, "err.log"), env: join(run, "env"), pid: join(run, "pid"),
      exit: join(run, "exit"), passed: join(run, "passed"), lock: join(run, "writer.lock"),
    };
  }

  unit(id: string): string { return `${this.unitPrefix}${id}.scope`; }

  lockFile(id: string): string { return this.paths(id).lock; }

  known(id: string): boolean { return SAFE_ID.test(id) && existsSync(join(this.runDir, id)); }

  ids(): string[] {
    try {
      return readdirSync(this.runDir, { withFileTypes: true }).filter((d) => d.isDirectory() && SAFE_ID.test(d.name)).map((d) => d.name);
    } catch { return []; }
  }

  liveNow(id: string): boolean {
    const p = this.procs.get(id);
    return !!p && processLives(p.pid, p.start);
  }

  // holder: a pid file of this boot (its holder writes the exit code at the end; in another boot
  // no holder writes it: the program ended with the machine).
  async alive(id: string): Promise<Alive> {
    const p = this.savedPid(id);
    return { holder: !!p && p.boot === BOOT_ID, tool: !!p && running(p), started: !!p, gen: this.genNow(id), exit: exitOf(this.paths(id).exit) };
  }

  async attach(id: string): Promise<void> {
    const p = this.savedPid(id);
    if (!p) throw new Error("no pid file");
    this.openFifo(id);
    this.procs.set(id, { pid: p.pid, start: p.start });
  }

  detach(id: string): void {
    const fd = this.fds.get(id);
    this.fds.delete(id);
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }

  async drainBefore(id: string): Promise<void> {
    await makeFifo(this.paths(id).fifo);
    if (this.closed) throw new Error(CONSOLE_STOPS);
    this.openFifo(id);
  }

  async passed(id: string): Promise<Set<string>> {
    try { return new Set(readFileSync(this.paths(id).passed, "utf8").split("\n").filter(Boolean)); } catch { return new Set(); }
  }

  // A new generation, then the program in a new scope; it waits for the holder's pid file.
  async launch(s: LaunchSpec): Promise<LaunchResult> {
    if (s.claude) return { ok: false, why: "the one Claude sign-in starts Claude only through the helper", code: null };
    const id = s.id;
    const p = this.paths(id);
    this.procs.delete(id);
    this.rotate(id);
    for (const f of [p.pid, p.exit, p.passed, p.env]) rmSync(f, { force: true });
    this.drainFifo(id);      // frames that the last program did not read: the resend gives them again
    writeFileSync(p.env, envFile(s.env), { mode: 0o600, flag: "wx" });
    try {
      let ended = false;
      let spawnError = "";
      const errFd = openSync(p.err, "a", 0o600);
      try {
        const child = spawnChild(sysBin("systemd-run"), [
          "--user", "--scope", "--quiet", "--collect", `--unit=${this.unit(id)}`, "-p", "TimeoutStopSec=10", "--",
          sysBin("setsid"), sysBin("bash"), "-p", HOLDER_SCRIPT, p.run, s.command, ...s.args,
        ], { cwd: s.cwd, env: systemEnv(), stdio: ["ignore", "ignore", errFd] });
        child.on("exit", () => { ended = true; });
        child.on("error", (err) => { ended = true; spawnError = err.message; });
        child.unref();
      } finally { closeSync(errFd); }

      const deadline = Date.now() + (this.opts.startTimeoutMs ?? LAUNCH_START_MS);
      for (;;) {
        const saved = this.savedPid(id);
        if (saved) { this.procs.set(id, { pid: saved.pid, start: saved.start }); return { ok: true }; }
        if (ended || Date.now() > deadline) {
          await this.stopUnit(id);
          return { ok: false, why: spawnError || tailOf(p.err), code: null };
        }
        await sleep(20);
        // A close now: the env file goes (finally). A holder that read it writes its pid file and
        // the next console reattaches the program; one that did not read it ends.
        if (this.closed) throw new Error(CONSOLE_STOPS);
      }
    } finally {
      rmSync(p.env, { force: true }); // the holder read it before it wrote the pid file; on a fault: not read
    }
  }

  // cancelled: true when its wait ended (the write then stops before its next byte).
  async write(id: string, buf: Buffer, cancelled?: () => boolean): Promise<void> {
    const stall = this.opts.writeStallMs ?? 60_000;
    let done = 0;
    let last = Date.now();
    while (done < buf.length) {
      if (cancelled?.()) throw new Error("its wait ended"); // a cut frame: the relay drops it
      const fd = this.fds.get(id);
      if (fd === undefined) throw new Error("the FIFO is closed");
      try {
        const n = writeSync(fd, buf, done, buf.length - done);
        done += n;
        if (n > 0) last = Date.now();
      } catch (err) {
        if (codeOf(err) !== "EAGAIN") throw err;
        if (!this.liveNow(id)) throw new Error("the program ended");
        if (Date.now() - last > stall) throw new Error(`the worker read no input for ${stall} ms`);
        await sleep(5); // the FIFO is full: the relay reads it
      }
    }
  }

  // Another generation, another file (inode) or a shorter file than the offset: from 0.
  peek(id: string, gen: string | null, off: number, max: number, ino?: number): Peeked | null {
    const p = this.paths(id);
    let st: { size: number; ino: number };
    try { st = statSync(p.out); } catch { return null; }
    const now = this.genNow(id);
    let from = off;
    if (gen !== now || ino !== st.ino || st.size < off) {
      from = 0;
      this.trimmed.delete(id);
      this.noTrim.delete(id);
    }
    this.seen.set(id, { gen: now, ino: st.ino });
    const len = Math.min(st.size - from, max);
    return { gen: now, from, size: st.size, buf: len > 0 ? readAt(p.out, from, len) : Buffer.alloc(0), ino: st.ino };
  }

  // Frees the disk blocks of out.jsonl before the read place, each outTrimBytes (the header says
  // why not a rotation). The last "\n" before the place stays: a read from 0 (its place lost)
  // skips the NULs of the freed part (the host's read) and goes on at that "\n". A failed trim is
  // not tried again in this out.jsonl (a new one comes at the next start).
  consumed(id: string, gen: string, off: number): void {
    const s = this.seen.get(id);
    if (!s || s.gen !== gen) return;
    const every = this.opts.outTrimBytes ?? 64 << 20;
    const end = off - 1;
    if (this.noTrim.has(id) || end - (this.trimmed.get(id) ?? 0) < every) return;
    const file = this.paths(id).out;
    try {
      if (statSync(file).ino !== s.ino) return;
      execFileSync(sysBin("fallocate"), ["--punch-hole", "--offset", "0", "--length", String(end), file], {
        env: systemEnv(), stdio: "ignore", timeout: TRIM_TIMEOUT_MS, killSignal: "SIGKILL",
      });
      this.trimmed.set(id, end);
    } catch (err) {
      this.noTrim.add(id);
      warn(id, "the trim of out.jsonl (fallocate --punch-hole) failed; this out.jsonl grows until the next start", err);
    }
  }

  genNow(id: string): string {
    let g = this.gens.get(id);
    if (g === undefined) {
      try { g = readFileSync(this.paths(id).gen, "utf8").trim(); } catch { g = ""; }
      this.gens.set(id, g);
    }
    return g;
  }

  async exitCode(id: string): Promise<number | null> { return exitCodeOf(this.paths(id).exit); }

  // Its pid file goes: a later look (also in a later boot) does not report the end again.
  taken(id: string): void {
    this.procs.delete(id);
    rmSync(this.paths(id).pid, { force: true });
  }

  // "" for a bad id or no err.log (no folder or no file yet). Any other failure of the read rejects.
  async errTail(id: string): Promise<string> {
    if (!SAFE_ID.test(id)) return "";
    try {
      const file = this.paths(id).err;
      const size = statSync(file).size;
      const from = Math.max(0, size - ERR_TAIL_BYTES);
      return readAt(file, from, size - from).toString("utf8");
    } catch (err) {
      if (codeOf(err) === "ENOENT") return "";
      throw err;
    }
  }

  async stop(id: string): Promise<void> { await this.stopUnit(id); }

  async purge(id: string): Promise<void> {
    const p = this.paths(id);
    this.detach(id);
    for (const m of [this.procs, this.gens, this.seen, this.trimmed]) m.delete(id);
    this.noTrim.delete(id);
    rmSync(p.run, { recursive: true, force: true });
  }

  // An env file that a console left (it stopped during a start) goes, under the worker's lock. One
  // that a live console holds is in its start now: it stays.
  sweep(underLock: (id: string, f: () => void) => boolean): void {
    let ids: string[] = [];
    try { ids = readdirSync(this.runDir); } catch { return; }
    for (const id of ids) {
      if (!SAFE_ID.test(id)) continue;
      const env = this.paths(id).env;
      try {
        if (!existsSync(env)) continue;
        underLock(id, () => rmSync(env, { force: true }));
      } catch (err) { warn(id, "the sweep of a left env file", err); }
    }
  }

  close(): void {
    this.closed = true;
    for (const id of [...this.fds.keys()]) this.detach(id);
  }

  // A new out.jsonl and a new generation for the next program. The last program's lines stay in
  // out.1.jsonl (for a person who looks). (Public for the tests; launch() runs it.)
  rotate(id: string): void {
    const p = this.paths(id);
    try { renameSync(p.out, p.old); } catch (err) { if (codeOf(err) !== "ENOENT") throw err; }
    const gen = randomUUID();
    this.trimmed.delete(id);
    this.noTrim.delete(id); // a new out.jsonl: the trim is tried again
    this.seen.delete(id);
    atomicWrite(p.gen, `${gen}\n`);
    this.gens.set(id, gen);
  }

  // The console's own read-write fd on the FIFO: the open never waits, and the FIFO keeps its
  // bytes while the console holds it (it drops them when its last fd closes).
  private openFifo(id: string): void {
    if (this.fds.has(id)) return;
    const fd = openSync(this.paths(id).fifo, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFIFO()) throw new Error("in.fifo is not a FIFO");
    } catch (err) { closeSync(fd); throw err; }
    this.fds.set(id, fd);
  }

  private drainFifo(id: string): void {
    const fd = this.fds.get(id);
    if (fd === undefined) return;
    const buf = Buffer.alloc(65536);
    for (;;) {
      try { if (readSync(fd, buf, 0, buf.length, null) <= 0) return; } catch { return; }
    }
  }

  private savedPid(id: string): Saved | null {
    try {
      const [pid, start, boot] = readFileSync(this.paths(id).pid, "utf8").trim().split(" ");
      const n = Number(pid);
      return Number.isInteger(n) && n > 0 && start ? { pid: n, start, boot: boot ?? "" } : null;
    } catch { return null; }
  }

  private async stopUnit(id: string): Promise<void> {
    if (!SAFE_ID.test(id)) return;
    try {
      await run(sysBin("systemctl"), ["--user", "stop", this.unit(id)], { env: systemEnv() });
    } catch { /* not loaded */ }
  }
}

// The program of a pid file runs (in this boot).
const running = (p: Saved) => p.boot === BOOT_ID && processLives(p.pid, p.start);

function envFile(env: Record<string, string | undefined>): string {
  return Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}\0`).join("");
}

async function makeFifo(file: string): Promise<void> {
  try {
    if (lstatSync(file).isFIFO()) return;
    rmSync(file, { force: true }); // a file or a link in its place
  } catch (err) { if (codeOf(err) !== "ENOENT") throw err; }
  await run(sysBin("mkfifo"), ["-m", "600", file], { env: systemEnv() });
}

// A system program by its absolute path: never one that the PATH of the console finds first.
export function sysBin(name: string): string {
  for (const d of ["/usr/bin", "/bin"]) if (existsSync(`${d}/${name}`)) return `${d}/${name}`;
  throw new Error(`no ${name} in /usr/bin or /bin`);
}

// The probe of basic protection: can this console start a systemd user scope? setupHeadless runs it
// at boot (with a switch on) before it makes the local transport; Settings runs it before it turns
// the switches on (settings/noterminal.ts). One real no-op scope with the same binaries and env as
// a launch: `systemd-run --user --scope --quiet --collect -- /usr/bin/true`. No shell, no input.
// The time limit and the env are for tests; a launch's env (systemEnv) is the default. The time
// limit is a launch's (LAUNCH_START_MS), and a "no" is tried once more (a user manager that is slow
// at boot): the answer is the second try's.
export type ScopeProbe = { ok: true } | { ok: false; why: string };
export const LAUNCH_START_MS = 10_000;
const SCOPE_PROBE_MS = LAUNCH_START_MS;

export async function probeUserScope(o: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<ScopeProbe> {
  const timeoutMs = o.timeoutMs ?? SCOPE_PROBE_MS;
  const once = async (): Promise<ScopeProbe> => {
    try {
      await run(sysBin("systemd-run"), ["--user", "--scope", "--quiet", "--collect", "--", sysBin("true")], {
        env: (o.env as NodeJS.ProcessEnv | undefined) ?? systemEnv(), timeout: timeoutMs, killSignal: "SIGKILL",
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, why: probeWhy(err, timeoutMs) };
    }
  };
  return oneRetry(once, (p) => !p.ok);
}

// A first answer that `again` marks (a "no" of the probe, a caps with no answer) is tried once
// more; the answer is the second try's.
export async function oneRetry<T>(once: () => Promise<T>, again: (first: T) => boolean): Promise<T> {
  const first = await once();
  return again(first) ? once() : first;
}

// One short line for the console's log (never for the page): the time limit, else the first line of
// systemd-run's stderr, else the error's message.
function probeWhy(err: unknown, timeoutMs: number): string {
  const e = err as { killed?: boolean; signal?: string | null; stderr?: unknown; message?: unknown };
  if (e?.killed || e?.signal === "SIGKILL") return `no answer in ${timeoutMs % 1000 === 0 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`}`;
  const text = typeof e?.stderr === "string" && e.stderr.trim() ? e.stderr : typeof e?.message === "string" ? e.message : String(err);
  const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return (line || "systemd-run failed").slice(0, 200);
}

// The environment of systemd-run, systemctl and mkfifo: fixed. systemd-run --user finds the user
// manager by XDG_RUNTIME_DIR.
export function systemEnv(): NodeJS.ProcessEnv {
  const e: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`,
  };
  if (process.env.DBUS_SESSION_BUS_ADDRESS) e.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
  return e as NodeJS.ProcessEnv;
}

function exitCodeOf(file: string): number | null {
  try {
    const t = readFileSync(file, "utf8").trim();
    const n = Number(t);
    return t !== "" && Number.isInteger(n) ? n : null;
  } catch { return null; }
}

// The code in the exit file (the holder writes it at the end), and the time of the write.
function exitOf(file: string): Alive["exit"] {
  const code = exitCodeOf(file);
  if (code === null) return null;
  let at = 0;
  try { at = statSync(file).mtimeMs; } catch { /* gone */ }
  return { code, signal: null, at };
}

function readAt(file: string, pos: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  const fd = openSync(file, constants.O_RDONLY);
  try {
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, pos + got);
      if (n <= 0) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally { closeSync(fd); }
}

function tailOf(file: string): string {
  try { return readFileSync(file, "utf8").slice(-300).trim() || "(no error output)"; } catch { return "(no error output)"; }
}
