// server/agents/onesignin-wiring.test.ts — the boot wiring of the one Claude sign-in (piece S,
// task 9a): off it gives index.ts today's deps; on it gives the gate's one line, the sweep, the
// token holds, the mint's helper calls and what the API, the exit handler and Set-up get. The
// helper, Claude and the terminal are fakes; every folder is a throwaway one; the token and the
// e-mail are made-up markers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess, execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as pty from "node-pty";
import { EventHub } from "../events.js";
import { ChiefWait, leadGone, type WaitedStarts } from "../chief/chiefwait.js";
import type { AgentAuth, AgentLoginStatus, LoginRead } from "./agentlogin.js";
import { helperLaunchOf } from "./launch.js";
import { oneSignIn } from "./onesignin-api.js";
import { mintRecordFile, oneSignInMode, setOneSignIn, writeMintRecord, type TokenAccount } from "./onesignin.js";
import { bootOneSignIn, execHelperInput, reattachSignCheck, startHeldOne, type HelperInput, type OneSignInBootDeps } from "./onesignin-wiring.js";
import { agentExitHandler } from "./exit.js";
import type { ConsoleEvent } from "../events.js";
import { SessionStore, type AgentRecord } from "./store.js";
import type { AgentExec, HelperRun } from "./terminal.js";
import { waitCardLine } from "../../src/lib/oneSignIn.js";
import { renderCronUnits } from "../../bin/lib/cronunits.js";
import type { CronJobSpec } from "../../bin/lib/cronspec.js";

// A made-up token that says so (the public-export scan reads the "FAKE" word).
const MARKER = "sk-ant-oat01-FAKE-WIRINGxyzWIRINGxyzWIRINGxyzWIRINGxyzWIRINGxyz_-AB";
const EMAIL = "marker-wiring@example.invalid";
const LINK = "https://claude.ai/oauth/authorize?code=true&client_id=fake&state=wiring";
const CODE = "good-code_123#state-456";
const W = "11111111-1111-4111-8111-111111111111";
const SELF = process.getuid?.() ?? 1000;
// A strong install with the second account: lead-* runs as chief (chiefaccount.ts runsAsChief).
const STRONG = {
  CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: String(SELF + 1),
  CHIEF_PERSISTENT_UID: String(SELF + 2), AGENT_CLAUDE_CONFIG_DIR: "/home/agent/.claude", AGENT_CHIEF_CLAUDE_CONFIG_DIR: "/home/chief/.claude",
  AGENT_CHIEF_DTACH_DIR: "/run/dtach-chief", AGENT_DTACH_DIR: "/run/dtach",
};
const SWITCH = { CLAUDE_ONE_SIGN_IN: "1" };
const chiefX: AgentExec = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 };
const agentX: AgentExec = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1002 };
const chiefAuth: AgentAuth = { exec: chiefX, configDir: "/home/chief/.claude", env: { PATH: "/usr/bin:/bin" } };
const agentAuth: AgentAuth = { exec: agentX, configDir: "/home/agent/.claude", env: { PATH: "/usr/bin:/bin" } };
const acctOf = (args: string[]): TokenAccount => (args[2] === `#${chiefX.uid}` ? "chief" : "agent");

let base: string;
let dataDir: string;
let store: SessionStore;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "one-wiring-"));
  dataDir = join(base, "data");
  await mkdir(dataDir, { recursive: true });
  store = new SessionStore(join(base, "store"));
  for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
});
afterEach(async () => {
  setOneSignIn({ available: false, active: false });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const rec = (id: string, over: Partial<AgentRecord> = {}) => store.save({
  id, label: id, repo: "", worktree: join(base, "ws"), cwd: join(base, "ws"), branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...over,
} as AgentRecord);

function statusReader() {
  const s = { reads: 0, forgets: 0, value: { loggedIn: false, email: null, plan: null } as LoginRead };
  const r: Pick<AgentLoginStatus, "read" | "forget"> = {
    read: async () => { s.reads++; return s.value; },
    forget: () => { s.forgets++; },
  };
  return { s, r };
}

// The helper and Claude, as fakes. `tokens`: which account has a token now.
// `statusOut`: what `claude auth --token status` prints (default: signed in as the marker), and
// `statusFails`: it ends with an error (as Claude does when it is not signed in).
function fakes(o: { helperCode?: number; helperErr?: string; statusOut?: string; statusFails?: boolean } = {}) {
  const tokens: Record<TokenAccount, boolean> = { chief: false, agent: false };
  const calls: string[][] = [];
  const order: string[] = [];
  const run: HelperRun = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (o.helperCode !== undefined) return { code: o.helperCode, stdout: "", stderr: o.helperErr ?? "" };
    const a = acctOf(args);
    if (args[4] === "claude-token" && args[5] === "status") return { code: 0, stdout: tokens[a] ? "set 1700000000\n" : "none\n", stderr: "" };
    if (args[4] === "claude-token" && args[5] === "clear") { tokens[a] = false; order.push(`clear ${a}`); return { code: 0, stdout: "", stderr: "" }; }
    return { code: 1, stdout: "", stderr: "" };
  };
  const sets: { argv: string[]; line: string; input: Buffer }[] = [];
  const runIn: HelperInput = async (cmd, args, input) => {
    const a = acctOf(args);
    sets.push({ argv: [cmd, ...args], line: input.toString(), input });
    order.push(`set ${a}`);
    tokens[a] = true;
    return { code: 0, stdout: "", stderr: "" };
  };
  const execs: { argv: string[]; dir: string | undefined }[] = [];
  let atLogout: (() => void) | null = null;
  const exec = ((bin: string, args: string[], opts: { env?: Record<string, string> }, cb: (e: Error | null, out: string, err: string) => void) => {
    execs.push({ argv: [bin, ...args], dir: opts.env?.CLAUDE_CONFIG_DIR });
    const sub = args[args.length - 1];
    if (sub === "logout") { order.push(`logout ${acctOf(args)}`); atLogout?.(); }
    if (sub === "status") order.push("who");
    const out = o.statusOut ?? JSON.stringify({ loggedIn: true, email: EMAIL, orgName: "Marker Org" });
    setImmediate(() => cb(sub === "status" && o.statusFails ? new Error("exit 1") : null, sub === "status" ? out : "", ""));
    return {} as ChildProcess;
  }) as unknown as typeof execFile;
  return { tokens, calls, order, run, sets, runIn, execs, exec, onLogout: (fn: () => void) => { atLogout = fn; } };
}

type F = ReturnType<typeof fakes>;

async function boot(f: F, over: Partial<OneSignInBootDeps> = {}) {
  const chief = statusReader();
  const agent = statusReader();
  const lines: string[] = [];
  const hub = new EventHub();
  const w = await bootOneSignIn({
    env: SWITCH, dataDir, pairing: true, helper: { configured: true, probeFailed: false },
    agentExec: agentX, chiefExec: chiefX, agentAuth, chiefAuth,
    agentStatus: agent.r, chiefStatus: chief.r, store, hub,
    run: f.run, runIn: f.runIn, exec: f.exec, rootClaudeVersion: async () => "2.1.332",
    mint: { bin: "/bin/sh", env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" }, log: () => {}, ptySpawn: fakePty(), enterMs: 5 },
    log: (s) => lines.push(s),
    ...over,
  });
  return { w, chief, agent, lines, hub };
}

// The terminal of `claude setup-token`: the link, then the token after the code.
class FakeTerm {
  private data: ((d: Buffer) => void)[] = [];
  private exits: ((e: { exitCode: number }) => void)[] = [];
  private ended = false;
  private typed = "";
  constructor() { setImmediate(() => this.send(`Use the url below to sign in:\r\n${LINK}\r\n`, "Paste code here if prompted > ")); }
  onData = (cb: (d: Buffer) => void) => { this.data.push(cb); return { dispose: () => {} }; };
  onExit = (cb: (e: { exitCode: number }) => void) => { this.exits.push(cb); return { dispose: () => {} }; };
  // As the real command: an Enter counts only as a write of its own.
  write(d: string | Buffer): void {
    if (String(d) !== "\r") { this.typed += String(d).replace(/\r/g, ""); return; }
    const c = this.typed;
    this.typed = "";
    if (!c) return;
    this.send(`${c}\r\n`, `\r\n${MARKER}\r\n`, "Store this token securely.\r\n");
    this.exit(0);
  }
  kill(): void { this.exit(143); }
  send(...parts: string[]): void {
    setImmediate(() => { for (const p of parts) if (!this.ended) for (const cb of this.data) cb(Buffer.from(p)); });
  }
  exit(code: number): void {
    setImmediate(() => { if (this.ended) return; this.ended = true; for (const cb of this.exits) cb({ exitCode: code }); });
  }
}
const fakePty = () => (() => new FakeTerm() as unknown as pty.IPty) as unknown as typeof pty.spawn;
const tick = () => new Promise((r) => setTimeout(r, 10));

describe("one sign-in wiring: off is today's boot", () => {
  it("switch unset: today's deps as they came in, no helper call, no line", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const f = fakes();
    const { w, lines, chief, agent } = await boot(f, { env: {} });
    const today = async () => true;
    const waits = (id: string) => id === "x";
    const issue = async () => false;
    expect(w.chiefSignedIn(today)).toBe(today);
    expect(w.waitsForLogin(waits)).toBe(waits);
    expect(w.workerHold(issue)).toBe(issue);
    expect(w.workerHold(undefined)).toBeUndefined();
    expect(Object.keys(w.agentApi)).toEqual([]);
    expect(Object.keys(w.setup)).toEqual([]);
    expect(Object.keys(w.exit({ start: async () => {} }))).toEqual([]);
    expect([w.available, w.why, w.hold]).toEqual([false, "switch off", null]);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(f.calls).toEqual([]);
    expect(lines).toEqual([]);
    setOneSignIn({ available: true, active: true });
    expect([chief.s.forgets, agent.s.forgets]).toEqual([0, 0]);
  });

  it("switch unset with a failed helper probe and a record: still today's, no call, no line", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const f = fakes();
    const sleeps: number[] = [];
    const { w, lines } = await boot(f, {
      env: {}, helper: { configured: true, probeFailed: true }, chiefExec: undefined, chiefAuth: null, chiefStatus: null,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect([w.available, w.why]).toEqual([false, "switch off"]);
    expect(Object.keys(w.agentApi)).toEqual([]);
    expect([f.calls, lines, sleeps]).toEqual([[], [], []]);
  });

  it("an old helper: off, with one line that says why", async () => {
    const f = fakes({ helperCode: 2, helperErr: "unknown verb: claude-token\n" });
    const { w, lines } = await boot(f);
    expect(w.why).toBe("helper has no claude-token");
    expect(lines).toEqual(["[sign-in] one Claude sign-in not available: helper has no claude-token; two sign-ins as today"]);
    expect(Object.keys(w.agentApi)).toEqual([]);
    expect(oneSignInMode().available).toBe(false);
  });

  it("no pairing (chief off): never available, no helper call (R17)", async () => {
    const f = fakes();
    const { w, lines } = await boot(f, { pairing: false });
    expect(w.why).toBe("no pairing");
    expect(f.calls).toEqual([]);
    expect(lines).toEqual(["[sign-in] one Claude sign-in not available: no pairing; two sign-ins as today"]);
  });

  it("no Claude folder of an account: off", async () => {
    const { w } = await boot(fakes(), { agentAuth: null });
    expect(w.why).toBe("no Claude folder of an account");
    expect(Object.keys(w.setup)).toEqual([]);
  });
});

describe("one sign-in wiring: boot", () => {
  it("the sweep removes old mint folders before listen, also with the switch off", async () => {
    await mkdir(join(dataDir, "mint-0123456789abcdef"), { recursive: true });
    await writeFile(join(dataDir, "mint-0123456789abcdef", "x"), "y");
    await mkdir(join(dataDir, "keep"), { recursive: true });
    await mkdir(join(dataDir, "mint-notes"), { recursive: true });
    const { lines } = await boot(fakes(), { env: {} });
    expect(existsSync(join(dataDir, "mint-0123456789abcdef"))).toBe(false);
    expect(existsSync(join(dataDir, "keep"))).toBe(true);
    expect(existsSync(join(dataDir, "mint-notes"))).toBe(true);
    expect(lines).toEqual(["[sign-in] removed 1 old sign-in folder(s)"]);
  });

  it("available: the gate after the probe, one line; a mint record makes it active", async () => {
    const f = fakes();
    const first = await boot(f);
    expect(first.lines).toEqual(["[sign-in] one Claude sign-in for your lead and your helpers: available"]);
    expect(oneSignInMode()).toEqual({ available: true, active: false });
    first.w.stop();
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const second = await boot(f);
    expect(second.lines).toEqual(["[sign-in] one Claude sign-in for your lead and your helpers: available, signed in"]);
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    second.w.stop();
  });

  it("a mint start re-reads the gate", async () => {
    const f = fakes();
    const version = vi.fn(async () => "2.1.332");
    const { w, lines } = await boot(f, { rootClaudeVersion: version });
    const gate = w.agentApi.oneSignIn!.gate!;
    const statusCalls = () => f.calls.filter((c) => c[5] === "claude-token" && c[6] === "status").length;
    expect([statusCalls(), version.mock.calls.length]).toEqual([2, 1]);
    // The same probe as at boot: the helper of both accounts and the root Claude, each time.
    expect(await gate()).toBe("ok");
    expect(await gate()).toBe("ok");
    expect([statusCalls(), version.mock.calls.length]).toEqual([6, 3]);
    expect(oneSignInMode()).toEqual({ available: true, active: false });
    expect(lines).toHaveLength(1);
    w.stop();
  });

  it("gate before a mint with a record: not known keeps the mode; a definite no turns it off with one line (R28)", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const o: { helperCode?: number } = {};
    const f = fakes(o);
    let v: string | null = "2.1.332";
    const { w, lines, agent, chief } = await boot(f, { rootClaudeVersion: async () => v });
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    lines.length = 0;
    const gate = w.agentApi.oneSignIn!.gate!;
    // NOT KNOWN: a helper that fails, a root Claude that gives no version. The mode stays.
    o.helperCode = 1;
    expect(await gate()).toBe("unknown");
    o.helperCode = undefined;
    v = null;
    expect(await gate()).toBe("unknown");
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    expect([agent.s.forgets, chief.s.forgets]).toEqual([0, 0]);
    expect(lines).toEqual([
      "[sign-in] one Claude sign-in not checked: claude-token status failed; the start is refused",
      "[sign-in] one Claude sign-in not checked: root Claude not found; the start is refused",
    ]);
    lines.length = 0;
    // DEFINITE (the root Claude is too old): two starts at the same time, both "gone", one line.
    v = "2.1.300";
    expect(await Promise.all([gate(), gate()])).toEqual(["gone", "gone"]);
    // The mode is off: every getter gives today's answer from now on, and the kept reads are dropped.
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(lines).toEqual(["[sign-in] one Claude sign-in not available: root Claude below 2.1.332; two sign-ins as today"]);
    expect([agent.s.forgets, chief.s.forgets]).toEqual([1, 1]);
    const today = vi.fn(async () => false);
    expect(await w.chiefSignedIn(today)()).toBe(false);
    expect(today).toHaveBeenCalledTimes(1);
    w.stop();
  });

  // R28 at boot: a short failure with a mint record is tried again; it never turns the mode off.
  const flaky = (f: F, fails: number) => {
    let n = 0;
    const run: HelperRun = async (cmd, args) => (args[4] === "claude-token" && args[5] === "status" && n++ < fails
      ? { code: 1, stdout: "", stderr: "sudo: a password is required\n" }
      : f.run(cmd, args));
    return { run, tries: () => n };
  };

  it("boot with a record: not known twice, then set → active", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const f = fakes();
    const r = flaky(f, 2);
    const waits: number[] = [];
    const { w, lines } = await boot(f, { run: r.run, sleep: async (ms) => { waits.push(ms); } });
    // Three tries, 2 s apart: two that fail on the chief's status, then both accounts answer.
    expect(waits).toEqual([2000, 2000]);
    expect(r.tries()).toBe(4);
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    expect(w.available).toBe(true);
    expect(lines).toEqual(["[sign-in] one Claude sign-in for your lead and your helpers: available, signed in"]);
    w.stop();
  });

  it("boot with a record: not known 3 times → active with one log line", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const f = fakes();
    const r = flaky(f, 99);
    const waits: number[] = [];
    const { w, lines } = await boot(f, { run: r.run, sleep: async (ms) => { waits.push(ms); } });
    expect(waits).toEqual([2000, 2000]);
    expect(r.tries()).toBe(3);
    // Still available, so active by the record: the wiring is on, and nothing takes today's flow.
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    expect([w.available, w.why]).toEqual([true, null]);
    expect(w.agentApi.oneSignIn).toBeDefined();
    expect(lines).toEqual(["[sign-in] one Claude sign-in for your lead and your helpers: available, signed in (not checked: claude-token status failed)"]);
    w.stop();
  });

  it("boot with no record: not known → not available", async () => {
    const f = fakes();
    const r = flaky(f, 99);
    const waits: number[] = [];
    const { w, lines } = await boot(f, { run: r.run, sleep: async (ms) => { waits.push(ms); } });
    // One try only, as today.
    expect(waits).toEqual([]);
    expect(r.tries()).toBe(1);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect([w.available, w.why]).toEqual([false, "claude-token status failed"]);
    expect(lines).toEqual(["[sign-in] one Claude sign-in not available: claude-token status failed; two sign-ins as today"]);
  });

  it("boot with a record: a definite no → not available at once, no try again", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const waits: number[] = [];
    const f = fakes({ helperCode: 2, helperErr: "unknown verb: claude-token\n" });
    const { w, lines } = await boot(f, { sleep: async (ms) => { waits.push(ms); } });
    expect(waits).toEqual([]);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(w.why).toBe("helper has no claude-token");
    expect(lines).toEqual(["[sign-in] one Claude sign-in not available: helper has no claude-token; two sign-ins as today"]);
  });

  it("the mode goes into the record (R33): a definite old helper writes off, available takes it out", async () => {
    const file = mintRecordFile(dataDir);
    const REC = { mintedAt: 1, setOn: { chief: true, agent: true } };
    const raw = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    await writeMintRecord(file, REC);
    const old = await boot(fakes({ helperCode: 2, helperErr: "unknown verb: claude-token\n" }));
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(raw()).toEqual({ ...REC, off: "old-helper" });
    old.w.stop();
    // The helper is new again: available, active, and `off` is gone.
    const f = fakes();
    let v = "2.1.332";
    const now = await boot(f, { rootClaudeVersion: async () => v });
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    expect(raw()).toEqual(REC);
    // A re-check that turns the mode off (a root Claude that is too old): `off` again.
    v = "2.1.300";
    expect(await now.w.agentApi.oneSignIn!.gate!()).toBe("gone");
    expect(raw()).toEqual({ ...REC, off: "old-claude" });
    now.w.stop();
    // The switch off, and a failed boot probe (R30): `off` too, with their own word.
    await boot(fakes(), { env: {} });
    expect(raw()).toEqual({ ...REC, off: "switch" });
    await boot(fakes(), { ...{ helper: { configured: true, probeFailed: true }, chiefExec: undefined, chiefAuth: null, chiefStatus: null }, sleep: async () => {} });
    expect(raw()).toEqual({ ...REC, off: "not-checked" });
    // No record: nothing is written.
    await rm(file);
    await boot(fakes({ helperCode: 2, helperErr: "unknown verb: claude-token\n" }));
    expect(existsSync(file)).toBe(false);
  });

  // R30: an exec object or a Claude folder that is missing because a boot probe FAILED is not
  // known; only the config makes it DEFINITE.
  const chiefProbeFailed: Partial<OneSignInBootDeps> = {
    helper: { configured: true, probeFailed: true }, chiefExec: undefined, chiefAuth: null, chiefStatus: null,
  };

  it("boot with a record: the chief probe failed → not available, one 'helper probe failed' line, the start is refused", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const f = fakes();
    const sleeps: number[] = [];
    const { w, lines } = await boot(f, { ...chiefProbeFailed, sleep: async (ms) => { sleeps.push(ms); } });
    expect([w.available, w.why]).toEqual([false, "helper probe failed"]);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(lines).toEqual(["[sign-in] one Claude sign-in not available: helper probe failed; a sign-in is refused until a boot checks it"]);
    // No helper call and no try again: the probe runs at boot only.
    expect([f.calls, sleeps]).toEqual([[], []]);
    // The API gets only the refusal (api.ts answers 503), no mint; the rest is today's.
    expect(w.agentApi).toEqual({ oneSignInNotChecked: true });
    expect(Object.keys(w.setup)).toEqual([]);
    const today = async () => true;
    expect(w.chiefSignedIn(today)).toBe(today);
    // The agents' probe failed too (no exec of either account): the same.
    const both = await boot(fakes(), { ...chiefProbeFailed, agentExec: undefined, agentAuth: null, agentStatus: null });
    expect([both.w.why, both.w.agentApi]).toEqual(["helper probe failed", { oneSignInNotChecked: true }]);
  });

  it("boot with no record: the probe failed → not available, today's deps", async () => {
    const f = fakes();
    const { w, lines } = await boot(f, chiefProbeFailed);
    expect([w.available, w.why]).toEqual([false, "helper probe failed"]);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(Object.keys(w.agentApi)).toEqual([]);
    expect(f.calls).toEqual([]);
    expect(lines).toEqual(["[sign-in] one Claude sign-in not available: helper probe failed; two sign-ins as today"]);
  });

  it("no helper configured, or no second account by the config → DEFINITE: today's deps even with a record", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: 1, setOn: { chief: true, agent: true } });
    const sleeps: number[] = [];
    const sleep = async (ms: number) => { sleeps.push(ms); };
    const none = await boot(fakes(), {
      helper: { configured: false, probeFailed: false }, agentExec: undefined, chiefExec: undefined,
      agentAuth: null, chiefAuth: null, agentStatus: null, chiefStatus: null, sleep,
    });
    expect([none.w.why, none.w.agentApi, none.lines]).toEqual(["no helper set up", {}, ["[sign-in] one Claude sign-in not available: no helper set up; two sign-ins as today"]]);
    // The helper is set up and its probe passed; the second account is not asked for.
    const f = fakes();
    const noChief = await boot(f, { chiefExec: undefined, chiefAuth: null, chiefStatus: null, sleep });
    expect([noChief.w.why, noChief.w.agentApi]).toEqual(["no chief account", {}]);
    expect([f.calls, sleeps]).toEqual([[], []]);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
  });

  it("a mode change forgets both status readers and the kept tokens, once per change; none after stop (note 3)", async () => {
    const f = fakes();
    const { w, chief, agent } = await boot(f);
    expect([chief.s.forgets, agent.s.forgets]).toEqual([0, 0]);
    setOneSignIn({ available: true, active: true });
    f.tokens.chief = false;
    expect(await w.hold!.tokenSet("chief")).toBe(false);
    f.tokens.chief = true;
    setOneSignIn({ available: true, active: true });
    expect([chief.s.forgets, agent.s.forgets]).toEqual([1, 1]);
    expect(await w.hold!.tokenSet("chief")).toBe(false);   // kept: no change, no forget
    setOneSignIn({ available: true, active: false });
    expect([chief.s.forgets, agent.s.forgets]).toEqual([2, 2]);
    expect(await w.hold!.tokenSet("chief")).toBe(true);    // dropped with the change
    w.stop();
    setOneSignIn({ available: true, active: true });
    expect([chief.s.forgets, agent.s.forgets]).toEqual([2, 2]);
  });
});

// The helper runs through sudo: sudo relays SIGTERM to it, never SIGKILL (widgets/runner.ts). A
// timed-out call ends with SIGTERM, as execHelper (terminal.ts) does, so the helper ends too.
describe("one sign-in wiring: execHelperInput at its limit", () => {
  it("a call past its limit gets SIGTERM, and the result is not a success", async () => {
    const script = join(base, "slow-helper");
    const got = join(base, "got-signal");
    await writeFile(script, `#!/bin/sh\ntrap 'echo TERM > "$1"; exit 143' TERM\nwhile :; do /bin/sleep 0.05; done\n`, { mode: 0o755 });
    const r = await execHelperInput(300)(script, [got], Buffer.from("line\n"));
    expect(r.code).not.toBe(0);
    expect(existsSync(got) ? readFileSync(got, "utf8").trim() : "no signal seen").toBe("TERM");
  });
});

describe("one sign-in wiring: the mint's helper calls", () => {
  it("set on stdin chief first, who as chief by token, release before the logouts, which a launch does not need", async () => {
    const f = fakes();
    const { w } = await boot(f);
    const api = w.agentApi.oneSignIn!;
    expect(api.file).toBe(mintRecordFile(dataDir));
    await rec(W);
    const seen: { active: boolean; verb: string }[] = [];
    f.onLogout(() => {
      const r = { id: W, worktree: "/w", cwd: "/w" } as AgentRecord;
      seen.push({ active: oneSignInMode().active, verb: helperLaunchOf(r, "terminal", "/usr/local/bin/claude", ["--resume=0b1c2d3e-1111-4222-8333-123456789abc"]).verb });
    });
    const one = oneSignIn(api, () => { f.order.push("release"); }, () => {});
    expect(await one.mint.start("default")).toMatchObject({ state: "waiting", url: LINK });
    expect(one.mint.submit(CODE)).toMatchObject({ state: "checking" });
    for (let i = 0; i < 200 && one.mint.state().state !== "done"; i++) await tick();
    expect(one.mint.state().state).toBe("done");
    for (let i = 0; i < 100 && !f.order.includes("logout agent"); i++) await tick();
    // Note 7: the order and the shapes; note 8: release after the record, before logoutOld.
    expect(f.order).toEqual(["set chief", "set agent", "who", "release", "logout chief", "logout agent"]);
    expect(f.sets.map((s) => s.argv)).toEqual([
      ["/usr/bin/sudo", "-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "claude-token", "set"],
      ["/usr/bin/sudo", "-n", "-u", "#1002", "/usr/local/bin/choibot-agent-exec", "claude-token", "set"],
    ]);
    expect(f.sets.every((s) => s.line === `${MARKER}\n`)).toBe(true);
    expect(f.sets.every((s) => s.input.every((b) => b === 0))).toBe(true);   // the line is wiped
    expect(f.execs[0]).toEqual({ argv: ["/usr/bin/sudo", "-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "claude-auth", "--token", "status"], dir: "/home/chief/.claude" });
    expect(f.execs.slice(1)).toEqual([
      { argv: ["/usr/bin/sudo", "-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "claude-auth", "logout"], dir: "/home/chief/.claude" },
      { argv: ["/usr/bin/sudo", "-n", "-u", "#1002", "/usr/local/bin/choibot-agent-exec", "claude-auth", "logout"], dir: "/home/agent/.claude" },
    ]);
    expect(seen).toEqual([{ active: true, verb: "spawn-claude" }, { active: true, verb: "spawn-claude" }]);
    expect((await one.row(true, 0)).email).toBe(EMAIL);
    w.stop();
  });

  it("the sign-out clears the token on both accounts through the helper", async () => {
    const f = fakes();
    const { w } = await boot(f);
    f.tokens.chief = true; f.tokens.agent = true;
    expect(await w.agentApi.oneSignIn!.clear()).toEqual({ chief: true, agent: true });
    expect(f.order).toEqual(["clear chief", "clear agent"]);
    expect(f.calls.slice(-2).map((c) => c.slice(2, 7).join(" "))).toEqual(["-u #1001 /usr/local/bin/choibot-agent-exec claude-token clear", "-u #1002 /usr/local/bin/choibot-agent-exec claude-token clear"]);
    w.stop();
  });

  it("who says loggedIn false: both tokens cleared, no record, no release, no logout, failed not-read", async () => {
    const f = fakes({ statusOut: JSON.stringify({ loggedIn: false }), statusFails: true });
    const { w } = await boot(f);
    const api = w.agentApi.oneSignIn!;
    const lines: string[] = [];
    const one = oneSignIn(api, () => { f.order.push("release"); }, (s) => lines.push(s));
    await one.mint.start("default");
    one.mint.submit(CODE);
    for (let i = 0; i < 200 && one.mint.state().state !== "failed" && one.mint.state().state !== "done"; i++) await tick();
    expect(one.mint.state()).toEqual({ state: "failed", account: "default", reason: "not-read", one: true });
    await tick();
    expect(f.order).toEqual(["set chief", "set agent", "who", "clear chief", "clear agent"]);
    expect(f.tokens).toEqual({ chief: false, agent: false });
    expect(existsSync(api.file)).toBe(false);
    expect(oneSignInMode()).toEqual({ available: true, active: false });
    expect(f.execs.filter((e) => e.argv.at(-1) === "logout")).toEqual([]);
    expect(lines).toEqual([]);
    expect((await one.row(true, 0)).email).toBeNull();
    w.stop();
  });

  it("who gives no answer (an error, no JSON): done with no e-mail, as before", async () => {
    const f = fakes({ statusOut: "", statusFails: true });
    const { w } = await boot(f);
    const one = oneSignIn(w.agentApi.oneSignIn!, () => { f.order.push("release"); }, () => {});
    await one.mint.start("default");
    one.mint.submit(CODE);
    for (let i = 0; i < 200 && one.mint.state().state !== "done" && one.mint.state().state !== "failed"; i++) await tick();
    expect(one.mint.state()).toEqual({ state: "done", account: "default", email: null, org: null, plan: null, one: true });
    for (let i = 0; i < 100 && !f.order.includes("logout agent"); i++) await tick();
    expect(f.order).toEqual(["set chief", "set agent", "who", "release", "logout chief", "logout agent"]);
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    w.stop();
  });

  it("a mint forgets the kept token (note 9)", async () => {
    const f = fakes();
    const { w } = await boot(f);
    expect(await w.hold!.tokenSet("chief")).toBe(false);
    const one = oneSignIn(w.agentApi.oneSignIn!, () => {}, () => {});
    await one.mint.start("default");
    one.mint.submit(CODE);
    for (let i = 0; i < 200 && one.mint.state().state !== "done"; i++) await tick();
    expect(await w.hold!.tokenSet("chief")).toBe(true);
    w.stop();
  });
});

describe("one sign-in wiring: the holds", () => {
  it("ChiefWait.signedIn reads the chief token while active, not the status (note 11)", async () => {
    const f = fakes();
    const { w, chief } = await boot(f);
    const today = vi.fn(async () => (await chief.r.read()).loggedIn);
    const signedIn = w.chiefSignedIn(today);
    expect(await signedIn()).toBe(false);
    expect(today).toHaveBeenCalledTimes(1);     // available, not active: today's read
    setOneSignIn({ available: true, active: true });
    f.tokens.chief = true;
    expect(await signedIn()).toBe(true);
    expect(today).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it("a real ChiefWait: a lead waits with no token; the token ends the wait and an R7 hold (notes 11, 13)", async () => {
    const f = fakes();
    const { w } = await boot(f);
    setOneSignIn({ available: true, active: true });
    const lines: string[] = [];
    const cw = new ChiefWait({ signedIn: w.chiefSignedIn(async () => true), log: (s) => lines.push(s) });
    expect(await cw.mayStart("lead-console")).toBe(false);
    expect(cw.waitsFor("lead-console")).toBe(true);
    f.tokens.chief = true;
    w.hold!.forget();
    expect(await cw.mayStart("lead-console")).toBe(true);
    expect(cw.waitsFor("lead-console")).toBe(false);
    cw.hold("lead-console");
    expect(cw.waitsFor("lead-console")).toBe(true);
    expect(await cw.mayStart("lead-console")).toBe(true);
    expect(cw.waitsFor("lead-console")).toBe(false);
    expect(lines).toHaveLength(1);
    w.stop();
  });

  it("a new worker of the issues waits on a known missing token of the workers' account while active (R14)", async () => {
    const f = fakes();
    const { w } = await boot(f);
    const today = vi.fn(async () => false);
    const hold = w.workerHold(today)!;
    expect(await hold()).toBe(false);
    expect(today).toHaveBeenCalledTimes(1);
    setOneSignIn({ available: true, active: true });
    expect(await hold()).toBe(true);
    f.tokens.agent = true;
    w.hold!.forget();
    expect(await hold()).toBe(false);
    expect(today).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it("the exit handler: claude(id) is sync, from the records and their events (note 10)", async () => {
    await rec(W);
    await rec("22222222-2222-4222-8222-222222222222", { runtime: "codex" } as Partial<AgentRecord>);
    const { w, hub } = await boot(fakes());
    const x = w.exit({ start: async () => {} }).noSignIn!;
    expect(x.claude(W)).toBe(true);
    expect(x.claude("22222222-2222-4222-8222-222222222222")).toBe(false);
    // Not known yet and no record: a read, which says no (today's exit).
    await expect(x.claude("lead-new")).resolves.toBe(false);
    await rec("lead-new");
    hub.emitEvent({ type: "agent-status", agentId: "lead-new", status: "running" });
    await tick();
    expect(x.claude("lead-new")).toBe(true);
    await rec("lead-back", { runtime: "codex" } as Partial<AgentRecord>);
    hub.emitEvent({ type: "agent-reopened", agentId: "lead-back" });
    await tick();
    expect(x.claude("lead-back")).toBe(false);
    setOneSignIn({ available: true, active: true });
    expect(x.active()).toBe(true);
    w.stop();
  });

  it("a new Claude agent that exits 78 before its status load goes into the hold", async () => {
    const f = fakes();
    const { w, hub } = await boot(f);
    setOneSignIn({ available: true, active: true });
    const holds: string[] = [];
    const n = w.exit({ start: async () => {} }).noSignIn!;
    const events: ConsoleEvent[] = [];
    hub.subscribe((e) => { events.push(e); });
    const exit = agentExitHandler({
      services: () => ({ handleExit: () => false }), store, hub, relaunching: new Set(),
      noSignIn: { ...n, onHold: (id) => { holds.push(id); n.onHold(id); } },
    });
    // A brand-new worker and a new lead: the record is there, the status load has not run.
    await rec(W);
    await rec("lead-fresh");
    const NEW_CODEX = "33333333-3333-4333-8333-333333333333";
    await rec(NEW_CODEX, { runtime: "codex" } as Partial<AgentRecord>);
    exit(W, 78, false);
    exit("lead-fresh", 78, false);
    exit(NEW_CODEX, 78, false);
    for (let i = 0; i < 50 && events.length < 3; i++) await tick();
    expect(events).toEqual(expect.arrayContaining([
      { type: "agent-status", agentId: W, status: "done", quiet: true },
      { type: "agent-status", agentId: "lead-fresh", status: "done", quiet: true },
      { type: "agent-status", agentId: NEW_CODEX, status: "error" },
    ]));
    expect(holds.sort()).toEqual(["lead-fresh", W].sort());
    await tick();
    expect((await store.load(W))?.waitsLogin).toEqual({ until: null, prompt: "", signin: true });
    expect((await store.load("lead-fresh"))?.status).toBe("done");
    expect((await store.load(NEW_CODEX))?.status).toBe("error");
    // Now known: the next exit of the worker is a sync answer.
    expect(n.claude(W)).toBe(true);
    w.stop();
  });

  it("exit 78 of a lead: a removed lead never starts; a lead with the token starts by its ensure (notes 12, 15, 16)", async () => {
    const f = fakes();
    const { w } = await boot(f);
    setOneSignIn({ available: true, active: true });
    f.tokens.chief = true;
    await rec("lead-gone", { removedAt: 5 } as Partial<AgentRecord>);
    await rec("lead-ok");
    const started: string[] = [];
    const cw = new ChiefWait({ signedIn: w.chiefSignedIn(async () => true), log: () => {} });
    const ensured: string[] = [];
    const s: WaitedStarts = {
      master: async () => { ensured.push("master"); }, masterKnown: async () => true, coordinatorKnown: async () => true,
      lead: async (area) => { ensured.push(`lead ${area}`); }, leadGone: (id) => leadGone((x) => store.load(x), id),
    };
    const x = w.exit({ chiefWait: cw, start: async (id) => { started.push(id); await startHeldOne(id, s); } }).noSignIn!;
    x.onHold("lead-gone");
    x.onHold("lead-ok");
    for (let i = 0; i < 50 && started.length < 1; i++) await tick();
    await tick();
    expect(started).toEqual(["lead-ok"]);
    expect(ensured).toEqual(["lead ok"]);
    w.stop();
  });

  it("startHeldOne: each id through its own ensure; a gone lead gets none", async () => {
    const got: string[] = [];
    const s: WaitedStarts = {
      master: async () => { got.push("master"); }, masterKnown: async () => true,
      coordinator: async () => { got.push("coordinator"); }, coordinatorKnown: async () => true,
      lead: async (area) => { got.push(`lead ${area}`); }, leadGone: async (id) => id === "lead-gone",
    };
    for (const id of ["fleet-master", "coordinator", "lead-console", "lead-gone", W]) await startHeldOne(id, s);
    expect(got).toEqual(["master", "coordinator", "lead console"]);
  });
});

describe("one sign-in wiring: Set-up and the lead card", () => {
  it("Set-up gets the mode, the hold and a chief status that is never null (note 18)", async () => {
    const { w, chief } = await boot(fakes());
    const p = w.setup.oneSignIn!;
    expect(p.active()).toBe(false);
    setOneSignIn({ available: true, active: true });
    expect(p.active()).toBe(true);
    expect(p.hold).toBe(w.hold);
    expect(await p.chiefStatus()).toEqual({ loggedIn: false, email: null, plan: null });
    expect(chief.s.reads).toBe(1);
    w.stop();
  });

  // Ruling (progress.md, note 17): while active, waitsForLogin reads ClaudeHold for every agent,
  // the chief-account lead too; the sign-in of ChiefWait is not asked. Today's flags (a ChiefWait
  // wait, the R7 hold too, and a sign-out's hold) are sync peeks, and they still count.
  it("while active a lead with no chief token waits for the one sign-in, and ChiefWait is not asked (note 17)", async () => {
    const f = fakes();
    const { w } = await boot(f);
    const asked = vi.fn(async () => true);
    const cw = new ChiefWait({ signedIn: asked, log: () => {} });
    const today = vi.fn((id: string) => cw.waitsFor(id) || id === "lead-held");
    const waits = w.waitsForLogin(today);
    expect(waits("lead-console")).toBe(false);           // available, not active: today's
    expect(today).toHaveBeenCalledTimes(1);
    setOneSignIn({ available: true, active: true });
    expect(await w.hold!.tokenSet("chief")).toBe(false);
    expect(waits("lead-console")).toBe(true);
    expect(waits("lead-held")).toBe(true);               // a sign-out's hold
    expect(waits(W)).toBe(false);                        // the workers' account: no answer yet
    expect(await w.hold!.tokenSet("agent")).toBe(false);
    expect(waits(W)).toBe(true);
    f.tokens.chief = true;
    w.hold!.forget();
    await w.hold!.tokenSet("chief");
    expect(waits("lead-console")).toBe(false);
    expect(asked).not.toHaveBeenCalled();
    expect(waitCardLine("Your lead")).toBe("Your lead starts by itself after your Claude sign-in.");
    w.stop();
  });

  it("active: a lead in the R7 hold shows as waiting", async () => {
    const f = fakes();
    const { w } = await boot(f);
    setOneSignIn({ available: true, active: true });
    f.tokens.chief = true;
    await rec("lead-console");
    const asked = vi.fn(async () => true);
    const cw = new ChiefWait({ signedIn: asked, log: () => {} });
    const waits = w.waitsForLogin((id) => cw.waitsFor(id));
    expect(await w.hold!.tokenSet("chief")).toBe(true);
    expect(waits("lead-console")).toBe(false);
    // Two exits 78 within a minute: the first starts the lead, the second is the R7 hold.
    const started: string[] = [];
    const n = w.exit({ chiefWait: cw, start: async (id) => { started.push(id); } }).noSignIn!;
    n.onHold("lead-console");
    for (let i = 0; i < 50 && started.length < 1; i++) await tick();
    expect(started).toEqual(["lead-console"]);
    n.onHold("lead-console");
    for (let i = 0; i < 50 && !cw.waitsFor("lead-console"); i++) await tick();
    expect(cw.waitsFor("lead-console")).toBe(true);
    await w.hold!.tokenSet("chief");
    expect(waits("lead-console")).toBe(true);            // the token is there, the lead is held
    expect(started).toEqual(["lead-console"]);
    w.stop();
  });
});

describe("one sign-in wiring: the cron runner", () => {
  // Note 4 (R20): the runner reads the switch from its own env. Its unit reads the same settings
  // file as the console's unit, and sets nothing of the switch itself.
  it("the cron unit reads the console's settings file, so it carries CLAUDE_ONE_SIGN_IN", () => {
    const repo = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
    const spec = { name: "brief", schedule: "*-*-* 08:00:00", prompt: "p", timeoutMinutes: 30, notify: "always", enabled: true, createdAt: 1 } as CronJobSpec;
    const { service } = renderCronUnits(repo, spec, { REPO_DIR: repo, SETTINGS_FILE: `${repo}/.env`, NODE_BIN: "/n/node", PATH: "/n", CRON_DATA_DIR: "/d" });
    expect(service).toContain(`EnvironmentFile=${repo}/.env`);
    expect(service).not.toContain("CLAUDE_ONE_SIGN_IN");
    const console = readFileSync(join(repo, "deploy", "choibot.service"), "utf8");
    expect(console).toContain("EnvironmentFile={{SETTINGS_FILE}}");
    for (const f of ["bin/lib/cron.ts", "bin/lib/steps.ts"]) expect(readFileSync(join(repo, f), "utf8")).toContain("SETTINGS_FILE: settingsFile(");
    expect(readFileSync(join(repo, "bin/lib/cron-login.mjs"), "utf8")).toContain('import { oneSignInOn } from "../../server/agents/switches.mjs"');
    expect(readFileSync(join(repo, "bin/cron-runner.mjs"), "utf8")).toContain("strongLogin(process.env)");
  });
});

describe("one sign-in wiring: a helper reattach", () => {
  it("the sign line means 78 only for a Claude agent while the one sign-in is active", async () => {
    const recs: Record<string, AgentRecord | null> = {
      w1: { id: "w1" } as AgentRecord, w2: { id: "w2", runtime: "claude" } as AgentRecord,
      cx: { id: "cx", runtime: "codex" } as AgentRecord, gone: null,
    };
    const check = reattachSignCheck({ load: async (id: string) => { if (id === "bad") throw new Error("a torn file"); return recs[id] ?? null; } });
    const all = async () => Promise.all(["w1", "w2", "cx", "gone", "bad"].map((id) => check(id)));
    // Off (and available but not active): never, also for a Claude agent.
    for (const mode of [{ available: false, active: false }, { available: true, active: false }]) {
      setOneSignIn(mode);
      expect(await all()).toEqual([false, false, false, false, false]);
    }
    setOneSignIn({ available: true, active: true });
    expect(await all()).toEqual([true, true, false, false, false]);
  });
});
