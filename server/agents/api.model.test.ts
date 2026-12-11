// server/agents/api.model.test.ts — POST /api/agents/:id/model: the user changes the model of an
// agent. The paired user only (an agent is refused, also a lead for its own worker). A program with
// no terminal is asked (set_model, a fake host here); one with a terminal starts again with its
// conversation; one that does not run gets the model at its next start. A refusal writes nothing.
import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAgentApi } from "./api.js";
import { CODEX_MODEL_REFUSAL } from "./model.js";
import { addHost, type AgentHost, type SetModelResult } from "./host.js";
import { claudeRuntime } from "./runtimes/claude.js";
import { SessionStore, type AgentRecord } from "./store.js";
import { withTypingLock } from "../issues/reply.js";
import { EventHub, type ConsoleEvent } from "../events.js";
import { makeGate } from "../chief/gate.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, USER_HEADER } from "../chief/auth.js";

const UT = "user-token";
const rec = (over: Partial<AgentRecord> & { id: string }): AgentRecord => ({
  label: over.id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: "SID",
  hookToken: `tok-${over.id}`, status: "idle", createdAt: 1, model: "opus", runModel: "opus", ...over,
});
const agent = (id: string) => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });
const user = { [USER_HEADER]: UT };
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.reverse()) await c(); cleanups = []; vi.restoreAllMocks(); });

type Relaunch = "relaunched" | "waits" | "gone" | "failed";
// live: the ids with a program in a terminal; dialog: those with a question on the screen. headless: the ids of the fake host, with its answer.
// answerAfter: the time (ms) that the fake host takes for a model.
async function setup(recs: AgentRecord[], o: { onKill?: (store: SessionStore, id: string) => Promise<void>; live?: string[]; dialog?: string[]; headless?: Record<string, SetModelResult>; answerAfter?: Record<string, number>; relaunch?: Relaunch; kills?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "model-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
  const store = new SessionStore(join(root, "store"));
  for (const r of recs) await store.save(r);
  const hub = new EventHub();
  const events: ConsoleEvent[] = [];
  hub.subscribe((e) => events.push(e));
  const chief = makeGate({
    misconfigured: null, userAuth: "log",
    deps: { devices: { verify: async (t: string) => (t === UT ? { label: "phone", createdAt: 1, lastUsedAt: 1 } : null) }, agents: store },
  });
  const live = new Set(o.live ?? []);
  const killed: string[] = [];
  const spawned: Array<{ id: string; args: string[]; env?: Record<string, string> }> = [];
  const terminals = {
    has: (id: string) => live.has(id), hasSession: async (id: string) => live.has(id), reattach: async () => false,
    write() {}, resize() {}, attach() { return null; }, inputReady: () => true, lastInputAt: () => undefined, lastOutputAt: () => undefined,
    dialogOn: async (id: string) => (o.dialog ?? []).includes(id),
    kill: (id: string) => {
      killed.push(id);
      if (o.onKill) void o.onKill(store, id).then(() => live.delete(id));
      else if (o.kills !== false) live.delete(id);
    },
    spawn: (s: { id: string; args: string[]; env?: Record<string, string> }) => { spawned.push(s); live.add(s.id); },
  };
  const asked: Array<[string, string]> = [];
  const open = { now: 0, most: 0 }; // the questions with no answer yet
  const answers = o.headless ?? {};
  const host: AgentHost = {
    owns: (id) => id in answers, has: (id) => id in answers, hasSession: async (id) => id in answers, reattach: async () => false,
    inputReady: () => true, kill: (id) => { killed.push(id); }, send: async () => "sent",
    setModel: async (id, model) => {
      asked.push([id, model]);
      open.most = Math.max(open.most, ++open.now);
      await new Promise((r) => setTimeout(r, o.answerAfter?.[model] ?? 0));
      open.now--;
      return answers[id]!;
    },
  };
  cleanups.push(addHost(host));
  const relaunched: Array<[string, string | undefined]> = [];
  // The logins of the test: the main one and "work".
  const accounts = { root: join(root, "accounts"), defaultDir: join(root, "claude"), defaultClaudeJson: join(root, ".claude.json") };
  await mkdir(join(accounts.root, "work"), { recursive: true });
  const app = Fastify();
  cleanups.push(() => app.close());
  registerAgentApi(app, {
    terminals: terminals as any, store, hub, workspaceDir: root, chief, accounts,
    // The record has the new model when the relaunch reads it.
    relaunchPersistent: async (id: string) => { relaunched.push([id, (await store.load(id))?.model]); return o.relaunch ?? "relaunched"; },
  });
  const set = (id: string, model: unknown, headers: Record<string, string> = user) =>
    app.inject({ method: "POST", url: `/api/agents/${id}/model`, headers, payload: { model } });
  const move = (id: string, account: string) =>
    app.inject({ method: "POST", url: `/api/agents/${id}/account`, headers: user, payload: { account } });
  const models = async (id: string) => { const r = await store.load(id); return [r?.model, r?.runModel]; };
  const told = () => events.filter((e) => e.type === "agent-model");
  return { root, store, set, move, models, told, asked, answers, open, killed, spawned, relaunched, live };
}

describe("POST /api/agents/:id/model: who", () => {
  it("the paired user only: an agent is refused, also a lead for its own worker and an agent for itself", async () => {
    const t = await setup([
      rec({ id: "fleet-master", kind: "fleet-master" }), rec({ id: "lead-a", kind: "lead", area: "a" }), rec({ id: "wa", spawnedBy: "lead-a" }),
    ], { headless: { wa: { ok: true }, "lead-a": { ok: true } } });
    for (const [id, by] of [["wa", "lead-a"], ["wa", "wa"], ["wa", "fleet-master"], ["lead-a", "lead-a"], ["lead-a", "fleet-master"]] as const) {
      const r = await t.set(id, "fable", agent(by));
      expect([id, by, r.statusCode]).toEqual([id, by, 403]);
    }
    expect((await t.set("wa", "fable", {})).statusCode).toBe(403);
    expect((await t.set("wa", "fable", { [USER_HEADER]: "wrong" })).statusCode).toBe(403);
    expect([t.asked, t.told(), await t.models("wa"), await t.models("lead-a")]).toEqual([[], [], ["opus", "opus"], ["opus", "opus"]]);
  });
});

describe("POST /api/agents/:id/model: what", () => {
  it("refuses a word that is no model, an unknown agent and the Coordinator", async () => {
    const t = await setup([rec({ id: "w1" }), rec({ id: "coordinator", kind: "coordinator", model: undefined, runModel: "sonnet" })],
      { headless: { w1: { ok: true }, coordinator: { ok: true } } });
    for (const m of ["gpt", "", "OPUS", "opus; x", null, 3, undefined, ["opus"]]) {
      const r = await t.set("w1", m);
      expect([m, r.statusCode, r.json().error]).toEqual([m, 400, "model must be one of fable, opus, sonnet, haiku"]);
    }
    expect((await t.set("ghost", "opus")).statusCode).toBe(404);
    expect((await t.set("..%2Fx", "opus")).statusCode).toBe(404);
    const co = await t.set("coordinator", "opus");
    expect([co.statusCode, co.json().error]).toEqual([400, "The Coordinator has a fixed model."]);
    expect([t.asked, t.told(), await t.models("w1"), await t.models("coordinator")]).toEqual([[], [], ["opus", "opus"], [undefined, "sonnet"]]);
  });

  // A Codex worker: a Codex model name, or "default" (its sign-in's own model). Its pick is runModel;
  // "default" is no runModel. One that runs is asked first (set_model of the runner).
  it("a Codex worker: a Codex name is stored as runModel, \"default\" stores none, a bad name is refused", async () => {
    const t = await setup([rec({ id: "cx", runtime: "codex", model: undefined, runModel: undefined })]);
    for (const m of ["gpt 6", "", "../x", "-x", 3, null, "a".repeat(80)]) {
      const r = await t.set("cx", m);
      expect([m, r.statusCode, r.json().error]).toEqual([m, 400, CODEX_MODEL_REFUSAL]);
    }
    expect(await t.models("cx")).toEqual([undefined, undefined]);
    const a = await t.set("cx", "gpt-6.2-astra");
    expect([a.statusCode, a.json()]).toEqual([200, { id: "cx", model: "gpt-6.2-astra" }]);
    expect(await t.models("cx")).toEqual([undefined, "gpt-6.2-astra"]);
    const d = await t.set("cx", "default");
    expect([d.statusCode, d.json()]).toEqual([200, { id: "cx", model: "default" }]);
    expect(await t.models("cx")).toEqual([undefined, undefined]);
    expect(t.asked).toEqual([]);
    expect(t.told()).toEqual([
      { type: "agent-model", agentId: "cx", model: "gpt-6.2-astra" },
      { type: "agent-model", agentId: "cx", model: "default" },
    ]);
  });

  it("a Codex worker that runs: the runner is asked; its refusal writes nothing", async () => {
    const t = await setup([
      rec({ id: "cx", runtime: "codex", model: undefined, runModel: undefined }),
      rec({ id: "cy", runtime: "codex", model: undefined, runModel: "gpt-6-luna" }),
      rec({ id: "cz", runtime: "codex", model: undefined, runModel: undefined, status: "done", closedAt: 5 }),
    ], { headless: { cx: { ok: true }, cy: { ok: false, why: "refused", text: "unknown model" } } });
    expect((await t.set("cx", "gpt-6.1-sol")).statusCode).toBe(200);
    expect(await t.models("cx")).toEqual([undefined, "gpt-6.1-sol"]);
    const no = await t.set("cy", "gpt-6.2-sol");
    expect([no.statusCode, no.json().error]).toEqual([409, "Codex refused the model: unknown model"]);
    expect(await t.models("cy")).toEqual([undefined, "gpt-6-luna"]);
    t.answers.cy = { ok: false, why: "no-answer" };
    const late = await t.set("cy", "gpt-6.2-sol");
    expect([late.statusCode, late.json().error]).toEqual([409, "The agent did not answer. Try again."]);
    const closed = await t.set("cz", "gpt-6.2-sol");
    expect([closed.statusCode, closed.json().error]).toEqual([409, "This agent is closed. Reopen it first."]);
    expect(t.asked).toEqual([["cx", "gpt-6.1-sol"], ["cy", "gpt-6.2-sol"], ["cy", "gpt-6.2-sol"]]);
    expect(t.told()).toEqual([{ type: "agent-model", agentId: "cx", model: "gpt-6.1-sol" }]);
  });

  it("refuses a closed agent and a removed lead", async () => {
    const t = await setup([rec({ id: "w1", status: "done", closedAt: 5 }), rec({ id: "lead-a", kind: "lead", area: "a", removedAt: 5, status: "done" })]);
    for (const id of ["w1", "lead-a"]) {
      const r = await t.set(id, "sonnet");
      expect([id, r.statusCode, r.json().error]).toEqual([id, 409, "This agent is closed. Reopen it first."]);
      expect(await t.models(id)).toEqual(["opus", "opus"]);
    }
  });

  it("a lead on the model of its session, with no pick: the same word becomes its pick, and nothing else happens", async () => {
    const t = await setup([rec({ id: "lead-a", kind: "lead", area: "a", model: undefined })], { live: ["lead-a"] });
    expect((await t.set("lead-a", "opus")).json()).toEqual({ id: "lead-a", model: "opus" });
    expect([await t.models("lead-a"), t.relaunched, t.told()]).toEqual([["opus", "opus"], [], []]);
  });

  it("the model that it has already: nothing is asked, started or told", async () => {
    const t = await setup([rec({ id: "w1" }), rec({ id: "w2" })], { live: ["w1"], headless: { w2: { ok: true } } });
    for (const id of ["w1", "w2"]) expect((await t.set(id, "opus")).json()).toEqual({ id, model: "opus" });
    expect([t.asked, t.killed, t.told()]).toEqual([[], [], []]);
  });
});

describe("POST /api/agents/:id/model: an agent with no terminal", () => {
  it("is asked, idle or in a turn, a worker, a lead or the fleet master: no restart, the record and the event have the new model", async () => {
    const t = await setup([
      rec({ id: "w1" }), rec({ id: "w2", status: "running" }), rec({ id: "lead-a", kind: "lead", area: "a", status: "running", model: undefined }), rec({ id: "fleet-master", kind: "fleet-master", model: undefined, runModel: undefined }),
    ], { headless: { w1: { ok: true }, w2: { ok: true }, "lead-a": { ok: true }, "fleet-master": { ok: true } } });
    for (const id of ["w1", "w2", "lead-a", "fleet-master"]) {
      const r = await t.set(id, "sonnet");
      expect([r.statusCode, r.json()]).toEqual([200, { id, model: "sonnet" }]);
      expect(await t.models(id)).toEqual(["sonnet", "sonnet"]);
    }
    expect(t.asked).toEqual([["w1", "sonnet"], ["w2", "sonnet"], ["lead-a", "sonnet"], ["fleet-master", "sonnet"]]);
    expect(t.told()).toEqual(["w1", "w2", "lead-a", "fleet-master"].map((agentId) => ({ type: "agent-model", agentId, model: "sonnet" })));
    expect([t.killed, t.spawned, t.relaunched]).toEqual([[], [], []]);
    expect((await t.store.load("w2"))?.status).toBe("running");
  });

  it("a refusal or no answer: 409 with one line, and nothing is written", async () => {
    const t = await setup([rec({ id: "w1" }), rec({ id: "w2" }), rec({ id: "w3" })], {
      headless: { w1: { ok: false, why: "refused", text: "Model fable is not available for this login" }, w2: { ok: false, why: "no-answer" }, w3: { ok: false, why: "refused" } },
    });
    const errors: Record<string, string> = {
      w1: "Claude refused the model: Model fable is not available for this login",
      w2: "The agent did not answer. Try again.",
      w3: "Claude refused the model.",
    };
    for (const [id, error] of Object.entries(errors)) {
      const r = await t.set(id, "fable");
      expect([id, r.statusCode, r.json().error]).toEqual([id, 409, error]);
      expect(await t.models(id)).toEqual(["opus", "opus"]);
    }
    expect(t.told()).toEqual([]);
  });

  it.each(["haiku", "opus"])("two presses at one time for one agent go one after the other: the last one counts (opus, then sonnet and %s)", async (last) => {
    const t = await setup([rec({ id: "w1" })], { headless: { w1: { ok: true } }, answerAfter: { sonnet: 150 } });
    const first = Promise.resolve(t.set("w1", "sonnet")); // the request goes when a Promise takes it
    await vi.waitFor(() => expect(t.asked).toEqual([["w1", "sonnet"]]));
    const [a, b] = await Promise.all([first, t.set("w1", last)]);
    expect([a.statusCode, b.statusCode, b.json()]).toEqual([200, 200, { id: "w1", model: last }]);
    expect([t.asked, t.open.most]).toEqual([[["w1", "sonnet"], ["w1", last]], 1]);
    expect(await t.models("w1")).toEqual([last, last]);
    expect(t.told().map((e) => (e as { model: string }).model)).toEqual(["sonnet", last]);
  });

  it("after no answer the program can have taken the model late: a press on the old model asks it again", async () => {
    const t = await setup([rec({ id: "w1" })], { headless: { w1: { ok: false, why: "no-answer" } } });
    expect((await t.set("w1", "sonnet")).statusCode).toBe(409);
    t.answers.w1 = { ok: true };
    expect((await t.set("w1", "opus")).statusCode).toBe(200);
    expect(t.asked).toEqual([["w1", "sonnet"], ["w1", "opus"]]);
    expect(await t.models("w1")).toEqual(["opus", "opus"]);
    // It said yes: the record is sure again, so the same model asks nothing.
    expect((await t.set("w1", "opus")).statusCode).toBe(200);
    expect(t.asked).toHaveLength(2);
  });

  it("a refusal after no answer does not make the record sure: a press on the old model still asks", async () => {
    const t = await setup([rec({ id: "w1" })], { headless: { w1: { ok: false, why: "no-answer" } } });
    expect((await t.set("w1", "sonnet")).statusCode).toBe(409);
    t.answers.w1 = { ok: false, why: "refused", text: "no" };
    expect((await t.set("w1", "fable")).statusCode).toBe(409);
    t.answers.w1 = { ok: true };
    expect((await t.set("w1", "opus")).statusCode).toBe(200);
    expect(t.asked).toEqual([["w1", "sonnet"], ["w1", "fable"], ["w1", "opus"]]);
  });

  it("a lead that leaves its terminal while the pick waits: its new program is asked", async () => {
    const t = await setup([rec({ id: "lead-a", kind: "lead", area: "a" })]);
    let free = () => {};
    const held = withTypingLock("lead-a", () => new Promise<void>((r) => { free = r; }));
    const r = t.set("lead-a", "sonnet");
    await wait(40);
    t.answers["lead-a"] = { ok: true };
    free();
    await held;
    expect([(await r).statusCode, t.asked, await t.models("lead-a")]).toEqual([200, [["lead-a", "sonnet"]], ["sonnet", "sonnet"]]);
  });

  it("two agents at one time: no one waits for the other", async () => {
    const t = await setup([rec({ id: "w1" }), rec({ id: "w2" })], { headless: { w1: { ok: true }, w2: { ok: true } }, answerAfter: { sonnet: 150 } });
    await Promise.all([t.set("w1", "sonnet"), t.set("w2", "sonnet")]);
    expect([t.open.most, await t.models("w1"), await t.models("w2")]).toEqual([2, ["sonnet", "sonnet"], ["sonnet", "sonnet"]]);
  });
});

describe("POST /api/agents/:id/model: an agent with a terminal", () => {
  it("an idle worker starts again with its conversation and the new model", async () => {
    const t = await setup([rec({ id: "w1" })], { live: ["w1"] });
    const r = await t.set("w1", "sonnet");
    expect([r.statusCode, r.json()]).toEqual([200, { id: "w1", model: "sonnet" }]);
    expect(t.killed).toEqual(["w1"]);
    expect(t.spawned).toHaveLength(1);
    const args = t.spawned[0]!.args.join(" ");
    expect(args).toMatch(/--model[ =]sonnet/);
    expect(args).toMatch(/--resume[ =]SID/);
    expect(await t.models("w1")).toEqual(["sonnet", "sonnet"]);
    expect(t.told()).toEqual([{ type: "agent-model", agentId: "w1", model: "sonnet" }]);
  });

  it("a worker that works is refused: its turn goes on and nothing is written", async () => {
    const t = await setup([rec({ id: "w1", status: "running" })], { live: ["w1"] });
    const r = await t.set("w1", "sonnet");
    expect([r.statusCode, r.json().error]).toEqual([409, "The agent works now. Try again when it is idle."]);
    expect([t.killed, t.told(), await t.models("w1")]).toEqual([[], [], ["opus", "opus"]]);
  });

  it("an agent with a question on its screen is refused, also when its status is idle: the question stays", async () => {
    const t = await setup([rec({ id: "w1" }), rec({ id: "lead-a", kind: "lead", area: "a" })], { live: ["w1", "lead-a"], dialog: ["w1", "lead-a"] });
    for (const id of ["w1", "lead-a"]) {
      const r = await t.set(id, "sonnet");
      expect([r.statusCode, r.json().error, await t.models(id)]).toEqual([409, "The agent waits for your answer. Answer it first.", ["opus", "opus"]]);
    }
    expect([t.killed, t.relaunched, t.told()]).toEqual([[], [], []]);
  });

  it("the menu of a limit is no question: a model at its limit is a reason to pick another", async () => {
    const stop = { why: "limit" as const, text: "limit", at: 1 };
    const t = await setup([rec({ id: "w1", stop }), rec({ id: "lead-a", kind: "lead", area: "a", stop })], { live: ["w1", "lead-a"], dialog: ["w1", "lead-a"] });
    expect([(await t.set("w1", "sonnet")).statusCode, (await t.set("lead-a", "sonnet")).statusCode]).toEqual([200, 200]);
    expect([t.killed, t.relaunched]).toEqual([["w1"], [["lead-a", "sonnet"]]]);
  });

  it("a worker whose program does not end: refused, and the record has its old model again", { timeout: 30_000 }, async () => {
    const t = await setup([rec({ id: "w1" })], { live: ["w1"], kills: false });
    const r = await t.set("w1", "sonnet");
    expect([r.statusCode, r.json().error]).toEqual([409, "The restart did not work. Try again."]);
    expect([t.spawned, t.told(), await t.models("w1")]).toEqual([[], [], ["opus", "opus"]]);
  });

  it("a lead and the fleet master go through the relaunch, now or when they are idle", async () => {
    for (const relaunch of ["relaunched", "waits"] as const) {
      const t = await setup([rec({ id: "lead-a", kind: "lead", area: "a", model: undefined }), rec({ id: "fleet-master", kind: "fleet-master", model: undefined, runModel: undefined })],
        { live: ["lead-a", "fleet-master"], relaunch });
      for (const id of ["lead-a", "fleet-master"]) {
        const r = await t.set(id, "fable");
        expect([r.statusCode, r.json()]).toEqual([200, { id, model: "fable" }]);
        expect(await t.models(id)).toEqual(["fable", "fable"]);
      }
      expect(t.relaunched).toEqual([["lead-a", "fable"], ["fleet-master", "fable"]]);
      expect([t.killed, t.told().length]).toEqual([[], 2]);
    }
  });

  it("a relaunch that waits is in the record, and a press on the same model asks for it again", async () => {
    const t = await setup([rec({ id: "lead-a", kind: "lead", area: "a" })], { live: ["lead-a"], relaunch: "waits" });
    await t.set("lead-a", "haiku");
    expect((await t.store.load("lead-a"))?.modelWaits).toBe(true);
    expect((await t.set("lead-a", "haiku")).statusCode).toBe(200);
    expect(t.relaunched).toEqual([["lead-a", "haiku"], ["lead-a", "haiku"]]);
  });

  it("a worker that is closed while it starts again does not start", async () => {
    const t = await setup([rec({ id: "w1" })], { live: ["w1"], onKill: (store, id) => store.patch(id, { closedAt: 5, status: "done" }) });
    expect((await t.set("w1", "sonnet")).statusCode).toBe(200);
    expect([t.killed, t.spawned, (await t.store.load("w1"))?.status]).toEqual([["w1"], [], "done"]);
  });

  it("a relaunch that fails: refused, and the record has its old model again", async () => {
    for (const relaunch of ["failed", "gone"] as const) {
      const t = await setup([rec({ id: "lead-a", kind: "lead", area: "a", model: undefined })], { live: ["lead-a"], relaunch });
      const r = await t.set("lead-a", "fable");
      expect([r.statusCode, r.json().error]).toEqual([409, "The restart did not work. Try again."]);
      expect([t.told(), await t.models("lead-a")]).toEqual([[], [undefined, "opus"]]);
    }
  });
});

describe("POST /api/agents/:id/model: an agent that does not run", () => {
  it("a stopped one, a failed one and one that waits for a login: the record only", async () => {
    const t = await setup([
      rec({ id: "w1", status: "done" }), rec({ id: "w2", status: "error" }), rec({ id: "w3", sessionId: null, runModel: undefined, waitsLogin: { until: null, prompt: "p" } }), rec({ id: "lead-a", kind: "lead", area: "a", status: "done" }),
    ]);
    for (const id of ["w1", "w2", "w3", "lead-a"]) {
      const r = await t.set(id, "haiku");
      expect([id, r.statusCode, r.json()]).toEqual([id, 200, { id, model: "haiku" }]);
      expect(await t.models(id)).toEqual(["haiku", "haiku"]);
    }
    expect([t.killed, t.spawned, t.relaunched, t.told().length]).toEqual([[], [], [], 4]);
    expect((await t.store.load("w3"))?.waitsLogin).toEqual({ until: null, prompt: "p" });
  });
});

// A restart takes time: the old program ends first. What the user does in that time counts too.
describe("a login move and a model change of one worker at one time", () => {
  it("each order of the two, at the end of the old program or at the new start: the last start has the new login and the new model", async () => {
    for (const first of ["login", "model"] as const) for (const at of ["end", "start"] as const) {
      const t = await setup([rec({ id: "w1" })], { live: ["w1"], onKill: () => wait(40) });
      // The start has read the record when it asks this.
      const starts = vi.spyOn(claudeRuntime, "canResume").mockClear().mockImplementation(async () => { await wait(40); return true; });
      const model = () => t.set("w1", "sonnet");
      const login = () => t.move("w1", "work");
      const a = (first === "login" ? login : model)();
      await vi.waitFor(() => expect(at === "end" ? t.killed : starts.mock.calls).toHaveLength(1), { interval: 5 });
      const b = (first === "login" ? model : login)();
      expect([(await a).statusCode, (await b).statusCode].sort()).toEqual([200, 202]);
      const last = t.spawned.at(-1)!;
      expect([first, at, last.args.join(" ").match(/--model[ =](\w+)/)?.[1], last.env?.CLAUDE_CONFIG_DIR]).toEqual([first, at, "sonnet", join(t.root, "accounts", "work")]);
      const r = await t.store.load("w1");
      expect([r?.account, r?.model, r?.runModel]).toEqual(["work", "sonnet", "sonnet"]);
    }
  });

  it("a lead that a relaunch starts again: the pick waits for that start, then the lead starts with it", async () => {
    const t = await setup([rec({ id: "lead-a", kind: "lead", area: "a" })]);
    let go!: () => void;
    const relaunch = withTypingLock("lead-a", async () => { await new Promise<void>((r) => { go = r; }); t.live.add("lead-a"); });
    const pick = t.set("lead-a", "haiku");
    await wait(30);
    go(); await relaunch;
    expect((await pick).statusCode).toBe(200);
    expect(t.relaunched).toEqual([["lead-a", "haiku"]]);
  });
});
