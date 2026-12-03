// server/chief/messages/api.test.ts — the /api/messages routes: a small Fastify app with the
// real gate and a real store in a temp dir (the pairs table: pairs.test.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { MSG_REFUSED } from "../access.js";
import { makeChiefCore } from "../boot.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, CONSOLE_HEADER, DeviceStore, USER_HEADER } from "../auth.js";
import { CHIEF_ERR, makeGate } from "../gate.js";
import { chiefFlag } from "../paths.js";
import { MSG_ERR, registerMessagesApi, type MessagesApiDeps } from "./api.js";
import { MessageDeliverer } from "./deliver.js";
import { makeSenderOf, setupMessages, startMessagePurge, type SetupMessagesDeps } from "./setup.js";
import { MessageStore } from "./store.js";

const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: `${id} title`, repo: "/ws/demo", worktree: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
const base = (): Map<string, AgentRecord> => new Map([
  rec("fleet-master", { kind: "fleet-master", repo: "", label: "Master" }),
  rec("lead-a", { kind: "lead", repo: "", label: "App lead" }),
  rec("lead-gone", { kind: "lead", repo: "", label: "Old lead" }),
  rec("lead-removed", { kind: "lead", repo: "", label: "Removed lead", ...({ removedAt: 9 } as object) }),
  rec("coordinator", { kind: "coordinator", repo: "", label: "Coordinator" }),
  rec("w-a", { spawnedBy: "lead-a", label: "Worker A", status: "running" }),
  rec("w-m", { spawnedBy: "fleet-master", label: "Worker M", runtime: "codex" }),
  rec("w-free", { label: "Free worker" }),
  rec("w-closed", { spawnedBy: "lead-a", label: "Closed worker", closedAt: 5 }),
].map((r) => [r.id, r]));

type H = Record<string, string>;
const agentHdr = (id: string): H => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });
const MIN = 60_000;
const DAY = 24 * 3_600_000;
const T0 = Date.parse("2026-11-30T10:00:00Z");

let dir: string;
let app: FastifyInstance;
let store: MessageStore;
let records: Map<string, AgentRecord>;
let userHdr: H;
let clock: number;
let kick: ReturnType<typeof vi.fn>;
let devices: DeviceStore;

type Opts = { misconfigured?: string | null; live?: (id: string) => boolean; inbox?: (id: string) => boolean; consoleToken?: string };
let opts: Opts = {};

async function build(o: Opts = {}) {
  opts = o;
  if (app) await app.close();
  store = new MessageStore(join(dir, "messages"), { now: () => clock });
  const agents = {
    load: async (id: string) => { const r = records.get(id); return r ? { ...r } : null; },
    list: async () => [...records.values()].map((r) => ({ ...r })),
  };
  const gate = makeGate({
    misconfigured: o.misconfigured ?? null, userAuth: "log",
    deps: { devices, agents, ...(o.consoleToken ? { consoleToken: { verify: (t: string) => t === o.consoleToken } } : {}) },
  });
  kick = vi.fn();
  const d: MessagesApiDeps = {
    gate, store, agents, deliverer: { kick },
    inboxFor: (id) => ((opts.inbox ?? (() => true))(id) ? {} : undefined),
    isLive: async (id) => (opts.live ?? (() => true))(id),
    areaKnown: async (a) => a === "a" || a === "removed",
    now: () => clock,
  };
  app = Fastify();
  registerMessagesApi(app, d);
  await app.ready();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "chief-msg-api-"));
  clock = T0;
  records = base();
  devices = new DeviceStore(join(dir, "user-devices.json"));
  userHdr = { [USER_HEADER]: await devices.add("laptop") };
  await build();
});
afterEach(async () => {
  await app.close();
  app = undefined as unknown as FastifyInstance;
  rmSync(dir, { recursive: true, force: true });
});

const send = (headers: H, payload: unknown) => app.inject({ method: "POST", url: "/api/messages", headers, payload: payload as object });
const get = (url: string, headers: H) => app.inject({ method: "GET", url, headers });

describe("POST /api/messages: the answers", () => {
  it("to a worker: 200 {id, state: stored, note} with the worker note; the deliverer is kicked", async () => {
    const res = await send(agentHdr("lead-a"), { to: "w-a", text: "rebase on main" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { id: string };
    expect(body).toEqual({ id: expect.stringMatching(/^m_[0-9a-z]{8}$/), state: "stored", note: "Stored. Worker A gets it now." });
    expect(kick).toHaveBeenCalledTimes(1);
    const [m] = await store.list({ limit: 5 });
    expect(m).toMatchObject({ id: body.id, from: "lead-a", to: "w-a", state: "stored", text: "rebase on main" });
  });

  it("to the master, a lead or the Coordinator: the note says when its turn ends", async () => {
    expect((await send(userHdr, { to: "master", text: "t" })).json()).toMatchObject({ state: "stored", note: "Stored. Master gets it when its turn ends." });
    expect((await send(userHdr, { to: "lead:a", text: "t" })).json()).toMatchObject({ note: "Stored. App lead gets it when its turn ends." });
    expect((await send(agentHdr("fleet-master"), { to: "coordinator", text: "t" })).json()).toMatchObject({ note: "Stored. Coordinator gets it when its turn ends." });
  });

  it("a stopped receiver: 202 {id, state: waiting, reason, note}, one reason for each stop", async () => {
    const cases: [Partial<AgentRecord>, string, Opts?][] = [
      [{ stop: { why: "limit", text: "x", at: 1 } }, "usage limit"],
      [{ stop: { why: "model", text: "x", at: 1 } }, "model not available"],
      [{ stop: { why: "login", text: "x", at: 1 } }, "waits for sign-in"],
      [{ waitsLogin: { until: null, prompt: "p" } }, "waits for sign-in"],
      [{ status: "done" }, "not running"],
      [{ status: "error" }, "not running"],
      [{}, "not running", { live: (id) => id !== "w-free" }],
    ];
    for (const [patch, reason, o] of cases) {
      records = base();
      records.set("w-free", { ...records.get("w-free")!, ...patch });
      await build(o ?? {});
      const res = await send(agentHdr("fleet-master"), { to: "w-free", text: "t" });
      expect(res.statusCode, reason).toBe(202);
      expect(res.json()).toEqual({
        id: expect.stringMatching(/^m_/), state: "waiting", reason,
        note: `Stored. Free worker is stopped (${reason}). It gets the message when it runs again.`,
      });
      const [m] = await store.list({ limit: 1 });
      expect(m).toMatchObject({ state: "waiting", reason, to: "w-free" });
    }
  });

  it("a lead with no inbox, or with no live session: 202 not running", async () => {
    await build({ inbox: (id) => id !== "lead-a" });
    expect((await send(userHdr, { to: "lead:a", text: "t" })).json()).toMatchObject({ state: "waiting", reason: "not running" });
    await build({ live: (id) => id !== "lead-a" });
    expect((await send(userHdr, { to: "lead:a", text: "t" })).json()).toMatchObject({ state: "waiting", reason: "not running" });
  });

  it("404 for a name that is no agent; nothing stored", async () => {
    for (const to of ["nobody", "lead:zz", "lead:BAD!", "../x", "lead:"]) {
      const res = await send(userHdr, { to, text: "t" });
      expect(res.statusCode, to).toBe(404);
      expect(res.json()).toEqual({ error: `no agent "${to}"` });
    }
    expect(await store.list({ limit: 10 })).toEqual([]);
  });

  it("409 for a closed agent, a removed lead and a lead of an area that is gone; nothing stored", async () => {
    for (const [to, title] of [["w-closed", "Closed worker"], ["lead-removed", "Removed lead"], ["lead:removed", "Removed lead"], ["lead-gone", "Old lead"]]) {
      const res = await send(userHdr, { to, text: "t" });
      expect(res.statusCode, to).toBe(409);
      expect(res.json()).toEqual({ error: `${title} is closed. Nothing was stored.` });
    }
    expect(await store.list({ limit: 10 })).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  it("a refused sender to a closed receiver gets the 403 of the rule, not the 409: no state, no title", async () => {
    const cases: [string, string, string][] = [
      ["w-a", "w-closed", MSG_REFUSED.workerNotStarter],
      ["w-free", "lead-removed", MSG_REFUSED.workerNotStarter],
      ["w-free", "lead-gone", MSG_REFUSED.workerNotStarter],
      ["coordinator", "w-closed", MSG_REFUSED.coordinatorToWorker],
    ];
    for (const [from, to, reason] of cases) {
      const res = await send(agentHdr(from), { to, text: "t" });
      expect(res.statusCode, `${from} → ${to}`).toBe(403);
      expect(res.json()).toEqual({ error: reason });
    }
    // The 404 stays first: a name that is no agent is 404 for a refused sender too.
    expect((await send(agentHdr("w-free"), { to: "nobody", text: "t" })).statusCode).toBe(404);
    expect(await store.list({ limit: 10 })).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  it("400 texts: no --to or no text, an empty text, a text that is too long, and \"lead\" with no lead", async () => {
    const cases: [unknown, string][] = [
      [{ text: "t" }, MSG_ERR.shape],
      [{ to: "w-a" }, MSG_ERR.shape],
      [{ to: "", text: "t" }, MSG_ERR.shape],
      [{ to: 7, text: "t" }, MSG_ERR.shape],
      [{ to: "w-a", text: 7 }, MSG_ERR.shape],
      [["w-a", "t"], MSG_ERR.shape],
      [{ to: "w-a", text: "" }, MSG_ERR.empty],
      // Lead order M-5: only control or zero-width characters is empty after the cleaning.
      [{ to: "w-a", text: "\u0007\u0007" }, MSG_ERR.empty],
      [{ to: "w-a", text: "\u200b" }, MSG_ERR.empty],
      [{ to: "w-a", text: "\u200b\n\u0085\u2028\u200d\ufeff\u001b" }, MSG_ERR.empty],
      [{ to: "w-a", text: " \n\r\n  \t " }, MSG_ERR.empty],
      // Each line with its two-space indent: 30 002 characters.
      [{ to: "w-a", text: "x".repeat(30_000) }, MSG_ERR.tooLong],
      // 20 002 characters as sent, 40 003 with the indents.
      [{ to: "w-a", text: "a\n".repeat(10_001) }, MSG_ERR.tooLong],
      [{ to: "lead", text: "t" }, MSG_ERR.lead],
    ];
    for (const [payload, error] of cases) {
      const res = await send(agentHdr("lead-a"), payload);
      expect(res.statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
      expect(res.json()).toEqual({ error });
    }
    expect(MSG_ERR).toMatchObject({
      shape: "give --to and a text", empty: "the text is empty", tooLong: "the text is too long: 30 000 characters at most",
      lead: "\"lead\" names your own lead; a lead or the master names another lead as lead:<area>",
    });
    // 30 000 with the indent is the most: stored, and as it was sent.
    const ok = await send(agentHdr("lead-a"), { to: "w-a", text: "x".repeat(29_998) });
    expect(ok.statusCode).toBe(200);
    expect((await store.list({ limit: 1 }))[0].text).toBe("x".repeat(29_998));
  });

  // Lead order M-4: the limit is checked before the store, and the store holds only the cleaned
  // text (never the blank lines, the spaces at a line end or the control characters of the body).
  it("the store holds the cleaned text: a body of 0.9 MB with a short text stores the short text", async () => {
    const res = await send(agentHdr("lead-a"), { to: "w-a", text: `do X${" ".repeat(500_000)}\n${"\n".repeat(200_000)}\u0007then Y\u001b[2J` });
    expect(res.statusCode).toBe(200);
    const [m] = await store.list({ limit: 1 });
    expect(m.text).toBe("do X\nthen Y[2J");
    expect(m.bytes).toBe(14);
    // Over the limit after the cleaning: refused, and nothing stored.
    const long = await send(agentHdr("lead-a"), { to: "w-a", text: `${"x".repeat(29_999)}\u0007` });
    expect(long.statusCode).toBe(400);
    expect(long.json()).toEqual({ error: MSG_ERR.tooLong });
    expect(await store.list({ limit: 10 })).toHaveLength(1);
  });

  it("console and no-credential callers: 403 agents and the user only", async () => {
    await build({ consoleToken: "c".repeat(43) });
    for (const headers of [{}, { [CONSOLE_HEADER]: "c".repeat(43) }, { [USER_HEADER]: "wrong" }, { [AGENT_HEADER]: "w-a", [AGENT_TOKEN_HEADER]: "wrong" }] as H[]) {
      for (const res of [await send(headers, { to: "w-a", text: "t" }), await get("/api/messages", headers), await get("/api/messages/peers", headers)]) {
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ error: "agents and the user only" });
      }
    }
    expect(await store.list({ limit: 10 })).toEqual([]);
  });

  it("misconfigured: 503 on each route", async () => {
    await build({ misconfigured: "CHIEF_USER_AUTH" });
    for (const res of [await send(userHdr, { to: "w-a", text: "t" }), await get("/api/messages", userHdr), await get("/api/messages/peers", userHdr)]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: CHIEF_ERR.misconfigured });
    }
  });
});

describe("POST /api/messages: from the user only for the user level", () => {
  it("an agent caller with a user header too is the agent; a body `from` is not read", async () => {
    const res = await send({ ...agentHdr("fleet-master"), ...userHdr }, { to: "w-free", text: "t", from: "user" });
    expect(res.statusCode).toBe(200);
    expect((await store.list({ limit: 1 }))[0]).toMatchObject({ from: "fleet-master", to: "w-free" });
    // The paired device alone: from the user.
    await send(userHdr, { to: "w-free", text: "u", from: "fleet-master" });
    expect((await store.list({ limit: 1 }))[0]).toMatchObject({ from: "user", to: "w-free", text: "u" });
  });
});

describe("POST /api/messages: the limits", () => {
  it("30 in a minute for each sender: the 31st is 429, also when all 31 come at once; a minute later it goes", async () => {
    const all = await Promise.all(Array.from({ length: 31 }, (_, i) => send(agentHdr("fleet-master"), { to: "w-free", text: `n${i}` })));
    const codes = all.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(30);
    const refused = all.filter((r) => r.statusCode === 429);
    expect(refused).toHaveLength(1);
    expect(refused[0].json()).toEqual({ error: "too many messages: 30 in a minute at most. Wait, then send again." });
    expect(await store.list({ limit: 100 })).toHaveLength(30);
    // Another sender is not counted with it.
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "t" })).statusCode).toBe(200);
    clock += MIN + 1;
    expect((await send(agentHdr("fleet-master"), { to: "w-free", text: "t" })).statusCode).toBe(200);
  });

  it("the user has the 30 in a minute too", async () => {
    for (let i = 0; i < 30; i++) expect((await send(userHdr, { to: "w-free", text: `n${i}` })).statusCode).toBe(200);
    expect((await send(userHdr, { to: "w-free", text: "t" })).statusCode).toBe(429);
  });

  it("2 MB of text in 24 h for an agent sender: the next is 429; a restart does not reset it; after 24 h it goes", async () => {
    // 66 texts of 30 000 bytes and one of 19 990 (the API takes 30 000 at most), over 20 receivers.
    for (let i = 0; i < 67; i++) await store.add({ from: "lead-a", to: `w-${i % 20}`, text: "x".repeat(i < 66 ? 30_000 : 19_990), state: "stored" });
    // Out of the minute window (30 in a minute).
    clock += 2 * MIN;
    // Exactly 2 000 000 bytes in 24 h is the most (UTF-8: "€" is 3 bytes).
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "€€€x" })).statusCode).toBe(200);
    const over = await send(agentHdr("lead-a"), { to: "w-a", text: "y" });
    expect(over.statusCode).toBe(429);
    expect(over.json()).toEqual({ error: "too much text today: 2 MB in 24 hours at most." });
    // A new store on the same folder (a restart) counts from the log.
    await build();
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "y" })).json()).toEqual({ error: "too much text today: 2 MB in 24 hours at most." });
    // Other senders are not counted with it.
    expect((await send(agentHdr("fleet-master"), { to: "w-a", text: "y" })).statusCode).toBe(200);
    clock = T0 + DAY + 1;
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "y" })).statusCode).toBe(200);
  });

  it("the user is not limited by bytes", async () => {
    for (let i = 0; i < 84; i++) await store.add({ from: "user", to: `w-${i % 20}`, text: "x".repeat(30_000), state: "stored" });
    clock += 2 * MIN;
    const res = await send(userHdr, { to: "w-a", text: "y".repeat(20_000) });
    expect(res.statusCode).toBe(200);
  });

  // Lead order I-1: 500 messages in 24 h for an agent sender, and 50 open messages for one receiver.
  it("500 messages in 24 h for an agent sender: the next is 429; a restart does not reset it; after 24 h it goes", async () => {
    for (let i = 0; i < 499; i++) {
      await store.add({ from: "lead-a", to: `w-${i % 20}`, text: "t", state: "stored" });
      clock += 3_000;
    }
    clock += 2 * MIN;
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "t" })).statusCode).toBe(200);
    const over = await send(agentHdr("lead-a"), { to: "w-a", text: "t" });
    expect(over.statusCode).toBe(429);
    expect(over.json()).toEqual({ error: "too many messages today: 500 in 24 hours at most." });
    await build();
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "t" })).statusCode).toBe(429);
    // Another sender is not counted with it.
    expect((await send(agentHdr("fleet-master"), { to: "w-a", text: "t" })).statusCode).toBe(200);
    clock = T0 + DAY + 1;
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "t" })).statusCode).toBe(200);
  });

  it("the user is not limited to 500 messages in 24 h", async () => {
    for (let i = 0; i < 600; i++) await store.add({ from: "user", to: `w-${i % 20}`, text: "t", state: "stored" });
    clock += 2 * MIN;
    expect((await send(userHdr, { to: "w-a", text: "t" })).statusCode).toBe(200);
  });

  it("50 open messages for one receiver: an agent's next one is 429 and not stored; the user's goes; an end makes room", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 49; i++) {
      const waiting = i % 3 === 0;
      const m = await store.add(waiting ? { from: "w-m", to: "w-a", text: "t", state: "waiting", reason: "not running" } : { from: i % 2 ? "user" : "w-m", to: "w-a", text: "t", state: "stored" });
      ids.push(m.id);
    }
    // A message that ended does not count.
    await store.setState((await store.add({ from: "w-m", to: "w-a", text: "t", state: "stored" })).id, "delivered");
    clock += 2 * MIN;
    expect((await send(agentHdr("lead-a"), { to: "w-a", text: "the 50th" })).statusCode).toBe(200);
    const full = await send(agentHdr("fleet-master"), { to: "w-a", text: "t" });
    expect(full.statusCode).toBe(429);
    expect(full.json()).toEqual({ error: "the receiver has 50 messages that are not delivered yet. Wait, then send again." });
    expect(store.openTo("w-a")).toBe(50);
    // Another receiver is not counted with it; the user has no such limit.
    expect((await send(agentHdr("fleet-master"), { to: "w-free", text: "t" })).statusCode).toBe(200);
    expect((await send(userHdr, { to: "w-a", text: "t" })).statusCode).toBe(200);
    expect(store.openTo("w-a")).toBe(51);
    await store.setState(ids[0], "delivered");
    await store.setState(ids[1], "expired");
    expect((await send(agentHdr("fleet-master"), { to: "w-a", text: "t" })).statusCode).toBe(200);
  });

  it("50 open for one receiver holds when many senders send at once", async () => {
    for (let i = 0; i < 45; i++) await store.add({ from: "user", to: "lead-a", text: "t", state: "stored" });
    clock += 2 * MIN;
    // Three senders that may write to the lead, four messages each, all at once.
    const senders = ["fleet-master", "w-a", "coordinator"];
    const all = await Promise.all(senders.flatMap((s) => [0, 1, 2, 3].map(() => send(agentHdr(s), { to: "lead-a", text: "t" }))));
    expect(all.filter((r) => r.statusCode === 200)).toHaveLength(5);
    expect(all.filter((r) => r.statusCode === 429)).toHaveLength(7);
    expect(store.openTo("lead-a")).toBe(50);
  });

  it("the limits come after the shape and before the receiver checks", async () => {
    for (let i = 0; i < 30; i++) await store.add({ from: "w-a", to: "lead-a", text: "t", state: "stored" });
    expect((await send(agentHdr("w-a"), { to: "w-a", text: "" })).statusCode).toBe(400);
    expect((await send(agentHdr("w-a"), { to: "nobody", text: "t" })).statusCode).toBe(429);
    expect((await send(agentHdr("w-a"), { to: "w-b", text: "t" })).statusCode).toBe(429);
  });
});

describe("GET /api/messages", () => {
  async function seed() {
    const ids: Record<string, string> = {};
    const pairs: [string, string, string][] = [
      ["lead-a", "w-a", "lead to worker"], ["user", "coordinator", "user to coordinator"], ["coordinator", "lead-a", "coordinator to lead"],
      ["fleet-master", "lead-a", "master to lead"], ["w-a", "lead-a", "worker to lead"], ["user", "fleet-master", "user to master"],
    ];
    for (const [from, to, text] of pairs) {
      clock += 1_000;
      ids[text] = (await store.add({ from, to, text, state: "stored" })).id;
    }
    return ids;
  }
  const texts = async (url: string, headers: H) => {
    const res = await get(url, headers);
    expect(res.statusCode, url).toBe(200);
    return (res.json() as { text: string }[]).map((m) => m.text);
  };

  it("read rule for each agent caller: the Coordinator and the master see only their own, whatever `with` names", async () => {
    await seed();
    const coord = agentHdr("coordinator");
    expect(await texts("/api/messages", coord)).toEqual(["coordinator to lead", "user to coordinator"]);
    expect(await texts("/api/messages?with=lead-a", coord)).toEqual(["coordinator to lead"]);
    expect(await texts("/api/messages?with=w-a", coord)).toEqual([]);
    const master = agentHdr("fleet-master");
    expect(await texts("/api/messages", master)).toEqual(["user to master", "master to lead"]);
    expect(await texts("/api/messages?with=lead-a", master)).toEqual(["master to lead"]);
    expect(await texts("/api/messages?with=coordinator", master)).toEqual([]);
    expect(await texts("/api/messages?with=user", master)).toEqual(["user to master"]);
    // A lead and a worker too.
    expect(await texts("/api/messages?with=w-a", agentHdr("lead-a"))).toEqual(["worker to lead", "lead to worker"]);
    expect(await texts("/api/messages", agentHdr("w-a"))).toEqual(["worker to lead", "lead to worker"]);
    expect(await texts("/api/messages?with=coordinator", agentHdr("w-a"))).toEqual([]);
  });

  it("the user sees all, new first; `with` picks the messages from or to that agent", async () => {
    await seed();
    expect(await texts("/api/messages", userHdr)).toEqual([
      "user to master", "worker to lead", "master to lead", "coordinator to lead", "user to coordinator", "lead to worker",
    ]);
    expect(await texts("/api/messages?with=lead-a", userHdr)).toEqual(["worker to lead", "master to lead", "coordinator to lead", "lead to worker"]);
  });

  it("each message has its id, at, from, to, state and text", async () => {
    const ids = await seed();
    const res = await get("/api/messages?limit=1", userHdr);
    expect(res.json()).toEqual([expect.objectContaining({ id: ids["user to master"], at: T0 + 6_000, from: "user", to: "fleet-master", state: "stored", text: "user to master" })]);
  });

  it("limit: 1 to 200, 20 when not given; another value or a bad `with` is 400", async () => {
    for (let i = 0; i < 25; i++) await store.add({ from: "user", to: "w-a", text: `n${i}`, state: "stored" });
    expect(await texts("/api/messages", userHdr)).toHaveLength(20);
    expect(await texts("/api/messages?limit=1", userHdr)).toHaveLength(1);
    expect(await texts("/api/messages?limit=200", userHdr)).toHaveLength(25);
    for (const q of ["limit=0", "limit=201", "limit=abc", "limit=1.5", "limit=-1", "limit=", "limit=1&limit=2"]) {
      const res = await get(`/api/messages?${q}`, userHdr);
      expect(res.statusCode, q).toBe(400);
      expect(res.json()).toEqual({ error: MSG_ERR.badLimit });
    }
    for (const q of ["with=../x", "with=a%20b", "with=", "with=w-a&with=w-b"]) {
      const res = await get(`/api/messages?${q}`, userHdr);
      expect(res.statusCode, q).toBe(400);
      expect(res.json()).toEqual({ error: MSG_ERR.badWith });
    }
  });
});

describe("GET /api/messages/peers", () => {
  const peers = async (headers: H) => {
    const res = await get("/api/messages/peers", headers);
    expect(res.statusCode).toBe(200);
    return res.json() as { id: string; title: string; kind: string; runtime: string; state: string }[];
  };

  it("the user: every agent that can receive, with title, kind, runtime and state; no closed agent, no removed lead", async () => {
    records.set("w-stop", rec("w-stop", { label: "Stopped", stop: { why: "limit", text: "x", at: 1 } }));
    expect(await peers(userHdr)).toEqual([
      { id: "coordinator", title: "Coordinator", kind: "coordinator", runtime: "claude", state: "idle" },
      { id: "fleet-master", title: "Master", kind: "master", runtime: "claude", state: "idle" },
      { id: "lead-a", title: "App lead", kind: "lead", runtime: "claude", state: "idle" },
      { id: "w-a", title: "Worker A", kind: "worker", runtime: "claude", state: "running" },
      { id: "w-free", title: "Free worker", kind: "worker", runtime: "claude", state: "idle" },
      { id: "w-m", title: "Worker M", kind: "worker", runtime: "codex", state: "idle" },
      { id: "w-stop", title: "Stopped", kind: "worker", runtime: "claude", state: "stopped (usage limit)" },
    ]);
  });

  it("an idle agent with a sub-agent at work is running; with an old command it is idle", async () => {
    records.set("w-free", rec("w-free", { label: "Free worker", status: "idle", bg: [{ id: "s", kind: "sub", at: Date.now() }] }));
    records.set("w-m", rec("w-m", { label: "Worker M", runtime: "codex", status: "idle", bg: [{ id: "c", kind: "cmd", at: Date.now() - 61 * 60_000 }] }));
    const list = await peers(userHdr);
    expect(list.find((p) => p.id === "w-free")?.state).toBe("running");
    expect(list.find((p) => p.id === "w-m")?.state).toBe("idle");
  });

  it("an agent: only the agents it may write to, never itself", async () => {
    const ids = async (id: string) => (await peers(agentHdr(id))).map((p) => p.id);
    expect(await ids("w-a")).toEqual(["lead-a"]);
    expect(await ids("w-m")).toEqual(["fleet-master"]);
    expect(await ids("w-free")).toEqual([]);
    expect(await ids("lead-a")).toEqual(["fleet-master", "w-a"]);
    expect(await ids("coordinator")).toEqual(["fleet-master", "lead-a"]);
    expect(await ids("fleet-master")).toEqual(["coordinator", "lead-a", "w-a", "w-free", "w-m"]);
  });

  it("a receiver with no live session is stopped (not running)", async () => {
    await build({ live: (id) => id !== "w-free", inbox: (id) => id !== "lead-a" });
    const list = await peers(userHdr);
    expect(list.find((p) => p.id === "w-free")?.state).toBe("stopped (not running)");
    expect(list.find((p) => p.id === "lead-a")?.state).toBe("stopped (not running)");
  });

  it("a title goes through the one-line filter; an empty one is the id", async () => {
    records.set("w-free", { ...records.get("w-free")!, label: "a\"]\nb" });
    records.set("w-m", { ...records.get("w-m")!, label: "" });
    const list = await peers(userHdr);
    expect(list.find((p) => p.id === "w-free")?.title).toBe("a b");
    expect(list.find((p) => p.id === "w-m")?.title).toBe("w-m");
  });
});

describe("setupMessages and the sender of a header", () => {
  const unused = (): never => { throw new Error("not called"); };
  const deps = (): SetupMessagesDeps => ({
    agents: { load: async () => null, list: async () => [], exists: async () => false },
    composer: { inputInternal: unused }, inboxFor: () => undefined, isLive: async () => false, areaKnown: async () => false,
  });

  it("flag off (no chief core): no route and no deliverer", async () => {
    const env = {};
    const chief = chiefFlag(env) ? makeChiefCore(env, { agents: deps().agents }) : undefined;
    const a = Fastify();
    try {
      expect(setupMessages(a, chief, deps())).toBeUndefined();
      for (const [method, url] of [["POST", "/api/messages"], ["GET", "/api/messages"], ["GET", "/api/messages/peers"]] as const) {
        expect((await a.inject({ method, url })).statusCode, `${method} ${url}`).toBe(404);
      }
    } finally {
      await a.close();
    }
  });

  it("control: with a chief core the routes answer and the deliverer is made on the core's store", async () => {
    const root = await mkdtemp(join(tmpdir(), "chief-msg-setup-"));
    const env = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_DATA_DIR: root };
    const chief = chiefFlag(env) ? makeChiefCore(env, { agents: deps().agents }) : undefined;
    expect(chief?.messages).toBeInstanceOf(MessageStore);
    const a = Fastify();
    try {
      expect(setupMessages(a, chief, deps())).toBeInstanceOf(MessageDeliverer);
      const res = await a.inject({ method: "GET", url: "/api/messages" });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "agents and the user only" });
    } finally {
      await a.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("the sender of a header never throws: the user, an agent with its kind and title, a deleted or unreadable sender as a worker named by its id", async () => {
    const recs = base();
    const senderOf = makeSenderOf({
      load: async (id: string) => {
        if (id === "w-bad") throw new Error("EACCES");
        const r = recs.get(id);
        return r ? { ...r } : null;
      },
    });
    expect(await senderOf("user")).toEqual({ kind: "user" });
    expect(await senderOf("lead-a")).toEqual({ kind: "lead", id: "lead-a", title: "App lead" });
    expect(await senderOf("fleet-master")).toEqual({ kind: "master", id: "fleet-master", title: "Master" });
    expect(await senderOf("coordinator")).toEqual({ kind: "coordinator", id: "coordinator", title: "Coordinator" });
    expect(await senderOf("w-a")).toEqual({ kind: "worker", id: "w-a", title: "Worker A" });
    expect(await senderOf("w-gone")).toEqual({ kind: "worker", id: "w-gone", title: "w-gone" });
    expect(await senderOf("w-bad")).toEqual({ kind: "worker", id: "w-bad", title: "w-bad" });
  });

  it("the purge: once at the start, then each hour; a failed purge is logged; stop ends it", async () => {
    vi.useFakeTimers();
    try {
      const purge = vi.fn(async () => 0).mockRejectedValueOnce(new Error("EIO"));
      const log = vi.fn();
      const stop = startMessagePurge({ purge }, { log });
      expect(purge).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toHaveBeenCalledWith("[msg] purge failed: EIO");
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(purge).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(3 * 3_600_000);
      expect(purge).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
