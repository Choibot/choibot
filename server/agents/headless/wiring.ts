// server/agents/headless/wiring.ts — the agents with no terminal in the product, behind two env
// switches: AGENT_HEADLESS=1 (the workers) and AGENT_HEADLESS_LEADS=1 (the leads). Off by default:
// with both off, nothing here runs (no host is registered, headless() is null), and every path of
// the console is as before.
//
// The hosts per account (setupHeadless, at boot): basic protection has one local transport for
// every id. Strong protection has the helper (HelperTransport) of each account whose caps has the
// h-verbs: the workers' account, and the second account (the persistent agents) when it is set.
// An account with no such helper has no transport: its agents start in a terminal, and the Server
// page shows one warning (health/warn.ts HEADLESS_HELPER_OLD). hostFor() routes an id to the host
// of its account.
//
// With a switch on:
//   - a new agent that eligible() takes (Claude, not terminal:true, a worker with AGENT_HEADLESS=1
//     or a lead with AGENT_HEADLESS_LEADS=1, an own clone only through a helper) starts as
//     `claude -p` with a message stream (host.ts, launch.ts), with the same args, env and hook
//     settings as in a terminal, plus crossSessionInbound "accept" in its --settings (a message of
//     another agent comes in with no approval hold; spike P6). The record says host "headless".
//   - its hooks post to the console as for a terminal worker (SessionStart, UserPromptSubmit,
//     Stop: spike P3). An interrupted turn has no Stop hook, and -p has no Notification: at a
//     `result` the console posts a Notification hook itself when the record still says running.
//   - at boot, reattach() of EACH worker that the host owns, also when hasSession() is false:
//     the last lines and the exit code of a program that ended while the console was down.
//   - the stream check: after a send to a live worker that is not in a turn, an init and an ack
//     must come within 30 s. Else one log line (with Claude's version), and new workers start in
//     a terminal until the console restarts.
//   - the one sign-in (onesignin.ts) while it is active: the start is the helper's `hspawn-claude`
//     (launch.ts). Its 78 "no Claude sign-in" is an exit 78 of the program, at the start (the
//     helper started nothing) as at the end: the exit handler holds the agent (exit.ts).
//   - the end of a lead's program (not a kill, not the holder's 78 "no Claude sign-in"): the new
//     part of its err.log and its last error result say why (stopwhy.ts classifyStop). A limit or
//     a model → the stop mark, as the hook route gives a terminal lead; sign-out words before any
//     init of this start → the LoginHold holds the lead (the card of its login shows).
//   - a worker at its usage limit is a row in the limit ticket (its record's stop mark, as for a
//     terminal worker). A headless worker has no own Continue: when its login has room again, the
//     console tells it to go on, one worker each 30 s (startAutoContinue).
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addHost, TOO_LARGE_TEXT, type AgentHost, type HostSendResult } from "../host.js";
import { HeadlessHost, SHELL_CODE_ENV, cleanLogLine, type HeadlessOpts, type RemoveResult } from "./host.js";
import { HelperTransport } from "./helper.js";
import { DEFAULT_UNIT_PREFIX, LocalTransport } from "./local.js";
import type { HolderTransport } from "./transport.js";
import type { StreamEvent } from "./stream.js";
import { helperLaunchOf, STREAM_FLAGS } from "../launch.js";
import { oneSignInMode, oneSignInSwitch } from "../onesignin.js";
import { helperCaps, type AgentExec, type Caps } from "../terminal.js";
import { kindRunsAsChief, runsAsChief } from "../../chief/chiefaccount.js";
import { hardenedDeployment } from "../../chief/hardened.js";
import { HEADLESS_HELPER_OLD, type Warning } from "../../health/warn.js";
import type { AgentRecord, SessionStore } from "../store.js";
import { writeFileNoFollow } from "../nofollow.js";
import { resolveAppDataDir } from "../../defaults.js";
import { DEFAULT_ACCOUNT } from "../accounts.js";
import { hasRoom } from "../loginuse.js";
import type { LimitAgents } from "../../chief/limit/service.js";
import { classifyStop } from "../stopwhy.js";

type Env = Record<string, string | undefined>;

// The switch of the workers: exactly "1". Anything else (absent, "0", "true") is off.
export function headlessWanted(env: Env = process.env): boolean {
  return env.AGENT_HEADLESS === "1";
}

// The switch of the leads: "1" (spaces trimmed). Anything else is off: the leads keep their terminal.
export function leadsHeadlessWanted(env: Env = process.env): boolean {
  return env.AGENT_HEADLESS_LEADS?.trim() === "1";
}

// The hosts' folders: AGENT_HEADLESS_DIR, else <the console's data dir>/headless. The second
// account's host keeps its run marks in its own state folder (never in the helper's folders).
export function headlessDirs(env: Env = process.env): { runDir: string; stateDir: string; chiefStateDir: string } {
  const root = env.AGENT_HEADLESS_DIR?.trim() || join(resolveAppDataDir(env), "headless");
  return { runDir: join(root, "run"), stateDir: join(root, "state"), chiefStateDir: join(root, "chief-state") };
}

export { STREAM_FLAGS };

// A message of another agent (SendMessage) comes in with no approval hold: in the worker's own
// --settings file (the hook settings that prepare() wrote).
export async function acceptInbound(settingsPath: string): Promise<void> {
  const cur = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
  if (typeof cur !== "object" || cur === null || Array.isArray(cur)) throw new Error(`${settingsPath} is not a settings object`);
  if ((cur as Record<string, unknown>).crossSessionInbound === "accept") return;
  await writeFileNoFollow(settingsPath, JSON.stringify({ ...cur, crossSessionInbound: "accept" }));
}

// The env of the program: the names that a shell reads as code go (the host refuses them).
export function streamEnv(env: Record<string, string>): { env: Record<string, string>; dropped: string[] } {
  const out: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (SHELL_CODE_ENV.test(k)) dropped.push(k);
    else out[k] = v;
  }
  return { env: out, dropped };
}

// The part of err.log that came after `before` (two tails of the same file; a tail that moved
// past the old one is all new).
function newPart(before: string, after: string): string {
  if (!before) return after;
  if (after.startsWith(before)) return after.slice(before.length);
  const mark = before.slice(-256);
  const at = after.indexOf(mark);
  return at >= 0 ? after.slice(at + mark.length) : after;
}

// The words to the user for messages that nothing sends again (a restart, or a lead's start in its
// terminal after a run with no terminal).
function notResentText(items: Array<{ text: string }>): string {
  const list = items.map((i) => `"${short(i.text)}"`).join(", ");
  return `Not sent again after a restart: ${list}. Send it again if it is still needed.`;
}

// The text of a command that was not sent again, in one short line.
function short(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

export type WiringDeps = {
  // The env of an agent program, as for a terminal agent (terminal.ts agentEnvOf).
  agentEnv: (id: string, extra?: Record<string, string>) => Record<string, string>;
  // The exit of a program, as the terminal's onExit (exit.ts agentExitHandler).
  onExit: (id: string, code: number, killed: boolean) => void;
  // The hold of a start that the helper ended with 78 before any start (exit.ts held), with the
  // task of that start. index.ts gives it; with none, the 78 goes to onExit.
  held?: (id: string, prompt: string) => void;
  load: (id: string) => Promise<AgentRecord | null>;
  // A hook of the worker, posted by the console (the same route as Claude's own hooks).
  postHook: (id: string, token: string, body: Record<string, unknown>) => Promise<void>;
  // An error of the worker that the user must see (the notifier: Telegram and the list).
  tellUser: (id: string, text: string) => void;
  log?: (line: string) => void;
  // The transport of each account (setupHeadless). No chief: the second account's agents start
  // in a terminal (an id of the second account stays on the agent host).
  accounts: HeadlessAccounts;
  workers: boolean;               // AGENT_HEADLESS=1: new workers start headless
  leads: boolean;                 // AGENT_HEADLESS_LEADS=1: new leads start headless
  env?: Env;                      // the env of the account checks (runsAsChief); default process.env
  host?: Partial<HeadlessOpts>;    // tests: tick, folders, unit prefix
  chiefStateDir?: string;         // tests: the second account's state folder
  settleMs?: number;              // a `result` with no new turn this long → idle (1 s)
  checkMs?: number;               // the stream check's limit (30 s)
  now?: () => number;
  // The end of a lead's program said why (see the top): its stop mark, as the hook route writes
  // it for a terminal lead (store.ts `stop`, the agent-stop event).
  leadStop?: (id: string, stop: { why: "limit" | "model"; text: string }) => Promise<void>;
  // Sign-out words before any init: the LoginHold of index.ts holds the lead on its login.
  holdLogin?: (id: string, login: string) => Promise<void>;
};

type State = {
  known: boolean;          // busy is known (a start or a result since this console took it)
  busy: boolean;           // in a turn (init or ack since the last result)
  sessionId: string | null;
  version: string | null;  // Claude's version, from its last init
  lastSend: number;
  settle?: NodeJS.Timeout;
  watch?: { timer: NodeJS.Timeout; init: boolean; ack: boolean };
  // A lead's start: its login, an init in this start, its last error result, and the tail of
  // err.log before the start (the end reads only the new part).
  lead?: { login: string; init: boolean; errorText?: string; errBefore: string };
};

// The holder's exit code when the agent account has no Claude sign-in (the helper contract): it
// goes to onExit as it is, and it is never classified here.
export const HOLDER_NO_SIGN_IN = 78;

// The outcome of a launch that did not throw (HeadlessWiring.launch).
export type LaunchOutcome = "started" | "no-sign-in";

const STOP_TEXT_MAX = 200;

const SETTLE_MS = 1000;
const CHECK_MS = 30_000;
const GO_ON_GUARD_MS = 60_000;     // a go-on of the console in this window: no second one
const AUTO_RETRY_MS = 10 * 60_000; // the auto-continue tries one worker again after this long

export type LaunchOpts = { cwd: string; command: string; args: string[]; env?: Record<string, string>; settingsPath?: string };

// The transport of each account: the workers' account always; the second account (strong
// protection, CHIEF_PERSISTENT_UID) only with its own helper.
export type HeadlessAccounts = { agent: HolderTransport; chief?: HolderTransport };

// The answers of HeadlessWiring.whyTerminal: why a new agent starts in a terminal.
export const WHY_TERMINAL = {
  checkFailed: "The stream check failed: new agents start in a terminal until the console restarts.",
  notClaude: "Only Claude agents can run with no terminal.",
  chosen: "This agent keeps its terminal (your choice).",
  workersOff: "New workers start in a terminal (the switch of headless workers is off).",
  leadsOff: "New leads start in a terminal (the switch of headless leads is off).",
  kind: "The fleet master and the Coordinator keep their terminal.",
  noHelper: "This server's helper cannot run the agents of this account with no terminal.",
  clone: "An agent with its own clone runs with no terminal only through the helper of strong protection.",
  secondAccount: "Leads of the second account keep their terminal for now.",
  needsOneSignIn: "This lead keeps its terminal until you sign in to Claude once for your lead and your helpers.",
} as const;

// A lead of the second account on a helper runs with no terminal only with the one sign-in active:
// that helper starts Claude for its account only through `hspawn-claude` (the piece H contract),
// and launch.ts gives that verb only while the one sign-in is active. The reason: main's text with
// the switch CLAUDE_ONE_SIGN_IN off (no sign-in to offer), the sign-in text with it on. This rule
// ends when the one sign-in is the only mode.
export function leadNeedsOneSignIn(chief: boolean, t: Pick<HolderTransport, "kind">, mode: { switchOn: boolean; active: boolean }): string | null {
  if (!chief || t.kind !== "helper" || mode.active) return null;
  return mode.switchOn ? WHY_TERMINAL.needsOneSignIn : WHY_TERMINAL.secondAccount;
}

export class HeadlessWiring {
  // The host of the workers' account (and of every id with no second account's host).
  readonly host: HeadlessHost;
  // What hostOf() answers for a headless worker: the host, with a send that the stream check sees.
  readonly seam: AgentHost;
  // The host of the second account's agents, or null (no chief transport).
  readonly chiefHost: HeadlessHost | null;
  readonly chiefSeam: AgentHost | null;
  private states = new Map<string, State>();
  private goOns = new Map<string, number>();
  private tried = new Map<string, number>();
  private failed: { version: string | null; at: number } | null = null;
  private lastVersion: string | null = null;
  private ticking = false;
  // The ids whose launch is open, each with "the user stopped it after the launch began" (review
  // M3). An id stays here after a "no-sign-in" launch until held() reads it.
  private opened = new Map<string, boolean>();
  private loop: NodeJS.Timeout | null = null;
  private log: (line: string) => void;

  constructor(private d: WiringDeps) {
    this.log = d.log ?? ((l) => console.warn(l));
    const dirs = headlessDirs(d.env);
    const runDir = d.host?.runDir ?? dirs.runDir;
    const stateDir = d.host?.stateDir ?? dirs.stateDir;
    const chiefStateDir = d.chiefStateDir ?? dirs.chiefStateDir;
    const chief = d.accounts.chief;
    for (const dir of [runDir, stateDir, ...(chief ? [chiefStateDir] : [])]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Each host owns only the ids of its account (accepts filters owns and owned; the routing of
    // every other call is hostFor).
    const make = (transport: HolderTransport, dir: string, accepts: (id: string) => boolean) => new HeadlessHost({
      ...d.host, runDir, stateDir: dir, transport, accepts,
      onEvent: (id, e) => this.onEvent(id, e),
      onExit: (id, code, killed) => this.onExit(id, code, killed),
      onNotResent: (id, items) => this.notResent(id, items),
    });
    this.chiefHost = chief ? make(chief, chiefStateDir, (id) => this.chiefOf(id)) : null;
    this.host = make(d.accounts.agent, stateDir, (id) => !(chief && this.chiefOf(id)));
    this.seam = this.seamOf(this.host);
    this.chiefSeam = this.chiefHost ? this.seamOf(this.chiefHost) : null;
  }

  private seamOf(h: HeadlessHost): AgentHost {
    return {
      owns: (id) => h.owns(id),
      has: (id) => h.has(id),
      hasSession: (id) => h.hasSession(id),
      reattach: (id) => h.reattach(id),
      inputReady: (id) => h.inputReady(id),
      kill: (id) => h.kill(id),
      interrupt: (id) => h.interrupt(id),
      send: (id, text, msgId) => this.send(id, text, msgId),
      hasLine: (id, msgId) => this.hostFor(id).hasMsgId(id, msgId),
    };
  }

  // An id of the second account (strong protection with CHIEF_PERSISTENT_UID).
  private chiefOf(id: string): boolean { return runsAsChief(id, this.d.env); }

  // The host of an id: the second account's host for its ids when that host is there, else the
  // workers' host.
  hostFor(id: string): HeadlessHost {
    return this.chiefHost && this.chiefOf(id) ? this.chiefHost : this.host;
  }

  // The host that owns the scope of an id that an earlier run left: as hostFor, but an id of the
  // second account with no host of that account here goes to the host of no wiring of that account
  // (hostOff): the workers' host would answer "stopped" for an id that it does not own.
  ownerHost(id: string): HeadlessHost | null {
    return this.chiefOf(id) && !this.chiefHost ? hostOff(id) : this.hostFor(id);
  }

  private hosts(): HeadlessHost[] { return this.chiefHost ? [this.host, this.chiefHost] : [this.host]; }

  private state(id: string): State {
    let s = this.states.get(id);
    if (!s) { s = { known: false, busy: false, sessionId: null, version: null, lastSend: 0 }; this.states.set(id, s); }
    return s;
  }

  private now(): number { return (this.d.now ?? Date.now)(); }

  // Why a new agent starts in a terminal, or null: it starts headless. eligible() and every page
  // that tells the user read this one answer. Not after a failed stream check; Claude only; never
  // terminal:true; a worker (no kind, or "issue") with the workers' switch, a lead with the leads'
  // switch (the fleet master and the coordinator keep their terminal); its account has a
  // transport; a lead of the second account on a helper only with the one sign-in active
  // (leadNeedsOneSignIn); an own clone only through a helper (the local transport has no clone
  // launcher).
  whyTerminal(rec: Pick<AgentRecord, "runtime" | "kind" | "clone" | "terminal">): string | null {
    if (this.failed) return WHY_TERMINAL.checkFailed;
    if ((rec.runtime ?? "claude") !== "claude") return WHY_TERMINAL.notClaude;
    if (rec.terminal === true) return WHY_TERMINAL.chosen;
    const worker = rec.kind === undefined || rec.kind === "issue";
    if (worker && !this.d.workers) return WHY_TERMINAL.workersOff;
    if (!worker && rec.kind !== "lead") return WHY_TERMINAL.kind;
    if (!worker && !this.d.leads) return WHY_TERMINAL.leadsOff;
    const chief = kindRunsAsChief(rec.kind, this.d.env);
    const t = chief ? this.d.accounts.chief : this.d.accounts.agent;
    if (!t) return WHY_TERMINAL.noHelper;
    const needs = leadNeedsOneSignIn(chief, t, { switchOn: oneSignInSwitch(this.d.env ?? process.env), active: oneSignInMode().active });
    if (needs) return needs;
    if (rec.clone && t.kind !== "helper") return WHY_TERMINAL.clone;
    return null;
  }

  eligible(rec: Pick<AgentRecord, "runtime" | "kind" | "clone" | "terminal">): boolean {
    return this.whyTerminal(rec) === null;
  }

  // The switch of the leads of this wiring (AGENT_HEADLESS_LEADS at its setup).
  get leadsOn(): boolean { return this.d.leads; }

  streamCheckFailed(): boolean { return this.failed !== null; }

  // Starts (or starts again) the program of an agent on the host of its account (o.command is the
  // runtime's bin; launch.ts adds the stream flags). Throws with the host's words when it did not
  // start. The commands that it did not send again go to the user. "no-sign-in": the helper ended
  // the start with 78 before any start (no Claude sign-in); nothing runs, and the caller calls
  // held() and does no status step of its own (recovery.ts, spawn.ts).
  async launch(rec: AgentRecord, o: LaunchOpts): Promise<LaunchOutcome> {
    const id = rec.id;
    this.opened.set(id, false);
    let out: LaunchOutcome | undefined;
    try {
      out = await this.start(rec, o);
      return out;
    } finally {
      if (out !== "no-sign-in") this.opened.delete(id);
    }
  }

  // The user's Stop (api.ts): a launch of the id that is open now holds nothing at its 78 (held()).
  stopped(id: string): void {
    if (this.opened.has(id)) this.opened.set(id, true);
  }

  private async start(rec: AgentRecord, o: LaunchOpts): Promise<LaunchOutcome> {
    const id = rec.id;
    if (this.chiefOf(id) && !this.chiefHost) throw new Error(`the second account has no headless host for ${id}`);
    const l = helperLaunchOf(rec, "stream", o.command, o.args);
    // The one sign-in's launch: the helper picks the binary (no command) and adds the stream flags.
    const claude = "command" in l ? undefined : { clone: l.clone };
    if (o.settingsPath) await acceptInbound(o.settingsPath);
    const { env, dropped } = streamEnv(this.d.agentEnv(id, o.env));
    if (dropped.length) this.log(`[headless] ${id}: not in the worker's env: ${dropped.join(", ")}`);
    // A lead: before the spawn, so that an init that comes at once counts.
    if (rec.kind === "lead") {
      const errBefore = await this.hostFor(id).errTail(id);
      this.state(id).lead = { login: rec.account ?? DEFAULT_ACCOUNT, init: false, errBefore };
    }
    const r = await this.hostFor(id).spawn({ id, cwd: o.cwd, command: "command" in l ? l.command : "", args: l.args, env, ...(claude ? { claude } : {}) });
    // The helper's 78 before any start: no throw (the record stays), and no program to watch.
    if (!r.ok && claude && r.code === HOLDER_NO_SIGN_IN) { this.forget(id); return "no-sign-in"; }
    if (!r.ok) throw new Error(r.why);
    const s = this.state(id);
    this.endWatch(s);
    s.known = true;
    s.busy = false;
    this.notResent(id, r.notResent);
    return "started";
  }

  // After launch() gave "no-sign-in": the hold at once (exit.ts held), with the task of the start
  // (a worker starts with it after the sign-in). With no `held` dep: the exit 78, as a program's.
  // The user stopped it after the launch began: no hold (the Stop wins, so no sign-in starts it).
  held(id: string, prompt: string | undefined): void {
    const stopped = this.opened.get(id) === true;
    this.opened.delete(id);
    if (stopped) return;
    if (this.d.held) this.d.held(id, prompt ?? "");
    else this.d.onExit(id, HOLDER_NO_SIGN_IN, false);
  }

  // The first message of a start (the positional prompt of a terminal worker). Throws when it was
  // not sent.
  async first(id: string, prompt: string | undefined): Promise<void> {
    if (!prompt?.trim()) return;
    const r = await this.send(id, prompt);
    if (r === "sent") return;
    throw new Error(typeof r === "object" ? TOO_LARGE_TEXT : `the first message was not sent (${r})`);
  }

  private async send(id: string, text: string, msgId?: string): Promise<HostSendResult> {
    const s = this.state(id);
    // The stream check: armed before the write, so an init or an ack during it counts.
    const h = this.hostFor(id);
    // The same msgId again: the host writes nothing, so no init or ack can come for it.
    if (msgId !== undefined && h.hasMsgId(id, msgId)) return h.send(id, text, msgId);
    const check = s.known && !s.busy && !s.watch && !text.trimStart().startsWith("/") && h.has(id);
    if (check) this.armWatch(id, s);
    s.lastSend = this.now();
    const r = await h.send(id, text, msgId);
    if (r !== "sent" && check) this.endWatch(s);
    return r;
  }

  private armWatch(id: string, s: State): void {
    const w = {
      init: false, ack: false,
      timer: setTimeout(() => {
        if (s.watch !== w) return;
        s.watch = undefined;
        if (!this.hostFor(id).has(id)) return; // the program ended: its exit says it
        this.fail(id, w);
      }, this.d.checkMs ?? CHECK_MS),
    };
    w.timer.unref?.();
    s.watch = w;
  }

  private endWatch(s: State): void {
    if (s.watch) clearTimeout(s.watch.timer);
    s.watch = undefined;
  }

  private fail(id: string, w: { init: boolean; ack: boolean }): void {
    if (this.failed) return;
    const version = this.states.get(id)?.version ?? this.lastVersion;
    this.failed = { version, at: this.now() };
    const missing = [w.init ? null : "no init", w.ack ? null : "no ack"].filter(Boolean).join(" and ");
    this.log(`[headless] the stream check failed for ${id} (claude ${version ?? "version unknown"}): ${missing} within ${Math.round((this.d.checkMs ?? CHECK_MS) / 1000)} s of a send. New workers start in a terminal.`);
  }

  // In a turn now (an init or an ack since the last result).
  inTurn(id: string): boolean { return this.states.get(id)?.busy ?? false; }

  private onEvent(id: string, e: StreamEvent): void {
    const s = this.state(id);
    if (e.kind === "init") {
      if (s.lead) s.lead.init = true;
      s.busy = true;
      if (e.sessionId) s.sessionId = e.sessionId;
      if (e.version) { s.version = e.version; this.lastVersion = e.version; }
      if (s.watch) s.watch.init = true;
    } else if (e.kind === "ack" && !e.local) {
      s.busy = true;
      if (s.watch) s.watch.ack = true;
    } else if (e.kind === "result") {
      if (s.lead) s.lead.errorText = e.isError && e.text ? e.text : undefined;
      s.busy = false;
      s.known = true;
      if (e.sessionId) s.sessionId = e.sessionId;
      this.settle(id, s, this.now());
      return;
    } else return;
    if (s.settle) { clearTimeout(s.settle); s.settle = undefined; }
    if (s.watch?.init && s.watch.ack) this.endWatch(s);
  }

  // The turn ended. Claude's Stop hook says idle; an interrupted turn has none: when the record
  // still says running a moment later (no new turn, no send since), the console posts the hook.
  private settle(id: string, s: State, at: number): void {
    if (s.settle) clearTimeout(s.settle);
    s.settle = setTimeout(() => {
      s.settle = undefined;
      if (s.busy || s.lastSend > at) return;
      void (async () => {
        const rec = await this.d.load(id);
        if (!rec || rec.status !== "running" || s.busy || s.lastSend > at) return;
        await this.d.postHook(id, rec.hookToken, { hook_event_name: "Notification", ...(s.sessionId ? { session_id: s.sessionId } : {}), message: "the turn ended" });
      })().catch((err: unknown) => this.log(`[headless] ${id}: the idle hook failed: ${err instanceof Error ? err.message : String(err)}`));
    }, this.d.settleMs ?? SETTLE_MS);
    s.settle.unref?.();
  }

  // The state of an id with no program (it ended, or it never started): no watch, no settle timer.
  private forget(id: string): State | undefined {
    const s = this.states.get(id);
    if (s) {
      this.endWatch(s);
      if (s.settle) clearTimeout(s.settle);
      this.states.delete(id);
    }
    return s;
  }

  private onExit(id: string, code: number | null, killed: boolean): void {
    const s = this.forget(id);
    // No exit code (the scope was stopped or killed): as a signal for the terminal (-1).
    const exit = () => this.d.onExit(id, code ?? -1, killed);
    const lead = s?.lead;
    if (!lead || killed || code === 0 || code === HOLDER_NO_SIGN_IN) { exit(); return; }
    // The marks first: the exit handler's status event then finds them.
    void this.leadEnded(id, lead).catch((err: unknown) =>
      this.log(`[headless] ${id}: the end of the lead was not read: ${err instanceof Error ? err.message : String(err)}`)).finally(exit);
  }

  private async leadEnded(id: string, lead: NonNullable<State["lead"]>): Promise<void> {
    // Each line as the page's log has it (cleanLogLine: no control character, no bidi control), its
    // white space one space: the stop text reaches the page.
    const lines = [...newPart(lead.errBefore, await this.hostFor(id).errTail(id)).split("\n"), lead.errorText ?? ""]
      .map((l) => cleanLogLine(l.replace(/\s+/g, " ")).replace(/ {2,}/g, " ").trim()).filter(Boolean);
    const why = classifyStop(lines.join("\n"));
    if (why === "login") {
      if (!lead.init) await this.d.holdLogin?.(id, lead.login);
      return;
    }
    if (!why) return;
    const text = (lines.find((l) => classifyStop(l) === why) ?? lines.join(" ")).slice(0, STOP_TEXT_MAX);
    await this.d.leadStop?.(id, { why, text });
  }

  // Also endLeftHeadless: the messages that a lead's left program did not take.
  notResent(id: string, items: Array<{ uuid: string; text: string }>): void {
    if (items.length === 0) return;
    this.d.tellUser(id, notResentText(items));
  }

  // The close of a headless worker: its program and its folders go. "held": another console
  // holds it (nothing changed); "failed": see the log.
  async remove(id: string): Promise<RemoveResult> {
    const r = await this.hostFor(id).remove(id);
    if (r !== "removed") this.log(`[headless] ${id}: remove ${r}`);
    else {
      const s = this.states.get(id);
      if (s) { this.endWatch(s); if (s.settle) clearTimeout(s.settle); }
      this.states.delete(id);
      this.goOns.delete(id);
      this.tried.delete(id);
    }
    return r;
  }

  // At boot, before the console checks its records: each worker that the host owns is taken back
  // (also one whose program ended: its last lines and exit code come). A folder with no record
  // (deleted while the console was down) goes.
  async boot(store: Pick<SessionStore, "exists">): Promise<void> {
    for (const h of this.hosts()) {
      for (const id of h.owned()) {
        // Only a record file that is gone (ENOENT): one that cannot be read now (cut by a crash,
        // EMFILE) keeps its worker.
        if (!(await store.exists(id))) {
          const r = await h.remove(id);
          this.log(`[headless] ${id}: no record; its worker folder: ${r}`);
          continue;
        }
        this.state(id).known = false;
        await h.reattach(id);
      }
    }
  }

  // ── the go-on after a usage limit ────────────────────────────────────────────────────────

  noteGoOn(id: string): void { this.goOns.set(id, this.now()); }
  wentOnLately(id: string): boolean {
    const at = this.goOns.get(id);
    return at !== undefined && this.now() - at < GO_ON_GUARD_MS;
  }

  // One headless worker whose limit ended gets the go-on (the same read as the limit ticket:
  // its login has room, its session file still says limit, or the read failed). The oldest stop
  // first. Returns its id, or null.
  async continueOne(ops: Pick<LimitAgents, "list" | "stopRead" | "logins" | "goOn">): Promise<string | null> {
    const now = this.now();
    const recs = (await ops.list()).filter((r) => r.host === "headless" && r.closedAt === undefined
      && r.status !== "running" && r.stop?.why === "limit" && this.hostFor(r.id).has(r.id));
    if (recs.length === 0) return null;
    const logins = await ops.logins().catch(() => null);
    if (!logins) return null;
    const room = new Set(logins.filter((l) => l.loggedIn && !l.signedOut && l.use !== null && hasRoom(l.use)).map((l) => l.id));
    recs.sort((a, b) => (a.stop!.at - b.stop!.at) || (a.id < b.id ? -1 : 1));
    for (const r of recs) {
      if (!room.has(r.account ?? DEFAULT_ACCOUNT)) continue;
      const tried = this.tried.get(r.id);
      if (tried !== undefined && now - tried < AUTO_RETRY_MS) continue;
      const read = await ops.stopRead(r).catch(() => ({ ok: false as const }));
      if (read.ok && read.stop?.why !== "limit") continue;
      this.tried.set(r.id, now);
      const res = await ops.goOn(r.id);
      this.log(`[headless] ${r.id}: its login has room again; go-on: ${res}`);
      return r.id;
    }
    return null;
  }

  startAutoContinue(ops: Pick<LimitAgents, "list" | "stopRead" | "logins" | "goOn">, everyMs = 30_000): () => void {
    const tick = async () => {
      if (this.ticking) return;
      this.ticking = true;
      try { await this.continueOne(ops); } catch (err) {
        this.log(`[headless] auto-continue: ${err instanceof Error ? err.message : String(err)}`);
      } finally { this.ticking = false; }
    };
    const t = setInterval(() => { void tick(); }, everyMs);
    t.unref?.();
    this.loop = t;
    return () => { clearInterval(t); if (this.loop === t) this.loop = null; };
  }

  shutdown(): void {
    if (this.loop) clearInterval(this.loop);
    this.loop = null;
    for (const s of this.states.values()) { this.endWatch(s); if (s.settle) clearTimeout(s.settle); }
    for (const h of this.hosts()) h.shutdown();
  }
}

// The close or the delete of a headless worker found it held by another console.
export const HEADLESS_HELD = "Another console holds this worker. Try again when that console has stopped.";

// The close and the delete of a headless worker: its program and its folders go. A throw when
// they did not (HEADLESS_HELD: the caller answers 409; anything else: 500).
export async function removeHeadless(w: Pick<HeadlessWiring, "remove">, id: string): Promise<void> {
  const r = await w.remove(id);
  if (r === "held") throw new Error(HEADLESS_HELD);
  if (r === "failed") throw new Error(`the headless worker ${id} was not removed (see the console's log)`);
}

// ── the one wiring of this console ────────────────────────────────────────────────────────────

let current: HeadlessWiring | null = null;
let unhost: (() => void) | null = null;

// The wiring of this console, or null: both switches are off (or the workers' account has no
// transport).
export function headless(): HeadlessWiring | null { return current; }

// Once per console (setupHeadless): the seams of both hosts are added.
export function initHeadless(d: WiringDeps): HeadlessWiring {
  if (current) throw new Error("the headless wiring is set already");
  const w = new HeadlessWiring(d);
  const off = [addHost(w.seam), ...(w.chiefSeam ? [addHost(w.chiefSeam)] : [])];
  unhost = () => { for (const f of off) f(); };
  current = w;
  return w;
}

// Index.ts at boot: with a switch on, the transport of each account, then the wiring. Basic
// protection: one local transport for every id. Strong protection: the helper of each account
// (caps once per account) whose caps has the h-verbs; any other caps (old, failed, a bad conf) is
// one log line, no transport for that account (its agents start in a terminal) and the warning
// of the Server page. No transport of the workers' account: no wiring. Also with both switches
// off: the hosts of the switches off (hostOff) get the same transports and folders.
export async function setupHeadless(o: {
  env?: Env;
  agentExec?: AgentExec;
  chiefExec?: AgentExec;
  deps: Omit<WiringDeps, "accounts" | "workers" | "leads" | "env">;
  capsTimeoutMs?: number;         // tests
  helperUnitPrefix?: string;      // tests: the helper's scope names (they end in "headless-")
}): Promise<{ wiring: HeadlessWiring | null; warning: Warning | null }> {
  const env = o.env ?? process.env;
  const unitPrefix = o.helperUnitPrefix ?? DEFAULT_UNIT_PREFIX;
  setHeadlessOff({
    env, agentExec: o.agentExec, chiefExec: o.chiefExec, unitPrefix,
    ...(o.deps.host ? { host: o.deps.host } : {}), ...(o.deps.chiefStateDir ? { chiefStateDir: o.deps.chiefStateDir } : {}),
    tellUser: o.deps.tellUser,
  });
  const workers = headlessWanted(env), leads = leadsHeadlessWanted(env);
  if (!workers && !leads) return { wiring: null, warning: null };
  const log = o.deps.log ?? ((l: string) => console.warn(l));
  const dirs = headlessDirs(env);
  let accounts: Partial<HeadlessAccounts> = {};
  let bad = 0; // accounts whose caps has no h-verbs
  if (!hardenedDeployment(env)) accounts.agent = new LocalTransport({ runDir: o.deps.host?.runDir ?? dirs.runDir, unitPrefix: o.deps.host?.unitPrefix });
  else {
    const helperOf = async (who: string, x: AgentExec | undefined, stateDir: string): Promise<HolderTransport | undefined> => {
      if (!x) return undefined;
      const caps: Caps = await helperCaps(x, o.capsTimeoutMs);
      if (caps.hverbs) return new HelperTransport({ exec: x, stateDir, unitPrefix, onData: () => {}, log });
      const why = "old" in caps ? "the helper is too old (no caps verb)" : "failed" in caps ? `caps failed: ${caps.failed}` : "the helper's conf has no h-verbs";
      log(`[headless] ${who}: ${why}. Its agents start in a terminal.`);
      bad += 1;
      return undefined;
    };
    // The same state folders as the hosts' (helper.ts: the host's lock and the run mark per id).
    // The second account runs only leads here: no caps of it (no warning) while their switch is off.
    accounts = {
      agent: await helperOf("the workers' account", o.agentExec, o.deps.host?.stateDir ?? dirs.stateDir),
      chief: leads ? await helperOf("the second account", o.chiefExec, o.deps.chiefStateDir ?? dirs.chiefStateDir) : undefined,
    };
  }
  const warning = bad > 0 ? HEADLESS_HELPER_OLD : null;
  if (!accounts.agent) {
    if (!warning) log("[headless] the workers' account has no helper: agents start in a terminal");
    return { wiring: null, warning };
  }
  const wiring = initHeadless({ ...o.deps, env, workers, leads, accounts: { agent: accounts.agent, ...(accounts.chief ? { chief: accounts.chief } : {}) } });
  // The leads' line comes from the answer that the page reads (whyTerminal).
  const leadWhy = leads ? wiring.whyTerminal({ kind: "lead" }) : null;
  const on = [workers ? "workers" : null, leads && !leadWhy ? "leads" : null].filter(Boolean);
  if (on.length > 0) log(`[headless] on: new ${on.join(" and ")} start headless${wiring.chiefHost ? " (both accounts)" : ""}`);
  if (leadWhy) log(`[headless] new leads start in a terminal: ${leadWhy}`);
  return { wiring, warning };
}

// Index.ts, once its routes are there: with the flag on, the boot first (each worker is live again
// before the first tick of the auto-continue), then the auto-continue; its stop, or null when the
// boot failed. With no wiring (switches off, or no helper): one log line when headless workers are left, and null.
export async function startHeadless(
  store: Pick<SessionStore, "exists" | "list">,
  ops: Parameters<HeadlessWiring["startAutoContinue"]>[0],
  log: (line: string) => void = (l) => console.warn(l),
  everyMs?: number,
): Promise<(() => void) | null> {
  const w = current;
  if (!w) {
    const left = (await store.list().catch(() => [])).filter((r) => r.host === "headless" && r.closedAt === undefined).length;
    if (left > 0) log(`[headless] ${left} headless worker(s) and no headless host (a switch is off or the helper is too old): the console does not resume them (stop, close and delete still end them)`);
    return null;
  }
  try {
    await w.boot(store);
  } catch (e) {
    log(`[headless] boot skipped: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  return w.startAutoContinue(ops, everyMs);
}

// The postHook of index.ts: the console's own hook route (the token of the record). A refusal of the
// route (no record, a bad token) is a throw: the caller logs it.
export function hookPoster(app: { inject: (o: { method: "POST"; url: string; payload: Record<string, unknown> }) => PromiseLike<{ statusCode: number; body: string }> }): WiringDeps["postHook"] {
  return async (id, token, body) => {
    const res = await app.inject({ method: "POST", url: `/api/agents/${encodeURIComponent(id)}/hook?token=${encodeURIComponent(token)}`, payload: body });
    if (res.statusCode >= 300) throw new Error(`the hook route answered ${res.statusCode}: ${res.body.slice(0, 200)}`);
  };
}

// Tests: the wiring goes (its programs live on, as at a console stop).
export function endHeadless(): void {
  current?.shutdown();
  unhost?.();
  current = null;
  unhost = null;
  endOffHosts();
  offSetup = null;
  offOpts = {};
}

// ── no wiring (the switches off, or no helper) ─────────────────────────────────────────────────
// An agent that a run with a switch on started lives on after a restart with no wiring. The stop,
// the close and the delete still end it: a host per account that is not registered (no seam, no
// watch, no onExit; made at the first use), on the transport and the folders of the wiring.
// Basic protection: one local host for every id. Strong protection: the helper of the id's
// account (as hostFor: an id of the second account → its helper), with no caps call (a helper
// with no h-verbs refuses each call, and the stop is "not stopped"). An account with no helper
// has no such host: its stop is "not stopped", its close and delete "failed". The helper's mark
// goes only after the helper's purge (helper.ts purge).

type OffSetup = {
  env: Env; agentExec?: AgentExec; chiefExec?: AgentExec; unitPrefix: string;
  host?: Partial<HeadlessOpts>; chiefStateDir?: string;
  tellUser?: WiringDeps["tellUser"]; // the notResent words of endLeftHeadless
};
let offSetup: OffSetup | null = null;                 // setupHeadless, at boot
let offOpts: Partial<HeadlessOpts> = {};              // tests (setHeadlessOffHost)
const offHosts = new Map<"local" | "agent" | "chief", HeadlessHost | null>();

function hostOff(id: string): HeadlessHost | null {
  const s = offSetup;
  const env = s?.env ?? process.env;
  const dirs = headlessDirs(env);
  const opts: Partial<HeadlessOpts> = { ...offOpts, ...s?.host };
  const which = !hardenedDeployment(env) ? "local" : runsAsChief(id, env) ? "chief" : "agent";
  if (offHosts.has(which)) return offHosts.get(which) ?? null;
  let h: HeadlessHost | null = null;
  if (which === "local") h = new HeadlessHost({ ...dirs, ...opts });
  else {
    const exec = which === "chief" ? s?.chiefExec : s?.agentExec;
    const stateDir = which === "chief" ? (s?.chiefStateDir ?? dirs.chiefStateDir) : (opts.stateDir ?? dirs.stateDir);
    if (exec) {
      const transport = new HelperTransport({ exec, stateDir, unitPrefix: s?.unitPrefix ?? DEFAULT_UNIT_PREFIX, onData: () => {} });
      h = new HeadlessHost({ ...dirs, ...opts, stateDir, transport });
    }
  }
  offHosts.set(which, h);
  return h;
}

function endOffHosts(): void {
  for (const h of offHosts.values()) h?.shutdown();
  offHosts.clear();
}

// setupHeadless: the transports and folders of the hosts of no wiring.
function setHeadlessOff(s: OffSetup): void {
  endOffHosts();
  offSetup = s;
}

// Tests: the folders and the unit prefix of the local host.
export function setHeadlessOffHost(o: Partial<HeadlessOpts>): void {
  endOffHosts();
  offOpts = o;
}

// The close and the delete of a headless agent (with removeHeadless): the wiring, else that host.
export function headlessRemover(): Pick<HeadlessWiring, "remove"> {
  return current ?? { remove: async (id) => (await hostOff(id)?.remove(id)) ?? "failed" };
}

// The host that owns the scope that an earlier run with no terminal left for `id`: the wiring's host
// of its account (ownerHost), else the host of no wiring of its account. null: none (an account
// with no helper).
function leftHost(id: string): HeadlessHost | null {
  return current ? current.ownerHost(id) : hostOff(id);
}

// An earlier run with no terminal left a folder of `id` (its run folder, or the helper's mark): also
// when its record lost its `host` (recovery.ts, a lead's start in its terminal).
export function leftHeadless(id: string): boolean {
  const h = leftHost(id);
  return !!h && h.owns(id);
}

// The end of the err.log of `id` for the page (GET /api/agents/:id/log), from the host that owns its
// folder (leftHost: the wiring's host of its account, else the host of no wiring), each line clean.
// null: no host owns a folder of it. A read that fails rejects.
export async function headlessLog(id: string, lines: number): Promise<string[] | null> {
  const h = leftHost(id);
  return h && h.owns(id) ? h.logTail(id, lines) : null;
}

// Before a start of `id` in its terminal after a run with no terminal (recovery.ts, a lead): the
// left program stops (its end is taken here), on the host that owns it. The messages that it did
// not take are read before its folders go, and the user gets them in the words of a restart (no
// terminal sends them again), only after the folders went: a later start does not report them
// again. A throw when it did not stop or go: HEADLESS_HELD, HEADLESS_NOT_STOPPED, or the remove's.
export async function endLeftHeadless(id: string): Promise<void> {
  const h = leftHost(id);
  if (!h) throw new Error(HEADLESS_NOT_STOPPED);
  const r = await h.stopAsWriter(id);
  if (r === "held") throw new Error(HEADLESS_HELD);
  if (r === "failed") throw new Error(HEADLESS_NOT_STOPPED);
  const open = h.pending(id).map((e) => ({ uuid: e.uuid, text: e.text }));
  const w = current;
  // The wiring's own host: through the wiring (its marks of the id go too).
  await removeHeadless(w && w.hostFor(id) === h ? w : { remove: (x) => h.remove(x) }, id);
  if (w) w.notResent(id, open);
  else if (open.length > 0) offSetup?.tellUser?.(id, notResentText(open));
}

// The stop with no wiring found its program still there after the stop, or could not see its end.
export const HEADLESS_NOT_STOPPED = "The agent did not stop. See the console's log.";

// The stop of a headless agent with no wiring: its scope stops, and its end is taken here (its pid
// file goes, or the helper's mark says taken), so that a later run with a switch on does not
// report it again. A throw when it did not stop (HEADLESS_HELD: another console runs it, the
// caller answers 409; HEADLESS_NOT_STOPPED: 500).
export async function stopHeadlessOff(id: string): Promise<void> {
  const h = hostOff(id);
  if (!h) throw new Error(HEADLESS_NOT_STOPPED);
  const r = await h.stopAsWriter(id);
  if (r === "held") throw new Error(HEADLESS_HELD);
  if (r === "failed") throw new Error(HEADLESS_NOT_STOPPED);
}
