// server/agents/claudemint.ts — the one Claude sign-in for the whole console (piece S). The
// console runs `claude setup-token` in a terminal of the server, shows the sign-in link that it
// prints, types in the code that the user pastes, and reads the long-life token that it prints.
// The token goes to the `store` dep (the caller wires `claude-token set` of each account) and to
// nothing else. This file writes no record and calls no helper itself.
//
// Why a terminal: setup-token prints nothing over a pipe. The output comes as Buffers (node-pty
// `encoding: null`). It is kept only in this object, never logged, and each Buffer is filled with
// zeros after the parse and at the end. The token is never made into a JS string (a string cannot
// be wiped). The terminal shows the typed code again (the echo): the token is looked for only
// AFTER that echo, and a candidate that is a part of the code is never taken.
//
// One mint at a time, for any account id: one mint covers the lead and the helpers. A throwaway
// 0700 folder of the data dir is the HOME of the command. It is removed in every outcome, and
// again at console start (sweepMintDirs: a kill -9 leaves it).
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, rmSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import * as pty from "node-pty";
import { resolveClaudeBin } from "../defaults.js";
import { CHECK_MS, isLoginCode, loginFailure, safeLink, type ClaudeLoginReason } from "./claudelogin.js";
import type { MintRecord, TokenAccount } from "./onesignin.js";

// The time limit of one mint, from its start (the login limit of today).
export const MINT_MS = 1_020_000;
// No link after this time: the command does not answer.
const FIRST_MS = 20_000;
// The time between the typed code and its Enter. Claude Code takes an Enter only when it comes by
// itself: in one read with the code it is a part of the typed text, and nothing is sent. Measured
// with 2.1.334: the code is read 5 to 33 ms after the write (33 ms with a fifth of one CPU).
export const ENTER_MS = 400;
// The bytes of output kept at most. Before the code, an overflow drops all the bytes and keeps
// only the new chunk (the link comes early). After the code, an overflow ends with "not-read".
const KEEP_BYTES = 262_144;
// A command that does not end on SIGTERM gets SIGKILL after this time.
const KILL_MS = 3_000;

// The shape of the token that setup-token prints: the prefix, then 20 to 400 bytes of
// [A-Za-z0-9_-]. The real shape is a B9 item (the real-token proof).
export const TOKEN_PREFIX = "sk-ant-oat01-";
export const TOKEN_BODY = { min: 20, max: 400 } as const;
// Bytes that hold one of these hold a part of a token: they never become a string.
const TOKEN_MARK = Buffer.from("sk-ant-");
const OAT_MARK = Buffer.from("oat01-");
const PREFIX = Buffer.from(TOKEN_PREFIX);
// The words of a code that Claude refuses (the "wrong-code" words of loginFailure). They are looked
// for in the bytes: no string is made while a token can still come.
const REFUSALS = ["wasn't accepted", "incomplete, expired, already used"].map((w) => Buffer.from(w));
const ESC = 0x1b;
const isBody = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f || b === 0x2d;

export type MintReason = ClaudeLoginReason | "not-read" | "helpers-not-saved";

export type MintState =
  | { state: "idle" }
  | { state: "starting"; account: string; one: true }
  | { state: "waiting"; account: string; url: string; expiresAt: number; one: true }
  | { state: "checking"; account: string; one: true }
  | { state: "done"; account: string; email: string | null; plan: null; org: string | null; one: true }
  | { state: "failed"; account: string; reason: MintReason; one: true };

export type ClaudeMintDeps = {
  // The console's data dir: the throwaway folder of each mint is made in it.
  dataDir: string;
  // The Claude program. Default: the one the agents use.
  bin?: string;
  // PATH and LANG of the command come from here; nothing else does.
  env?: Record<string, string | undefined>;
  ptySpawn?: typeof pty.spawn;
  // The text of /proc/<pid>/limits of the command, null = cannot be read.
  limitsOf?: (pid: number) => string | null;
  // Hands the token to one account. True = saved. The caller must not keep the Buffer: it is
  // filled with zeros after the stores.
  store: (a: TokenAccount, token: Buffer) => Promise<boolean>;
  // Who the new token is, as Claude says it. loggedIn: true or false is Claude's answer; null =
  // no answer. A failure gives no answer and no e-mail.
  who: () => Promise<{ loggedIn: boolean | null; email: string | null; org: string | null }>;
  // Clears the new token on both accounts: Claude said the token is not signed in.
  clearTokens: () => Promise<void>;
  // Removes the sign-ins of today on both accounts (a second credential at rest).
  logoutOld: () => Promise<void>;
  onDone: (r: MintRecord) => Promise<void>;
  // The chief has the token, the helpers do not.
  onPartial: (r: MintRecord) => Promise<void>;
  mintMs?: number;
  firstMs?: number;
  enterMs?: number;
  checkMs?: number;
  now?: () => number;
  // Log lines name only the step and the reason.
  log?: (s: string) => void;
};

type Refused<W extends string> = { state: "refused"; why: W };

// The output of the terminal: one Buffer that only this object holds. The old Buffer is filled
// with zeros when it grows, and the whole is at the end.
class Bytes {
  private b = Buffer.alloc(0);
  private n = 0;
  // False: over KEEP_BYTES (nothing is added).
  add(chunk: Buffer): boolean {
    const need = this.n + chunk.length;
    if (need > KEEP_BYTES) return false;
    if (need > this.b.length) {
      const next = Buffer.alloc(Math.min(KEEP_BYTES, Math.max(need, this.b.length * 2, 4_096)));
      this.b.copy(next, 0, 0, this.n);
      this.b.fill(0);
      this.b = next;
    }
    chunk.copy(this.b, this.n);
    this.n = need;
    return true;
  }
  view(): Buffer { return this.b.subarray(0, this.n); }
  wipe(): void { this.b.fill(0); this.n = 0; }
}

// One mint: its terminal, its folder, its output.
type Run = {
  account: string;
  dir: string;
  expiresAt: number;
  proc: pty.IPty | null;
  exited: boolean;
  out: Bytes;
  code: Buffer | null;
  limit: NodeJS.Timeout | null;
  phase: NodeJS.Timeout | null;
  storing: boolean;
};

// The shell that starts `claude setup-token`. It sets a core limit of 1 byte (soft and hard), so a
// crash of Claude gives its memory (the token) to no file and no crash reporter. With no prlimit,
// or a hard limit that does not allow it, it tries `ulimit -c 0`, then goes on: it never stops a
// sign-in, and the console's log says so (sayLimit). `exec` keeps the pid, the terminal and the kill
// as they are.
export const CORE_SH = '/usr/bin/prlimit --core=1:1 --pid $$ >/dev/null 2>&1 || ulimit -c 0 2>/dev/null || :\nexec "$@"';

function readLimits(pid: number): string | null {
  try { return readFileSync(`/proc/${pid}/limits`, "utf8"); } catch { return null; }
}

export class ClaudeMint {
  private st: MintState = { state: "idle" };
  private run: Run | null = null;
  private lastDir: string | null = null;
  private waiters: (() => void)[] = [];

  constructor(private d: ClaudeMintDeps) {}

  state(): MintState { return this.st; }

  // The account id of the mint that runs now (the first one that asked), or null.
  busyWith(): string | null {
    const s = this.st;
    return s.state === "starting" || s.state === "waiting" || s.state === "checking" ? s.account : null;
  }

  // Start the mint and give its state when the link is there (or the start failed). A mint that
  // starts or waits is kept, for any account id: a second device gets the same link. `fresh`
  // while it waits: a new link. While a code is checked: busy.
  async start(account: string, o: { fresh?: boolean } = {}): Promise<MintState | Refused<"busy">> {
    const s = this.st.state;
    if (s === "checking") return { state: "refused", why: "busy" };
    if (s === "starting" || (s === "waiting" && !o.fresh)) return this.settled();
    this.stop();
    const env = this.d.env ?? process.env;
    const dir = join(this.d.dataDir, `mint-${randomBytes(8).toString("hex")}`);
    const now = this.now();
    const run: Run = {
      account, dir, expiresAt: now + (this.d.mintMs ?? MINT_MS), proc: null, exited: false,
      out: new Bytes(), code: null, limit: null, phase: null, storing: false,
    };
    this.run = run;
    this.lastDir = dir;
    this.set({ state: "starting", account, one: true });
    let proc: pty.IPty;
    try {
      makeDir(dir);
      const ptyEnv = mintEnv(dir, env);
      const bin = this.d.bin ?? resolveClaudeBin(env);
      if (!runnable(bin, ptyEnv.PATH)) {
        this.end(run, "no-claude");
        return this.st;
      }
      proc = (this.d.ptySpawn ?? pty.spawn)("/bin/sh", ["-c", CORE_SH, "sh", bin, "setup-token"], {
        name: "xterm-256color", cols: 400, rows: 50, cwd: dir, env: ptyEnv, encoding: null,
      });
    } catch {
      this.end(run, "failed");
      return this.st;
    }
    run.proc = proc;
    this.log("started");
    // With `encoding: null` the data are Buffers (the type of node-pty says string).
    proc.onData((d: unknown) => this.onData(run, d));
    proc.onExit(({ exitCode }) => this.onExit(run, exitCode));
    run.limit = this.timer(run.expiresAt - now, () => this.end(run, "expired"));
    run.phase = this.timer(this.d.firstMs ?? FIRST_MS, () => this.end(run, "no-answer"));
    return this.settled();
  }

  // The code that the page of Claude showed. One code for one link.
  submit(code: string): MintState | Refused<"no-login" | "bad-code"> {
    const run = this.run;
    if (!run?.proc || this.st.state !== "waiting") return { state: "refused", why: "no-login" };
    if (!isLoginCode(code)) return { state: "refused", why: "bad-code" };
    run.code = Buffer.alloc(Buffer.byteLength(code));
    run.code.write(code);
    run.out.wipe();
    this.set({ state: "checking", account: run.account, one: true });
    this.clearPhase(run);
    run.proc.write(code);
    run.phase = this.timer(this.d.enterMs ?? ENTER_MS, () => this.enter(run));
    this.log("the code is typed in");
    return this.st;
  }

  // The Enter after the code, as a write of its own. The time of the check starts here.
  private enter(run: Run): void {
    if (this.run !== run || !run.proc || run.storing || this.st.state !== "checking") return;
    run.proc.write("\r");
    run.phase = this.timer(this.d.checkMs ?? CHECK_MS, () => this.end(run, "not-read"));
  }

  // End a mint that runs (the user closed the form, or the console stops). While the token is
  // stored the store goes on to its end: half a store is worse than a late stop.
  stop(): void {
    const run = this.run;
    if (run?.storing) return;
    if (run) this.close(run);
    this.removeLast();
    if (this.busyWith() !== null) this.set({ state: "idle" });
  }

  // After a "done" or a "failed" that the page has shown.
  clear(): void {
    if (this.st.state !== "done" && this.st.state !== "failed") return;
    this.removeLast();
    this.set({ state: "idle" });
  }

  private onData(run: Run, d: unknown): void {
    if (!Buffer.isBuffer(d)) return;
    const s = this.st.state;
    // Once the link is shown, nothing before the code is needed.
    if (this.run !== run || run.storing || s === "waiting") { d.fill(0); return; }
    let fits = run.out.add(d);
    if (!fits && s === "starting") { run.out.wipe(); fits = run.out.add(d); }
    d.fill(0);
    if (s === "starting") this.findLink(run);
    else if (s === "checking") {
      if (!fits) this.end(run, "not-read");
      else if (!this.findToken(run)) this.findRefusal(run);
    }
  }

  private onExit(run: Run, code: number): void {
    run.exited = true;
    run.proc = null;
    // Again: the command can write into its folder up to its end.
    removeDir(run.dir);
    if (this.run !== run || run.storing) return;
    const s = this.st.state;
    if (s === "starting") this.end(run, code === 127 ? "no-claude" : "no-answer");
    else if (s === "waiting") this.end(run, "no-answer");
    else if (s === "checking" && !this.findToken(run)) this.end(run, noTokenReason(run.out.view(), run.code));
  }

  private findLink(run: Run): void {
    const bytes = run.out.view();
    if (bytes.includes(TOKEN_MARK)) return;
    const url = linkOf(bytes.toString("utf8"));
    if (!url) return;
    run.out.wipe();
    this.clearPhase(run);
    this.set({ state: "waiting", account: run.account, url, expiresAt: run.expiresAt, one: true });
    this.log("the sign-in link is on the page");
    this.sayLimit(run);
  }

  // The link is there: the shell of CORE_SH is gone and Claude runs with the limit that it got.
  private sayLimit(run: Run): void {
    const pid = run.proc?.pid;
    if (!pid) return;
    const text = (this.d.limitsOf ?? readLimits)(pid);
    const core = text && /^Max core file size +(\S+) +(\S+)/m.exec(text);
    if (core && (core[1] !== "1" || core[2] !== "1")) this.log("runs with no core limit of 1 byte: a crash of Claude now could give the token to another program");
  }

  // Claude Code does not end after a refused code: it waits for an Enter. So the words end the try.
  private findRefusal(run: Run): void {
    const out = run.out.view();
    if (REFUSALS.some((w) => out.includes(w))) this.end(run, noTokenReason(out, run.code));
  }

  // True when the run goes on to the store or has ended.
  private findToken(run: Run): boolean {
    const out = run.out.view();
    const hit = scanToken(out, run.code ?? Buffer.alloc(0));
    if (hit === null) return false;
    if (hit === "split") { this.end(run, "not-read"); return true; }
    const token = Buffer.alloc(hit.end - hit.at);
    out.copy(token, 0, hit.at, hit.end);
    run.out.wipe();
    // A dep that throws out of its contract must not leave the mint in "checking".
    void this.storeToken(run, token).catch(() => {
      token.fill(0);
      this.finish(run, { state: "failed", account: run.account, reason: "not-saved", one: true });
    });
    return true;
  }

  // The chief first. If its store fails, nothing else runs. If the helpers' store fails, the
  // chief keeps its token (a helper could make its own store fail).
  private async storeToken(run: Run, token: Buffer): Promise<void> {
    run.storing = true;
    this.clearTimers(run);
    this.kill(run);
    this.log("the token is read");
    const mintedAt = this.now();
    const put = async (a: TokenAccount): Promise<boolean> => {
      try { return (await this.d.store(a, token)) === true; } catch { return false; }
    };
    let chief = false;
    let agent = false;
    try {
      chief = await put("chief");
      if (chief) agent = await put("agent");
    } finally {
      token.fill(0);
    }
    if (!chief) return this.finish(run, { state: "failed", account: run.account, reason: "not-saved", one: true });
    if (!agent) {
      await this.d.onPartial({ mintedAt, setOn: { chief: true, agent: false } }).catch(() => this.log("the record was not written"));
      return this.finish(run, { state: "failed", account: run.account, reason: "helpers-not-saved", one: true });
    }
    const who = await this.d.who().catch(() => ({ loggedIn: null, email: null, org: null }));
    // A DEFINITE no from Claude (a cut token, for example): no record, and today's sign-ins stay.
    // No answer is not a no: the mint ends as done, with no e-mail.
    if (who?.loggedIn === false) {
      this.log("the token is not signed in");
      await this.d.clearTokens().catch(() => this.log("the token was not cleared"));
      return this.finish(run, { state: "failed", account: run.account, reason: "not-read", one: true });
    }
    // The record first: with no record the old sign-ins stay, so the accounts are never left
    // with no sign-in that the console uses.
    try {
      await this.d.onDone({ mintedAt, setOn: { chief: true, agent: true } });
    } catch {
      this.log("the record was not written");
      return this.finish(run, { state: "failed", account: run.account, reason: "not-saved", one: true });
    }
    await this.d.logoutOld().catch(() => this.log("the old sign-ins were not removed"));
    this.finish(run, {
      state: "done", account: run.account, plan: null, one: true,
      email: typeof who?.email === "string" ? who.email : null,
      org: typeof who?.org === "string" ? who.org : null,
    });
  }

  private finish(run: Run, next: MintState): void {
    run.storing = false;
    this.close(run);
    this.set(next);
    this.log(next.state === "failed" ? `ended: ${next.reason}` : "done");
  }

  private end(run: Run, reason: MintReason): void {
    if (this.run !== run || run.storing) return;
    this.close(run);
    this.set({ state: "failed", account: run.account, reason, one: true });
    this.log(`ended: ${reason}`);
  }

  // The end of a run in every outcome: no timer, no terminal, no output, no folder.
  private close(run: Run): void {
    if (this.run === run) this.run = null;
    this.clearTimers(run);
    this.kill(run);
    run.out.wipe();
    run.code?.fill(0);
    run.code = null;
    removeDir(run.dir);
  }

  // SIGTERM, then SIGKILL if the command is still there.
  private kill(run: Run): void {
    const p = run.proc;
    run.proc = null;
    if (!p || run.exited) return;
    try { p.kill("SIGTERM"); } catch { /* it ended */ }
    const t = setTimeout(() => {
      if (!run.exited) try { p.kill("SIGKILL"); } catch { /* it ended */ }
    }, KILL_MS);
    t.unref?.();
  }

  private removeLast(): void {
    if (this.lastDir && this.run?.dir !== this.lastDir) removeDir(this.lastDir);
  }

  private timer(ms: number, fn: () => void): NodeJS.Timeout {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  }

  private clearPhase(run: Run): void {
    if (run.phase) clearTimeout(run.phase);
    run.phase = null;
  }

  private clearTimers(run: Run): void {
    this.clearPhase(run);
    if (run.limit) clearTimeout(run.limit);
    run.limit = null;
  }

  private settled(): Promise<MintState> {
    if (this.st.state !== "starting") return Promise.resolve(this.st);
    return new Promise((resolve) => {
      const done = () => { this.waiters = this.waiters.filter((w) => w !== done); resolve(this.st); };
      this.waiters.push(done);
    });
  }

  private set(next: MintState): void {
    this.st = next;
    if (next.state !== "starting") for (const w of [...this.waiters]) w();
  }

  private now(): number { return (this.d.now ?? Date.now)(); }

  private log(what: string): void {
    (this.d.log ?? ((s: string) => console.warn(s)))(`[accounts] Claude one sign-in ${what}`);
  }
}

// Every mint folder of the data dir (a console that was killed leaves its folder): only the name
// a mint makes, `mint-` and 16 hex digits. A link of that name is not followed. Gives the count
// removed.
const MINT_DIR = /^mint-[0-9a-f]{16}$/;
export async function sweepMintDirs(dataDir: string): Promise<number> {
  let names;
  try {
    names = await readdir(dataDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let n = 0;
  for (const e of names) {
    if (!e.isDirectory() || !MINT_DIR.test(e.name)) continue;
    try {
      await rm(join(dataDir, e.name), { recursive: true, force: true });
      n++;
    } catch {
      // not removed: the next start tries again
    }
  }
  return n;
}

// The env of the command: these keys only. HOME, the config, the runtime and the temp dir are in
// the throwaway folder. No browser (BROWSER is a no-op), no marketplace, no other traffic.
function mintEnv(dir: string, env: Record<string, string | undefined>): Record<string, string> {
  return {
    HOME: dir,
    CLAUDE_CONFIG_DIR: join(dir, ".claude"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    TMPDIR: join(dir, "tmp"),
    PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin",
    LANG: env.LANG || "C.UTF-8",
    TERM: "xterm-256color",
    BROWSER: "/bin/true",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

function makeDir(dir: string): void {
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const sub of ["run", "tmp"]) mkdirSync(join(dir, sub), { mode: 0o700 });
}

function removeDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* the next start sweeps it */ }
}

function runnable(bin: string, path: string): boolean {
  const can = (p: string): boolean => {
    try { accessSync(p, constants.X_OK); return true; } catch { return false; }
  };
  return bin.includes("/") ? can(bin) : path.split(delimiter).some((d) => d !== "" && can(join(d, bin)));
}

// The link: the target of an OSC 8 link first, else an https address on a line. Only a link of
// Claude passes (safeLink). An address at the very end may go on in the next chunk: not yet.
const OSC8 = /\u001b\]8;[^;\u0007\u001b]*;([^\u0007\u001b]+)(?:\u0007|\u001b\\)/g;
const CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const PLAIN = /https:\/\/[^\s\u0007\u001b]+(?=[\s\u0007\u001b])/g;
function linkOf(text: string): string | null {
  for (const m of text.matchAll(OSC8)) {
    const url = safeLink(m[1]);
    if (url) return url;
  }
  for (const m of text.replace(CSI, "").matchAll(PLAIN)) {
    const url = safeLink(m[0]);
    if (url) return url;
  }
  return null;
}

// Where the token may start: after the first echo of the code, else after the submit (0).
function afterEcho(out: Buffer, code: Buffer | null): number {
  if (!code || code.length === 0) return 0;
  const i = out.indexOf(code);
  return i < 0 ? 0 : i + code.length;
}

// The token in the output after the code: its place, "split" (an escape code or another byte
// inside it), or null (none yet). A token is whole only with a line end (or a space) after it,
// also after the PTY has ended: a token cut by the exit is never taken. A candidate that is a
// part of the code is skipped.
function scanToken(out: Buffer, code: Buffer): { at: number; end: number } | "split" | null {
  let from = afterEcho(out, code);
  for (;;) {
    const at = out.indexOf(PREFIX, from);
    if (at < 0) return null;
    let end = at + PREFIX.length;
    while (end < out.length && isBody(out[end])) end++;
    from = end;
    const tail = tailOf(out, end);
    if (tail === "more") return null;
    if (code.length > 0 && code.includes(out.subarray(at, end))) continue;
    if (tail === "split") return "split";
    const n = end - at - PREFIX.length;
    if (n >= TOKEN_BODY.min && n <= TOKEN_BODY.max) return { at, end };
  }
}

// What follows the token: escape codes are skipped. A line end or a space = "ok". The end of the
// bytes or an escape code that is not whole = "more". Any other byte = "split".
const isEnd = (b: number): boolean => b === 0x0d || b === 0x0a || b === 0x20;
function tailOf(out: Buffer, i: number): "ok" | "split" | "more" {
  for (;;) {
    if (i >= out.length) return "more";
    if (out[i] !== ESC) return isEnd(out[i]) ? "ok" : "split";
    const j = escEnd(out, i);
    if (j < 0) return "more";
    i = j;
  }
}

// The end of the escape code at `i` (a CSI, an OSC, or ESC + one byte), or -1 when it is not whole.
function escEnd(out: Buffer, i: number): number {
  const k = out[i + 1];
  if (k === undefined) return -1;
  if (k === 0x5b) {
    let j = i + 2;
    while (j < out.length && out[j] >= 0x20 && out[j] <= 0x3f) j++;
    if (j >= out.length) return -1;
    return out[j] >= 0x40 && out[j] <= 0x7e ? j + 1 : j;
  }
  if (k === 0x5d) {
    for (let j = i + 2; j < out.length; j++) {
      if (out[j] === 0x07) return j + 1;
      if (out[j] === ESC) return j + 1 >= out.length ? -1 : out[j + 1] === 0x5c ? j + 2 : j;
    }
    return -1;
  }
  let j = i + 1;
  while (j < out.length && out[j] >= 0x20 && out[j] <= 0x2f) j++;
  return j < out.length ? j + 1 : -1;
}

// No token after the code: the words of a wrong code, read only from bytes that hold no part of a
// token. Any other end is "not-read".
function noTokenReason(out: Buffer, code: Buffer | null): MintReason {
  const after = out.subarray(afterEcho(out, code));
  if (mayHoldToken(after, code ?? Buffer.alloc(0))) return "not-read";
  return loginFailure(after.toString("utf8")) === "wrong-code" ? "wrong-code" : "not-read";
}

// True when the bytes may hold a part of a token, also one with an escape code inside its prefix:
// "sk-ant-", "oat01-", or a run of TOKEN_BODY.min or more body bytes that is not a part of the code.
function mayHoldToken(b: Buffer, code: Buffer): boolean {
  if (b.includes(TOKEN_MARK) || b.includes(OAT_MARK)) return true;
  for (let i = 0; i < b.length; ) {
    if (!isBody(b[i])) { i++; continue; }
    let j = i;
    while (j < b.length && isBody(b[j])) j++;
    if (j - i >= TOKEN_BODY.min && !code.includes(b.subarray(i, j))) return true;
    i = j;
  }
  return false;
}
