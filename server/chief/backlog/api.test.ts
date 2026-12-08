// server/chief/backlog/api.test.ts — the routes of the Backlog's ideas and Give to a lead: real
// gate, real IdeaStore and WorkStore in a temp dir; the agents, the queue and the lead's line are fakes.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { registerCoordinatorGate } from "../../coordinator/gate.js";
import { registerStrongAccess } from "../access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, CONSOLE_HEADER, DeviceStore, USER_HEADER } from "../auth.js";
import { CHIEF_ERR, makeGate, type ChiefGate } from "../gate.js";
import type { ActionResult } from "../queue/actions.js";
import type { QueueItem } from "../queue/types.js";
import { lines } from "../work/text.js";
import { WorkStore } from "../work/store.js";
import type { WorkFile } from "../work/types.js";
import { BACKLOG_ERR, IDEA_WRITES_PER_MINUTE, registerBacklogApi } from "./api.js";
import { IDEA_ERR, IDEA_MAX, IDEAS_FILE, IdeaStore, type Idea } from "./ideas.js";

const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime();
const HARD = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" };
const CONSOLE_TOKEN = "c".repeat(43);
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree: `/ws/wt-${id}`, cwd: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}-0123456789`, status: "running", createdAt: 1, ...o,
});
const RECORDS: Record<string, AgentRecord> = {
  "lead-app": rec("lead-app", { kind: "lead", area: "app" }),
  "agent-1": rec("agent-1", { spawnedBy: "lead-app" }),
  "fleet-master": rec("fleet-master", { kind: "fleet-master" }),
  coordinator: rec("coordinator", { kind: "coordinator" as AgentRecord["kind"] }),
};
const hdr = (id: string): Record<string, string> => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: RECORDS[id]!.hookToken! });
const ticket = (id: string, o: Partial<QueueItem> = {}): QueueItem => ({
  id, kind: "question", agentId: "agent-9", createdBy: { agentId: "agent-9", kind: "agent" }, repo: "app", area: "app",
  title: "Check the old import", body: "body", createdAt: NOW - 10, updatedAt: NOW - 5, status: "withdrawn", lastError: "agent-gone",
  closedAt: NOW - 5, blocking: false, history: [], answerSeq: 0, backlog: { at: NOW - 20 }, ...o,
} as QueueItem);
const GONE = "qgone0001";
const HELD = "qheld0001";

let dir: string;
let app: FastifyInstance;
let user: Record<string, string>;
let notify: ReturnType<typeof vi.fn>;
let forget: ReturnType<typeof vi.fn>;
let changed: ReturnType<typeof vi.fn>;
let ideas: IdeaStore;
let clock: number;
let live: string[];
let tickets: QueueItem[];
let logs: string[];

const workFile = (area = "app"): WorkFile => JSON.parse(readFileSync(join(dir, "leads", area, "work.json"), "utf8")) as WorkFile;
const ideasOnDisk = (): Idea[] => existsSync(join(dir, IDEAS_FILE)) ? (JSON.parse(readFileSync(join(dir, IDEAS_FILE), "utf8")) as { ideas: Idea[] }).ideas : [];

async function build(o: { misconfigured?: string; strong?: boolean } = {}): Promise<void> {
  await app?.close();
  const devices = new DeviceStore(join(dir, "user-devices.json"));
  user = { [USER_HEADER]: await devices.add("laptop") };
  const agents = { load: async (id: string) => RECORDS[id] ?? null, list: async () => Object.values(RECORDS) };
  const gate: ChiefGate = makeGate({
    misconfigured: o.misconfigured ?? null, userAuth: "log",
    deps: { devices, agents, consoleToken: { verify: (t: string) => t === CONSOLE_TOKEN } },
  });
  app = Fastify();
  if (o.strong) {
    registerCoordinatorGate(app);
    registerStrongAccess(app, { gate, agents, queue: { get: async () => null }, pageRoute: "/*", env: HARD });
  }
  registerBacklogApi(app, {
    gate, ideas, agents, areas: async () => live, notify,
    store: new WorkStore({ leadsDir: join(dir, "leads"), now: () => clock }),
    queue: { get: async (id: string) => tickets.find((t) => t.id === id) ?? null },
    actions: { forget },
    now: () => clock, log: (s: string) => { logs.push(s); },
  });
  await app.ready();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "backlog-api-"));
  clock = NOW;
  logs = [];
  live = ["app"];
  tickets = [ticket(GONE), ticket(HELD, { status: "snoozed", lastError: undefined, closedAt: undefined })];
  notify = vi.fn();
  forget = vi.fn(async (id: string): Promise<ActionResult> => ({ code: 200, item: { ...tickets.find((t) => t.id === id)!, backlog: undefined } }));
  changed = vi.fn();
  ideas = new IdeaStore({ file: join(dir, IDEAS_FILE), onChange: changed, now: () => clock });
  await build();
});
afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

const call = (method: "GET" | "POST" | "DELETE", url: string, headers: Record<string, string>, payload?: unknown) =>
  app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
const addIdea = async (text: string): Promise<Idea> => {
  const r = await call("POST", "/api/backlog/ideas", user, { text });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { idea: Idea }).idea;
};

describe("the user's routes", () => {
  it("GET: no ideas at first; add, list (newest first), change, delete", async () => {
    const empty = await call("GET", "/api/backlog/ideas", user);
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ ideas: [] });
    const a = await addIdea("  first idea ");
    expect(a).toMatchObject({ text: "first idea", at: NOW, updatedAt: NOW });
    clock = NOW + 1_000;
    const b = await addIdea("second idea");
    expect((await call("GET", "/api/backlog/ideas", user)).json()).toEqual({ ideas: [b, a] });
    clock = NOW + 2_000;
    const set = await call("POST", `/api/backlog/ideas/${a.id}`, user, { text: "first, changed" });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toEqual({ idea: { ...a, text: "first, changed", updatedAt: NOW + 2_000 } });
    const del = await call("DELETE", `/api/backlog/ideas/${b.id}`, user);
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true });
    expect(ideasOnDisk().map((i) => i.id)).toEqual([a.id]);
    // Each change is one {type:"backlog"} event (the store's onChange).
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it("a bad text → 400; an unknown or bad id → 404; a bad body → 400; nothing is written", async () => {
    const a = await addIdea("keep me");
    changed.mockClear();
    expect((await call("POST", "/api/backlog/ideas", user, { text: "   " })).json()).toEqual({ error: IDEA_ERR.text });
    expect((await call("POST", "/api/backlog/ideas", user, { text: "x".repeat(121) })).json()).toEqual({ error: IDEA_ERR.text });
    expect((await call("POST", "/api/backlog/ideas", user, { text: 5 })).statusCode).toBe(400);
    expect((await call("POST", "/api/backlog/ideas", user, { text: "a", more: 1 })).statusCode).toBe(400);
    expect((await call("POST", "/api/backlog/ideas", user)).statusCode).toBe(400);
    expect((await call("POST", `/api/backlog/ideas/${a.id}`, user, { text: "" })).statusCode).toBe(400);
    for (const id of ["i00000000", "nope", "..%2F..%2Fx"]) {
      expect((await call("POST", `/api/backlog/ideas/${id}`, user, { text: "x" })).statusCode, id).toBe(404);
      expect((await call("DELETE", `/api/backlog/ideas/${id}`, user)).statusCode, id).toBe(404);
      expect((await call("POST", `/api/backlog/ideas/${id}/give`, user, { area: "app" })).statusCode, id).toBe(404);
    }
    expect(ideasOnDisk()).toEqual([a]);
    expect(changed).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("the store is full: 400 with its words", async () => {
    for (let n = 0; n < 200; n++) {
      clock += 60_000; // keeps the write cap out of this test
      await ideas.add(`idea ${n}`);
    }
    clock += 60_000;
    const r = await call("POST", "/api/backlog/ideas", user, { text: "one more" });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: IDEA_ERR.full });
  });
});

describe("the wall: every route is the user's alone, the GET too", () => {
  const ROUTES = (id: string): [ "GET" | "POST" | "DELETE", string, unknown][] => [
    ["GET", "/api/backlog/ideas", undefined],
    ["POST", "/api/backlog/ideas", { text: "an agent's idea" }],
    ["POST", `/api/backlog/ideas/${id}`, { text: "changed by an agent" }],
    ["DELETE", `/api/backlog/ideas/${id}`, undefined],
    ["POST", `/api/backlog/ideas/${id}/give`, { area: "app" }],
    ["POST", `/api/backlog/tickets/${GONE}/give`, { area: "app" }],
  ];
  // [who, headers, no level]: a caller with no level gets the wall's 401 under strong protection.
  const callers = (): [string, Record<string, string>, boolean][] => [
    ["a worker", hdr("agent-1"), false], ["a lead", hdr("lead-app"), false], ["the Coordinator", hdr("coordinator"), false],
    ["the fleet master", hdr("fleet-master"), false], ["a worker with the user's token too", { ...hdr("agent-1"), ...user }, false],
    ["an agent's header with a wrong token", { [AGENT_HEADER]: "agent-1", [AGENT_TOKEN_HEADER]: "wrong" }, true],
    // The CLI with no device token: the console's own account, or no credential at all.
    ["the CLI (the console's own account)", { [CONSOLE_HEADER]: CONSOLE_TOKEN }, false], ["no credential", {}, true],
  ];

  for (const strong of [false, true]) {
    it(`each agent → 403, the CLI and no credential → refused; nothing is read, written or sent${strong ? " (strong protection: the wall and the route)" : ""}`, async () => {
      if (strong) await build({ strong: true });
      const idea = await addIdea("the user's own");
      changed.mockClear();
      for (const [who, h, noLevel] of callers()) {
        for (const [method, url, body] of ROUTES(idea.id)) {
          const r = await call(method, url, h, body);
          const want = strong && noLevel ? 401 : 403;
          expect(r.statusCode, `${who} ${method} ${url}`).toBe(want);
          expect(JSON.stringify(r.json()), `${who} ${method} ${url}`).not.toContain("the user's own");
          if (!strong && h[AGENT_HEADER]) expect(r.json(), `${who} ${method} ${url}`).toEqual({ error: BACKLOG_ERR.userOnly });
          if (!strong && !h[AGENT_HEADER]) expect(r.json(), `${who} ${method} ${url}`).toMatchObject({ error: CHIEF_ERR.pairRequired });
        }
      }
      expect(ideasOnDisk()).toEqual([idea]);
      expect(existsSync(join(dir, "leads"))).toBe(false);
      expect(changed).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(forget).not.toHaveBeenCalled();
      // The user passes the same wall.
      expect((await call("GET", "/api/backlog/ideas", user)).json()).toEqual({ ideas: [idea] });
    });
  }

  it("strong protection: the Coordinator's GET passes the wall (it may read) and the route refuses it", async () => {
    await build({ strong: true });
    await addIdea("not for the Coordinator");
    const r = await call("GET", "/api/backlog/ideas", hdr("coordinator"));
    expect(r.statusCode).toBe(403);
    // The route's own words, not the wall's: the request reached the route.
    expect(r.json()).toEqual({ error: BACKLOG_ERR.userOnly });
  });

  it("misconfigured: 503 on every route, for every caller", async () => {
    await build({ misconfigured: "CHIEF_CONSOLE_URL is not set" });
    for (const [method, url, body] of ROUTES("iabcdefgh")) {
      for (const h of [user, hdr("agent-1"), {}]) expect((await call(method, url, h, body)).statusCode, `${method} ${url}`).toBe(503);
    }
  });
});

describe(`the write cap: ${IDEA_WRITES_PER_MINUTE} writes a minute`, () => {
  it("the 31st write in a minute → 429 and no change; a GET still answers; a minute later writes go again", async () => {
    expect(IDEA_WRITES_PER_MINUTE).toBe(30);
    const first = await addIdea("first");
    for (let n = 1; n < 30; n++) {
      clock += 1_000;
      const r = await call("POST", `/api/backlog/ideas/${first.id}`, user, { text: `change ${n}` });
      expect(r.statusCode, `write ${n + 1}`).toBe(200);
    }
    const before = ideasOnDisk();
    for (const [method, url, body] of [
      ["POST", "/api/backlog/ideas", { text: "one too many" }], ["POST", `/api/backlog/ideas/${first.id}`, { text: "x" }],
      ["DELETE", `/api/backlog/ideas/${first.id}`, undefined], ["POST", `/api/backlog/ideas/${first.id}/give`, { area: "app" }],
      ["POST", `/api/backlog/tickets/${GONE}/give`, { area: "app" }],
    ] as const) {
      const r = await call(method, url, user, body);
      expect(r.statusCode, `${method} ${url}`).toBe(429);
      expect(r.json()).toEqual({ error: BACKLOG_ERR.tooMany });
    }
    expect(ideasOnDisk()).toEqual(before);
    expect(forget).not.toHaveBeenCalled();
    expect((await call("GET", "/api/backlog/ideas", user)).statusCode).toBe(200);
    // The window moves: the first write is more than a minute old.
    clock = NOW + 60_001;
    expect((await call("POST", "/api/backlog/ideas", user, { text: "a new minute" })).statusCode).toBe(200);
  });

  it("only writes count: GETs and the refused requests of agents do not", async () => {
    for (let n = 0; n < 40; n++) {
      expect((await call("GET", "/api/backlog/ideas", user)).statusCode).toBe(200);
      expect((await call("POST", "/api/backlog/ideas", hdr("agent-1"), { text: "x" })).statusCode).toBe(403);
    }
    for (let n = 0; n < 30; n++) await addIdea(`idea ${n}`);
    expect((await call("POST", "/api/backlog/ideas", user, { text: "the 31st" })).statusCode).toBe(429);
  });
});

describe("Give to a lead: an idea", () => {
  it("writes a work item with origin user, sends the [work] line, then removes the idea", async () => {
    const idea = await addIdea("Move the build to the new runner");
    changed.mockClear();
    const r = await call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area: "app" });
    expect(r.statusCode, r.body).toBe(200);
    const item = (r.json() as { item: WorkFile["items"][number] }).item;
    expect(item).toMatchObject({ id: "w1", title: "Move the build to the new runner", origin: "user", decidedAt: NOW, madeAt: NOW });
    expect(workFile().items).toEqual([item]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("app", lines.userAdded("w1", "Move the build to the new runner"));
    expect(notify.mock.calls[0]![1]).toMatch(/^\[work\] The user added w1: /);
    expect(ideasOnDisk()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("an unknown lead, a removed lead or a bad area → 404; the idea stays and no list is written", async () => {
    const idea = await addIdea("stays here");
    // "old": still in the list of areas, but its lead's record has removedAt (remove.ts sets it first).
    RECORDS["lead-old"] = rec("lead-old", { kind: "lead", area: "old", removedAt: NOW - 1 });
    live = ["app", "old"];
    onTestFinished(() => { delete RECORDS["lead-old"]; });
    for (const area of ["nope", "old", "../x", ""]) {
      const r = await call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area });
      expect(r.statusCode, area).toBe(404);
      expect(r.json()).toEqual({ error: BACKLOG_ERR.noLead });
    }
    expect((await call("POST", `/api/backlog/ideas/${idea.id}/give`, user, {})).statusCode).toBe(400);
    expect(ideasOnDisk()).toEqual([idea]);
    expect(existsSync(join(dir, "leads"))).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it("an idea of the most characters (one work title) gives fine, all of its text in the title", async () => {
    const text = "x".repeat(IDEA_MAX);
    const idea = await addIdea(text);
    const r = await call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area: "app" });
    expect(r.statusCode, r.body).toBe(200);
    expect(workFile().items.map((i) => i.title)).toEqual([text]);
    expect(notify).toHaveBeenCalledWith("app", lines.userAdded("w1", text));
    expect(ideasOnDisk()).toEqual([]);
  });

  it("the work list still refuses an item it cannot take (a longer idea of a hand-edited file): 400 with its words; the idea stays", async () => {
    const idea: Idea = { id: "ilong0001", text: "x".repeat(IDEA_MAX + 1), at: NOW, updatedAt: NOW };
    writeFileSync(join(dir, IDEAS_FILE), JSON.stringify({ ideas: [idea] }));
    const r = await call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area: "app" });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "title must be 1 to 120 characters" });
    expect(ideasOnDisk()).toEqual([idea]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("the idea is removed only after the work item is written: a write that fails keeps it", async () => {
    const idea = await addIdea("keep on a failed write");
    await app.close();
    const agents = { load: async (id: string) => RECORDS[id] ?? null, list: async () => Object.values(RECORDS) };
    const devices = new DeviceStore(join(dir, "user-devices.json"));
    user = { [USER_HEADER]: await devices.add("phone") };
    app = Fastify();
    const failing = new WorkStore({ leadsDir: join(dir, "leads") });
    vi.spyOn(failing, "update").mockRejectedValue(new Error("disk full"));
    registerBacklogApi(app, {
      gate: makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } }),
      ideas, agents, areas: async () => live, notify, store: failing,
      queue: { get: async () => null }, actions: { forget }, now: () => clock, log: () => {},
    });
    const r = await call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area: "app" });
    expect(r.statusCode).toBe(500);
    expect(ideasOnDisk()).toEqual([idea]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("the item is written and the remove of the idea throws: 200 with the item, one work item, a log; the idea stays", async () => {
    const idea = await addIdea("a remove that fails");
    vi.spyOn(ideas, "removeIf").mockRejectedValueOnce(new Error("disk full"));
    const r = await call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area: "app" });
    expect(r.statusCode, r.body).toBe(200);
    expect((r.json() as { item: unknown }).item).toMatchObject({ id: "w1", title: "a remove that fails" });
    expect(workFile().items).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(ideasOnDisk()).toEqual([idea]);
    expect(logs).toEqual([`[backlog] ${idea.id}: the item is written, disk full`]);
  });

  it("an edit or a delete between the read and the remove: the item has the read text, the user's change stays", async () => {
    const edited = await addIdea("the first text");
    const deleted = await addIdea("deleted meanwhile");
    // The change lands on the ideas file's chain while the item is written (the lead's line goes
    // between the two), so it is there before the remove.
    notify.mockImplementationOnce(() => { clock += 1_000; void ideas.set(edited.id, "the new text"); });
    const r = await call("POST", `/api/backlog/ideas/${edited.id}/give`, user, { area: "app" });
    expect(r.statusCode, r.body).toBe(200);
    expect(workFile().items.map((i) => i.title)).toEqual(["the first text"]);
    expect(ideasOnDisk()).toEqual([{ ...edited, text: "the new text", updatedAt: NOW + 1_000 }, deleted]);
    notify.mockImplementationOnce(() => { void ideas.remove(deleted.id); });
    const d = await call("POST", `/api/backlog/ideas/${deleted.id}/give`, user, { area: "app" });
    expect(d.statusCode, d.body).toBe(200);
    expect(workFile().items.map((i) => i.title)).toEqual(["the first text", "deleted meanwhile"]);
    expect(ideasOnDisk().map((i) => i.id)).toEqual([edited.id]);
    expect(logs).toEqual([edited.id, deleted.id].map((id) => `[backlog] ${id}: the item is written; the idea changed or went meanwhile, so it stays`));
  });

  it("two gives of one idea at the same time: one work item, the other answer is 404", async () => {
    const idea = await addIdea("only once");
    const [a, b] = await Promise.all([
      call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area: "app" }),
      call("POST", `/api/backlog/ideas/${idea.id}/give`, user, { area: "app" }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 404]);
    expect(workFile().items).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe("Give to a lead: the ticket of an agent that is gone", () => {
  it("its title becomes the work item, the [work] line goes, then the mark goes (forget)", async () => {
    const r = await call("POST", `/api/backlog/tickets/${GONE}/give`, user, { area: "app" });
    expect(r.statusCode, r.body).toBe(200);
    expect((r.json() as { item: unknown }).item).toMatchObject({ id: "w1", title: "Check the old import", origin: "user", decidedAt: NOW });
    expect(workFile().items.map((i) => i.title)).toEqual(["Check the old import"]);
    expect(notify).toHaveBeenCalledWith("app", lines.userAdded("w1", "Check the old import"));
    expect(forget).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledWith(GONE);
    // forget comes after the item is written.
    expect(forget.mock.invocationCallOrder[0]!).toBeGreaterThan(notify.mock.invocationCallOrder[0]!);
  });

  it("the item is written and forget throws or refuses: 200 with the item, one work item, a log", async () => {
    forget.mockRejectedValueOnce(new Error("disk full"));
    const r = await call("POST", `/api/backlog/tickets/${GONE}/give`, user, { area: "app" });
    expect(r.statusCode, r.body).toBe(200);
    expect((r.json() as { item: unknown }).item).toMatchObject({ id: "w1", title: "Check the old import" });
    expect(workFile().items).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([`[backlog] ${GONE}: the item is written, disk full`]);
    forget.mockResolvedValueOnce({ code: 409, body: { error: "not-gone-held" } } as ActionResult);
    clock += 1_000;
    const again = await call("POST", `/api/backlog/tickets/${GONE}/give`, user, { area: "app" });
    expect(again.statusCode, again.body).toBe(200);
    expect(logs[1]).toBe(`[backlog] ${GONE}: the item is written, the mark stays (409 not-gone-held)`);
  });

  it("only a ticket on hold whose agent is gone: another ticket → 409, an unknown one → 404; nothing is written", async () => {
    tickets.push(ticket("qopen0001", { status: "open", lastError: undefined, closedAt: undefined, backlog: undefined }));
    tickets.push(ticket("qgone0002", { backlog: undefined }));
    for (const id of [HELD, "qopen0001", "qgone0002"]) {
      const r = await call("POST", `/api/backlog/tickets/${id}/give`, user, { area: "app" });
      expect(r.statusCode, id).toBe(409);
      expect(r.json()).toEqual({ error: "not-gone-held" });
    }
    for (const id of ["q00000000", "nope"]) expect((await call("POST", `/api/backlog/tickets/${id}/give`, user, { area: "app" })).statusCode, id).toBe(404);
    expect(existsSync(join(dir, "leads"))).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  it("an unknown lead → 404: no item, no line, the ticket keeps its mark", async () => {
    const r = await call("POST", `/api/backlog/tickets/${GONE}/give`, user, { area: "nope" });
    expect(r.statusCode).toBe(404);
    expect(existsSync(join(dir, "leads"))).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });
});
