// server/agents/api.codex.test.ts — the routes of a Codex worker: its model (POST
// /api/agents/:id/model) and the Codex sign-in of Settings (the login routes with tool "codex").
// A made-up run of the turn runner (deps.codexLogin) and a fake host: no program, no network.
import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAgentApi } from "./api.js";
import { CODEX_MODEL_REFUSAL } from "./model.js";
import { addHost, type AgentHost, type SetModelResult } from "./host.js";
import { SessionStore, type AgentRecord } from "./store.js";
import { EventHub, type ConsoleEvent } from "../events.js";
import { makeGate } from "../chief/gate.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, USER_HEADER } from "../chief/auth.js";
import { LocalTransport } from "./headless/local.js";
import { WHY_TERMINAL, endHeadless, initHeadless } from "./headless/wiring.js";
import type { CodexSink } from "./codexlogin.js";

const UT = "user-token";
const URL_OK = "https://auth.openai.com/codex/device";
const CODE = "WXYZ-98765";
const user = { [USER_HEADER]: UT };
const agent = (id: string) => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const rec = (over: Partial<AgentRecord> & { id: string }): AgentRecord => ({
  label: over.id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${over.id}`, status: "idle", createdAt: 1, runtime: "codex", host: "headless", ...over,
});

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
  endHeadless();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// The made-up run: each start gives the line of its mode (args[3]) a moment after the start.
type Start = { mode: string; args: string[]; sink: CodexSink };
function madeUpRun() {
  const r = {
    starts: [] as Start[], ends: 0, signedIn: false, models: [] as unknown[],
    start: async (args: string[], sink: CodexSink) => {
      const mode = args[3]!;
      r.starts.push({ mode, args, sink });
      const line = mode === "login" ? { state: "waiting", url: URL_OK, code: CODE }
        : mode === "status" ? { state: "status", signedIn: r.signedIn, models: r.models }
        : { state: "signed-out", signedOut: true };
      setTimeout(() => sink.line(JSON.stringify({ type: "login", ...line })), 5);
      return null;
    },
    end: async () => { r.ends++; },
  };
  return r;
}

// live: the Codex workers with a live runner (the fake host), with the answer to their set_model.
async function setup(recs: AgentRecord[], o: { live?: Record<string, SetModelResult>; chief?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "api-codex-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(join(root, "store"));
  for (const r of recs) await store.save(r);
  const hub = new EventHub();
  const events: ConsoleEvent[] = [];
  hub.subscribe((e) => events.push(e));
  const chief = o.chief === false ? undefined : makeGate({
    misconfigured: null, userAuth: "log",
    deps: { devices: { verify: async (t: string) => (t === UT ? { label: "phone", createdAt: 1, lastUsedAt: 1 } : null) }, agents: store },
  });
  const answers = o.live ?? {};
  const asked: Array<[string, string]> = [];
  const host: AgentHost = {
    owns: (id) => id in answers, has: (id) => id in answers, hasSession: async (id) => id in answers, reattach: async () => false,
    inputReady: () => true, kill: () => {}, send: async () => "sent",
    setModel: async (id, model) => { asked.push([id, model]); return answers[id]!; },
  };
  cleanups.push(addHost(host));
  const spawned: string[] = [];
  const terminals = {
    has: () => false, hasSession: async () => false, reattach: async () => false, write() {}, resize() {}, attach() { return null; },
    inputReady: () => true, lastInputAt: () => undefined, lastOutputAt: () => undefined, dialogOn: async () => false, kill: () => {},
    spawn: (s: { id: string }) => { spawned.push(s.id); },
  };
  const accounts = { root: join(root, "accounts"), defaultDir: join(root, "claude"), defaultClaudeJson: join(root, ".claude.json") };
  await mkdir(accounts.root, { recursive: true });
  const run = madeUpRun();
  const app = Fastify();
  cleanups.push(() => app.close());
  registerAgentApi(app, {
    terminals: terminals as any, store, hub, workspaceDir: root, chief, accounts, // eslint-disable-line @typescript-eslint/no-explicit-any
    relaunchPersistent: async () => "relaunched",
    codexLogin: { run: () => run, program: () => ({ bin: "/made-up/codex", pathDir: null }) },
  });
  const set = (id: string, model: unknown, headers: Record<string, string> = user) =>
    app.inject({ method: "POST", url: `/api/agents/${id}/model`, headers, payload: { model } });
  const told = () => events.filter((e) => e.type === "agent-model");
  const runModel = async (id: string) => (await store.load(id))?.runModel;
  return { root, app, store, set, told, runModel, asked, run, spawned };
}

describe("POST /api/agents/:id/model: a Codex worker", () => {
  it("a live runner takes a Codex name (its set_model); \"default\" clears the record's model; each change goes out as agent-model", async () => {
    const t = await setup([rec({ id: "cx", runModel: "gpt-6.1-sol" })], { live: { cx: { ok: true } } });
    const r = await t.set("cx", "gpt-6.2-astra");
    expect([r.statusCode, r.json()]).toEqual([200, { id: "cx", model: "gpt-6.2-astra" }]);
    expect(t.asked).toEqual([["cx", "gpt-6.2-astra"]]);
    expect(await t.runModel("cx")).toBe("gpt-6.2-astra");
    const d = await t.set("cx", "default");
    expect([d.statusCode, d.json()]).toEqual([200, { id: "cx", model: "default" }]);
    expect(t.asked.at(-1)).toEqual(["cx", "default"]);
    expect(await t.runModel("cx")).toBeUndefined();
    expect(t.told()).toEqual([
      { type: "agent-model", agentId: "cx", model: "gpt-6.2-astra" },
      { type: "agent-model", agentId: "cx", model: "default" },
    ]);
    // A Codex worker never starts in a terminal for a model.
    expect(t.spawned).toEqual([]);
  });

  it("a worker with no live runner: the record has the model for its next start, nothing is asked", async () => {
    const t = await setup([rec({ id: "cx" })]);
    expect((await t.set("cx", "gpt-6-luna")).statusCode).toBe(200);
    expect(t.asked).toEqual([]);
    expect(await t.runModel("cx")).toBe("gpt-6-luna");
    expect(t.told()).toHaveLength(1);
  });

  it("a word that is no Codex name gives 400, with nothing asked, written or told", async () => {
    const t = await setup([rec({ id: "cx", runModel: "gpt-6.1-sol" })], { live: { cx: { ok: true } } });
    for (const m of ["", "gpt 6", "-x", ".x", "a;b", "a".repeat(65), null, 3, undefined, ["gpt-6-luna"]]) {
      const r = await t.set("cx", m);
      expect([m, r.statusCode, r.json().error]).toEqual([m, 400, CODEX_MODEL_REFUSAL]);
    }
    expect([t.asked, t.told(), await t.runModel("cx")]).toEqual([[], [], "gpt-6.1-sol"]);
  });

  it("the runner refuses or gives no answer: 409, and the record keeps its model", async () => {
    const t = await setup([rec({ id: "cr", runModel: "gpt-6.1-sol" }), rec({ id: "cn", runModel: "gpt-6.1-sol" })], {
      live: { cr: { ok: false, why: "refused", text: "not a model name" }, cn: { ok: false, why: "no-answer" } },
    });
    const r = await t.set("cr", "gpt-6.2-sol");
    expect([r.statusCode, r.json().error]).toEqual([409, "Codex refused the model: not a model name"]);
    const n = await t.set("cn", "gpt-6.2-sol");
    expect([n.statusCode, n.json().error]).toEqual([409, "The agent did not answer. Try again."]);
    expect([await t.runModel("cr"), await t.runModel("cn"), t.told()]).toEqual(["gpt-6.1-sol", "gpt-6.1-sol", []]);
  });

  it("the paired user only; a closed worker gives 409", async () => {
    const t = await setup([rec({ id: "cx" }), rec({ id: "cc", closedAt: 5 })], { live: { cx: { ok: true } } });
    expect((await t.set("cx", "gpt-6-luna", agent("cx"))).statusCode).toBe(403);
    expect((await t.set("cx", "gpt-6-luna", {})).statusCode).toBe(403);
    const c = await t.set("cc", "gpt-6-luna");
    expect([c.statusCode, c.json().error]).toEqual([409, "This agent is closed. Reopen it first."]);
    expect([t.asked, t.told()]).toEqual([[], []]);
  });
});

describe("the login routes with tool \"codex\"", () => {
  const wiring = (root: string, workers = true) => initHeadless({
    agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {},
    host: { runDir: join(root, "hl", "run"), stateDir: join(root, "hl", "state"), unitPrefix: `api-codex-${process.pid}-` },
    accounts: { agent: new LocalTransport({ runDir: join(root, "hl", "run"), unitPrefix: `api-codex-${process.pid}-` }) },
    workers, leads: false, chief: false, chiefStateDir: join(root, "hl", "chief-state"), log: () => {},
  });
  const get = (t: Awaited<ReturnType<typeof setup>>, headers: Record<string, string> = user) =>
    t.app.inject({ method: "GET", url: "/api/accounts/login?tool=codex", headers });

  it("GET: on, why, signedIn and models; with no wiring Codex is not on, and no run starts", async () => {
    vi.stubEnv("AGENT_RUNTIMES", "claude,codex");
    const t = await setup([]);
    const off = await get(t);
    expect([off.statusCode, off.json()]).toEqual([200, { tool: "codex", state: "idle", on: false, why: null, signedIn: null, models: ["default"] }]);
    expect(t.run.starts).toEqual([]);
    wiring(t.root);
    t.run.signedIn = true;
    t.run.models = ["gpt-6-luna", "gpt-5.6-luna", "bad id"];
    const on = await get(t);
    // The ids of the status line, after "default" (the runner reads them as the agents' account).
    expect(on.json()).toEqual({ tool: "codex", state: "idle", on: true, why: null, signedIn: true, models: ["default", "gpt-6-luna", "gpt-5.6-luna"] });
    expect(t.run.starts.map((s) => s.mode)).toEqual(["status"]);
    expect(JSON.parse(t.run.starts[0]!.args[4]!)).toEqual({ bin: "/made-up/codex" });
  });

  it("GET: the switch AGENT_RUNTIMES without codex, and the workers' switch off, give the reason", async () => {
    vi.stubEnv("AGENT_RUNTIMES", "claude");
    const t = await setup([]);
    wiring(t.root);
    expect((await get(t)).json()).toEqual({ tool: "codex", state: "idle", on: false, why: WHY_TERMINAL.codexOff, signedIn: null, models: ["default"] });
    endHeadless();
    vi.stubEnv("AGENT_RUNTIMES", "claude,codex");
    wiring(t.root, false);
    expect((await get(t)).json()).toMatchObject({ on: true, why: WHY_TERMINAL.codexWorkersOff });
  });

  it("POST login starts the sign-in and gives the link and the code; a second press joins it; fresh starts a new one; only the default account", async () => {
    const t = await setup([]);
    const start = (payload: Record<string, unknown>, id = "default") =>
      t.app.inject({ method: "POST", url: `/api/accounts/${id}/login`, headers: user, payload: { tool: "codex", ...payload } });
    const a = await start({});
    expect(a.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ tool: "codex", state: "waiting", url: URL_OK, code: CODE });
    expect(a.json().leftMs).toBeGreaterThan(14 * 60_000);
    expect((await start({})).json()).toMatchObject({ state: "waiting", code: CODE });
    expect(t.run.starts.map((s) => s.mode)).toEqual(["login"]);
    expect((await start({ fresh: true })).json()).toMatchObject({ state: "waiting" });
    expect(t.run.starts.map((s) => s.mode)).toEqual(["login", "login"]);
    const other = await start({}, "work");
    expect([other.statusCode, other.json().error]).toEqual([400, "Codex has one sign-in: the default one."]);
    expect(t.run.starts).toHaveLength(2);
  });

  it("/code gives 400 (the code goes on the vendor's page); /cancel ends the run and gives idle; logout gives signedOut", async () => {
    const t = await setup([]);
    await t.app.inject({ method: "POST", url: "/api/accounts/default/login", headers: user, payload: { tool: "codex" } });
    const code = await t.app.inject({ method: "POST", url: "/api/accounts/login/code", headers: user, payload: { tool: "codex", code: CODE } });
    expect([code.statusCode, code.json().error]).toEqual([400, "Type the Codex code on the sign-in page, not here."]);
    const ends = t.run.ends;
    const cancel = await t.app.inject({ method: "POST", url: "/api/accounts/login/cancel", headers: user, payload: { tool: "codex" } });
    expect([cancel.statusCode, cancel.json()]).toEqual([200, { tool: "codex", state: "idle" }]);
    for (let i = 0; i < 50 && t.run.ends === ends; i++) await wait(5);
    expect(t.run.ends).toBeGreaterThan(ends);
    const out = await t.app.inject({ method: "POST", url: "/api/accounts/default/logout", headers: user, payload: { tool: "codex" } });
    expect([out.statusCode, out.json()]).toEqual([200, { tool: "codex", signedOut: true }]);
    expect(t.run.starts.at(-1)!.mode).toBe("logout");
    const work = await t.app.inject({ method: "POST", url: "/api/accounts/work/logout", headers: user, payload: { tool: "codex" } });
    expect(work.statusCode).toBe(400);
  });

  it("an unknown tool gives 400 on each route", async () => {
    const t = await setup([]);
    const bad = [
      t.app.inject({ method: "GET", url: "/api/accounts/login?tool=gemini", headers: user }),
      t.app.inject({ method: "POST", url: "/api/accounts/default/login", headers: user, payload: { tool: "gemini" } }),
      t.app.inject({ method: "POST", url: "/api/accounts/login/code", headers: user, payload: { tool: 5, code: "x" } }),
      t.app.inject({ method: "POST", url: "/api/accounts/login/cancel", headers: user, payload: { tool: "Codex" } }),
      t.app.inject({ method: "POST", url: "/api/accounts/default/logout", headers: user, payload: { tool: ["codex"] } }),
    ];
    for (const r of await Promise.all(bad)) expect([r.statusCode, r.json().error]).toEqual([400, "unknown tool"]);
    expect(t.run.starts).toEqual([]);
  });

  it("with the pairing on, an agent (also with its own token) and a request with no user token are refused; no run starts", async () => {
    const t = await setup([rec({ id: "w1", runtime: undefined, host: undefined })]);
    for (const headers of [agent("w1"), {}, { [USER_HEADER]: "wrong" }]) {
      const rs = await Promise.all([
        t.app.inject({ method: "GET", url: "/api/accounts/login?tool=codex", headers }),
        t.app.inject({ method: "POST", url: "/api/accounts/default/login", headers, payload: { tool: "codex" } }),
        t.app.inject({ method: "POST", url: "/api/accounts/login/cancel", headers, payload: { tool: "codex" } }),
        t.app.inject({ method: "POST", url: "/api/accounts/default/logout", headers, payload: { tool: "codex" } }),
      ]);
      expect(rs.map((r) => r.statusCode)).toEqual([403, 403, 403, 403]);
    }
    expect(t.run.starts).toEqual([]);
  });

  it("with no pairing (no gate), the routes answer", async () => {
    const t = await setup([], { chief: false });
    const r = await t.app.inject({ method: "POST", url: "/api/accounts/default/login", payload: { tool: "codex" } });
    expect(r.json()).toMatchObject({ tool: "codex", state: "waiting" });
  });
});
