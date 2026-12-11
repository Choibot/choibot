// src/lib/allWork.test.ts — the Work page: the pure helpers (tasks, filters, counts, the order of a
// stage, the sums of a goal, the short words) and the calls to the server.
import { describe, expect, it, vi } from "vitest";
import {
  NO_FILTER, NO_GOAL, addGoal, addKind, addTask, allKinds, isBuiltInKind, kindLook, kindNameError, removeKind, afterId, backTask, counts, dayText, doneTasks, dropTask, fetchAllWork, fits, goalNameError, goalOf,
  goalSum, isDone, isOpen, labelTask, leadsOf, nextLine, openCount, openTasks, ord, orderTasks, places, prOf, reached, removeGoal, renameGoal,
  rowWhen, sentence, stageTasks, taskKey, tasksOf, topTask, upIds, waitsForYou, webUrl, whenText, whyText, workersText,
  type AllWork, type Goal, type Task,
} from "./allWork";
import { NOT_SAVED, WorkRefused } from "./work";
import type { WorkRow, WorkStage, WorkView } from "../../server/chief/work/types";

const deps = (res: Response | (() => Response)) => {
  const fn = vi.fn(async () => (typeof res === "function" ? res() : res));
  return { fetch: fn as unknown as typeof fetch, storage: null, calls: fn.mock.calls as unknown as [string, RequestInit | undefined][] };
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const pair = () => json({ error: "pair-required", userAuth: "log" }, 403);
const sent = (c: [string, RequestInit | undefined] | undefined): unknown => JSON.parse(String(c?.[1]?.body));

// ---- fixtures: made-up leads and tasks ----
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const NOW = new Date(2026, 4, 14, 12, 0).getTime(); // a Thursday, at noon
const GROUP = { you: "waits", review: "work", build: "work", next: "next", done: "done" } as const;
const row = (id: string, stage: WorkStage, o: Partial<WorkRow> = {}): WorkRow => ({
  id, title: `Task ${id}`, origin: "lead", group: GROUP[stage], stage, stepAt: NOW - HOUR, order: 1, line: "", facts: "", lateDays: 0,
  links: { tickets: [], agents: [], prs: [] }, openWorkers: 0, ...o,
});
const view = (area: string, rows: WorkRow[], goalDone: Record<string, number> = {}): WorkView => ({
  area, count: rows.filter((r) => r.stage !== "done").length, sort: [], notWork: [], goalDone,
  waits: rows.filter((r) => r.stage === "you"), work: rows.filter((r) => r.stage === "review" || r.stage === "build"),
  next: rows.filter((r) => r.stage === "next"), done: rows.filter((r) => r.stage === "done"),
});
const goals: Goal[] = [{ id: "g1", name: "Paid plans live", madeAt: 1 }, { id: "g2", name: "A fast first page", madeAt: 2 }, { id: "g3", name: "The phone app", madeAt: 3 }];
const ALL: AllWork = {
  goals,
  kinds: [],
  areas: [
    view("App", [
      row("a1", "you", { kind: "feature", goal: "g1", ticket: { id: "q1", title: "Pick the price" } }),
      row("a2", "build", { kind: "bug", goal: "g1", openWorkers: 2 }),
      row("a3", "next", { order: 2, kind: "feature", goal: "g1" }),
      row("a4", "next", { order: 1, kind: "chore" }),
      row("a5", "done", { doneAt: NOW - HOUR, goal: "g1" }),
      row("a6", "done", { doneAt: NOW - 2 * DAY, dropped: true }),
    ], { g1: 3 }),
    view("Server", [
      row("s1", "review", { kind: "infra", goal: "g2" }),
      row("s2", "next", { order: 1, kind: "infra", goal: "g2" }),
      row("s3", "next", { order: 2, kind: "bug" }),
      row("s4", "next", { order: 3 }),
    ], { g1: 1, g3: 4 }),
    view("Phone", []),
  ],
};
const T = tasksOf(ALL);
const LEADS = leadsOf(ALL);
const ids = (ts: Task[]): string[] => ts.map((t) => t.row.id);
const task = (id: string): Task => {
  const t = T.find((x) => x.row.id === id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
};

describe("tasksOf", () => {
  it("gives every task of every lead one time, with its lead", () => {
    expect(T).toHaveLength(10);
    expect(task("s1")).toMatchObject({ key: "Server/s1", area: "Server" });
    expect(taskKey("App", "a1")).toBe("App/a1");
    expect(LEADS).toEqual(["App", "Server", "Phone"]);
  });
  it("an id that two leads use stays two tasks; a row in two groups of one lead is one task", () => {
    const r = row("x", "build");
    const all: AllWork = { goals: [], areas: [{ ...view("App", [r]), waits: [r] }, view("Server", [row("x", "next")])] };
    expect(tasksOf(all).map((t) => t.key)).toEqual(["App/x", "Server/x"]);
  });
  it("open and done: a dropped task is not open and not done", () => {
    expect(isOpen(task("a1"))).toBe(true);
    expect(isOpen(task("a5"))).toBe(false);
    expect(isDone(task("a5"))).toBe(true);
    expect(isDone(task("a6"))).toBe(false);
    expect(isOpen(task("a6"))).toBe(false);
  });
});

describe("the filters", () => {
  it("lead, kind and goal: a task must fit each one that is set", () => {
    expect(ids(T.filter((t) => fits(t, { ...NO_FILTER, area: "Server" })))).toEqual(["s1", "s2", "s3", "s4"]);
    expect(ids(T.filter((t) => fits(t, { ...NO_FILTER, kind: "bug" })))).toEqual(["a2", "s3"]);
    expect(ids(T.filter((t) => fits(t, { ...NO_FILTER, goal: "g2" })))).toEqual(["s1", "s2"]);
    expect(ids(T.filter((t) => fits(t, { area: "App", kind: "feature", goal: "g1" })))).toEqual(["a1", "a3"]);
  });
  it("\"No goal\" fits the tasks with no goal; a task with no kind fits no kind filter", () => {
    expect(ids(T.filter((t) => fits(t, { ...NO_FILTER, goal: NO_GOAL })))).toEqual(["a4", "a6", "s3", "s4"]);
    expect(fits(task("s4"), { ...NO_FILTER, kind: "chore" })).toBe(false);
  });
  it("the goal view does not use the goal filter", () => {
    expect(fits(task("a4"), { ...NO_FILTER, goal: "g1" }, true)).toBe(true);
    expect(fits(task("a4"), { ...NO_FILTER, goal: "g1", area: "Server" }, true)).toBe(false);
  });
});

describe("the order", () => {
  it("the line of a lead follows its own order", () => {
    expect(ids(nextLine(T, "App"))).toEqual(["a4", "a3"]);
    expect(ids(nextLine(T, "Server"))).toEqual(["s2", "s3", "s4"]);
    expect(nextLine(T, "Phone")).toEqual([]);
  });
  it("a place is the place inside the lead's part of the stage", () => {
    const p = places(T);
    expect([p.get("App/a4"), p.get("App/a3"), p.get("Server/s2"), p.get("Server/s4")]).toEqual([1, 2, 1, 3]);
    expect(p.get("App/a1")).toBe(1);
  });
  it("\"Next\": the place in its lead first, then the lead's place", () => {
    expect(ids(stageTasks(T, "next", LEADS))).toEqual(["a4", "s2", "a3", "s3", "s4"]);
    // The lead's place is its place in the list of the leads, not its name.
    expect(ids(stageTasks(T, "next", ["Server", "App"]))).toEqual(["s2", "a4", "s3", "a3", "s4"]);
  });
  it("a filter does not change the place of a task in its lead", () => {
    expect(ids(stageTasks(T, "next", LEADS, { ...NO_FILTER, kind: "bug" }))).toEqual(["s3"]);
    expect(ids(stageTasks(T, "next", LEADS, { ...NO_FILTER, area: "Server" }))).toEqual(["s2", "s3", "s4"]);
  });
  it("the open tasks: by stage, then as a stage", () => {
    expect(ids(openTasks(T, LEADS))).toEqual(["a1", "s1", "a2", "a4", "s2", "a3", "s3", "s4"]);
    expect(ids(openTasks(T, LEADS, { ...NO_FILTER, goal: "g1" }))).toEqual(["a1", "a2", "a3"]);
    expect(ids(openTasks(T, LEADS, { ...NO_FILTER, goal: "g1" }, true))).toHaveLength(8);
  });
  it("done this week: the newest first, the dropped ones too", () => {
    expect(ids(doneTasks(T))).toEqual(["a5", "a6"]);
    expect(doneTasks(T, { ...NO_FILTER, area: "Server" })).toEqual([]);
  });
  it("\"Move up\" gives the ids of the line with the task one place up", () => {
    const line = nextLine(T, "Server");
    expect(upIds(line, "s4")).toEqual(["s2", "s4", "s3"]);
    expect(upIds(line, "s3")).toEqual(["s3", "s2", "s4"]);
    expect(upIds(line, "s2")).toBeNull();
    expect(upIds(line, "zz")).toBeNull();
  });
});

describe("the counts", () => {
  it("the five tiles; a dropped task is in no count", () => {
    expect(counts(T)).toEqual({ you: 1, review: 1, build: 1, next: 5, done: 1 });
    expect(counts(T, { ...NO_FILTER, area: "Server" })).toEqual({ you: 0, review: 1, build: 0, next: 3, done: 0 });
    expect(counts(T, { ...NO_FILTER, goal: NO_GOAL })).toEqual({ you: 0, review: 0, build: 0, next: 3, done: 0 });
  });
  it("the Work row of the side menu: the tasks that wait for the user", () => {
    expect(waitsForYou(ALL)).toBe(1);
    expect(waitsForYou(null)).toBe(0);
  });
  it("the open count of a lead chip", () => {
    expect(openCount(T, null)).toBe(8);
    expect(openCount(T, "App")).toBe(4);
    expect(openCount(T, "Phone")).toBe(0);
  });
});

describe("the sums of a goal", () => {
  it("done is the sum of goalDone over the leads, not the done rows of this week", () => {
    const s = goalSum(ALL, T, "g1");
    expect(s.done).toBe(4);
    expect(ids(s.open)).toEqual(["a1", "a2", "a3"]);
    expect([s.you, s.work, s.next, s.total]).toEqual([1, 1, 1, 7]);
    expect(s.frac).toBeCloseTo(4 / 7);
    expect(s.leads).toEqual(["App"]);
  });
  it("Review and Build are \"in work\"", () => {
    const s = goalSum(ALL, T, "g2");
    expect([s.done, s.you, s.work, s.next, s.total, s.frac]).toEqual([0, 0, 1, 1, 2, 0]);
    expect(s.leads).toEqual(["Server"]);
  });
  it("a goal is reached when it has tasks and all are done; a goal with no task is not reached", () => {
    expect(reached(goalSum(ALL, T, "g3"))).toBe(true);
    expect(reached(goalSum(ALL, T, "g1"))).toBe(false);
    const none = goalSum(ALL, T, "g9");
    expect(none).toMatchObject({ done: 0, total: 0, frac: 0, open: [], leads: [] });
    expect(reached(none)).toBe(false);
  });
  it("an older server with no goalDone gives 0", () => {
    const old: AllWork = { goals, areas: [{ ...view("App", [row("a1", "next", { goal: "g1" })]), goalDone: undefined as unknown as Record<string, number> }] };
    expect(goalSum(old, tasksOf(old), "g1")).toMatchObject({ done: 0, total: 1 });
  });
  it("goalOf finds a goal that exists only", () => {
    expect(goalOf(goals, "g2")?.name).toBe("A fast first page");
    expect(goalOf(goals, "gone")).toBeUndefined();
    expect(goalOf(goals, undefined)).toBeUndefined();
  });
});

describe("the pull request of a task", () => {
  const prs = [
    { url: "https://example.test/pr/7", number: 7, state: "merged" as const },
    { url: "https://example.test/pr/9", number: null, state: "open" as const },
    { url: "https://example.test/pr/8", number: 8, state: "open" as const },
  ];
  const links = { tickets: [], agents: [], prs };
  it("an open task shows an open one, with a number first; a done task shows the merged one", () => {
    expect(prOf(row("r", "review", { links }))?.number).toBe(8);
    expect(prOf(row("d", "done", { links }))?.number).toBe(7);
    expect(prOf(row("n", "review"))).toBeNull();
    expect(prOf(row("d", "done", { links: { ...links, prs: prs.slice(1) } }))).toBeNull();
  });
  it("only a web address opens", () => {
    expect(webUrl("https://example.test/pr/7")).toBe("https://example.test/pr/7");
    expect(webUrl("javascript:alert(1)")).toBeNull();
    expect(webUrl("http://example.test/")).toBeNull();
    expect(webUrl("")).toBeNull();
  });
});

describe("the short words", () => {
  it("the age of the last step", () => {
    expect(whenText(NOW - 20_000, NOW)).toBe("now");
    expect(whenText(NOW + HOUR, NOW)).toBe("now");
    expect(whenText(NaN, NOW)).toBe("now");
    expect(whenText(NOW - 40 * MIN, NOW)).toBe("40m");
    expect(whenText(NOW - 5 * HOUR, NOW)).toBe("5h");
    expect(whenText(NOW - 3 * DAY, NOW)).toBe("3d");
  });
  it("the day of a done task: today, or the weekday", () => {
    expect(dayText(NOW - HOUR, NOW)).toBe("today");
    expect(dayText(NOW - DAY, NOW)).toBe("Wed");
    expect(dayText(NOW - 3 * DAY, NOW)).toBe("Mon");
  });
  it("a row says its day when done, else the age of its step", () => {
    expect(rowWhen(row("a", "build", { stepAt: NOW - 2 * HOUR }), NOW)).toBe("2h");
    expect(rowWhen(row("a", "done", { doneAt: NOW - DAY }), NOW)).toBe("Wed");
    expect(rowWhen(row("a", "done"), NOW)).toBe("");
  });
  it("places and workers", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ord)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st", "111th"]);
    expect(workersText(1)).toBe("1 worker");
    expect(workersText(3)).toBe("3 workers");
  });
  it("\"after <id>\" in the facts of a row", () => {
    expect(afterId("2 workers · after w12 · #4")).toBe("w12");
    expect(afterId("after w3")).toBe("w3");
    expect(afterId("2 workers")).toBeNull();
    expect(afterId("")).toBeNull();
  });
  it("a sentence of the server: a capital letter first, a period last", () => {
    expect(sentence("a goal with this name exists")).toBe("A goal with this name exists.");
    expect(sentence("  Too many goals!  ")).toBe("Too many goals!");
    expect(sentence("Done.")).toBe("Done.");
    expect(sentence("  ")).toBe("");
  });
});

describe("why a task is in its stage", () => {
  const t = (r: WorkRow, area = "App"): Task => ({ key: taskKey(area, r.id), area, row: r });
  const merged = { tickets: [], agents: [], prs: [{ url: "https://example.test/pr/7", number: 7, state: "merged" as const }] };
  it("each stage has its sentence", () => {
    expect(whyText(t(row("a", "you")), 1, NOW)).toBe("A ticket waits for your answer.");
    expect(whyText(t(row("a", "review")), 1, NOW)).toBe("A pull request is open. Nothing waits for you yet.");
    expect(whyText(t(row("a", "build", { openWorkers: 1 })), 1, NOW)).toBe("A worker runs on it.");
    expect(whyText(t(row("a", "build", { openWorkers: 3 })), 1, NOW)).toBe("3 workers run on it.");
    expect(whyText(t(row("a", "next"), "Server"), 3, NOW)).toBe("3rd in the line of Server. No worker runs on it yet.");
  });
  it("a task at a limit, and a late task", () => {
    expect(whyText(t(row("a", "build", { openWorkers: 1, held: true, lateDays: 2 })), 1, NOW)).toBe("A worker runs on it. It waits now: the server is at its limit.");
    expect(whyText(t(row("a", "review", { held: true })), 1, NOW)).toBe("A pull request is open. It waits now: the server is at its limit.");
    expect(whyText(t(row("a", "build", { openWorkers: 1, lateDays: 1 })), 1, NOW)).toBe("A worker runs on it. No step for 1 day.");
    expect(whyText(t(row("a", "review", { lateDays: 4 })), 1, NOW)).toBe("A pull request is open. Nothing waits for you yet. No step for 4 days.");
  });
  it("done and dropped", () => {
    expect(whyText(t(row("a", "done", { doneAt: NOW - HOUR, links: merged })), 1, NOW)).toBe("The pull request is merged. Done today.");
    expect(whyText(t(row("a", "done", { doneAt: NOW - DAY })), 1, NOW)).toBe("Done on Wed.");
    expect(whyText(t(row("a", "done")), 1, NOW)).toBe("Done.");
    expect(whyText(t(row("a", "done", { doneAt: NOW, dropped: true })), 1, NOW)).toBe("This task was dropped. The lead does not work on it.");
  });
});

describe("a goal name", () => {
  it("must have a word, 60 characters at most, and no name two times", () => {
    expect(goalNameError("  ", goals)).toBe("Write the goal first.");
    expect(goalNameError("x".repeat(61), goals)).toBe("A goal name has 60 characters at most.");
    expect(goalNameError("x".repeat(60), goals)).toBeNull();
    expect(goalNameError(" paid PLANS live ", goals)).toBe("You have a goal with this name.");
    expect(goalNameError("New shop", goals)).toBeNull();
  });
  it("a rename may keep its own name, and does not count against the 30 goals", () => {
    expect(goalNameError("paid plans live", goals, "g1")).toBeNull();
    expect(goalNameError("A fast first page", goals, "g1")).toBe("You have a goal with this name.");
    const many: Goal[] = Array.from({ length: 30 }, (_, i) => ({ id: `g${i}`, name: `Goal ${i}`, madeAt: i }));
    expect(goalNameError("One more", many)).toBe("You have 30 goals. Remove one first.");
    expect(goalNameError("A new name", many, "g4")).toBeNull();
  });
});

describe("the kinds", () => {
  const own = [{ id: "k2", name: "Sales", color: 3, madeAt: 1 }, { id: "k5", name: "Legal", color: 1, madeAt: 2 }];
  it("the menu order: the old four, then marketing, research, design, admin, then the added kinds, oldest first", () => {
    expect(allKinds([])).toEqual(["feature", "bug", "infra", "chore", "marketing", "research", "design", "admin"]);
    expect(allKinds(own).slice(8)).toEqual(["k2", "k5"]);
    expect(isBuiltInKind("admin")).toBe(true);
    expect(isBuiltInKind("k2")).toBe(false);
  });
  it("a look: a built-in kind has its name and data-kind; an added kind its name and slot; a gone kind none", () => {
    expect(kindLook("research", own)).toEqual({ name: "Research", kind: "research" });
    expect(kindLook("k2", own)).toEqual({ name: "Sales", slot: 3 });
    expect(kindLook("k9", own)).toBeNull();
  });
  it("a kind name: 1 to 20 characters, not an id, not a name of a kind, at most 24 added", () => {
    expect(kindNameError("  ", own)).toBe("Write the kind first.");
    expect(kindNameError("x".repeat(21), own)).toBe("A kind name has 20 characters at most.");
    expect(kindNameError("x".repeat(20), own)).toBeNull();
    expect(kindNameError(`ab${" ".repeat(9)}cdefghijkl`, own)).toBeNull(); // the server makes a space run one space
    expect(kindNameError("K3", own)).toBe("A kind name cannot be a kind id (k1, k2, ...).");
    expect(kindNameError(" marketing ", own)).toBe("There is a kind with this name.");
    expect(kindNameError("SALES", own)).toBe("There is a kind with this name.");
    expect(kindNameError("Support", own)).toBeNull();
    const many = Array.from({ length: 24 }, (_, i) => ({ id: `k${i + 1}`, name: `Kind ${i + 1}`, color: 1, madeAt: i }));
    expect(kindNameError("One more", many)).toBe("There are 24 added kinds. Remove one first.");
  });
});
describe("fetchAllWork", () => {
  it("reads GET /api/work", async () => {
    const d = deps(json(ALL));
    expect(await fetchAllWork(d)).toEqual(ALL);
    expect(d.calls[0]?.[0]).toBe("/api/work");
  });
  it("fills what an older server leaves out", async () => {
    const { goalDone: _gone, ...old } = view("App", []);
    expect(await fetchAllWork(deps(json({ areas: [old] })))).toEqual({ areas: [view("App", [])], goals: [], kinds: [] });
    expect(await fetchAllWork(deps(json({})))).toEqual({ areas: [], goals: [], kinds: [] });
  });
  it("keeps the names of the live leads; a lead with no list is a lead of the page", async () => {
    const all = await fetchAllWork(deps(json({ areas: [view("App", [])], goals: [], leads: ["App", "Server", 7] })));
    expect(all.leads).toEqual(["App", "Server"]);
    expect(leadsOf(all)).toEqual(["App", "Server"]);
    expect(leadsOf({ areas: [view("App", [])], goals: [] })).toEqual(["App"]); // an older server
    expect(leadsOf({ areas: [], goals: [], leads: [] })).toEqual([]);
  });
  it("a refusal rejects with WorkRefused and the sentence", async () => {
    const e = await fetchAllWork(deps(pair())).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WorkRefused);
    expect((e as Error).message).toContain("The work list");
  });
  it("any other failure rejects with the status", async () => {
    await expect(fetchAllWork(deps(json({ error: "x" }, 500)))).rejects.toThrow("work: 500");
  });
});

describe("the writes", () => {
  const ok = () => deps(() => json({ ok: true }));
  it("a new task: an order to its lead, with no empty field", async () => {
    const d = ok();
    expect(await addTask("App", { title: "  Add a gift card  ", note: "  ", kind: null, goal: null }, d)).toEqual({ ok: true });
    expect(d.calls[0]?.[0]).toBe("/api/work/App/items");
    expect(d.calls[0]?.[1]?.method).toBe("POST");
    expect(sent(d.calls[0])).toEqual({ title: "Add a gift card" });
    await addTask("App", { title: "Add a gift card", note: " For the winter ", kind: "feature", goal: "g1" }, d);
    expect(sent(d.calls[1])).toEqual({ title: "Add a gift card", note: "For the winter", kind: "feature", goal: "g1" });
  });
  it("the labels of a task: null clears one", async () => {
    const d = ok();
    await labelTask("App", "a1", { kind: "bug" }, d);
    await labelTask("App", "a1", { goal: null }, d);
    expect(d.calls[0]?.[0]).toBe("/api/work/App/items/a1");
    expect(sent(d.calls[0])).toEqual({ kind: "bug" });
    expect(sent(d.calls[1])).toEqual({ goal: null });
  });
  it("drop, back, top and order", async () => {
    const d = ok();
    await dropTask("App", "a1", d);
    await backTask("App", "a1", d);
    await topTask("App", "a1", d);
    await orderTasks("App", ["a3", "a4"], d);
    expect(d.calls.map((c) => c[0])).toEqual(["/api/work/App/items/a1/drop", "/api/work/App/items/a1/back", "/api/work/App/items/a1/top", "/api/work/App/order"]);
    expect(d.calls[0]?.[1]).toMatchObject({ method: "POST" });
    expect(d.calls[0]?.[1]?.body).toBeUndefined();
    expect(sent(d.calls[3])).toEqual({ ids: ["a3", "a4"] });
  });
  it("the goals: new, rename and remove", async () => {
    const d = ok();
    await addGoal("  New shop ", d);
    await renameGoal("g1", " Paid plans ", d);
    await removeGoal("g1", d);
    expect(d.calls.map((c) => c[0])).toEqual(["/api/work-goals", "/api/work-goals/g1", "/api/work-goals/g1/remove"]);
    expect(sent(d.calls[0])).toEqual({ name: "New shop" });
    expect(sent(d.calls[1])).toEqual({ name: "Paid plans" });
  });
  it("the kinds: new and remove; a refused name shows the sentence of the server", async () => {
    const d = ok();
    await addKind("  Sales ", d);
    await removeKind("k2", d);
    expect(d.calls.map((c) => c[0])).toEqual(["/api/work-kinds", "/api/work-kinds/k2/remove"]);
    expect(sent(d.calls[0])).toEqual({ name: "Sales" });
    expect(d.calls[1]?.[1]?.body).toBeUndefined();
    expect(await addKind("Bug", deps(json({ error: "there is a kind with this name" }, 400)))).toEqual({ ok: false, text: "There is a kind with this name." });
    expect(await removeKind("k9", deps(json({ error: "no kind with this id" }, 404)))).toEqual({ ok: false, text: NOT_SAVED });
  });
  it("a lead name and an id are one part of the path", async () => {
    const d = ok();
    await dropTask("Growth team", "a/1", d);
    expect(d.calls[0]?.[0]).toBe("/api/work/Growth%20team/items/a%2F1/drop");
  });
  it("a refusal gives the pair sentence; any other failure gives the fixed line", async () => {
    const r = await dropTask("App", "a1", deps(pair()));
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.text).toContain("Changing the work list");
    expect(await dropTask("App", "a1", deps(json({ error: "no such item" }, 404)))).toEqual({ ok: false, text: NOT_SAVED });
    expect(await addTask("App", { title: "x" }, deps(json({ error: "the title is too long" }, 400)))).toEqual({ ok: false, text: NOT_SAVED });
    const down = { fetch: (async () => { throw new Error("down"); }) as unknown as typeof fetch, storage: null };
    expect(await topTask("App", "a1", down)).toEqual({ ok: false, text: NOT_SAVED });
  });
  it("a refused goal name shows the sentence of the server; a code does not show", async () => {
    expect(await addGoal("Paid plans live", deps(json({ error: "a goal with this name exists" }, 409)))).toEqual({ ok: false, text: "A goal with this name exists." });
    expect(await renameGoal("g1", "x", deps(json({ error: "bad-name" }, 400)))).toEqual({ ok: false, text: NOT_SAVED });
    expect(await renameGoal("g9", "x", deps(json({ error: "no such goal" }, 404)))).toEqual({ ok: false, text: NOT_SAVED });
  });
});
