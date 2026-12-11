// server/agents/onesignin-api.test.ts — the routes of the one Claude sign-in (piece S): the login
// routes start the mint (claudemint.ts) for any account id, the list of logins has one row, the
// sign-out of that row clears the token of both accounts, and the e-mail goes to the paired user
// only. The mint runs in a fake terminal; the helper (store, clear, status) is a fake; every
// folder is a throwaway one. The token and the e-mail are made-up markers.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as pty from "node-pty";
import { makeRecoveryCtx, registerAgentApi } from "./api.js";
import { SessionStore, type AgentRecord } from "./store.js";
import { EventHub, type ConsoleEvent } from "../events.js";
import type { AccountPaths } from "./accounts.js";
import { makeGate } from "../chief/gate.js";
import { LoginHold } from "./loginhold.js";
import { mintRecordFile, oneSignInMode, readMintRecord, setOneSignIn, writeMintRecord, type MintRecord, type TokenAccount } from "./onesignin.js";
import type { RunNow } from "../cron/running.js";
import type { UsageResult } from "../usage.js";
import { QueueStore } from "../chief/queue/store.js";
import { LimitTicket } from "../chief/limit/service.js";
import { rowCanMove } from "../chief/limit/ticket.js";
import { bootOneSignIn } from "./onesignin-wiring.js";
import { oneSignIn } from "./onesignin-api.js";
import { endHeadless, initHeadless } from "./headless/wiring.js";
import { LocalTransport } from "./headless/local.js";
import { agentExitHandler } from "./exit.js";
import { resumeClosedWithPrompt } from "./closed.js";
import { resumeAgent } from "./recovery.js";
import type { HelperLaunch } from "./launch.js";

// A made-up token that says so (the public-export scan reads the "FAKE" word).
const MARKER = "sk-ant-oat01-FAKE-ONEROUTExyzONEROUTExyzONEROUTExyzONEROUTExyz_-AB";
const EMAIL = "marker-one-route@example.invalid";
const LINK = "https://claude.ai/oauth/authorize?code=true&client_id=fake&state=one-route";
const CODE = "good-code_123#state-456";
const ONE = "This server has one Claude sign-in for your lead and your helpers.";
const BUSY = "A sign-in is already open.";
const NO_PAIRING = "Pair a device first. Only a paired device can sign in to Claude.";
const NO_PAIRING_OUT = "Pair a device first. Only a paired device can sign out a Claude account.";
const YEAR = 365 * 24 * 60 * 60 * 1000;
// The clock of the mint: fixed, so the record and the end date are known.
const MINTED = Date.now();
const W = "11111111-1111-4111-8111-111111111111", W2 = "22222222-2222-4222-8222-222222222222";
const USER = { "x-choibot-user": "device-ok" };
const AGENT_PASS = { "x-choibot-agent": W, "x-choibot-agent-token": `tok-${W}` };
const LEAD = { "x-choibot-agent": "lead-console", "x-choibot-agent-token": "tok-lead-console" };
const MASTER = { "x-choibot-agent": "fleet-master", "x-choibot-agent-token": "tok-fleet-master" };

let base: string;
let paths: AccountPaths;
let store: SessionStore;
let dataDir: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "one-api-"));
  paths = { root: join(base, "accounts"), defaultDir: join(base, "claude"), defaultClaudeJson: join(base, ".claude.json") };
  await mkdir(join(paths.defaultDir, "projects"), { recursive: true });
  await writeFile(paths.defaultClaudeJson, JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: "me@example.invalid" } }));
  await mkdir(join(base, "ws"), { recursive: true });
  dataDir = join(base, "data");
  await mkdir(dataDir, { recursive: true });
  store = new SessionStore(join(base, "store"));
});
afterEach(async () => {
  setOneSignIn({ available: false, active: false });
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// What the fake terminal of `claude setup-token` does when a code is sent. Default: it echoes
// the code and prints the marker token.
type Play = { code?: (t: FakeTerm, code: string) => void };
class FakeTerm {
  private data: ((d: Buffer) => void)[] = [];
  private exits: ((e: { exitCode: number }) => void)[] = [];
  private ended = false;
  private typed = "";
  constructor(private play: Play) {
    setImmediate(() => this.send(`Use the url below to sign in:\r\n${LINK}\r\n`, "Paste code here if prompted > "));
  }
  onData = (cb: (d: Buffer) => void) => { this.data.push(cb); return { dispose: () => {} }; };
  onExit = (cb: (e: { exitCode: number }) => void) => { this.exits.push(cb); return { dispose: () => {} }; };
  // As the real command: an Enter counts only as a write of its own.
  write(d: string | Buffer): void {
    if (String(d) !== "\r") { this.typed += String(d).replace(/\r/g, ""); return; }
    const code = this.typed;
    this.typed = "";
    if (!code) return;
    (this.play.code ?? ((t: FakeTerm, c: string) => { t.send(`${c}\r\n`, `\r\n${MARKER}\r\n`, "Store this token securely.\r\n"); t.exit(0); }))(this, code);
  }
  kill(): void { this.exit(143); }
  send(...parts: string[]): void {
    setImmediate(() => { for (const p of parts) if (!this.ended) for (const cb of this.data) cb(Buffer.from(p)); });
  }
  exit(code: number): void {
    setImmediate(() => { if (this.ended) return; this.ended = true; for (const cb of this.exits) cb({ exitCode: code }); });
  }
}

// A live id ends a tick after kill(), like the real manager. `ended`: the program of the id ended
// by itself (the exit handler is called by the test).
function fakeTerminals() {
  const ids = new Set<string>();
  return {
    spawned: [] as { id: string; args: string[]; env?: Record<string, string>; helperLaunch?: HelperLaunch }[],
    killed: [] as string[],
    spawn(o: { id: string; args: string[]; env?: Record<string, string>; helperLaunch?: HelperLaunch }) { ids.add(o.id); this.spawned.push(o); },
    kill(id: string) { this.killed.push(id); setTimeout(() => ids.delete(id), 20); },
    ended(id: string) { ids.delete(id); },
    has(id: string) { return ids.has(id); },
    hasSession: async () => false,
    reattach: async () => null,
    lastInputAt() { return undefined; },
    lastOutputAt() { return undefined; },
    inputReady() { return true; },
    write() {}, resize() {}, attach() { return null; },
  };
}

const agent = (id: string, over: Partial<AgentRecord> = {}) => store.save({
  id, label: id, repo: "", worktree: join(base, "ws"), cwd: join(base, "ws"), branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...over,
} as AgentRecord);

const gate = () => makeGate({
  misconfigured: null, userAuth: "log",
  deps: { devices: { verify: async (t: string) => (t === "device-ok" ? { label: "phone" } : null) } as never, agents: store },
});

// A Claude program that must never run here: each call is written down and fails.
async function trapClaude(): Promise<{ bin: string; calls: () => string[] }> {
  const bin = join(base, "trap-claude");
  await writeFile(bin, `#!/bin/sh\necho "$*" >> "${base}/trap.log"\nexit 1\n`, { mode: 0o755 });
  return { bin, calls: () => (existsSync(join(base, "trap.log")) ? readFileSync(join(base, "trap.log"), "utf8").trim().split("\n") : []) };
}

type Opts = {
  mode?: { available: boolean; active: boolean };
  record?: MintRecord | null;
  chief?: boolean;
  one?: boolean;
  play?: Play;
  storeOk?: Partial<Record<TokenAccount, boolean>>;
  runs?: () => Promise<RunNow[]>;
  usage?: () => UsageResult;
  chiefStatus?: { read: () => Promise<{ loggedIn: boolean; email: null; plan: null }>; forget: () => void };
  gate?: () => Promise<"ok" | "gone" | "unknown">;
  // The store of an account waits for this (a mint that stores).
  storeWait?: Promise<void>;
  // More deps of the API, as the boot wiring gives them (onesignin-wiring.ts agentApi).
  extra?: Record<string, unknown>;
};

async function oneApp(o: Opts = {}) {
  const mode = o.mode ?? { available: true, active: false };
  const file = mintRecordFile(dataDir);
  if (o.record) await writeMintRecord(file, o.record);
  setOneSignIn(mode);
  const trap = await trapClaude();
  const terminals = fakeTerminals();
  const terms: FakeTerm[] = [];
  const hub = new EventHub();
  const events: ConsoleEvent[] = [];
  hub.subscribe((e) => { events.push(e); });
  // The helper: which account has a token now, and what was asked of it.
  const tokens: Record<TokenAccount, boolean> = { chief: !!o.record?.setOn.chief, agent: !!o.record?.setOn.agent };
  const helper: string[] = [];
  let forgets = 0;
  const hold = { tokenSet: async (a: TokenAccount) => tokens[a], forget: () => { forgets++; } };
  const loginHold = new LoginHold({ file: join(dataDir, "logins-held.json"), log: () => {}, canStart: async () => tokens.chief });
  const started: string[][] = [];
  const signedInNow = vi.fn(async () => {});
  const refreshed: string[] = [];
  const a = Fastify();
  const api = registerAgentApi(a, {
    terminals: terminals as never, store, hub, workspaceDir: join(base, "ws"), accounts: paths,
    defaultLoginFile: join(dataDir, "default-login.json"),
    claudeLogin: { bin: trap.bin, env: { PATH: "/usr/bin:/bin" }, log: () => {} },
    loginHold, startPersistent: async (ids) => { started.push(ids); },
    chiefWait: { waits: () => [], mayStart: async () => true, signedInNow },
    onClaudeLogin: (id) => refreshed.push(id),
    ...(o.runs ? { recurringRuns: o.runs } : {}),
    ...(o.usage ? { usage: o.usage } : {}),
    ...(o.chiefStatus ? { chiefStatus: o.chiefStatus } : {}),
    ...(o.chief === false ? {} : { chief: gate() }),
    ...(o.extra ?? {}),
    ...(o.one === false ? {} : {
      oneSignIn: {
        file, hold, ...(o.gate ? { gate: o.gate } : {}),
        clear: async () => { helper.push("clear"); tokens.chief = false; tokens.agent = false; return { chief: true, agent: true }; },
        mint: {
          enterMs: 5,
          dataDir, bin: "/bin/sh", env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" }, now: () => MINTED, log: () => {},
          ptySpawn: (() => { const t = new FakeTerm(o.play ?? {}); terms.push(t); return t as unknown as pty.IPty; }) as unknown as typeof pty.spawn,
          store: async (acct: TokenAccount) => { helper.push(`store ${acct}`); await o.storeWait; const ok = o.storeOk?.[acct] ?? true; if (ok) tokens[acct] = true; return ok; },
          who: async () => { helper.push("who"); return { loggedIn: true, email: EMAIL, org: "Marker Org" }; },
          logoutOld: async () => { helper.push("logout old"); },
        },
      },
    }),
  });
  const login = (id: string, headers: Record<string, string> = USER, payload: Record<string, unknown> = {}) =>
    a.inject({ method: "POST", url: `/api/accounts/${id}/login`, payload, headers });
  const code = (c = CODE, headers: Record<string, string> = USER) => a.inject({ method: "POST", url: "/api/accounts/login/code", payload: { code: c }, headers });
  const state = (headers: Record<string, string> = USER) => a.inject({ method: "GET", url: "/api/accounts/login", headers });
  const accountsOf = (headers: Record<string, string> = USER) => a.inject({ method: "GET", url: "/api/accounts", headers });
  // A whole mint from the page, to its end.
  const mintAll = async (id = "default") => {
    expect((await login(id)).json()).toMatchObject({ state: "waiting", one: true, url: LINK });
    expect((await code()).json()).toMatchObject({ state: "checking", one: true });
    for (let i = 0; i < 200; i++) {
      const s = (await state()).json();
      if (s.state === "done" || s.state === "failed") return s;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("the mint did not end");
  };
  return { a, api, hub, terminals, terms, events, tokens, helper, hold, forgets: () => forgets, loginHold, started, signedInNow, refreshed, trap, file, login, code, state, accountsOf, mintAll };
}

describe("one sign-in: who may use the routes", () => {
  it("routes refuse an agent pass, a lead and the fleet master", async () => {
    await agent(W);
    await agent("lead-console", { kind: "lead" });
    await agent("fleet-master", { kind: "fleet-master" });
    for (const mode of [{ available: true, active: false }, { available: true, active: true }]) {
      const x = await oneApp({ mode, record: mode.active ? { mintedAt: MINTED, setOn: { chief: true, agent: true } } : null });
      try {
        for (const headers of [AGENT_PASS, LEAD, MASTER, {}]) {
          const answers = [
            await x.state(headers),
            await x.login("default", headers),
            await x.code(CODE, headers),
            await x.a.inject({ method: "POST", url: "/api/accounts/login/cancel", payload: {}, headers }),
            await x.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {}, headers }),
          ];
          for (const r of answers) expect([r.statusCode, r.json().error], JSON.stringify(headers)).toEqual([403, "pair-required"]);
        }
        expect(x.terms).toHaveLength(0);
        expect(x.helper).toEqual([]);
      } finally { await x.a.close(); }
      await rm(mintRecordFile(dataDir), { force: true });
    }
  });

  it("with no pairing (chief off) the one sign-in has no route: 403 with the pairing sentence", async () => {
    const x = await oneApp({ chief: false });
    try {
      const answers = [
        await x.state({}),
        await x.login("default", {}),
        await x.code(CODE, {}),
        await x.a.inject({ method: "POST", url: "/api/accounts/login/cancel", payload: {} }),
      ];
      for (const r of answers) expect([r.statusCode, r.json().error]).toEqual([403, NO_PAIRING]);
      // The sign-out keeps its own sentence.
      const out = await x.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {} });
      expect([out.statusCode, out.json().error]).toEqual([403, NO_PAIRING_OUT]);
      expect(x.terms).toHaveLength(0);
      expect(x.trap.calls()).toEqual([]);
    } finally { await x.a.close(); }
  });
});

describe("one sign-in: the mint from the login routes", () => {
  it("with one sign-in available every account id starts the mint", async () => {
    const x = await oneApp();
    try {
      for (const id of ["default", "persistent", "work"]) {
        const r = await x.login(id);
        expect(r.statusCode, id).toBe(200);
        expect(r.json(), id).toMatchObject({ state: "waiting", account: "default", url: LINK, one: true });
        expect(r.json().leftMs).toBeGreaterThan(0);
      }
      // One mint: the same link for each id, one terminal, and no `claude auth login`.
      expect(x.terms).toHaveLength(1);
      expect(x.trap.calls()).toEqual([]);
      expect((await x.state()).json()).toMatchObject({ state: "waiting", one: true });
      // An id that is not an account id is still refused.
      expect((await x.login("Bad.Id")).statusCode).toBe(400);
      // The cancel ends it.
      expect((await x.a.inject({ method: "POST", url: "/api/accounts/login/cancel", payload: {}, headers: USER })).json()).toEqual({ state: "idle" });
    } finally { await x.a.close(); }
  });

  it("a new mint re-reads the gate; a join of an open mint does not", async () => {
    const gate = vi.fn(async () => "ok" as const);
    const x = await oneApp({ gate });
    try {
      for (const id of ["default", "work"]) expect((await x.login(id)).json(), id).toMatchObject({ state: "waiting", one: true, url: LINK });
      // The first start reads the gate; the second joins the open mint (the same link) with no read.
      expect(gate).toHaveBeenCalledTimes(1);
      expect(x.terms).toHaveLength(1);
      expect(x.trap.calls()).toEqual([]);
      await x.a.inject({ method: "POST", url: "/api/accounts/login/cancel", payload: {}, headers: USER });
      // After the cancel, a new mint reads it again.
      expect((await x.login("default")).json()).toMatchObject({ state: "waiting", one: true });
      expect(gate).toHaveBeenCalledTimes(2);
      expect(x.terms).toHaveLength(2);
      await x.a.inject({ method: "POST", url: "/api/accounts/login/cancel", payload: {}, headers: USER });
    } finally { await x.a.close(); }
  });

  // The real gate of the boot wiring: a fake helper (`helper` gives each status answer) and a root
  // Claude that answers 2.1.332.
  const NONE = { code: 0, stdout: "none\n", stderr: "" };
  const SET = { code: 0, stdout: "set 1700000000\n", stderr: "" };
  async function realGate(helper: () => { code: number; stdout: string; stderr: string }, over: Partial<Parameters<typeof bootOneSignIn>[0]> = {}) {
    const x0 = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec" };
    const status = { read: async () => ({ loggedIn: false, email: null, plan: null }), forget: () => {} };
    const lines: string[] = [];
    let calls = 0;
    let sleeps = 0;
    const w = await bootOneSignIn({
      env: { CLAUDE_ONE_SIGN_IN: "1" }, dataDir, pairing: true, helper: { configured: true, probeFailed: false },
      agentExec: { ...x0, uid: 1002 }, chiefExec: { ...x0, uid: 1001 },
      agentAuth: { exec: { ...x0, uid: 1002 }, configDir: join(base, "a"), env: {} },
      chiefAuth: { exec: { ...x0, uid: 1001 }, configDir: join(base, "c"), env: {} },
      agentStatus: status, chiefStatus: status, store, hub: new EventHub(),
      run: async () => { calls++; return helper(); }, rootClaudeVersion: async () => "2.1.332",
      log: (l) => lines.push(l), sleep: async () => { sleeps++; },
      ...over,
    });
    return { w, lines, calls: () => calls, sleeps: () => sleeps };
  }
  // R30: the boot probe of the second account's helper failed (index.ts gives no exec of it).
  const CHIEF_PROBE_FAILED = { helper: { configured: true, probeFailed: true }, chiefExec: undefined, chiefAuth: null, chiefStatus: null };
  // The route after such a boot: no mint deps (the mode is off), only what the wiring gives.
  const todayApp = (w: Awaited<ReturnType<typeof bootOneSignIn>>) => oneApp({ one: false, mode: oneSignInMode(), extra: w.agentApi });
  const todayFlow = async (x: Awaited<ReturnType<typeof oneApp>>) => {
    const r = await x.login("default");
    expect(r.statusCode).toBe(200);
    expect(r.json().one).toBeUndefined();
    for (let i = 0; i < 100 && x.trap.calls().length === 0; i++) await new Promise((d) => setTimeout(d, 15));
    expect(x.trap.calls()[0]).toMatch(/^auth login\b/);
  };

  it("boot with a record: the chief probe failed → not available, 'helper probe failed' line, the login route gives 503, no claude auth login", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: MINTED, setOn: { chief: true, agent: true } });
    const g = await realGate(() => SET, CHIEF_PROBE_FAILED);
    expect([g.w.available, g.w.why]).toEqual([false, "helper probe failed"]);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(g.lines).toEqual(["[sign-in] one Claude sign-in not available: helper probe failed; a sign-in is refused until a boot checks it"]);
    expect([g.calls(), g.sleeps()]).toEqual([0, 0]);
    const x = await todayApp(g.w);
    try {
      for (const [id, payload] of [["default", {}], ["default", { fresh: true }], ["persistent", {}], ["work", {}]] as const) {
        const r = await x.login(id, USER, payload);
        // Refused until a boot checks it (R30): the text says to restart.
        expect([r.statusCode, r.json()], id).toEqual([503, { error: "Could not check the sign-in. Restart the console, then try again." }]);
      }
      // Nothing started: no `claude auth login`, no mint, and the record stays, with the mode
      // in it (R33: not active, so the Recurring runner takes today's login too).
      await new Promise((d) => setTimeout(d, 50));
      expect(x.trap.calls()).toEqual([]);
      expect(x.terms).toHaveLength(0);
      expect(await readMintRecord(x.file)).toEqual({ mintedAt: MINTED, setOn: { chief: true, agent: true }, off: "not-checked" });
    } finally { g.w.stop(); await x.a.close(); }
  });

  it("boot with no record: the probe failed → not available, the route takes today's flow", async () => {
    const g = await realGate(() => SET, CHIEF_PROBE_FAILED);
    expect([g.w.why, g.lines]).toEqual(["helper probe failed", ["[sign-in] one Claude sign-in not available: helper probe failed; two sign-ins as today"]]);
    const x = await todayApp(g.w);
    try {
      await todayFlow(x);
      expect(x.terms).toHaveLength(0);
    } finally { g.w.stop(); await x.a.close(); }
  });

  it("no helper configured → DEFINITE, today's flow even with a record", async () => {
    await writeMintRecord(mintRecordFile(dataDir), { mintedAt: MINTED, setOn: { chief: true, agent: true } });
    const g = await realGate(() => SET, {
      helper: { configured: false, probeFailed: false }, agentExec: undefined, chiefExec: undefined,
      agentAuth: null, chiefAuth: null, agentStatus: null, chiefStatus: null,
    });
    expect([g.w.why, g.calls(), g.sleeps()]).toEqual(["no helper set up", 0, 0]);
    expect(g.lines).toEqual(["[sign-in] one Claude sign-in not available: no helper set up; two sign-ins as today"]);
    const x = await todayApp(g.w);
    try {
      await todayFlow(x);
      expect(x.terms).toHaveLength(0);
    } finally { g.w.stop(); await x.a.close(); }
  });

  it("active: one short status failure at a mint start → 503, mode stays active, the next start mints", async () => {
    const record = { mintedAt: MINTED, setOn: { chief: true, agent: true } };
    await writeMintRecord(mintRecordFile(dataDir), record);
    let answer = SET;
    const { w, lines } = await realGate(() => answer);
    const x = await oneApp({ mode: { available: true, active: true }, record, gate: w.agentApi.oneSignIn!.gate });
    try {
      expect(lines).toEqual(["[sign-in] one Claude sign-in for your lead and your helpers: available, signed in"]);
      // A helper timeout (killed: no answer) on the chief's status.
      answer = { code: -1, stdout: "", stderr: "" };
      const r = await x.login("default");
      expect([r.statusCode, r.json()]).toEqual([503, { error: "Could not check the sign-in. Try again." }]);
      expect(oneSignInMode()).toEqual({ available: true, active: true });
      // Nothing started: no mint, no `claude auth login`.
      expect(x.terms).toHaveLength(0);
      await new Promise((d) => setTimeout(d, 50));
      expect(x.trap.calls()).toEqual([]);
      expect(lines.slice(1)).toEqual(["[sign-in] one Claude sign-in not checked: claude-token status failed; the start is refused"]);
      // The helper answers again: the next start mints.
      answer = SET;
      expect((await x.login("default")).json()).toMatchObject({ state: "waiting", one: true, url: LINK });
      expect(x.terms).toHaveLength(1);
      expect(lines).toHaveLength(2);
      await x.a.inject({ method: "POST", url: "/api/accounts/login/cancel", payload: {}, headers: USER });
    } finally { w.stop(); await x.a.close(); }
  });

  it("a definite old-helper answer at a mint start → today's flow", async () => {
    let answer = NONE;
    const { w, lines } = await realGate(() => answer);
    const x = await oneApp({ gate: w.agentApi.oneSignIn!.gate });
    try {
      expect(lines).toEqual(["[sign-in] one Claude sign-in for your lead and your helpers: available"]);
      answer = { code: 2, stdout: "", stderr: "unknown verb: claude-token\n" };
      const r = await x.login("default");
      expect(r.statusCode).toBe(200);
      expect(r.json().one).toBeUndefined();
      // No mint: today's `claude auth login` (here a trap that fails), and the mode is off.
      expect(x.terms).toHaveLength(0);
      for (let i = 0; i < 100 && x.trap.calls().length === 0; i++) await new Promise((d) => setTimeout(d, 15));
      expect(x.trap.calls()[0]).toMatch(/^auth login\b/);
      expect(oneSignInMode()).toEqual({ available: false, active: false });
      expect(lines.slice(1)).toEqual(["[sign-in] one Claude sign-in not available: helper has no claude-token; two sign-ins as today"]);
      // The next start does not read the gate again: one line only.
      await x.login("default");
      expect(lines).toHaveLength(2);
      expect((await x.accountsOf()).json().oneSignIn).toBeUndefined();
    } finally { w.stop(); await x.a.close(); }
  });

  it("a start while the mint checks or stores → 409 busy, no gate read, no stop", async () => {
    let answer: "ok" | "gone" = "ok";
    const gate = vi.fn(async () => answer);
    let letStore: () => void = () => {};
    const storeWait = new Promise<void>((r) => { letStore = r; });
    const x = await oneApp({ gate, storeWait });
    try {
      expect((await x.login("default")).json()).toMatchObject({ state: "waiting", one: true });
      expect(gate).toHaveBeenCalledTimes(1);
      answer = "gone";
      // The code is typed in; the token is read, and the store waits: the mint stores.
      expect((await x.code()).json()).toMatchObject({ state: "checking", one: true });
      await vi.waitFor(() => expect(x.helper).toEqual(["store chief"]));
      for (const [id, payload] of [["default", {}], ["work", { fresh: true }]] as const) {
        const r = await x.login(id, USER, payload);
        expect([r.statusCode, r.json()], id).toEqual([409, { error: BUSY }]);
      }
      // No gate read (a read here would say "gone"), the mode is the same, today's flow did not start.
      expect(gate).toHaveBeenCalledTimes(1);
      expect(oneSignInMode()).toEqual({ available: true, active: false });
      expect(x.trap.calls()).toEqual([]);
      // No stop: the store goes on to its end, and the mode is active by the record.
      letStore();
      for (let i = 0; i < 200 && (await x.state()).json().state === "checking"; i++) await new Promise((d) => setTimeout(d, 15));
      expect((await x.state()).json()).toMatchObject({ state: "done", one: true });
      expect(x.helper).toEqual(["store chief", "store agent", "who", "logout old"]);
      expect(await readMintRecord(x.file)).toEqual({ mintedAt: MINTED, setOn: { chief: true, agent: true } });
      expect(oneSignInMode()).toEqual({ available: true, active: true });
    } finally { letStore(); await x.a.close(); }
  });

  it("a second start while checking is 409 busy", async () => {
    // The terminal takes the code and says nothing: the mint checks.
    const x = await oneApp({ play: { code: () => {} } });
    try {
      await x.login("default");
      expect((await x.code()).json()).toMatchObject({ state: "checking" });
      for (const id of ["default", "work"]) {
        const r = await x.login(id, USER, { fresh: true });
        expect([r.statusCode, r.json()]).toEqual([409, { error: BUSY }]);
      }
      expect(x.terms).toHaveLength(1);
      // A code that is not one is refused as today.
      await x.a.inject({ method: "POST", url: "/api/accounts/login/cancel", payload: {}, headers: USER });
    } finally { await x.a.close(); }
  });

  it("the user sees the e-mail", async () => {
    const x = await oneApp();
    try {
      const done = await x.mintAll();
      expect(done).toEqual({ state: "done", account: "default", email: EMAIL, org: "Marker Org", plan: null, one: true });
      expect(x.helper).toEqual(["store chief", "store agent", "who", "logout old"]);
      const list = (await x.accountsOf()).json();
      expect(list.accounts).toEqual([{ id: "default", label: "Your lead and your helpers", email: EMAIL, loggedIn: true, isDefault: true, use: null, one: true, agents: 0 }]);
      expect(list.oneSignIn).toEqual({ available: true, active: true, endsAt: MINTED + YEAR });
    } finally { await x.a.close(); }
  });

  it("after a mint: the record, the mode, and what waited starts; a closed or removed agent does not", async () => {
    const x = await oneApp();
    try {
      await agent("lead-console", { kind: "lead" });
      await x.loginHold.hold(["lead-console"], "default");
      await agent(W, { waitsLogin: { until: null, prompt: "the waited task", signin: true } });
      await agent(W2, { waitsLogin: { until: null, prompt: "closed task", signin: true }, closedAt: 5 });
      await agent("33333333-3333-4333-8333-333333333333", { waitsLogin: { until: null, prompt: "removed task", signin: true }, removedAt: 6 });
      const before = x.forgets();
      await x.mintAll();
      expect(await readMintRecord(x.file)).toEqual({ mintedAt: MINTED, setOn: { chief: true, agent: true } });
      expect(oneSignInMode()).toEqual({ available: true, active: true });
      expect(x.forgets()).toBeGreaterThan(before);
      await vi.waitFor(() => expect(x.signedInNow).toHaveBeenCalled());
      await vi.waitFor(() => expect(x.started).toEqual([["lead-console"]]));
      await vi.waitFor(() => expect(x.terminals.spawned.map((s) => s.id)).toEqual([W]));
      expect(x.terminals.spawned[0].args.join(" ")).toContain("the waited task");
      expect(x.refreshed).toEqual(["default"]);
    } finally { await x.a.close(); }
  });

  // Task 9 note 9: the mint changes the chief account's sign-in too, so its kept status goes.
  it("after a mint: the chief status is read again", async () => {
    let forgot = 0;
    const x = await oneApp({ chiefStatus: { read: async () => ({ loggedIn: false, email: null, plan: null }), forget: () => { forgot++; } } });
    try {
      await x.mintAll();
      await vi.waitFor(() => expect(x.signedInNow).toHaveBeenCalled());
      expect(forgot).toBeGreaterThan(0);
    } finally { await x.a.close(); }
  });

  it("the helpers' store fails: the record says so, the mint says helpers-not-saved", async () => {
    const x = await oneApp({ storeOk: { agent: false } });
    try {
      const end = await x.mintAll();
      expect(end).toMatchObject({ state: "failed", reason: "helpers-not-saved", one: true });
      expect(await readMintRecord(x.file)).toEqual({ mintedAt: MINTED, setOn: { chief: true, agent: false } });
      expect(oneSignInMode().active).toBe(true);
      const row = (await x.accountsOf()).json().accounts[0];
      expect(row).toMatchObject({ one: true, loggedIn: false, email: null });
    } finally { await x.a.close(); }
  });
});

describe("one sign-in: active", () => {
  const rec: MintRecord = { mintedAt: MINTED, setOn: { chief: true, agent: true } };

  it("active: add, move and move-all are 409", async () => {
    const x = await oneApp({ mode: { available: true, active: true }, record: rec });
    try {
      await agent(W);
      await agent("fleet-master", { kind: "fleet-master" });
      const answers = [
        await x.a.inject({ method: "POST", url: "/api/accounts", payload: { id: "work" }, headers: USER }),
        await x.a.inject({ method: "POST", url: `/api/agents/${W}/account`, payload: { account: "work" }, headers: USER }),
        await x.a.inject({ method: "POST", url: "/api/agents/fleet-master/account", payload: { account: "work" }, headers: USER }),
        await x.a.inject({ method: "POST", url: "/api/accounts/default/move", payload: { to: "work" }, headers: USER }),
      ];
      for (const r of answers) expect([r.statusCode, r.json()]).toEqual([409, { error: ONE }]);
      // The gate comes first: a lead still gets pair-required for the master's login.
      const r = await x.a.inject({ method: "POST", url: "/api/agents/fleet-master/account", payload: { account: "work" }, headers: LEAD });
      expect(r.statusCode).toBe(403);
      expect(existsSync(join(paths.root, "work"))).toBe(false);
    } finally { await x.a.close(); }
  });

  it("active: one row", async () => {
    const x = await oneApp({ mode: { available: true, active: true }, record: rec });
    try {
      await agent(W);
      await agent("lead-console", { kind: "lead" });
      await agent(W2, { closedAt: 5 });
      await agent("44444444-4444-4444-8444-444444444444", { runtime: "codex" });
      const list = (await x.accountsOf()).json();
      // No mint in this run of the console: no e-mail is known.
      expect(list.accounts).toEqual([{ id: "default", label: "Your lead and your helpers", email: null, loggedIn: true, isDefault: true, use: null, one: true, agents: 2 }]);
      expect(list.oneSignIn).toEqual({ available: true, active: true, endsAt: MINTED + YEAR });
      expect(list.preferred).toBe("default");
      // One account with no token: not logged in.
      x.tokens.agent = false;
      expect((await x.accountsOf()).json().accounts[0].loggedIn).toBe(false);
      // A record that says the helpers have none: not logged in, whatever the helper says.
      x.tokens.agent = true;
      await writeMintRecord(x.file, { mintedAt: MINTED, setOn: { chief: true, agent: false } });
      expect((await x.accountsOf()).json().accounts[0].loggedIn).toBe(false);
    } finally { await x.a.close(); }
  });

  it("the wait of an agent says one", async () => {
    const x = await oneApp({ mode: { available: true, active: true }, record: rec });
    try {
      await agent(W, { waitsLogin: { until: null, prompt: "hidden task", signin: true } });
      const one = (await x.a.inject({ method: "GET", url: `/api/agents/${W}`, headers: USER })).json();
      expect(one.waitsLogin).toEqual({ until: null, signin: true, one: true });
      const list = (await x.a.inject({ method: "GET", url: "/api/agents", headers: USER })).json();
      expect(list.sessions[0].waitsLogin).toEqual({ until: null, signin: true, one: true });
      setOneSignIn({ available: true, active: false });
      expect((await x.a.inject({ method: "GET", url: `/api/agents/${W}`, headers: USER })).json().waitsLogin).toEqual({ until: null, signin: true });
    } finally { await x.a.close(); }
  });

  it("one row gives no e-mail to an agent pass", async () => {
    const x = await oneApp();
    try {
      await agent(W);
      await agent("lead-console", { kind: "lead" });
      await x.mintAll();
      for (const headers of [AGENT_PASS, LEAD, {}]) {
        const row = (await x.accountsOf(headers)).json().accounts[0];
        expect(row, JSON.stringify(headers)).toMatchObject({ one: true, email: null, label: "Your lead and your helpers" });
      }
      expect((await x.accountsOf()).json().accounts[0].email).toBe(EMAIL);
    } finally { await x.a.close(); }
  });

  it("sign-out clears both and keeps the record", async () => {
    const x = await oneApp({ mode: { available: true, active: true }, record: rec });
    try {
      await agent(W);
      await agent("lead-console", { kind: "lead" });
      x.terminals.spawn({ id: W, args: [] }); x.terminals.spawn({ id: "lead-console", args: [] });
      const before = x.forgets();
      const r = await x.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {}, headers: USER });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ signedOut: true, stopped: 2, notEnded: 0, waiting: ["lead-console"], restarted: [] });
      expect(x.helper).toEqual(["clear"]);
      expect(x.trap.calls()).toEqual([]);                 // no `claude auth logout`
      expect(x.terminals.killed.sort()).toEqual(["lead-console", W].sort());
      expect(await readMintRecord(x.file)).toEqual({ mintedAt: MINTED, setOn: { chief: false, agent: false } });
      expect(oneSignInMode()).toEqual({ available: true, active: true });
      expect(x.forgets()).toBeGreaterThan(before);
      expect(x.loginHold.waitsFor("lead-console")).toBe(true);
      expect(x.refreshed).toEqual(["default"]);
      const list = (await x.accountsOf()).json();
      expect(list.accounts[0]).toMatchObject({ one: true, loggedIn: false });
      expect(list.oneSignIn.endsAt).toBe(MINTED + YEAR);
      // Not signed in any more: a second press is refused.
      const again = await x.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {}, headers: USER });
      expect([again.statusCode, again.json().error]).toEqual([409, "This account is not signed in on your server."]);
      expect(x.helper).toEqual(["clear"]);
      // Another id has no row to sign out.
      const other = await x.a.inject({ method: "POST", url: "/api/accounts/persistent/logout", payload: {}, headers: USER });
      expect([other.statusCode, other.json().error]).toEqual([409, ONE]);
    } finally { await x.a.close(); }
  });

  // Review M2: a mint that ends during a sign-out would have its new tokens cleared by it.
  it("a mint start while the sign-out runs is 409, and no mint starts; after it ends the mint starts", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let asked = 0;
    const x = await oneApp({ mode: { available: true, active: true }, record: rec, runs: async () => { asked++; await held; return []; } });
    try {
      const out = x.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {}, headers: USER });
      await vi.waitFor(() => expect(asked).toBe(1));
      for (const id of ["default", "work"]) {
        const r = await x.login(id);
        expect([r.statusCode, r.json().error]).toEqual([409, "A sign-out runs. Try again when it ends."]);
      }
      expect(x.terms).toHaveLength(0);
      release();
      expect((await out).json()).toMatchObject({ signedOut: true });
      expect(x.helper).toEqual(["clear"]);
      expect((await x.login("default")).json()).toMatchObject({ state: "waiting", one: true, url: LINK });
      expect(x.terms).toHaveLength(1);
    } finally { await x.a.close(); }
  });

  it("sign-out of the one row: a Recurring run stops it, an open mint stops it, nothing is cleared", async () => {
    const x = await oneApp({ mode: { available: true, active: true }, record: rec, runs: async () => [{ name: "nightly", login: null } as RunNow] });
    try {
      const r = await x.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {}, headers: USER });
      expect([r.statusCode, r.json().why, r.json().recurring]).toEqual([409, "recurring", ["nightly"]]);
      expect(x.helper).toEqual([]);
    } finally { await x.a.close(); }
    const y = await oneApp({ mode: { available: true, active: true }, record: rec });
    try {
      await y.login("work");
      const r = await y.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {}, headers: USER });
      expect([r.statusCode, r.json().error]).toEqual([409, "A sign-in of this account is open. Close it first."]);
      expect(y.helper).toEqual([]);
    } finally { await y.a.close(); }
  });
});

describe("one sign-in: the usage-limit ticket", () => {
  const rec: MintRecord = { mintedAt: MINTED, setOn: { chief: true, agent: true } };
  const soon = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const win = (key: string, percent: number) =>
    ({ key, label: key, group: key.includes("weekly") ? "weekly" as const : "session" as const, percent, severity: "normal" as const, resetsAt: soon(2), active: true });
  // The default login at its limit, "work" (an old extra login, logged in) with room.
  const USAGE: UsageResult = { ok: true, windows: [win("default/session", 100), win("default/weekly:all", 40), win("work/session", 10), win("work/weekly:all", 3)] };
  const LINE = "You've hit your limit · resets 2pm (UTC)";

  async function ticketOf(mode: { available: boolean; active: boolean }) {
    const x = await oneApp({ mode, record: mode.active ? rec : null, usage: () => USAGE });
    // A second login that is logged in (made by hand: the route is 409 while active).
    await mkdir(join(paths.root, "work"), { recursive: true });
    await writeFile(join(paths.root, "work", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "not-a-real-token" } }));
    await agent(W, { stop: { why: "limit", text: LINE, at: Date.now() } });
    await agent(W2, { account: "work", stop: { why: "limit", text: LINE, at: Date.now() } });
    const svc = new LimitTicket({ store: new QueueStore(join(base, "queue")), agents: x.api.limitOps, log: () => {} });
    await svc.sync();
    const item = (await new QueueStore(join(base, "queue")).list()).find((i) => i.kind === "limit")!;
    return { x, svc, item };
  }

  it("active: no logins for the ticket, no target and no Move row, and a move press or a move is refused", async () => {
    const { x, svc, item } = await ticketOf({ available: true, active: true });
    try {
      expect(await x.api.limitOps.logins()).toBeNull();
      expect(x.api.limitOps.moveRefusal?.()).toBe(ONE);
      expect(item.limit?.to).toBeUndefined();
      const rows = item.limit?.rows ?? [];
      expect(rows.map((r) => r.agentId).sort()).toEqual([W, W2].sort());
      expect(rows.some((r) => rowCanMove(r, item.limit?.to))).toBe(false);
      const old = rows.find((r) => r.agentId === W2)!;
      for (const p of [{ row: old.tag, act: "move" as const, to: "default" }, { row: "all", act: "move" as const, to: "work" }]) {
        expect(await svc.press(item.id, p)).toEqual({ code: 409, error: ONE });
      }
      const w2 = await store.load(W2);
      await expect(x.api.limitOps.move(w2!, "default")).rejects.toThrow(ONE);
      expect((await store.load(W2))?.account).toBe("work");
      expect(x.terminals.killed).toEqual([]);
    } finally { await x.a.close(); }
  });

  it("not active: the ticket's logins and its target are today's", async () => {
    const { x, item } = await ticketOf({ available: true, active: false });
    try {
      expect(x.api.limitOps.moveRefusal?.()).toBeNull();
      expect((await x.api.limitOps.logins())?.map((l) => [l.id, l.loggedIn])).toEqual([["default", false], ["work", true]]);
      expect(item.limit?.to).toMatchObject({ id: "work" });
    } finally { await x.a.close(); }
  });
});

describe("one sign-in: not available", () => {
  it("not available: today's routes and rows", async () => {
    await agent(W, { waitsLogin: { until: null, prompt: "hidden task", signin: true } });
    await agent("lead-console", { kind: "lead" });
    const answers = async (x: Awaited<ReturnType<typeof oneApp>>) => {
      const out: unknown[] = [];
      for (const headers of [USER, AGENT_PASS, {}]) out.push((await x.accountsOf(headers)).json());
      out.push((await x.a.inject({ method: "GET", url: `/api/agents/${W}`, headers: USER })).json().waitsLogin);
      out.push((await x.state()).json());
      const add = await x.a.inject({ method: "POST", url: "/api/accounts", payload: { id: "work" }, headers: USER });
      out.push([add.statusCode, add.json()]);
      const move = await x.a.inject({ method: "POST", url: "/api/accounts/default/move", payload: { to: "work" }, headers: USER });
      out.push([move.statusCode, move.json()]);
      await rm(join(paths.root, "work"), { recursive: true, force: true });
      return out;
    };
    // Today: no one sign-in in the deps at all.
    const today = await oneApp({ one: false, mode: { available: false, active: false } });
    let want: unknown[];
    try { want = await answers(today); } finally { await today.a.close(); }
    // The deps are there, the mode is not available (with a record of an earlier mint, too).
    const x = await oneApp({ mode: { available: false, active: false }, record: { mintedAt: MINTED, setOn: { chief: true, agent: true } } });
    try {
      expect(await answers(x)).toEqual(want);
      expect((await x.accountsOf()).json().oneSignIn).toBeUndefined();
      expect(x.terms).toHaveLength(0);
      expect(x.helper).toEqual([]);
    } finally { await x.a.close(); }
  });
});

describe("one sign-in: the e-mail stays on the user's page", () => {
  it("the e-mail is in no event", async () => {
    const lines: string[] = [];
    for (const k of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, k).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    const x = await oneApp();
    try {
      await agent(W);
      await agent("lead-console", { kind: "lead" });
      x.terminals.spawn({ id: W, args: [] });
      await x.mintAll();
      // What an agent can read.
      const agentAnswers = [
        (await x.accountsOf(AGENT_PASS)).body,
        (await x.accountsOf(LEAD)).body,
        (await x.state(AGENT_PASS)).body,
        (await x.a.inject({ method: "GET", url: "/api/agents", headers: AGENT_PASS })).body,
        (await x.a.inject({ method: "GET", url: `/api/agents/${W}`, headers: AGENT_PASS })).body,
      ];
      await x.a.inject({ method: "POST", url: "/api/accounts/default/logout", payload: {}, headers: USER });
      const seen = [JSON.stringify(x.events), lines.join("\n"), ...agentAnswers].join("\n");
      expect(seen).not.toContain(EMAIL);
      expect(seen).not.toContain(MARKER);
      expect(seen).not.toContain("oat01-");
      // The record holds no e-mail and no token.
      const file = readFileSync(x.file, "utf8");
      expect(file).not.toContain(EMAIL);
      expect(file).not.toContain(MARKER);
    } finally { await x.a.close(); }
  });
});

describe("agents that wait for a login", () => {
  it("checkWaiting never starts a closed or a removed record", async () => {
    const x = await oneApp({ one: false, mode: { available: false, active: false } });
    try {
      await agent(W, { waitsLogin: { until: null, prompt: "closed task" }, closedAt: 5 });
      await agent(W2, { waitsLogin: { until: null, prompt: "removed task" }, removedAt: 6 });
      await x.api.checkWaiting();
      expect(x.terminals.spawned).toEqual([]);
      expect((await store.load(W2))?.waitsLogin?.prompt).toBe("removed task");
    } finally { await x.a.close(); }
  });

  it("a held worker with no prompt in its wait starts with its kept first message", async () => {
    const x = await oneApp({ one: false, mode: { available: false, active: false } });
    try {
      await agent(W, { waitsLogin: { until: null, prompt: "", signin: true }, firstPrompt: "the kept first task" });
      await x.api.checkWaiting();
      expect(x.terminals.spawned.map((s) => s.id)).toEqual([W]);
      expect(x.terminals.spawned[0].args.join(" ")).toContain("the kept first task");
      const rec = await store.load(W);
      expect(rec?.waitsLogin).toBeUndefined();
      expect(rec?.firstPrompt).toBe("the kept first task");
    } finally { await x.a.close(); }
  });
});

// A line typed to a closed terminal worker while the one sign-in is gone (review I2): closed.ts
// resumes it with the line in its argv, and the helper ends the start with 78 before Claude runs.
describe("one sign-in: a line to a closed terminal worker that meets the helper's 78", () => {
  it("the hold keeps the line: after the sign-in the start args hold it, and Claude's take of it ends the kept copy", async () => {
    const x = await oneApp({ mode: { available: true, active: true } });
    const exit = agentExitHandler({
      services: () => ({ handleExit: () => false }), store, hub: x.hub, relaunching: new Set(),
      noSignIn: { active: () => oneSignInMode().active, claude: () => true, onHold: () => {} },
    });
    const ctx = makeRecoveryCtx({ terminals: x.terminals as never, store, workspaceDir: join(base, "ws"), accounts: paths });
    try {
      await agent(W, { status: "done", closedAt: 5 });
      const out = await resumeClosedWithPrompt({
        store, emit: (e) => x.hub.emitEvent(e), isLive: async () => false,
        resume: (rec, o) => resumeAgent(rec, ctx, o),
      }, W, "the typed line");
      expect(out).toBe(true);
      expect(x.terminals.spawned.map((s) => s.helperLaunch?.verb)).toEqual(["spawn-claude"]);
      expect(x.terminals.spawned[0].args).toContain("the typed line");
      // The helper finds no sign-in token: its exit 78 before any start, a quiet hold.
      x.terminals.ended(W);
      exit(W, 78, false);
      await vi.waitFor(async () => expect((await store.load(W))?.waitsLogin).toEqual({ until: null, prompt: "", signin: true }));
      // The sign-in: the worker that waited starts, with the line.
      await x.mintAll();
      await vi.waitFor(() => expect(x.terminals.spawned.map((s) => s.id)).toEqual([W, W]));
      expect(x.terminals.spawned[1].args).toContain("the typed line");
      await vi.waitFor(async () => expect((await store.load(W))?.status).toBe("running"));
      expect((await store.load(W))?.firstPrompt).toBe("the typed line");
      // Claude takes the line in (UserPromptSubmit): the kept copy goes, so no later start sends it again.
      const hookToken = (await store.load(W))!.hookToken;
      const r = await x.a.inject({ method: "POST", url: `/api/agents/${W}/hook?token=${encodeURIComponent(hookToken)}`, payload: { hook_event_name: "UserPromptSubmit", session_id: "s-one" } });
      expect(r.statusCode).toBeLessThan(300);
      const after = await store.load(W);
      expect(after?.firstPrompt).toBeUndefined();
      expect(after?.firstPromptAt).toBeUndefined();
    } finally { await x.a.close(); }
  });

  it("the one sign-in not active: the same resume saves no kept copy of the line (today's start)", async () => {
    const x = await oneApp({ one: false, mode: { available: false, active: false } });
    const ctx = makeRecoveryCtx({ terminals: x.terminals as never, store, workspaceDir: join(base, "ws"), accounts: paths });
    try {
      await agent(W, { status: "done", closedAt: 5 });
      await resumeClosedWithPrompt({
        store, emit: (e) => x.hub.emitEvent(e), isLive: async () => false,
        resume: (rec, o) => resumeAgent(rec, ctx, o),
      }, W, "the typed line");
      expect(x.terminals.spawned.map((s) => s.helperLaunch?.verb)).toEqual(["spawn"]);
      expect(x.terminals.spawned[0].args).toContain("the typed line");
      const rec = await store.load(W);
      expect(rec?.firstPrompt).toBeUndefined();
      expect(rec?.firstPromptAt).toBeUndefined();
    } finally { await x.a.close(); }
  });
});

// The helper's 78 at moment (a) of a headless worker's start (headless/wiring.ts launch gives
// "no-sign-in"): the hold is done after the caller's steps, with the task (review I1, I2).
describe("one sign-in: a headless worker that meets the helper's 78 at its start", () => {
  it("the spawn answers that it waits; the record is held with its task and the last event is done; after the sign-in the task is its first message", async () => {
    const x = await oneApp({ one: false, mode: { available: false, active: false } });
    const hdir = join(base, "headless");
    const exit = agentExitHandler({
      services: () => ({ handleExit: () => false }), store, hub: x.hub, relaunching: new Set(),
      noSignIn: { active: () => true, claude: () => true, onHold: () => {} },
    });
    const hw = initHeadless({
      agentEnv: () => ({}), onExit: exit, held: exit.held, load: (id) => store.load(id), postHook: async () => {}, tellUser: () => {},
      host: { runDir: join(hdir, "run"), stateDir: join(hdir, "state"), unitPrefix: `one-api-${process.pid}-` },
      accounts: { agent: new LocalTransport({ runDir: join(hdir, "run"), unitPrefix: `one-api-${process.pid}-` }) },
      workers: true, leads: false, chief: false, chiefStateDir: join(hdir, "chief-state"), log: () => {},
    });
    const launch = vi.spyOn(hw, "launch").mockResolvedValueOnce("no-sign-in").mockResolvedValue("started");
    const sent: Array<[string, string | undefined]> = [];
    vi.spyOn(hw, "first").mockImplementation(async (id, text) => { sent.push([id, text]); });
    try {
      const res = await x.a.inject({ method: "POST", url: "/api/agents", payload: { repo: "__workspace__", prompt: "Fix bug #12" }, headers: USER });
      // 202: as a start that waits for the sign-in from its start.
      expect(res.statusCode).toBe(202);
      const out = res.json();
      expect(out).toEqual({ id: expect.any(String), waitsLogin: { until: null, signin: true } });
      const id = out.id as string;
      expect(launch).toHaveBeenCalledTimes(1);
      expect(sent).toEqual([]);
      await vi.waitFor(async () => expect((await store.load(id))?.waitsLogin).toEqual({ until: null, prompt: "Fix bug #12", signin: true }));
      const rec = await store.load(id);
      expect(rec).toMatchObject({ status: "done", host: "headless" });
      const mine = x.events.filter((e) => e.type === "agent-status" && e.agentId === id);
      expect(mine.at(-1)).toEqual({ type: "agent-status", agentId: id, status: "done", quiet: true });
      expect(mine.some((e) => e.type === "agent-status" && (e.status === "running" || e.status === "error"))).toBe(false);
      expect(x.terminals.spawned).toEqual([]);

      // The sign-in is there: the minute's check starts it, and the kept task is its first message.
      await x.api.checkWaiting();
      expect(launch).toHaveBeenCalledTimes(2);
      expect(sent).toEqual([[id, "Fix bug #12"]]);
      expect((await store.load(id))?.waitsLogin).toBeUndefined();
      expect(x.terminals.spawned).toEqual([]);
    } finally {
      endHeadless();
      await x.a.close();
    }
  });

  it("a held worker whose start meets the 78 again: still held with the same task; no running event after the hold", async () => {
    const x = await oneApp({ one: false, mode: { available: false, active: false } });
    const hdir = join(base, "headless");
    const exit = agentExitHandler({
      services: () => ({ handleExit: () => false }), store, hub: x.hub, relaunching: new Set(),
      noSignIn: { active: () => true, claude: () => true, onHold: () => {} },
    });
    const hw = initHeadless({
      agentEnv: () => ({}), onExit: exit, held: exit.held, load: (id) => store.load(id), postHook: async () => {}, tellUser: () => {},
      host: { runDir: join(hdir, "run"), stateDir: join(hdir, "state"), unitPrefix: `one-api-${process.pid}-` },
      accounts: { agent: new LocalTransport({ runDir: join(hdir, "run"), unitPrefix: `one-api-${process.pid}-` }) },
      workers: true, leads: false, chief: false, chiefStateDir: join(hdir, "chief-state"), log: () => {},
    });
    vi.spyOn(hw, "launch").mockResolvedValue("no-sign-in");
    const first = vi.spyOn(hw, "first").mockResolvedValue();
    try {
      await agent(W, { host: "headless", status: "done", waitsLogin: { until: null, prompt: "the waited task", signin: true } });
      await x.api.checkWaiting();
      // The hold's patch does not block its caller: wait for it on the record.
      await vi.waitFor(async () => expect((await store.load(W))?.waitsLogin).toEqual({ until: null, prompt: "the waited task", signin: true }));
      const rec = await store.load(W);
      expect(rec?.status).toBe("done");
      expect(first).not.toHaveBeenCalled();
      const mine = x.events.filter((e) => e.type === "agent-status" && e.agentId === W);
      expect(mine.at(-1)).toEqual({ type: "agent-status", agentId: W, status: "done", quiet: true });
    } finally {
      endHeadless();
      await x.a.close();
    }
  });

  it("the user stops the worker while its launch is open, and then the launch meets the 78: no hold, and the sign-in starts nothing", async () => {
    const x = await oneApp({ mode: { available: true, active: true } });
    const hdir = join(base, "headless");
    const exit = agentExitHandler({
      services: () => ({ handleExit: () => false }), store, hub: x.hub, relaunching: new Set(),
      noSignIn: { active: () => true, claude: () => true, onHold: () => {} },
    });
    const hw = initHeadless({
      agentEnv: () => ({}), onExit: exit, held: exit.held, load: (id) => store.load(id), postHook: async () => {}, tellUser: () => {},
      host: { runDir: join(hdir, "run"), stateDir: join(hdir, "state"), unitPrefix: `one-api-${process.pid}-` },
      accounts: { agent: new LocalTransport({ runDir: join(hdir, "run"), unitPrefix: `one-api-${process.pid}-` }) },
      workers: true, leads: false, chief: false, chiefStateDir: join(hdir, "chief-state"), log: () => {},
    });
    // The host's start waits until the test opens it, then gives the helper's 78 (no Claude sign-in).
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const asked: string[] = [];
    const spawn = vi.spyOn(hw.hostFor("a-worker"), "spawn").mockImplementation(async (o) => {
      asked.push(o.id);
      await gate;
      return { ok: false, why: "no sign-in", code: 78 };
    });
    try {
      const made = x.a.inject({ method: "POST", url: "/api/agents", payload: { repo: "__workspace__", prompt: "Fix bug #12" }, headers: USER });
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      const id = asked[0];
      // The launch is open: the user presses Stop.
      const stop = await x.a.inject({ method: "POST", url: `/api/agents/${id}/stop`, headers: USER });
      expect(stop.statusCode).toBe(202);
      open();
      expect((await made).statusCode).toBeLessThan(300);
      // No hold: no quiet done event after the Stop, and the record keeps no wait.
      const mine = x.events.filter((e) => e.type === "agent-status" && e.agentId === id);
      expect(mine.at(-1)).toEqual({ type: "agent-status", agentId: id, status: "done" });
      // The sign-in: nothing starts for that id.
      await x.mintAll();
      await x.api.checkWaiting();
      expect(spawn).toHaveBeenCalledTimes(1);
      const rec = await store.load(id);
      expect(rec?.status).toBe("done");
      expect(rec?.waitsLogin).toBeUndefined();
    } finally {
      endHeadless();
      await x.a.close();
    }
  });
});

describe("one sign-in: a sign-out that clears one account only", () => {
  it("half cleared: one line names the account, the record keeps the one not cleared, the answer is failed", async () => {
    const file = mintRecordFile(dataDir);
    let cleared = { chief: true, agent: false };
    let fails = false;
    let forgets = 0;
    const lines: string[] = [];
    const one = oneSignIn({
      file, hold: { tokenSet: async () => true, forget: () => { forgets++; } },
      clear: async () => { if (fails) throw new Error("no helper"); return cleared; },
      mint: { dataDir, store: async () => true, who: async () => ({ loggedIn: true, email: null, org: null }), logoutOld: async () => {}, log: () => {} },
    }, () => {}, (s) => lines.push(s));
    try {
      await writeMintRecord(file, { mintedAt: MINTED, setOn: { chief: true, agent: true } });
      expect(await one.signOut()).toEqual({ ok: false, why: "failed" });
      expect(lines).toEqual(["[accounts] the token of the agent account was not cleared"]);
      expect(await readMintRecord(file)).toEqual({ mintedAt: MINTED, setOn: { chief: false, agent: true } });
      expect(forgets).toBe(1);
      // The other account, then a clear that throws: one line per account, no token in a line.
      lines.length = 0;
      await writeMintRecord(file, { mintedAt: MINTED, setOn: { chief: true, agent: true } });
      cleared = { chief: false, agent: true };
      expect(await one.signOut()).toEqual({ ok: false, why: "failed" });
      fails = true;
      expect(await one.signOut()).toEqual({ ok: false, why: "failed" });
      expect(lines).toEqual([
        "[accounts] the token of the chief account was not cleared",
        "[accounts] the token of the chief account was not cleared",
        "[accounts] the token of the agent account was not cleared",
      ]);
      expect(await readMintRecord(file)).toEqual({ mintedAt: MINTED, setOn: { chief: true, agent: false } });
      // Both cleared: no line.
      lines.length = 0;
      fails = false;
      cleared = { chief: true, agent: true };
      expect(await one.signOut()).toEqual({ ok: true });
      expect(lines).toEqual([]);
    } finally { one.mint.stop(); }
  });
});
