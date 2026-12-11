// server/agents/headless/wiring.test.ts — the headless workers in the product (wiring.ts), with the
// fake stream claude (../testdata/headless/fake-stream-claude.mjs) in real systemd user scopes.
// Each test has its own temp folder and its own unit names. After each test the wiring goes, a
// new host closes every worker of the test with remove(), and the test fails if a unit is left.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ComposerGate, leadStartComes } from "../composer.js";
import { hostOf } from "../host.js";
import { typeIntoAgentWhy, type ReplyTerminals } from "../../issues/reply.js";
import { HEADLESS_MAX_BYTES, HeadlessHost, cleanLogLine } from "./host.js";
import type { StreamEvent } from "./stream.js";
import { HelperTransport } from "./helper.js";
import { LocalTransport } from "./local.js";
import {
  HEADLESS_HELD, HEADLESS_NOT_STOPPED, HeadlessWiring, QUICK_END_MS, STREAM_FLAGS, TURN_ENDED, WHY_TERMINAL, acceptInbound, chiefHeadlessWanted, endHeadless,
  endLeftHeadless, headless, headlessOffWhy,
  headlessLog, headlessRemover, headlessWanted, hookPoster, initHeadless, leadsHeadlessWanted, leftHeadless, leadNeedsOneSignIn, removeHeadless,
  setHeadlessOffHost, setupHeadless, startHeadless, stopHeadlessOff, streamEnv, type WiringDeps,
} from "./wiring.js";
import { helperRig } from "../testdata/headless/helper-rig.js";
import { SessionStore, type AgentRecord } from "../store.js";
import { EventHub, type ConsoleEvent } from "../../events.js";
import { spawnAgent, type SpawnDeps } from "../spawn.js";
import { resumeAgent, switchAccount, wantedHost, type RecoveryCtx } from "../recovery.js";
import { CHIEF_PROMPT_REV } from "../../chief/paths.js";
import { chiefCurrent } from "../../chief/chiefaccount.js";
import { agentExitHandler } from "../exit.js";
import { registerAgentApi } from "../api.js";
import { ACTOR_HEADER, FLEET_ACTOR } from "../../master/acted.js";
import { promptKeySeq } from "../prompt.js";
import type { LimitLogin as LoginInfo } from "../../chief/limit/service.js";
import { LeadRuntimes, holdOnRelaunch } from "../../chief/leads/lead.js";
import { restartSession, type ChiefRelaunchCtx } from "../../chief/relaunch.js";
import { LEAD_STREAM_FLAGS, claudeRuntime } from "../runtimes/claude.js";
import { STREAM_MIN_CLAUDE } from "../launch.js";
import { HEADLESS_HELPER_NO_ANSWER, HEADLESS_HELPER_OTHER_FORM, HEADLESS_NO_SCOPE, HEADLESS_OLD_CLAUDE } from "../../health/warn.js";
import { CAPS_OTHER_FORM } from "../terminal.js";
import { setOneSignIn } from "../onesignin.js";
import { MessageDeliverer, STOP_REASONS } from "../../chief/messages/deliver.js";
import { MessageStore } from "../../chief/messages/store.js";

const FAKE = fileURLToPath(new URL("../testdata/headless/fake-stream-claude.mjs", import.meta.url));
const PREFIX = `headless-wiring-${process.pid}-${randomBytes(3).toString("hex")}-`;
const SYSTEMCTL = existsSync("/usr/bin/systemctl") ? "/usr/bin/systemctl" : "/bin/systemctl";
const noTerminal = new Proxy({}, { get: () => () => { throw new Error("the terminal was used"); } }) as unknown as ReplyTerminals;

function userSystemd(): boolean {
  try { execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--no-legend"], { stdio: "ignore" }); return true; } catch { return false; }
}
function ourUnits(): string[] {
  const out = execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--all", "--plain", "--no-legend"], { encoding: "utf8", maxBuffer: 64 << 20 });
  return out.split("\n").map((l) => l.split(/\s+/).find((t) => t.startsWith(PREFIX))).filter((u): u is string => !!u);
}
function stopOurUnits(): void {
  const units = ourUnits();
  if (units.length === 0) return;
  try { execFileSync(SYSTEMCTL, ["--user", "stop", ...units], { stdio: "ignore" }); } catch { /* gone already */ }
  try { execFileSync(SYSTEMCTL, ["--user", "reset-failed", ...units], { stdio: "ignore" }); } catch { /* not failed */ }
}

// The tests that start a program need a user systemd (as host.test.ts).
const SYSTEMD = userSystemd();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => T | undefined | null | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(20);
  }
}

let tmp: string;
let wirings: HeadlessWiring[] = [];

beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "headless-wiring-")); });
afterEach(async () => {
  endHeadless();
  for (const w of wirings) w.shutdown();
  wirings = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  let leaked: string[] = [];
  if (SYSTEMD) {
    const closer = new HeadlessHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: PREFIX });
    let ids: string[] = [];
    try { ids = readdirSync(join(tmp, "run")); } catch { /* no worker */ }
    for (const id of ids) await closer.remove(id);
    closer.shutdown();
    const end = Date.now() + 3_000;
    while ((leaked = ourUnits()).length > 0 && Date.now() < end) await sleep(50);
    stopOurUnits();
  }
  rmSync(tmp, { recursive: true, force: true });
  expect(leaked).toEqual([]);
}, 30_000);

// The fake as an executable (the wiring puts the stream flags first: `node -p` would be node's).
// Written once per test: a write over a program that runs fails (ETXTBSY).
function program(name: string, body: string): string {
  const p = join(tmp, name);
  if (existsSync(p)) return p;
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}
const fakeClaude = () => program("fake-claude", `exec "${process.execPath}" "${FAKE}" "$@"`);
// A program that reads its input and never answers (a claude whose stream changed).
const silent = () => program("silent-claude", "exec cat > /dev/null");

type Rig = {
  w: HeadlessWiring; exits: Array<[string, number, boolean]>; posts: Array<[string, string, Record<string, unknown>]>;
  told: Array<[string, string]>; logs: string[]; recs: Map<string, AgentRecord>;
};

function rig(over: Partial<WiringDeps> = {}, recs = new Map<string, AgentRecord>()): Rig {
  const exits: Rig["exits"] = [];
  const posts: Rig["posts"] = [];
  const told: Rig["told"] = [];
  const logs: string[] = [];
  const w = new HeadlessWiring(deps({ exits, posts, told, logs, recs }, over));
  wirings.push(w);
  return { w, exits, posts, told, logs, recs };
}

// The wiring of this console, as index.ts makes it (headless() and hostOf() find it).
function consoleRig(over: Partial<WiringDeps> = {}, recs = new Map<string, AgentRecord>()): Rig {
  const r = { exits: [], posts: [], told: [], logs: [], recs } as Omit<Rig, "w">;
  return { ...r, w: initHeadless(deps(r, over)) };
}

function deps(r: Omit<Rig, "w">, over: Partial<WiringDeps> = {}): WiringDeps {
  const host = over.host ?? { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: PREFIX, tickMs: 30 };
  return {
    agentEnv: (id, extra) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, FAKE_LOG: join(tmp, `${id}.fake.log`), ...extra }),
    onExit: (id, code, killed) => { r.exits.push([id, code, killed]); },
    load: async (id) => r.recs.get(id) ?? null,
    postHook: async (id, token, body) => { r.posts.push([id, token, body]); },
    tellUser: (id, text) => { r.told.push([id, text]); },
    log: (l) => { r.logs.push(l); },
    host,
    // Basic protection: one local transport for every id, on the host's run folder.
    accounts: { agent: new LocalTransport({ runDir: host.runDir!, unitPrefix: host.unitPrefix }) },
    workers: true, leads: false, chief: false,
    chiefStateDir: join(tmp, "chief-state"),
    settleMs: 60, checkMs: 600,
    ...over,
  };
}

// Strong protection (a separate agent uid), and with the second account.
const STRONG = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242" };
const STRONG_CHIEF = { ...STRONG, CHIEF_PERSISTENT_UID: "4243" };
// A helper transport that is never called (its constructor runs nothing).
const helperOf = (stateDir: string) => new HelperTransport({
  exec: { sudo: "/made-up/sudo", helper: "/made-up/helper", uid: 4242 }, stateDir, unitPrefix: "agent-headless-", onData: () => {},
});

const record = (id: string, over: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "", worktree: tmp, cwd: tmp, branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${id}`, status: "running", createdAt: 1, host: "headless", ...over,
});

function settingsFile(name = "settings.json", body: unknown = { hooks: { Stop: [] } }): string {
  const p = join(tmp, name);
  writeFileSync(p, JSON.stringify(body));
  return p;
}

async function launchFake(w: HeadlessWiring, id: string, prompt?: string, extra: string[] = []): Promise<void> {
  await w.launch(record(id), { cwd: tmp, command: fakeClaude(), args: ["--model", "haiku", ...extra], settingsPath: settingsFile(`${id}.settings.json`) });
  await w.first(id, prompt);
}

function fakeGot(id: string): string[] {
  let raw = "";
  try { raw = readFileSync(join(tmp, `${id}.fake.log`), "utf8"); } catch { return []; }
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; message?: { content: Array<{ text: string }> } })
    .filter((m) => m.type === "user").map((m) => m.message!.content[0]!.text);
}
const pidOf = (id: string) => Number(readFileSync(join(tmp, "run", id, "pid"), "utf8").split(" ")[0]);
const argvOf = (id: string) => readFileSync(`/proc/${pidOf(id)}/cmdline`, "utf8").split("\0").filter(Boolean);
const idlePosts = (r: Rig, id: string) => r.posts.filter(([x, , b]) => x === id && b.hook_event_name === "Notification");

describe("the flag", () => {
  it("is on with no value, blank or 1 (spaces trimmed), off for any other value; with no wiring, no host answers and headless() is null", () => {
    for (const v of [undefined, "", " ", "1", " 1"]) expect(headlessWanted({ AGENT_HEADLESS: v })).toBe(true);
    for (const v of ["0", " 0 ", "true", "yes", "11"]) expect(headlessWanted({ AGENT_HEADLESS: v })).toBe(false);
    expect(headless()).toBeNull();
    mkdirSync(join(tmp, "run", "w1"), { recursive: true });
    expect(hostOf("w1")).toBeNull();
  });

  it("initHeadless registers the seam once; endHeadless takes it away", () => {
    const r = { exits: [], posts: [], told: [], logs: [], recs: new Map() };
    const w = initHeadless(deps(r));
    expect(headless()).toBe(w);
    expect(() => initHeadless(deps(r))).toThrow(/set already/);
    mkdirSync(join(tmp, "run", "w1"), { recursive: true });
    expect(hostOf("w1")).toBe(w.seam);
    expect(hostOf("w2")).toBeNull();                   // no folder: the terminal holds it
    endHeadless();
    expect(headless()).toBeNull();
    expect(hostOf("w1")).toBeNull();
  });
});

describe("args, settings and env", () => {
  it("the stream flags (launch.ts) are the ones that the wiring gives", () => {
    expect(STREAM_FLAGS).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"]);
  });

  it("acceptInbound adds crossSessionInbound accept and keeps the hooks; it refuses what is not a settings object or a link", async () => {
    const p = settingsFile("s.json", { hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } });
    await acceptInbound(p);
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] }, crossSessionInbound: "accept" });
    await acceptInbound(p);
    expect(JSON.parse(readFileSync(p, "utf8")).crossSessionInbound).toBe("accept");
    await expect(acceptInbound(settingsFile("a.json", []))).rejects.toThrow(/not a settings object/);
    await expect(acceptInbound(settingsFile("n.json", null))).rejects.toThrow(/not a settings object/);
    const target = settingsFile("target.json", { a: 1 });
    symlinkSync(target, join(tmp, "link.json"));
    await expect(acceptInbound(join(tmp, "link.json"))).rejects.toThrow();
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ a: 1 });
  });

  it("streamEnv drops the names that a shell reads as code", () => {
    expect(streamEnv({ PATH: "/bin", BASH_ENV: "x", ENV: "y", SHELLOPTS: "z", BASHOPTS: "q", PS4: "p", "BASH_FUNC_f%%": "() { :; }", HOME: "/h" }))
      .toEqual({ env: { PATH: "/bin", HOME: "/h" }, dropped: ["BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "BASH_FUNC_f%%"] });
  });

  it("eligible: Claude and a Codex worker; never terminal:true; a worker with the workers switch, a lead with the leads switch; a Claude clone with a helper only", () => {
    type Rec = Pick<AgentRecord, "runtime" | "kind" | "clone" | "terminal">;
    const NONE = { workers: false, leads: false }, W = { workers: true, leads: false }, L = { workers: false, leads: true }, BOTH = { workers: true, leads: true };
    // [record, switches, the agent account's transport is the helper, eligible]
    const rows: Array<[Rec, typeof NONE, boolean, boolean]> = [
      [{}, W, false, true], [{ kind: "issue" }, W, false, true], [{ runtime: "claude" }, W, false, true],
      [{}, NONE, false, false], [{}, L, false, false], [{ kind: "issue" }, L, true, false],
      [{ kind: "lead" }, W, false, false], [{ kind: "lead" }, NONE, true, false],
      [{ kind: "lead" }, L, false, true], [{ kind: "lead" }, BOTH, true, true],
      [{ kind: "fleet-master" }, BOTH, true, false], [{ kind: "coordinator" }, BOTH, true, false],
      [{ clone: true }, W, false, false], [{ clone: true }, W, true, true],
      [{ kind: "lead", clone: true }, L, false, false], [{ kind: "lead", clone: true }, L, true, true],
      [{ terminal: true }, BOTH, false, false], [{ kind: "lead", terminal: true }, BOTH, true, false],
      [{ kind: "issue", clone: true, terminal: true }, BOTH, true, false],
      // A Codex worker runs with no terminal only: the workers switch; any clone, on both transports.
      [{ runtime: "codex" }, W, false, true], [{ runtime: "codex" }, BOTH, true, true], [{ runtime: "codex", kind: "issue" }, W, false, true],
      [{ runtime: "codex", clone: true }, W, false, true], [{ runtime: "codex", clone: true }, W, true, true],
      [{ runtime: "codex" }, NONE, false, false], [{ runtime: "codex" }, L, true, false],
      [{ runtime: "codex", terminal: true }, BOTH, true, false],
      [{ runtime: "codex", kind: "lead" }, BOTH, true, false], [{ runtime: "codex", kind: "coordinator" }, BOTH, true, false],
      [{ runtime: "grok" as never }, BOTH, true, false],
    ];
    for (const [rec, sw, helper, want] of rows) {
      const accounts = { agent: helper ? helperOf(join(tmp, "hstate")) : new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: PREFIX }) };
      const { w } = rig({ accounts, ...sw });
      expect([rec, sw, helper, w.eligible(rec)]).toEqual([rec, sw, helper, want]);
      // After a failed stream check: no more Claude agent starts headless (until a restart). The
      // turn runner of Codex is not Claude: the check does not count for it.
      (w as unknown as { fail: (id: string, x: { init: boolean; ack: boolean }) => void }).fail("w1", { init: false, ack: false });
      expect(w.eligible(rec)).toBe(rec.runtime === "codex" ? want : false);
    }
  });

  it("whyTerminal of a Codex agent: workers only, never terminal:true, Codex on in AGENT_RUNTIMES, the workers switch", () => {
    const agent = () => new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: PREFIX });
    const on = rig({ accounts: { agent: agent() }, workers: true, leads: true, chief: true }).w;
    expect(on.whyTerminal({ runtime: "codex" })).toBeNull();
    for (const kind of ["lead", "fleet-master", "coordinator"] as const) expect(on.whyTerminal({ runtime: "codex", kind })).toBe(WHY_TERMINAL.codexKind);
    expect(on.whyTerminal({ runtime: "codex", terminal: true })).toBe(WHY_TERMINAL.codexTerminal);
    expect(rig({ accounts: { agent: agent() }, workers: false, leads: true }).w.whyTerminal({ runtime: "codex" })).toBe(WHY_TERMINAL.codexWorkersOff);
    const claudeOnly = rig({ accounts: { agent: agent() }, workers: true, env: { ...process.env, AGENT_RUNTIMES: "claude" } }).w;
    expect(claudeOnly.whyTerminal({ runtime: "codex" })).toBe(WHY_TERMINAL.codexOff);
    // A Claude agent on the same wiring: as before.
    expect(claudeOnly.whyTerminal({})).toBeNull();
  });

  it("leadNeedsOneSignIn, the one sign-in not active: a lead of the second account on its helper keeps its terminal, with main's reason when no sign-in can be offered and the sign-in reason when it can", () => {
    // The rule itself: only the second account, only on a helper, only while the one sign-in is not active.
    const off = { canSignIn: false, active: false }, on = { canSignIn: true, active: false };
    expect(leadNeedsOneSignIn(true, { kind: "helper" }, off)).toBe(WHY_TERMINAL.secondAccount);
    expect(leadNeedsOneSignIn(true, { kind: "helper" }, on)).toBe(WHY_TERMINAL.needsOneSignIn);
    for (const m of [off, on]) {
      expect(leadNeedsOneSignIn(true, { kind: "local" }, m)).toBeNull();
      expect(leadNeedsOneSignIn(false, { kind: "helper" }, m)).toBeNull();
    }
    // The switch off: main's text, word for word.
    expect(WHY_TERMINAL.secondAccount).toBe("Leads of the second account keep their terminal for now.");
    expect(WHY_TERMINAL.needsOneSignIn).toBe("This agent keeps its terminal until you sign in to Claude once for your agents.");
    // Through the wiring: eligible() is false exactly when whyTerminal() gives a reason.
    for (const [k, v] of Object.entries(STRONG_CHIEF)) vi.stubEnv(k, v);
    const agent = helperOf(join(tmp, "a-state"));
    const lead: Pick<AgentRecord, "kind" | "clone"> = { kind: "lead" };
    const why = (w: HeadlessWiring, rec: Pick<AgentRecord, "kind" | "clone">) => [w.whyTerminal(rec), w.eligible(rec)];
    expect(why(rig({ accounts: { agent }, leads: true }).w, lead)).toEqual([WHY_TERMINAL.noHelper, false]);
    expect(why(rig({ accounts: { agent, chief: helperOf(join(tmp, "c-state")) }, leads: true }).w, lead)).toEqual([WHY_TERMINAL.secondAccount, false]);
    expect(why(rig({ accounts: { agent, chief: helperOf(join(tmp, "c2-state")) }, leads: true }).w, { ...lead, clone: true })).toEqual([WHY_TERMINAL.secondAccount, false]);
    // The switch on (CLAUDE_ONE_SIGN_IN=1), the one sign-in available and not active: the sign-in reason.
    vi.stubEnv("CLAUDE_ONE_SIGN_IN", "1");
    setOneSignIn({ available: true, active: false });
    try {
      expect(why(rig({ accounts: { agent, chief: helperOf(join(tmp, "c3-state")) }, leads: true }).w, lead)).toEqual([WHY_TERMINAL.needsOneSignIn, false]);
    } finally { setOneSignIn({ available: false, active: false }); }
    vi.stubEnv("CLAUDE_ONE_SIGN_IN", "");
    const chiefLocal = new LocalTransport({ runDir: join(tmp, "c-run"), unitPrefix: PREFIX });
    expect(why(rig({ accounts: { agent, chief: chiefLocal }, leads: true }).w, lead)).toEqual([null, true]);
    expect(why(rig({ accounts: { agent, chief: chiefLocal }, leads: true }).w, { ...lead, clone: true })).toEqual([WHY_TERMINAL.clone, false]);
    // A worker stays on the workers' account.
    expect(why(rig({ accounts: { agent, chief: chiefLocal }, workers: true }).w, { clone: true })).toEqual([null, true]);
    // With no second account a lead runs as the workers' account: its helper starts it headless.
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
    expect(why(rig({ accounts: { agent }, leads: true }).w, { ...lead, clone: true })).toEqual([null, true]);
  });

  it("leadNeedsOneSignIn, the one sign-in active: a lead of the second account on its helper runs with no terminal (the mode is read at each answer)", () => {
    expect(leadNeedsOneSignIn(true, { kind: "helper" }, { canSignIn: true, active: true })).toBeNull();
    for (const [k, v] of Object.entries(STRONG_CHIEF)) vi.stubEnv(k, v);
    vi.stubEnv("CLAUDE_ONE_SIGN_IN", "1");
    const lead: Pick<AgentRecord, "kind" | "clone"> = { kind: "lead" };
    const { w } = rig({ accounts: { agent: helperOf(join(tmp, "a-state")), chief: helperOf(join(tmp, "c-state")) }, leads: true });
    setOneSignIn({ available: true, active: false });
    expect([w.whyTerminal(lead), w.eligible(lead)]).toEqual([WHY_TERMINAL.needsOneSignIn, false]);
    setOneSignIn({ available: true, active: true });
    try {
      expect([w.whyTerminal(lead), w.eligible(lead)]).toEqual([null, true]);
      expect([w.whyTerminal({ ...lead, clone: true }), w.eligible({ ...lead, clone: true })]).toEqual([null, true]);
      // The other reasons stay.
      expect(w.whyTerminal({ ...lead, terminal: true } as Pick<AgentRecord, "kind" | "terminal">)).toBe(WHY_TERMINAL.chosen);
    } finally { setOneSignIn({ available: false, active: false }); }
    expect(w.eligible(lead)).toBe(false);
  });

  it("leadNeedsOneSignIn, the switch on and the one sign-in not available (the gate said no): main's reason, never the sign-in text", () => {
    for (const [k, v] of Object.entries(STRONG_CHIEF)) vi.stubEnv(k, v);
    vi.stubEnv("CLAUDE_ONE_SIGN_IN", "1");
    setOneSignIn({ available: false, active: false });
    const lead: Pick<AgentRecord, "kind" | "clone"> = { kind: "lead" };
    const { w } = rig({ accounts: { agent: helperOf(join(tmp, "a-state")), chief: helperOf(join(tmp, "c-state")) }, leads: true });
    expect([w.whyTerminal(lead), w.eligible(lead)]).toEqual([WHY_TERMINAL.secondAccount, false]);
  });

  it("the switch of the leads: no value, blank or 1 (spaces trimmed) is on; 0 or any other value is off", () => {
    for (const v of [undefined, "", "1", " 1 "]) expect(leadsHeadlessWanted({ AGENT_HEADLESS_LEADS: v })).toBe(true);
    for (const v of ["0", "true", "yes", "11"]) expect(leadsHeadlessWanted({ AGENT_HEADLESS_LEADS: v })).toBe(false);
  });

  it("the switch of the fleet master and the Coordinator: no value, blank or 1 is on; 0 or any other value is off; it reads only AGENT_HEADLESS_CHIEF", () => {
    for (const v of [undefined, "", "1", " 1 "]) expect(chiefHeadlessWanted({ AGENT_HEADLESS_CHIEF: v })).toBe(true);
    for (const v of ["0", "true", "yes", "11"]) expect(chiefHeadlessWanted({ AGENT_HEADLESS_CHIEF: v })).toBe(false);
    expect(chiefHeadlessWanted({ AGENT_HEADLESS_CHIEF: "1", AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0" })).toBe(true);
    expect(chiefHeadlessWanted({ AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1" })).toBe(false);
  });

  it("whyTerminal per kind: a worker reads the workers' switch, a lead the leads' switch, the fleet master and the Coordinator the chief switch; any other kind keeps its terminal", () => {
    type Sw = { workers: boolean; leads: boolean; chief: boolean };
    const sw = (workers: boolean, leads: boolean, chief: boolean): Sw => ({ workers, leads, chief });
    const rows: Array<[AgentRecord["kind"], Sw, string | null]> = [
      [undefined, sw(true, false, false), null], [undefined, sw(false, true, true), WHY_TERMINAL.workersOff],
      ["issue", sw(true, false, false), null], ["issue", sw(false, true, true), WHY_TERMINAL.workersOff],
      ["lead", sw(false, true, false), null], ["lead", sw(true, false, true), WHY_TERMINAL.leadsOff],
      ["fleet-master", sw(false, false, true), null], ["fleet-master", sw(true, true, false), WHY_TERMINAL.chiefOff],
      ["coordinator", sw(false, false, true), null], ["coordinator", sw(true, true, false), WHY_TERMINAL.chiefOff],
      ["other" as never, sw(true, true, true), WHY_TERMINAL.kind],
    ];
    for (const [kind, x, want] of rows) {
      const { w } = rig(x);
      expect([kind, x, w.whyTerminal({ kind }), w.eligible({ kind })]).toEqual([kind, x, want, want === null]);
    }
    expect(WHY_TERMINAL.chiefOff).toBe("The fleet master and the Coordinator start in a terminal (the switch AGENT_HEADLESS_CHIEF is 0).");
    expect(rig({ chief: true }).w.chiefOn).toBe(true);
    expect(rig().w.chiefOn).toBe(false);
  });

  it("the fleet master and the Coordinator on strong protection: the rules of a lead of the second account (no transport: a terminal with no error; the one sign-in rule)", () => {
    for (const [k, v] of Object.entries(STRONG_CHIEF)) vi.stubEnv(k, v);
    const agent = helperOf(join(tmp, "a-state"));
    const why = (w: HeadlessWiring, kind: AgentRecord["kind"]) => [w.whyTerminal({ kind }), w.eligible({ kind })];
    for (const kind of ["fleet-master", "coordinator"] as const) {
      // No transport of the second account: a terminal, with the reason, never a throw.
      expect(why(rig({ accounts: { agent }, chief: true }).w, kind)).toEqual([WHY_TERMINAL.noHelper, false]);
      // Its helper, the one sign-in not active and not offered: main's reason.
      expect(why(rig({ accounts: { agent, chief: helperOf(join(tmp, `c-${kind}`)) }, chief: true }).w, kind)).toEqual([WHY_TERMINAL.secondAccount, false]);
    }
    vi.stubEnv("CLAUDE_ONE_SIGN_IN", "1");
    const { w } = rig({ accounts: { agent, chief: helperOf(join(tmp, "c2-state")) }, chief: true });
    setOneSignIn({ available: true, active: false });
    try {
      expect(why(w, "fleet-master")).toEqual([WHY_TERMINAL.needsOneSignIn, false]);
      setOneSignIn({ available: true, active: true });
      expect(why(w, "fleet-master")).toEqual([null, true]);
      expect(why(w, "coordinator")).toEqual([null, true]);
      // The leads' switch is not the master's.
      expect(why(w, "lead")).toEqual([WHY_TERMINAL.leadsOff, false]);
    } finally { setOneSignIn({ available: false, active: false }); }
    // With no second account the master runs as the workers' account: its helper starts it headless.
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
    expect(why(rig({ accounts: { agent }, chief: true }).w, "fleet-master")).toEqual([null, true]);
  });
});

describe("the hosts per account", () => {
  const local = (name: string) => new LocalTransport({ runDir: join(tmp, name), unitPrefix: PREFIX });

  it("hostFor routes a chief id to the chief host only when the chief transport exists", () => {
    for (const [k, v] of Object.entries(STRONG_CHIEF)) vi.stubEnv(k, v);
    const one = rig({ accounts: { agent: local("run") }, chiefStateDir: join(tmp, "chief-state") }).w;
    expect(one.chiefHost).toBeNull();
    for (const id of ["lead-shop", "fleet-master", "w1"]) expect(one.hostFor(id)).toBe(one.host);

    const two = rig({ accounts: { agent: local("run"), chief: local("chief-run") }, chiefStateDir: join(tmp, "chief-state") }).w;
    expect(two.chiefHost).not.toBeNull();
    expect(two.chiefHost).not.toBe(two.host);
    expect(two.hostFor("lead-shop")).toBe(two.chiefHost);
    expect(two.hostFor("fleet-master")).toBe(two.chiefHost);
    expect(two.hostFor("w1")).toBe(two.host);
  });

  it("with no second account (or basic protection) a chief id stays on the agent host", () => {
    // Strong protection, no CHIEF_PERSISTENT_UID: a lead runs as the agent account.
    for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
    const w = rig({ accounts: { agent: local("run"), chief: local("chief-run") }, chiefStateDir: join(tmp, "chief-state") }).w;
    expect(w.hostFor("lead-shop")).toBe(w.host);
  });

  it("each host owns only its own ids: the seams of both hosts are added", () => {
    for (const [k, v] of Object.entries(STRONG_CHIEF)) vi.stubEnv(k, v);
    for (const dir of ["run/w1", "run/lead-x", "chief-run/lead-shop", "chief-run/w9"]) mkdirSync(join(tmp, dir), { recursive: true });
    const w = consoleRig({ accounts: { agent: local("run"), chief: local("chief-run") }, chiefStateDir: join(tmp, "chief-state") }).w;
    expect(w.host.owns("w1")).toBe(true);
    expect(w.host.owns("lead-x")).toBe(false);   // a chief id: never the agent host's
    expect(w.chiefHost!.owns("lead-shop")).toBe(true);
    expect(w.chiefHost!.owns("w9")).toBe(false);  // a worker id: never the chief host's
    expect(w.host.owned()).toEqual(["w1"]);
    expect(w.chiefHost!.owned()).toEqual(["lead-shop"]);
    expect(hostOf("w1")).not.toBeNull();
    expect(hostOf("lead-shop")).not.toBeNull();
    expect(hostOf("lead-x")).toBeNull();
    endHeadless();
    expect(hostOf("w1")).toBeNull();
    expect(hostOf("lead-shop")).toBeNull();
  });

  it("a wiring with no host of the second account: the left scope of its lead goes to the host of no wiring of that account (no helper: not stopped, never a quiet stopped)", async () => {
    const hr = helperRig(tmp);
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: () => {} };
    const w = (await setupHeadless({ env, agentExec: hr.exec, deps: base })).wiring!;
    expect(w.chiefHost).toBeNull();
    // A worker: the wiring's host. A lead of the second account: the host of no wiring of its
    // account, and that account has no helper here.
    expect(w.ownerHost("w1")).toBe(w.host);
    expect(w.ownerHost("lead-shop")).toBeNull();
    const stop = vi.spyOn(w.host, "stopAsWriter");
    const from = hr.calls().length;
    expect(leftHeadless("lead-shop")).toBe(false);
    await expect(endLeftHeadless("lead-shop")).rejects.toThrow(HEADLESS_NOT_STOPPED);
    expect(stop).not.toHaveBeenCalled();
    expect(hr.calls().slice(from)).toEqual([]);
    // Through the start of that lead in its terminal: no terminal, the plain reason.
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const spawned: unknown[] = [];
    const ctx = {
      port: 1, workspaceDir: tmp, claudeHooksPathFor: () => join(tmp, "h.json"), writeClaudeHookSettings: async () => {},
      store: { list: async () => [], patch: async () => {} },
      terminals: { has: () => false, reattach: async () => false, spawn: (o: unknown) => { spawned.push(o); } },
    } as unknown as RecoveryCtx;
    await expect(resumeAgent(record("lead-shop", { kind: "lead", area: "shop", status: "idle" }), ctx))
      .rejects.toThrow("The lead's run with no terminal did not stop, so it does not start in its terminal.");
    expect(spawned).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
    // The route of before (hostFor: the workers' host) answers a quiet "stopped" for that id.
    stop.mockRestore();
    expect(await w.hostFor("lead-shop").stopAsWriter("lead-shop")).toBe("stopped");
  });

  it("setupHeadless on strong protection: a helper transport per account whose caps has the h-verbs, each on its own state folder", async () => {
    const hr = helperRig(tmp);
    const logs: string[] = [];
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const tOf = (h: HeadlessHost) => (h as unknown as { t: { kind: string; stateDir: string } }).t;

    const r = await setupHeadless({ env, agentExec: hr.exec, chiefExec: hr.exec, deps: base });
    expect(r.warning).toBeNull();
    const w = r.wiring!;
    expect(headless()).toBe(w);
    expect([tOf(w.host).kind, tOf(w.host).stateDir]).toEqual(["helper", join(tmp, "hl", "state")]);
    expect([tOf(w.chiefHost!).kind, tOf(w.chiefHost!).stateDir]).toEqual(["helper", join(tmp, "hl", "chief-state")]);
    // Each host and its helper share one state folder (the host's lock, the helper's run mark).
    const hostDir = (h: HeadlessHost) => (h as unknown as { stateDir: string }).stateDir;
    expect(hostDir(w.host)).toBe(tOf(w.host).stateDir);
    expect(hostDir(w.chiefHost!)).toBe(tOf(w.chiefHost!).stateDir);
    expect(hr.calls().map((c) => c.verb)).toEqual(["caps", "caps"]);
    expect(w.eligible({ clone: true })).toBe(true);
    // The one sign-in not active (its switch off): a lead of the second account keeps its terminal;
    // one log line says why, as on main.
    expect(w.eligible({ kind: "lead", clone: true })).toBe(false);
    expect(logs.filter((l) => l.startsWith("[headless] new leads start in a terminal"))).toEqual(["[headless] new leads start in a terminal: Leads of the second account keep their terminal for now."]);
    expect(logs.filter((l) => l.startsWith("[headless] on:"))).toEqual(["[headless] on: new workers start headless (both accounts)"]);
    endHeadless();

    // No exec of the second account: its agents start in a terminal; the workers do not change.
    const one = (await setupHeadless({ env, agentExec: hr.exec, deps: base })).wiring!;
    expect(one.chiefHost).toBeNull();
    expect(one.eligible({ kind: "lead" })).toBe(false);
    expect(one.eligible({ clone: true })).toBe(true);
    endHeadless();

    // Only the leads' switch, no second account: the workers keep their terminal; a lead (the
    // workers' account) starts headless.
    const leadEnv = { ...STRONG, AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const leads = (await setupHeadless({ env: leadEnv, agentExec: hr.exec, deps: base })).wiring!;
    expect(leads.eligible({})).toBe(false);
    expect(leads.eligible({ kind: "lead" })).toBe(true);
    expect(logs.at(-1)).toBe("[headless] on: new leads start headless");
    endHeadless();

    // A caps with no answer is tried once more: the second try answers, so the normal wiring and
    // no warning. The second account has its own helper (the caps of the two run at the same time).
    const before = hr.calls().length;
    const cr = helperRig(join(tmp, "chief"));
    hr.fault("caps", "sleep");
    const retried = await setupHeadless({ env, agentExec: hr.exec, chiefExec: cr.exec, deps: base, capsTimeoutMs: 300 });
    expect(retried.warning).toBeNull();
    expect(retried.wiring!.hold).toBeNull();
    expect(retried.wiring!.eligible({ clone: true })).toBe(true);
    expect(retried.wiring!.chiefHost).not.toBeNull();
    // Two caps of the workers' account, one of the second account.
    expect(hr.calls().slice(before).map((c) => c.verb)).toEqual(["caps", "caps"]);
    expect(cr.calls().map((c) => c.verb)).toEqual(["caps"]);
    expect(logs.some((l) => /caps failed/.test(l))).toBe(false);
    endHeadless();
  });

  it("setupHeadless on strong protection, a helper that does not answer its caps twice: the wiring with the hold noAnswer and its own warning, never \"too old\"", async () => {
    const hr = helperRig(tmp);
    const logs: string[] = [];
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    // The workers' helper: no answer twice. The second account's helper (its own rig) answers.
    const cr = helperRig(join(tmp, "chief"));
    hr.fault("caps", "sleep", "sleep");
    const r = await setupHeadless({ env, agentExec: hr.exec, chiefExec: cr.exec, deps: base, capsTimeoutMs: 300 });
    expect(hr.calls().map((c) => c.verb)).toEqual(["caps", "caps"]);
    expect(cr.calls().map((c) => c.verb)).toEqual(["caps"]);
    // The wiring stays (a live scope of either account is attached again).
    expect(r.wiring).not.toBeNull();
    expect(headless()).toBe(r.wiring);
    expect(headlessOffWhy()).toBeNull();
    expect(r.wiring!.hold).toBe("noAnswer");
    expect(r.wiring!.chiefHost).not.toBeNull();
    // Every new start keeps a terminal: a worker, a worker with its own clone, a lead.
    for (const rec of [{}, { clone: true as const }, { kind: "lead" as const }]) {
      expect(r.wiring!.whyTerminal(rec)).toBe(WHY_TERMINAL.noAnswer);
      expect(r.wiring!.eligible(rec)).toBe(false);
    }
    expect(WHY_TERMINAL.noAnswer).toBe("This server's helper did not answer at the start of the console. A restart of the console checks again.");
    // Its own warning, in its words; never the warning of an old helper.
    expect(r.warning).toBe(HEADLESS_HELPER_NO_ANSWER);
    expect(r.warning).toEqual({
      id: "headless-helper-no-answer", level: "warn",
      title: "This server's helper did not answer.",
      text: "The console could not check the helper at the start of the console. New agents start in a terminal.",
      todo: "Restart the console to check again.",
    });
    expect(logs.filter((l) => /caps failed twice/.test(l))).toHaveLength(1);
    expect(logs.filter((l) => /caps failed twice/.test(l))[0]).toMatch(/^\[headless\] the workers' account: caps failed twice \(.+\)\. Agents start in a terminal; an agent that runs with no terminal now goes on\.$/);
    expect(logs.some((l) => /too old|\[headless\] on:/.test(l))).toBe(false);
    endHeadless();

    // Only the second account's helper does not answer: the same hold for every new start.
    cr.fault("caps", "sleep", "sleep");
    logs.length = 0;
    const chief = await setupHeadless({ env, agentExec: hr.exec, chiefExec: cr.exec, deps: base, capsTimeoutMs: 300 });
    expect([chief.wiring?.hold, chief.warning]).toEqual(["noAnswer", HEADLESS_HELPER_NO_ANSWER]);
    expect(chief.wiring!.whyTerminal({})).toBe(WHY_TERMINAL.noAnswer);
    expect(logs.filter((l) => /caps failed twice/.test(l))).toEqual([expect.stringMatching(/^\[headless\] the second account: caps failed twice/)]);
    endHeadless();

    // An old helper: one caps call (no second try), no transport of that account, no wiring, the
    // warning of an old helper.
    const old = helperRig(join(tmp, "old"), { FAKE_HELPER_OLD: "1" });
    const oldOne = await setupHeadless({ env, agentExec: old.exec, deps: base, capsTimeoutMs: 300 });
    expect([oldOne.wiring, oldOne.warning?.id]).toEqual([null, "headless-helper-old"]);
    expect(old.calls().map((c) => c.verb)).toEqual(["caps"]);
  });

  it("setupHeadless on strong protection, a caps in another form twice: the same hold noAnswer, with its own warning and sentence; a quiet helper comes first", async () => {
    const hr = helperRig(tmp);
    const logs: string[] = [];
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const cr = helperRig(join(tmp, "chief"));
    hr.fault("caps", "bad", "bad");
    const r = await setupHeadless({ env, agentExec: hr.exec, chiefExec: cr.exec, deps: base, capsTimeoutMs: 300 });
    expect(hr.calls().map((c) => c.verb)).toEqual(["caps", "caps"]);
    expect(r.wiring!.hold).toBe("noAnswer");
    expect(r.wiring!.holdWhy()).toBe(WHY_TERMINAL.otherForm);
    for (const rec of [{}, { clone: true as const }, { kind: "lead" as const }]) {
      expect(r.wiring!.whyTerminal(rec)).toBe(WHY_TERMINAL.otherForm);
      expect(r.wiring!.eligible(rec)).toBe(false);
    }
    expect(WHY_TERMINAL.otherForm).toBe("This server's helper answered in a form that this console does not know. Update the helper, then restart the console.");
    expect(r.warning).toBe(HEADLESS_HELPER_OTHER_FORM);
    expect(r.warning).toEqual({
      id: "headless-helper-other-form", level: "warn",
      title: "This server's helper gave an answer that the console cannot read.",
      text: "The helper answered in a form that this console does not know. New agents start in a terminal.",
      todo: "Update your server's helper, then restart the console.",
    });
    expect(logs.filter((l) => /caps failed twice/.test(l))).toEqual([`[headless] the workers' account: caps failed twice (${CAPS_OTHER_FORM}). Agents start in a terminal; an agent that runs with no terminal now goes on.`]);
    endHeadless();

    // Another form on one account, no answer on the other: the warning and the sentence of no answer.
    hr.fault("caps", "bad", "bad");
    cr.fault("caps", "sleep", "sleep");
    const both = await setupHeadless({ env, agentExec: hr.exec, chiefExec: cr.exec, deps: base, capsTimeoutMs: 300 });
    expect([both.wiring?.hold, both.warning, both.wiring?.holdWhy()]).toEqual(["noAnswer", HEADLESS_HELPER_NO_ANSWER, WHY_TERMINAL.noAnswer]);
    expect(both.wiring!.whyTerminal({})).toBe(WHY_TERMINAL.noAnswer);
    endHeadless();

    // Another form first, a good answer second: no hold, no warning.
    hr.fault("caps", "bad");
    const again = await setupHeadless({ env, agentExec: hr.exec, chiefExec: cr.exec, deps: base, capsTimeoutMs: 300 });
    expect([again.wiring?.hold, again.warning, again.wiring?.holdWhy()]).toEqual([null, null, null]);
    expect(again.wiring!.eligible({ clone: true })).toBe(true);
    endHeadless();
  });

  it("setupHeadless with only the workers' switch: no caps of the second account, so its helper gives no warning", async () => {
    const hr = helperRig(tmp);
    const logs: string[] = [];
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    // A helper of the second account that would fail its caps.
    const r = await setupHeadless({ env, agentExec: hr.exec, chiefExec: { ...hr.exec, helper: join(tmp, "no-such-helper") }, deps: base, capsTimeoutMs: 300 });
    expect(r.warning).toBeNull();
    expect(r.wiring?.chiefHost).toBeNull();
    expect(r.wiring?.eligible({ clone: true })).toBe(true);
    expect(hr.calls().map((c) => c.verb)).toEqual(["caps"]);
    expect(logs.filter((l) => l.includes("second account"))).toEqual([]);
  });

  it("setupHeadless with only the chief switch: a wiring, the caps of the second account, and the log names the fleet master and the Coordinator", async () => {
    const hr = helperRig(tmp);
    const logs: string[] = [];
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const r = await setupHeadless({ env, agentExec: hr.exec, chiefExec: hr.exec, deps: base });
    expect(r.warning).toBeNull();
    const w = r.wiring!;
    expect([w.chiefOn, w.leadsOn, w.chiefHost !== null]).toEqual([true, false, true]);
    expect(hr.calls().map((c) => c.verb)).toEqual(["caps", "caps"]);
    expect(w.eligible({})).toBe(false);
    // The one sign-in not active: the master of the second account keeps its terminal; one line says why.
    expect(w.whyTerminal({ kind: "fleet-master" })).toBe(WHY_TERMINAL.secondAccount);
    expect(logs).toEqual([`[headless] the fleet master and the Coordinator start in a terminal: ${WHY_TERMINAL.secondAccount}`]);
    endHeadless();
    // Basic protection: the master runs as the console's account; the line says that they start headless.
    const basic = { AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const b = await setupHeadless({ env: basic, deps: base, scopeProbe: async () => ({ ok: true as const }) });
    expect(b.wiring!.eligible({ kind: "coordinator" })).toBe(true);
    expect(b.wiring!.eligible({ kind: "lead" })).toBe(false);
    expect(logs.at(-1)).toBe("[headless] on: the fleet master and the Coordinator start headless");
    endHeadless();
    // All three on: one line.
    await setupHeadless({ env: { ...basic, AGENT_HEADLESS: "", AGENT_HEADLESS_LEADS: "" }, deps: base, scopeProbe: async () => ({ ok: true as const }) });
    expect(logs.at(-1)).toBe("[headless] on: new workers and leads, the fleet master and the Coordinator start headless");
    endHeadless();
  });

  it("setupHeadless with the three switches off: a wiring only when a run is left; its switches are off, the second account's caps run, one line, no warning", async () => {
    const hr = helperRig(tmp);
    const logs: string[] = [];
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const off = { AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const scope = async () => ({ ok: true as const });
    // No left, left false, or a left that throws: no wiring, as before.
    for (const left of [undefined, async () => false, async (): Promise<boolean> => { throw new Error("no list"); }]) {
      expect(await setupHeadless({ env: off, deps: base, scopeProbe: scope, ...(left ? { left } : {}) })).toEqual({ wiring: null, warning: null });
      expect(headless()).toBeNull();
    }
    expect(logs).toEqual([]);
    // A run is left: a wiring with the three switches off. No new start goes headless.
    const b = await setupHeadless({ env: off, deps: base, scopeProbe: scope, left: async () => true });
    const w = b.wiring!;
    expect(b.warning).toBeNull();
    expect(headless()).toBe(w);
    expect([w.switchesOff, w.leadsOn, w.chiefOn, w.hold]).toEqual([true, false, false, null]);
    expect(w.whyTerminal({})).toBe(WHY_TERMINAL.workersOff);
    expect(w.whyTerminal({ kind: "lead" })).toBe(WHY_TERMINAL.leadsOff);
    expect(w.whyTerminal({ kind: "fleet-master" })).toBe(WHY_TERMINAL.chiefOff);
    expect(wantedHost(record("lead-a", { kind: "lead" }))).toBe("terminal");
    expect(logs).toEqual(["[headless] the switches are off; agents that run with no terminal now go on until they move"]);
    endHeadless();
    // No user scope: the wiring keeps its hold, and the page gets no warning.
    const ns = await setupHeadless({ env: off, deps: base, scopeProbe: async () => ({ ok: false as const, why: "no bus" }), left: async () => true });
    expect([ns.wiring?.hold, ns.wiring?.switchesOff, ns.warning]).toEqual(["noScope", true, null]);
    endHeadless();
    // Strong protection: the caps of both accounts, so a persistent agent of the second account is taken back.
    const s = await setupHeadless({ env: { ...STRONG_CHIEF, ...off }, agentExec: hr.exec, chiefExec: hr.exec, deps: base, left: async () => true });
    expect(s.warning).toBeNull();
    expect(s.wiring?.chiefHost).not.toBeNull();
    expect(hr.calls().map((c) => c.verb)).toEqual(["caps", "caps"]);
    expect(s.wiring!.whyTerminal({ kind: "coordinator" })).toBe(WHY_TERMINAL.chiefOff);
    expect(s.wiring!.whyTerminal({ kind: "lead" })).toBe(WHY_TERMINAL.leadsOff);
    endHeadless();
  });
});

// The end of a turn and the end of a program, with no program: the stream events and the exit go
// straight to the wiring (its private onEvent and onExit), on a clock of the test.
describe("the turn-ended mark and the quick ends", () => {
  const ev = (w: HeadlessWiring, id: string, e: StreamEvent) => (w as unknown as { onEvent: (id: string, e: StreamEvent) => void }).onEvent(id, e);
  const exit = (w: HeadlessWiring, id: string, code: number | null, killed = false) =>
    (w as unknown as { onExit: (id: string, code: number | null, killed: boolean) => void }).onExit(id, code, killed);
  type Inner = { lastSend: number; startedAt?: number; lead?: { login: string; init: boolean; errBefore: string } };
  const inner = (w: HeadlessWiring, id: string) => (w as unknown as { state: (id: string) => Inner }).state(id);
  const RESULT: StreamEvent = { kind: "result", subtype: "success", isError: false, sessionId: "S1", text: "done", turns: 1 };
  const INIT: StreamEvent = { kind: "init", sessionId: "S1", model: null, version: null };
  const ACK: StreamEvent = { kind: "ack", uuid: null, text: "x", local: false };

  it("the mark has the source TURN_ENDED and the time of the result; no mark while busy again (an init or an ack after the result) or after a send since the result", async () => {
    let t = 5_000;
    const r = rig({ now: () => t });
    r.recs.set("w1", record("w1"));
    ev(r.w, "w1", RESULT);
    await until("the mark", () => idlePosts(r, "w1").length === 1);
    expect(idlePosts(r, "w1")[0]).toEqual(["w1", "tok-w1", { hook_event_name: "Notification", session_id: "S1", message: "the turn ended", source: TURN_ENDED, ended_at: 5_000 }]);
    expect(r.w.inTurn("w1")).toBe(false);
    // An init after the result: a turn again.
    t = 6_000;
    ev(r.w, "w1", RESULT);
    ev(r.w, "w1", INIT);
    expect(r.w.inTurn("w1")).toBe(true);
    // An ack after the result.
    t = 7_000;
    ev(r.w, "w1", RESULT);
    ev(r.w, "w1", ACK);
    // A send since the result (no init or ack of it yet).
    t = 8_000;
    ev(r.w, "w1", RESULT);
    inner(r.w, "w1").lastSend = 8_001;
    await sleep(300);
    expect(idlePosts(r, "w1")).toHaveLength(1);
    // The record says idle (Claude's Stop came): no mark.
    r.recs.set("w1", record("w1", { status: "idle" }));
    t = 9_000;
    ev(r.w, "w1", RESULT);
    await sleep(300);
    expect(idlePosts(r, "w1")).toHaveLength(1);
  });

  it("quick ends: an error end less than 60 s after this console's start is quick, a later one is not; a kill, code 0 and the holder's 78 note nothing; a launch that threw is quick", async () => {
    let t = 1_000_000;
    const ends: Array<[string, boolean, number]> = [];
    const r: Rig = rig({ now: () => t, quickEnd: async (id, quick) => { ends.push([id, quick, r.exits.length]); } });
    const started = (id: string) => {
      const s = inner(r.w, id);
      s.startedAt = t;
      s.lead = { login: "default", init: false, errBefore: "" };
    };
    started("fm");
    t += QUICK_END_MS - 1;
    exit(r.w, "fm", 1);
    await until("the exit", () => r.exits.length === 1);
    started("fm");
    t += QUICK_END_MS;
    exit(r.w, "fm", 1);
    await until("the second exit", () => r.exits.length === 2);
    // The quick end is written before the exit handler runs.
    expect(ends).toEqual([["fm", true, 0], ["fm", false, 1]]);
    for (const [code, killed] of [[0, false], [1, true], [78, false]] as const) {
      started("fm");
      exit(r.w, "fm", code, killed);
    }
    expect(r.exits).toHaveLength(5);
    // A program that this console did not start (taken back at its boot, or a worker): not quick.
    exit(r.w, "w1", 1);
    expect(r.exits).toHaveLength(6);
    await sleep(20);
    expect(ends).toEqual([["fm", true, 0], ["fm", false, 1], ["w1", false, 5]]);
    await r.w.launchFailed("fm");
    expect(ends.at(-1)).toEqual(["fm", true, 6]);
    // A write that fails: one log line, the exit still runs.
    const bad = rig({ quickEnd: async () => { throw new Error("disk full"); } });
    inner(bad.w, "fm").startedAt = Date.now();
    exit(bad.w, "fm", 1);
    await until("the exit", () => bad.exits.length === 1);
    expect(bad.logs).toEqual(["[headless] fm: the quick end was not written: disk full"]);
  });
});

describe("setupHeadless: the version of the launch's Claude", () => {
  const OLD_LINE = `[headless] Claude 2.1.331 is below ${STREAM_MIN_CLAUDE}, the version of the stream path. Agents start in a terminal; an agent that runs with no terminal now goes on.`;
  const baseOf = (logs: string[]) => ({ agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } });
  const basicEnv = () => ({ AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") });
  const scopeOk = async () => ({ ok: true as const });

  it("strong protection, helpers with the h-verbs, a Claude below the floor: the hosts are there (a live scope goes on), every new start keeps a terminal, one log line, the warning", async () => {
    const hr = helperRig(tmp);
    const logs: string[] = [];
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const r = await setupHeadless({ env, agentExec: hr.exec, chiefExec: hr.exec, deps: baseOf(logs), claudeVersion: async () => "2.1.331" });
    expect(r.warning).toBe(HEADLESS_OLD_CLAUDE);
    expect(r.wiring).toBe(headless());
    expect(r.wiring!.hold).toBe("oldClaude");
    expect(r.wiring!.chiefHost).not.toBeNull();
    for (const rec of [{}, { clone: true as const }, { kind: "lead" as const }]) expect(r.wiring!.whyTerminal(rec)).toBe(WHY_TERMINAL.oldClaude);
    expect(logs).toEqual([OLD_LINE]);
  });

  it("basic protection with a user scope, a Claude below the floor: the same hold on the local transport; with no user scope as well, the no-scope hold and its warning", async () => {
    const logs: string[] = [];
    const r = await setupHeadless({ env: basicEnv(), deps: baseOf(logs), scopeProbe: scopeOk, claudeVersion: async () => "2.1.331" });
    expect([r.warning, r.wiring?.hold, r.wiring?.whyTerminal({}), r.wiring?.whyTerminal({ kind: "lead" })])
      .toEqual([HEADLESS_OLD_CLAUDE, "oldClaude", WHY_TERMINAL.oldClaude, WHY_TERMINAL.oldClaude]);
    expect(logs).toEqual([OLD_LINE]);
    endHeadless();
    const both = await setupHeadless({ env: basicEnv(), deps: baseOf([]), scopeProbe: async () => ({ ok: false, why: "no bus" }), claudeVersion: async () => "2.1.331" });
    expect([both.warning, both.wiring?.hold]).toEqual([HEADLESS_NO_SCOPE, "noScope"]);
  });

  it("at the floor, later, or not known (null, a reader that throws, no reader): no hold, no warning; the stream check stays the guard", async () => {
    const readers: Array<(() => Promise<string | null>) | undefined> = [
      async () => STREAM_MIN_CLAUDE, async () => "2.2.0", async () => "3.0.0", async () => null, async () => { throw new Error("no claude"); }, undefined,
    ];
    for (const claudeVersion of readers) {
      const logs: string[] = [];
      const r = await setupHeadless({ env: basicEnv(), deps: baseOf(logs), scopeProbe: scopeOk, claudeVersion });
      expect([r.warning, r.wiring?.hold, r.wiring?.whyTerminal({})]).toEqual([null, null, null]);
      expect(logs.filter((l) => l.includes("is below"))).toEqual([]);
      endHeadless();
    }
  });

  it("the unit tag of a test instance (CHIEF_TEST=1 + CHIEF_TEST_UNIT_TAG): the local scopes have the tag; with no gate or a bad tag, today's names; the helper's names never change", async () => {
    const unitOf = (r: { wiring: HeadlessWiring | null }, id: string) =>
      ((r.wiring as unknown as { d: WiringDeps }).d.accounts.agent as unknown as { unit(id: string): string }).unit(id);
    const tagged = await setupHeadless({ env: { ...basicEnv(), CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "w3" }, deps: baseOf([]), scopeProbe: scopeOk });
    expect(tagged.wiring!.host.unitPrefix).toBe("agent-headless-w3-");
    expect(unitOf(tagged, "lead-hello")).toBe("agent-headless-w3-lead-hello.scope");
    endHeadless();
    for (const extra of [{ CHIEF_TEST_UNIT_TAG: "w3" }, { CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "W3!" }, {}]) {
      const r = await setupHeadless({ env: { ...basicEnv(), ...extra }, deps: baseOf([]), scopeProbe: scopeOk });
      expect(r.wiring!.host.unitPrefix, JSON.stringify(extra)).toBe("agent-headless-");
      expect(unitOf(r, "lead-hello")).toBe("agent-headless-lead-hello.scope");
      endHeadless();
    }
    const hr = helperRig(tmp);
    const strong = await setupHeadless({
      env: { ...STRONG, AGENT_HEADLESS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl2"), CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "w3" },
      agentExec: hr.exec, deps: baseOf([]),
    });
    expect(strong.wiring!.host.unitPrefix).toBe("agent-headless-");
    expect(unitOf(strong, "w1")).toBe("agent-headless-w1.scope");
  });

  it("the read runs at the same time as the probe: it starts before the probe answers", async () => {
    let probed = false;
    let readBeforeProbe: boolean | null = null;
    const r = await setupHeadless({
      env: basicEnv(), deps: baseOf([]),
      scopeProbe: async () => { await new Promise((ok) => setTimeout(ok, 50)); probed = true; return { ok: true }; },
      claudeVersion: async () => { readBeforeProbe = !probed; return "2.1.331"; },
    });
    expect(readBeforeProbe).toBe(true);
    expect(r.wiring?.hold).toBe("oldClaude");
  });
});

describe.skipIf(!SYSTEMD)("a headless worker", () => {
  it("start, first message, ack, result: the console posts the idle hook only when the record still says running", async () => {
    const r = rig();
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1", "hello");
    expect(r.w.host.has("w1")).toBe(true);
    // The stream flags first, the args of the worker after, no positional prompt.
    const argv = argvOf("w1");
    expect(argv.slice(2)).toEqual([...STREAM_FLAGS, "--model", "haiku"]);
    expect(JSON.parse(readFileSync(join(tmp, "w1.settings.json"), "utf8")).crossSessionInbound).toBe("accept");
    await until("the idle hook", () => idlePosts(r, "w1").length === 1);
    expect(fakeGot("w1")).toEqual(["hello"]);
    const [, token, body] = idlePosts(r, "w1")[0]!;
    expect(token).toBe("tok-w1");
    expect(body).toMatchObject({ hook_event_name: "Notification", session_id: expect.any(String) });
    // Claude's Stop hook said idle already: no post.
    r.recs.set("w1", record("w1", { status: "idle" }));
    expect(await r.w.seam.send("w1", "again")).toBe("sent");
    await until("the fake got it", () => fakeGot("w1").includes("again"));
    await sleep(400);
    expect(idlePosts(r, "w1")).toHaveLength(1);
    // A message during a turn: no idle post between the two results of one turn.
    r.recs.set("w1", record("w1"));
    expect(await r.w.seam.send("w1", "[fake sleep=500] long")).toBe("sent");
    await sleep(100);
    expect(await r.w.seam.send("w1", "joins")).toBe("sent");
    await until("the idle hook of the long turn", () => idlePosts(r, "w1").length === 2, 5_000);
    await sleep(300);
    expect(idlePosts(r, "w1")).toHaveLength(2);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([]);
    expect(r.exits).toEqual([]);
  });

  it("the seam: a message from another agent goes through the same send; too large is a result, never written", async () => {
    const r = consoleRig();
    r.recs.set("w1", record("w1", { status: "idle" }));
    await launchFake(r.w, "w1");
    expect(hostOf("w1")).toBe(r.w.seam);
    expect(await typeIntoAgentWhy(noTerminal, "w1", "from agent-x: please check")).toBe("sent");
    await until("the fake got it", () => fakeGot("w1").includes("from agent-x: please check"));
    const big = "x".repeat(HEADLESS_MAX_BYTES + 1);
    expect(await typeIntoAgentWhy(noTerminal, "w1", big)).toBe("too-large");
    await expect(r.w.first("w1", big)).rejects.toThrow(/too long for this agent/);
    await sleep(200);
    expect(fakeGot("w1")).toEqual(["from agent-x: please check"]);
  });

  it("the model: an init with another model than the record corrects runModel, one time; the answer of a set_model alone and a name with none of the words change nothing", async () => {
    const ran: Array<[string, string]> = [];
    const runsOn: WiringDeps["runsOn"] = async (id, model) => { ran.push([id, model]); r.recs.set(id, { ...r.recs.get(id)!, runModel: model }); };
    const r = rig({ runsOn });
    const turn = async (text: string) => {
      const before = idlePosts(r, "w1").length;
      expect(await r.w.seam.send("w1", text)).toBe("sent");
      await until(`the end of "${text}"`, () => idlePosts(r, "w1").length > before);
    };
    r.recs.set("w1", record("w1", { model: "opus", runModel: "opus" }));
    await launchFake(r.w, "w1", "hello");                                     // the fake runs on claude-haiku-5-5
    await until("the idle hook", () => idlePosts(r, "w1").length === 1);
    expect(ran).toEqual([["w1", "haiku"]]);
    expect(r.recs.get("w1")).toMatchObject({ model: "opus", runModel: "haiku" });   // the pick stays for the next start
    await turn("the same model");
    expect(ran).toHaveLength(1);
    // The answer of a set_model writes nothing here (the route does). Its route gave up: the next turn says it.
    expect(await r.w.seam.setModel!("w1", "sonnet")).toEqual({ ok: true });
    await sleep(100);
    expect(ran).toHaveLength(1);
    await turn("the next turn");
    expect(ran).toEqual([["w1", "haiku"], ["w1", "sonnet"]]);
    expect(await r.w.seam.setModel!("w1", "nextgen")).toEqual({ ok: true });  // claude-nextgen-5-5
    await turn("a model with none of the words");
    expect(ran).toHaveLength(2);
    expect(r.logs).toEqual([]);
  });

  it("the model: an init whose record read ends after a newer answer of the program writes nothing", async () => {
    const ran: string[] = [];
    let reads = 0;
    let go = () => {};
    const gate = new Promise<void>((done) => { go = done; });
    const r = rig({
      runsOn: async (_id, model) => { ran.push(model); },
      load: async () => { reads++; await gate; return record("w1", { status: "idle", model: "opus", runModel: "opus" }); },
    });
    await launchFake(r.w, "w1", "[fake sleep=1500] hello");                   // init: haiku
    await until("the read of the init", () => reads === 1);
    expect(await r.w.seam.setModel!("w1", "opus")).toEqual({ ok: true });
    go();
    await sleep(100);
    expect(ran).toEqual([]);
  });

  it("the stream check: no init and no ack within the limit of a send → one log line, and new workers start in a terminal", async () => {
    const r = rig({ checkMs: 400 });
    await r.w.launch(record("w1"), { cwd: tmp, command: silent(), args: [] });
    // A command is not checked (a local command can have no init).
    expect(await r.w.seam.send("w1", "/model haiku")).toBe("sent");
    await sleep(700);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.w.eligible({})).toBe(true);
    await r.w.first("w1", "hello");
    await until("the failure", () => r.w.streamCheckFailed(), 3_000);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([
      "[headless] the stream check failed for w1 (claude version unknown): no init and no ack within 0 s of a send. New agents start in a terminal.",
    ]);
    expect(r.w.eligible({})).toBe(false);
    // One line only.
    expect(await r.w.seam.send("w1", "more")).toBe("sent");
    await sleep(700);
    expect(r.logs.filter((l) => l.includes("stream check"))).toHaveLength(1);
  });

  // As claude 2.1.337 on a long first thinking: init, thinking_tokens lines (user_message_uuid: the
  // uuid of our line) for longer than the limit, and only then the replay.
  it("the stream check: after the init there is no time limit, so a long first thinking is no failure", async () => {
    const r = rig({ checkMs: 400 });
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1");
    expect(await r.w.seam.send("w1", "[fake think=1200] hello")).toBe("sent");
    await until("the end of its turn", () => idlePosts(r, "w1").length === 1, 5_000);
    await sleep(500);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([]);
  });

  it("the stream check: thinking_tokens lines with another user_message_uuid are no proof: the turn that ends with no replay fails", async () => {
    const r = rig({ checkMs: 400 });
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1");
    expect(await r.w.seam.send("w1", "[fake think=600 otheruuid noreplay] hello")).toBe("sent");
    await until("the failure", () => r.w.streamCheckFailed(), 3_000);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([
      "[headless] the stream check failed for w1 (claude 2.1.332): no ack before the end of the turn. New agents start in a terminal.",
    ]);
  });

  // As a long wait for the model's first byte (a large context, retries after an overload answer).
  it("the stream check: init, then no line for longer than the limit, then thinking, the replay and the result: no failure", async () => {
    const r = rig({ checkMs: 400 });
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1");
    expect(await r.w.seam.send("w1", "[fake wait=900 think=300] hello")).toBe("sent");
    await until("the end of its turn", () => idlePosts(r, "w1").length === 1, 5_000);
    await sleep(200);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([]);
  });

  it("the stream check: init, then no line for longer than the limit, then a result of its own turn with no line of the message: a failure", async () => {
    const r = rig({ checkMs: 400 });
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1");
    expect(await r.w.seam.send("w1", "[fake wait=900 noreplay] hello")).toBe("sent");
    await sleep(700);
    expect(r.w.streamCheckFailed()).toBe(false);
    await until("the failure", () => r.w.streamCheckFailed(), 3_000);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([
      "[headless] the stream check failed for w1 (claude 2.1.332): no ack before the end of the turn. New agents start in a terminal.",
    ]);
  });

  it("the stream check: a turn that ends with no replay and no other line of the message fails at its end, before the limit", async () => {
    const r = rig({ checkMs: 20_000 });
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1");
    expect(await r.w.seam.send("w1", "[fake noreplay] hello")).toBe("sent");
    await until("the failure", () => r.w.streamCheckFailed(), 3_000);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([
      "[headless] the stream check failed for w1 (claude 2.1.332): no ack before the end of the turn. New agents start in a terminal.",
    ]);
    expect(r.w.whyTerminal({})).toBe(WHY_TERMINAL.checkFailed);
  });

  it("the stream check: a turn that ends in an error with no line of the message (a stop before the replay) gives no verdict", async () => {
    const r = rig({ checkMs: 20_000 });
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1");
    expect(await r.w.seam.send("w1", "[fake noreplay error] hello")).toBe("sent");
    await until("the end of its turn", () => idlePosts(r, "w1").length === 1, 5_000);
    await sleep(200);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([]);
  });

  it("the stream check: the result of a turn before the turn of the message (no \"started\" of its uuid) ends the check with no verdict", async () => {
    const r = rig({ checkMs: 400 });
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1");
    // Kept, the check would fail at the result of the message's own turn (no replay).
    expect(await r.w.seam.send("w1", "[fake otherturn noreplay] hello")).toBe("sent");
    await until("the end of its turn", () => idlePosts(r, "w1").length === 1, 5_000);
    await sleep(200);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([]);
  });

  it("the stream check: a check armed in one failure does not end a later one", async () => {
    const r = rig({ checkMs: 400 });
    for (const id of ["w2", "w3"]) { r.recs.set(id, record(id)); await launchFake(r.w, id); }
    await r.w.launch(record("w1"), { cwd: tmp, command: silent(), args: [] });
    await r.w.launch(record("w4"), { cwd: tmp, command: silent(), args: [] });
    await r.w.first("w1", "hello");
    await until("the failure", () => r.w.streamCheckFailed(), 3_000);
    // Armed in the first failure; its replay comes after the second one.
    expect(await r.w.seam.send("w2", "[fake think=2000] slow")).toBe("sent");
    expect(await r.w.seam.send("w3", "quick")).toBe("sent");
    await until("the pass", () => !r.w.streamCheckFailed(), 3_000);
    await r.w.first("w4", "hello");
    await until("the second failure", () => r.w.streamCheckFailed(), 3_000);
    await until("the end of the slow turn", () => idlePosts(r, "w2").length === 1, 5_000);
    await sleep(200);
    expect(r.w.streamCheckFailed()).toBe(true);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([
      "[headless] the stream check failed for w1 (claude version unknown): no init and no ack within 0 s of a send. New agents start in a terminal.",
      "[headless] the stream check passed for w3 (claude 2.1.332): new agents start with no terminal again.",
      "[headless] the stream check failed for w4 (claude 2.1.332): no init and no ack within 0 s of a send. New agents start in a terminal.",
    ]);
  });

  it("the stream check: a send after a failure that passes the check ends the failure (one log line); a check armed before the failure does not", async () => {
    const r = rig({ checkMs: 400 });
    r.recs.set("w2", record("w2"));
    await launchFake(r.w, "w2");
    await r.w.launch(record("w1"), { cwd: tmp, command: silent(), args: [] });
    // Armed before the failure: it passes after it.
    expect(await r.w.seam.send("w2", "[fake think=1500] early")).toBe("sent");
    await r.w.first("w1", "hello");
    await until("the failure", () => r.w.streamCheckFailed(), 3_000);
    await until("the end of the early turn", () => idlePosts(r, "w2").length === 1, 5_000);
    await sleep(200);
    expect(r.w.streamCheckFailed()).toBe(true);
    expect(r.w.eligible({})).toBe(false);
    // A send after the failure passes: new agents start with no terminal again.
    expect(await r.w.seam.send("w2", "later")).toBe("sent");
    await until("the pass", () => !r.w.streamCheckFailed(), 3_000);
    expect(r.w.eligible({})).toBe(true);
    expect(r.logs.filter((l) => l.includes("stream check"))).toEqual([
      "[headless] the stream check failed for w1 (claude 2.1.332): no init and no ack within 0 s of a send. New agents start in a terminal.",
      "[headless] the stream check passed for w2 (claude 2.1.332): new agents start with no terminal again.",
    ]);
  });

  it("the stream check: a program that ended is not a failure (its exit says it)", async () => {
    const r = rig({ checkMs: 400 });
    await r.w.launch(record("w1"), { cwd: tmp, command: program("one-line", "head -c 1 > /dev/null; exit 3"), args: [] });
    await r.w.first("w1", "hello");
    await until("the exit", () => r.exits.length === 1);
    expect(r.exits).toEqual([["w1", 3, false]]);
    await sleep(600);
    expect(r.w.streamCheckFailed()).toBe(false);
    // The check's limit comes before the host's next read of its programs: the ended program is
    // still not a failure.
    const slow = rig({ checkMs: 300, host: { runDir: join(tmp, "run2"), stateDir: join(tmp, "state2"), unitPrefix: PREFIX, tickMs: 5000 } });
    await slow.w.launch(record("w2"), { cwd: tmp, command: program("one-line-2", "head -c 1 > /dev/null; exit 3"), args: [] });
    await slow.w.first("w2", "hello");
    await sleep(700);
    expect(slow.exits).toEqual([]);
    expect(slow.w.streamCheckFailed()).toBe(false);
    expect(slow.logs.filter((l) => l.includes("stream check failed"))).toEqual([]);
  });

  it("the stream check: a holder (helper) that died with its tool alive is the end of that program, not a failure", async () => {
    const hr = helperRig(tmp);
    const HP = `${PREFIX}headless-`;
    const t = new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix: HP, onData: () => {} });
    const r = rig({ checkMs: 2_500, accounts: { agent: t }, host: { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: HP, tickMs: 30 } });
    // The command must be on the helper's AGENT_PATH.
    const cmd = join(hr.bin, "fake-claude");
    writeFileSync(cmd, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
    await r.w.launch(record("w1"), { cwd: tmp, command: cmd, args: ["--model", "haiku"], settingsPath: settingsFile("w1.settings.json") });
    await r.w.first("w1", "one");
    await until("its answer", () => fakeGot("w1").length === 1 && !r.w.inTurn("w1"));
    process.kill(Number(readFileSync(join(hr.runDir, "w1", "holder"), "utf8").split(" ")[0]), "SIGKILL");
    await sleep(200);
    expect(await r.w.seam.send("w1", "two")).toBe("sent");
    await until("the exit", () => r.exits.length === 1);
    await sleep(3_000);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.logs.filter((l) => l.includes("stream check failed"))).toEqual([]);
    expect(r.w.eligible({})).toBe(true);
  }, 25_000);

  it("the stream check: the same msgId again (I3) writes nothing, so it arms no check and is no failure", async () => {
    const r = rig({ checkMs: 400 });
    r.recs.set("w1", record("w1", { status: "idle" }));
    await launchFake(r.w, "w1");
    expect(r.w.seam.hasLine?.("w1", "msg-00001")).toBe(false);
    expect(await r.w.seam.send("w1", "hi", "msg-00001")).toBe("sent");
    expect(r.w.seam.hasLine?.("w1", "msg-00001")).toBe(true);
    await until("its answer", () => fakeGot("w1").length === 1 && !r.w.inTurn("w1"));
    await sleep(500);
    expect(await r.w.seam.send("w1", "hi", "msg-00001")).toBe("sent");
    await sleep(800);
    expect(fakeGot("w1")).toEqual(["hi"]);
    expect(r.w.streamCheckFailed()).toBe(false);
    expect(r.logs.filter((l) => l.includes("stream check failed"))).toEqual([]);
  });

  // Piece 2 on a worker with no terminal: the deliverer sends through the gate, with the message id
  // as msgId. After a console restart the gate's own list is empty, and the log can still say
  // `delivering`: the host's send log has the id, so the gate answers duplicate.
  it("a message to a worker with no terminal, a console restart: the host's send log has the m_ id, so the gate answers duplicate and the stream gets no second line", async () => {
    const MSG = "m_aaaaaaaa";
    const line = `[msg ${MSG} from lead-b (lead, "Lead · b")]\n  please check the build`;
    const gate = () => new ComposerGate({ terminals: noTerminal, agentExists: async () => true, sleep: async () => {} });
    const a = consoleRig();
    a.recs.set("w1", record("w1", { status: "idle" }));
    await launchFake(a.w, "w1");
    expect(hostOf("w1")).toBe(a.w.seam);
    expect(await gate().inputInternal("w1", { msgId: MSG, text: line }, { noResume: true })).toMatchObject({ code: 200, body: { delivered: true } });
    await until("the line on the worker's stream", () => fakeGot("w1").includes(line) && !a.w.inTurn("w1"));
    // The console stops; the program lives on. The next console takes the worker back.
    endHeadless();
    const store = new SessionStore(join(tmp, "store"));
    await store.save(record("w1", { status: "idle" }));
    const b = consoleRig({ load: (id) => store.load(id) });
    await b.w.boot(store);
    expect(hostOf("w1")).toBe(b.w.seam);
    expect(b.w.seam.hasLine?.("w1", MSG)).toBe(true);
    expect(await gate().inputInternal("w1", { msgId: MSG, text: line }, { noResume: true })).toEqual({ code: 200, body: { delivered: true, duplicate: true } });
    await sleep(800);
    expect(fakeGot("w1").filter((x) => x === line)).toHaveLength(1);
    expect(await b.w.seam.send("w1", "after the restart")).toBe("sent");
    await until("the next line still goes", () => fakeGot("w1").includes("after the restart"));
  });

  it("notResent of a start and onNotResent of a reattach go to the user, in one short line", async () => {
    const r = rig();
    r.recs.set("w1", record("w1"));
    await launchFake(r.w, "w1", "[fake sleep=5000] slow");
    await until("the fake got slow", () => fakeGot("w1").length === 1);
    expect(await r.w.seam.send("w1", "/clear")).toBe("sent");
    await until("the relay passed it", () => fakeGot("w1").includes("/clear"));
    // The program dies with /clear passed and not done.
    process.kill(pidOf("w1"), "SIGKILL");
    await until("the exit", () => r.exits.length === 1);
    await launchFake(r.w, "w1");
    expect(r.told).toEqual([["w1", 'Not sent again after a restart: "/clear". Send it again if it is still needed.']]);
    // The reattach's callback (host.test.ts proves when the host calls it).
    const opts = (r.w.host as unknown as { opts: { onNotResent: (id: string, items: Array<{ uuid: string; text: string }>) => void } }).opts;
    opts.onNotResent("w1", [{ uuid: "u1", text: "/compact\n  keep   the plan " }, { uuid: "u2", text: `/x ${"y".repeat(200)}` }]);
    expect(r.told[1]).toEqual(["w1", `Not sent again after a restart: "/compact keep the plan", "/x ${"y".repeat(76)}…". Send it again if it is still needed.`]);
    opts.onNotResent("w1", []);
    expect(r.told).toHaveLength(2);
  });

  it("boot: each owned worker is taken back, also one whose program ended (hasSession false); a folder goes only when its record file is gone", async () => {
    const a = rig();
    for (const id of ["w1", "w2", "w3", "w4"]) await launchFake(a.w, id);
    a.w.shutdown();                                    // the console stops; the programs live on
    const p2 = pidOf("w2");
    process.kill(p2, "SIGTERM");                       // ended while the console was down
    await until("w2 ended", () => { try { process.kill(p2, 0); return false; } catch { return true; } });
    const store = new SessionStore(join(tmp, "store"));
    for (const id of ["w1", "w2"]) await store.save(record(id));
    // w3 has no record (deleted while down); the record file of w4 was cut by a crash: list()
    // drops it, but the record is there.
    writeFileSync(join(tmp, "store", "w4.json"), '{"id": "w4", "lab');
    expect((await store.list()).map((r) => r.id)).toEqual(["w1", "w2"]);
    const b = rig();
    expect(await b.w.host.hasSession("w2")).toBe(false);
    await b.w.boot(store);
    expect(b.w.host.has("w1")).toBe(true);
    expect(b.w.host.has("w4")).toBe(true);
    expect(b.exits.map(([id, , killed]) => [id, killed])).toEqual([["w2", false]]);
    expect(existsSync(join(tmp, "run", "w3"))).toBe(false);
    expect(existsSync(join(tmp, "run", "w4"))).toBe(true);
    expect(b.logs).toEqual(["[headless] w3: no record; its worker folder: removed"]);
    expect(await b.w.seam.send("w1", "after the restart")).toBe("sent");
    await until("the fake got it", () => fakeGot("w1").includes("after the restart"));
    expect(a.exits).toEqual([]);
  });

  it("close and delete: removed (no exit, no folder); held by another console: HEADLESS_HELD, the worker lives on", async () => {
    const a = rig();
    await launchFake(a.w, "w1");
    await launchFake(a.w, "w2");
    const b = rig();
    await expect(removeHeadless(b.w, "w1")).rejects.toThrow(HEADLESS_HELD);
    expect(a.w.host.has("w1")).toBe(true);
    await removeHeadless(a.w, "w1");
    expect(existsSync(join(tmp, "run", "w1"))).toBe(false);
    expect(a.w.host.has("w1")).toBe(false);
    await sleep(200);
    expect(a.exits).toEqual([]);
    vi.spyOn(a.w.host, "remove").mockResolvedValue("failed");
    await expect(removeHeadless(a.w, "w2")).rejects.toThrow(/was not removed/);
    expect(a.logs).toContain("[headless] w2: remove failed");
  });
});

// The go-on after a usage limit: the same read as the limit ticket (chief/limit/service.ts).
describe("the auto-continue", () => {
  const limitRec = (id: string, at: number, over: Partial<AgentRecord> = {}) =>
    record(id, { status: "idle", stop: { why: "limit", at, text: "limit" } as AgentRecord["stop"], ...over });
  const login = (id: string, full: boolean, over: Partial<LoginInfo> = {}): LoginInfo =>
    ({ id, name: id, loggedIn: true, signedOut: false, use: { session: full ? 100 : 10, week: 10, atLimit: full, until: full ? Date.now() + 3_600_000 : null, models: [] }, ...over });

  function ops(recs: AgentRecord[], logins: LoginInfo[] | (() => Promise<LoginInfo[]>)) {
    const goOn: string[] = [];
    return {
      goOn,
      ops: {
        list: async () => recs,
        logins: typeof logins === "function" ? logins : async () => logins,
        stopRead: vi.fn(async (r: AgentRecord) => ({ ok: true as const, stop: r.stop })),
        goOn: vi.fn(async (id: string) => { goOn.push(id); return "sent" as const; }),
      },
    };
  }

  it("one worker per call, the oldest stop first; a worker is tried again only after 10 min", async () => {
    let now = 1_000_000;
    const r = rig({ now: () => now });
    vi.spyOn(r.w.host, "has").mockReturnValue(true);
    const o = ops([limitRec("w2", 20), limitRec("w1", 10), limitRec("w3", 10, { account: "work" })], [login("default", false), login("work", false)]);
    expect(await r.w.continueOne(o.ops as never)).toBe("w1");
    expect(await r.w.continueOne(o.ops as never)).toBe("w3");
    expect(await r.w.continueOne(o.ops as never)).toBe("w2");
    expect(await r.w.continueOne(o.ops as never)).toBeNull();
    now += 10 * 60_000;
    expect(await r.w.continueOne(o.ops as never)).toBe("w1");
    expect(o.goOn).toEqual(["w1", "w3", "w2", "w1"]);
    expect(r.logs).toContain("[headless] w1: its login has room again; go-on: sent");
  });

  it("skips: a terminal worker, running, closed, not live, no limit mark, a login with no room or signed out, a read that says the limit ended", async () => {
    const r = rig();
    const live = new Set(["a", "b", "c", "e", "f", "g", "h", "i"]);
    vi.spyOn(r.w.host, "has").mockImplementation((id) => live.has(id));
    const recs = [
      limitRec("a", 1, { host: undefined }),                 // a terminal worker: Claude's own continue
      limitRec("b", 1, { status: "running" }),
      limitRec("c", 1, { closedAt: 5 }),
      limitRec("d", 1),                                      // not live
      record("e", { status: "idle" }),                       // no mark
      limitRec("f", 1, { account: "full" }),
      limitRec("g", 1, { account: "out" }),
      limitRec("h", 1, { account: "gone" }),                 // no such login
      limitRec("i", 1),                                      // its session no longer ends at the limit
    ];
    const o = ops(recs, [login("default", false), login("full", true), login("out", false, { signedOut: true })]);
    o.ops.stopRead.mockImplementation(async (x: AgentRecord) => (x.id === "i" ? { ok: true, stop: undefined } : { ok: true, stop: x.stop }));
    expect(await r.w.continueOne(o.ops as never)).toBeNull();
    expect(o.goOn).toEqual([]);
    // A read that failed counts as the limit (as the ticket keeps its row).
    o.ops.stopRead.mockImplementation(async () => ({ ok: false }) as never);
    expect(await r.w.continueOne(o.ops as never)).toBe("i");
    // The logins could not be read: nothing.
    const r2 = rig();
    vi.spyOn(r2.w.host, "has").mockReturnValue(true);
    const o2 = ops([limitRec("x", 1)], async () => { throw new Error("no usage"); });
    expect(await r2.w.continueOne(o2.ops as never)).toBeNull();
  });

  it("startAutoContinue: one go-on per tick, never two ticks at once; the stop ends it", async () => {
    const r = rig();
    vi.spyOn(r.w.host, "has").mockReturnValue(true);
    const o = ops([limitRec("w1", 1), limitRec("w2", 2), limitRec("w3", 3)], [login("default", false)]);
    let inFlight = 0, most = 0;
    o.ops.goOn.mockImplementation(async (id: string) => {
      inFlight++; most = Math.max(most, inFlight);
      await sleep(120);
      inFlight--; o.goOn.push(id);
      return "sent";
    });
    const stop = r.w.startAutoContinue(o.ops as never, 20);
    await until("three go-ons", () => o.goOn.length === 3, 3_000);
    expect(o.goOn).toEqual(["w1", "w2", "w3"]);
    expect(most).toBe(1);
    stop();
    o.ops.list = async () => [limitRec("w4", 4)];
    await sleep(150);
    expect(o.goOn).toEqual(["w1", "w2", "w3"]);
  });

  it("the guard: a go-on of the console blocks a second one for 60 s", () => {
    let now = 5_000;
    const r = rig({ now: () => now });
    expect(r.w.wentOnLately("w1")).toBe(false);
    r.w.noteGoOn("w1");
    expect(r.w.wentOnLately("w1")).toBe(true);
    expect(r.w.wentOnLately("w2")).toBe(false);
    now += 59_999;
    expect(r.w.wentOnLately("w1")).toBe(true);
    now += 1;
    expect(r.w.wentOnLately("w1")).toBe(false);
  });
});


describe.skipIf(!SYSTEMD)("the product paths (flag on)", () => {
  async function spawnSetup() {
    const workspaceDir = join(tmp, "ws");
    mkdirSync(workspaceDir, { recursive: true });
    const store = new SessionStore(join(tmp, "store"));
    const hub = new EventHub();
    const events: ConsoleEvent[] = [];
    hub.subscribe((e) => events.push(e));
    const spawned: Array<{ id: string; args: string[] }> = [];
    const killed: string[] = [];
    const terminals = { spawn: (o: { id: string; args: string[] }) => { spawned.push(o); }, kill: (id: string) => { killed.push(id); } };
    // Port 1: the hooks of the settings file never reach a console (the fake runs no hook).
    const d: SpawnDeps = { terminals: terminals as unknown as SpawnDeps["terminals"], store, hub, workspaceDir, worktreeRoot: join(tmp, ".wt"), port: 1 };
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    return { d, store, events, spawned, killed };
  }

  it("spawn: a worker starts headless with its prompt as the first message; a lead keeps its terminal", async () => {
    const t = await spawnSetup();
    const r = consoleRig({}, new Map());
    const res = await spawnAgent(t.d, { prompt: "do the task" });
    if (!res.ok) throw new Error(res.error);
    const rec = (await t.store.load(res.id))!;
    expect(rec.host).toBe("headless");
    // No kept first message (store.ts firstPrompt): it went as the first message of the stream.
    expect([rec.firstPrompt, rec.firstPromptAt]).toEqual([undefined, undefined]);
    expect(t.spawned).toEqual([]);
    expect(hostOf(res.id)).toBe(r.w.seam);
    await until("the first message", () => fakeGot(res.id).includes("do the task"));
    const argv = argvOf(res.id);
    expect(argv.slice(2, 2 + STREAM_FLAGS.length)).toEqual(STREAM_FLAGS);
    expect(argv).not.toContain("do the task");      // never an arg
    const settings = argv[argv.indexOf("--settings") + 1]!;
    expect(JSON.parse(readFileSync(settings, "utf8")).crossSessionInbound).toBe("accept");
    // A message of the user goes through the seam.
    expect(await typeIntoAgentWhy(noTerminal, res.id, "a second message")).toBe("sent");
    await until("the second message", () => fakeGot(res.id).includes("a second message"));
    // A persistent agent is not a worker: its terminal, as before.
    const lead = await spawnAgent(t.d, { prompt: "lead work", kind: "lead", area: "a" } as never);
    if (lead.ok) {
      expect((await t.store.load(lead.id))?.host).toBeUndefined();
      expect(t.spawned.map((x) => x.id)).toEqual([lead.id]);
    }
    // After a failed stream check: a terminal.
    (r.w as unknown as { failed: unknown }).failed = { version: null, at: 1 };
    const later = await spawnAgent(t.d, { prompt: "later work" });
    if (!later.ok) throw new Error(later.error);
    expect((await t.store.load(later.id))?.host).toBeUndefined();
    expect((await t.store.load(later.id))?.firstPrompt).toBe("later work");
    expect(t.spawned.map((x) => x.id)).toContain(later.id);
  });

  it("spawn: a start that fails leaves no record and no worker folder", async () => {
    const t = await spawnSetup();
    consoleRig();
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", join(tmp, "no-such-claude"));
    const res = await spawnAgent(t.d, { prompt: "x y" });
    expect(res.ok).toBe(false);
    expect(await t.store.list()).toEqual([]);
    let left: string[] = [];
    try { left = readdirSync(join(tmp, "run")); } catch { /* none */ }
    expect(left).toEqual([]);
    expect(t.killed).toEqual([]);                    // the terminal was not used
  });

  it("with the flag off (no wiring): a worker starts in a terminal, as on main", async () => {
    const t = await spawnSetup();
    const res = await spawnAgent(t.d, { prompt: "do it" });
    if (!res.ok) throw new Error(res.error);
    expect((await t.store.load(res.id))?.host).toBeUndefined();
    expect(t.spawned.map((x) => x.id)).toEqual([res.id]);
    expect(t.spawned[0]!.args.at(-1)).toBe("do it");
    expect(t.spawned[0]!.args).not.toContain("-p");
  });

  it("with the switches on and no systemd user scope (basic protection): a wiring that holds new starts, a worker starts in a terminal", async () => {
    const t = await spawnSetup();
    const logs: string[] = [];
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const env = { AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const r = await setupHeadless({ env, deps: base, scopeProbe: async () => ({ ok: false, why: "no bus" }) });
    expect(r.warning).toBe(HEADLESS_NO_SCOPE);
    expect(r.wiring).toBe(headless());
    expect(r.wiring!.hold).toBe("noScope");
    expect(headlessOffWhy()).toBeNull();
    expect(r.wiring!.whyTerminal({})).toBe(WHY_TERMINAL.noScope);
    expect(r.wiring!.whyTerminal({ kind: "lead" })).toBe(WHY_TERMINAL.noScope);
    expect(logs).toEqual(["[headless] the console's account: no systemd user scope (no bus). Agents start in a terminal; an agent that runs with no terminal now goes on."]);
    const res = await spawnAgent(t.d, { prompt: "do it" });
    if (!res.ok) throw new Error(res.error);
    expect((await t.store.load(res.id))?.host).toBeUndefined();
    expect(t.spawned.map((x) => x.id)).toEqual([res.id]);
    expect(t.spawned[0]!.args).not.toContain("-p");
    expect(hostOf(res.id)).toBeNull();
  });

  it("with the switches on and a Claude below the floor of the stream path: a wiring that holds new starts, its warning, a worker starts in a terminal", async () => {
    const t = await spawnSetup();
    const logs: string[] = [];
    const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const env = { AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const r = await setupHeadless({ env, deps: base, scopeProbe: async () => ({ ok: true }), claudeVersion: async () => "2.1.331" });
    expect(r.warning).toBe(HEADLESS_OLD_CLAUDE);
    expect(r.wiring).toBe(headless());
    expect(r.wiring!.hold).toBe("oldClaude");
    expect(r.wiring!.whyTerminal({})).toBe(WHY_TERMINAL.oldClaude);
    expect(r.wiring!.whyTerminal({ kind: "lead" })).toBe(WHY_TERMINAL.oldClaude);
    expect(logs).toEqual([`[headless] Claude 2.1.331 is below ${STREAM_MIN_CLAUDE}, the version of the stream path. Agents start in a terminal; an agent that runs with no terminal now goes on.`]);
    const res = await spawnAgent(t.d, { prompt: "do it" });
    if (!res.ok) throw new Error(res.error);
    expect((await t.store.load(res.id))?.host).toBeUndefined();
    expect(t.spawned.map((x) => x.id)).toEqual([res.id]);
    expect(t.spawned[0]!.args).not.toContain("-p");
    expect(hostOf(res.id)).toBeNull();
  });

  it("resume: a headless worker starts again headless, with its prompt as the first message; with the flag off it refuses", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    // A kept first message on a headless record (none is written now): a resume never sends it.
    const rec = record("aaaaaaaa-1111-4111-8111-111111111111", { status: "done", firstPrompt: "old task" });
    const patches: Array<Partial<AgentRecord>> = [];
    const spawned: string[] = [];
    const ctx = {
      port: 1, workspaceDir: tmp,
      claudeHooksPathFor: (r: AgentRecord) => join(tmp, `${r.id}.hooks.json`),
      writeClaudeHookSettings: async (_r: AgentRecord, p: string) => { writeFileSync(p, "{}"); },
      store: { list: async () => [rec], load: async () => rec, patch: async (_id: string, p: Partial<AgentRecord>) => { patches.push(p); } },
      terminals: { has: () => false, reattach: async () => null, spawn: (o: { id: string }) => { spawned.push(o.id); }, kill: () => {} },
    } as unknown as RecoveryCtx;
    await expect(resumeAgent(rec, ctx, { prompt: "go on" })).rejects.toThrow(/headless workers are off/);
    expect(spawned).toEqual([]);
    expect(existsSync(join(tmp, `${rec.id}.hooks.json`))).toBe(false);
    const r = consoleRig();
    expect(await resumeAgent(rec, ctx, { prompt: "go on" })).toBe("cold");
    expect(spawned).toEqual([]);
    expect(r.w.host.has(rec.id)).toBe(true);
    await until("the first message", () => fakeGot(rec.id).includes("go on"));
    expect(fakeGot(rec.id)).not.toContain("old task");
    expect(patches.at(-1)).toMatchObject({ status: "idle" });
    expect(patches.some((p) => "firstPromptAt" in p)).toBe(false);
    // Live: a second resume finds it.
    expect(await resumeAgent(rec, ctx)).toBe("alive");
  });

  it("the api: close and delete of a headless worker remove its program; held by another console: 409", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const killed: string[] = [];
    const terminals = { spawn() {}, kill: (id: string) => { killed.push(id); }, has: () => false, write() {}, resize() {}, attach() { return null; } };
    const app = Fastify();
    registerAgentApi(app, { terminals: terminals as never, store, hub: new EventHub(), workspaceDir: join(tmp, "ws") });
    const W1 = "aaaaaaaa-1111-4111-8111-111111111111", W2 = "bbbbbbbb-1111-4111-8111-111111111111";
    try {
      const other = rig();                         // another console holds W1 and W2
      await launchFake(other.w, W1);
      await launchFake(other.w, W2);
      const r = consoleRig();
      for (const id of [W1, W2]) await store.save(record(id, { status: "idle" }));
      for (const url of [`/api/agents/${W1}/close`, `/api/agents/${W2}/delete`]) {
        const res = await app.inject({ method: "POST", url });
        expect([res.statusCode, res.json().error]).toEqual([409, HEADLESS_HELD]);
      }
      expect((await store.load(W1))?.closedAt).toBeUndefined();
      expect(await store.load(W2)).not.toBeNull();
      // The other console stops: this one takes them back, and the close and the delete go.
      other.w.shutdown();
      await r.w.boot(store);
      expect(r.w.host.has(W1)).toBe(true);
      expect((await app.inject({ method: "POST", url: `/api/agents/${W1}/close` })).statusCode).toBeLessThan(300);
      expect((await app.inject({ method: "POST", url: `/api/agents/${W2}/delete` })).statusCode).toBe(202);
      expect((await store.load(W1))?.closedAt).toEqual(expect.any(Number));
      expect(await store.load(W2)).toBeNull();
      expect(existsSync(join(tmp, "run", W1))).toBe(false);
      expect(existsSync(join(tmp, "run", W2))).toBe(false);
      expect(r.w.host.has(W1) || r.w.host.has(W2)).toBe(false);
      expect(r.exits).toEqual([]);
    } finally { await app.close(); }
  });
});

// Review round 2: a move, the hook route, the boot of index.ts, and the flag off.
describe.skipIf(!SYSTEMD)("round 2", () => {
  const W = "aaaaaaaa-1111-4111-8111-111111111111";
  // Ended: no such process, or one that only waits to be reaped.
  const ended = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.startsWith("Z"); } catch { return true; } };
  const statusOf = async (store: SessionStore, id: string, want: string) => {
    for (let i = 0; i < 400 && (await store.load(id))?.status !== want; i++) await sleep(25);
    return (await store.load(id))?.status;
  };
  const apiTerminals = (killed: string[] = []) => ({ spawn() {}, kill: (id: string) => { killed.push(id); }, has: () => false, write() {}, resize() {}, attach() { return null; } });
  const ctxOf = (store: SessionStore) => ({
    port: 1, workspaceDir: tmp,
    accounts: { root: join(tmp, "accounts"), defaultDir: join(tmp, "default"), defaultClaudeJson: join(tmp, "default", ".claude.json") },
    claudeHooksPathFor: (x: AgentRecord) => join(tmp, `${x.id}.hooks.json`),
    writeClaudeHookSettings: async (_x: AgentRecord, p: string) => { writeFileSync(p, "{}"); },
    store,
    terminals: { has: () => false, hasSession: async () => false, reattach: async () => null, spawn: () => { throw new Error("the terminal was used"); }, kill: () => {} },
  }) as unknown as RecoveryCtx;

  it("a move to another login (the limit ticket's Move): the old program's end says killed; no error status, no error event", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    const store = new SessionStore(join(tmp, "store"));
    const hub = new EventHub();
    const events: ConsoleEvent[] = [];
    hub.subscribe((e) => events.push(e));
    const exitHandler = agentExitHandler({ services: () => ({ handleExit: () => false }), store, hub, relaunching: new Set() });
    const exits: Array<[string, number, boolean]> = [];
    const r = consoleRig({ load: (id) => store.load(id), onExit: (id, code, killed) => { exits.push([id, code, killed]); exitHandler(id, code, killed); } });
    await store.save(record(W, { status: "idle" }));
    const ctx = ctxOf(store);
    expect(await resumeAgent((await store.load(W))!, ctx, { prompt: "the task" })).toBe("cold");
    await until("the first message", () => fakeGot(W).includes("the task"));
    const before = pidOf(W);
    expect(await switchAccount((await store.load(W))!, "work", ctx)).toBe("cold");
    expect(r.w.host.has(W)).toBe(true);
    expect(pidOf(W)).not.toBe(before);
    await sleep(1_500);                                // the poll of the old program had its time too
    expect(exits.map(([id, , killed]) => [id, killed])).toEqual([[W, true]]);
    expect(await statusOf(store, W, "idle")).toBe("idle");
    expect((await store.load(W))?.account).toBe("work");
    const statuses = events.flatMap((e) => (e.type === "agent-status" ? [(e as { status: string }).status] : []));
    expect(statuses).toEqual(["done"]);                // as the move of a terminal worker; never "error"
  });

  it("the resume writes runModel, as the terminal path", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    const store = new SessionStore(join(tmp, "store"));
    consoleRig({ load: (id) => store.load(id) });
    await store.save(record(W, { status: "done", model: "sonnet" } as Partial<AgentRecord>));
    expect(await resumeAgent((await store.load(W))!, ctxOf(store))).toBe("cold");
    const rec = (await store.load(W))!;
    expect(rec.runModel).toEqual(expect.any(String));
    expect(argvOf(W)).toContain(rec.runModel);
    // The chief core off: no rev and no account on the record.
    expect(rec.chiefRev).toBeUndefined();
    expect(rec.chiefAs).toBeUndefined();
  });

  it("the chief core on: the resume writes chiefRev and chiefAs (the account of this start), as the terminal path", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    vi.stubEnv("CHIEF_ENABLED", "1");
    vi.stubEnv("CHIEF_USER_AUTH", "log");
    vi.stubEnv("CHIEF_CONSOLE_URL", "http://127.0.0.1:4999");
    const store = new SessionStore(join(tmp, "store"));
    consoleRig({ load: (id) => store.load(id) });
    await store.save(record(W, { status: "done" }));
    expect(await resumeAgent((await store.load(W))!, ctxOf(store))).toBe("cold");
    const rec = (await store.load(W))!;
    expect(rec.chiefRev).toBe(CHIEF_PROMPT_REV);
    // No helper in this test: the console's own account.
    expect(rec.chiefAs).toBe("console");
    expect(chiefCurrent(rec)).toBe(true);
  });

  it("postHook through the console's own hook route: the idle hook sets the record idle; a refusal of the route is one log line", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const app = Fastify();
    registerAgentApi(app, { terminals: apiTerminals() as never, store, hub: new EventHub(), workspaceDir: join(tmp, "ws") });
    const W2 = "bbbbbbbb-1111-4111-8111-111111111111";
    try {
      const r = consoleRig({
        // W2: a token that the route refuses.
        load: async (id) => { const x = await store.load(id); return x && id === W2 ? { ...x, hookToken: "not-its-token" } : x; },
        postHook: hookPoster(app),
      });
      for (const id of [W, W2]) await store.save(record(id, { status: "running" }));
      await launchFake(r.w, W, "the task");
      await launchFake(r.w, W2, "the task");
      expect(await statusOf(store, W, "idle")).toBe("idle");
      await until("the refusal", () => r.logs.find((l) => l.startsWith(`[headless] ${W2}: the idle hook failed: the hook route answered 401`)));
      expect((await store.load(W2))?.status).toBe("running");
    } finally { await app.close(); }
  });

  it("startHeadless (index.ts): the boot first, so the first tick of the auto-continue finds the worker live; a failed boot: no auto-continue; the flag off: one line", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const a = rig();
    await launchFake(a.w, W);
    a.w.shutdown();                                    // the console stops; the program lives on
    await store.save(record(W, { status: "idle", stop: { why: "limit", at: 1, text: "limit" } as AgentRecord["stop"] }));
    const seen: boolean[] = [];
    const room = { id: "default", name: "default", loggedIn: true, signedOut: false, use: { session: 10, week: 10, atLimit: false, until: null, models: [] } } as LoginInfo;
    let w: HeadlessWiring | null = null;
    const ops = {
      list: async () => { seen.push(!!w?.host.has(W)); return store.list(); },
      logins: async () => [room],
      stopRead: async (x: AgentRecord) => ({ ok: true as const, stop: x.stop }),
      goOn: vi.fn(async () => "sent" as const),
    };
    // The flag off: no wiring.
    const offLogs: string[] = [];
    expect(await startHeadless(store, ops as never, (l) => offLogs.push(l), 20)).toBeNull();
    expect(offLogs).toEqual(["[headless] 1 headless worker(s) and no headless host (a switch is off or the helper is too old): the console does not resume them (stop, close and delete still end them)"]);
    // A slow boot (each exists() 150 ms): a tick before its end would see the worker not live.
    w = consoleRig().w;
    const slow = { list: () => store.list(), exists: async (id: string) => { await sleep(150); return store.exists(id); } };
    const stop = await startHeadless(slow, ops as never, () => {}, 20);
    try {
      await until("a go-on", () => ops.goOn.mock.calls.length > 0, 3_000);
    } finally { stop?.(); }
    expect(seen[0]).toBe(true);
    expect(ops.goOn).toHaveBeenCalledWith(W);
    // A boot that fails: no auto-continue.
    endHeadless();
    w = consoleRig().w;
    const logs: string[] = [];
    const broken = { list: () => store.list(), exists: async () => { throw new Error("EIO"); } };
    const calls = seen.length;
    expect(await startHeadless(broken, ops as never, (l) => logs.push(l), 20)).toBeNull();
    await sleep(100);
    expect(seen.length).toBe(calls);
    expect(logs).toEqual(["[headless] boot skipped: EIO"]);
  });

  it("the flag off: stop, close and delete end the program of a worker of an earlier run with the flag on; held by a live console: 409, not marked as acted", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const app = Fastify();
    const marked: string[] = [];
    registerAgentApi(app, { terminals: apiTerminals() as never, store, hub: new EventHub(), workspaceDir: join(tmp, "ws"), acted: { mark: (id) => { marked.push(id); } } });
    const S = W, C = "bbbbbbbb-1111-4111-8111-111111111111", D = "cccccccc-1111-4111-8111-111111111111", H = "dddddddd-1111-4111-8111-111111111111";
    try {
      const earlier = rig();                           // the run with the flag on; then a restart with it off
      for (const id of [S, C, D]) { await launchFake(earlier.w, id); await store.save(record(id, { status: "idle" })); }
      earlier.w.shutdown();
      const live = rig();                              // another console that runs H now
      await launchFake(live.w, H);
      await store.save(record(H, { status: "idle" }));
      const pids = new Map([S, C, D, H].map((id) => [id, pidOf(id)]));
      expect(headless()).toBeNull();
      setHeadlessOffHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: PREFIX });
      // As the fleet master's CLI: a change that goes on is marked, a refused one is not.
      const post = (id: string, act: string) => app.inject({ method: "POST", url: `/api/agents/${id}/${act}`, headers: { [ACTOR_HEADER]: FLEET_ACTOR } });
      // The page: this console does not run its headless workers (no Interrupt); a terminal agent: no mark.
      await store.save(record("ffffffff-1111-4111-8111-111111111111", { status: "idle", host: undefined }));
      const page = (await app.inject({ method: "GET", url: "/api/agents" })).json().sessions as Array<{ id: string; hostOff?: boolean }>;
      expect(Object.fromEntries(page.map((x) => [x.id.slice(0, 1), x.hostOff ?? null]))).toEqual({ a: true, b: true, c: true, d: true, f: null });
      expect((await app.inject({ method: "GET", url: `/api/agents/${H}` })).json().hostOff).toBe(true);
      // Stop: the program ends before the answer; the record and the folder stay; its end is taken.
      expect((await post(S, "stop")).statusCode).toBe(202);
      expect(ended(pids.get(S)!)).toBe(true);
      expect((await store.load(S))?.status).toBe("done");
      expect(existsSync(join(tmp, "run", S))).toBe(true);
      expect(existsSync(join(tmp, "run", S, "pid"))).toBe(false);
      // Close and delete: the program ends before the answer (a delete removes the worktree after it).
      expect((await post(C, "close")).statusCode).toBe(202);
      expect(ended(pids.get(C)!)).toBe(true);
      expect(existsSync(join(tmp, "run", C))).toBe(false);
      expect((await store.load(C))?.closedAt).toEqual(expect.any(Number));
      expect((await post(D, "delete")).statusCode).toBe(202);
      expect(ended(pids.get(D)!)).toBe(true);
      expect(existsSync(join(tmp, "run", D))).toBe(false);
      expect(await store.load(D)).toBeNull();
      expect(marked).toEqual([S, C, D]);
      // Held by the console that runs it: 409, nothing changes (the stop too: its program lives),
      // and nothing is marked: the master must see the worker's next real change.
      for (const act of ["stop", "close", "delete"]) {
        const res = await post(H, act);
        expect([res.statusCode, res.json().error]).toEqual([409, HEADLESS_HELD]);
      }
      expect(marked).toEqual([S, C, D]);
      expect(live.w.host.has(H)).toBe(true);
      expect(ended(pids.get(H)!)).toBe(false);
      expect((await store.load(H))?.status).toBe("idle");
      expect(ourUnits().filter((u) => !u.includes(H))).toEqual([]);
      // The flag on again: the stopped worker's end is not reported a second time.
      live.w.shutdown();
      const later = consoleRig();
      await later.w.boot(store);
      expect(later.exits).toEqual([]);
      expect(later.w.host.has(H)).toBe(true);
    } finally { await app.close(); }
  });

  it("the flag off: a stop of its scope that fails gives 500 (not marked as acted); the lock goes, no reattach here, and the flag on takes the worker back", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const app = Fastify();
    const marked: string[] = [];
    registerAgentApi(app, { terminals: apiTerminals() as never, store, hub: new EventHub(), workspaceDir: join(tmp, "ws"), acted: { mark: (id) => { marked.push(id); } } });
    try {
      const earlier = rig();
      await launchFake(earlier.w, W);
      await store.save(record(W, { status: "idle" }));
      earlier.w.shutdown();
      const pid = pidOf(W);
      // Another unit prefix: its systemctl stop finds no such scope, and the program lives on.
      setHeadlessOffHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: `${PREFIX}x-` });
      const res = await app.inject({ method: "POST", url: `/api/agents/${W}/stop`, headers: { [ACTOR_HEADER]: FLEET_ACTOR } });
      expect([res.statusCode, res.json()]).toEqual([500, { error: HEADLESS_NOT_STOPPED }]);
      expect(marked).toEqual([]);
      expect(ended(pid)).toBe(false);
      expect((await store.load(W))?.status).toBe("idle");
      expect(existsSync(join(tmp, "run", W, "writer.lock"))).toBe(false);
      expect(existsSync(join(tmp, "run", W, "pid"))).toBe(true);
      // A worker with a folder and no pid file (its start never ran): stopped, and its lock goes.
      const N = "eeeeeeee-1111-4111-8111-111111111111";
      mkdirSync(join(tmp, "run", N), { recursive: true });
      await store.save(record(N, { status: "idle" }));
      expect((await app.inject({ method: "POST", url: `/api/agents/${N}/stop` })).statusCode).toBe(202);
      expect(existsSync(join(tmp, "run", N, "writer.lock"))).toBe(false);
      // The flag on again: the console takes it back (its lock is free) and it answers.
      const later = consoleRig();
      await later.w.boot(store);
      expect(later.w.host.has(W)).toBe(true);
      expect(pidOf(W)).toBe(pid);
      expect(later.exits).toEqual([]);
    } finally { await app.close(); }
  });

  it("the pane's Interrupt: the host ends the turn of a live headless worker (the user's Esc); a terminal agent, an ended worker, a bad or unknown id: no write", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const app = Fastify();
    const typed: Array<[string, string]> = [];
    registerAgentApi(app, { terminals: apiTerminals() as never, store, hub: new EventHub(), workspaceDir: join(tmp, "ws"), onTyped: (id, d) => { typed.push([id, d]); } });
    const T = "bbbbbbbb-1111-4111-8111-111111111111";
    const controls = () => { try { return readFileSync(join(tmp, `${W}.fake.log`), "utf8").split("\n").filter((l) => l.includes('"control_request"')).length; } catch { return 0; } };
    const post = (id: string) => app.inject({ method: "POST", url: `/api/agents/${id}/interrupt` });
    try {
      const r = consoleRig();
      await launchFake(r.w, W, "[fake sleep=5000] long");
      await store.save(record(W, { status: "running" }));
      await store.save(record(T, { status: "running", host: undefined }));
      await until("the turn", () => fakeGot(W).length === 1);
      const res = await post(W);
      expect([res.statusCode, res.json()]).toEqual([200, { sent: true }]);
      await until("the interrupt", () => controls() === 1);
      expect(typed).toEqual([[W, promptKeySeq("esc")]]);
      // A terminal agent (no host owns it): its Interrupt is Esc through the keys route.
      expect([(await post(T)).statusCode, (await post(T)).json()]).toEqual([409, { reason: "not-live" }]);
      // The keys route's 404: not an agent id, or no such agent.
      for (const id of ["a.b", "99999999-1111-4111-8111-111111111111"]) {
        const bad = await post(id);
        expect([bad.statusCode, bad.json()]).toEqual([404, { reason: "agent-gone" }]);
      }
      // An ended worker: nothing is written.
      r.w.host.kill(W);
      await until("its end", () => !r.w.host.has(W));
      expect((await post(W)).statusCode).toBe(409);
      expect(controls()).toBe(1);
      expect(typed).toHaveLength(1);
    } finally { await app.close(); }
  });

  it("stopAsWriter: a pid file that comes after an earlier look and a program that lives on: failed, and this host keeps nothing of it", async () => {
    const earlier = rig();
    await launchFake(earlier.w, W);
    earlier.w.shutdown();
    const pid = pidOf(W);
    // Another unit prefix: its stop finds no scope. hasSession false: the old race (no pid file
    // at the first look), which made the old code reattach and keep the worker.
    const h = new HeadlessHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: `${PREFIX}x-` });
    try {
      vi.spyOn(h, "hasSession").mockResolvedValue(false);
      expect(await h.stopAsWriter(W)).toBe("failed");
      expect(h.has(W)).toBe(false);
      expect(existsSync(join(tmp, "run", W, "writer.lock"))).toBe(false);
      const inner = h as unknown as { t: { fds: Map<string, number> }; timer: unknown };
      expect([inner.t.fds.size, inner.timer]).toEqual([0, null]);
      expect(ended(pid)).toBe(false);
      expect(existsSync(join(tmp, "run", W, "pid"))).toBe(true);
    } finally { h.shutdown(); }
    // The flag on again: the console takes it back and nothing reported its end.
    const store = new SessionStore(join(tmp, "store"));
    await store.save(record(W, { status: "idle" }));
    const later = consoleRig();
    await later.w.boot(store);
    expect(later.w.host.has(W)).toBe(true);
    expect(later.exits).toEqual([]);
  });
});

// A boot that holds new starts (wiring.ts hold): basic protection with no systemd user scope
// ("noScope"), or a Claude below the floor of the stream path ("oldClaude", here with a user scope).
// The hold is for new starts only. A worker that lives in its scope is reconnected; one whose scope
// is gone starts in a terminal on its session (recovery.ts), never a throw.
const HOLDS = [
  { hold: "noScope", probe: { ok: false, why: "no bus" }, version: "2.1.332", warning: HEADLESS_NO_SCOPE, why: WHY_TERMINAL.noScope },
  { hold: "oldClaude", probe: { ok: true }, version: "2.1.331", warning: HEADLESS_OLD_CLAUDE, why: WHY_TERMINAL.oldClaude },
] as const;
describe.skipIf(!SYSTEMD).each(HOLDS)("basic protection: the boot holds new starts ($hold)", (h) => {
  const W = "cccccccc-1111-4111-8111-111111111111";
  const ended = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.startsWith("Z"); } catch { return true; } };
  // index.ts at boot: setupHeadless (the hold), then startHeadless (the boot of the hosts).
  async function bootNoScope(store: SessionStore) {
    const logs: string[] = [];
    const r = await setupHeadless({
      env: { AGENT_HEADLESS: "1" },
      deps: deps({ exits: [], posts: [], told: [], logs, recs: new Map() }, { load: (id) => store.load(id) }),
      scopeProbe: async () => h.probe,
      claudeVersion: async () => h.version,
    });
    const ops = { list: async () => [], logins: async () => [], stopRead: async () => ({ ok: false as const }), goOn: async () => "sent" as const };
    const stop = await startHeadless(store, ops as never, (l) => logs.push(l), 60_000);
    return { ...r, stop, logs };
  }
  const ctxOf = (store: SessionStore, spawned: Array<{ id: string; args: string[] }>) => ({
    port: 1, workspaceDir: tmp,
    accounts: { root: join(tmp, "accounts"), defaultDir: join(tmp, "default"), defaultClaudeJson: join(tmp, "default", ".claude.json") },
    claudeHooksPathFor: (x: AgentRecord) => join(tmp, `${x.id}.hooks.json`),
    writeClaudeHookSettings: async (_x: AgentRecord, p: string) => { writeFileSync(p, "{}"); },
    store,
    terminals: { has: () => false, hasSession: async () => false, reattach: async () => null, spawn: (o: { id: string; args: string[] }) => { spawned.push(o); }, kill: () => {} },
  }) as unknown as RecoveryCtx;

  it("a worker that lives in its scope: reconnected at boot, its resume finds it live, no terminal; a new worker starts in a terminal", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    const store = new SessionStore(join(tmp, "store"));
    const a = rig();
    await launchFake(a.w, W, "the task");
    a.w.shutdown();                                    // the console stops; the program lives on
    const pid = pidOf(W);
    await store.save(record(W, { status: "idle", sessionId: "sess-w" }));
    const b = await bootNoScope(store);
    try {
      expect(b.warning).toBe(h.warning);
      expect(b.wiring?.hold).toBe(h.hold);
      expect(b.wiring!.host.has(W)).toBe(true);
      const spawned: Array<{ id: string; args: string[] }> = [];
      expect(await resumeAgent((await store.load(W))!, ctxOf(store, spawned), { prompt: "go on" })).toBe("alive");
      expect(spawned).toEqual([]);
      expect(pidOf(W)).toBe(pid);
      expect(ended(pid)).toBe(false);
      expect((await store.load(W))?.host).toBe("headless");
      expect(b.wiring!.whyTerminal({})).toBe(h.why);
      expect(b.logs.filter((l) => l.includes("did not") || l.includes("boot skipped"))).toEqual([]);
    } finally { b.stop?.(); }
  });

  it("a worker whose scope is gone: its resume starts it in a terminal on its session, its folder goes, no throw", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const store = new SessionStore(join(tmp, "store"));
    const a = rig();
    await launchFake(a.w, W, "the task");
    a.w.shutdown();
    const pid = pidOf(W);
    stopOurUnits();                                    // its scope ends (a crash, a stop of the user manager)
    await until("the program's end", () => ended(pid));
    await store.save(record(W, { status: "idle", sessionId: "sess-w" }));
    const b = await bootNoScope(store);
    try {
      const spawned: Array<{ id: string; args: string[] }> = [];
      expect(await resumeAgent((await store.load(W))!, ctxOf(store, spawned), { prompt: "go on" })).toBe("resumed");
      expect(spawned.map((x) => x.id)).toEqual([W]);
      expect(spawned[0]!.args).toContain("--resume=sess-w");
      expect(spawned[0]!.args.at(-1)).toBe("go on");
      expect(spawned[0]!.args).not.toContain("-p");
      expect((await store.load(W))?.host).toBeUndefined();
      expect((await store.load(W))?.status).toBe("idle");
      expect(existsSync(join(tmp, "run", W))).toBe(false);
      expect(hostOf(W)).toBeNull();
    } finally { b.stop?.(); }
  });
});

describe("no wiring on strong protection: the helper of the id's account", () => {
  const base = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: () => {} };
  const S = "a1111111-1111-4111-8111-111111111111", D = "b1111111-1111-4111-8111-111111111111";
  const F = "c1111111-1111-4111-8111-111111111111", K = "e1111111-1111-4111-8111-111111111111", L = "lead-shop";
  const markOf = (dir: string, id: string) => {
    try { return JSON.parse(readFileSync(join(dir, id, "run.json"), "utf8")) as { taken: boolean }; } catch { return null; }
  };

  it("an account with no helper: its stop is not stopped, its close or delete failed (never a quiet success)", async () => {
    const hr = helperRig(tmp);
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    expect(await setupHeadless({ env, deps: base })).toEqual({ wiring: null, warning: null });
    for (const id of [S, L]) {
      await expect(stopHeadlessOff(id)).rejects.toThrow(HEADLESS_NOT_STOPPED);
      expect(await headlessRemover().remove(id)).toBe("failed");
    }
    // Only the workers' helper: a worker goes through it; a lead of the second account does not.
    expect(await setupHeadless({ env, agentExec: hr.exec, deps: base })).toEqual({ wiring: null, warning: null });
    await expect(stopHeadlessOff(S)).resolves.toBeUndefined();
    await expect(stopHeadlessOff(L)).rejects.toThrow(HEADLESS_NOT_STOPPED);
    expect(hr.calls().map((c) => [c.verb, c.args[0]])).toEqual([["hkill", S], ["halive", S]]);
  });

  it.skipIf(!SYSTEMD)("all switches off: a stop ends the helper's run (no holder after) on the id's account; a delete purges first, the mark goes only after; a failed hkill: HEADLESS_NOT_STOPPED", async () => {
    const hr = helperRig(tmp);
    const HP = `${PREFIX}h-headless-`;
    const env = { ...STRONG_CHIEF, AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const state = join(tmp, "hl", "state"), chiefState = join(tmp, "hl", "chief-state");
    const helperOn = (dir: string, unitPrefix = HP) => new HelperTransport({ exec: hr.exec, stateDir: dir, unitPrefix, onData: () => {} });
    const hostOn = (dir: string, unitPrefix = HP) =>
      new HeadlessHost({ runDir: join(tmp, "hl", "run"), stateDir: dir, unitPrefix, transport: helperOn(dir, unitPrefix) });
    const start = async (h: HeadlessHost, id: string) => expect(await h.spawn({
      id, cwd: tmp, command: hr.node, args: [FAKE, ...STREAM_FLAGS],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, FAKE_LOG: join(tmp, `${id}.fake.log`) },
    })).toEqual({ ok: true, notResent: [] });
    const look = (dir: string, id: string) => helperOn(dir).alive(id);
    // The hkill calls of id after the first `from` calls (a start runs one hkill too).
    const hkills = (id: string, from: number) => hr.calls().slice(from).filter((c) => c.verb === "hkill" && c.args[0] === id).map((c) => c.args);
    const kept = (id: string) => [existsSync(join(state, id, "run.json")), existsSync(join(hr.runDir, id))];
    try {
      // The run with a switch on (one host per account), then a restart with both switches off. K
      // has another unit prefix: the stop of the user's scope does not end it (as on a real server,
      // where the agent account's programs are not the console's), so only hkill can.
      const earlier = hostOn(state), earlierChief = hostOn(chiefState), other = hostOn(state, `${PREFIX}k-headless-`);
      try {
        for (const id of [S, D, F]) await start(earlier, id);
        await start(other, K);
        await start(earlierChief, L);
      } finally { for (const h of [earlier, earlierChief, other]) h.shutdown(); }
      expect(await look(state, S)).toMatchObject({ holder: true, tool: true });
      expect(await setupHeadless({ env, agentExec: hr.exec, chiefExec: hr.exec, deps: base, helperUnitPrefix: HP })).toEqual({ wiring: null, warning: null });
      expect(hr.calls().some((c) => c.verb === "caps")).toBe(false);

      // Stop: the helper's run ends for real, and its end is taken (a later run does not report it).
      await stopHeadlessOff(S);
      expect(await look(state, S)).toMatchObject({ holder: false, tool: false });
      expect(markOf(state, S)?.taken).toBe(true);
      // A lead of the second account: the chief's helper and state folder.
      await stopHeadlessOff(L);
      expect(await look(chiefState, L)).toMatchObject({ holder: false, tool: false });
      expect(markOf(chiefState, L)?.taken).toBe(true);

      // Delete: hkill, then hkill purge; the mark goes after it.
      let from = hr.calls().length;
      expect(await headlessRemover().remove(D)).toBe("removed");
      expect(hkills(D, from)).toEqual([[D], [D, "purge"]]);
      expect(kept(D)).toEqual([false, false]);
      // A purge that fails: "failed", and the mark stays (the next delete still purges).
      hr.fault("hkill", "", "fail");
      from = hr.calls().length;
      expect(await headlessRemover().remove(F)).toBe("failed");
      expect(kept(F)).toEqual([true, true]);
      expect(await headlessRemover().remove(F)).toBe("removed");
      expect(kept(F)).toEqual([false, false]);
      expect(hkills(F, from)).toEqual([[F], [F, "purge"], [F], [F, "purge"]]);

      // A failed hkill: not stopped (never "stopped"), the run lives on, its end is not taken.
      hr.fault("hkill", "fail");
      await expect(stopHeadlessOff(K)).rejects.toThrow(HEADLESS_NOT_STOPPED);
      expect(await look(state, K)).toMatchObject({ holder: true, tool: true });
      expect(markOf(state, K)?.taken).toBe(false);
      await stopHeadlessOff(K);
      expect(await look(state, K)).toMatchObject({ holder: false, tool: false });
    } finally {
      for (const [dir, ids] of [[state, [S, D, F, K]], [chiefState, [L]]] as const) {
        const c = hostOn(dir);
        for (const id of ids) await c.remove(id);
        c.shutdown();
      }
    }
  }, 30_000);

  it.skipIf(!SYSTEMD)("an old helper after a run (halive refused): with its scope gone, the left run of a lead ends here, so the lead can start in its terminal", async () => {
    const hr = helperRig(tmp);
    const HP = `${PREFIX}o-headless-`;
    const env = { ...STRONG, AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const state = join(tmp, "hl", "state");
    const t = new HelperTransport({ exec: hr.exec, stateDir: state, unitPrefix: HP, onData: () => {} });
    const earlier = new HeadlessHost({ runDir: join(tmp, "hl", "run"), stateDir: state, unitPrefix: HP, transport: t });
    try {
      expect(await earlier.spawn({
        id: L, cwd: tmp, command: hr.node, args: [FAKE, ...STREAM_FLAGS],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, FAKE_LOG: join(tmp, `${L}.fake.log`) },
      })).toEqual({ ok: true, notResent: [] });
    } finally { earlier.shutdown(); }
    hr.conf({ FAKE_HELPER_OLD: "1" });
    expect(await setupHeadless({ env, agentExec: hr.exec, deps: base, helperUnitPrefix: HP })).toEqual({ wiring: null, warning: null });
    expect(leftHeadless(L)).toBe(true);
    await endLeftHeadless(L);
    expect(leftHeadless(L)).toBe(false);
    expect(existsSync(join(state, L))).toBe(false);
  }, 30_000);

  // A real server (I4): the old helper's holder runs as the agent uid in the console's scope; the
  // console's stop does not end it, and the scope stays "failed" (the systemctl seam answers so).
  it.skipIf(!SYSTEMD)("an old helper whose holder outlives the console's stop: HEADLESS_NOT_STOPPED, and the running lead goes to error (no start comes) and does not start in its terminal", async () => {
    expect(HEADLESS_NOT_STOPPED).toBe("The agent did not stop. See the console's log.");
    const hr = helperRig(tmp);
    const HP = `${PREFIX}f-headless-`;
    for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
    const state = join(tmp, "hl", "state"), runDir = join(tmp, "hl", "run");
    const plain = () => new HelperTransport({ exec: hr.exec, stateDir: state, unitPrefix: HP, onData: () => {} });
    const earlier = new HeadlessHost({ runDir, stateDir: state, unitPrefix: HP, transport: plain() });
    try {
      expect(await earlier.spawn({
        id: L, cwd: tmp, command: hr.node, args: [FAKE, ...STREAM_FLAGS],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, FAKE_LOG: join(tmp, `${L}.fake.log`) },
      })).toEqual({ ok: true, notResent: [] });
    } finally { earlier.shutdown(); }
    const pid = Number(readFileSync(join(hr.runDir, L, "holder"), "utf8").split(" ")[0]);
    hr.conf({ FAKE_HELPER_OLD: "1" });
    const seam = new HelperTransport({
      exec: hr.exec, stateDir: state, unitPrefix: HP, onData: () => {},
      systemctl: async (args) => (args[0] === "is-active" ? { code: 3, out: "failed\n", err: "" } : { code: 0, out: "", err: "" }),
    });
    consoleRig({ host: { runDir, stateDir: state, unitPrefix: HP, tickMs: 30 }, accounts: { agent: seam } });
    try {
      expect(leftHeadless(L)).toBe(true);
      await expect(endLeftHeadless(L)).rejects.toThrow(HEADLESS_NOT_STOPPED);
      // Through the start of the lead in its terminal (recovery.ts stopLeftScope).
      vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const store = new SessionStore(join(tmp, "store"));
      const lead = record(L, { kind: "lead", area: "shop", status: "running", host: "headless" });
      await store.save(lead);
      const spawned: unknown[] = [];
      const ctx = {
        port: 1, workspaceDir: tmp, claudeHooksPathFor: () => join(tmp, "h.json"), writeClaudeHookSettings: async () => {}, store,
        terminals: { has: () => false, reattach: async () => false, spawn: (o: unknown) => { spawned.push(o); } },
      } as unknown as RecoveryCtx;
      await expect(resumeAgent(lead, ctx))
        .rejects.toThrow("The lead's run with no terminal did not stop, so it does not start in its terminal.");
      expect(spawned).toEqual([]);
      expect(await store.load(L)).toMatchObject({ status: "error", host: "headless" });
      expect(leadStartComes(await store.load(L))).toBe(false);
      expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[leads]")))
        .toEqual([`[leads] ${L}: not started in its terminal: its run with no terminal did not end (${HEADLESS_NOT_STOPPED})`]);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(leftHeadless(L)).toBe(true);
    } finally {
      endHeadless();
      const c = new HeadlessHost({ runDir, stateDir: state, unitPrefix: HP, transport: plain() });
      expect(await c.remove(L)).toBe("removed");
      c.shutdown();
    }
  }, 30_000);
});

// Strong protection, a helper that did not answer its caps at boot (two tries): the wiring stays
// with the hold "noAnswer". A run that lives in its scope is attached again; a worker whose scope
// ended starts in a terminal on its session (recovery.ts workerOut); every new start keeps a terminal.
describe.skipIf(!SYSTEMD)("strong protection: a helper that did not answer at boot (hold noAnswer)", () => {
  const W = "d1111111-1111-4111-8111-111111111111", X = "d2222222-2222-4222-8222-222222222222";
  const ended = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.startsWith("Z"); } catch { return true; } };

  it("a live scope is attached again and goes on; a worker whose scope ended starts in a terminal; a new worker and a new lead start in a terminal", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const hr = helperRig(tmp);
    const HP = `${PREFIX}n-headless-`;
    const env = { ...STRONG, AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const state = join(tmp, "hl", "state"), runDir = join(tmp, "hl", "run");
    const plain = () => new HelperTransport({ exec: hr.exec, stateDir: state, unitPrefix: HP, onData: () => {} });
    // The run before the restart: two workers through the helper.
    const earlier = new HeadlessHost({ runDir, stateDir: state, unitPrefix: HP, transport: plain() });
    try {
      for (const id of [W, X]) {
        expect(await earlier.spawn({
          id, cwd: tmp, command: hr.node, args: [FAKE, ...STREAM_FLAGS],
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, FAKE_LOG: join(tmp, `${id}.fake.log`) },
        })).toEqual({ ok: true, notResent: [] });
      }
    } finally { earlier.shutdown(); }
    const holder = (id: string) => Number(readFileSync(join(hr.runDir, id, "holder"), "utf8").split(" ")[0]);
    const pidW = holder(W), pidX = holder(X);
    // The scope of X ends (a crash, a stop of the user manager).
    execFileSync(SYSTEMCTL, ["--user", "stop", `${HP}${X}.scope`], { stdio: "ignore" });
    await until("the end of X", () => ended(pidX));
    const store = new SessionStore(join(tmp, "store"));
    for (const id of [W, X]) await store.save(record(id, { status: "idle", sessionId: `sess-${id}` }));

    // The boot: the caps of the helper has no answer twice, then the boot of the hosts.
    const logs: string[] = [];
    hr.fault("caps", "sleep", "sleep");
    const base = { agentEnv: () => ({}), onExit: () => {}, load: (id: string) => store.load(id), postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const r = await setupHeadless({ env, agentExec: hr.exec, deps: base, capsTimeoutMs: 300, helperUnitPrefix: HP });
    const ops = { list: async () => [], logins: async () => [], stopRead: async () => ({ ok: false as const }), goOn: async () => "sent" as const };
    const stop = await startHeadless(store, ops as never, (l) => logs.push(l), 60_000);
    const spawned: Array<{ id: string; args: string[] }> = [];
    const ctx = {
      port: 1, workspaceDir: tmp,
      accounts: { root: join(tmp, "accounts"), defaultDir: join(tmp, "default"), defaultClaudeJson: join(tmp, "default", ".claude.json") },
      claudeHooksPathFor: (x: AgentRecord) => join(tmp, `${x.id}.hooks.json`),
      writeClaudeHookSettings: async (_x: AgentRecord, p: string) => { writeFileSync(p, "{}"); },
      store,
      terminals: { has: () => false, hasSession: async () => false, reattach: async () => null, spawn: (o: { id: string; args: string[] }) => { spawned.push(o); }, kill: () => {} },
    } as unknown as RecoveryCtx;
    try {
      expect([r.wiring?.hold, r.warning]).toEqual(["noAnswer", HEADLESS_HELPER_NO_ANSWER]);
      expect(stop).not.toBeNull();
      // W lives in its scope: attached again by the walk (the boot does not wait for it); its
      // resume finds it live, no terminal.
      await until("the walk takes W back", () => r.wiring!.host.has(W));
      expect(logs.filter((l) => l.includes("boot skipped"))).toEqual([]);
      expect(await resumeAgent((await store.load(W))!, ctx, { prompt: "go on" })).toBe("alive");
      expect(spawned).toEqual([]);
      expect(ended(pidW)).toBe(false);
      expect((await store.load(W))?.host).toBe("headless");
      // X: its resume starts it in a terminal on its session (never "headless workers are off").
      expect(await resumeAgent((await store.load(X))!, ctx, { prompt: "go on" })).toBe("resumed");
      expect(spawned.map((x) => x.id)).toEqual([X]);
      expect(spawned[0]!.args).toContain(`--resume=sess-${X}`);
      expect((await store.load(X))?.host).toBeUndefined();
      expect(hostOf(X)).toBeNull();
      // A new worker and a new lead: a terminal, with the reason of the hold.
      expect(wantedHost(record("new-worker", { host: undefined }))).toBe("terminal");
      expect(wantedHost(record("lead-shop", { kind: "lead", area: "shop", host: undefined }))).toBe("terminal");
      for (const rec of [{}, { kind: "lead" as const }]) expect(r.wiring!.whyTerminal(rec)).toBe(WHY_TERMINAL.noAnswer);
      const workspaceDir = join(tmp, "ws");
      mkdirSync(workspaceDir, { recursive: true });
      const terminals = { spawn: (o: { id: string; args: string[] }) => { spawned.push(o); }, kill: () => {} };
      const d: SpawnDeps = { terminals: terminals as unknown as SpawnDeps["terminals"], store, hub: new EventHub(), workspaceDir, worktreeRoot: join(tmp, ".wt"), port: 1 };
      const res = await spawnAgent(d, { prompt: "do the task" });
      if (!res.ok) throw new Error(res.error);
      expect((await store.load(res.id))?.host).toBeUndefined();
      expect(spawned.map((x) => x.id)).toEqual([X, res.id]);
      expect(hostOf(res.id)).toBeNull();
    } finally {
      stop?.();
      endHeadless();
      const c = new HeadlessHost({ runDir, stateDir: state, unitPrefix: HP, transport: plain() });
      for (const id of [W, X]) await c.remove(id);
      c.shutdown();
    }
  }, 30_000);

  it("a helper that does not answer halive either: the boot does not wait for the walk, and a worker's run never starts twice", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const hr = helperRig(tmp);
    const HP = `${PREFIX}q-headless-`;
    const env = { ...STRONG, AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(tmp, "hl") };
    const state = join(tmp, "hl", "state"), runDir = join(tmp, "hl", "run");
    const plain = () => new HelperTransport({ exec: hr.exec, stateDir: state, unitPrefix: HP, onData: () => {} });
    // The run before the restart: W through the helper.
    const earlier = new HeadlessHost({ runDir, stateDir: state, unitPrefix: HP, transport: plain() });
    try {
      expect(await earlier.spawn({
        id: W, cwd: tmp, command: hr.node, args: [FAKE, ...STREAM_FLAGS],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, FAKE_LOG: join(tmp, `${W}.fake.log`) },
      })).toEqual({ ok: true, notResent: [] });
    } finally { earlier.shutdown(); }
    const holder = () => Number(readFileSync(join(hr.runDir, W, "holder"), "utf8").split(" ")[0]);
    const pidW = holder();
    const store = new SessionStore(join(tmp, "store"));
    await store.save(record(W, { status: "idle", sessionId: `sess-${W}` }));

    // The boot: no answer to the caps (two tries), and no answer to the walk's halive of W (two
    // tries of 10 s each).
    const logs: string[] = [];
    hr.fault("caps", "sleep", "sleep");
    const base = { agentEnv: () => ({}), onExit: () => {}, load: (id: string) => store.load(id), postHook: async () => {}, tellUser: () => {}, log: (l: string) => { logs.push(l); } };
    const r = await setupHeadless({ env, agentExec: hr.exec, deps: base, capsTimeoutMs: 300, helperUnitPrefix: HP });
    hr.fault("halive", "sleep", "sleep");
    const ops = { list: async () => [], logins: async () => [], stopRead: async () => ({ ok: false as const }), goOn: async () => "sent" as const };
    const n0 = hr.calls().length;
    const t0 = Date.now();
    const stop = await startHeadless(store, ops as never, (l) => logs.push(l), 60_000);
    const spawned: Array<{ id: string; args: string[] }> = [];
    const ctx = {
      port: 1, workspaceDir: tmp,
      accounts: { root: join(tmp, "accounts"), defaultDir: join(tmp, "default"), defaultClaudeJson: join(tmp, "default", ".claude.json") },
      claudeHooksPathFor: (x: AgentRecord) => join(tmp, `${x.id}.hooks.json`),
      writeClaudeHookSettings: async (_x: AgentRecord, p: string) => { writeFileSync(p, "{}"); },
      store,
      terminals: { has: () => false, hasSession: async () => false, reattach: async () => null, spawn: (o: { id: string; args: string[] }) => { spawned.push(o); }, kill: () => {} },
    } as unknown as RecoveryCtx;
    const verbs = () => hr.calls().slice(n0).map((c) => c.verb);
    try {
      // The boot does not wait for the walk.
      expect(r.wiring?.hold).toBe("noAnswer");
      expect(stop).not.toBeNull();
      expect(Date.now() - t0).toBeLessThan(3_000);
      // W in the walk: no run here, and no helper call for the answer.
      const before = verbs().filter((v) => v === "halive").length;
      expect(await hostOf(W)!.hasSession(W)).toBe(false);
      expect(verbs().filter((v) => v === "halive")).toHaveLength(before);
      // Its resume waits for the walk's reattach of W (no answer), then its own reattach takes the
      // run back: no terminal, no stop, no second start.
      expect(await resumeAgent((await store.load(W))!, ctx, { prompt: "go on" })).toBe("alive");
      expect(r.wiring!.host.has(W)).toBe(true);
      expect(await hostOf(W)!.hasSession(W)).toBe(true);
      expect(spawned).toEqual([]);
      expect([ended(pidW), holder()]).toEqual([false, pidW]);
      // The calls since the boot: the walk's two tries, then the resume's reattach (its state, its
      // stream, its passed ids). No start (hspawn) and no stop (hkill).
      expect(verbs()).toEqual(["halive", "halive", "halive", "hstream", "hread"]);
      expect((await store.load(W))?.host).toBe("headless");
      expect(logs.filter((l) => l.includes("boot skipped"))).toEqual([]);
    } finally {
      stop?.();
      endHeadless();
      const c = new HeadlessHost({ runDir, stateDir: state, unitPrefix: HP, transport: plain() });
      await c.remove(W);
      c.shutdown();
    }
  }, 90_000);
});

// A lead with no terminal (AGENT_HEADLESS_LEADS=1): the end of its stream, its env, and its move.
describe.skipIf(!SYSTEMD)("a lead with no terminal", () => {
  const LEAD = "lead-a";
  const lead = (over: Partial<AgentRecord> = {}) => record(LEAD, { kind: "lead", area: "a", status: "idle", ...over });
  // The marks of the console, with the count of the exits that came before each.
  function leadRig(over: Partial<WiringDeps> = {}) {
    const holds: Array<[string, string, number]> = [];
    const stops: Array<[string, { why: string; text: string }, number]> = [];
    const r: Rig = rig({
      leads: true,
      holdLogin: async (id, login) => { holds.push([id, login, r.exits.length]); },
      leadStop: async (id, s) => { stops.push([id, s, r.exits.length]); },
      ...over,
    } as Partial<WiringDeps>);
    return { r, holds, stops };
  }
  const start = (w: HeadlessWiring, rec: AgentRecord, env: Record<string, string> = {}) =>
    w.launch(rec, { cwd: tmp, command: fakeClaude(), args: ["--model", "haiku"], env, settingsPath: settingsFile(`${rec.id}.settings.json`) });
  const ctxOf = (store: SessionStore, terminals: unknown) => ({
    port: 1, workspaceDir: tmp,
    accounts: { root: join(tmp, "accounts"), defaultDir: join(tmp, "default"), defaultClaudeJson: join(tmp, "default", ".claude.json") },
    claudeHooksPathFor: (x: AgentRecord) => join(tmp, `${x.id}.hooks.json`),
    writeClaudeHookSettings: async (_x: AgentRecord, p: string) => { writeFileSync(p, "{}"); },
    store, terminals,
  }) as unknown as RecoveryCtx;

  it("a lead record with no host field and a live holder of an earlier run (no wiring): the holder stops and its folders go before the terminal starts", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const dirs = { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: PREFIX };
    const local = new LocalTransport({ runDir: dirs.runDir, unitPrefix: PREFIX });
    // The earlier run: a holder that lives on after its console stopped.
    const earlier = new HeadlessHost(dirs);
    expect(await earlier.spawn({
      id: LEAD, cwd: tmp, command: process.execPath, args: [FAKE, ...STREAM_FLAGS],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, FAKE_LOG: join(tmp, `${LEAD}.fake.log`) },
    })).toEqual({ ok: true, notResent: [] });
    earlier.shutdown();
    expect((await local.alive(LEAD)).tool).toBe(true);
    // A restart with no wiring, and the host patch of that run lost.
    setHeadlessOffHost(dirs);
    const store = new SessionStore(join(tmp, "store"));
    await store.save(lead({ host: undefined, sessionId: "SID" }));
    const atSpawn: boolean[] = [];
    const terminals = {
      has: () => false, hasSession: async () => false, reattach: async () => false, kill: () => {},
      spawn: () => { atSpawn.push(existsSync(join(dirs.runDir, LEAD))); },
    };
    expect(leftHeadless(LEAD)).toBe(true);
    expect(await resumeAgent((await store.load(LEAD))!, ctxOf(store, terminals))).toBe("resumed");
    expect(atSpawn).toEqual([false]);
    expect((await local.alive(LEAD)).tool).toBe(false);
    expect(ourUnits()).toEqual([]);
    expect(leftHeadless(LEAD)).toBe(false);
  });

  it("a lead stream that ends before init with sign-out words → LoginHold holds it (before its exit); a worker is not held", async () => {
    const { r, holds, stops } = leadRig();
    await start(r.w, lead({ account: "work" }), { FAKE_SIGNED_OUT: "1" });
    await until("the exit", () => r.exits.length > 0);
    expect(holds).toEqual([[LEAD, "work", 0]]);
    expect(stops).toEqual([]);
    expect(r.exits).toEqual([[LEAD, 1, false]]);
    await start(r.w, record("w1"), { FAKE_SIGNED_OUT: "1" });
    await until("the exit of the worker", () => r.exits.length > 1);
    expect(holds).toHaveLength(1);
  });

  it("the fleet master and the Coordinator: the same end read as a lead (the fake limit text → stop limit before the exit), and a quick end before the exit", async () => {
    const ends: Array<[string, boolean, number]> = [];
    const { r, holds, stops } = leadRig({ chief: true, quickEnd: async (id, quick) => { ends.push([id, quick, r.exits.length]); } });
    await start(r.w, record("fleet-master", { kind: "fleet-master", status: "idle" }));
    await r.w.first("fleet-master", "[fake limit] go on");
    await until("the exit", () => r.exits.length > 0);
    expect(stops).toEqual([["fleet-master", { why: "limit", text: "You've hit your limit · resets 5pm" }, 0]]);
    expect(ends).toEqual([["fleet-master", true, 0]]);
    await start(r.w, record("coordinator", { kind: "coordinator", status: "idle", account: "work" }), { FAKE_SIGNED_OUT: "1" });
    await until("the exit of the Coordinator", () => r.exits.length > 1);
    expect(holds).toEqual([["coordinator", "work", 1]]);
    expect(ends).toEqual([["fleet-master", true, 0], ["coordinator", true, 1]]);
  });

  it("the fake limit text → stop limit (before its exit), no hold", async () => {
    const { r, holds, stops } = leadRig();
    await start(r.w, lead());
    await r.w.first(LEAD, "[fake limit] go on");
    await until("the exit", () => r.exits.length > 0);
    expect(stops).toEqual([[LEAD, { why: "limit", text: "You've hit your limit · resets 5pm" }, 0]]);
    expect(holds).toEqual([]);
    expect(r.exits).toEqual([[LEAD, 1, false]]);
  });

  it("the stop text reaches the page clean: no control character, no bidi control (cleanLogLine)", async () => {
    const { r, holds, stops } = leadRig();
    const err = "\u001b[31mYou've hit your limit\u0007 · resets\u202e 5pm\u001b[0m\r\n";
    // The env takes ASCII only: each other character as \uXXXX in the JSON.
    const json = JSON.stringify(err).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    await start(r.w, lead(), { FAKE_EXIT: "1", FAKE_STDERR_JSON: json });
    await until("the exit", () => r.exits.length > 0);
    expect(stops).toEqual([[LEAD, { why: "limit", text: "[31mYou've hit your limit · resets 5pm[0m" }, 0]]);
    expect(holds).toEqual([]);
  });

  it("holder exit 78 → exitHandler(id, 78): never classified, also with sign-out words", async () => {
    const { r, holds, stops } = leadRig();
    await start(r.w, lead(), { FAKE_SIGNED_OUT: "1", FAKE_EXIT: "78" });
    await until("the exit", () => r.exits.length > 0);
    expect(r.exits).toEqual([[LEAD, 78, false]]);
    expect([holds, stops]).toEqual([[], []]);
  });

  it("the one sign-in active, a lead of the second account: hspawn-claude with only its Claude args (LEAD_STREAM_FLAGS too), and it answers; the helper's 78 before any start: no throw, the outcome \"no-sign-in\", no exit by itself; held() gives the one exit 78", async () => {
    const hr = helperRig(tmp);
    const HP = `${PREFIX}s-headless-`;
    // A fake `claude` first on the helper's AGENT_PATH (never a real one).
    writeFileSync(join(hr.bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
    const chief = new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "chief-state"), unitPrefix: HP, onData: () => {} });
    // No `held` dep: the fallback (the exit handler with 78).
    const { r, holds, stops } = leadRig({
      env: STRONG_CHIEF, host: { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: HP, tickMs: 30 },
      accounts: { agent: new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: HP }), chief },
    });
    const B = "lead-b";
    const opts = (id: string) => {
      const settingsPath = settingsFile(`${id}.settings.json`);
      return { cwd: tmp, command: "/made-up/claude", args: ["--model", "haiku", "--settings", settingsPath, ...LEAD_STREAM_FLAGS], settingsPath };
    };
    setOneSignIn({ available: true, active: true });
    try {
      const a = opts(LEAD);
      await r.w.launch(lead(), a);
      expect(hr.calls().filter((c) => c.verb.startsWith("hspawn")).map((c) => [c.verb, c.args])).toEqual([["hspawn-claude", [LEAD, tmp, "-", "--", ...a.args]]]);
      await r.w.first(LEAD, "one");
      await until("its answer", () => fakeGot(LEAD).length === 1);
      expect(r.exits).toEqual([]);

      hr.conf({ FAKE_HELPER_NO_TOKEN: "1" });
      await expect(r.w.launch(record(B, { kind: "lead", area: "b", status: "idle" }), opts(B))).resolves.toBe("no-sign-in");
      expect(r.w.hostFor(B).has(B)).toBe(false);
      // The caller does the hold, after its own steps: no exit comes by itself.
      await sleep(200);
      expect(r.exits).toEqual([]);
      r.w.held(B, "the task");
      expect(r.exits).toEqual([[B, 78, false]]);
      await sleep(200);
      expect(r.exits).toEqual([[B, 78, false]]);
      expect(fakeGot(B)).toEqual([]);
      expect([holds, stops]).toEqual([[], []]);
    } finally {
      setOneSignIn({ available: false, active: false });
      await r.w.hostFor(LEAD).remove(LEAD);
    }
  }, 25_000);

  it("the helper's 78 before any start with a `held` dep: held() gives it the id and the task, and no exit comes", async () => {
    const hr = helperRig(tmp);
    const HP = `${PREFIX}h-headless-`;
    writeFileSync(join(hr.bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
    const chief = new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "chief-state"), unitPrefix: HP, onData: () => {} });
    const kept: Array<[string, string]> = [];
    const { r } = leadRig({
      env: STRONG_CHIEF, host: { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: HP, tickMs: 30 },
      accounts: { agent: new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: HP }), chief },
      held: (id, prompt) => { kept.push([id, prompt]); },
    });
    const B = "lead-b";
    const settingsPath = settingsFile(`${B}.settings.json`);
    setOneSignIn({ available: true, active: true });
    try {
      hr.conf({ FAKE_HELPER_NO_TOKEN: "1" });
      await expect(r.w.launch(record(B, { kind: "lead", area: "b", status: "idle" }), { cwd: tmp, command: "/made-up/claude", args: ["--model", "haiku", "--settings", settingsPath], settingsPath })).resolves.toBe("no-sign-in");
      r.w.held(B, "the task");
      r.w.held("lead-c", undefined);
      await sleep(200);
      expect(kept).toEqual([[B, "the task"], ["lead-c", ""]]);
      expect(r.exits).toEqual([]);
    } finally {
      setOneSignIn({ available: false, active: false });
    }
  }, 25_000);

  it("the user's Stop: during an open launch that meets the 78, held() holds nothing; a Stop before the launch began changes nothing", async () => {
    const hr = helperRig(tmp);
    const HP = `${PREFIX}t-headless-`;
    writeFileSync(join(hr.bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
    const chief = new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "chief-state"), unitPrefix: HP, onData: () => {} });
    const kept: Array<[string, string]> = [];
    const { r } = leadRig({
      env: STRONG_CHIEF, host: { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: HP, tickMs: 30 },
      accounts: { agent: new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: HP }), chief },
      held: (id, prompt) => { kept.push([id, prompt]); },
    });
    const B = "lead-b";
    const settingsPath = settingsFile(`${B}.settings.json`);
    const opts = { cwd: tmp, command: "/made-up/claude", args: ["--model", "haiku", "--settings", settingsPath], settingsPath };
    setOneSignIn({ available: true, active: true });
    try {
      hr.conf({ FAKE_HELPER_NO_TOKEN: "1" });
      // Stop during the open launch.
      const open = r.w.launch(record(B, { kind: "lead", area: "b", status: "idle" }), opts);
      r.w.stopped(B);
      await expect(open).resolves.toBe("no-sign-in");
      r.w.held(B, "the task");
      expect(kept).toEqual([]);
      // A Stop before the launch began: the hold as always.
      r.w.stopped(B);
      await expect(r.w.launch(record(B, { kind: "lead", area: "b", status: "idle" }), opts)).resolves.toBe("no-sign-in");
      r.w.held(B, "the task");
      expect(kept).toEqual([[B, "the task"]]);
      expect(r.exits).toEqual([]);
    } finally {
      setOneSignIn({ available: false, active: false });
    }
  }, 25_000);

  it("CLAUDE_CODE_ENABLE_TODO_TOOLS reaches a headless lead, local transport only (the helper's sudo keep list drops it until piece H)", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    const store = new SessionStore(join(tmp, "store"));
    const envLog = join(tmp, `${LEAD}.env.log`);
    const r = consoleRig({
      leads: true, load: (id) => store.load(id),
      agentEnv: (id, extra) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, FAKE_LOG: join(tmp, `${id}.fake.log`), FAKE_ENV_LOG: envLog, ...extra }),
    });
    await store.save(lead({ host: undefined, status: "done" }));
    const terminals = { has: () => false, hasSession: async () => false, reattach: async () => false, spawn: () => { throw new Error("the terminal was used"); }, kill: () => {} };
    expect(await resumeAgent((await store.load(LEAD))!, ctxOf(store, terminals))).toBe("cold");
    expect(r.w.host.has(LEAD)).toBe(true);
    expect((await store.load(LEAD))?.host).toBe("headless");
    await until("the env", () => existsSync(envLog));
    const env = (JSON.parse(readFileSync(envLog, "utf8").split("\n")[0]!) as { env: Record<string, string> }).env;
    expect(env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("1");
    expect(argvOf(LEAD).slice(-LEAD_STREAM_FLAGS.length)).toEqual(LEAD_STREAM_FLAGS);
  });

  it("move keeps messages (both ways): a message to the lead's feed during POST /host arrives once, on the new host", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude());
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const store = new SessionStore(join(tmp, "store"));
    const hub = new EventHub();
    const events: ConsoleEvent[] = [];
    hub.subscribe((e) => events.push(e));
    const relaunching = new Set<string>();
    const exitHandler = agentExitHandler({ services: () => ({ handleExit: () => false }), store, hub, relaunching });
    const r = consoleRig({ leads: true, load: (id) => store.load(id), onExit: (id, code, killed) => { r.exits.push([id, code, killed]); exitHandler(id, code, killed); } });
    // The lead runs in a terminal (a fake one: a message is a paste into it).
    const live = new Set<string>([LEAD]);
    const writes: string[] = [];
    const spawned: Array<{ id: string; args: string[] }> = [];
    const terminals = {
      has: (id: string) => live.has(id), hasSession: async (id: string) => live.has(id), reattach: async () => false,
      write: (_id: string, data: string) => { writes.push(data); }, inputReady: () => true, resize() {}, attach() { return null; },
      kill: (id: string) => { live.delete(id); },
      spawn: (o: { id: string; args: string[] }) => { spawned.push(o); live.add(o.id); },
      lastInputAt: () => undefined, lastOutputAt: () => undefined,
    };
    await store.save(lead({ host: undefined, sessionId: "SID" }));
    // The lead's feed (its inbox), with the hold of a relaunch as index.ts makes it.
    const runtimes = new LeadRuntimes({
      hub, agents: store, issues: { list: async () => [] }, acted: { recent: () => false }, terminals: terminals as never, areas: { isLiveLead: async () => true },
    });
    const rt = runtimes.ensure(LEAD, { starting: false, recordExists: true });
    let during = "";
    const hold = holdOnRelaunch({ fleet: { markStarting() {} }, leads: runtimes });
    const chiefCtx = {
      ...ctxOf(store, terminals), hub, relaunching,
      onRelaunch: (x: AgentRecord) => { hold(x); void rt.inbox.pushConsole(during, null); },
      ensureFleet: async () => "", masterHasDraft: () => false, afterRelaunch: async () => {},
    } as unknown as ChiefRelaunchCtx;
    const app = Fastify();
    registerAgentApi(app, {
      terminals: terminals as never, store, hub, workspaceDir: tmp,
      relaunchLead: (id, when) => restartSession(id, chiefCtx, { when }),
    });
    const move = (to: string) => app.inject({ method: "POST", url: `/api/agents/${LEAD}/host`, payload: { to } });
    const sessionStart = () => hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "SessionStart", source: "resume" });
    const pastes = (text: string) => writes.filter((w) => w.includes(text)).length;
    const TO_HEADLESS = "the message of the move to headless", TO_TERMINAL = "the message of the move to the terminal";
    try {
      // The terminal → no terminal, with the same session.
      during = TO_HEADLESS;
      const res = await move("headless");
      expect([res.statusCode, res.json()]).toEqual([200, { ok: true }]);
      expect(live.has(LEAD)).toBe(false);
      expect(r.w.host.has(LEAD)).toBe(true);
      expect((await store.load(LEAD))?.host).toBe("headless");
      expect(argvOf(LEAD)).toEqual(expect.arrayContaining(["--resume=SID"]));
      await sleep(1_200);                              // a tick of the feed: held until SessionStart
      expect(fakeGot(LEAD)).toEqual([]);
      sessionStart();
      await rt.inbox.tick();
      await until("the message on the lead with no terminal", () => fakeGot(LEAD).includes(TO_HEADLESS));
      hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "Stop" });
      await until("the end of its turn", () => !r.w.inTurn(LEAD) && r.w.host.pending(LEAD).length === 0);

      // No terminal → the terminal, with the same session.
      during = TO_TERMINAL;
      const back = await move("terminal");
      expect([back.statusCode, back.json()]).toEqual([200, { ok: true }]);
      expect(hostOf(LEAD)).toBeNull();
      expect(existsSync(join(tmp, "run", LEAD))).toBe(false);
      expect(live.has(LEAD)).toBe(true);
      expect(spawned.at(-1)!.args).toEqual(expect.arrayContaining(["--resume=SID"]));
      const rec = (await store.load(LEAD))!;
      expect([rec.host, rec.terminal]).toEqual([undefined, true]);
      await sleep(1_200);
      expect(pastes(TO_TERMINAL)).toBe(0);
      sessionStart();
      await rt.inbox.tick();
      await until("the paste into the terminal", () => pastes(TO_TERMINAL) === 1);
      await sleep(1_200);                              // a second tick and the relay's resend had their time

      // Exactly once each, each on its new host.
      expect(fakeGot(LEAD).filter((t) => t === TO_HEADLESS)).toHaveLength(1);
      expect(fakeGot(LEAD)).not.toContain(TO_TERMINAL);
      expect([pastes(TO_HEADLESS), pastes(TO_TERMINAL)]).toEqual([0, 1]);
      // The ends of the old programs went in the relaunch: no status, no error.
      expect(events.filter((e) => e.type === "agent-status")).toEqual([]);
    } finally {
      runtimes.stopAll();
      await app.close();
    }
  }, 30_000);
  // Piece 2 on a lead with no terminal: the deliverer gives the line to the lead's feed (its inbox),
  // and the feed to the host (typeIntoAgent → host.send). The gate (and its hasLine answer) is not
  // on this path; the line must still reach the stream once, and not be lost while the lead is off.
  it("a message between agents to a lead with no terminal (the leads' switch on): waiting while it is off, then one line of its stream; a second walk and a new deliverer add none", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const hub = new EventHub();
    const r = consoleRig({ leads: true, load: (id) => store.load(id) });
    await store.save(lead());
    const runtimes = new LeadRuntimes({
      hub, agents: store, issues: { list: async () => [] }, acted: { recent: () => false }, terminals: noTerminal, areas: { isLiveLead: async () => true },
    });
    const rt = runtimes.ensure(LEAD, { starting: false, recordExists: true });
    const messages = new MessageStore(join(tmp, "messages"));
    // As index.ts isLiveAgent, with no terminal at all.
    const isLive = async (id: string) => { const h = hostOf(id); return !!h && (h.has(id) || (await h.hasSession(id))); };
    const deliverers: MessageDeliverer[] = [];
    const deliverer = () => {
      const d = new MessageDeliverer({
        store: messages, agents: store,
        composer: { inputInternal: async () => { throw new Error("the gate was used"); } },
        inboxFor: (id) => (id === LEAD ? rt.inbox : undefined), isLive, areaKnown: async (a) => a === "a",
        senderOf: async () => ({ kind: "lead", id: "lead-b", title: "Lead · b" }), log: () => {},
      });
      deliverers.push(d);
      return d;
    };
    const TEXT = "please check the build";
    const first = async () => (await messages.list({ limit: 5 }))[0]!;
    try {
      const m = await messages.add({ from: "lead-b", to: LEAD, text: TEXT, state: "stored" });
      const line = `[msg ${m.id} from lead-b (lead, "Lead · b")]\n  ${TEXT}`;
      const d = deliverer();
      // The lead does not run yet: the message waits, it is not lost.
      await d.bootScan();
      expect(await first()).toMatchObject({ id: m.id, state: "waiting", reason: STOP_REASONS.notRunning });
      await start(r.w, (await store.load(LEAD))!);
      expect(hostOf(LEAD)).toBe(r.w.seam);
      await d.tick();
      await rt.inbox.tick();
      await until("the line on the lead's stream", () => fakeGot(LEAD).includes(line));
      await vi.waitFor(async () => expect((await first()).state).toBe("delivered"), { timeout: 5_000 });
      await until("the send log took it", () => r.w.host.pending(LEAD).length === 0);
      // A second walk, and a new deliverer on the same store: a delivered message does not go again.
      await d.tick();
      await deliverer().bootScan();
      hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "Stop" });
      await rt.inbox.tick();
      await sleep(1_200);                              // a tick of the feed and the relay's resend had their time
      expect(fakeGot(LEAD).filter((x) => x === line)).toHaveLength(1);
      expect(fakeGot(LEAD).filter((x) => x.includes(m.id))).toHaveLength(1);
      expect(await first()).toMatchObject({ id: m.id, state: "delivered" });
    } finally {
      for (const d of deliverers) d.stop();
      runtimes.stopAll();
    }
  }, 30_000);
  // The restart window: the line reached the lead's stream, but the log still says `delivering`
  // (the console stopped before it wrote `delivered`). The lead's path has no msgId check, so the
  // same id goes again: at least once, as deliver.ts and the prompt say ("The same id twice is a
  // repeat").
  it("a message to a lead with no terminal, a console restart after the line went and before `delivered`: the same id goes again (at least once)", async () => {
    const store = new SessionStore(join(tmp, "store"));
    const hub = new EventHub();
    const r = consoleRig({ leads: true, load: (id) => store.load(id) });
    await store.save(lead());
    const all: LeadRuntimes[] = [];
    const runtimes = () => {
      const x = new LeadRuntimes({
        hub, agents: store, issues: { list: async () => [] }, acted: { recent: () => false }, terminals: noTerminal, areas: { isLiveLead: async () => true },
      });
      all.push(x);
      return x;
    };
    const rt = runtimes().ensure(LEAD, { starting: false, recordExists: true });
    const isLive = async (id: string) => { const h = hostOf(id); return !!h && (h.has(id) || (await h.hasSession(id))); };
    const deliverers: MessageDeliverer[] = [];
    const TEXT = "please check the build";
    try {
      const before = new MessageStore(join(tmp, "messages"));
      const m = await before.add({ from: "lead-b", to: LEAD, text: TEXT, state: "stored" });
      await before.setState(m.id, "delivering");
      const line = `[msg ${m.id} from lead-b (lead, "Lead · b")]\n  ${TEXT}`;
      await start(r.w, (await store.load(LEAD))!);
      // The first console's push, as deliver.ts toInbox makes it.
      const pushed = rt.inbox.pushConsole(line, null, { msgId: m.id });
      await rt.inbox.tick();
      await pushed;
      await until("the line on the lead's stream", () => fakeGot(LEAD).includes(line));
      await until("the send log took it", () => r.w.host.pending(LEAD).length === 0);
      // The console restart: a new store on the same folder, a new deliverer, a new feed for the
      // lead. The lead's program lives on.
      all[0]!.stopAll();
      const rt2 = runtimes().ensure(LEAD, { starting: false, recordExists: true });
      const after = new MessageStore(join(tmp, "messages"));
      expect((await after.list({ limit: 5 }))[0]).toMatchObject({ id: m.id, state: "delivering" });
      const d = new MessageDeliverer({
        store: after, agents: store,
        composer: { inputInternal: async () => { throw new Error("the gate was used"); } },
        inboxFor: (id) => (id === LEAD ? rt2.inbox : undefined), isLive, areaKnown: async (a) => a === "a",
        senderOf: async () => ({ kind: "lead", id: "lead-b", title: "Lead · b" }), log: () => {},
      });
      deliverers.push(d);
      await d.bootScan();
      await rt2.inbox.tick();
      await until("the same line a second time", () => fakeGot(LEAD).filter((x) => x === line).length === 2);
      await vi.waitFor(async () => expect((await after.list({ limit: 5 }))[0]).toMatchObject({ id: m.id, state: "delivered" }), { timeout: 5_000 });
      await sleep(1_200);
      expect(fakeGot(LEAD).filter((x) => x.includes(m.id))).toHaveLength(2);
    } finally {
      for (const d of deliverers) d.stop();
      for (const x of all) x.stopAll();
    }
  }, 30_000);
});

describe("the log of an agent with no terminal for the page (GET /api/agents/:id/log)", () => {
  const dirs = () => ({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: PREFIX });
  const errLog = (id: string, text: string) => {
    mkdirSync(join(tmp, "run", id), { recursive: true });
    writeFileSync(join(tmp, "run", id, "err.log"), text);
  };

  it("cleanLogLine: no control character, no bidi control, no line or paragraph separator", () => {
    expect(cleanLogLine("a\u0000b\u0007c\td\re\u001b[31mf\u007fg")).toBe("abcde[31mfg");
    expect(cleanLogLine("c1 \u0085\u009b\u009f end")).toBe("c1  end");
    expect(cleanLogLine("\u202aL\u202bR\u202cP\u202dO\u202eE")).toBe("LRPOE");
    expect(cleanLogLine("\u2066i\u2067r\u2068f\u2069p \u200em\u200fn \u061cx")).toBe("irfp mn x");
    expect(cleanLogLine("p\u2028q\u2029r")).toBe("pqr");
    expect(cleanLogLine("Plain words, é and 日本 stay.")).toBe("Plain words, é and 日本 stay.");
  });

  it("logTail: the last lines of err.log, each one clean; no file: none", async () => {
    const h = new HeadlessHost(dirs());
    try {
      expect(await h.logTail("w1", 200)).toEqual([]);
      errLog("w1", Array.from({ length: 250 }, (_, i) => `line ${i}`).join("\n") + "\n");
      const lines = await h.logTail("w1", 200);
      expect(lines).toHaveLength(200);
      expect([lines[0], lines[199]]).toEqual(["line 50", "line 249"]);
      errLog("w1", "one\u202e\r\ntwo\u2028three\n\u001b[2Kfour");
      expect(await h.logTail("w1", 200)).toEqual(["one", "twothree", "[2Kfour"]);
      expect(await h.logTail("../w1", 200)).toEqual([]);
    } finally { h.shutdown(); }
  });

  it("a read that fails rejects (the page says the log could not be read); errTail stays empty", async () => {
    const t = new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: PREFIX });
    vi.spyOn(t, "errTail").mockRejectedValue(new Error("EIO"));
    const h = new HeadlessHost({ ...dirs(), transport: t });
    try {
      await expect(h.logTail("w1", 200)).rejects.toThrow("EIO");
      expect(await h.errTail("w1")).toBe("");
    } finally { h.shutdown(); }
  });

  it("headlessLog: from the host that owns the id's folder; null when none owns one", async () => {
    // No wiring: the host of no wiring of the id's account.
    setHeadlessOffHost(dirs());
    expect(await headlessLog("w1", 200)).toBeNull();
    errLog("w1", "started\nfailed: \u2066x\u2069\n");
    expect(await headlessLog("w1", 200)).toEqual(["started", "failed: x"]);
    expect(await headlessLog("w2", 200)).toBeNull();
    // A host whose read fails: the rejection reaches the route.
    const t = new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: PREFIX });
    vi.spyOn(t, "errTail").mockRejectedValue(new Error("EIO"));
    setHeadlessOffHost({ ...dirs(), transport: t });
    await expect(headlessLog("w1", 200)).rejects.toThrow("EIO");
    // With a wiring: its host of the id's account.
    endHeadless();
    const r = { exits: [], posts: [], told: [], logs: [], recs: new Map<string, AgentRecord>() };
    const w = initHeadless(deps(r));
    const read = vi.spyOn(w.host, "logTail");
    expect(await headlessLog("w1", 2)).toEqual(["started", "failed: x"]);
    expect(read).toHaveBeenCalledWith("w1", 2);
  });
});
