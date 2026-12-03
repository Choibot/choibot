// server/chief/work/watch.test.ts — the links of a new worker or ticket, the steps and the auto done.
// A real WorkStore in a temp dir and a real hub; the agents, the queue and the notice are fakes.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { EventHub } from "../../events.js";
import type { QueueItem } from "../queue/types.js";
import { addItem, backItem, emptyFile, linkRef } from "./ops.js";
import { WorkStore } from "./store.js";
import { LEAD_GONE } from "./api.js";
import { checkItemOfLead, linkOnCreate, startWorkWatch } from "./watch.js";
import type { WorkFile } from "./types.js";

const T0 = 1_800_000_000_000;
const PR = "https://github.com/o/r/pull/199";
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "running", createdAt: 1, ...o,
});
const RECORDS: Record<string, AgentRecord> = {
  "lead-app": rec("lead-app", { kind: "lead", area: "app" }),
  "agent-1": rec("agent-1", { spawnedBy: "lead-app" }),
  "agent-2": rec("agent-2", { spawnedBy: "lead-app" }),
  "agent-3": rec("agent-3", { spawnedBy: "lead-app", prUrl: PR }),
  "agent-9": rec("agent-9", { spawnedBy: "lead-other" }),
  "lead-other": rec("lead-other", { kind: "lead", area: "other" }),
};
const ticket = (id: string, agentId: string, o: Partial<QueueItem> = {}): QueueItem => ({
  id, kind: "question", agentId, createdBy: { agentId, kind: "worker" }, repo: "app", area: "app",
  title: "t", body: "b", createdAt: T0, updatedAt: T0, status: "open", blocking: true, history: [], answerSeq: 0, ...o,
});
const prTicket = (id: string, o: Partial<QueueItem> = {}): QueueItem =>
  ticket(id, "agent-1", { kind: "pr", pr: { url: PR, number: 199 } as never, ...o });
const mergedPr = (id = "qpr000001"): QueueItem => prTicket(id, { status: "withdrawn", lastError: "merged" });

let dir: string;
let store: WorkStore;
let hub: EventHub;
let tickets: QueueItem[];
let notify: ReturnType<typeof vi.fn>;
let now: number;
let stop: () => void;
// The removal of a lead (chief/leads/remove.ts): removedAt on its record, and its area out of the live list.
const removed = new Set<string>();
let live: string[];
const agents = {
  load: async (id: string): Promise<AgentRecord | null> => {
    const r = RECORDS[id];
    return r && removed.has(id) ? { ...r, removedAt: T0 } : r ?? null;
  },
  list: async () => Object.values(RECORDS),
};
const areas = async (): Promise<string[]> => live;
const read = (area = "app"): Promise<WorkFile> => store.read(area);
const seed = async (fn: (f: WorkFile) => WorkFile, area = "app"): Promise<void> => { await store.update(area, fn); };
const mk = (f: WorkFile, links: string[] = []): WorkFile => {
  let g = (addItem(f, { title: "Feature", origin: "lead", now: T0 }) as { file: WorkFile }).file;
  const id = `w${g.nextId - 1}`;
  for (const l of links) g = (linkRef(g, id, l, T0) as { file: WorkFile }).file;
  return g;
};
const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 40)); };
const emitQueue = (item: QueueItem): void => hub.emitEvent({ type: "queue", item });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "work-watch-"));
  now = T0 + 1000;
  store = new WorkStore({ leadsDir: join(dir, "leads"), now: () => T0 });
  hub = new EventHub();
  tickets = [];
  notify = vi.fn();
  live = ["app", "other"];
  removed.clear();
  stop = startWorkWatch({
    hub, store, agents, queue: { list: async () => tickets, get: async (id) => tickets.find((t) => t.id === id) ?? null },
    areas, notify, now: () => now, log: () => {},
  });
});
afterEach(() => { stop(); rmSync(dir, { recursive: true, force: true }); });

describe("checkItemOfLead", () => {
  const d = (): { store: WorkStore; agents: typeof agents } => ({ store, agents });
  beforeEach(async () => { await seed((f) => mk(f)); });
  it("gives the area of a lead with an open item of its own list", async () => {
    expect(await checkItemOfLead(d(), "lead-app", "w1")).toEqual({ area: "app" });
  });
  it("refuses a caller that is not a lead", async () => {
    expect(await checkItemOfLead(d(), "agent-1", "w1")).toEqual({ error: "item is for leads only", code: 400 });
    expect(await checkItemOfLead(d(), "nobody", "w1")).toEqual({ error: "item is for leads only", code: 400 });
  });
  it("refuses an item that is not open in the list of the lead", async () => {
    expect(await checkItemOfLead(d(), "lead-app", "w3")).toEqual({ error: "no open item w3 in your list", code: 400 });
    expect(await checkItemOfLead(d(), "lead-other", "w1")).toEqual({ error: "no open item w1 in your list", code: 400 });
  });
  it("refuses a text that is not an item id", async () => {
    expect(await checkItemOfLead(d(), "lead-app", "../x")).toEqual({ error: "item must look like w3", code: 400 });
  });
  it("refuses a done item", async () => {
    await seed((f) => ({ ...f, items: f.items.map((i) => ({ ...i, done: { at: T0, line: "", by: "lead" as const } })) }));
    expect(await checkItemOfLead(d(), "lead-app", "w1")).toEqual({ error: "no open item w1 in your list", code: 400 });
  });
});

describe("linkOnCreate", () => {
  it("links a worker and a ticket to the item", async () => {
    await seed((f) => mk(f));
    await linkOnCreate({ store, agents }, "lead-app", "w1", "agent-1");
    await linkOnCreate({ store, agents }, "lead-app", "w1", "q1a2b3c4d");
    expect((await read()).items[0]!.links).toEqual({ tickets: ["q1a2b3c4d"], agents: ["agent-1"], prs: [] });
  });
  it("never throws: a lead with no record, an unknown item", async () => {
    await linkOnCreate({ store, agents }, "nobody", "w1", "agent-1", () => {});
    await linkOnCreate({ store, agents }, "lead-app", "w9", "agent-1", () => {});
  });
});

describe("steps", () => {
  beforeEach(async () => { await seed((f) => mk(f, ["agent-1", "q1a2b3c4d"])); tickets = [ticket("q1a2b3c4d", "agent-1")]; });
  const stepAt = async (): Promise<number> => (await read()).items[0]!.stepAt;

  it("a status change of a linked ticket is a step; the same status again is not", async () => {
    emitQueue(ticket("q1a2b3c4d", "agent-1")); // first sight, open: no step
    await settle();
    expect(await stepAt()).toBe(T0);
    now = T0 + 5000;
    emitQueue(ticket("q1a2b3c4d", "agent-1", { status: "answered" }));
    await settle();
    expect(await stepAt()).toBe(T0 + 5000);
    now = T0 + 9000;
    emitQueue(ticket("q1a2b3c4d", "agent-1", { status: "answered", updatedAt: T0 + 8000 })); // a delivery write
    await settle();
    expect(await stepAt()).toBe(T0 + 5000);
  });
  it("a ticket of no item is no step and writes nothing", async () => {
    tickets = [ticket("q9a2b3c4d", "agent-2")];
    emitQueue(ticket("q9a2b3c4d", "agent-2", { status: "answered" }));
    await settle();
    expect(await stepAt()).toBe(T0);
  });
  it("a ticket of a worker of another lead is not looked at", async () => {
    emitQueue(ticket("q1a2b3c4d", "agent-9", { status: "answered" }));
    await settle();
    expect(await stepAt()).toBe(T0);
  });
  it("a notice of a script is no step and no line, in no list", async () => {
    const notice = (o: Partial<QueueItem>): QueueItem =>
      ticket("q9a2b3c4d", "console", { createdBy: { agentId: "console", kind: "script" }, repo: "script/notice", area: "script/notice", blocking: false, ...o });
    now = T0 + 5000;
    for (const o of [{}, { status: "snoozed" }, { status: "open" }, { status: "answered", answer: { value: "approve", by: "user", via: "tab", at: T0 } }, { status: "withdrawn" }] as Partial<QueueItem>[]) {
      tickets = [notice(o)];
      emitQueue(tickets[0]!);
      await settle();
    }
    expect(await stepAt()).toBe(T0);
    expect(notify).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "leads", "notice"))).toBe(false);
  });
  it("a notice that a lead linked by hand is a step of that item, and no line goes to the lead", async () => {
    await seed((f) => mk(f, ["q9a2b3c4d"]));
    const { id } = (await read()).items.at(-1)!;
    const done = ticket("q9a2b3c4d", "console", {
      createdBy: { agentId: "console", kind: "script" }, repo: "script/notice", area: "script/notice", blocking: false,
      status: "answered", answer: { value: "approve", by: "user", via: "tab", at: T0 },
    });
    now = T0 + 5000;
    tickets = [done];
    emitQueue(done);
    await settle();
    const item = (await read()).items.find((i) => i.id === id)!;
    expect([item.stepAt, item.done]).toEqual([T0 + 5000, undefined]);
    expect(notify).not.toHaveBeenCalled();
  });
  it("a status change of a linked worker is a step", async () => {
    now = T0 + 6 * 60_000;
    hub.emitEvent({ type: "agent-status", agentId: "agent-1", status: "idle" });
    await settle();
    expect(await stepAt()).toBe(T0 + 6 * 60_000);
  });
  it("flips of a worker inside 5 minutes are one write", async () => {
    const changes: string[] = [];
    store = new WorkStore({ leadsDir: join(dir, "leads"), now: () => T0, onChange: (a) => changes.push(a) });
    stop();
    stop = startWorkWatch({ hub, store, agents, queue: { list: async () => tickets, get: async () => null }, areas, notify, now: () => now, log: () => {} });
    now = T0 + 6 * 60_000;
    hub.emitEvent({ type: "agent-status", agentId: "agent-1", status: "idle" });
    await settle();
    now += 60_000;
    hub.emitEvent({ type: "agent-status", agentId: "agent-1", status: "running" });
    await settle();
    expect(changes).toEqual(["app"]);
    now += 6 * 60_000;
    hub.emitEvent({ type: "agent-status", agentId: "agent-1", status: "idle" });
    await settle();
    expect(changes).toEqual(["app", "app"]);
  });
  it("a worker that is not linked is no step", async () => {
    hub.emitEvent({ type: "agent-status", agentId: "agent-2", status: "idle" });
    await settle();
    expect(await stepAt()).toBe(T0);
  });
});

describe("a merged pull request", () => {
  beforeEach(async () => { await seed((f) => mk(f, ["agent-1"])); tickets = [mergedPr()]; });

  it("closes the item once and tells the lead once, for the same event three times", async () => {
    emitQueue(mergedPr());
    emitQueue(mergedPr());
    emitQueue(mergedPr());
    await settle();
    const f = await read();
    expect(f.items[0]!.done).toEqual({ at: T0 + 1000, line: "Pull request #199 merged", by: "console" });
    expect(f.seenMerged).toEqual(["qpr000001"]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("app", "[work] w1 is done: pull request #199 merged. If work is left, add an item.");
  });
  it("leaves the item open after the user brought it back, for the same event again", async () => {
    emitQueue(mergedPr());
    await settle();
    await seed((f) => { const r = backItem(f, "w1", T0 + 2000); return (r as { file: WorkFile }).file; });
    emitQueue(mergedPr());
    emitQueue({ ...mergedPr(), updatedAt: T0 + 9 });
    await settle();
    expect((await read()).items[0]!.done).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it("does not close the item while another linked ticket is open", async () => {
    tickets = [mergedPr(), ticket("q2a2b3c4d", "agent-1")];
    emitQueue(mergedPr());
    await settle();
    const f = await read();
    expect(f.items[0]!.done).toBeUndefined();
    expect(f.seenMerged).toEqual(["qpr000001"]);
    expect(notify).not.toHaveBeenCalled();
  });
  it("does not close the item while another linked pull request has an open ticket", async () => {
    const other = prTicket("qpr000002", { pr: { url: "https://github.com/o/r/pull/200", number: 200 } as never });
    await seed((f) => (linkRef(f, "w1", "https://github.com/o/r/pull/200", T0) as { file: WorkFile }).file);
    tickets = [mergedPr(), other];
    emitQueue(mergedPr());
    await settle();
    expect((await read()).items[0]!.done).toBeUndefined();
  });
  it("closes the item when the worker record is gone, by the ticket link", async () => {
    await seed((f) => (linkRef(f, "w1", "qpr000001", T0) as { file: WorkFile }).file);
    const gone = { ...mergedPr(), agentId: "agent-gone" };
    tickets = [gone];
    emitQueue(gone);
    await settle();
    expect((await read()).items[0]!.done?.by).toBe("console");
    expect(notify).toHaveBeenCalledWith("app", "[work] w1 is done: pull request #199 merged. If work is left, add an item.");
  });
  it("keeps at most 500 ids in seenMerged", async () => {
    await seed((f) => ({ ...f, seenMerged: Array.from({ length: 500 }, (_, k) => `qold${k}`) }));
    emitQueue(mergedPr());
    await settle();
    const s = (await read()).seenMerged;
    expect(s).toHaveLength(500);
    expect(s[0]).toBe("qold1");
    expect(s.at(-1)).toBe("qpr000001");
  });
  it("a lead that does not run: the notice drops and nothing throws", async () => {
    notify.mockImplementation(() => { throw new Error("no runtime"); });
    emitQueue(mergedPr());
    await settle();
    expect((await read()).items[0]!.done?.by).toBe("console");
  });
  it("survives a store error and handles the next event", async () => {
    const spy = vi.spyOn(store, "update").mockRejectedValueOnce(new Error("disk"));
    emitQueue(mergedPr());
    await settle();
    spy.mockRestore();
    emitQueue(mergedPr("qpr000003"));
    tickets = [mergedPr("qpr000003")];
    await settle();
    expect((await read()).items[0]!.done?.by).toBe("console");
  });
});

describe("a merged pull request of one worker with two items", () => {
  const PR2 = "https://github.com/o/r/pull/200";
  const pr2 = (o: Partial<QueueItem> = {}): QueueItem => prTicket("qpr000002", { pr: { url: PR2, number: 200 } as never, ...o });
  const merged2 = (): QueueItem => pr2({ status: "withdrawn", lastError: "merged" });
  const doneOf = async (): Promise<(string | undefined)[]> => (await read()).items.map((i) => i.done?.line);

  it("by the address: the first merge closes only its item; the second item stays open until its own merge", async () => {
    await seed((f) => mk(mk(f, ["agent-1", PR]), ["agent-1", PR2]));
    tickets = [mergedPr(), pr2()];
    emitQueue(mergedPr());
    await settle();
    expect(await doneOf()).toEqual(["Pull request #199 merged", undefined]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("app", "[work] w1 is done: pull request #199 merged. If work is left, add an item.");
    tickets = [mergedPr(), merged2()];
    emitQueue(merged2());
    await settle();
    expect(await doneOf()).toEqual(["Pull request #199 merged", "Pull request #200 merged"]);
    expect(notify).toHaveBeenLastCalledWith("app", "[work] w2 is done: pull request #200 merged. If work is left, add an item.");
  });
  it("by the ticket id: the same", async () => {
    await seed((f) => mk(mk(f, ["agent-1", "qpr000001"]), ["agent-1", "qpr000002"]));
    tickets = [mergedPr(), pr2()];
    emitQueue(mergedPr());
    await settle();
    expect(await doneOf()).toEqual(["Pull request #199 merged", undefined]);
  });
  it("by the worker's prUrl: only the item that names no pull request of its own", async () => {
    const m = prTicket("qpr000003", { agentId: "agent-3", status: "withdrawn", lastError: "merged" });
    await seed((f) => mk(mk(f, ["agent-3"]), ["agent-3", PR2]));
    tickets = [m, pr2({ agentId: "agent-3" })];
    emitQueue(m);
    await settle();
    expect(await doneOf()).toEqual(["Pull request #199 merged", undefined]);
  });
  it("two items that link only the worker: the merge closes neither", async () => {
    await seed((f) => mk(mk(f, ["agent-1"]), ["agent-1"]));
    tickets = [mergedPr()];
    emitQueue(mergedPr());
    await settle();
    expect(await doneOf()).toEqual([undefined, undefined]);
    expect((await read()).seenMerged).toEqual(["qpr000001"]);
    expect(notify).not.toHaveBeenCalled();
  });
  it("one item of the worker that names another pull request: the merge does not close it", async () => {
    await seed((f) => mk(f, ["agent-1", PR2]));
    tickets = [mergedPr(), merged2()];
    emitQueue(mergedPr());
    await settle();
    expect(await doneOf()).toEqual([undefined]);
  });
});

describe("a lead that was removed", () => {
  it("the watch writes no file and makes no folder for its area", async () => {
    await seed((f) => mk(f, ["agent-1", "q1a2b3c4d"]));
    rmSync(join(dir, "leads", "app"), { recursive: true, force: true });
    tickets = [mergedPr(), ticket("q1a2b3c4d", "agent-1", { status: "answered" })];
    emitQueue(ticket("q1a2b3c4d", "agent-1", { status: "answered" }));
    emitQueue(mergedPr());
    now = T0 + 6 * 60_000;
    hub.emitEvent({ type: "agent-status", agentId: "agent-1", status: "idle" });
    await linkOnCreate({ store, agents }, "lead-app", "w1", "agent-2", () => {});
    await settle();
    expect(existsSync(join(dir, "leads", "app"))).toBe(false);
    expect(await checkItemOfLead({ store, agents }, "lead-app", "w1")).toEqual({ error: "no open item w1 in your list", code: 400 });
    expect(existsSync(join(dir, "leads", "app"))).toBe(false);
  });
  for (const [how, mark] of [["its record has removedAt", () => removed.add("lead-app")], ["its area is out of the live list", () => { live = ["other"]; }]] as const) {
    it(`${how}: a step, a merge and a worker's change write nothing, and no line goes out`, async () => {
      await seed((f) => mk(f, ["agent-1", "q1a2b3c4d"]));
      const before = await store.peek("app");
      mark();
      tickets = [mergedPr(), ticket("q1a2b3c4d", "agent-1", { status: "answered" })];
      emitQueue(ticket("q1a2b3c4d", "agent-1", { status: "answered" }));
      emitQueue(mergedPr());
      now = T0 + 6 * 60_000;
      hub.emitEvent({ type: "agent-status", agentId: "agent-1", status: "idle" });
      await settle();
      expect(await store.peek("app")).toEqual(before);
      expect(notify).not.toHaveBeenCalled();
    });
  }
  it("its record has removedAt: no item check passes, and no link is written", async () => {
    await seed((f) => mk(f));
    removed.add("lead-app");
    expect(await checkItemOfLead({ store, agents }, "lead-app", "w1")).toEqual({ error: LEAD_GONE, code: 403 });
    await linkOnCreate({ store, agents }, "lead-app", "w1", "agent-2", () => {});
    expect((await store.peek("app"))!.items[0]!.links.agents).toEqual([]);
  });
});

void emptyFile;
