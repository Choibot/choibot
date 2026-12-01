// server/agents/headless/helper.ts — the helper transport: the root helper (deploy/choibot-agent-exec,
// its h-verbs) runs the holder of a headless worker as the agent account. The contract:
// .choibot/specs/piece-h-root-helper.md, sections 1 and 2. Each verb is one
// `sudo -n -u #<uid> <helper> <verb> …` call with a time limit; hspawn (and hspawn-claude, the one
// sign-in's start) runs in the worker's systemd user scope (the helper starts the holder in its caller's cgroup).
//   <stateDir>/<id>/  writer.lock (the host's), run.json (this transport's mark of the last launch)
// The output comes from one long `hstream <id> <gen|-> <off>` per id into a buffer that peek
// serves. Its bytes (and all hread output) come from files that the agent account controls: a bad
// header is a failed read (one log line, then a new stream), never a throw out of the host's tick;
// the host parses each line itself and skips what is not an event. After reconnectBytes (64 MiB)
// the stream is cut at a line end and a new one goes on at the host's read place (the helper frees
// the read part of out.jsonl at that offset).
// Env: hspawn and hspawn-claude get the keep keys of the program's env (sudoers env_keep) and what systemd-run
// needs; every other call gets an empty env. Frames are never logged; a refusal (exit 2) is logged
// with the helper's one stderr line.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { SUDO_ENV_KEEP, helperArgv, type AgentExec, type HelperVerb } from "../terminal.js";
import { sysBin, systemEnv } from "./local.js";
import { cleanLogLine } from "./host.js";
import { FRAME_ID } from "./stream.js";
import {
  CONSOLE_STOPS, SAFE_ID, atomicWrite, messageOf, ownDir, sleep,
  type Alive, type HolderTransport, type LaunchResult, type LaunchSpec, type Peeked,
} from "./transport.js";

export type HelperOpts = {
  exec: AgentExec; stateDir: string; unitPrefix: string; onData: (id: string) => void; log?: (l: string) => void;
  reconnectBytes?: number;  // a new stream after this many bytes of one (64 MiB), at a line end
  writeLimitMs?: number;    // the time limit of one hsend (35 s: above the helper's own 30 s)
  moreWaitMs?: number;      // the time limit of one more() of a drain (10 s)
  // Tests only (the product leaves it out: the real systemctl): the console's own `systemctl --user`
  // calls of a scope (stop, is-active), as a server answers when the agent uid's processes outlive
  // the console's stop ("deactivating", then "failed"). A test of one uid cannot make that.
  systemctl?: (args: string[]) => Promise<{ code: number | null; out: string; err: string }>;
};

// The helper's id: a letter or digit first (SAFE_ID also takes "_" and "-" first).
const HELPER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ID_WHY = "the helper takes only ids with a letter or digit first (A-Z a-z 0-9 _ -, up to 64)";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CALL_MS = 10_000;
const SPAWN_MS = 25_000;      // hspawn: its start lock (10 s) and its wait for the pid file (10 s)
const KILL_MS = 20_000;       // hkill: TERM, 5 s, KILL (int: 10 s more)
const WRITE_MS = 35_000;
const RECONNECT_BYTES = 64 << 20;
const HEADER_MAX = 4096;
const PAUSE_AT = 32 << 20;    // the buffer of one stream: its reads pause above this, go on below RESUME_AT
const RESUME_AT = 16 << 20;
const FORCE_EXTRA = 32 << 20; // no line end this long after reconnectBytes: the cut is there (above the host's 16 MiB line limit)
const PASSED_MAX = (1 << 20) + 4096;
const ERR_MAX = (64 << 10) + 4096;
const STDERR_MAX = 8192;
const MORE_WAIT_MS = 10_000;
const BACKOFF_MIN = 250;
const BACKOFF_MAX = 5000;
const NO_ENV = {} as NodeJS.ProcessEnv; // the helper's calls get no env of the console

type HAlive = Omit<Alive, "started">;
type Header = { gen: string | null; size: number; from: number };
type Mark = { gen: string | null; prev: string | null; taken: boolean };
type Ask = { gen: string; off: number };
type Call = { code: number | null; out: Buffer; err: string; why: string | null };
type CallOpts = { limitMs: number; env?: NodeJS.ProcessEnv; input?: Buffer; maxOut?: number; cancelled?: () => boolean; track?: boolean };

// One hstream. Its bytes [base, base + len) are in chunks; start: the header's from; mark: the
// file's size at the stream's start (a drain of a live program ends there).
type Conn = {
  ask: Ask;
  child: ChildProcess | null;
  head: Buffer;
  err: string;
  gen: string | null;
  start: number;
  mark: number;
  base: number;
  chunks: Buffer[];
  len: number;
  got: number;
  capped: boolean;            // cut at reconnectBytes: a new stream goes on at the read place
  reset: boolean;             // the gen that was asked, but not from the offset that was asked
  state: "connecting" | "following" | "checking" | "done" | "retry";
  retryAt: number;
  paused: boolean;
};
// What this console knows of one id. gen: undefined = not read yet. host: the host's read place.
type W = {
  live: boolean;
  gen: string | null | undefined;
  seen: number;
  host: Ask | null;
  conn: Conn | null;
  exit: { gen: string | null; code: number } | null;
  backoff: number;
  waiters: Array<() => void>;
};

export class HelperTransport implements HolderTransport {
  readonly kind = "helper" as const;
  private stateDir: string;
  private ws = new Map<string, W>();
  private kids = new Set<ChildProcess>();
  private closed = false;

  constructor(private o: HelperOpts) {
    // The helper sweeps a holder's cgroup only when its name ends in "headless-<id>.scope".
    // Its first character is a letter or digit (a "-" first reads as an option to systemctl).
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*headless-$/.test(o.unitPrefix)) throw new Error(`bad unit prefix ${JSON.stringify(o.unitPrefix)}: it must start with a letter or digit and end in "headless-"`);
    this.stateDir = resolve(o.stateDir);
  }

  unit(id: string): string { return `${this.o.unitPrefix}${id}.scope`; }

  lockFile(id: string): string {
    if (!SAFE_ID.test(id)) throw new Error(`bad agent id ${JSON.stringify(id)}`);
    return join(this.stateDir, id, "writer.lock");
  }

  known(id: string): boolean { return SAFE_ID.test(id) && existsSync(this.markFile(id)); }

  ids(): string[] {
    try { return readdirSync(this.stateDir).filter((id) => this.known(id)); } catch { return []; }
  }

  liveNow(id: string): boolean { return this.ws.get(id)?.live ?? false; }

  // started: a launch of this console's mark started a program (its gen, or a new gen after a
  // launch that a console left before it knew the gen) and its end was not taken yet.
  async alive(id: string): Promise<Alive> {
    if (!HELPER_ID.test(id)) return { holder: false, tool: false, started: false, gen: null, exit: null };
    const a = await this.readAlive(id);
    this.noteAlive(this.w(id), a);
    const m = this.marker(id);
    const started = !!m && !m.taken && a.gen !== null && (m.gen === a.gen || (m.gen === null && a.gen !== m.prev));
    return { ...a, started };
  }

  async attach(id: string): Promise<void> {
    if (!HELPER_ID.test(id)) throw new Error(ID_WHY);
    const w = this.w(id);
    w.live = true;
    if (w.conn && (w.conn.state === "done" || w.conn.gen === null)) this.drop(w);
  }

  detach(id: string): void {
    const w = this.ws.get(id);
    if (w) this.drop(w);
  }

  // The drain before a start reads a new stream from the host's place.
  async drainBefore(id: string): Promise<void> {
    if (this.closed) throw new Error(CONSOLE_STOPS);
    this.detach(id);
  }

  // Two failed reads reject: a start then fails (a resend of a passed command is worse).
  async passed(id: string): Promise<Set<string>> {
    if (!HELPER_ID.test(id)) return new Set();
    let why = "";
    for (let i = 0; i < 2; i++) {
      if (this.closed) throw new Error(CONSOLE_STOPS);
      const r = await this.call(this.h("hread", [id, "passed"]), { limitMs: CALL_MS, maxOut: PASSED_MAX });
      if (r.code === 0 && r.why === null) return new Set(r.out.toString("latin1").split("\n").filter((l) => FRAME_ID.test(l)));
      if (r.code === 2 && r.why === null) { this.refused(id, "hread passed", r.err); why = "the helper refused it"; break; }
      why = r.why ?? `exit ${r.code}`;
    }
    throw new Error(`hread passed failed: ${why}`);
  }

  // `hspawn-claude` for the one sign-in's launch (s.claude): its clone or "-", then Claude's args;
  // its exit 78 (no Claude sign-in, before any start) comes back as the code.
  async launch(s: LaunchSpec): Promise<LaunchResult> {
    const id = s.id;
    if (!HELPER_ID.test(id)) return { ok: false, why: ID_WHY, code: null };
    const verb = s.claude ? "hspawn-claude" : "hspawn";
    ownDir(join(this.stateDir, id));
    const w = this.w(id);
    const prev = (await this.readAlive(id).catch(() => null))?.gen ?? this.genNow(id);
    if (this.closed) throw new Error(CONSOLE_STOPS);
    const before = this.marker(id);
    this.mark(id, { gen: null, prev, taken: false }); // a console that stops in the start: the next one finds the program by its new gen
    this.drop(w);
    w.live = false;
    w.exit = null;
    w.seen = 0;
    w.host = null;
    const env: NodeJS.ProcessEnv = { ...systemEnv() };
    for (const k of SUDO_ENV_KEEP) if (s.env[k] !== undefined) env[k] = s.env[k];
    const argv = [
      sysBin("systemd-run"), "--user", "--scope", "--quiet", "--collect", `--unit=${this.unit(id)}`, "-p", "TimeoutStopSec=10", "--",
      ...this.h(verb, s.claude ? [id, s.cwd, s.claude.clone ?? "-", "--", ...s.args] : [id, s.cwd, "stream", "--", s.command, ...s.args]),
    ];
    const r = await this.call(argv, { limitMs: SPAWN_MS, env, track: false });
    if (this.closed) throw new Error(CONSOLE_STOPS);
    if (r.code === 0 && r.why === null) {
      let a: HAlive | null = null;
      for (let i = 0; i < 3 && !a?.gen; i++) {
        if (i > 0) await sleep(100);
        a = await this.readAlive(id, 1).catch(() => null);
      }
      if (this.closed) throw new Error(CONSOLE_STOPS);
      if (!a?.gen) {
        await this.stop(id);
        this.markTaken(id);
        return { ok: false, why: "the helper gave no state after the start", code: null };
      }
      w.gen = a.gen;
      try { this.mark(id, { gen: a.gen, prev, taken: false }); } catch (err) { this.say(id, `the run mark: ${messageOf(err)}`); }
      w.live = true;
      this.noteAlive(w, a);
      return { ok: true };
    }
    // Exit 4: the helper started nothing (a holder runs). The mark of the run before stays: when
    // that holder is this console's program, alive() still finds it and its end is still taken.
    if (r.code === 4 && r.why === null && before) {
      try { this.mark(id, before); } catch (err) { this.say(id, `the run mark: ${messageOf(err)}`); }
    } else this.markTaken(id);
    if (r.why !== null) await this.stop(id); // timed out: what it started goes
    let why: string;
    if (r.code === 2 && r.why === null) { this.refused(id, verb, r.err); why = `the helper refused it: ${lineOf(r.err)}`; }
    else if (r.code === 4) why = `another holder runs: ${lineOf(r.err)}`;
    else if (r.code === 5) why = clean(r.err) || "the holder did not start";
    else why = r.why ?? (lineOf(r.err) || `${verb} exited with code ${r.code}`);
    return { ok: false, why, code: r.code };
  }

  async write(id: string, frame: Buffer, cancelled?: () => boolean): Promise<void> {
    if (this.closed) throw new Error(CONSOLE_STOPS);
    if (cancelled?.()) throw new Error("its wait ended");
    if (!HELPER_ID.test(id)) throw new Error(ID_WHY);
    const r = await this.call(this.h("hsend", [id]), { limitMs: this.o.writeLimitMs ?? WRITE_MS, input: frame, cancelled });
    if (r.code === 0 && r.why === null) return;
    if (r.code === 3 && r.why === null) { await this.endWithNoHolder(id); throw new Error("the program ended"); }
    if (r.code === 2 && r.why === null) { this.refused(id, "hsend", r.err); throw new Error("the helper refused the frame"); }
    throw new Error(`hsend: ${r.why ?? (r.code === 5 ? "the write did not end in time" : `exit ${r.code}`)}`);
  }

  // The bytes of the stream from off (gen: the host's; another gen, or a stream that did not go
  // on at off: from the stream's start). null: nothing now (a new stream may be on its way).
  peek(id: string, gen: string | null, off: number, max: number, ino?: number): Peeked | null {
    if (!HELPER_ID.test(id) || this.closed) return null;
    const w = this.w(id);
    if (gen !== null && UUID.test(gen)) w.host = { gen, off };
    const c = w.conn;
    if (!c || (c.state === "retry" && Date.now() >= c.retryAt)) { this.connect(id, w, this.askOf(w)); return null; }
    if (c.state === "retry" || c.state === "connecting" || c.gen === null) return null;
    const end = c.base + c.len;
    let from = off;
    if (gen === c.gen && !c.reset) {
      if (off < c.base || off > end) { this.connect(id, w, { gen: c.gen, off }); return null; }
      if (off >= end) {
        w.seen = Math.max(w.seen, end);
        if (c.capped) this.connect(id, w, { gen: c.gen, off });
        else if (c.state === "done" && w.gen != null && w.gen !== c.gen) this.connect(id, w, { gen: "-", off: 0 });
        return null;
      }
      this.trim(c, off);
    } else {
      from = c.base;
      c.reset = false;
    }
    const to = Math.min(end, from + Math.max(0, max));
    const buf = this.slice(c, from, to);
    w.seen = Math.max(w.seen, to);
    this.resume(c);
    return { gen: c.gen, from, size: end, buf, ino };
  }

  // A drain read all that peek gave: true when more came; false at the end of what was there
  // (a live program: the file's size at the stream's start; an ended one: the stream's end).
  async more(id: string): Promise<boolean> {
    if (!HELPER_ID.test(id)) return false;
    const w = this.ws.get(id);
    const limit = this.o.moreWaitMs ?? MORE_WAIT_MS;
    const deadline = Date.now() + limit;
    while (w && !this.closed) {
      const left = deadline - Date.now();
      if (left <= 0) {
        this.say(id, `the stream gave no end in ${limit / 1000} s: the last lines of the run before may be missing`);
        return false;
      }
      const c = w.conn;
      if (!c) return false;
      if (c.state === "retry") {
        if (Date.now() >= c.retryAt) this.connect(id, w, this.askOf(w));
        else await this.wait(w, Math.min(c.retryAt - Date.now(), left));
        continue;
      }
      if (c.state === "connecting") { await this.wait(w, Math.min(100, left)); continue; }
      if (c.gen === null) return false;
      if (c.base + c.len > w.seen) return true;
      if (c.capped) { this.connect(id, w, this.askOf(w)); continue; }
      if (c.state === "done") {
        if (w.gen != null && w.gen !== c.gen) { this.connect(id, w, { gen: "-", off: 0 }); continue; }
        return false;
      }
      if (w.live && w.seen >= c.mark) return false;
      await this.wait(w, Math.min(100, left));
    }
    return false;
  }

  consumed(id: string, gen: string, off: number): void {
    const w = this.ws.get(id);
    if (!w || !UUID.test(gen)) return;
    w.host = { gen, off };
    if (w.conn && w.conn.gen === gen && !w.conn.reset) this.trim(w.conn, off);
  }

  genNow(id: string): string | null {
    const w = this.ws.get(id);
    if (w && w.gen !== undefined) return w.gen;
    return SAFE_ID.test(id) ? this.marker(id)?.gen ?? null : null;
  }

  async exitCode(id: string): Promise<number | null> {
    if (!HELPER_ID.test(id)) return null;
    const w = this.w(id);
    if (w.exit && w.gen !== undefined && w.exit.gen === w.gen) return w.exit.code;
    try {
      const a = await this.readAlive(id);
      this.noteAlive(w, a);
      return a.exit?.code ?? null;
    } catch { /* hread exit */ }
    const r = await this.call(this.h("hread", [id, "exit"]), { limitMs: CALL_MS, maxOut: 64 });
    const t = r.code === 0 && r.why === null ? (r.out.toString("latin1").split("\n")[0] ?? "").trim() : "";
    return /^\d{1,3}$/.test(t) && Number(t) <= 255 ? Number(t) : null;
  }

  taken(id: string): void {
    const w = this.ws.get(id);
    if (w) w.live = false;
    this.markTaken(id);
  }

  // "" for a bad id; hread gives no bytes (exit 0) for no file. A call that failed rejects: no end by
  // itself (time limit, output above the cap, no start) or an exit code other than 0.
  async errTail(id: string): Promise<string> {
    if (!HELPER_ID.test(id)) return "";
    const r = await this.call(this.h("hread", [id, "err"]), { limitMs: CALL_MS, maxOut: ERR_MAX });
    if (r.code === 0 && r.why === null) return r.out.toString("utf8");
    throw new Error(`hread err: ${r.why ?? `exit ${r.code}${r.err ? `: ${lineOf(r.err)}` : ""}`}`);
  }

  // hkill (the holder's session, the tool and the scope's processes of the agent account), then
  // the console's stop of the scope. Never rejects; a failure is logged. A failed hkill is no end:
  // the holder can run outside this console's scope, so only a fresh halive with no holder and no
  // tool ends the program here.
  async stop(id: string): Promise<void> {
    const killed = HELPER_ID.test(id) ? this.check(id, "hkill", await this.call(this.h("hkill", [id]), { limitMs: KILL_MS, track: false })) : true;
    if (SAFE_ID.test(id)) {
      const r = await this.userSystemctl(["stop", this.unit(id)], KILL_MS);
      // exit 5: the unit is not loaded (no scope, as before each start)
      if (r.why !== null || (r.code !== 0 && r.code !== 5)) this.say(id, `systemctl --user stop failed: ${r.why ?? `exit ${r.code}`}${r.err ? `: ${lineOf(r.err)}` : ""}`);
    }
    const w = this.ws.get(id);
    if (w && (killed || !(await this.runs(id)))) w.live = false;
  }

  // hsend found no holder. With no holder no message reaches the tool: the program ended. A tool
  // that lives on is stopped here (hkill sweeps it), so its stream ends and the host takes the end.
  private async endWithNoHolder(id: string): Promise<void> {
    const a = await this.readAlive(id).catch(() => null);
    if (a && !a.holder && !this.closed) await this.stop(id);
  }

  // A fresh halive: a holder or a tool lives (a read that fails: it may).
  private async runs(id: string): Promise<boolean> {
    try { const a = await this.readAlive(id); return a.holder || a.tool; } catch { return true; }
  }

  async purge(id: string): Promise<void> {
    this.detach(id);
    this.ws.delete(id);
    if (HELPER_ID.test(id)) {
      const r = await this.call(this.h("hkill", [id, "purge"]), { limitMs: KILL_MS, track: false });
      // An old helper (refused) with the scope gone: nothing runs; its session folder stays.
      const old = r.code === 2 && r.why === null && await this.scopeGone(id);
      if (!this.check(id, "hkill purge", r) && !old) throw new Error("the helper did not remove the session folder");
    }
    if (SAFE_ID.test(id)) rmSync(join(this.stateDir, id), { recursive: true, force: true });
  }

  sweep(): void { /* the helper removes its env file itself */ }

  // The console stops: its streams and calls end; the programs live on.
  close(): void {
    this.closed = true;
    for (const k of this.kids) try { k.kill("SIGTERM"); } catch { /* gone */ }
    this.kids.clear();
    for (const w of this.ws.values()) this.drop(w);
  }

  // ---- the stream ----

  private connect(id: string, w: W, ask: Ask): void {
    this.drop(w);
    const c: Conn = {
      ask, child: null, head: Buffer.alloc(0), err: "", gen: null, start: 0, mark: 0, base: 0, chunks: [], len: 0, got: 0,
      capped: false, reset: false, state: "connecting", retryAt: 0, paused: false,
    };
    w.conn = c;
    w.seen = 0;
    const argv = this.h("hstream", [id, ask.gen, String(ask.off)]);
    let child: ChildProcess;
    try {
      child = spawn(argv[0]!, argv.slice(1), { env: NO_ENV, cwd: "/", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      this.say(id, `hstream did not start: ${messageOf(err)}`);
      this.retry(w, c);
      return;
    }
    c.child = child;
    child.stdout!.on("data", (b: Buffer) => this.onStream(id, w, c, b));
    child.stderr!.on("data", (b: Buffer) => { if (c.err.length < STDERR_MAX) c.err += b.toString("utf8").slice(0, STDERR_MAX - c.err.length); });
    child.on("error", (err) => { if (child.pid === undefined) { c.err ||= messageOf(err); this.onStreamEnd(id, w, c, null); } });
    child.on("close", (code) => this.onStreamEnd(id, w, c, code));
  }

  private onStream(id: string, w: W, c: Conn, b: Buffer): void {
    if (w.conn !== c || this.closed || c.capped || c.state === "retry" || c.state === "done") return;
    if (c.state === "connecting") {
      const nl = b.indexOf(0x0a);
      const head = Buffer.concat([c.head, nl < 0 ? b : b.subarray(0, nl)]);
      if (head.length > HEADER_MAX) return this.badHeader(id, w, c, `no line end in ${HEADER_MAX} bytes`);
      if (nl < 0) { c.head = head; return; }
      const h = parseHeader(head);
      if (typeof h === "string") return this.badHeader(id, w, c, h);
      c.head = Buffer.alloc(0);
      c.gen = h.gen;
      c.start = c.base = h.from;
      c.mark = h.size;
      c.reset = h.gen !== null && h.gen === c.ask.gen && h.from !== c.ask.off;
      w.seen = h.from;
      w.backoff = 0;
      if (h.gen === null) { // no session folder or no gen: nothing to read
        c.state = "done";
        this.end(c);
        this.wake(w);
        return;
      }
      c.state = "following";
      this.wake(w);
      b = b.subarray(nl + 1);
    }
    this.take(id, w, c, b);
  }

  private take(id: string, w: W, c: Conn, b: Buffer): void {
    if (b.length === 0) return;
    const cap = this.o.reconnectBytes ?? RECONNECT_BYTES;
    let keep = b;
    if (c.got + b.length >= cap) {
      const nl = b.indexOf(0x0a, Math.max(0, cap - 1 - c.got));
      if (nl >= 0) { keep = b.subarray(0, nl + 1); c.capped = true; }
      else if (c.got + b.length >= cap + FORCE_EXTRA) { keep = b.subarray(0, cap + FORCE_EXTRA - c.got); c.capped = true; }
    }
    c.chunks.push(keep);
    c.len += keep.length;
    c.got += keep.length;
    if (c.capped) this.end(c);
    else if (!c.paused && c.len > PAUSE_AT) { c.paused = true; c.child?.stdout?.pause(); }
    try { this.o.onData(id); } catch { /* the host reads at its next tick */ }
    this.wake(w);
  }

  private onStreamEnd(id: string, w: W, c: Conn, code: number | null): void {
    c.child = null;
    if (w.conn !== c || this.closed || c.capped || c.state === "retry" || c.state === "done") { this.wake(w); return; }
    if (c.state === "connecting") {
      if (code === 2) this.refused(id, "hstream", c.err);
      else this.say(id, `hstream gave no header (${code === null ? "it was stopped" : `exit ${code}`})`);
      this.retry(w, c);
      return;
    }
    c.state = "checking";
    this.wake(w);
    void this.checkEnd(id, w, c);
  }

  // A stream ended: the program ended (no tool, or no holder and a stop that ended its tool), a
  // new gen came (its stream from 0), or the stream broke while the tool runs (a new
  // one at the read place).
  private async checkEnd(id: string, w: W, c: Conn): Promise<void> {
    let a: HAlive;
    try { a = await this.readAlive(id); } catch (err) {
      if (w.conn === c && !this.closed && c.state === "checking") { this.say(id, messageOf(err)); this.retry(w, c); }
      return;
    }
    if (w.conn !== c || this.closed || c.state !== "checking") return;
    this.noteAlive(w, a);
    if (a.tool && !a.holder) {
      // No holder: no message reaches the tool, so the program ended. Its tool is stopped first; a
      // stop that failed (the tool lives on) is no end, and the stream is read again.
      await this.stop(id);
      if (w.conn !== c || this.closed || c.state !== "checking") return;
      if (w.live) { this.retry(w, c); return; }
      c.state = "done";
    } else if (!a.tool) { w.live = false; c.state = "done"; }
    else if (a.gen !== c.gen) c.state = "done";
    else { this.retry(w, c); return; }
    this.wake(w);
  }

  private badHeader(id: string, w: W, c: Conn, reason: string): void {
    this.say(id, `bad header from hstream: ${reason}`);
    this.retry(w, c);
  }

  private retry(w: W, c: Conn): void {
    c.state = "retry";
    w.backoff = w.backoff ? Math.min(BACKOFF_MAX, w.backoff * 2) : BACKOFF_MIN;
    c.retryAt = Date.now() + w.backoff;
    this.end(c);
    this.wake(w);
  }

  // The place of a new stream: the host's (its gen), else the current gen from 0.
  private askOf(w: W): Ask {
    const c = w.conn;
    if (c && c.state === "done" && c.gen !== null && w.gen != null && w.gen !== c.gen) return { gen: "-", off: 0 };
    return w.host ? { gen: w.host.gen, off: w.host.off } : { gen: "-", off: 0 };
  }

  private drop(w: W): void {
    const c = w.conn;
    w.conn = null;
    if (c) this.end(c);
    this.wake(w);
  }

  private end(c: Conn): void {
    const k = c.child;
    c.child = null;
    if (k) try { k.kill("SIGTERM"); } catch { /* gone */ }
  }

  private trim(c: Conn, off: number): void {
    while (c.chunks.length > 0 && c.base + c.chunks[0]!.length <= off) {
      const n = c.chunks.shift()!.length;
      c.base += n;
      c.len -= n;
    }
  }

  private resume(c: Conn): void {
    if (c.paused && c.len < RESUME_AT) { c.paused = false; c.child?.stdout?.resume(); }
  }

  private slice(c: Conn, from: number, to: number): Buffer {
    if (to <= from) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let pos = c.base;
    for (const ch of c.chunks) {
      const s = pos;
      pos += ch.length;
      if (pos <= from) continue;
      if (s >= to) break;
      parts.push(ch.subarray(Math.max(0, from - s), Math.min(ch.length, to - s)));
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  private wait(w: W, ms: number): Promise<void> {
    return new Promise((r) => {
      const go = () => { clearTimeout(t); r(); };
      const t = setTimeout(go, Math.max(0, ms));
      w.waiters.push(go);
    });
  }

  private wake(w: W): void {
    for (const f of w.waiters.splice(0)) f();
  }

  // ---- calls, marks, logs ----

  private w(id: string): W {
    let w = this.ws.get(id);
    if (!w) {
      w = { live: false, gen: undefined, seen: 0, host: null, conn: null, exit: null, backoff: 0, waiters: [] };
      this.ws.set(id, w);
    }
    return w;
  }

  private h(verb: HelperVerb, rest: string[]): string[] { return helperArgv(this.o.exec, verb, rest); }

  // A bad line is a failed read; one more read decides (tries).
  private async readAlive(id: string, tries = 2): Promise<HAlive> {
    let why = "";
    for (let i = 0; i < tries; i++) {
      if (this.closed) throw new Error(CONSOLE_STOPS);
      const r = await this.call(this.h("halive", [id]), { limitMs: CALL_MS, maxOut: HEADER_MAX + 2 });
      if (r.code === 2 && r.why === null) {
        this.refused(id, "halive", r.err);
        if (await this.scopeGone(id)) return { holder: false, tool: false, gen: null, exit: null };
        why = "the helper refused it";
        break;
      }
      if (r.code !== 0 || r.why !== null) { why = r.why ?? `exit ${r.code}`; continue; }
      const a = parseAlive(r.out);
      if (typeof a !== "string") return a;
      why = a;
    }
    throw new Error(`halive gave no state: ${why}`);
  }

  // An old helper refuses halive and hkill. The holder starts in the caller's cgroup, the console's
  // own scope: with that scope gone, no holder and no tool of the id runs.
  private async scopeGone(id: string): Promise<boolean> {
    if (!SAFE_ID.test(id)) return false;
    const r = await this.userSystemctl(["is-active", this.unit(id)], CALL_MS, 64);
    const state = r.why === null ? r.out.toString("latin1").trim() : "";
    // Only "inactive": a scope is "failed" also when its processes outlived the stop.
    return r.code !== 0 && state === "inactive";
  }

  // The console's own `systemctl --user <args>` (opts.systemctl in tests).
  private async userSystemctl(args: string[], limitMs: number, maxOut?: number): Promise<Call> {
    const seam = this.o.systemctl;
    if (!seam) return this.call([sysBin("systemctl"), "--user", ...args], { limitMs, env: systemEnv(), track: false, ...(maxOut !== undefined ? { maxOut } : {}) });
    try {
      const r = await seam(args);
      return { code: r.code, out: Buffer.from(r.out), err: r.err, why: null };
    } catch (err) { return { code: null, out: Buffer.alloc(0), err: "", why: messageOf(err) }; }
  }

  private noteAlive(w: W, a: HAlive): void {
    w.gen = a.gen;
    if (a.exit) w.exit = { gen: a.gen, code: a.exit.code };
  }

  private markFile(id: string): string { return join(this.stateDir, id, "run.json"); }

  private marker(id: string): Mark | null {
    try {
      const v = JSON.parse(readFileSync(this.markFile(id), "utf8")) as Partial<Mark>;
      const ok = (x: unknown) => x === null || typeof x === "string";
      if (ok(v.gen) && ok(v.prev) && typeof v.taken === "boolean") return { gen: v.gen ?? null, prev: v.prev ?? null, taken: v.taken };
    } catch { /* none */ }
    return null;
  }

  private mark(id: string, m: Mark): void { atomicWrite(this.markFile(id), JSON.stringify(m)); }

  private markTaken(id: string): void {
    if (!SAFE_ID.test(id)) return;
    const m = this.marker(id);
    if (m && !m.taken) try { this.mark(id, { ...m, taken: true }); } catch (err) { this.say(id, `the run mark: ${messageOf(err)}`); }
  }

  private check(id: string, verb: string, r: Call): boolean {
    if (r.code === 0 && r.why === null) return true;
    if (r.code === 2 && r.why === null) this.refused(id, verb, r.err);
    else this.say(id, `${verb} failed: ${r.why ?? `exit ${r.code}`}`);
    return false;
  }

  private say(id: string, what: string): void { (this.o.log ?? console.warn)(`[headless] ${id}: ${what}`); }

  private refused(id: string, verb: string, err: string): void { this.say(id, `the helper refused ${verb}: ${lineOf(err)}`); }

  // One helper (or system) call with a time limit; never rejects. why: it did not end by itself
  // (time limit, its wait ended, its output above maxOut, no start).
  private call(argv: string[], o: CallOpts): Promise<Call> {
    return new Promise((done) => {
      const outs: Buffer[] = [];
      let outLen = 0;
      let err = "";
      let why: string | null = null;
      let settled = false;
      let child: ChildProcess;
      try {
        child = spawn(argv[0]!, argv.slice(1), { env: o.env ?? NO_ENV, cwd: "/", stdio: [o.input ? "pipe" : "ignore", "pipe", "pipe"] });
      } catch (e) {
        done({ code: null, out: Buffer.alloc(0), err: "", why: messageOf(e) });
        return;
      }
      if (o.track !== false) this.kids.add(child);
      let hard: NodeJS.Timeout | undefined;
      const stop = (w: string) => {
        why ??= w;
        try { child.kill("SIGTERM"); } catch { /* gone */ }
        hard ??= setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 1000);
      };
      const limit = setTimeout(() => stop(`timed out after ${Math.round(o.limitMs / 1000)} s`), o.limitMs);
      const poll = o.cancelled ? setInterval(() => { if (o.cancelled!()) stop("its wait ended"); }, 50) : undefined;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        if (poll) clearInterval(poll);
        if (hard) clearTimeout(hard);
        this.kids.delete(child);
        done({ code, out: Buffer.concat(outs, outLen), err, why });
      };
      const max = o.maxOut ?? 4096;
      child.stdout!.on("data", (b: Buffer) => {
        if (outLen >= max) return;
        if (b.length > max - outLen) { outs.push(b.subarray(0, max - outLen)); outLen = max; stop("its output is above the limit"); return; }
        outs.push(b);
        outLen += b.length;
      });
      child.stderr!.on("data", (b: Buffer) => { if (err.length < STDERR_MAX) err += b.toString("utf8").slice(0, STDERR_MAX - err.length); });
      child.on("error", (e) => { why ??= messageOf(e); if (child.pid === undefined) finish(null); });
      child.on("close", (code) => finish(code));
      if (o.input && child.stdin) {
        child.stdin.on("error", () => { /* the helper closed its input */ });
        child.stdin.end(o.input);
      }
    });
  }
}

// The first line of the helper's stderr, with no control, bidi or line separator characters (the
// host's set for page text: cleanLogLine).
function lineOf(s: string): string {
  return (s.split("\n").map((l) => cleanLogLine(l).trim()).find(Boolean) ?? "").slice(0, 300);
}
// hspawn's stderr at exit 5: its line, then the tail of err.log (the agent account's bytes). No
// control, bidi or line separator characters but the line end; the line and the last 300
// characters of the tail, as the local transport gives.
function clean(s: string): string {
  const t = s.split("\n").map(cleanLogLine).join("\n").trim();
  const nl = t.indexOf("\n");
  if (nl < 0) return t.slice(0, 300);
  const tail = t.slice(nl + 1).trim().slice(-300);
  return tail ? `${t.slice(0, nl).trim().slice(0, 300)}\n${tail}` : t.slice(0, nl).trim().slice(0, 300);
}

const count = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

function parseHeader(line: Buffer): Header | string {
  let v: unknown;
  try { v = JSON.parse(line.toString("utf8")); } catch { return "not JSON"; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return "not an object";
  const o = v as Record<string, unknown>;
  if (o.gen !== null && !(typeof o.gen === "string" && UUID.test(o.gen))) return "a gen that is not a UUID or null";
  if (!count(o.size) || !count(o.from)) return "a size or from that is not a count";
  if (o.from > o.size) return "from above size";
  return { gen: o.gen, size: o.size, from: o.from };
}

function parseAlive(b: Buffer): HAlive | string {
  const nl = b.indexOf(0x0a);
  const line = nl < 0 ? b : b.subarray(0, nl);
  if (line.length > HEADER_MAX) return `a line above ${HEADER_MAX} bytes`;
  let v: unknown;
  try { v = JSON.parse(line.toString("utf8")); } catch { return "a line that is not JSON"; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return "not an object";
  const o = v as Record<string, unknown>;
  if (typeof o.holder !== "boolean" || typeof o.tool !== "boolean") return "no holder or tool";
  if (o.gen !== null && !(typeof o.gen === "string" && UUID.test(o.gen))) return "a gen that is not a UUID or null";
  let exit: Alive["exit"] = null;
  if (o.exit !== null) {
    if (!o.exit || typeof o.exit !== "object") return "a bad exit";
    const e = o.exit as Record<string, unknown>;
    if (!count(e.code) || e.code > 255) return "a bad exit code";
    if (e.signal !== null && !(typeof e.signal === "string" && /^[A-Z0-9]{1,16}$/.test(e.signal))) return "a bad exit signal";
    if (typeof e.at !== "number" || !Number.isFinite(e.at)) return "a bad exit time";
    exit = { code: e.code, signal: e.signal, at: e.at };
  }
  return { holder: o.holder, tool: o.tool, gen: o.gen, exit };
}
