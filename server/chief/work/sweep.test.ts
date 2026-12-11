// server/chief/work/sweep.test.ts — the late line: one line for each lead, an id named once in 24 h.
// And the one label order: once for each lead, ever, only to an open lead.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import type { QueueItem } from "../queue/types.js";
import { addItem, linkRef } from "./ops.js";
import { WorkStore } from "./store.js";
import { startWorkSweep, sweepOnce } from "./sweep.js";
import type { WorkFile, WorkView } from "./types.js";
import { deriveView } from "./view.js";

// deriveView as it is, with a record of each view it made: the sweep's view must carry no nest.
vi.mock("./view.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./view.js")>();
  return { ...real, deriveView: vi.fn(real.deriveView) };
});

const H = 3_600_000;
const T0 = new Date(2026, 10, 29, 12, 0, 0).getTime();
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "running", createdAt: 1, ...o,
});
const RECORDS: AgentRecord[] = [
  rec("lead-app", { kind: "lead", area: "app" }), rec("agent-1", { spawnedBy: "lead-app" }),
  rec("lead-done", { kind: "lead", area: "done", closedAt: T0, status: "done" }),
];
// The removal of a lead (chief/leads/remove.ts): removedAt on its record, and its area out of the live list.
const removed = new Set<string>();
let live: string[];
const agents = {
  load: async (id: string): Promise<AgentRecord | null> => {
    const r = RECORDS.find((x) => x.id === id);
    return r && removed.has(id) ? { ...r, removedAt: T0 } : r ?? null;
  },
  list: async () => RECORDS,
};

let dir: string;
let store: WorkStore;
let notify: ReturnType<typeof vi.fn>;
let tickets: QueueItem[];
let now: number;
const deps = () => ({
  store, agents, queue: { list: async () => tickets, get: async () => null }, areas: async () => live, notify, cli: "tool", now: () => now, log: () => {},
});
// An item has a kind by default: with no kind, the label order would come with the late line.
const add = (f: WorkFile, title: string, o: { after?: string; kind?: string } = {}): WorkFile =>
  (addItem(f, { title, origin: "lead", now: T0, kind: "chore", ...o }) as { file: WorkFile }).file;
// An item with no kind.
const bare = (f: WorkFile, title: string): WorkFile => (addItem(f, { title, origin: "lead", now: T0 }) as { file: WorkFile }).file;
const ASK1 = "[work] 1 open item has no kind. Give each one a kind, and a goal where one fits: `tool work set <id>` with "
  + '{"kind": "bug", "goal": "g2"} on stdin (kinds: feature, bug, infra, chore, marketing, research, design, admin; `tool work kinds` lists the rest; `tool work goals` lists the goals).';

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "work-sweep-"));
  store = new WorkStore({ leadsDir: join(dir, "leads"), now: () => T0 });
  notify = vi.fn();
  tickets = [];
  now = T0 + 25 * H;
  live = ["app", "zzz"];
  removed.clear();
});
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

describe("sweepOnce", () => {
  it("one line for an item late 25 h; a second sweep 30 min later has none; 25 h later it has one again", async () => {
    await store.update("app", (f) => add(f, "A"));
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("app", "[work] No step for 1 day: w1. Move them, or write a note (tool work set).");
    now += H / 2;
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(1);
    now += 25 * H;
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(2);
  });
  it("names all late items and tickets in one line", async () => {
    await store.update("app", (f) => add(add(f, "A"), "B"));
    tickets = [{
      id: "q1a2b3c4d", kind: "question", agentId: "lead-app", createdBy: { agentId: "lead-app", kind: "lead" }, repo: "app", area: "app",
      title: "t", body: "b", createdAt: T0 - 10 * H, updatedAt: T0, status: "answered", blocking: false, history: [], answerSeq: 1,
      answer: { at: T0 + 100, value: "x" } as never,
    }];
    // `since` is T0: an answer after it is "To sort".
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![1]).toBe("[work] No step for 1 day: w1, w2. To sort for 1 day: q1a2b3c4d. Move them, or write a note (tool work set).");
    now += H;
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(1); // the ticket mark is kept, not pruned
  });
  it("is quiet when nothing is late", async () => {
    await store.update("app", (f) => add(f, "A"));
    now = T0 + 23 * H;
    await sweepOnce(deps());
    expect(notify).not.toHaveBeenCalled();
  });
  it("never names an item that waits for the user", async () => {
    await store.update("app", (f) => add(f, "A"));
    tickets = [{
      id: "q1a2b3c4d", kind: "question", agentId: "agent-1", createdBy: { agentId: "agent-1", kind: "worker" }, repo: "app", area: "app",
      title: "t", body: "b", createdAt: T0, updatedAt: T0, status: "open", blocking: true, history: [], answerSeq: 0,
    }];
    await store.update("app", (f) => ({ ...f, items: f.items.map((i) => ({ ...i, links: { ...i.links, tickets: ["q1a2b3c4d"] } })) }));
    await sweepOnce(deps());
    expect(notify).not.toHaveBeenCalled();
  });
  it("an item that comes after an open item gets no mark", async () => {
    await store.update("app", (f) => add(add(f, "A"), "B", { after: "w1" }));
    await store.update("app", (f) => ({ ...f, items: f.items.map((i) => (i.id === "w1" ? { ...i, stepAt: now - H } : i)) }));
    await sweepOnce(deps());
    expect(notify).not.toHaveBeenCalled();
    expect((await store.read("app")).marked).toEqual({});
  });
  it("a lead that does not run: the line drops, nothing throws", async () => {
    notify.mockImplementation(() => { throw new Error("no runtime"); });
    await store.update("app", (f) => add(f, "A"));
    await expect(sweepOnce(deps())).resolves.toBeUndefined();
  });
  it("a bad area does not stop the others", async () => {
    await store.update("app", (f) => add(f, "A"));
    await store.update("zzz", (f) => add(f, "Z"));
    const read = vi.spyOn(store, "peek").mockRejectedValueOnce(new Error("disk"));
    await sweepOnce(deps());
    read.mockRestore();
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it("an area removed after areas() is skipped: no folder comes back", async () => {
    await store.update("app", (f) => add(f, "A"));
    vi.spyOn(store, "areas").mockResolvedValueOnce(["app", "gone"]);
    await sweepOnce(deps());
    expect(existsSync(join(dir, "leads", "gone"))).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it("the view of the sweep carries no nest key", async () => {
    // w1 works (agent-1 runs) and w2 waits (an open ticket): with the nest, both would carry it.
    const link = (f: WorkFile, id: string, ref: string): WorkFile => (linkRef(f, id, ref, T0) as { file: WorkFile }).file;
    await store.update("app", (f) => link(link(add(add(f, "A"), "B"), "w1", "agent-1"), "w2", "q1a2b3c4d"));
    tickets = [{
      id: "q1a2b3c4d", kind: "question", agentId: "lead-app", createdBy: { agentId: "lead-app", kind: "lead" }, repo: "app", area: "app",
      title: "t", body: "b", createdAt: T0, updatedAt: T0, status: "open", blocking: false, history: [], answerSeq: 0,
    }];
    vi.mocked(deriveView).mockClear();
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(1); // w1 is late: the view was read and used
    const views = vi.mocked(deriveView).mock.results.map((x) => x.value as WorkView);
    expect(views).toHaveLength(1);
    expect([views[0]!.waits.length, views[0]!.work.length]).toEqual([1, 1]);
    for (const r of [...views[0]!.waits, ...views[0]!.work, ...views[0]!.next, ...views[0]!.done]) expect("nest" in r, r.id).toBe(false);
  });
  for (const [how, mark] of [["its record has removedAt", () => removed.add("lead-app")], ["its area is out of the live list", () => { live = ["zzz"]; }]] as const) {
    it(`a removed lead (${how}): no late line and no mark`, async () => {
      await store.update("app", (f) => add(f, "A"));
      mark();
      await sweepOnce(deps());
      expect(notify).not.toHaveBeenCalled();
      expect((await store.peek("app"))!.marked).toEqual({});
    });
  }
});

describe("the label order", () => {
  beforeEach(() => { now = T0 + H; live = ["app", "zzz", "done"]; });
  it("goes once, with the count of open items with no kind; labelAsk is in the file first", async () => {
    await store.update("app", (f) => {
      const g = bare(bare(bare(add(f, "A"), "B"), "C"), "D");
      // A done item and a dropped item with no kind do not count.
      return { ...g, items: g.items.map((i) => (i.id === "w2" ? { ...i, done: { at: T0, line: "", by: "lead" as const } } : i.id === "w3" ? { ...i, dropped: { at: T0, line: "x", by: "lead" as const } } : i)) };
    });
    let seen: unknown = "not read";
    notify.mockImplementation(() => { seen = JSON.parse(readFileSync(join(dir, "leads", "app", "work.json"), "utf8")).labelAsk; });
    await sweepOnce(deps());
    expect(notify.mock.calls).toEqual([["app", ASK1]]);
    expect(seen).toBe(now);
    expect((await store.peek("app"))!.labelAsk).toBe(now);
  });
  it("names the count of more items", async () => {
    await store.update("app", (f) => bare(bare(f, "A"), "B"));
    await sweepOnce(deps());
    expect(notify.mock.calls).toEqual([["app", ASK1.replace("1 open item has", "2 open items have")]]);
  });
  it("never goes again: a second sweep, a new store on the same files, a new item with no kind", async () => {
    await store.update("app", (f) => bare(f, "A"));
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(1);
    now += H;
    await sweepOnce(deps());
    store = new WorkStore({ leadsDir: join(dir, "leads"), now: () => T0 });
    await store.update("app", (f) => bare(f, "B"));
    await sweepOnce(deps());
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it("does not go when each open item has a kind, or the list is empty", async () => {
    await store.update("app", (f) => add(add(f, "A"), "B", { kind: "bug" }));
    await store.update("zzz", (f) => f);
    await sweepOnce(deps());
    expect(notify).not.toHaveBeenCalled();
    expect((await store.peek("app"))!.labelAsk).toBeUndefined();
  });
  it("does not go to a closed lead or a removed lead, and sets no mark there", async () => {
    await store.update("done", (f) => bare(f, "A"));
    await store.update("app", (f) => bare(f, "A"));
    removed.add("lead-app");
    await sweepOnce(deps());
    live = ["done"];
    removed.clear();
    await sweepOnce(deps());
    expect(notify).not.toHaveBeenCalled();
    expect((await store.peek("done"))!.labelAsk).toBeUndefined();
    expect((await store.peek("app"))!.labelAsk).toBeUndefined();
  });
  it("a lead area with no record gets no order", async () => {
    await store.update("zzz", (f) => bare(f, "A"));
    await sweepOnce(deps());
    expect(notify).not.toHaveBeenCalled();
  });
  it("a failed write sends no order, and the late line still goes", async () => {
    await store.update("app", (f) => bare(f, "A"));
    now = T0 + 25 * H;
    const real = store.update.bind(store);
    let first = true;
    vi.spyOn(store, "update").mockImplementation(async (area, fn, o) => {
      if (first) { first = false; throw new Error("disk"); }
      return real(area, fn, o);
    });
    await sweepOnce(deps());
    expect(notify.mock.calls).toEqual([["app", "[work] No step for 1 day: w1. Move them, or write a note (tool work set)."]]);
    expect((await store.peek("app"))!.labelAsk).toBeUndefined();
  });
  it("the order and the late line in one sweep: the order first, the mark kept", async () => {
    await store.update("app", (f) => bare(f, "A"));
    now = T0 + 25 * H;
    await sweepOnce(deps());
    expect(notify.mock.calls.map((c) => c[1])).toEqual([ASK1, "[work] No step for 1 day: w1. Move them, or write a note (tool work set)."]);
    const f = (await store.peek("app"))!;
    expect([f.labelAsk, f.marked]).toEqual([now, { w1: now }]);
  });
});

describe("startWorkSweep", () => {
  it("runs on a timer and stops", async () => {
    vi.useFakeTimers();
    const sweep = vi.spyOn(store, "areas").mockResolvedValue([]);
    const stop = startWorkSweep(deps(), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(2); // the first run and the first tick
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});
