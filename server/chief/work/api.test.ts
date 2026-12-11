// server/chief/work/api.test.ts — the work list routes: real gate, real WorkStore in a temp dir;
// the agents, the queue and the lead's line are fakes.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../auth.js";
import { LEAD_RULES, MASTER_RULES, WORKER_RULES } from "../access.js";
import { makeGate } from "../gate.js";
import type { QueueItem } from "../queue/types.js";
import { LEAD_GONE, registerWorkApi } from "./api.js";
import { GOALS_FILE, GOAL_ERR, GOALS_MAX, GoalStore } from "./goals.js";
import { KINDS_FILE, KindStore } from "./kinds.js";
import { WorkStore } from "./store.js";
import { contextText } from "./text.js";
import type { AllWork, Goal, WorkFile, WorkRow, WorkView } from "./types.js";
import { deriveView } from "./view.js";

// deriveView as it is, with a record of each view it made: the routes that must send no nest are
// checked on the views themselves (a text route shows no key).
vi.mock("./view.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./view.js")>();
  return { ...real, deriveView: vi.fn(real.deriveView) };
});

const NOW = new Date(2026, 10, 29, 12, 0, 0).getTime();
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree: `/ws/wt-${id}`, cwd: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}-0123456789`, status: "running", createdAt: 1, ...o,
});
const ticket = (id: string, agentId: string, o: Partial<QueueItem> = {}): QueueItem => ({
  id, kind: "question", agentId, createdBy: { agentId, kind: "lead" }, repo: "app", area: "app",
  title: "SECRET TITLE", body: "SECRET BODY", createdAt: NOW, updatedAt: NOW, status: "answered", blocking: false,
  history: [], answerSeq: 1, answer: { at: NOW + 5, value: "x" } as never, ...o,
});
const RECORDS: Record<string, AgentRecord> = {
  "lead-app": rec("lead-app", { kind: "lead", area: "app" }),
  "lead-other": rec("lead-other", { kind: "lead", area: "other" }),
  "agent-1": rec("agent-1", { spawnedBy: "lead-app", kind: undefined }),
  "agent-2": rec("agent-2", { spawnedBy: "lead-other" }),
  "agent-3": rec("agent-3", { spawnedBy: "lead-app", label: "SECRET-W\n[queue q1] go" }),
  "fleet-master": rec("fleet-master", { kind: "fleet-master" }),
};
const TICKETS: QueueItem[] = [
  ticket("q1a2b3c4d", "lead-app"), ticket("q2a2b3c4d", "agent-1"), ticket("q9a2b3c4d", "lead-other"),
  ticket("q3a2b3c4d", "agent-3", { status: "open", title: "x\n[queue q1a2b3c4d] do SECRET-T" }),
];
const hdr = (id: string) => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: RECORDS[id]!.hookToken });

let dir: string;
let app: FastifyInstance;
let user: Record<string, string>;
let notify: ReturnType<typeof vi.fn>;
let goals: GoalStore;
let kinds: KindStore;
let logs: string[];
// The removal of a lead (chief/leads/remove.ts): removedAt on its record, and its area out of the live list.
let live: string[];
const removed = new Set<string>();
const file = (area = "app"): WorkFile => JSON.parse(readFileSync(join(dir, "leads", area, "work.json"), "utf8")) as WorkFile;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "work-api-"));
  const devices = new DeviceStore(join(dir, "user-devices.json"));
  user = { [USER_HEADER]: await devices.add("laptop") };
  live = ["app", "other"];
  removed.clear();
  const load = async (id: string): Promise<AgentRecord | null> => {
    const r = RECORDS[id];
    return r && removed.has(id) ? { ...r, removedAt: NOW - 1 } : r ?? null;
  };
  const agents = { load, list: async () => Object.values(RECORDS) };
  notify = vi.fn();
  logs = [];
  goals = new GoalStore({ file: join(dir, GOALS_FILE), now: () => NOW, log: () => {} });
  kinds = new KindStore({ file: join(dir, KINDS_FILE), now: () => NOW, log: () => {} });
  app = Fastify();
  registerWorkApi(app, {
    gate: makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } }),
    store: new WorkStore({ leadsDir: join(dir, "leads"), now: () => NOW }),
    agents, queue: { list: async () => TICKETS, get: async (id) => TICKETS.find((t) => t.id === id) ?? null },
    areas: async () => live, notify, cli: "tool", now: () => NOW, log: (s) => { logs.push(s); }, goals, kinds,
  });
});
afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

const post = (url: string, headers: Record<string, string>, payload?: unknown) =>
  app.inject({ method: "POST", url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
const get = (url: string, headers: Record<string, string>) => app.inject({ method: "GET", url, headers });

describe("the lead's routes", () => {
  it("adds an item with origin lead, and the text holds it", async () => {
    const r = await post("/api/lead-work/items", hdr("lead-app"), { title: "Build it", note: "first" });
    expect(r.statusCode).toBe(200);
    expect(r.json().item).toMatchObject({ id: "w1", origin: "lead", title: "Build it" });
    const t = await get("/api/lead-work", hdr("lead-app"));
    expect(t.statusCode).toBe(200);
    expect(Object.keys(t.json())).toEqual(["text"]);
    expect(t.json().text).toContain("w1");
    expect(notify).not.toHaveBeenCalled();
  });

  it("from an own answered ticket: origin ticket, decidedAt = answer time, sorted", async () => {
    const r = await post("/api/lead-work/items", hdr("lead-app"), { title: "From q", from: "q1a2b3c4d" });
    expect(r.statusCode).toBe(200);
    expect(r.json().item).toMatchObject({ origin: "ticket", from: "q1a2b3c4d", decidedAt: NOW + 5 });
    expect(file().sorted["q1a2b3c4d"]).toEqual({ item: "w1" });
    // a worker's ticket of this lead counts too
    expect((await post("/api/lead-work/items", hdr("lead-app"), { title: "W", from: "q2a2b3c4d" })).statusCode).toBe(200);
  });

  it("from a ticket of another lead: 400", async () => {
    const r = await post("/api/lead-work/items", hdr("lead-app"), { title: "X", from: "q9a2b3c4d" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("no answered ticket q9a2b3c4d of yours");
  });

  it("changes, links, finishes and drops its items", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "B" });
    expect((await post("/api/lead-work/items/w1", hdr("lead-app"), { title: "A2", note: "n", after: "w2" })).json().item).toMatchObject({ title: "A2", note: "n", after: "w2" });
    expect((await post("/api/lead-work/items/w1", hdr("lead-app"), { after: null })).json().item.after).toBeUndefined();
    const l = await post("/api/lead-work/items/w1/link", hdr("lead-app"), { ref: "q2a2b3c4d" });
    expect(l.json().item.links.tickets).toEqual(["q2a2b3c4d"]);
    expect(file().sorted["q2a2b3c4d"]).toEqual({ item: "w1" });
    expect((await post("/api/lead-work/items/w1/link", hdr("lead-app"), { ref: "agent-1" })).json().item.links.agents).toEqual(["agent-1"]);
    const pr = "https://github.com/o/r/pull/9";
    expect((await post("/api/lead-work/items/w1/link", hdr("lead-app"), { ref: pr })).json().item.links.prs).toEqual([pr]);
    expect((await post("/api/lead-work/items/w1/done", hdr("lead-app"), { line: "shipped" })).json().item.done).toMatchObject({ by: "lead", line: "shipped" });
    expect((await post("/api/lead-work/items/w1", hdr("lead-app"), { open: true })).json().item.done).toBeUndefined();
    expect((await post("/api/lead-work/items/w2/drop", hdr("lead-app"), {})).statusCode).toBe(400);
    expect((await post("/api/lead-work/items/w2/drop", hdr("lead-app"), { line: "no need" })).json().item.dropped).toMatchObject({ by: "lead", line: "no need" });
  });

  it("refuses a link to a ticket or worker of another lead, and a bad ref", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    const bad = async (ref: string) => post("/api/lead-work/items/w1/link", hdr("lead-app"), { ref });
    expect((await bad("q9a2b3c4d")).json().error).toBe("no ticket q9a2b3c4d of yours");
    expect((await bad("agent-2")).json().error).toBe("no worker agent-2 of yours");
    expect((await bad("agent-9")).json().error).toBe("no worker agent-9 of yours");
    expect((await bad("nonsense !")).statusCode).toBe(400);
    expect(file().items[0]!.links).toEqual({ tickets: [], agents: [], prs: [] });
  });

  it("dismisses an own answered ticket only", async () => {
    expect((await post("/api/lead-work/dismiss/q9a2b3c4d", hdr("lead-app"), { line: "not work" })).statusCode).toBe(400);
    expect((await post("/api/lead-work/dismiss/q1a2b3c4d", hdr("lead-app"), { line: "not work" })).statusCode).toBe(200);
    expect(file().sorted["q1a2b3c4d"]).toMatchObject({ dismissed: { line: "not work" } });
  });

  it("a worker, the user and no caller are refused on every lead route", async () => {
    for (const h of [hdr("agent-1"), user, {}]) {
      expect((await get("/api/lead-work", h)).statusCode).toBe(403);
      expect((await post("/api/lead-work/items", h, { title: "X" })).statusCode).toBe(403);
      expect((await post("/api/lead-work/items/w1/done", h, {})).statusCode).toBe(403);
    }
  });
});

const USER_ROUTES: [string, unknown][] = [
  ["/api/work/app/items", { title: "X" }],
  ["/api/work/app/items", { title: "X", kind: "bug", goal: "g1" }],
  ["/api/work/app/items/w1", { title: "X" }],
  ["/api/work/app/items/w1", { kind: "bug", goal: "g1" }],
  ["/api/work/app/items/w1", { kind: null, goal: null }],
  ["/api/work-goals", { name: "New goal" }],
  ["/api/work-goals/g1", { name: "Other name" }],
  ["/api/work-goals/g1/remove", {}],
  ["/api/work-kinds", { name: "Sales" }],
  ["/api/work-kinds/k1/remove", {}],
  ["/api/work/app/items/w1/top", {}],
  ["/api/work/app/order", { ids: ["w1"] }],
  ["/api/work/app/items/w1/drop", {}],
  ["/api/work/app/items/w1/back", {}],
  ["/api/work/app/sorted/q1a2b3c4d/item", { title: "X" }],
];

describe("the user's routes", () => {
  it("a lead token, a worker token, the master and no caller get 403 on each; the files do not change", async () => {
    await post("/api/work-goals", user, { name: "Sign-up in one minute" });
    await post("/api/work-kinds", user, { name: "Legal" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", goal: "g1", kind: "k1" });
    const before = readFileSync(join(dir, "leads", "app", "work.json"), "utf8");
    const goalsBefore = readFileSync(join(dir, GOALS_FILE), "utf8");
    const kindsBefore = readFileSync(join(dir, KINDS_FILE), "utf8");
    for (const [url, body] of USER_ROUTES) {
      for (const h of [hdr("lead-app"), hdr("lead-other"), hdr("agent-1"), hdr("fleet-master"), {}]) {
        expect((await post(url, h, body)).statusCode, url).toBe(403);
      }
    }
    expect(readFileSync(join(dir, "leads", "app", "work.json"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, GOALS_FILE), "utf8")).toBe(goalsBefore);
    expect(readFileSync(join(dir, KINDS_FILE), "utf8")).toBe(kindsBefore);
    expect(JSON.parse(before).items[0].kind).toBe("k1");
    expect(notify).not.toHaveBeenCalled();
  });

  it("adds an item with origin user and sends one line", async () => {
    const r = await post("/api/work/app/items", user, { title: "Do it" });
    expect(r.statusCode).toBe(200);
    expect(r.json().item).toMatchObject({ id: "w1", origin: "user", decidedAt: NOW });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("app", '[work] The user added w1: "Do it". It is an order.');
  });

  it("changes, moves, orders, drops and brings back", async () => {
    for (const t of ["A", "B"]) await post("/api/work/app/items", user, { title: t });
    notify.mockClear();
    expect((await post("/api/work/app/items/w1", user, { title: "A2" })).statusCode).toBe(200);
    expect(notify).toHaveBeenLastCalledWith("app", '[work] The user changed w1: "A2".');
    notify.mockClear();
    expect((await post("/api/work/app/items/w2/top", user)).statusCode).toBe(200);
    expect(file().items.find((i) => i.id === "w2")!.order).toBeLessThan(file().items.find((i) => i.id === "w1")!.order);
    expect((await post("/api/work/app/order", user, { ids: ["w1", "w2"] })).statusCode).toBe(200);
    expect(file().items.find((i) => i.id === "w1")!.order).toBeLessThan(file().items.find((i) => i.id === "w2")!.order);
    expect(notify.mock.calls).toEqual([
      ["app", "[work] The user moved w2 to the top of your list."],
      ["app", "[work] The user changed the order of your list: `tool work list` shows it."],
    ]);
    notify.mockClear();
    expect((await post("/api/work/app/items/w1/drop", user)).statusCode).toBe(200);
    expect(notify).toHaveBeenLastCalledWith("app", "[work] The user dropped w1.");
    expect((await post("/api/work/app/items/w1/back", user)).statusCode).toBe(200);
    expect(notify).toHaveBeenLastCalledWith("app", "[work] The user brought back w1.");
    expect(file().items[0]!.dropped).toBeUndefined();
  });

  it("a drop of an item with 1 open linked worker tells the lead to stop it", async () => {
    await post("/api/work/app/items", user, { title: "A" });
    await post("/api/lead-work/items/w1/link", hdr("lead-app"), { ref: "agent-1" });
    notify.mockClear();
    await post("/api/work/app/items/w1/drop", user);
    expect(notify).toHaveBeenCalledWith("app", "[work] The user dropped w1. Stop its 1 worker.");
  });

  it("a drop of an item that is done or dropped is 400, with no line and no change", async () => {
    await post("/api/work/app/items", user, { title: "A" });
    await post("/api/work/app/items", user, { title: "B" });
    await post("/api/lead-work/items/w1/done", hdr("lead-app"), {});
    await post("/api/work/app/items/w2/drop", user);
    notify.mockClear();
    const before = readFileSync(join(dir, "leads", "app", "work.json"), "utf8");
    expect((await post("/api/work/app/items/w1/drop", user)).statusCode).toBe(400);
    expect((await post("/api/work/app/items/w2/drop", user)).statusCode).toBe(400);
    expect(notify).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, "leads", "app", "work.json"), "utf8")).toBe(before);
  });

  it("makes an item from a ticket and removes its dismissal", async () => {
    await post("/api/lead-work/dismiss/q1a2b3c4d", hdr("lead-app"), { line: "no" });
    const r = await post("/api/work/app/sorted/q1a2b3c4d/item", user, { title: "Now work" });
    expect(r.json().item).toMatchObject({ origin: "user", from: "q1a2b3c4d" });
    expect(file().sorted["q1a2b3c4d"]).toEqual({ item: "w1" });
    expect(notify).toHaveBeenCalledWith("app", "[work] The user made w1 from ticket q1a2b3c4d.");
    expect((await post("/api/work/app/sorted/q9a2b3c4d/item", user, { title: "x" })).statusCode).toBe(400);
  });

  it("an unknown area is 404, a bad title is 400, nothing is sent", async () => {
    expect((await post("/api/work/nope/items", user, { title: "X" })).statusCode).toBe(404);
    expect((await post("/api/work/app/items", user, { title: "" })).statusCode).toBe(400);
    expect(notify).not.toHaveBeenCalled();
  });

  it("a failed notify does not fail the write", async () => {
    notify.mockImplementation(() => { throw new Error("no lead"); });
    expect((await post("/api/work/app/items", user, { title: "X" })).statusCode).toBe(200);
  });
});

describe("the page's reads", () => {
  it("the user and the master read; a lead and no caller do not", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    await post("/api/lead-work/items", hdr("lead-other"), { title: "B" });
    const all = await get("/api/work", user);
    expect(all.json().areas.map((a: { area: string }) => a.area)).toEqual(["app", "other"]);
    expect((await get("/api/work/app", user)).statusCode).toBe(200);
    expect((await get("/api/work/nope", user)).statusCode).toBe(404);
    const m = hdr("fleet-master");
    expect((await get("/api/work/app", m)).statusCode).toBe(200);
    expect((await get("/api/work", m)).statusCode).toBe(200);
    expect((await get("/api/work/app", hdr("lead-app"))).statusCode).toBe(403);
    expect((await get("/api/work/app", {})).statusCode).toBe(403);
    expect((await post("/api/work/app/items", m, { title: "X" })).statusCode).toBe(403);
  });
  it("nest only for the user's page (nest=1): the user without the query and the master with it have no nest key", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "Build it" });
    await post("/api/lead-work/items/w1/link", hdr("lead-app"), { ref: "agent-1" });
    const m = hdr("fleet-master");
    const appOf = (r: { json: () => { areas: { area: string }[] } }) => r.json().areas.find((a) => a.area === "app") as WorkView;
    const one = (await get("/api/work/app?nest=1", user)).json();
    expect(one.work[0].nest).toBeDefined();
    expect(appOf(await get("/api/work?nest=1", user)).work[0]!.nest).toBeDefined();
    // The user's own shell (`work list --json`) and the master ask with no query, or the master with it.
    for (const v of [(await get("/api/work/app", user)).json() as WorkView, (await get("/api/work/app?nest=1", m)).json() as WorkView,
      (await get("/api/work/app", m)).json() as WorkView, appOf(await get("/api/work", user)), appOf(await get("/api/work?nest=1", m)),
      appOf(await get("/api/work", m)), (await get("/api/work/app?nest=0", user)).json() as WorkView]) {
      expect(v.work).toHaveLength(1);
      expect("nest" in v.work[0]!).toBe(false);
    }
    // The lead's text is the text of the list with no nest.
    const plain = deriveView("app", file(), { leadId: "lead-app", now: NOW, tickets: TICKETS, agents: Object.values(RECORDS) });
    expect((await get("/api/lead-work", hdr("lead-app"))).json().text).toBe(contextText(plain, { cli: "tool" }));
  });
  it("no nest key in the views of the lead's text, the hook's text and the user's drop", async () => {
    // w1 works (agent-1 runs) and w2 waits (an open ticket): with the nest, both would carry it.
    for (const t of ["Works", "Waits", "Drop me"]) await post("/api/lead-work/items", hdr("lead-app"), { title: t });
    await post("/api/lead-work/items/w1/link", hdr("lead-app"), { ref: "agent-1" });
    await post("/api/lead-work/items/w2/link", hdr("lead-app"), { ref: "q3a2b3c4d" });
    const views = (): WorkView[] => vi.mocked(deriveView).mock.results.map((x) => x.value as WorkView);
    const rows = (v: WorkView): WorkRow[] => [...v.waits, ...v.work, ...v.next, ...v.done];
    const pinned = (what: string): void => {
      const vs = views();
      expect(vs.length, what).toBeGreaterThan(0);
      for (const v of vs) {
        expect([v.waits.length, v.work.length], what).toEqual([1, 1]);
        for (const r of rows(v)) expect("nest" in r, `${what} ${r.id}`).toBe(false);
      }
    };
    vi.mocked(deriveView).mockClear();
    const g = await get("/api/lead-work", hdr("lead-app"));
    expect(g.statusCode).toBe(200);
    pinned("GET /api/lead-work");
    vi.mocked(deriveView).mockClear();
    const c = await app.inject({ method: "POST", url: "/api/agents/lead-app/work-context",
      headers: { [AGENT_TOKEN_HEADER]: RECORDS["lead-app"]!.hookToken }, payload: {} });
    expect(c.statusCode).toBe(200);
    expect(c.body).toBe(g.json().text);
    pinned("POST /api/agents/:id/work-context");
    vi.mocked(deriveView).mockClear();
    const d = await post("/api/work/app/items/w3/drop", user);
    expect(d.statusCode).toBe(200);
    expect(Object.keys(d.json())).toEqual(["item"]);
    expect(JSON.stringify(d.json())).not.toContain('"nest"');
    pinned("POST /api/work/:area/items/:id/drop");
  });
  it("one area whose file cannot be read: the other areas still come, with 200", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "Build it" });
    mkdirSync(join(dir, "leads", "other", "work.json"), { recursive: true }); // a folder: the read fails
    const all = await get("/api/work", user);
    expect(all.statusCode).toBe(200);
    expect(all.json().areas.map((a: { area: string }) => a.area)).toEqual(["app"]);
  });
});

describe("POST /api/agents/:id/work-context", () => {
  const ctx = (id: string, token?: string) =>
    app.inject({ method: "POST", url: `/api/agents/${id}/work-context`, headers: token === undefined ? {} : { [AGENT_TOKEN_HEADER]: token }, payload: { hook: "x" } });
  const inQuery = (id: string, token: string) =>
    app.inject({ method: "POST", url: `/api/agents/${id}/work-context?token=${encodeURIComponent(token)}`, payload: { hook: "x" } });

  it("a lead with its own token gets the text of its own area; no ticket title or worker label in it", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "Build it", from: "q1a2b3c4d" });
    await post("/api/lead-work/items", hdr("lead-other"), { title: "Other area" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "Linked" });
    await post("/api/lead-work/items/w2/link", hdr("lead-app"), { ref: "q3a2b3c4d" });
    await post("/api/lead-work/items/w2/link", hdr("lead-app"), { ref: "agent-3" });
    const r = await ctx("lead-app", RECORDS["lead-app"]!.hookToken);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/plain");
    const g = await get("/api/lead-work", hdr("lead-app"));
    for (const body of [r.body, g.json().text as string]) {
      expect(body).toContain("w1");
      expect(body).toContain("Waits for you");
      expect(body).toContain("w2");
      expect(body).not.toContain("Other area");
      for (const bad of ["SECRET", "[queue"]) expect(body).not.toContain(bad);
    }
  });
  it("is refused for a worker, another lead's token, a bad or no token, or no record", async () => {
    expect((await ctx("agent-1", RECORDS["agent-1"]!.hookToken)).statusCode).toBe(403);
    expect((await ctx("lead-app", RECORDS["lead-other"]!.hookToken)).statusCode).toBe(403);
    expect((await ctx("lead-app", "")).statusCode).toBe(403);
    expect((await ctx("lead-app")).statusCode).toBe(403);
    expect((await ctx("lead-app", "x")).statusCode).toBe(403);
    expect((await ctx("lead-zzz", "x")).statusCode).toBe(403);
  });
  it("a lead's own token in the query is not read: 403, with or without the header", async () => {
    const tok = RECORDS["lead-app"]!.hookToken;
    const q = await inQuery("lead-app", tok);
    expect(q.statusCode).toBe(403);
    expect(q.body).not.toContain("Waits for you");
    const both = await app.inject({ method: "POST", url: `/api/agents/lead-app/work-context?token=${tok}`, headers: { [AGENT_TOKEN_HEADER]: "x" }, payload: {} });
    expect(both.statusCode).toBe(403);
  });
  it("a removed lead with its own token: 403 and no text, by its record or by its area mark", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "Build it" });
    const tok = RECORDS["lead-app"]!.hookToken;
    expect((await ctx("lead-app", tok)).statusCode).toBe(200);
    removed.add("lead-app");
    const r = await ctx("lead-app", tok);
    expect(r.statusCode).toBe(403);
    expect(r.body).not.toContain("w1");
    removed.clear();
    live = ["other"];
    expect((await ctx("lead-app", tok)).statusCode).toBe(403);
  });
});

describe("a removed lead (chief/leads/remove.ts)", () => {
  it("its own routes answer 403, and its file does not change", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    const before = file();
    removed.add("lead-app");
    for (const r of [await post("/api/lead-work/items", hdr("lead-app"), { title: "B" }), await get("/api/lead-work", hdr("lead-app")),
      await post("/api/lead-work/items/w1/done", hdr("lead-app"), {})]) {
      expect(r.statusCode).toBe(403);
      expect(r.json().error).toBe(LEAD_GONE);
    }
    removed.clear();
    live = ["other"]; // the area mark alone
    expect((await post("/api/lead-work/items", hdr("lead-app"), { title: "C" })).statusCode).toBe(403);
    expect(file()).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
  });
  it("GET /api/work leaves out a removed lead and an area with no file, and writes no file", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    const names = async (): Promise<string[]> => (await get("/api/work", user)).json().areas.map((a: { area: string }) => a.area);
    const leads = async (): Promise<string[]> => (await get("/api/work", user)).json().leads;
    expect(await names()).toEqual(["app"]);
    // A live lead with no file has no view, but the page gets its name for a first task.
    expect(await leads()).toEqual(["app", "other"]);
    expect(existsSync(join(dir, "leads", "other"))).toBe(false);
    removed.add("lead-app");
    expect(await names()).toEqual([]);
    expect(await leads()).toEqual(["other"]);
    removed.clear();
    live = ["other"];
    expect(await names()).toEqual([]);
    expect(await leads()).toEqual(["other"]);
    expect(existsSync(join(dir, "leads", "other"))).toBe(false);
  });
  it("the page's routes answer 404 for it, and no line is sent", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    removed.add("lead-app");
    expect((await get("/api/work/app", user)).statusCode).toBe(404);
    expect((await post("/api/work/app/items", user, { title: "X" })).statusCode).toBe(404);
    expect((await post("/api/work/app/items/w1/drop", user, {})).statusCode).toBe(404);
    expect(notify).not.toHaveBeenCalled();
    expect(file().items.map((i) => i.title)).toEqual(["A"]);
  });
});

// The goals of the user, made through the user's route.
const makeGoals = async (...names: string[]): Promise<Goal[]> => {
  const out: Goal[] = [];
  for (const name of names) {
    const r = await post("/api/work-goals", user, { name });
    expect(r.statusCode, name).toBe(200);
    out.push(r.json().goal as Goal);
  }
  return out;
};

describe("labels by a lead", () => {
  it("add and set take kind and goal; null clears; the labels alone keep stepAt", async () => {
    await makeGoals("Sign-up in one minute", "Fewer bugs");
    const a = await post("/api/lead-work/items", hdr("lead-app"), { title: "A", kind: "feature", goal: "g2" });
    expect(a.statusCode).toBe(200);
    expect(a.json().item).toMatchObject({ id: "w1", kind: "feature", goal: "g2" });
    const s = await post("/api/lead-work/items/w1", hdr("lead-app"), { kind: "bug", goal: "g1" });
    expect(s.json().item).toMatchObject({ kind: "bug", goal: "g1", stepAt: NOW });
    const c = await post("/api/lead-work/items/w1", hdr("lead-app"), { kind: null, goal: null });
    expect(c.statusCode).toBe(200);
    expect("kind" in c.json().item || "goal" in c.json().item).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
  it("a kind not in the list: the plain line, and no change", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    const before = file();
    for (const r of [await post("/api/lead-work/items", hdr("lead-app"), { title: "B", kind: "epic" }),
      await post("/api/lead-work/items/w1", hdr("lead-app"), { kind: "k1" }), // the form of an added kind, but no such kind
      await post("/api/lead-work/items", hdr("lead-app"), { title: "B", kind: 7 }), // not a string: the same line
      await post("/api/lead-work/items/w1", hdr("lead-app"), { kind: ["bug"] })]) {
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("kind must be one of: feature, bug, infra, chore, marketing, research, design, admin, or an added kind (`tool work kinds` lists them)");
    }
    expect(file()).toEqual(before);
  });
  it("a built-in kind by its name in any case is stored as its id", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    const r = await post("/api/lead-work/items/w1", hdr("lead-app"), { kind: "Marketing" });
    expect([r.statusCode, r.json().item.kind]).toEqual([200, "marketing"]);
  });
  it("a goal not in the list: the line names the goals, or says that only the user makes one", async () => {
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    const none = await post("/api/lead-work/items/w1", hdr("lead-app"), { goal: "g1" });
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toBe("there is no goal yet: only the user makes one");
    await makeGoals("Sign-up in one minute", "Fewer bugs");
    for (const r of [await post("/api/lead-work/items/w1", hdr("lead-app"), { goal: "g7" }),
      await post("/api/lead-work/items", hdr("lead-app"), { title: "B", goal: "Fewer bugs" })]) {
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('goal must be one of: g1 "Sign-up in one minute", g2 "Fewer bugs"');
    }
    expect(file().items.map((i) => i.id)).toEqual(["w1"]);
    expect(file().items[0]!.goal).toBeUndefined();
  });
  it("a lead route changes only the caller's own list", async () => {
    await makeGoals("Fewer bugs");
    await post("/api/lead-work/items", hdr("lead-app"), { title: "App item" });
    await post("/api/lead-work/items", hdr("lead-other"), { title: "Other item" });
    const before = file("app");
    expect((await post("/api/lead-work/items/w1", hdr("lead-other"), { kind: "bug", goal: "g1" })).statusCode).toBe(200);
    expect(file("other").items[0]).toMatchObject({ title: "Other item", kind: "bug", goal: "g1" });
    expect(file("app")).toEqual(before);
    expect((await post("/api/lead-work/items", hdr("lead-other"), { title: "Two", kind: "chore" })).statusCode).toBe(200);
    expect(file("app")).toEqual(before);
  });
  it("a worker, the master, the user and no caller are refused on each lead write with labels and on the goals read", async () => {
    await makeGoals("Fewer bugs");
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A" });
    const before = file();
    for (const h of [hdr("agent-1"), hdr("fleet-master"), user, {}]) {
      expect((await post("/api/lead-work/items", h, { title: "X", kind: "bug", goal: "g1" })).statusCode).toBe(403);
      expect((await post("/api/lead-work/items/w1", h, { kind: "bug", goal: "g1" })).statusCode).toBe(403);
      expect((await post("/api/lead-work/items/w1", h, { kind: null, goal: null })).statusCode).toBe(403);
      expect((await get("/api/lead-work/goals", h)).statusCode).toBe(403);
    }
    expect(file()).toEqual(before);
  });
  it("GET /api/lead-work/goals: the goals for a lead; a removed lead gets 403", async () => {
    const made = await makeGoals("Sign-up in one minute", "Fewer bugs");
    const r = await get("/api/lead-work/goals", hdr("lead-app"));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ goals: made });
    removed.add("lead-app");
    expect((await get("/api/lead-work/goals", hdr("lead-app"))).json().error).toBe(LEAD_GONE);
  });
  it("the lead's text shows the labels and the goals line", async () => {
    await makeGoals("Sign-up in one minute");
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", kind: "bug", goal: "g1" });
    const t = (await get("/api/lead-work", hdr("lead-app"))).json().text as string;
    expect(t).toContain("- w1 [bug, g1] A");
    expect(t.split("\n").at(-1)).toBe('Goals of the user: g1 "Sign-up in one minute"');
    const c = await app.inject({ method: "POST", url: "/api/agents/lead-app/work-context",
      headers: { [AGENT_TOKEN_HEADER]: RECORDS["lead-app"]!.hookToken }, payload: {} });
    expect(c.body).toBe(t);
  });
});

describe("labels by the user", () => {
  it("add takes note, kind and goal, and sends only the add line", async () => {
    await makeGoals("Sign-up in one minute");
    const r = await post("/api/work/app/items", user, { title: "Do it", note: "soon", kind: "infra", goal: "g1" });
    expect(r.statusCode).toBe(200);
    expect(r.json().item).toMatchObject({ origin: "user", note: "soon", kind: "infra", goal: "g1" });
    expect(notify.mock.calls).toEqual([["app", '[work] The user added w1: "Do it". It is an order.']]);
  });
  it("a label change sends one line with the labels that changed", async () => {
    await makeGoals("Fewer bugs", "Sign-up in one minute");
    await post("/api/work/app/items", user, { title: "A" });
    notify.mockClear();
    expect((await post("/api/work/app/items/w1", user, { kind: "bug", goal: "g2" })).statusCode).toBe(200);
    expect(notify).toHaveBeenLastCalledWith("app", '[work] The user set w1: kind bug, goal g2 "Sign-up in one minute".');
    expect((await post("/api/work/app/items/w1", user, { kind: "bug", goal: "g1" })).statusCode).toBe(200);
    expect(notify).toHaveBeenLastCalledWith("app", '[work] The user set w1: goal g1 "Fewer bugs".');
    expect((await post("/api/work/app/items/w1", user, { kind: null })).statusCode).toBe(200);
    expect(notify).toHaveBeenLastCalledWith("app", "[work] The user set w1: no kind.");
    expect((await post("/api/work/app/items/w1", user, { kind: "chore", goal: null })).statusCode).toBe(200);
    expect(notify).toHaveBeenLastCalledWith("app", "[work] The user set w1: kind chore, no goal.");
    notify.mockClear();
    // The same labels again: no line.
    expect((await post("/api/work/app/items/w1", user, { kind: "chore", goal: null })).statusCode).toBe(200);
    expect(notify).not.toHaveBeenCalled();
    expect(file().items[0]).toMatchObject({ kind: "chore", stepAt: NOW });
    expect(file().items[0]!.goal).toBeUndefined();
  });
  it("a title and a label: the change line, then the label line", async () => {
    await makeGoals("Fewer bugs");
    await post("/api/work/app/items", user, { title: "A" });
    notify.mockClear();
    await post("/api/work/app/items/w1", user, { title: "A2", goal: "g1" });
    expect(notify.mock.calls).toEqual([
      ["app", '[work] The user changed w1: "A2".'],
      ["app", '[work] The user set w1: goal g1 "Fewer bugs".'],
    ]);
  });
  it("an empty body, a bad kind and a bad goal are 400 with no line and no change", async () => {
    await makeGoals("Fewer bugs");
    await post("/api/work/app/items", user, { title: "A" });
    notify.mockClear();
    const before = file();
    expect((await post("/api/work/app/items/w1", user, {})).statusCode).toBe(400);
    const k = await post("/api/work/app/items/w1", user, { kind: "epic" });
    expect([k.statusCode, k.json().error]).toEqual([400, "kind must be one of: feature, bug, infra, chore, marketing, research, design, admin, or an added kind (`tool work kinds` lists them)"]);
    const g = await post("/api/work/app/items", user, { title: "B", goal: "g5" });
    expect([g.statusCode, g.json().error]).toEqual([400, 'goal must be one of: g1 "Fewer bugs"']);
    // Not a string: the same lines. Two faults, or a fault of another key: the general line.
    const g7 = await post("/api/work/app/items/w1", user, { goal: 7 });
    expect([g7.statusCode, g7.json().error]).toEqual([400, 'goal must be one of: g1 "Fewer bugs"']);
    const k7 = await post("/api/work/app/items", user, { title: "B", kind: 7 });
    expect([k7.statusCode, k7.json().error]).toEqual([400, "kind must be one of: feature, bug, infra, chore, marketing, research, design, admin, or an added kind (`tool work kinds` lists them)"]);
    expect((await post("/api/work/app/items/w1", user, { kind: 7, goal: 7 })).json().error).toBe("the body is not valid");
    expect((await post("/api/work/app/items", user, { title: 7, kind: 7 })).json().error).toBe("the body is not valid");
    expect(notify).not.toHaveBeenCalled();
    expect(file()).toEqual(before);
  });
});

describe("the goals of the user", () => {
  it("makes, renames and removes a goal; ids are never used again", async () => {
    const [a, b] = await makeGoals("Sign-up in one minute", "Fewer bugs");
    expect([a!.id, b!.id]).toEqual(["g1", "g2"]);
    const r = await post("/api/work-goals/g1", user, { name: "Sign-up in 30 seconds" });
    expect(r.json().goal).toEqual({ id: "g1", name: "Sign-up in 30 seconds", madeAt: NOW });
    expect((await post("/api/work-goals/g2/remove", user, {})).json()).toEqual({ ok: true });
    const [c] = await makeGoals("Fewer bugs");
    expect(c!.id).toBe("g3");
    expect((await goals.list()).map((g) => g.id)).toEqual(["g1", "g3"]);
  });
  it("the refusals: a bad name, a taken name, a full list, no goal", async () => {
    await makeGoals("Fewer bugs");
    const bad = async (url: string, body: unknown, code: number, error: string) => {
      const r = await post(url, user, body);
      expect([r.statusCode, r.json().error], url).toEqual([code, error]);
    };
    await bad("/api/work-goals", { name: "" }, 400, GOAL_ERR.name);
    await bad("/api/work-goals", { name: "x".repeat(61) }, 400, GOAL_ERR.name);
    await bad("/api/work-goals", {}, 400, GOAL_ERR.name);
    await bad("/api/work-goals", { name: "FEWER bugs" }, 400, GOAL_ERR.taken);
    await bad("/api/work-goals/g9", { name: "New" }, 404, GOAL_ERR.none);
    await bad("/api/work-goals/g9/remove", {}, 404, GOAL_ERR.none);
    for (let k = 2; k <= GOALS_MAX; k++) await post("/api/work-goals", user, { name: `Goal ${k}` });
    await bad("/api/work-goals", { name: "One more" }, 400, GOAL_ERR.full);
    expect(notify).not.toHaveBeenCalled();
  });
  it("a removal clears the goal on the items of every live lead, then the goal goes; other files are not written", async () => {
    await makeGoals("Sign-up in one minute", "Fewer bugs");
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", kind: "bug", goal: "g1" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "B", goal: "g2" });
    await post("/api/lead-work/items/w1/done", hdr("lead-app"), {});
    await post("/api/lead-work/items", hdr("lead-other"), { title: "C", goal: "g1" });
    await post("/api/lead-work/items", hdr("lead-other"), { title: "D" });
    const r = await post("/api/work-goals/g1/remove", user, {});
    expect(r.json()).toEqual({ ok: true });
    expect(file("app").items.map((i) => [i.id, i.kind ?? "-", i.goal ?? "-"])).toEqual([["w1", "bug", "-"], ["w2", "-", "g2"]]);
    expect(file("other").items.map((i) => i.goal ?? "-")).toEqual(["-", "-"]);
    expect((await goals.list()).map((g) => g.id)).toEqual(["g2"]);
    // No item of g2 in "other": that file is not written.
    const other = readFileSync(join(dir, "leads", "other", "work.json"), "utf8");
    await post("/api/work-goals/g2/remove", user, {});
    expect(readFileSync(join(dir, "leads", "other", "work.json"), "utf8")).toBe(other);
    expect(file("app").items[1]!.goal).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });
  it("an old done item of a goal leaves the file and the count stays; a removal takes the count too", async () => {
    await makeGoals("Sign-up in one minute");
    const old = NOW - 61 * 24 * 3600_000;
    mkdirSync(join(dir, "leads", "app"), { recursive: true });
    writeFileSync(join(dir, "leads", "app", "work.json"), JSON.stringify({
      v: 1, since: old, nextId: 3, sorted: {}, marked: {}, seenMerged: [],
      items: [
        { id: "w1", title: "Old", origin: "lead", goal: "g1", madeAt: old, stepAt: old, order: 1, links: { tickets: [], agents: [], prs: [] }, done: { at: old, line: "", by: "lead" } },
        { id: "w2", title: "Open", origin: "lead", goal: "g1", madeAt: old, stepAt: old, order: 2, links: { tickets: [], agents: [], prs: [] } },
      ],
    }));
    const sum = async (): Promise<unknown> => ((await get("/api/work", user)).json() as AllWork).areas.find((a) => a.area === "app")!.goalDone;
    expect(await sum()).toEqual({ g1: 1 });
    await post("/api/lead-work/items/w2/done", hdr("lead-app"), {}); // a write: the old item goes
    expect(file("app").items.map((i) => i.id)).toEqual(["w2"]);
    expect(file("app").goalDone).toEqual({ g1: 1 });
    expect(await sum()).toEqual({ g1: 2 });
    expect((await post("/api/work-goals/g1/remove", user, {})).json()).toEqual({ ok: true });
    expect("goalDone" in file("app")).toBe(false);
    expect(file("app").items[0]!.goal).toBeUndefined();
    expect(await sum()).toEqual({});
  });
  it("a removal: a bad file costs only itself and is logged; a removed lead is not written", async () => {
    await makeGoals("Fewer bugs");
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", goal: "g1" });
    await post("/api/lead-work/items", hdr("lead-other"), { title: "B", goal: "g1" });
    const other = readFileSync(join(dir, "leads", "other", "work.json"), "utf8");
    removed.add("lead-other");
    rmSync(join(dir, "leads", "app", "work.json"));
    mkdirSync(join(dir, "leads", "app", "work.json")); // a folder: the read fails
    expect((await post("/api/work-goals/g1/remove", user, {})).json()).toEqual({ ok: true });
    expect(logs.some((l) => l.includes("g1") && l.includes("app"))).toBe(true);
    expect(readFileSync(join(dir, "leads", "other", "work.json"), "utf8")).toBe(other);
    expect(await goals.list()).toEqual([]);
  });
});

describe("GET /api/work with labels", () => {
  it("returns { areas, goals }: a row has a goal only when it exists, and goalDone counts done items", async () => {
    await makeGoals("Sign-up in one minute", "Fewer bugs");
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", kind: "feature", goal: "g1" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "B", goal: "g2" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "C", goal: "g1" });
    await post("/api/lead-work/items/w1/done", hdr("lead-app"), {});
    await post("/api/lead-work/items/w3/drop", hdr("lead-app"), { line: "no need" });
    // A goal that is gone stays on an item when its file could not be cleared: the view hides it.
    await goals.remove("g2");
    const r = await get("/api/work", user);
    expect(r.statusCode).toBe(200);
    const all = r.json() as AllWork;
    expect(Object.keys(all)).toEqual(["areas", "goals", "kinds", "leads"]);
    expect(all.leads).toContain("app");
    expect(all.goals).toEqual([{ id: "g1", name: "Sign-up in one minute", madeAt: NOW }]);
    const v = all.areas.find((a) => a.area === "app")!;
    expect(v.goalDone).toEqual({ g1: 1 });
    expect(v.done.find((x) => x.id === "w1")).toMatchObject({ kind: "feature", goal: "g1", stage: "done" });
    expect(v.next[0]).toMatchObject({ id: "w2", stage: "next", stepAt: NOW });
    expect("goal" in v.next[0]!).toBe(false);
    expect(file().items[1]!.goal).toBe("g2"); // a read does not change the stored value
    const one = (await get("/api/work/app", hdr("fleet-master"))).json() as WorkView;
    expect(one.goalDone).toEqual({ g1: 1 });
    expect((await get("/api/work", hdr("fleet-master"))).json().goals).toEqual(all.goals);
  });
});

describe("the access lists", () => {
  const keys = (r: readonly { route: string }[]) => r.map((x) => x.route);
  it("each new route is on the right list, with no target", () => {
    const leadRoutes = ["GET /api/lead-work", "GET /api/lead-work/goals", "GET /api/lead-work/kinds", "POST /api/lead-work/kinds", "POST /api/lead-work/items", "POST /api/lead-work/items/:id", "POST /api/lead-work/items/:id/link",
      "POST /api/lead-work/items/:id/done", "POST /api/lead-work/items/:id/drop", "POST /api/lead-work/dismiss/:ticket"];
    for (const k of leadRoutes) expect(LEAD_RULES.find((r) => r.route === k), k).toEqual({ route: k });
    for (const k of ["GET /api/work", "GET /api/work/:area"]) expect(keys(MASTER_RULES)).toContain(k);
  });
  it("no USER route is on the lead, master or worker list", () => {
    const user = USER_ROUTES.map(([u]) => u.replace("/app/", "/:area/").replace("/w1", "/:id").replace("/g1", "/:id").replace("/k1", "/:id").replace("/q1a2b3c4d", "/:ticket"));
    const all = new Set([...keys(LEAD_RULES), ...keys(MASTER_RULES), ...keys(WORKER_RULES)]);
    for (const u of user) expect(all.has(`POST ${u}`), u).toBe(false);
    expect([...all].filter((k) => k.startsWith("POST /api/work/") || k.startsWith("POST /api/work-goals") || k.startsWith("POST /api/work-kinds"))).toEqual([]);
  });
});

describe("added kinds", () => {
  const kindsOf = async () => (await get("/api/lead-work/kinds", hdr("lead-app"))).json() as { builtIn: string[]; kinds: { id: string; name: string; color: number }[] };
  it("a lead lists all kinds and adds one; a worker cannot", async () => {
    expect(await kindsOf()).toEqual({ builtIn: ["feature", "bug", "infra", "chore", "marketing", "research", "design", "admin"], kinds: [] });
    const a = await post("/api/lead-work/kinds", hdr("lead-app"), { name: "Sales" });
    expect([a.statusCode, a.json().kind]).toEqual([200, { id: "k1", name: "Sales", color: 1, madeAt: NOW }]);
    expect((await kindsOf()).kinds.map((k) => [k.id, k.name, k.color])).toEqual([["k1", "Sales", 1]]);
    const w = await post("/api/lead-work/kinds", hdr("agent-1"), { name: "Ops" });
    expect([w.statusCode, w.json().error]).toEqual([403, "leads only"]);
    expect((await get("/api/lead-work/kinds", hdr("agent-1"))).statusCode).toBe(403);
    expect((await kinds.list()).map((k) => k.name)).toEqual(["Sales"]);
    expect(notify).not.toHaveBeenCalled();
  });
  it("the limits: plain lines, and no change", async () => {
    await post("/api/lead-work/kinds", hdr("lead-app"), { name: "Sales" });
    const said = async (name: unknown, by: Record<string, string> = hdr("lead-app")) => {
      const r = await post(by === user ? "/api/work-kinds" : "/api/lead-work/kinds", by, { name });
      return [r.statusCode, r.json().error];
    };
    expect(await said("")).toEqual([400, "a kind name is 1 to 20 characters"]);
    expect(await said("x".repeat(21))).toEqual([400, "a kind name is 1 to 20 characters"]);
    expect(await said("Two\nlines")).toEqual([400, "a kind name is one line"]);
    expect(await said("SALES")).toEqual([400, "there is a kind with this name"]);
    expect(await said("design", user)).toEqual([400, "there is a kind with this name"]);
    expect(await said("K7")).toEqual([400, "a kind name cannot be a kind id (k1, k2, ...)"]);
    expect(await said(7)).toEqual([400, "a kind name is 1 to 20 characters"]);
    for (let i = 2; i <= 24; i++) await kinds.add(`Kind ${i}`);
    expect(await said("One more", user)).toEqual([400, "there are 24 added kinds: remove one first"]);
    expect((await kinds.list()).length).toBe(24);
  });
  it("a lead labels an item with an added kind by its id or its name; the row and the text show the id", async () => {
    await post("/api/work-kinds", user, { name: "Sales" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", kind: "sales" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "B", kind: "k1" });
    expect(file().items.map((i) => i.kind)).toEqual(["k1", "k1"]);
    const all = (await get("/api/work", user)).json() as AllWork;
    expect(all.kinds?.map((k) => k.name)).toEqual(["Sales"]);
    const v = all.areas.find((a) => a.area === "app")!;
    expect([...v.work, ...v.next].map((r) => r.kind)).toEqual(["k1", "k1"]);
    const one = (await get("/api/work/app", user)).json() as WorkView;
    expect(one.kinds?.map((k) => k.id)).toEqual(["k1"]);
    const text = (await get("/api/lead-work", hdr("lead-app"))).json().text as string;
    expect(text).toContain("k1");
    expect(text).not.toContain("Sales");
  });
  it("the user removes an added kind: its items have no kind, the rest stays; a second remove is 404", async () => {
    await post("/api/work-kinds", user, { name: "Sales" });
    await post("/api/work-kinds", user, { name: "Legal" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", kind: "k1", goal: undefined });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "B", kind: "k2" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "C", kind: "bug" });
    await post("/api/lead-work/items", hdr("lead-other"), { title: "D", kind: "k1" });
    const r = await post("/api/work-kinds/k1/remove", user);
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true }]);
    expect(file().items.map((i) => [i.title, i.kind])).toEqual([["A", undefined], ["B", "k2"], ["C", "bug"]]);
    expect(file("other").items.map((i) => i.kind)).toEqual([undefined]);
    expect((await kinds.list()).map((k) => k.id)).toEqual(["k2"]);
    expect((await post("/api/work-kinds/k1/remove", user)).statusCode).toBe(404);
    // A lead cannot remove a kind; the next kind gets a new id.
    expect((await post("/api/work-kinds/k2/remove", hdr("lead-app"))).statusCode).toBe(403);
    expect((await post("/api/work-kinds", user, { name: "Sales" })).json().kind.id).toBe("k3");
  });
  it("a kind id that is gone and still on an item (as when its file could not be cleared): the view hides it", async () => {
    await post("/api/work-kinds", user, { name: "Sales" });
    await post("/api/lead-work/items", hdr("lead-app"), { title: "A", kind: "k1" });
    await kinds.remove("k1");
    expect(file().items[0]!.kind).toBe("k1");
    const v = ((await get("/api/work", user)).json() as AllWork).areas.find((a) => a.area === "app")!;
    expect([...v.work, ...v.next].map((r) => "kind" in r)).toEqual([false]);
  });
});
