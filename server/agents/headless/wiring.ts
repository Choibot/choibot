// server/agents/headless/wiring.ts — the agents with no terminal in the product, behind three env
// switches (switches.mjs: on with no value, "0" is off): AGENT_HEADLESS (the workers),
// AGENT_HEADLESS_LEADS (the leads) and AGENT_HEADLESS_CHIEF (the fleet master and the
// Coordinator). With all three off, nothing here runs (no host is registered, headless() is null),
// and every path of the console is as before. One case differs: an agent that an earlier run
// started with no terminal is left (setupHeadless `left`, the way back). Then the wiring is made
// with the three switches off: no new start goes headless, and each live run is taken back and
// goes on until it moves (a persistent agent at an idle moment or at its next start).
//
// The hosts per account (setupHeadless, at boot): basic protection has one local transport for
// every id. Strong protection has the helper (HelperTransport) of each account whose caps has the
// h-verbs: the workers' account, and the second account (the persistent agents) when it is set.
// An account whose helper is too old (or has no h-verbs) has no transport: its agents start in a
// terminal, and the Server page shows one warning (health/warn.ts HEADLESS_HELPER_OLD). A helper
// that does not answer its caps (two tries) keeps its transport, and the hold "noAnswer" sends new
// starts to a terminal (HEADLESS_HELPER_NO_ANSWER; HEADLESS_HELPER_OTHER_FORM for an answer in a
// form that this console cannot read). hostFor() routes an id to the host of its account.
//
// With a switch on:
//   - a new agent that eligible() takes (Claude, not terminal:true, a worker with AGENT_HEADLESS, a
//     lead with AGENT_HEADLESS_LEADS, the fleet master or the Coordinator with AGENT_HEADLESS_CHIEF,
//     an own clone only through a helper) starts as
//     `claude -p` with a message stream (host.ts, launch.ts), with the same args, env and hook
//     settings as in a terminal, plus crossSessionInbound "accept" in its --settings (a message of
//     another agent comes in with no approval hold; spike P6). The record says host "headless".
//   - its hooks post to the console as for a terminal worker (SessionStart, UserPromptSubmit,
//     Stop: spike P3). An interrupted turn has no Stop hook, and -p has no Notification: at a
//     `result` the console posts a Notification hook itself when the record still says running.
//     That mark has the source TURN_ENDED and the time of the result (ended_at): an inbox reads
//     it as the end of a turn only when no new turn began after that time (master/inbox.ts).
//   - at boot, reattach() of EACH worker that the host owns, also when hasSession() is false:
//     the last lines and the exit code of a program that ended while the console was down. With
//     the hold "noAnswer", this walk does not hold up the boot (startHeadless).
//   - the stream check: after a send to a live worker that is not in a turn, an init must come
//     within 30 s (the only time limit: after the init, Claude can wait long for the model, and it
//     writes the replay only after its first thinking). Then an ack, or a line of the message
//     (thinking_tokens or assistant with our line's uuid as user_message_uuid), passes. With
//     neither, the result of the turn of the message (its command_lifecycle "started" came) fails
//     it; an error result (an interrupt) or the result of another turn ends it with no verdict. A
//     failure: one log line (with Claude's version), and new agents start in a terminal until a
//     check armed in that failure passes (one log line) or the console restarts.
//   - the one sign-in (onesignin.ts) while it is active: the start is the helper's `hspawn-claude`
//     (launch.ts). Its 78 "no Claude sign-in" is an exit 78 of the program, at the start (the
//     helper started nothing) as at the end: the exit handler holds the agent (exit.ts).
//   - the end of a persistent agent's program (a lead, the fleet master, the Coordinator; not a
//     kill, not the holder's 78 "no Claude sign-in"): the new part of its err.log and its last
//     error result say why (stopwhy.ts classifyStop). A limit or a model → the stop mark, as the
//     hook route gives a terminal agent; sign-out words before any init of this start → the
//     LoginHold holds the agent (the card of its login shows). An error end less than 60 s after
//     its start is a quick end (WiringDeps.quickEnd; the page's "It stopped" line).
//   - a worker at its usage limit is a row in the limit ticket (its record's stop mark, as for a
//     terminal worker). A headless worker has no own Continue: when its login has room again, the
//     console tells it to go on, one worker each 30 s (startAutoContinue).
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addHost, TOO_LARGE_TEXT, type AgentHost, type HostSendResult } from "../host.js";
import { HeadlessHost, SHELL_CODE_ENV, cleanLogLine, type HeadlessOpts, type RemoveResult } from "./host.js";
import { HelperTransport } from "./helper.js";
import { DEFAULT_UNIT_PREFIX, LocalTransport, localUnitPrefix, oneRetry, probeUserScope, type ScopeProbe } from "./local.js";
import type { HolderTransport } from "./transport.js";
import type { StreamEvent } from "./stream.js";
import { helperLaunchOf, STREAM_FLAGS, STREAM_MIN_CLAUDE, streamClaudeOld } from "../launch.js";
import { oneSignInMode, oneSignInSwitch } from "../onesignin.js";
import { headlessChiefOn, headlessLeadsOn, headlessWorkersOn } from "../switches.mjs";
import { CAPS_OTHER_FORM, helperCaps, type AgentExec, type Caps } from "../terminal.js";
import { kindRunsAsChief, runsAsChief } from "../../chief/chiefaccount.js";
import { hardenedDeployment } from "../../chief/hardened.js";
import {
  HEADLESS_HELPER_NO_ANSWER, HEADLESS_HELPER_OLD, HEADLESS_HELPER_OTHER_FORM, HEADLESS_NO_SCOPE, HEADLESS_OLD_CLAUDE, type Warning,
} from "../../health/warn.js";
import { modelWord, type AgentModel } from "../models.js";
import { isPersistentKind, type AgentRecord, type SessionStore } from "../store.js";
import { writeFileNoFollow } from "../nofollow.js";
import { CodexThreads, headlessRoot } from "../codexthread.js";
import { CODEX_LOGIN_ID } from "../runtimes/codex.js";
import { runtimesOn } from "../runtimes/index.js";
import { DEFAULT_ACCOUNT } from "../accounts.js";
import { hasRoom } from "../loginuse.js";
import type { LimitAgents } from "../../chief/limit/service.js";
import { classifyStop } from "../stopwhy.js";
import { TURN_ENDED } from "../../events.js";
import { DISPLAY_NAME } from "../../brand.js";
import { resolveWorkspaceDir } from "../../defaults.js";

type Env = Record<string, string | undefined>;

// The switch of the workers (AGENT_HEADLESS), of the leads (AGENT_HEADLESS_LEADS) and of the fleet
// master and the Coordinator (AGENT_HEADLESS_CHIEF): the one rule of switches.mjs (no value, blank
// or "1" is on). Any other value is off: those agents keep their terminal.
export function headlessWanted(env: Env = process.env): boolean {
  return headlessWorkersOn(env);
}

export function leadsHeadlessWanted(env: Env = process.env): boolean {
  return headlessLeadsOn(env);
}

export function chiefHeadlessWanted(env: Env = process.env): boolean {
  return headlessChiefOn(env);
}

// The source of the Notification hook that the console posts at the end of a turn (settle): an
// inbox takes it as the end of a turn (master/inbox.ts), the hook route drops it during a turn.
// Its value is in events.ts (an inbox reads it from there).
export { TURN_ENDED };

// An error end of a persistent agent with no terminal this soon after its start is a quick end.
export const QUICK_END_MS = 60_000;

// The hosts' folders: AGENT_HEADLESS_DIR, else <the console's data dir>/headless. The second
// account's host keeps its run marks in its own state folder (never in the helper's folders).
export function headlessDirs(env: Env = process.env): { runDir: string; stateDir: string; chiefStateDir: string } {
  const root = headlessRoot(env);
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
  workers: boolean;               // AGENT_HEADLESS: new workers start headless
  leads: boolean;                 // AGENT_HEADLESS_LEADS: new leads start headless
  chief: boolean;                 // AGENT_HEADLESS_CHIEF: the fleet master and the Coordinator too
  // What the boot found that holds new starts (setupHeadless); a live scope goes on.
  //   noScope: basic protection, the probe of a systemd user scope said no; new starts on the
  //            local transport go to a terminal.
  //   oldClaude: the Claude of the launch is below STREAM_MIN_CLAUDE (launch.ts); new starts on
  //            both transports go to a terminal.
  //   noAnswer: strong protection, the helper of an account did not answer its caps (two tries);
  //            new starts of both accounts go to a terminal.
  hold?: WiringHold;
  // The hold "noAnswer" only: "otherForm" when each helper that failed answered in a form that
  // this console cannot read (terminal.ts CAPS_OTHER_FORM). It changes only the sentence (holdWhy).
  holdCause?: "otherForm";
  env?: Env;                     // the env of the account checks (runsAsChief); default process.env
  host?: Partial<HeadlessOpts>;    // tests: tick, folders, unit prefix
  chiefStateDir?: string;         // tests: the second account's state folder
  settleMs?: number;              // a `result` with no new turn this long → idle (1 s)
  checkMs?: number;               // the stream check's limit (30 s)
  now?: () => number;
  // The end of a persistent agent's program said why (see the top): its stop mark, as the hook
  // route writes it for a terminal agent (store.ts `stop`, the agent-stop event).
  leadStop?: (id: string, stop: { why: "limit" | "model"; text: string }) => Promise<void>;
  // Sign-out words before any init: the LoginHold of index.ts holds the agent on its login.
  holdLogin?: (id: string, login: string) => Promise<void>;
  // An error end of a program (not a kill, not 0, not the holder's 78), and a launch that threw:
  // quick when it came less than QUICK_END_MS after the start. index.ts counts the quick ends in a
  // row of a persistent agent (store.ts quickEnds) and drops the count at a later end.
  quickEnd?: (id: string, quick: boolean) => Promise<void>;
  // The agent's program runs on another model than the record says: the record and the page get
  // the word (runModel, the agent-model event).
  runsOn?: (id: string, model: AgentModel) => Promise<void>;
  // tests: the thread files of the Codex workers (default: the headless folder of env).
  threads?: CodexThreads;
};

type State = {
  known: boolean;          // busy is known (a start or a result since this console took it)
  busy: boolean;           // in a turn (init or ack since the last result)
  sessionId: string | null;
  version: string | null;  // Claude's version, from its last init
  model?: AgentModel;      // the newest model of its stream (an init, or the answer to a set_model)
  lastSend: number;
  settle?: NodeJS.Timeout;
  watch?: Watch;
  // A persistent agent's start (a lead, the fleet master, the Coordinator): its login, an init in
  // this start, its last error result, and the tail of err.log before the start (the end reads
  // only the new part).
  lead?: { login: string; init: boolean; errorText?: string; errBefore: string };
  // The time of the start of this console's launch (none for a program that it took back).
  startedAt?: number;
  // A Codex worker (its record says so, or its runner's init): the console writes its thread file
  // and posts the hooks of its status (Codex has no hooks), one after the other (hooks).
  synth?: boolean;
  hooks?: Promise<void>;
};

// The holder's exit code when the agent account has no Claude sign-in (the helper contract): it
// goes to onExit as it is, and it is never classified here.
export const HOLDER_NO_SIGN_IN = 78;

// The outcome of a launch that did not throw (HeadlessWiring.launch).
export type LaunchOutcome = "started" | "no-sign-in";

const STOP_TEXT_MAX = 200;

const SETTLE_MS = 1000;
const CHECK_MS = 30_000;
// The stream check of one send. timer: the limit of the init (none after it). uuid: the uuid of our
// line. proof: a line of the message after the init. started: its command_lifecycle "started".
// during: the failure when it was armed (its pass ends that failure only).
type Failure = { version: string | null; at: number };
type Watch = { timer?: NodeJS.Timeout; uuid: string; init: boolean; ack: boolean; proof: boolean; started: boolean; during: Failure | null };
const GO_ON_GUARD_MS = 60_000;     // a go-on of the console in this window: no second one
const AUTO_RETRY_MS = 10 * 60_000; // the auto-continue tries one worker again after this long
const WALK_MS = 30_000;            // the hold "noAnswer": the most time that hasSession skips the helper

export type LaunchOpts = { cwd: string; command: string; args: string[]; env?: Record<string, string>; settingsPath?: string };

export type WiringHold = "noScope" | "oldClaude" | "noAnswer";

// The transport of each account: the workers' account always; the second account (strong
// protection, CHIEF_PERSISTENT_UID) only with its own helper.
export type HeadlessAccounts = { agent: HolderTransport; chief?: HolderTransport };

// The answers of HeadlessWiring.whyTerminal: why a new agent starts in a terminal.
export const WHY_TERMINAL = {
  checkFailed: `${DISPLAY_NAME} could not follow an agent's output. New agents start in a terminal until it can again.`,
  notClaude: "Only Claude agents can run with no terminal.",
  chosen: "This agent keeps its terminal (your choice).",
  workersOff: "New workers start in a terminal (the switch of headless workers is off).",
  leadsOff: "New leads start in a terminal (the switch of headless leads is off).",
  chiefOff: "The fleet master and the Coordinator start in a terminal (the switch AGENT_HEADLESS_CHIEF is 0).",
  kind: "This kind of agent keeps its terminal.",
  noHelper: "This server's helper cannot run the agents of this account with no terminal.",
  noScope: "This server cannot start agents with no terminal: the console cannot start a systemd user scope.",
  oldClaude: "Claude on this server is too old for agents with no terminal. Update Claude, then restart the console.",
  noAnswer: "This server's helper did not answer at the start of the console. A restart of the console checks again.",
  otherForm: "This server's helper answered in a form that this console does not know. Update the helper, then restart the console.",
  clone: "An agent with its own clone runs with no terminal only through the helper of strong protection.",
  secondAccount: "Leads of the second account keep their terminal for now.",
  needsOneSignIn: "This agent keeps its terminal until you sign in to Claude once for your agents.",
  codexOff: "Codex is not on for this server (the switch AGENT_RUNTIMES).",
  codexKind: "Only workers can run on Codex for now.",
  codexTerminal: "A Codex worker always runs with no terminal.",
  codexWorkersOff: "Codex workers run with no terminal, and the switch of headless workers is off.",
} as const;

// A persistent agent of the second account (a lead, the fleet master, the Coordinator) on a helper
// runs with no terminal only with the one sign-in active:
// that helper starts Claude for its account only through `hspawn-claude` (the piece H contract),
// and launch.ts gives that verb only while the one sign-in is active. The reason: the sign-in text
// only when the user can sign in (the switch CLAUDE_ONE_SIGN_IN on and the gate says available),
// else main's text. This rule ends when the one sign-in is the only mode.
export function leadNeedsOneSignIn(chief: boolean, t: Pick<HolderTransport, "kind">, mode: { canSignIn: boolean; active: boolean }): string | null {
  if (!chief || t.kind !== "helper" || mode.active) return null;
  return mode.canSignIn ? WHY_TERMINAL.needsOneSignIn : WHY_TERMINAL.secondAccount;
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
  private failed: Failure | null = null;
  private lastVersion: string | null = null;
  private ticking = false;
  // The ids whose launch is open, each with "the user stopped it after the launch began" (review
  // M3). An id stays here after a "no-sign-in" launch until held() reads it.
  private opened = new Map<string, boolean>();
  private loop: NodeJS.Timeout | null = null;
  // The ids of the boot walk with all folders at the same time (boot(), together) that it has not
  // taken back yet, for WALK_MS at most.
  private walking = new Set<string>();
  private log: (line: string) => void;
  private readonly threads: CodexThreads;
  // The Codex sign-in (codexlogin.ts) runs on the workers' host with the id CODEX_LOGIN_ID: its
  // lines and its end go to the sign-in that reads them now, never to a thread file, an event or
  // the exit of an agent. A run that an earlier console left has no record: boot() removes it.
  loginSink: { line: (line: string) => void; exit: (code: number | null) => void } | null = null;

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
      onEvent: (id, e) => { if (id !== CODEX_LOGIN_ID) this.onEvent(id, e); },
      onRaw: (id, line) => {
        if (id === CODEX_LOGIN_ID) this.loginSink?.line(line);
        else if (this.states.get(id)?.synth) this.threads.append(id, line, this.log);
      },
      onExit: (id, code, killed) => {
        if (id === CODEX_LOGIN_ID) this.loginSink?.exit(code);
        else this.onExit(id, code, killed);
      },
      onNotResent: (id, items) => this.notResent(id, items),
    });
    this.chiefHost = chief ? make(chief, chiefStateDir, (id) => this.chiefOf(id)) : null;
    this.host = make(d.accounts.agent, stateDir, (id) => !(chief && this.chiefOf(id)));
    this.threads = d.threads ?? new CodexThreads(d.env ?? process.env);
    this.seam = this.seamOf(this.host);
    this.chiefSeam = this.chiefHost ? this.seamOf(this.chiefHost) : null;
  }

  // hasSession of an id in the boot walk (walking): only a run that this console holds counts, with
  // no helper call, so no step of the boot waits for a helper that did not answer (index.ts
  // reconcile, lead.ts ensureLeadRuntimes). The answer starts nothing: each start asks reattach()
  // first (it waits for the walk of that id), and a worker that it does not take back starts in a
  // terminal only after its left run stopped (recovery.ts workerOut).
  private seamOf(h: HeadlessHost): AgentHost {
    return {
      owns: (id) => h.owns(id),
      has: (id) => h.has(id),
      hasSession: (id) => (this.walking.has(id) ? Promise.resolve(h.has(id)) : h.hasSession(id)),
      reattach: (id) => h.reattach(id),
      inputReady: (id) => h.inputReady(id),
      kill: (id) => h.kill(id),
      interrupt: (id) => h.interrupt(id),
      setModel: (id, model) => h.setModel(id, model),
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
  // switch, the fleet master and the Coordinator with the chief switch (any other kind keeps its
  // terminal); its account has a transport; no hold of the boot (the local transport only when
  // the probe found a user scope; no new start with a Claude below the floor or a helper that did
  // not answer); a persistent agent of the second account on a helper only with the one sign-in
  // active (leadNeedsOneSignIn); an own clone only through a helper (the local transport has no
  // clone launcher).
  whyTerminal(rec: Pick<AgentRecord, "runtime" | "kind" | "clone" | "terminal">): string | null {
    const runtime = rec.runtime ?? "claude";
    if (runtime === "codex") return this.codexWhy(rec);
    if (this.streamCheckFailed()) return WHY_TERMINAL.checkFailed;
    if (runtime !== "claude") return WHY_TERMINAL.notClaude;
    if (rec.terminal === true) return WHY_TERMINAL.chosen;
    const off = this.switchOff(rec.kind);
    if (off) return off;
    const chief = kindRunsAsChief(rec.kind, this.d.env);
    const t = chief ? this.d.accounts.chief : this.d.accounts.agent;
    if (!t) return WHY_TERMINAL.noHelper;
    if (t.kind === "local" && this.hold === "noScope") return WHY_TERMINAL.noScope;
    if (this.hold === "oldClaude" || this.hold === "noAnswer") return this.holdWhy();
    const mode = oneSignInMode();
    const needs = leadNeedsOneSignIn(chief, t, { canSignIn: oneSignInSwitch(this.d.env ?? process.env) && mode.available, active: mode.active });
    if (needs) return needs;
    if (rec.clone && t.kind !== "helper") return WHY_TERMINAL.clone;
    return null;
  }

  // A Codex agent has no terminal: this answer is why it cannot start, or null. A worker only (no
  // kind, or "issue"); Codex on in AGENT_RUNTIMES; the workers' switch on; no hold of the boot that
  // stops its transport (the local transport with no user scope, a helper that did not answer).
  // The stream check and the Claude version do not count: the turn runner is not Claude. An own
  // clone runs on both transports (the runner works in its cwd).
  private codexWhy(rec: Pick<AgentRecord, "kind" | "terminal">): string | null {
    if (rec.kind !== undefined && rec.kind !== "issue") return WHY_TERMINAL.codexKind;
    if (!runtimesOn(this.d.env ?? process.env).includes("codex")) return WHY_TERMINAL.codexOff;
    if (rec.terminal === true) return WHY_TERMINAL.codexTerminal;
    if (!this.d.workers) return WHY_TERMINAL.codexWorkersOff;
    if (this.d.accounts.agent.kind === "local" && this.hold === "noScope") return WHY_TERMINAL.noScope;
    if (this.hold === "noAnswer") return this.holdWhy();
    return null;
  }

  // The switch of a kind, or null when it is on: a worker (no kind, or "issue"), a lead, the fleet
  // master and the Coordinator. Any other kind keeps its terminal.
  private switchOff(kind: AgentRecord["kind"]): string | null {
    if (kind === undefined || kind === "issue") return this.d.workers ? null : WHY_TERMINAL.workersOff;
    if (kind === "lead") return this.d.leads ? null : WHY_TERMINAL.leadsOff;
    if (kind === "fleet-master" || kind === "coordinator") return this.d.chief ? null : WHY_TERMINAL.chiefOff;
    return WHY_TERMINAL.kind;
  }

  eligible(rec: Pick<AgentRecord, "runtime" | "kind" | "clone" | "terminal">): boolean {
    return this.whyTerminal(rec) === null;
  }

  // The switch of the leads of this wiring (AGENT_HEADLESS_LEADS at its setup).
  get leadsOn(): boolean { return this.d.leads; }

  // The switch of the fleet master and the Coordinator of this wiring (AGENT_HEADLESS_CHIEF at its setup).
  get chiefOn(): boolean { return this.d.chief; }

  // The three switches are off: this wiring is there only for the runs that an earlier run left
  // (setupHeadless `left`). A headless worker that is not live then starts in a terminal
  // (recovery.ts workerOut).
  get switchesOff(): boolean { return !this.d.workers && !this.d.leads && !this.d.chief; }

  // What the boot found that holds new starts (WiringDeps.hold), or null: a new start goes to a
  // terminal (whyTerminal; recovery.ts for an agent that ran with no terminal), a live scope goes on.
  get hold(): WiringHold | null { return this.d.hold ?? null; }

  // The sentence of the hold, or null with no hold (whyTerminal; the Settings page).
  holdWhy(): string | null {
    if (this.hold === "noAnswer") return this.d.holdCause === "otherForm" ? WHY_TERMINAL.otherForm : WHY_TERMINAL.noAnswer;
    return this.hold ? WHY_TERMINAL[this.hold] : null;
  }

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
    // A persistent agent: before the spawn, so that an init that comes at once counts.
    if (isPersistentKind(rec.kind)) {
      const errBefore = await this.hostFor(id).errTail(id);
      this.state(id).lead = { login: rec.account ?? DEFAULT_ACCOUNT, init: false, errBefore };
    }
    this.state(id).startedAt = this.now();
    const codex = (rec.runtime ?? "claude") === "codex";
    if (codex) this.state(id).synth = true;
    // The turn runner is plain Node: the local holder gets the console's own node (the helper
    // starts the bare word from the agents' PATH).
    const command = codex && this.hostFor(id).transportKind === "local" ? process.execPath : "command" in l ? l.command : "";
    const r = await this.hostFor(id).spawn({ id, cwd: o.cwd, command, args: l.args, env, ...(claude ? { claude } : {}) });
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
    // No stream check for a Codex worker: its runner is not Claude.
    const check = !s.synth && s.known && !s.busy && !s.watch && !text.trimStart().startsWith("/") && h.has(id);
    const uuid = randomUUID();
    if (check) this.armWatch(id, s, uuid);
    s.lastSend = this.now();
    const r = await h.send(id, text, msgId, uuid);
    if (r !== "sent" && check) this.endWatch(s);
    return r;
  }

  private armWatch(id: string, s: State, uuid: string): void {
    const w: Watch = { uuid, init: false, ack: false, proof: false, started: false, during: this.failed };
    s.watch = w;
    // The limit of the init (the init stops it).
    w.timer = setTimeout(() => {
      if (s.watch !== w) return;
      s.watch = undefined;
      if (!this.hostFor(id).has(id)) return; // the program ended: its exit says it
      this.fail(id, w, `within ${Math.round((this.d.checkMs ?? CHECK_MS) / 1000)} s of a send`);
    }, this.d.checkMs ?? CHECK_MS);
    w.timer.unref?.();
  }

  private endWatch(s: State): void {
    if (s.watch) clearTimeout(s.watch.timer);
    s.watch = undefined;
  }

  private versionOf(id: string): string {
    return this.states.get(id)?.version ?? this.lastVersion ?? "version unknown";
  }

  private fail(id: string, w: Watch, when: string): void {
    if (this.failed) return;
    this.failed = { version: this.states.get(id)?.version ?? this.lastVersion, at: this.now() };
    const missing = [w.init ? null : "no init", w.ack ? null : "no ack"].filter(Boolean).join(" and ");
    this.log(`[headless] the stream check failed for ${id} (claude ${this.versionOf(id)}): ${missing} ${when}. New agents start in a terminal.`);
  }

  // A check passed. One armed in the failure ends it.
  private passed(id: string, w: Watch): void {
    if (!this.failed || w.during !== this.failed) return;
    this.failed = null;
    this.log(`[headless] the stream check passed for ${id} (claude ${this.versionOf(id)}): new agents start with no terminal again.`);
  }

  // In a turn now (an init or an ack since the last result).
  inTurn(id: string): boolean { return this.states.get(id)?.busy ?? false; }

  private onEvent(id: string, e: StreamEvent): void {
    const s = this.state(id);
    if (e.kind === "init") {
      if (s.lead) s.lead.init = true;
      s.busy = true;
      if (e.runtime === "codex") s.synth = true;
      // A new Codex thread: the record gets its id (the resume of the next start).
      if (s.synth && e.sessionId && e.sessionId !== s.sessionId) this.hook(id, s, { hook_event_name: "SessionStart", session_id: e.sessionId, source: "startup" });
      if (e.sessionId) s.sessionId = e.sessionId;
      // lastVersion is the version of claude; a Codex version must not take its place.
      if (e.version) { s.version = e.version; if (e.runtime !== "codex") this.lastVersion = e.version; }
      if (s.watch) { s.watch.init = true; clearTimeout(s.watch.timer); s.watch.timer = undefined; }
      this.checkModel(id, s, e.model);
    } else if (e.kind === "ack" && !e.local) {
      s.busy = true;
      if (s.watch) s.watch.ack = true;
      if (s.synth) this.hook(id, s, { hook_event_name: "UserPromptSubmit", ...(s.sessionId ? { session_id: s.sessionId } : {}), prompt: e.text });
    } else if (e.kind === "thinking" || e.kind === "assistant") {
      // A line of the message: only a program that took it writes it. After the init only, so "no
      // init within the limit of a send" keeps its meaning.
      const w = s.watch;
      if (w?.init && e.userUuid === w.uuid) w.proof = true;
      return;
    } else if (e.kind === "lifecycle") {
      if (s.watch && e.state === "started" && e.commandUuid === s.watch.uuid) s.watch.started = true;
      return;
    } else if (e.kind === "result") {
      if (s.lead) s.lead.errorText = e.isError && e.text ? e.text : undefined;
      s.busy = false;
      s.known = true;
      if (e.sessionId) s.sessionId = e.sessionId;
      if (s.synth) {
        this.hook(id, s, { hook_event_name: "Stop", ...(s.sessionId ? { session_id: s.sessionId } : {}), last_assistant_message: e.text ?? "" });
        // A sign-in or a limit of Codex: the user must act (the thread has the note too).
        if (e.end === "login" || e.end === "limit") this.d.tellUser(id, e.text ?? "Codex stopped.");
      }
      const w = s.watch;
      if (w && w.init && (w.ack || w.proof)) { this.endWatch(s); this.passed(id, w); }
      else if (w?.started) {
        // The turn of the message ended with no line of it. An error turn (an interrupt, a limit)
        // says nothing: Claude can end it before the replay.
        this.endWatch(s);
        if (!e.isError) this.fail(id, w, "before the end of the turn");
      } else if (w?.init) this.endWatch(s);
      // A turn that began before the message (Claude began it, or it was not read yet when the
      // send came): no verdict. With no init yet, the limit decides.
      this.settle(id, s, this.now());
      return;
    } else if (e.kind === "control") {
      // Only noted: the route that asked writes the record (api.ts, POST /api/agents/:id/model).
      if (e.model !== undefined) s.model = modelWord(e.model) ?? undefined;
      return;
    } else return;
    if (s.settle) { clearTimeout(s.settle); s.settle = undefined; }
    const w = s.watch;
    if (w?.init && w.ack) { this.endWatch(s); this.passed(id, w); }
  }

  // A hook of a Codex worker, posted by the console after the ones before it (the route keeps the
  // order of a turn: Stop, then the next turn's UserPromptSubmit).
  private hook(id: string, s: State, body: Record<string, unknown>): void {
    s.hooks = (s.hooks ?? Promise.resolve()).then(async () => {
      const rec = await this.d.load(id);
      if (!rec) return;
      await this.d.postHook(id, rec.hookToken, body);
    }).catch((err: unknown) => this.log(`[headless] ${id}: the ${String(body.hook_event_name)} hook failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  // The full delete of an agent: its Codex thread file goes too.
  dropThread(id: string): void { this.threads.remove(id); }

  // The Codex sign-in (codexlogin.ts): one mode of the turn runner on the workers' host, in the
  // workspace, with the env of an agent. A run before it goes first, with its folder (its lines can
  // hold the device code). Null: it runs; else why not.
  async codexRun(args: string[], sink: NonNullable<HeadlessWiring["loginSink"]>): Promise<string | null> {
    await this.codexRunEnd();
    this.loginSink = sink;
    const { env } = streamEnv(this.d.agentEnv(CODEX_LOGIN_ID));
    const command = this.host.transportKind === "local" ? process.execPath : "node";
    const r = await this.host.spawn({ id: CODEX_LOGIN_ID, cwd: resolveWorkspaceDir(this.d.env), command, args, env });
    if (r.ok) return null;
    if (this.loginSink === sink) this.loginSink = null;
    return r.why;
  }

  // The end of the sign-in's run: the program and its folder go.
  async codexRunEnd(): Promise<void> {
    this.loginSink = null;
    await this.host.remove(CODEX_LOGIN_ID);
  }

  // The program says its model before each turn. The record can have another word: the answer to a
  // set_model came too late, or a session went on on the model that it was saved on. Then the word
  // of the program counts. A model with none of the console's words changes nothing.
  private checkModel(id: string, s: State, name: string | null): void {
    const word = name === null ? null : modelWord(name);
    s.model = word ?? undefined;
    // No live program: the last lines of one that ended, read at the next start. They say nothing
    // of that start.
    if (!word || !this.d.runsOn || !this.hostFor(id).has(id)) return;
    void (async () => {
      const rec = await this.d.load(id);
      // A newer word came during the read, or the program ended: this one is old.
      if (!rec || rec.runModel === word || s.model !== word || this.states.get(id) !== s) return;
      await this.d.runsOn?.(id, word);
    })().catch((err: unknown) => this.log(`[headless] ${id}: the model was not written: ${err instanceof Error ? err.message : String(err)}`));
  }

  // The turn ended. Claude's Stop hook says idle; an interrupted turn has none: when the record
  // still says running a moment later (no new turn, no send since), the console posts the hook,
  // with the source TURN_ENDED and the time of the result (ended_at).
  private settle(id: string, s: State, at: number): void {
    if (s.settle) clearTimeout(s.settle);
    s.settle = setTimeout(() => {
      s.settle = undefined;
      if (s.busy || s.lastSend > at) return;
      void (async () => {
        const rec = await this.d.load(id);
        if (!rec || rec.status !== "running" || s.busy || s.lastSend > at) return;
        await this.d.postHook(id, rec.hookToken, {
          hook_event_name: "Notification", ...(s.sessionId ? { session_id: s.sessionId } : {}), message: "the turn ended",
          source: TURN_ENDED, ended_at: at,
        });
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
    if (killed || code === 0 || code === HOLDER_NO_SIGN_IN) { exit(); return; }
    // An error end: quick when this console started it less than QUICK_END_MS ago. A program with
    // no start of this console (a worker, or one that it took back at its boot) ran longer: its end
    // drops the count, and its exit does not wait for that write.
    if (!lead) { void this.noteEnd(id, false); exit(); return; }
    const quick = s?.startedAt !== undefined && this.now() - s.startedAt < QUICK_END_MS;
    // The marks first: the exit handler's status event then finds them.
    void (async () => {
      await this.noteEnd(id, quick);
      await this.leadEnded(id, lead);
    })().catch((err: unknown) =>
      this.log(`[headless] ${id}: the end of the agent was not read: ${err instanceof Error ? err.message : String(err)}`)).finally(exit);
  }

  // A launch of a persistent agent that threw (recovery.ts): one quick end.
  launchFailed(id: string): Promise<void> { return this.noteEnd(id, true); }

  private async noteEnd(id: string, quick: boolean): Promise<void> {
    await this.d.quickEnd?.(id, quick).catch((err: unknown) =>
      this.log(`[headless] ${id}: the quick end was not written: ${err instanceof Error ? err.message : String(err)}`));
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
  // (deleted while the console was down) goes. One folder after the other; all at the same time
  // with `together` (the hold "noAnswer": each call of a quiet helper waits for its time limit).
  async boot(store: Pick<SessionStore, "exists"> & Partial<Pick<SessionStore, "load">>, together = false): Promise<void> {
    const one = async (h: HeadlessHost, id: string): Promise<void> => {
      // Only a record file that is gone (ENOENT): one that cannot be read now (cut by a crash,
      // EMFILE) keeps its worker.
      if (!(await store.exists(id))) {
        const r = await h.remove(id);
        this.log(`[headless] ${id}: no record; its worker folder: ${r}`);
        return;
      }
      this.state(id).known = false;
      // A Codex worker: before its lines come again (they go on in its thread file).
      if ((await store.load?.(id).catch(() => null))?.runtime === "codex") this.state(id).synth = true;
      await h.reattach(id);
    };
    const all = this.hosts().flatMap((h) => h.owned().map((id) => [h, id] as const));
    if (!together) {
      for (const [h, id] of all) await one(h, id);
      return;
    }
    for (const [, id] of all) this.walking.add(id);
    const limit = setTimeout(() => this.walking.clear(), WALK_MS);
    limit.unref?.();
    try {
      await Promise.all(all.map(([h, id]) => one(h, id).finally(() => this.walking.delete(id))));
    } finally {
      clearTimeout(limit);
      this.walking.clear();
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
// Why setupHeadless made no wiring with a switch on (WHY_TERMINAL.noHelper), else null.
let offWhy: string | null = null;

// The wiring of this console, or null: the three switches are off and no agent with no terminal is
// left (or the workers' account has no transport).
export function headless(): HeadlessWiring | null { return current; }

// A switch on and no wiring: why its agents start in a terminal (recovery.ts noTerminalOffer). Null
// with a wiring, with both switches off, or before setupHeadless.
export function headlessOffWhy(): string | null { return offWhy; }

// Why new agents start in a terminal although the switches are on (index.ts: the Settings page):
// a failed stream check (it holds every new agent), else the sentence of the wiring's hold (null
// with no hold), or with no wiring headlessOffWhy.
export function headlessHoldWhy(): string | null {
  if (!current) return offWhy;
  return current.streamCheckFailed() ? WHY_TERMINAL.checkFailed : current.holdWhy();
}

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
// (caps once per account; a caps with no answer is tried once more) whose caps has the h-verbs.
// An old helper or a bad conf is one log line, no transport for that account (its agents start
// in a terminal) and the warning of the Server page (HEADLESS_HELPER_OLD). A caps with no answer
// twice is one log line; that account keeps its transport (a live scope is attached again), and
// the wiring gets the hold "noAnswer" and its own warning (HEADLESS_HELPER_NO_ANSWER; it holds
// every new start, so it comes before the helper's warning; "oldClaude" comes before it). A caps
// that answered twice in a form that this console cannot read (terminal.ts CAPS_OTHER_FORM) is the
// same hold, with the cause "otherForm" and HEADLESS_HELPER_OTHER_FORM in place of the no-answer
// warning, only when no account was quiet by a time-out or another fault. Basic
// protection always gets its wiring (the agents that live in a scope are reconnected) and probes
// a systemd user scope (local.ts probeUserScope): no scope (or a probe that throws) is one log
// line, its own warning and the wiring's noScope (new agents start in a terminal; no live scope
// stops for it). No transport of the workers' account: no wiring. Also
// with all three switches off: the hosts of the switches off (hostOff) get the same transports and
// folders. The two warnings never come together: the probe is basic protection only, the
// helper's warning strong protection only.
// Both protections: the version of the launch's Claude (claudeVersion, read at the same time as
// the probe or the caps). Below STREAM_MIN_CLAUDE (launch.ts): the hold "oldClaude", one log line
// and its own warning (it holds every new start, so it comes before the helper's warning; the
// no-scope hold comes first). Not known (null): no hold, the stream check stays the guard.
// The three switches off: no wiring, unless `left` says that an agent with no terminal is left.
// Then the same steps make the wiring with the switches off (the second account's caps too), with
// one log line and no warning: nothing new starts headless, so no hold is news for the page.
export async function setupHeadless(o: {
  env?: Env;
  agentExec?: AgentExec;
  chiefExec?: AgentExec;
  deps: Omit<WiringDeps, "accounts" | "workers" | "leads" | "chief" | "env" | "hold" | "holdCause">;
  capsTimeoutMs?: number;         // tests
  helperUnitPrefix?: string;      // tests: the helper's scope names (they end in "headless-")
  scopeProbe?: () => Promise<ScopeProbe>; // tests; default probeUserScope
  // The version of the launch's Claude (index.ts: launch.ts streamClaudeVersion). None: not read.
  claudeVersion?: () => Promise<string | null>;
  // Asked only with the three switches off: an agent that ran with no terminal is left (index.ts:
  // a record with host "headless" that is not closed). None, false or a throw: no wiring.
  left?: () => Promise<boolean>;
}): Promise<{ wiring: HeadlessWiring | null; warning: Warning | null }> {
  offWhy = null;
  const env = o.env ?? process.env;
  const unitPrefix = o.helperUnitPrefix ?? DEFAULT_UNIT_PREFIX;
  setHeadlessOff({
    env, agentExec: o.agentExec, chiefExec: o.chiefExec, unitPrefix,
    ...(o.deps.host ? { host: o.deps.host } : {}), ...(o.deps.chiefStateDir ? { chiefStateDir: o.deps.chiefStateDir } : {}),
    tellUser: o.deps.tellUser,
  });
  const workers = headlessWanted(env), leads = leadsHeadlessWanted(env), chief = chiefHeadlessWanted(env);
  const allOff = !workers && !leads && !chief;
  if (allOff && !(o.left && (await o.left().catch(() => false)))) return { wiring: null, warning: null };
  const switches = { workers, leads, chief };
  const log = o.deps.log ?? ((l: string) => console.warn(l));
  if (allOff) log("[headless] the switches are off; agents that run with no terminal now go on until they move");
  const warn = (w: Warning | null): Warning | null => (allOff ? null : w);
  const dirs = headlessDirs(env);
  // Read now, used after the probe or the caps: the boot waits for the longer of the two only.
  const version = o.claudeVersion ? o.claudeVersion().catch(() => null) : Promise.resolve(null);
  const oldClaude = async (): Promise<boolean> => {
    const v = await version;
    if (!streamClaudeOld(v)) return false;
    log(`[headless] Claude ${v} is below ${STREAM_MIN_CLAUDE}, the version of the stream path. Agents start in a terminal; an agent that runs with no terminal now goes on.`);
    return true;
  };
  let accounts: Partial<HeadlessAccounts> = {};
  let bad = 0; // accounts whose helper is too old or has no h-verbs
  let quiet = 0; // accounts whose helper did not answer its caps (two tries)
  let otherForm = 0; // accounts whose helper answered its caps in a form that this console cannot read (two tries)
  if (!hardenedDeployment(env)) {
    let probe: ScopeProbe;
    try { probe = await (o.scopeProbe ?? probeUserScope)(); } catch (e) { probe = { ok: false, why: e instanceof Error ? e.message : String(e) }; }
    const agent = new LocalTransport({ runDir: o.deps.host?.runDir ?? dirs.runDir, unitPrefix: o.deps.host?.unitPrefix ?? localUnitPrefix(env) });
    if (!probe.ok) {
      log(`[headless] the console's account: no systemd user scope (${probe.why}). Agents start in a terminal; an agent that runs with no terminal now goes on.`);
      return { wiring: initHeadless({ ...o.deps, env, ...switches, hold: "noScope", accounts: { agent } }), warning: warn(HEADLESS_NO_SCOPE) };
    }
    accounts.agent = agent;
  } else {
    const helperOf = async (who: string, x: AgentExec | undefined, stateDir: string): Promise<HolderTransport | undefined> => {
      if (!x) return undefined;
      const caps: Caps = await oneRetry(() => helperCaps(x, o.capsTimeoutMs), (c) => "failed" in c);
      const transport = () => new HelperTransport({ exec: x, stateDir, unitPrefix, onData: () => {}, log });
      if (caps.hverbs) return transport();
      if ("failed" in caps) {
        log(`[headless] ${who}: caps failed twice (${caps.failed}). Agents start in a terminal; an agent that runs with no terminal now goes on.`);
        if (caps.failed === CAPS_OTHER_FORM) otherForm += 1;
        else quiet += 1;
        return transport();
      }
      const why = "old" in caps ? "the helper is too old (no caps verb)" : "the helper's conf has no h-verbs";
      log(`[headless] ${who}: ${why}. Its agents start in a terminal.`);
      bad += 1;
      return undefined;
    };
    // The same state folders as the hosts' (helper.ts: the host's lock and the run mark per id).
    // The second account runs only persistent agents here: no caps of it (no warning) while the
    // switches of the leads and of the fleet master and the Coordinator are off. With all three
    // switches off (a run is left) its caps run: a persistent agent left there is taken back.
    // The caps of the two accounts run at the same time: the boot waits for the longer one only.
    const [agent, second] = await Promise.all([
      helperOf("the workers' account", o.agentExec, o.deps.host?.stateDir ?? dirs.stateDir),
      leads || chief || allOff ? helperOf("the second account", o.chiefExec, o.deps.chiefStateDir ?? dirs.chiefStateDir) : undefined,
    ]);
    accounts = { agent, chief: second };
  }
  const helperWarning = bad > 0 ? HEADLESS_HELPER_OLD : null;
  if (!accounts.agent) {
    if (!helperWarning) log("[headless] the workers' account has no helper: agents start in a terminal");
    offWhy = WHY_TERMINAL.noHelper;
    return { wiring: null, warning: warn(helperWarning) };
  }
  const both = { agent: accounts.agent, ...(accounts.chief ? { chief: accounts.chief } : {}) };
  if (await oldClaude()) return { wiring: initHeadless({ ...o.deps, env, ...switches, hold: "oldClaude", accounts: both }), warning: warn(HEADLESS_OLD_CLAUDE) };
  if (quiet > 0) return { wiring: initHeadless({ ...o.deps, env, ...switches, hold: "noAnswer", accounts: both }), warning: warn(HEADLESS_HELPER_NO_ANSWER) };
  if (otherForm > 0) {
    return { wiring: initHeadless({ ...o.deps, env, ...switches, hold: "noAnswer", holdCause: "otherForm", accounts: both }), warning: warn(HEADLESS_HELPER_OTHER_FORM) };
  }
  const warning = helperWarning;
  const wiring = initHeadless({ ...o.deps, env, ...switches, accounts: both });
  // The lines of the leads and of the fleet master and the Coordinator come from the answer that
  // the page reads (whyTerminal).
  const leadWhy = leads ? wiring.whyTerminal({ kind: "lead" }) : null;
  const chiefWhy = chief ? wiring.whyTerminal({ kind: "fleet-master" }) : null;
  const news = [workers ? "workers" : null, leads && !leadWhy ? "leads" : null].filter(Boolean);
  const on = [news.length > 0 ? `new ${news.join(" and ")}` : null, chief && !chiefWhy ? "the fleet master and the Coordinator" : null].filter(Boolean);
  if (on.length > 0) log(`[headless] on: ${on.join(", ")} start headless${wiring.chiefHost ? " (both accounts)" : ""}`);
  if (leadWhy) log(`[headless] new leads start in a terminal: ${leadWhy}`);
  if (chiefWhy) log(`[headless] the fleet master and the Coordinator start in a terminal: ${chiefWhy}`);
  return { wiring, warning: warn(warning) };
}

// Index.ts, once its routes are there: with a wiring (a switch on, or a run left), the boot first (each worker is live again
// before the first tick of the auto-continue), then the auto-continue; its stop, or null when the
// boot failed. With no wiring (switches off, or no helper): one log line when headless workers are left, and null.
// The hold "noAnswer": the boot does not wait for the walk (all folders at the same time, boot());
// the auto-continue starts at once, its first tick after everyMs, and a failed walk stops it. A
// folder that the walk has not taken back yet has no run here (seamOf hasSession, WALK_MS at
// most): the check of the records at boot shows a running one as idle. A resume of it, or a line
// to it, waits for that folder's reattach (host.ts: one call per id at a time), then follows the
// rule of recovery.ts workerOut (a terminal only after the left run stopped; no stop, no start).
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
  if (w.hold === "noAnswer") {
    const stop = w.startAutoContinue(ops, everyMs);
    void w.boot(store, true).catch((e: unknown) => {
      stop();
      log(`[headless] boot skipped: ${e instanceof Error ? e.message : String(e)}`);
    });
    return stop;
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
  offWhy = null;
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
  if (which === "local") h = new HeadlessHost({ ...dirs, unitPrefix: localUnitPrefix(env), ...opts });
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
