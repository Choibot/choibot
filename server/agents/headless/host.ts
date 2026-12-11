// server/agents/headless/host.ts — the headless host: a worker's `claude -p` with a message
// stream and no terminal. A library: nothing in the product registers it yet (addHost only in
// its tests), so no terminal agent runs this code.
//
// The host holds the console's part of each worker. A transport (transport.ts) holds the worker's
// part: its folder, FIFO, out.jsonl, pid and exit code, and the start and the stop of its program.
// The default is the local transport (local.ts): holder.sh in a systemd user scope, so a restart
// of the console does not end the program. The console's own folder per worker (mode 0700):
//   <stateDir>/<id>/  read.json (its place in out.jsonl), sendlog.json
// One writer: a console holds writer.lock of a worker (transport.lockFile) while it writes to its
// FIFO or reads its out.jsonl (the boot id, its pid, start time and a token; a lock of a console
// that ended, also before a reboot, is taken over). Another console, or a second host in this
// process, gets "not live" or a refusal.
// A new host lets the transport clean up first (local: each env file that no live console holds).
// Each step that starts or stops a program of a worker (spawn, reattach, kill, stop, remove, the
// end of a program) runs after the step before it of the same worker (a queue per id).
// Send: the console logs the message (sendlog.ts), then writes its frame through the transport.
// The writes of one worker go one after the other, so two long lines never mix. A write never
// holds a thread of the console. A frame that the relay did not pass goes again after resendMs.
// Read: whole lines of out.jsonl from the saved place, one chunk per tick; a cut last line waits
// for its end. onEvent gets each line of the 5 kinds (stream.ts) at least once: a console that
// stops between a read and the save of its place reads the line again. The host's own steps are
// idempotent (the send log acks by uuid: a replay, or the end of a command_lifecycle).
// The host tells the transport how far it read (local: the read part of out.jsonl is freed each
// outTrimBytes; that part reads as NULs). Each start gives a new generation of out.jsonl.
// No call of the AgentHost seam throws or rejects: it gives false, "not-live", or for send() of a
// message above HEADLESS_MAX_BYTES as JSON, a TooLarge result.
//
// Known limit of step 1: another process of the same Linux user (another agent) can write frames
// into the FIFO, edit sendlog.json or read.json, or put a link in place of in.fifo. The folders
// are 0700, so other users cannot.
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { AgentHost, HostSendResult, SetModelResult } from "../host.js";
import { DEFAULT_UNIT_PREFIX, HOLDER_SCRIPT, LocalTransport } from "./local.js";
import { SendLog, type SendEntry } from "./sendlog.js";
import { HEADLESS_MAX_BYTES, frame, interruptLine, parseEvent, setModelLine, userLine, wellFormed, type StreamEvent } from "./stream.js";
import {
  BOOT_ID, CONSOLE_STOPS, SAFE_ID, atomicWrite, codeOf, messageOf, ownDir, processLives, sleep, warn,
  type Alive, type HolderTransport, type LaunchResult, type LaunchSpec,
} from "./transport.js";

export { HEADLESS_MAX_BYTES, HOLDER_SCRIPT, DEFAULT_UNIT_PREFIX };
const CHUNK = 4 << 20;     // a read of out.jsonl takes this much, unless one line is longer
const MAX_LINE = 16 << 20; // a longer output line is skipped (no line of the 4 kinds is that long)
// A program that ended: its holder writes the exit code at once. With no exit file after this
// long, the scope was killed (no code).
const EXIT_FILE_WAIT_MS = 1000;
// Names that a shell runs or reads as code: the program's environment never holds them.
export const SHELL_CODE_ENV = /^(BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|BASH_FUNC_.*)$/;

export type HeadlessOpts = {
  runDir: string;
  stateDir: string;
  unitPrefix?: string;
  tickMs?: number;          // how often the host reads out.jsonl and checks its programs (500)
  startTimeoutMs?: number;  // spawn() waits this long for the program's pid (10 s)
  sendWaitMs?: number;      // send() and interrupt() wait this long for their write (5 s), then the write goes on
  modelWaitMs?: number;     // setModel() waits this long for the program's answer (15 s)
  writeStallMs?: number;    // a write that makes no progress this long stops (60 s): the resend gives it again
  resendMs?: number;        // an open message that the relay did not pass goes again after this long (30 s)
  outTrimBytes?: number;    // the read part of out.jsonl is freed each time it grows by this much (64 MiB)
  // The worker's side (default: the local transport on runDir, with unitPrefix, startTimeoutMs,
  // writeStallMs and outTrimBytes).
  transport?: HolderTransport;
  // The ids of this host (default: each id): owns() and owned() give no other.
  accepts?: (id: string) => boolean;
  onEvent?: (id: string, e: StreamEvent) => void;
  // Each whole output line, before its event (the thread file of a Codex worker, codexthread.ts).
  onRaw?: (id: string, line: string) => void;
  // code null: no exit code (the scope was stopped or killed). killed: kill() or stop() ended it.
  // When it comes, no process of the program is left (the scope is stopped).
  onExit?: (id: string, code: number | null, killed: boolean) => void;
  // A reattach closed these commands: as SpawnResult.notResent (a console stopped during a start,
  // after the commands were marked passed and before they were closed). The caller tells the user.
  onNotResent?: (id: string, items: Array<{ uuid: string; text: string }>) => void;
};

// env: the program's whole environment (nothing of the console's own goes to it).
export type SpawnOpts = { id: string; cwd: string; command: string; args: string[]; env: Record<string, string | undefined>; claude?: LaunchSpec["claude"] };
// notResent: the commands ("/…") that the relay gave to the last program, that Claude did not
// report as done, and that this start does not send again (the caller tells the user).
// The start of the reason of a spawn that another console holds (recovery.ts: no "error" then).
export const HELD_WHY = "another console holds the worker";
// code: the transport's exit code of a start that did not run (the helper's 78: no Claude sign-in).
export type SpawnResult = { ok: true; notResent: Array<{ uuid: string; text: string }> } | { ok: false; why: string; code?: number | null };
// held: another console holds the worker; nothing was removed.
export type RemoveResult = "removed" | "held" | "failed";
// held: as RemoveResult. failed: the program still runs (the stop of its scope failed).
export type StopResult = "stopped" | "held" | "failed";

// One line of err.log for the page: the text is the agent's output, so no control character
// (the split is by "\n"; a tab or a CR goes too), no bidi control and no line or paragraph
// separator reaches it.
const NOT_FOR_PAGE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]/g;
export function cleanLogLine(line: string): string { return line.replace(NOT_FOR_PAGE, ""); }

// checking: a look at the exit code of a program that ended runs now.
type Live = { killed: boolean; deadAt?: number; ending?: boolean; checking?: boolean };
// Where the console read out.jsonl: the file's generation (a new one at each start), its inode
// (local only) and the offset; skip: in a line above MAX_LINE.
type ReadState = { gen: string; ino?: number; off: number; skip: boolean };

export class HeadlessHost implements AgentHost {
  readonly unitPrefix: string;
  private t: HolderTransport;
  private accepts: (id: string) => boolean;
  private stateDir: string;
  private token = randomUUID();
  private live = new Map<string, Live>();
  private locks = new Map<string, string>();
  private logs = new Map<string, SendLog>();
  private reads = new Map<string, ReadState>();
  private chains = new Map<string, Promise<void>>();
  private serials = new Map<string, Promise<void>>();
  private wrote = new Map<string, Map<string, number>>(); // id → entry uuid → the time of its last write
  private resending = new Set<string>();                    // ids whose resend check reads the passed ids now
  // id → request id → the end of its wait: the set_model requests with no answer yet.
  private asks = new Map<string, Map<string, (r: SetModelResult) => void>>();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;                                   // shutdown() ran

  constructor(private opts: HeadlessOpts) {
    // A local transport given by the wiring names the units (localUnitPrefix): the host says the same.
    this.unitPrefix = opts.unitPrefix ?? (opts.transport instanceof LocalTransport ? opts.transport.unitPrefix : DEFAULT_UNIT_PREFIX);
    if (!/^[A-Za-z0-9_-]*$/.test(this.unitPrefix)) throw new Error(`bad unit prefix ${JSON.stringify(this.unitPrefix)}`);
    this.stateDir = resolve(opts.stateDir);
    this.t = opts.transport ?? new LocalTransport(opts);
    this.accepts = opts.accepts ?? (() => true);
    // Before anything else: the transport's clean-ups, each under the worker's lock.
    this.t.sweep((id, f) => {
      if (!this.claim(id)) return false;
      try { f(); } finally { this.release(id); }
      return true;
    });
  }

  // The kind of the transport of this host (the wiring gives the local holder the console's node).
  get transportKind(): HolderTransport["kind"] { return this.t.kind; }

  private paths(id: string) {
    if (!SAFE_ID.test(id)) throw new Error(`bad agent id ${JSON.stringify(id)}`);
    const state = join(this.stateDir, id);
    return { state, read: join(state, "read.json"), log: join(state, "sendlog.json") };
  }

  unit(id: string): string { return `${this.unitPrefix}${id}.scope`; }

  // ── AgentHost ────────────────────────────────────────────────────────────────────────────────

  // The worker was started here once (its folder is there), live or not.
  owns(id: string): boolean { return SAFE_ID.test(id) && this.accepts(id) && this.t.known(id); }

  // Each worker that was started here once (its folder is there), live or not.
  owned(): string[] { return this.t.ids().filter((id) => this.accepts(id)); }

  has(id: string): boolean {
    const l = this.live.get(id);
    return !!l && !l.ending && this.t.liveNow(id);
  }

  async hasSession(id: string): Promise<boolean> {
    try {
      if (this.has(id)) return true;
      if (!this.owns(id)) return false;
      return (await this.t.alive(id)).tool;
    } catch { return false; }
  }

  // After a console restart: the program lives on in its scope. The host reads out.jsonl to its
  // end first (the replays that came while the console was down), then sends the open entries
  // that the relay did not pass. A program that ended while the console was down: its last lines
  // and its exit code go to onEvent and onExit, its scope is stopped, and the result is false.
  // Commands that the relay gave to an older program and that are still open (the last console
  // stopped in a start) are closed and go to onNotResent.
  // A throw (a slow or lost answer of the helper) gets one more try in the same step, so no other
  // step of the id comes between the two; then false. A clean false is final at once, and so is a
  // throw of a host that was shut down (checkOpen). Before the second try, what the first one held
  // goes as after a throw: its live entry and its lock (the second claim takes it again). The read
  // place stays (no line comes twice); an end that the first try took stays in `ended` (its pid
  // mark is gone, so the second try does not take it again) and is reported once; notResent is
  // filled only after the last step that can throw.
  async reattach(id: string): Promise<boolean> {
    if (!SAFE_ID.test(id)) return false;
    const ended: { code?: number | null; killed?: boolean } = {};
    let notResent: Array<{ uuid: string; text: string }> = [];
    let ok = false;
    try {
      ok = await this.serial(id, async () => {
        // A program that kill() stopped and whose end the poll has not taken yet: its end says
        // killed (a move to another login: kill, then a reattach in the resume). Read once, before
        // the tries: a first try can put its own live entry there.
        const killed = this.live.get(id)?.killed ?? false;
        const once = async (): Promise<boolean> => {
          this.checkOpen();
          if (this.has(id)) return true;
          if (!this.owns(id)) return false;
          const a = await this.t.alive(id);
          this.checkOpen();
          if (!a.started || !this.claim(id)) return false;
          if (a.tool) {
            await this.t.attach(id);
            this.checkOpen();
            this.live.set(id, { killed: false });
            await this.drainOut(id);
            this.checkOpen();
            const passed = await this.t.passed(id);
            this.checkOpen();
            try { notResent = this.log(id).closePassedCommands(); } catch (err) { warn(id, "the send log", err); }
            this.tick();
            void this.resend(id, passed);
            return true;
          }
          const code = await this.takeEnd(id, a);
          ended.killed = killed;
          ended.code = code;
          await this.t.stop(id); // the end is taken (its pid file is gone): it is reported also after a shutdown
          return false;
        };
        try { return await once(); } catch (err) {
          if (this.closed) throw err;
          warn(id, "reattach (one more try)", err);
          this.live.delete(id);
          this.release(id);
        }
        return once();
      });
    } catch (err) {
      if (!this.closed) warn(id, "reattach", err);
      this.live.delete(id);
      this.release(id);
      return false;
    }
    if (notResent.length) try { this.opts.onNotResent?.(id, notResent); } catch (err) { warn(id, "onNotResent", err); }
    if ("code" in ended) this.reportExit(id, ended.code ?? null, ended.killed ?? false);
    return ok;
  }

  // A stream takes input at any time: Claude queues a message that comes during a turn.
  inputReady(id: string): boolean { return this.has(id); }

  // Stops the scope (after a spawn of this id that runs now); onExit then says killed.
  kill(id: string): void {
    if (!SAFE_ID.test(id)) return;
    void this.serial(id, () => this.stopNow(id)).catch((err: unknown) => warn(id, "kill", err));
  }

  // "sent": logged, and written or being written (a write that takes longer than sendWaitMs goes
  // on; a frame that the relay does not pass goes again). A program that ends first gets it at its
  // next start (a command "/…" that the relay passed: not again, see SpawnResult). TooLarge: a
  // message above HEADLESS_MAX_BYTES as JSON; nothing logged or written. Never rejects.
  // msgId (the page's line): a msgId that the send log has (open, or taken and kept) adds nothing
  // and gives "sent": the page's outbox gives it again after a console restart.
  // uuid: the uuid of the line (the stream check of wiring.ts gives it, to know the lines of it).
  async send(id: string, text: string, msgId?: string, uuid: string = randomUUID()): Promise<HostSendResult> {
    if (!SAFE_ID.test(id) || !this.has(id)) return "not-live";
    const t = wellFormed(text);
    const json = userLine(uuid, t);
    if (json.length > HEADLESS_MAX_BYTES) return { refused: "too-large", bytes: json.length, limit: HEADLESS_MAX_BYTES }; // ASCII: chars = bytes
    try {
      if (msgId !== undefined && this.log(id).hasMsgId(msgId)) return "sent";
      this.log(id).add(t, { uuid, ...(msgId !== undefined ? { msgId } : {}) });
    } catch (err) { warn(id, "the send log", err); return "not-live"; }
    await within(this.writeEntry(id, uuid, json), this.opts.sendWaitMs ?? 5000, undefined);
    return "sent";
  }

  // ── more than the seam ───────────────────────────────────────────────────────────────────────

  // Starts the program in a new scope. A program of this id that still runs is stopped first,
  // with no onExit. The open entries of the send log go to the new program. Never rejects.
  async spawn(o: SpawnOpts): Promise<SpawnResult> {
    if (!SAFE_ID.test(o.id)) return { ok: false, why: `bad agent id ${JSON.stringify(o.id)}` };
    const bad = refusalOf(o);
    if (bad) return { ok: false, why: bad };
    try {
      return await this.serial(o.id, () => this.start(o));
    } catch (err) {
      this.live.delete(o.id);
      this.release(o.id);
      return { ok: false, why: `the worker ${o.id} did not start: ${messageOf(err)}` };
    }
  }

  // Ends the turn now (an Interrupt). Not in the send log: a program that ended needs none.
  // false: not written in sendWaitMs (a write before it stalls); it is then never written, so it
  // cannot end a later turn.
  async interrupt(id: string): Promise<boolean> {
    if (!SAFE_ID.test(id) || !this.has(id)) return false;
    const wait = this.opts.sendWaitMs ?? 5000;
    if (this.t.interrupt) return within(this.t.interrupt(id).catch(() => false), wait, false);
    const rid = `int-${randomUUID()}`;
    let late = false;
    const w = this.write(id, frame(rid, interruptLine(rid)), () => late).then(() => true, () => false);
    return within(w, wait, false, () => { late = true; });
  }

  // Tells the program its model, and waits for its answer (modelWaitMs). Not in the send log: the
  // next start has the model in its arguments. A write that did not start in this time is never
  // done, so an old pick cannot come after a newer one. A program that ends, the close of the
  // worker and the end of this console end the wait at once. With "no-answer" the program can have
  // the model: its next init says which one it has.
  async setModel(id: string, model: string): Promise<SetModelResult> {
    if (!SAFE_ID.test(id) || !this.has(id)) return { ok: false, why: "not-live" };
    const rid = `mod-${randomUUID()}`;
    const none: SetModelResult = { ok: false, why: "no-answer" };
    const open = this.asks.get(id) ?? new Map<string, (r: SetModelResult) => void>();
    this.asks.set(id, open);
    let over = false;
    try {
      const answer = new Promise<SetModelResult>((done) => { open.set(rid, done); });
      this.write(id, frame(rid, setModelLine(rid, model)), () => over).catch((err: unknown) => {
        if (!over) warn(id, "set_model", err);
        open.get(rid)?.(none);
      });
      return await within(answer, this.opts.modelWaitMs ?? 15_000, none);
    } catch (err) {
      warn(id, "set_model", err); // the frame: a model text that is too long
      return none;
    } finally {
      over = true;
      open.delete(rid);
      if (open.size === 0 && this.asks.get(id) === open) this.asks.delete(id);
    }
  }

  // As kill(), and waits until the scope is gone.
  async stop(id: string): Promise<void> {
    if (!SAFE_ID.test(id)) return;
    await this.serial(id, () => this.stopNow(id)).catch((err: unknown) => warn(id, "stop", err));
  }

  // The close of the worker: the program and both folders go, with no onExit. (Its session file
  // stays, as for a terminal worker.) "held": another console holds it; nothing changed.
  async remove(id: string): Promise<RemoveResult> {
    if (!SAFE_ID.test(id)) return "failed";
    const l = this.live.get(id);
    if (l) l.ending = true; // a program that ends during the stop gives no onExit
    return this.serial(id, async (): Promise<RemoveResult> => {
      if (this.t.known(id) && !this.claim(id)) {
        if (l && this.live.get(id) === l) l.ending = false;
        return "held";
      }
      this.live.delete(id);
      this.endAsks(id);
      await this.t.stop(id);
      this.release(id);
      for (const m of [this.logs, this.reads, this.wrote]) m.delete(id);
      await this.t.purge(id);
      rmSync(this.paths(id).state, { recursive: true, force: true });
      return "removed";
    }).catch((err: unknown) => { warn(id, "remove", err); return "failed" as const; });
  }

  // The stop of a worker that this host does not run (a console with the flag off): writer.lock
  // first, as remove() ("held": another console runs it; nothing changed). Then, in the same step,
  // the stop of its scope and one read of its pid file: a program that still runs gives "failed",
  // and nothing of it is taken here (no FIFO, no live entry, no poll: a pid file that came after
  // an earlier look changes nothing). Else its end is taken here (its last lines, its exit; its pid
  // file goes, so a later boot does not report it again). The lock goes in each case.
  async stopAsWriter(id: string): Promise<StopResult> {
    if (!SAFE_ID.test(id)) return "failed";
    const ended: { code?: number | null } = {};
    const r = await this.serial(id, async (): Promise<StopResult> => {
      if (this.t.known(id) && !this.claim(id)) return "held";
      try {
        await this.stopNow(id);
        // The helper's holder ends with hkill: a holder that lives on is a stop that failed. (A
        // local holder can stay after its tool: only its tool counts.)
        const helper = this.t.kind === "helper";
        const a = this.owns(id) || helper ? await this.t.alive(id) : null;
        if (this.has(id) || a?.tool || (helper && a?.holder)) return "failed";
        if (a?.started) ended.code = await this.takeEnd(id, a);
        return "stopped";
      } finally { this.release(id); }
    }).catch((err: unknown) => { warn(id, "stop", err); this.release(id); return "failed" as const; });
    if ("code" in ended) this.reportExit(id, ended.code ?? null, true);
    return r;
  }

  // The end of the program's err.log (the last 64 KiB, of every start of this id); "" when there
  // is none or it cannot be read.
  async errTail(id: string): Promise<string> {
    if (!SAFE_ID.test(id)) return "";
    return this.t.errTail(id).catch(() => "");
  }

  // The last `lines` lines of err.log for the page (GET /api/agents/:id/log), each one clean
  // (cleanLogLine). A read that fails rejects (errTail above gives "" for it).
  async logTail(id: string, lines: number): Promise<string[]> {
    if (!SAFE_ID.test(id)) return [];
    const parts = (await this.t.errTail(id)).split("\n");
    if (parts.at(-1) === "") parts.pop();
    return parts.slice(Math.max(0, parts.length - lines)).map(cleanLogLine);
  }

  // The send log has this msgId (send() adds nothing for it).
  hasMsgId(id: string, msgId: string): boolean {
    try { return SAFE_ID.test(id) && this.log(id).hasMsgId(msgId); } catch { return false; }
  }

  // The messages that Claude did not take yet, oldest first.
  pending(id: string): SendEntry[] {
    try { return SAFE_ID.test(id) ? this.log(id).open() : []; } catch { return []; }
  }

  // The console stops: the programs live on. A start or a reattach in progress stops at its next
  // step (the next console reattaches the program, if it started).
  shutdown(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const id of [...this.locks.keys()]) this.release(id);
    this.t.close();
    this.live.clear();
  }

  // ── inside ───────────────────────────────────────────────────────────────────────────────────

  // One step of a worker at a time: each starts when the one before it ended.
  private serial<T>(id: string, f: () => Promise<T>): Promise<T> {
    const prev = this.serials.get(id) ?? Promise.resolve();
    const p = prev.then(f);
    const tail = p.then(() => {}, () => {});
    this.serials.set(id, tail);
    void tail.then(() => { if (this.serials.get(id) === tail) this.serials.delete(id); });
    return p;
  }

  // After each wait of a start or a reattach: a host that was shut down does nothing more (it
  // holds no lock now).
  private checkOpen(): void {
    if (this.closed) throw new Error(CONSOLE_STOPS);
  }

  private async start(o: SpawnOpts): Promise<SpawnResult> {
    const id = o.id;
    this.checkOpen();
    ownDir(dirname(this.t.lockFile(id)));
    ownDir(this.paths(id).state);
    if (!this.claim(id)) return { ok: false, why: `${HELD_WHY} ${id}` };
    this.live.delete(id);
    this.endAsks(id);
    await this.t.stop(id);
    this.checkOpen();
    await this.t.drainBefore(id);
    await this.drainOut(id); // the lines of a program that ended while the console was down
    this.checkOpen();
    // The entries that the relay gave to the last program (a command of them is not sent again).
    const passed = await this.t.passed(id);
    this.checkOpen();
    try { this.log(id).markPassed(passed); } catch (err) { warn(id, "the send log", err); }
    this.wrote.delete(id);
    // A new generation, the env, the start; a close during the wait for the pid stops it.
    const before = this.t.genNow(id);
    let r: LaunchResult;
    try { r = await this.t.launch({ id, cwd: o.cwd, command: o.command, args: o.args, env: o.env, ...(o.claude ? { claude: o.claude } : {}) }); }
    finally { this.newGen(id, before); }
    if (!r.ok) {
      this.release(id);
      return { ok: false, why: `the worker ${id} did not start: ${r.why}`, code: r.code };
    }
    this.live.set(id, { killed: false });
    let notResent: Array<{ uuid: string; text: string }> = [];
    try { notResent = this.log(id).closePassedCommands(); } catch (err) { warn(id, "the send log", err); }
    this.tick();
    void this.resend(id, new Set());
    return { ok: true, notResent };
  }

  private async stopNow(id: string): Promise<void> {
    const l = this.live.get(id);
    if (l) l.killed = true;
    await this.t.stop(id);
  }

  // The program ended (poll saw it): its last lines, then the stop of its scope (a process of it
  // in another session lives on until then), then onExit.
  private async finish(id: string, l: Live): Promise<void> {
    if (l.ending || l.checking || this.live.get(id) !== l) return;
    l.checking = true;
    let code: number | null;
    try { code = await this.t.exitCode(id).catch(() => null); } finally { l.checking = false; }
    if (l.ending || this.live.get(id) !== l) return;
    if (code === null) {
      l.deadAt ??= Date.now();
      if (Date.now() - l.deadAt < EXIT_FILE_WAIT_MS) return;
    }
    l.ending = true;
    const ended: { code?: number | null } = {};
    await this.serial(id, async () => {
      if (this.live.get(id) !== l) return; // removed, or started again
      await this.drainOut(id);
      if (this.live.get(id) !== l) return;
      ended.code = await this.closeDead(id);
      await this.t.stop(id);
    }).catch((err: unknown) => warn(id, "the end of the program", err));
    if ("code" in ended) this.reportExit(id, ended.code ?? null, l.killed);
  }

  // The end of a program that does not run (a.started): its exit code (when no holder can write
  // it, as in another boot, no wait: the program ended with the machine), its last lines; then
  // closeDead.
  private async takeEnd(id: string, a: Alive): Promise<number | null> {
    const deadline = a.holder ? Date.now() + EXIT_FILE_WAIT_MS : 0;
    while ((await this.t.exitCode(id)) === null && Date.now() < deadline) {
      await sleep(50);
      this.checkOpen();
    }
    await this.drainOut(id);
    this.checkOpen();
    return this.closeDead(id);
  }

  // Nothing of a program that ended stays live here; the transport marks its end taken (local:
  // its pid file goes), so it is reported once.
  private async closeDead(id: string): Promise<number | null> {
    const code = await this.t.exitCode(id);
    this.live.delete(id);
    this.release(id);
    this.t.taken(id);
    return code;
  }

  private reportExit(id: string, code: number | null, killed: boolean): void {
    try { this.opts.onExit?.(id, code, killed); } catch (err) { warn(id, "onExit", err); }
  }

  private log(id: string): SendLog {
    let l = this.logs.get(id);
    if (!l) { // its folder: start() makes it (a read of a worker that never started makes none)
      l = new SendLog(this.paths(id).log);
      this.logs.set(id, l);
    }
    return l;
  }

  // The open entries, oldest first; skip: the ones that the relay passed already. A command that
  // the relay gave to an older program is never written (its close failed or did not run yet).
  private async resend(id: string, skip: ReadonlySet<string>): Promise<void> {
    try {
      for (const e of this.log(id).open()) {
        if (!this.has(id)) return;
        if (skip.has(e.uuid) || passedCommand(e)) { this.noteWrite(id, e.uuid); continue; }
        await this.writeEntry(id, e.uuid, userLine(e.uuid, e.text));
      }
    } catch (err) { warn(id, "resend", err); }
  }

  // A frame that the relay did not pass (a cut or dropped write): again, after resendMs. One look
  // at the passed ids per worker at a time; the due entries are taken again after it.
  private resendDue(id: string): void {
    if (this.chains.has(id) || this.resending.has(id)) return; // a write runs, or a look
    if (this.due(id).length === 0) return;
    this.resending.add(id);
    void (async () => {
      try {
        const passed = await this.t.passed(id);
        if (!this.has(id) || this.chains.has(id)) return;
        for (const e of this.due(id)) {
          if (passed.has(e.uuid) || passedCommand(e)) this.noteWrite(id, e.uuid); // in Claude's queue, or never again
          else void this.writeEntry(id, e.uuid, userLine(e.uuid, e.text));
        }
      } catch (err) { warn(id, "resend", err); } finally { this.resending.delete(id); }
    })();
  }

  // The open entries with no write in the last resendMs.
  private due(id: string): SendEntry[] {
    const every = this.opts.resendMs ?? 30_000;
    const now = Date.now();
    const wrote = this.wrote.get(id);
    return this.log(id).open().filter((e) => now - (wrote?.get(e.uuid) ?? 0) >= every);
  }

  private noteWrite(id: string, uuid: string): void {
    let m = this.wrote.get(id);
    if (!m) { m = new Map(); this.wrote.set(id, m); }
    m.set(uuid, Date.now());
  }

  // Never rejects: a write that stops is given again by the resend.
  private writeEntry(id: string, uuid: string, json: string): Promise<void> {
    this.noteWrite(id, uuid);
    let buf: Buffer;
    try { buf = frame(uuid, json); } catch (err) { warn(id, "a logged message", err); return Promise.resolve(); }
    return this.write(id, buf).catch((err: unknown) => warn(id, "the write stopped; it goes again", err));
  }

  // cancelled: true when its wait ended (the write then stops before its next byte).
  private write(id: string, buf: Buffer, cancelled?: () => boolean): Promise<void> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const p = prev.then(() => this.t.write(id, buf, cancelled));
    const tail = p.catch(() => {});
    this.chains.set(id, tail);
    void tail.then(() => { if (this.chains.get(id) === tail) this.chains.delete(id); });
    return p;
  }

  // The one writer of a worker: writer.lock holds "<boot id> <pid> <start time> <token>" of its
  // console. A lock of a process that ended (also one of another boot: its pid and start time can
  // be ours now) is moved aside and taken; a lock that another console made in the meantime is
  // put back.
  private claim(id: string): boolean {
    if (this.locks.has(id)) return true;
    const file = this.t.lockFile(id);
    const mine = `${BOOT_ID} ${process.pid} ${SELF_START} ${this.token}\n`;
    for (let i = 0; i < 3; i++) {
      try {
        writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
        this.locks.set(id, mine);
        return true;
      } catch (err) { if (codeOf(err) !== "EEXIST") return false; }
      let seen: string;
      try { seen = readFileSync(file, "utf8"); } catch { continue; }
      if (lockLive(seen)) return false; // another console, or another host here
      const aside = `${file}.${this.token}`;
      try { renameSync(file, aside); } catch { continue; }
      let moved = "";
      try { moved = readFileSync(aside, "utf8"); } catch { /* gone */ }
      if (moved !== seen) { try { linkSync(aside, file); } catch { /* a third console holds it now */ } }
      rmSync(aside, { force: true });
    }
    return false;
  }

  // No answer comes any more: the program ended, or this console leaves it.
  private endAsks(id: string): void {
    for (const done of [...(this.asks.get(id)?.values() ?? [])]) done({ ok: false, why: "no-answer" });
  }

  // The console's handles of the worker (local: its FIFO fd), then its lock.
  private release(id: string): void {
    this.endAsks(id);
    this.t.detach(id);
    const mine = this.locks.get(id);
    this.locks.delete(id);
    if (!mine) return;
    try {
      const file = this.t.lockFile(id);
      if (readFileSync(file, "utf8") === mine) rmSync(file, { force: true });
    } catch { /* gone */ }
  }

  private tick(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => this.poll(), this.opts.tickMs ?? 500);
    this.timer.unref?.();
  }

  private poll(): void {
    for (const [id, l] of [...this.live]) {
      if (this.closed) return;
      if (l.ending) continue;
      try {
        this.readChunk(id);
        if (!this.t.liveNow(id)) void this.finish(id, l);
        else this.resendDue(id);
      } catch (err) {
        warn(id, "poll", err);
      }
    }
  }

  // A launch made a new generation: the read place is its start (read.json says so at once).
  private newGen(id: string, before: string | null): void {
    const gen = this.t.genNow(id);
    if (gen === null || gen === before) return;
    const r: ReadState = { gen, ino: -1, off: 0, skip: false };
    this.reads.set(id, r);
    try { this.saveRead(id, r); } catch (err) { warn(id, "the read place", err); }
  }

  private readState(id: string): ReadState {
    let r = this.reads.get(id);
    if (!r) {
      r = { gen: "", ino: -1, off: 0, skip: false };
      try {
        const v = JSON.parse(readFileSync(this.paths(id).read, "utf8")) as Partial<ReadState>;
        if (typeof v.gen === "string" && (v.ino === undefined || typeof v.ino === "number") && typeof v.off === "number" && v.off >= 0) {
          r = { gen: v.gen, ino: v.ino, off: v.off, skip: v.skip === true };
        }
      } catch { /* none yet */ }
      this.reads.set(id, r);
    }
    return r;
  }

  private saveRead(id: string, r: ReadState): void { atomicWrite(this.paths(id).read, JSON.stringify(r)); }

  // All of out.jsonl, one chunk at a time, with a turn of the event loop between chunks. A
  // transport with a stream (more) gets the time to give the rest.
  private async drainOut(id: string): Promise<void> {
    for (let i = 0; i < 100_000 && !this.closed; i++) {
      if (!this.readChunk(id) && !(await this.more(id))) return;
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  private async more(id: string): Promise<boolean> {
    try { return (await this.t.more?.(id)) ?? false; } catch { return false; }
  }

  // One chunk of whole lines from the saved place; true: it moved on. Another generation, another
  // file or a shorter file than the offset: from where the transport says (local: 0).
  private readChunk(id: string): boolean {
    let r = this.readState(id);
    const p = this.t.peek(id, r.gen, r.off, CHUNK, r.ino);
    if (!p) return false;
    if (p.gen !== r.gen || p.from !== r.off || p.ino !== r.ino) {
      r = { gen: p.gen, ino: p.ino, off: p.from, skip: false };
      this.reads.set(id, r);
    }
    const avail = p.size - r.off;
    if (avail <= 0) return false;
    let want = Math.min(avail, CHUNK);
    let buf = p.buf;
    if (buf.length === 0) return false;
    if (r.skip) { // the rest of a line above MAX_LINE
      const nl = buf.indexOf(0x0a);
      r.off += nl < 0 ? buf.length : nl + 1;
      if (nl >= 0) r.skip = false;
      this.saveRead(id, r);
      return true;
    }
    if (buf[0] === 0) { // the freed part (trimOut) reads as NULs: no output line, no warning
      const k = buf.findIndex((b) => b !== 0);
      r.off += k < 0 ? buf.length : k;
      this.saveRead(id, r);
      return true;
    }
    let cut = buf.lastIndexOf(0x0a);
    while (cut < 0 && want < avail && want < MAX_LINE) {
      want = Math.min(avail, want * 2, MAX_LINE);
      const q = this.t.peek(id, r.gen, r.off, want, r.ino);
      if (!q || q.gen !== r.gen || q.from !== r.off || q.ino !== r.ino) return false; // the file changed: the next read looks again
      buf = q.buf;
      cut = buf.lastIndexOf(0x0a);
    }
    if (cut < 0) {
      if (buf.length < MAX_LINE) return false; // a cut last line: it waits for its end
      warn(id, `an output line above ${MAX_LINE} bytes: skipped`);
      r.off += buf.length;
      r.skip = true;
      this.saveRead(id, r);
      return true;
    }
    for (const raw of buf.subarray(0, cut).toString("utf8").split("\n")) {
      if (!raw) continue;
      if (this.opts.onRaw) { try { this.opts.onRaw(id, raw); } catch (err) { warn(id, "onRaw", err); } }
      const e = parseEvent(raw);
      if (e) this.onLine(id, e);
    }
    r.off += cut + 1;
    this.saveRead(id, r);
    this.t.consumed(id, r.gen, r.off);
    return true;
  }

  private onLine(id: string, e: StreamEvent): void {
    if (e.kind === "ack" && !e.local) {
      try { this.log(id).ackReplay(e.uuid, e.text); } catch (err) { warn(id, "ack", err); }
    }
    // An input that gets no replay: Claude ends its command_lifecycle (also for a replayed one).
    if (e.kind === "lifecycle" && e.commandUuid && (e.state === "completed" || e.state === "cancelled")) {
      try { this.log(id).ackCommand(e.commandUuid); } catch (err) { warn(id, "ack", err); }
    }
    // The answer to a set_model of this console (an interrupt's answer has no wait here).
    if (e.kind === "control" && e.requestId !== null) this.asks.get(id)?.get(e.requestId)?.(answerOf(e));
    try { this.opts.onEvent?.(id, e); } catch (err) { warn(id, "onEvent", err); }
  }
}

// The text of a refusal goes to the page: one clean line of at most 200 characters.
function answerOf(e: Extract<StreamEvent, { kind: "control" }>): SetModelResult {
  if (e.ok) return { ok: true };
  const text = cleanLogLine((e.error ?? "").replace(/\s+/g, " ")).trim().slice(0, 200);
  return { ok: false, why: "refused", ...(text ? { text } : {}) };
}

// The start time of this process (field 22 of /proc/self/stat): with the pid, it names this
// console in writer.lock.
const SELF_START = (() => {
  try {
    const s = readFileSync("/proc/self/stat", "utf8");
    return s.slice(s.lastIndexOf(") ") + 2).split(" ")[19] ?? "0";
  } catch { return "0"; }
})();

// writer.lock names a console that lives (in this boot).
function lockLive(text: string): boolean {
  const [boot, pid, start] = text.trim().split(" ");
  return boot === BOOT_ID && processLives(Number(pid), start ?? "");
}

// A command ("/…") that the relay gave to an older program (marked at a start): never sent again.
const passedCommand = (e: SendEntry) => e.slash && e.passed === true;

// The command and environment of a program: no shell code, no NUL, no option in place of the
// command (env -i reads a "NAME=VALUE" there as one more variable). The one sign-in's launch has
// no command (the helper picks the binary): "" only.
function refusalOf(o: SpawnOpts): string | null {
  if (o.claude ? o.command !== "" : !o.command || o.command.startsWith("-") || o.command.includes("=")) return `bad command ${JSON.stringify(o.command)}`;
  if ([o.command, o.cwd, ...o.args, ...(o.claude?.clone ? [o.claude.clone] : [])].some((s) => s.includes("\0"))) return "a NUL byte in the command";
  for (const [k, v] of Object.entries(o.env)) {
    if (v === undefined) continue;
    if (!/^[^=\0]+$/.test(k)) return `bad environment name ${JSON.stringify(k)}`;
    if (SHELL_CODE_ENV.test(k)) return `the environment holds ${k}: a shell runs it`;
    if (v.includes("\0")) return `a NUL byte in the value of ${k}`;
  }
  return null;
}

// p, or `fallback` after ms (p goes on; onLate runs first).
function within<T>(p: Promise<T>, ms: number, fallback: T, onLate?: () => void): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const late = new Promise<T>((r) => { t = setTimeout(() => { onLate?.(); r(fallback); }, ms); t.unref?.(); });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}
