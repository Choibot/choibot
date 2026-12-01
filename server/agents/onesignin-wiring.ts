// server/agents/onesignin-wiring.ts — the boot wiring of the one Claude sign-in (piece S): the
// gate and its one log line, the sweep of old mint folders, the token status of each account
// (ClaudeHold), the mint's helper calls, the holds of the exit handler and of the waits, and what
// the agents API and the Set-up probes get. index.ts calls bootOneSignIn once and passes on what
// it returns.
//
// Off (the switch is not "1", no pairing, an old helper, an old root Claude): every getter gives
// back today's value as it came in, and the deps it adds are {}. So boot and every path are today's.
// One exception (R30): a failed boot probe of the helper while a mint record exists adds only
// `oneSignInNotChecked`, so a sign-in start is refused (503) and today's flow does not run.
// The rule follows the protection level (the helper and its two accounts), never the place.
import { execFile, spawn } from "node:child_process";
import { parseStatus } from "../../bin/lib/login.js";
import type { ChiefWait, WaitedStarts } from "../chief/chiefwait.js";
import { COORDINATOR_ID } from "../coordinator/paths.js";
import type { EventHub } from "../events.js";
import { FLEET_MASTER_ID } from "../master/paths.js";
import { agentAuthCommand, type AgentAuth, type AgentLoginStatus } from "./agentlogin.js";
import { ClaudeHold, accountOfAgent, holdStarter, workerSignIn } from "./claudehold.js";
import { STATUS_MS } from "./claudelogin.js";
import { runLogout } from "./claudelogout.js";
import { sweepMintDirs, type ClaudeMintDeps } from "./claudemint.js";
import type { OneSignInDeps } from "./onesignin-api.js";
import { checkOneSignIn, mintRecordFile, oneSignInMode, oneSignInSwitch, onOneSignInChange, parseTokenStatus, readMintRecord, refreshOneSignIn, tokenStatusCommand, type GateAnswer, type TokenAccount } from "./onesignin.js";
import { pick } from "./runtimes/index.js";
import type { SessionStore } from "./store.js";
import { execHelper, helperArgv, helperEnv, type AgentExec, type HelperRun } from "./terminal.js";

type Env = Record<string, string | undefined>;
type Result = { code: number; stdout: string; stderr: string };
// One helper call with bytes on its stdin (`claude-token set`).
export type HelperInput = (cmd: string, args: string[], input: Buffer) => Promise<Result>;
type StatusReader = Pick<AgentLoginStatus, "read" | "forget">;

const HELPER_MS = 10_000;
// A gate that is NOT KNOWN at boot with a mint record: this many tries, this far apart (R28).
const BOOT_TRIES = 3;
const BOOT_GAP_MS = 2_000;
// A boot probe of the helper failed (R30): NOT KNOWN, and no try again (the probe runs at boot only).
const PROBE_FAILED = "helper probe failed";
// What `claude-token set` takes: one line (piece H spec, section 2).
const NL = Buffer.from("\n");

export type OneSignInBootDeps = {
  env: Env;
  // The console's data dir (defaults.ts resolveAppDataDir): the mint record and the mint folders.
  dataDir: string;
  // The chief core is on: the one sign-in needs the pairing (ruling R17). Without it: never available.
  pairing: boolean;
  // The facts of the boot probes (index.ts, R30). configured: the config sets up a helper (strong
  // protection with the agents' uid). probeFailed: a probe of it (the agents' or the second
  // account's) failed, so an exec object below is missing for that reason, not by the config.
  helper: { configured: boolean; probeFailed: boolean };
  agentExec?: AgentExec;
  chiefExec?: AgentExec;
  agentAuth: AgentAuth | null;
  chiefAuth: AgentAuth | null;
  agentStatus: StatusReader | null;
  chiefStatus: StatusReader | null;
  store: Pick<SessionStore, "list" | "load">;
  hub: Pick<EventHub, "subscribe">;
  // The helper calls (tests give fakes). run: the gate, the token status, the clear.
  // runIn: the set. exec: who and the logouts. Defaults: the real helper.
  run?: HelperRun;
  runIn?: HelperInput;
  exec?: typeof execFile;
  rootClaudeVersion?: () => Promise<string | null>;
  mint?: Partial<Omit<ClaudeMintDeps, "dataDir" | "store" | "who" | "logoutOld" | "onDone" | "onPartial" | "clearTokens">>;
  log?: (s: string) => void;
  // The wait between two tries of the boot gate (tests give a fake).
  sleep?: (ms: number) => Promise<void>;
};

type Hold = Pick<ClaudeHold, "tokenSet" | "signedOut" | "forget">;
type Start = (id: string) => Promise<unknown>;

export type OneSignInWiring = {
  available: boolean;
  why: string | null;
  hold: Hold | null;
  // ChiefWait.signedIn: while active, the chief account's token (spec: ChiefWait does not ask).
  chiefSignedIn: (today: () => Promise<boolean>) => () => Promise<boolean>;
  // The sync wait flag of a persistent agent: while active, a KNOWN missing token of its account
  // (kept by ClaudeHold), or today's flag: a ChiefWait wait (the R7 hold too) or a sign-out's hold.
  // Both are sync peeks: no sign-in is read for them.
  waitsForLogin: (today: (id: string) => boolean) => (id: string) => boolean;
  // The hold of a new worker of the Set-up and the issues (spawn.ts makeSpawnDeps `hold`).
  workerHold: (today: (() => Promise<boolean>) | undefined) => (() => Promise<boolean>) | undefined;
  // notChecked: a helper probe failed at boot while a mint record exists (R30): the mode is off,
  // and a sign-in start is refused (503), never today's flow.
  agentApi: { claudeHold?: Pick<ClaudeHold, "tokenSet" | "signedOut">; oneSignIn?: OneSignInDeps; oneSignInNotChecked?: true };
  setup: { oneSignIn?: { active: () => boolean; hold: Pick<ClaudeHold, "tokenSet" | "signedOut">; chiefStatus: () => ReturnType<StatusReader["read"]> } };
  exit: (o: { chiefWait?: Pick<ChiefWait, "mayStart" | "hold">; start: Start }) => {
    noSignIn?: { active: () => boolean; claude: (id: string) => boolean | Promise<boolean>; onHold: (id: string) => void };
  };
  stop: () => void;
};

// One helper call with `input` on its stdin, the helper env (terminal.ts helperEnv), ended with
// SIGTERM after `timeoutMs`, as execHelper (terminal.ts) does: sudo relays SIGTERM to the helper,
// never SIGKILL. Never rejects. The caller wipes `input` after it resolves.
export function execHelperInput(timeoutMs: number): HelperInput {
  return (cmd, args, input) => new Promise((done) => {
    let out = "";
    let err = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { env: helperEnv(process.env) as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      done({ code: -1, stdout: "", stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (s: string) => { if (out.length < 4096) out += s; });
    child.stderr?.setEncoding("utf8").on("data", (s: string) => { if (err.length < 4096) err += s; });
    child.on("error", (e) => { clearTimeout(timer); done({ code: -1, stdout: out, stderr: e.message }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code: code ?? -1, stdout: out, stderr: err }); });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

// The start of one held persistent agent (holdStarter `start`): through its own ensure, which loads
// the record again (never a raw spawn). A lead that is gone (removed, or no record) does not start.
export async function startHeldOne(id: string, s: WaitedStarts): Promise<void> {
  if (id === FLEET_MASTER_ID) { await s.master(); return; }
  if (id === COORDINATOR_ID) { await s.coordinator?.(); return; }
  if (!id.startsWith("lead-") || !s.lead) return;
  if (s.leadGone && (await s.leadGone(id).catch(() => false))) return;
  await s.lead(id.slice("lead-".length));
}

// Who the token is, from `claude auth status` (JSON): loggedIn as Claude says it (true or false;
// null = no answer, e.g. no JSON), the e-mail and the organisation, each a short plain text or null.
// A helper reattach (terminal.ts signCheckOf): the sign line in the tail of the session means exit
// 78 only while the one sign-in is active, and only for a Claude agent. Off, a codex agent, or no
// record: the session keeps its own code (as on main).
export function reattachSignCheck(store: Pick<SessionStore, "load">): (id: string) => Promise<boolean> {
  return async (id) => {
    if (!oneSignInMode().active) return false;
    const rec = await store.load(id).catch(() => null);
    return rec !== null && pick(rec).id === "claude";
  };
}

export function whoOf(stdout: string): { loggedIn: boolean | null; email: string | null; org: string | null } {
  const email = parseStatus(stdout).email;
  let loggedIn: boolean | null = null;
  let org: string | null = null;
  try {
    const raw = JSON.parse(stdout) as Record<string, unknown> | null;
    loggedIn = raw?.loggedIn === true ? true : raw?.loggedIn === false ? false : null;
    const v = raw?.orgName;
    org = typeof v === "string" && /^[\w.@+ -]{1,80}$/.test(v) ? v : null;
  } catch { /* no JSON: no answer, no organisation */ }
  return { loggedIn, email: loggedIn === false ? null : email, org: loggedIn === false ? null : org };
}

const OFF_API = {};
const NOT_CHECKED_API = { oneSignInNotChecked: true } as const;

function off(available: false, why: string | null, agentApi: OneSignInWiring["agentApi"] = OFF_API): OneSignInWiring {
  return {
    available, why, hold: null,
    chiefSignedIn: (today) => today,
    waitsForLogin: (today) => today,
    workerHold: (today) => today,
    agentApi,
    setup: {},
    exit: () => ({}),
    stop: () => {},
  };
}

export async function bootOneSignIn(d: OneSignInBootDeps): Promise<OneSignInWiring> {
  const log = d.log ?? ((s: string) => console.warn(s));
  // A mint folder that a kill left (it may hold sign-in files): gone before any route answers.
  const swept = await sweepMintDirs(d.dataDir);
  if (swept > 0) log(`[sign-in] removed ${swept} old sign-in folder(s)`);

  const file = mintRecordFile(d.dataDir);
  const run = d.run ?? execHelper(HELPER_MS);
  // The gate: null = available, else why not, DEFINITE or NOT KNOWN (onesignin.ts, ruling R28).
  // Read at boot, again before each new mint (spec). The parts of the config come first: a try
  // again does not change them. A part that is missing because a boot probe failed is NOT KNOWN
  // (R30); only the config makes it DEFINITE.
  const gate = async (): Promise<GateAnswer> => {
    if (!oneSignInSwitch(d.env)) return { why: "switch off", definite: true };
    if (!d.pairing) return { why: "no pairing", definite: true };
    if (d.helper.probeFailed) return { why: PROBE_FAILED, definite: false };
    if (!d.helper.configured) return { why: "no helper set up", definite: true };
    if (!d.agentExec || !d.chiefExec) return { why: "no chief account", definite: true };
    if (!(d.agentAuth && d.chiefAuth && d.agentStatus && d.chiefStatus)) return { why: "no Claude folder of an account", definite: true };
    return checkOneSignIn({ env: d.env, agentExec: d.agentExec, chiefExec: d.chiefExec, run, rootClaudeVersion: d.rootClaudeVersion })
      .catch((): GateAnswer => ({ why: "the check failed", definite: false }));
  };
  const notKnown = (g: GateAnswer): g is { why: string; definite: false } => g.why !== null && !g.definite;
  const notAvailable = (why: string) => `[sign-in] one Claude sign-in not available: ${why}; two sign-ins as today`;
  let g = await gate();
  // NOT KNOWN with a mint record: the tokens are on the accounts and the old sign-ins are gone,
  // so a short failure must not turn the mode off. Try again; still not known: available.
  // A failed boot probe with a record (R30): not available, and a sign-in start is refused.
  const record = notKnown(g) && (await readMintRecord(file)) !== null;
  const held = record && g.why === PROBE_FAILED;
  let unchecked: string | null = null;
  if (record && !held) {
    const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let i = 1; i < BOOT_TRIES && notKnown(g); i++) {
      await sleep(BOOT_GAP_MS);
      g = await gate();
    }
    if (notKnown(g)) { unchecked = g.why; g = { why: null }; }
  }
  const why = g.why;
  const available = why === null;
  await refreshOneSignIn(file, available, why);
  // Switch off: no line (today's boot). Else one line.
  if (why !== "switch off") {
    log(why === null
      ? `[sign-in] one Claude sign-in for your lead and your helpers: available${oneSignInMode().active ? ", signed in" : ""}${unchecked ? ` (not checked: ${unchecked})` : ""}`
      : held ? `[sign-in] one Claude sign-in not available: ${why}; a sign-in is refused until a boot checks it`
      : notAvailable(why));
  }
  if (why !== null) return off(false, why, held ? NOT_CHECKED_API : OFF_API);

  const agentExec = d.agentExec!;
  const chiefExec = d.chiefExec!;
  const agentAuth = d.agentAuth!;
  const chiefAuth = d.chiefAuth!;
  const agentStatus = d.agentStatus!;
  const chiefStatus = d.chiefStatus!;
  const runIn = d.runIn ?? execHelperInput(HELPER_MS);
  const exec = d.exec ?? execFile;
  const execOf = (a: TokenAccount): AgentExec => (a === "chief" ? chiefExec : agentExec);

  // The token status of one account: true set, false none, null no answer.
  const status = async (a: TokenAccount): Promise<boolean | null> => {
    const { bin, args } = tokenStatusCommand(execOf(a));
    const r = await run(bin, args).catch(() => null);
    if (!r || r.code !== 0) return null;
    const p = parseTokenStatus(r.stdout);
    return p ? p.set : null;
  };
  // The last answer of each account, for the sync wait flag. Dropped with the hold's own.
  const last = new Map<TokenAccount, boolean | null>();
  let gen = 0;
  const kept = new ClaudeHold({
    status: async (a) => {
      const g = gen;
      const v = await status(a);
      if (g === gen) last.set(a, v);
      return v;
    },
  });
  const hold: Hold = {
    tokenSet: (a) => kept.tokenSet(a),
    signedOut: (a) => kept.signedOut(a),
    forget: () => { gen++; last.clear(); kept.forget(); },
  };
  const active = (): boolean => oneSignInMode().active;

  // A change of the mode: the kept reads of the old form are dropped (note 3).
  const unlisten = onOneSignInChange(() => {
    agentStatus.forget();
    chiefStatus.forget();
    hold.forget();
  });

  // Is the agent a Claude agent? Sync (the exit handler): from the records, kept up to date by
  // the events of a record. An unknown id is not one (today's exit).
  const claudeIds = new Map<string, boolean>();
  const note = async (id: string): Promise<void> => {
    const rec = await d.store.load(id).catch(() => null);
    if (rec) claudeIds.set(id, pick(rec).id === "claude");
  };
  // An id that is not known yet (a new agent that exits before its status load ends): its record,
  // read now. No record: not one (today's exit).
  const claudeOf = (id: string): boolean | Promise<boolean> => {
    const known = claudeIds.get(id);
    if (known !== undefined) return known;
    return d.store.load(id).then((rec) => {
      if (!rec) return false;
      const yes = pick(rec).id === "claude";
      claudeIds.set(id, yes);
      return yes;
    }, () => false);
  };
  for (const rec of await d.store.list().catch(() => [])) claudeIds.set(rec.id, pick(rec).id === "claude");
  const unsubscribe = d.hub.subscribe((e) => {
    if ((e.type === "agent-status" && e.status === "running") || e.type === "agent-reopened") void note(e.agentId);
  });

  // The mint's helper calls (note 7).
  const store = async (a: TokenAccount, token: Buffer): Promise<boolean> => {
    const argv = helperArgv(execOf(a), "claude-token", ["set"]);
    const line = Buffer.concat([token, NL]);
    try {
      return (await runIn(argv[0], argv.slice(1), line)).code === 0;
    } catch {
      return false;
    } finally {
      line.fill(0);
    }
  };
  // The token's status form: the mode is not active yet at the first mint.
  const who = (): Promise<{ loggedIn: boolean | null; email: string | null; org: string | null }> => new Promise((done) => {
    const c = agentAuthCommand(chiefAuth, "status", { token: true });
    try {
      // `claude auth status` ends with 1 when it is not signed in: its JSON is the answer.
      exec(c.bin, c.args, { env: c.env, timeout: STATUS_MS }, (_err, stdout) => done(whoOf(String(stdout ?? ""))));
    } catch {
      done({ loggedIn: null, email: null, org: null });
    }
  });
  const logoutOld = async (): Promise<void> => {
    const chief = await runLogout(agentAuthCommand(chiefAuth, "logout"), { run: exec });
    const agent = await runLogout(agentAuthCommand(agentAuth, "logout"), { run: exec });
    if (!chief.ok || !agent.ok) throw new Error("a logout failed");
  };
  const clear = async (): Promise<{ chief: boolean; agent: boolean }> => {
    const one = async (a: TokenAccount): Promise<boolean> => {
      const argv = helperArgv(execOf(a), "claude-token", ["clear"]);
      return (await run(argv[0], argv.slice(1)).catch(() => null))?.code === 0;
    };
    return { chief: await one("chief"), agent: await one("agent") };
  };
  const worker = workerSignIn(hold);
  // Before each new mint (api.ts): the gate again (R28). DEFINITE: the mode is off now, with one
  // line, and the route takes today's login flow. NOT KNOWN: the mode stays, and the start is
  // refused (the route answers 503); never today's flow while a record exists.
  const regate = async (): Promise<"ok" | "gone" | "unknown"> => {
    const g = await gate();
    if (g.why === null) return "ok";
    if (notKnown(g)) {
      log(`[sign-in] one Claude sign-in not checked: ${g.why}; the start is refused`);
      return "unknown";
    }
    // Two starts at the same time: one line.
    const was = oneSignInMode().available;
    await refreshOneSignIn(file, false, g.why);
    if (was) log(notAvailable(g.why));
    return "gone";
  };

  return {
    available: true, why: null, hold,
    chiefSignedIn: (today) => () => (active() ? hold.tokenSet("chief") : today()),
    waitsForLogin: (today) => (id) => {
      if (!active()) return today(id);
      const a = accountOfAgent(id);
      // A read for the next call (ClaudeHold keeps it: at most one helper call a minute).
      void hold.tokenSet(a).catch(() => {});
      return last.get(a) === false || today(id);
    },
    workerHold: (today) => () => (active() ? worker.signedOut() : today ? today() : Promise.resolve(false)),
    agentApi: {
      claudeHold: hold,
      oneSignIn: { file, mint: { ...d.mint, dataDir: d.dataDir, store, who, logoutOld }, clear, hold, gate: regate },
    },
    setup: { oneSignIn: { active, hold, chiefStatus: () => chiefStatus.read() } },
    exit: (o) => ({
      noSignIn: {
        active,
        claude: claudeOf,
        onHold: o.chiefWait
          ? holdStarter({ hold, chiefWait: o.chiefWait, get: (id) => d.store.load(id), start: o.start })
          : () => hold.forget(),
      },
    }),
    stop: () => { unlisten(); unsubscribe(); },
  };
}
