// src/components/WorkAll.test.ts — the Work page: the list by stage (the tiles, the sections, the
// order of "Next", the folds), the list by goal, the task in the pane and on a phone, the dialogs,
// the empty states; no button in a button; agents' texts are escaped; the CSS uses tokens only and
// has each hover rule in the pointer block.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { WorkRow, WorkStage, WorkView } from "../../server/chief/work/types";
import type { AllWork, Goal } from "../lib/allWork";
import { WorkAll, type WorkAllStart } from "./WorkAll";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const count = (html: string, t: string) => html.split(t).length - 1;
// The visible text parts of markup: the tags out (React's text separators too), blank parts out.
const visible = (html: string): string[] =>
  html.replace(/<!--.*?-->/g, "").replace(/<[^>]*>/g, "\u0000").split("\u0000").map((t) => t.trim()).filter(Boolean);
const text = (html: string): string => visible(html).join(" ");
const all = (html: string, re: RegExp): string[] => [...html.matchAll(re)].map((m) => m[1] ?? "");
// The markup before the element that has `mark` in its opening tag (from the element with `from`).
const before = (html: string, mark: string, from?: string): string => {
  const end = html.indexOf(mark);
  expect(end, mark).toBeGreaterThan(-1);
  const start = from ? html.lastIndexOf("<", html.indexOf(from)) : 0;
  return html.slice(Math.max(0, start), html.lastIndexOf("<", end));
};
// The words of the tiles: each name and its count.
const tiles = (html: string): string[] => visible(before(html, 'data-fold="done"', 'data-tile="you"').split("<section")[0] ?? "");
// The markup of the first element that has `mark` in its opening tag, to the end of that element.
const part = (html: string, mark: string): string => {
  const at = html.indexOf(mark);
  expect(at, mark).toBeGreaterThan(-1);
  const from = html.lastIndexOf("<", at);
  const tag = /^<([a-z0-9]+)/.exec(html.slice(from))?.[1] ?? "";
  const re = new RegExp(`<${tag}\\b|</${tag}>`, "g");
  re.lastIndex = from;
  let depth = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return html.slice(from, m.index + m[0].length);
  }
  return html.slice(from);
};

// ---- fixtures: made-up leads and tasks ----
const HOUR = 3_600_000, DAY = 86_400_000;
const NOW = new Date(2026, 4, 14, 12, 0).getTime(); // a Thursday, at noon
const GROUP = { you: "waits", review: "work", build: "work", next: "next", done: "done" } as const;
const row = (id: string, stage: WorkStage, title: string, o: Partial<WorkRow> = {}): WorkRow => ({
  id, title, origin: "lead", group: GROUP[stage], stage, stepAt: NOW - HOUR, order: 1, line: "", facts: "", lateDays: 0,
  links: { tickets: [], agents: [], prs: [] }, openWorkers: 0, ...o,
});
const view = (area: string, rows: WorkRow[], goalDone: Record<string, number> = {}): WorkView => ({
  area, count: rows.filter((r) => r.stage !== "done").length, sort: [], notWork: [], goalDone,
  waits: rows.filter((r) => r.stage === "you"), work: rows.filter((r) => r.stage === "review" || r.stage === "build"),
  next: rows.filter((r) => r.stage === "next"), done: rows.filter((r) => r.stage === "done"),
});
const pr = (number: number, state: "open" | "merged") => ({ tickets: [], agents: [], prs: [{ url: `https://example.test/pr/${number}`, number, state }] });
const goals: Goal[] = [
  { id: "g1", name: "Paid plans live", madeAt: 1 }, { id: "g2", name: "A fast first page", madeAt: 2 },
  { id: "g3", name: "The phone app", madeAt: 3 }, { id: "g4", name: "More visitors", madeAt: 4 },
];
const ALL: AllWork = {
  goals,
  areas: [
    view("App", [
      row("a1", "you", "Pick the price of a plan", { kind: "feature", goal: "g1", ticket: { id: "q1", title: "Which price?" } }),
      row("a2", "build", "Pay page shows the tax", { kind: "bug", goal: "g1", openWorkers: 2 }),
      row("a3", "next", "Send a bill by mail", { order: 2, kind: "feature", goal: "g1", facts: "after a4" }),
      row("a4", "next", "Clean the old price table", { order: 1, kind: "chore", note: "Before the new plans" }),
      row("a5", "done", "Plan names in the menu", { doneAt: NOW - HOUR, goal: "g1", links: pr(7, "merged") }),
      row("a6", "done", "A dark pay page", { doneAt: NOW - 2 * DAY, dropped: true }),
    ], { g1: 3 }),
    view("Server", [
      row("s1", "review", "Cache the first page", { kind: "infra", goal: "g2", links: pr(12, "open"), lateDays: 2, stepAt: NOW - 2 * DAY }),
      row("s5", "build", "Move the pictures", { kind: "infra", held: true, openWorkers: 1 }),
      row("s2", "next", "Shrink the start script", { order: 1, kind: "infra", goal: "g2" }),
      row("s3", "next", "Fix the slow search", { order: 2, kind: "bug" }),
      row("s4", "next", "Read the logs of one week", { order: 3 }),
    ], { g1: 1, g3: 4 }),
    view("Phone", []),
  ],
};
const noop = () => {};
const draw = (start: WorkAllStart = {}, o: { all?: AllWork | null; refusal?: string | null; phone?: boolean; backlog?: number } = {}) =>
  renderToStaticMarkup(createElement(WorkAll, {
    data: { all: o.all === undefined ? ALL : o.all, refusal: o.refusal ?? null }, backlog: o.backlog, phone: o.phone,
    onBack: noop, onOpenTicket: noop, onOpenLead: noop, onOpenBacklog: noop, now: NOW, start,
  }));
const tasksIn = (html: string): string[] => all(html, /data-task="([^"]+)"/g);

describe("WorkAll by stage", () => {
  const html = draw({}, { backlog: 3 });
  it("the head: the title, the view switch and \"New task\"", () => {
    const head = before(html, 'aria-label="Filters"');
    expect(visible(head)).toEqual(["Work", "By stage", "By goal", "New task"]);
    expect(head).toMatch(/aria-pressed="true"[^>]*>By stage</);
    expect(head).toMatch(/aria-pressed="false"[^>]*>By goal</);
  });
  it("the filter line: \"All\", a chip per lead with its open count, then Kind and Goal", () => {
    const chips = part(html, 'aria-label="Filters"');
    expect(visible(chips)).toEqual(["All", "9", "App", "4", "Server", "5", "Phone", "0", "Kind", "Goal"]);
    expect(all(chips, /data-lead="([^"]+)"/g)).toEqual(["App", "Server", "Phone"]);
    expect(chips).toMatch(/aria-pressed="true"[^>]*>All</);
    expect(count(chips, 'aria-haspopup="menu"')).toBe(2);
    expect(chips).not.toContain("data-set");
  });
  it("five tiles with the count of each stage; a dropped task is in no count", () => {
    expect(all(html, /data-tile="([^"]+)"/g)).toEqual(["you", "review", "build", "next", "done"]);
    expect(tiles(html)).toEqual(["Waits for you", "1", "Review", "1", "Build", "2", "Next", "5", "Done this week", "1"]);
    expect(html).not.toContain("data-zero");
  });
  it("a section per stage that has a task, in the order of the page, with its count", () => {
    expect(all(html, /data-stage="([^"]+)"/g)).toEqual(["you", "review", "build", "next"]);
    expect(visible(part(html, 'data-stage="build"')).slice(0, 2)).toEqual(["Build", "2"]);
    expect(text(part(html, 'data-stage="next"'))).toContain("Each lead takes its own next task");
  });
  it("\"Next\": the place in its lead first, then the lead's place; the rest is under \"more\"", () => {
    const next = part(html, 'data-stage="next"');
    expect(tasksIn(next)).toEqual(["App/a4", "Server/s2", "App/a3", "Server/s3"]);
    expect(text(next)).toContain("1 more, in the order of each lead");
    // A task in "Next" shows its place in the line of its lead.
    expect(visible(part(next, 'data-task="App/a3"'))[0]).toBe("2");
    const open = part(draw({ more: ["more:next"] }), 'data-stage="next"');
    expect(tasksIn(open)).toEqual(["App/a4", "Server/s2", "App/a3", "Server/s3", "Server/s4"]);
    expect(text(open)).toContain("Show less");
    expect(open).not.toContain("more, in");
  });
  it("a row: the title, the middle fact, the goal, the kind, the lead and the age of its step", () => {
    expect(visible(part(html, 'data-task="App/a2"'))).toEqual(["Pay page shows the tax", "2 workers", "Paid plans live", "Bug", "1h"]);
    expect(part(html, 'data-task="App/a2"')).toMatch(/role="img" aria-label="App"/);
    expect(visible(part(html, 'data-task="Server/s1"'))).toEqual(["Cache the first page", "#12", "A fast first page", "Infra", "2d"]);
    expect(part(html, 'data-task="Server/s1"')).toContain("data-late");
    expect(part(html, 'data-task="App/a2"')).not.toContain("data-late");
    // What a task in "Next" waits for, or its note.
    expect(text(part(html, 'data-task="App/a3"'))).toContain("After “Clean the old price table”");
    expect(text(part(html, 'data-task="App/a4"'))).toContain("Before the new plans");
  });
  it("a task at a limit says so; a task with no kind shows no kind", () => {
    expect(visible(part(html, 'data-task="Server/s5"'))).toEqual(["Move the pictures", "At a limit", "Infra", "1h"]);
    const bare = part(draw({ more: ["more:next"] }), 'data-task="Server/s4"');
    expect(visible(bare)).toEqual(["3", "Read the logs of one week", "1h"]);
    expect(bare).not.toContain("data-kind");
  });
  it("a task that waits for the user: its ticket is a button beside the title button", () => {
    const r = part(html, 'data-task="App/a1"');
    expect(count(r, "<button")).toBe(2);
    expect(r).toMatch(/<button[^>]*data-pick=""[^>]*>.*?<\/button>.*<button[^>]*data-ticket="q1"[^>]*>/s);
    expect(visible(r)).toEqual(["Pick the price of a plan", "Which price?", "Paid plans live", "Feature", "1h"]);
  });
  it("the folds: \"Done this week\" is closed with its sums; \"Ideas\" has the count of the Backlog", () => {
    const done = part(html, 'data-fold="done"');
    expect(visible(done)).toEqual(["Done this week", "2", "1 done · 1 dropped"]);
    expect(done).toContain('aria-expanded="false"');
    expect(visible(part(html, 'data-fold="ideas"'))).toEqual(["Ideas", "3", "In the Backlog"]);
  });
  it("the open \"Done this week\": the newest first, a dropped task is marked", () => {
    const done = part(draw({ folds: { done: true } }), 'data-fold="done"');
    expect(tasksIn(done)).toEqual(["App/a5", "App/a6"]);
    expect(visible(part(done, 'data-task="App/a5"'))).toEqual(["Plan names in the menu", "Merged", "#7", "Paid plans live", "today"]);
    expect(visible(part(done, 'data-task="App/a6"'))).toEqual(["A dark pay page", "Dropped", "Tue"]);
    expect(part(done, 'data-task="App/a6"')).toContain("data-gone");
    const none = part(draw({ folds: { done: true }, filter: { area: "Server" } }), 'data-fold="done"');
    expect(text(none)).toContain("Nothing this week.");
  });
  it("the status line of a write is on the page from the start", () => {
    expect(count(html, 'role="status"')).toBe(1);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('role="menu"');
    expect(html).not.toContain("<aside");
  });
});

describe("WorkAll filters", () => {
  it("one lead: its chip is on, a row shows no lead, \"Next\" is the line of the lead", () => {
    const html = draw({ filter: { area: "Server" } });
    expect(html).toMatch(/data-lead="Server" aria-pressed="true"/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>All</);
    const next = part(html, 'data-stage="next"');
    expect(tasksIn(next)).toEqual(["Server/s2", "Server/s3", "Server/s4"]);
    expect(text(next)).toContain("In the order of Server");
    expect(next).not.toContain('role="img"');
    expect(next).not.toContain("more");
    expect(tiles(html)).toEqual(["Waits for you", "0", "Review", "1", "Build", "1", "Next", "3", "Done this week", "0"]);
    expect(count(html, "data-zero")).toBe(2);
  });
  it("a kind and a goal: the chips say them, the lists and the tiles follow", () => {
    const html = draw({ filter: { kind: "bug" } });
    expect(tasksIn(html)).toEqual(["App/a2", "Server/s3"]);
    const chips = part(html, 'aria-label="Filters"');
    expect(visible(chips).slice(-2)).toEqual(["Bug", "Goal"]);
    expect(count(chips, "data-set")).toBe(1);
    const g = draw({ filter: { goal: "g2" } });
    expect(tasksIn(g)).toEqual(["Server/s1", "Server/s2"]);
    expect(visible(part(g, 'aria-label="Filters"')).slice(-2)).toEqual(["Kind", "A fast first page"]);
    const none = draw({ filter: { goal: "none" } });
    expect(tasksIn(none)).toEqual(["Server/s5", "App/a4", "Server/s3", "Server/s4"]);
    expect(visible(part(none, 'aria-label="Filters"')).slice(-1)).toEqual(["No goal"]);
  });
  it("a filter on a lead or a goal that is gone is no filter", () => {
    const html = draw({ filter: { area: "Growth", goal: "g9" } });
    expect(html).toMatch(/aria-pressed="true"[^>]*>All</);
    expect(tasksIn(html)).toHaveLength(8);
  });
  it("nothing fits: one sentence, and the folds stay", () => {
    const html = draw({ filter: { area: "Server", kind: "chore" } });
    expect(tasksIn(html)).toEqual([]);
    expect(html).not.toContain("<section");
    expect(text(html)).toContain("No open task fits these filters.");
    expect(html).toContain('data-fold="done"');
  });
});

describe("WorkAll by goal", () => {
  const html = draw({ view: "goal" });
  it("the head has \"New goal\"; the filter line has no Goal menu", () => {
    expect(visible(before(html, 'aria-label="Filters"'))).toEqual(["Work", "By stage", "By goal", "New goal", "New task"]);
    expect(visible(part(html, 'aria-label="Filters"')).slice(-1)).toEqual(["Kind"]);
    expect(html).not.toContain("data-tile");
  });
  it("a card per goal that is not reached: \"N of M done\" from the done counts of all leads", () => {
    expect(all(html, /<div[^>]*data-goal="([^"]+)"/g)).toEqual(["g1", "g2", "g4"]);
    const g1 = part(html, 'data-goal="g1"');
    expect(visible(g1).slice(0, 4)).toEqual(["Paid plans live", "4", "of 7 done", "Pick the price of a plan"]);
    expect(g1).toContain('aria-label="4 done, 1 wait for you, 1 in work, 1 next"');
    expect(all(g1, /data-p="([^"]+)"/g)).toEqual(["d", "y", "w", "n"]);
    expect(tasksIn(g1)).toEqual(["App/a1", "App/a2", "App/a3"]);
    // The rows are under their goal: no row says the goal again.
    expect(count(g1, "Paid plans live")).toBe(1);
    expect(part(g1, "<h2")).toBe("<h2>Paid plans live</h2>");
  });
  it("a goal with no task shows no count", () => {
    const g4 = part(html, 'data-goal="g4"');
    expect(visible(g4)).toEqual(["More visitors", "No task yet. A lead puts tasks under this goal."]);
    expect(g4).toContain('aria-label="No task yet"');
    expect(g4).not.toContain("data-p=");
  });
  it("\"No goal\" comes after the goals, then \"Reached\"; both are closed", () => {
    expect(all(html, /data-fold="([^"]+)"/g)).toEqual(["nogoal", "reached"]);
    expect(html.indexOf('data-fold="nogoal"')).toBeGreaterThan(html.indexOf('data-goal="g4"'));
    expect(visible(part(html, 'data-fold="nogoal"'))).toEqual(["No goal", "4", "open tasks"]);
    expect(visible(part(html, 'data-fold="reached"'))).toEqual(["Reached", "1", "The phone app"]);
  });
  it("the open folds: the tasks with no goal, and each reached goal with its done count", () => {
    const open = draw({ view: "goal", folds: { nogoal: true, reached: true } });
    expect(tasksIn(part(open, 'data-fold="nogoal"'))).toEqual(["Server/s5", "App/a4", "Server/s3", "Server/s4"]);
    expect(visible(part(open, 'data-fold="reached"'))).toEqual(["Reached", "1", "The phone app", "4 tasks"]);
  });
  it("each goal has a menu button with a name", () => {
    expect(all(html, /data-goal-menu="([^"]+)"/g)).toEqual(["g1", "g2", "g4"]);
    expect(count(html, 'aria-label="Rename or remove"')).toBe(3);
  });
  it("a lead or a kind filter narrows the rows, not the sums", () => {
    const f = draw({ view: "goal", filter: { area: "Server" } });
    const g1 = part(f, 'data-goal="g1"');
    expect(text(g1)).toContain("of 7 done");
    expect(text(g1)).toContain("No open task here fits the filters.");
    expect(tasksIn(part(f, 'data-goal="g2"'))).toEqual(["Server/s1", "Server/s2"]);
  });
  it("no goal yet: one sentence, and the tasks under \"No goal\"", () => {
    const none = draw({ view: "goal" }, { all: { ...ALL, goals: [] } });
    expect(text(none)).toContain("No goal yet. Add a goal: your leads put their tasks under it.");
    expect(visible(part(none, 'data-fold="nogoal"'))).toEqual(["No goal", "9", "open tasks"]);
    expect(none).not.toContain('data-fold="reached"');
  });
});

describe("WorkAll: one task", () => {
  it("a task in \"Next\": its stage, why, the order of its lead and the acts", () => {
    const html = draw({ sel: "App/a3" });
    const pane = part(html, "<aside");
    expect(pane).toContain('aria-label="Task"');
    expect(visible(pane)).toEqual([
      "App", "Send a bill by mail", "Next", "Build", "Review", "For you", "Done",
      "2nd in the line of App. No worker runs on it yet.",
      "The order of App", "1", "Clean the old price table", "2", "Send a bill by mail", "Move up", "Move to top",
      "Kind", "No kind", "Feature", "Bug", "Infra", "Chore", "Marketing", "Research", "Design", "Admin", "Goal", "No goal", "Paid plans live", "A fast first page", "The phone app", "More visitors",
      "Drop this task", "Open App",
    ]);
    expect(pane).toMatch(/<li data-at="now" aria-current="step"><i><\/i><span>Next<\/span>/);
    expect(pane).toMatch(/<option value="feature" selected="">Feature</);
    expect(pane).toMatch(/<option value="g1" selected="">Paid plans live</);
    expect(pane).toContain('aria-label="Close"');
    expect(pane).not.toContain("disabled");
    // The row of the task is marked, and the rows are narrow: a kind dot, short tile names.
    expect(html).toMatch(/data-task="App\/a3" data-sel=""/);
    expect(part(html, 'data-task="App/a3"')).toMatch(/aria-pressed="true"/);
    expect(visible(part(html, 'data-task="App/a2"'))).toEqual(["Pay page shows the tax", "2 workers", "1h"]);
    expect(tiles(html)).toEqual(["For you", "1", "Review", "1", "Build", "2", "Next", "5", "Done", "1"]);
  });
  it("the first task of a line can not move up", () => {
    const pane = part(draw({ sel: "App/a4" }), "<aside");
    expect(count(pane, 'disabled=""')).toBe(2);
    expect(text(pane)).toContain("1st in the line of App.");
  });
  it("a task that waits for the user: its ticket opens from the pane", () => {
    const pane = part(draw({ sel: "App/a1" }), "<aside");
    expect(pane).toMatch(/<li data-at="now" aria-current="step" data-tone="you"><i><\/i><span>For you</);
    expect(count(pane, 'data-at="past"')).toBe(3);
    expect(text(pane)).toContain("A ticket waits for your answer. Which price? Open");
    expect(pane).toMatch(/<button[^>]*data-ticket="q1"/);
    expect(text(pane)).not.toContain("The order of");
  });
  it("a task in review: its pull request opens in a new tab", () => {
    const pane = part(draw({ sel: "Server/s1" }), "<aside");
    expect(text(pane)).toContain("A pull request is open. Nothing waits for you yet. No step for 2 days. Pull request #12 Open");
    expect(pane).toMatch(/<a[^>]*href="https:\/\/example\.test\/pr\/12" target="_blank" rel="noreferrer"/);
  });
  it("a task at a limit: the step and the sentence say so", () => {
    const pane = part(draw({ sel: "Server/s5" }), "<aside");
    expect(pane).toMatch(/aria-current="step" data-tone="held"><i><\/i><span>Build</);
    expect(text(pane)).toContain("A worker runs on it. It waits now: the server is at its limit.");
  });
  it("a done task: its labels are fixed text and it has no drop", () => {
    const pane = part(draw({ sel: "App/a5", folds: { done: true } }), "<aside");
    expect(visible(pane)).toEqual([
      "App", "Plan names in the menu", "Next", "Build", "Review", "For you", "Done",
      "The pull request is merged. Done today.", "Pull request", "#7", "Open", "Goal", "Paid plans live", "Open App",
    ]);
    expect(pane).not.toContain("<select");
  });
  it("a dropped task: no stage line, and \"Bring back\"", () => {
    const pane = part(draw({ sel: "App/a6", folds: { done: true } }), "<aside");
    expect(visible(pane)).toEqual(["App", "A dark pay page", "This task was dropped. The lead does not work on it.", "Bring back", "Open App"]);
  });
  it("a task of the user says who added it; a note shows under the title", () => {
    const mine: AllWork = { goals: [], areas: [view("Growth", [row("x1", "next", "Write to ten shops", { origin: "user", note: "The small ones first" })])] };
    const pane = part(draw({ sel: "Growth/x1" }, { all: mine }), "<aside");
    expect(visible(pane).slice(0, 3)).toEqual(["Growth", "Write to ten shops", "The small ones first"]);
    expect(text(pane)).toContain("Added by You");
  });
  it("a task that is gone shows no pane", () => {
    expect(draw({ sel: "App/zz" })).not.toContain("<aside");
  });
  it("a window of middle width: the pane lies over the list", () => {
    expect(draw({ sel: "App/a3", small: true })).toContain('data-ov=""');
    expect(draw({ sel: "App/a3" })).not.toContain("data-ov");
  });
});

describe("WorkAll on a phone", () => {
  const html = draw({}, { phone: true });
  it("the head: back, the title, the short view switch and one add button", () => {
    expect(html).toContain('data-phone=""');
    expect(visible(before(html, 'aria-label="Filters"'))).toEqual(["Work", "Stage", "Goal"]);
    expect(html).toContain('aria-label="New task"');
    expect(draw({ view: "goal" }, { phone: true })).toContain('aria-label="New goal"');
  });
  it("four tiles with short names", () => {
    expect(all(html, /data-tile="([^"]+)"/g)).toEqual(["you", "review", "build", "next"]);
    expect(tiles(html)).toEqual(["For you", "1", "Review", "1", "Build", "2", "Next", "5"]);
  });
  it("a row has two lines: the title and its age, then the lead and the facts", () => {
    expect(visible(part(html, 'data-task="Server/s1"'))).toEqual(["Cache the first page", "2d", "Infra", "#12", "A fast first page"]);
    expect(visible(part(html, 'data-task="App/a1"'))).toEqual(["Pick the price of a plan", "1h", "Which price?"]);
    expect(visible(part(html, 'data-task="Server/s5"'))).toEqual(["Move the pictures", "1h", "Infra", "At a limit"]);
    expect(part(html, 'data-task="App/a1"')).not.toContain("grid-template-columns");
  });
  it("a task opens in a layer with its own back bar, not in the pane", () => {
    const open = draw({ sel: "App/a3" }, { phone: true });
    expect(open).not.toContain("<aside");
    const pane = part(open, 'data-pane="App/a3"');
    expect(text(pane)).toContain("Move to top");
    expect(pane).not.toContain('aria-label="Close"');
    expect(visible(before(open, 'data-pane="App/a3"').slice(open.lastIndexOf("<header")))).toEqual(["Task"]);
    // A phone row keeps its two lines when a task is open.
    expect(part(open, 'data-task="App/a2"')).not.toContain("grid-template-columns");
  });
});

describe("WorkAll with added kinds", () => {
  const kinds = [{ id: "k1", name: "Sales", color: 2, madeAt: 1 }, { id: "k3", name: "<b>Legal</b>", color: 4, madeAt: 2 }];
  const OWN: AllWork = {
    goals: [], kinds,
    areas: [view("App", [
      row("o1", "build", "Call the first buyers", { kind: "k1", openWorkers: 1 }),
      row("o2", "next", "Read the shop terms", { order: 1, kind: "k3" }),
      row("o3", "next", "A kind that is gone", { order: 2, kind: "k2" }),
      row("o4", "next", "Plan the launch post", { order: 3, kind: "marketing" }),
    ])],
  };
  const html = draw({}, { all: OWN });
  it("a row shows an added kind with its name and colour slot; the name is text, never markup", () => {
    const r = part(html, 'data-task="App/o1"');
    expect(visible(r)).toContain("Sales");
    expect(r).toMatch(/data-kc="2" title="Sales">Sales</);
    const l = part(html, 'data-task="App/o2"');
    expect(l).toContain("&lt;b&gt;Legal&lt;/b&gt;");
    expect(l).not.toContain("<b>");
    expect(part(html, 'data-task="App/o4"')).toMatch(/data-kind="marketing"[^>]*>Marketing</);
  });
  it("a kind that is gone shows no kind, and a filter on it is no filter", () => {
    const r = part(html, 'data-task="App/o3"');
    expect(r).not.toContain("data-kc");
    expect(r).not.toContain("data-kind");
    expect(tasksIn(draw({ filter: { kind: "k2" } }, { all: OWN }))).toHaveLength(4);
    // On a phone the row has no empty pill in its line under the title.
    expect(part(draw({}, { all: OWN, phone: true }), 'data-task="App/o3"')).not.toContain("<span></span>");
  });
  it("a filter on an added kind: the chip says its name, the list follows", () => {
    const f = draw({ filter: { kind: "k1" } }, { all: OWN });
    expect(tasksIn(f)).toEqual(["App/o1"]);
    expect(visible(part(f, 'aria-label="Filters"')).slice(-2)).toEqual(["Sales", "Goal"]);
  });
  it("the pane lists the added kinds after the eight, and marks the kind of the task", () => {
    const pane = part(draw({ sel: "App/o1" }, { all: OWN }), "<aside");
    const v = visible(pane);
    expect(v.slice(v.indexOf("No kind"), v.indexOf("No kind") + 11)).toEqual(["No kind", "Feature", "Bug", "Infra", "Chore", "Marketing", "Research", "Design", "Admin", "Sales", "&lt;b&gt;Legal&lt;/b&gt;"]);
    expect(pane).toMatch(/<option value="k1" selected="">Sales</);
  });
  it("the dialogs: a new kind, and to remove one the page asks first", () => {
    const n = part(draw({ dlg: { t: "kind" } }, { all: OWN }), 'role="dialog"');
    expect(n).toContain('aria-label="New kind"');
    expect(visible(n)).toEqual(["New kind", "All leads see it and can give it to their tasks.", "Kind", "Cancel", "Add the kind"]);
    expect(n).toMatch(/<input(?=[^>]*name="name")(?=[^>]*maxLength="20")[^>]*placeholder="For example: Sales"/);
    const r = part(draw({ dlg: { t: "unkind", id: "k1" } }, { all: OWN }), 'role="dialog"');
    expect(r).toContain('aria-label="Remove the kind"');
    expect(visible(r)).toEqual(["Remove “Sales”?", "Its tasks get no kind. Nothing else changes.", "Cancel", "Remove the kind"]);
    expect(draw({ dlg: { t: "unkind", id: "k2" } }, { all: OWN })).not.toContain('role="dialog"');
  });
  it("a new task offers the added kinds after the eight", () => {
    const d = part(draw({ dlg: { t: "task" } }, { all: OWN }), 'role="dialog"');
    const v = visible(d);
    expect(v.slice(v.indexOf("Kind"), v.indexOf("Goal"))).toEqual(["Kind", "Feature", "Bug", "Infra", "Chore", "Marketing", "Research", "Design", "Admin", "Sales", "&lt;b&gt;Legal&lt;/b&gt;"]);
  });
});

describe("WorkAll dialogs", () => {
  const dlg = (start: WorkAllStart, o?: Parameters<typeof draw>[1]) => {
    const html = draw(start, o);
    return html.includes('role="dialog"') ? part(html, 'role="dialog"') : "";
  };
  it("a new task: the title, the lead, the kind, the goal and a note", () => {
    const d = dlg({ dlg: { t: "task" } });
    expect(d).toMatch(/<form[^>]*role="dialog" aria-modal="true" aria-label="New task"/);
    expect(visible(d)).toEqual([
      "New task", "It goes to the lead as an order. The lead puts it last in its line.",
      "Task", "Lead", "App", "Server", "Phone", "Kind", "Feature", "Bug", "Infra", "Chore", "Marketing", "Research", "Design", "Admin",
      "Goal", "No goal", "Paid plans live", "A fast first page", "The phone app", "More visitors", "Note", "Cancel", "Send to the lead",
    ]);
    expect(d).toMatch(/<input(?=[^>]*name="title")[^>]*maxLength="120"/);
    expect(d).toMatch(/<textarea[^>]*maxLength="160"/);
    expect(d).toMatch(/<option value="App" selected="">/);
    expect(d).toMatch(/<button type="submit"[^>]*>Send to the lead</);
    expect(d).toMatch(/<span[^>]*role="status"><\/span>/);
  });
  it("a new task starts with the lead and the goal of the filters", () => {
    const d = dlg({ dlg: { t: "task" }, filter: { area: "Server", goal: "g2" } });
    expect(d).toMatch(/<option value="Server" selected="">/);
    expect(d).toMatch(/<option value="g2" selected="">/);
  });
  it("a new goal, and a new name for a goal", () => {
    const d = dlg({ view: "goal", dlg: { t: "goal" } });
    expect(d).toContain('aria-label="New goal"');
    expect(visible(d)).toEqual(["New goal", "All leads see your goals. Each lead puts its own tasks under them.", "Goal", "Cancel", "Add the goal"]);
    expect(d).toMatch(/<input[^>]*maxLength="60"/);
    const r = dlg({ view: "goal", dlg: { t: "rename", id: "g2" } });
    expect(visible(r)).toEqual(["Rename the goal", "Goal", "Cancel", "Save"]);
    expect(r).toMatch(/<input[^>]*value="A fast first page"/);
  });
  it("to remove a goal the page asks first, and says where its tasks go", () => {
    const d = dlg({ view: "goal", dlg: { t: "remove", id: "g1" } });
    expect(d).toContain('aria-label="Remove the goal"');
    expect(visible(d)).toEqual(["Remove “Paid plans live”?", "Its tasks go to “No goal”. Its done count is gone.", "Cancel", "Remove the goal"]);
    expect(text(dlg({ view: "goal", dlg: { t: "remove", id: "g4" } }))).toContain("No task is under this goal.");
  });
  it("no dialog for a goal that is gone, and none before a lead exists", () => {
    expect(dlg({ dlg: { t: "rename", id: "g9" } })).toBe("");
    expect(dlg({ dlg: { t: "remove", id: "g9" } })).toBe("");
    expect(dlg({ dlg: { t: "task" } }, { all: { areas: [], goals: [] } })).toBe("");
  });
});

describe("WorkAll with nothing to show", () => {
  it("a refused read: its sentence, and no control of the list", () => {
    const html = draw({}, { all: null, refusal: "Pair this browser to see the work list." });
    expect(visible(html)).toEqual(["Work", "Pair this browser to see the work list."]);
    expect(html).toMatch(/<p[^>]*role="status">Pair this browser/);
    expect(count(html, "<button")).toBe(0);
  });
  it("before the first read: the title only", () => {
    expect(visible(draw({}, { all: null }))).toEqual(["Work"]);
  });
  it("no lead yet", () => {
    const html = draw({}, { all: { areas: [], goals } });
    expect(visible(html)).toEqual(["Work", "No lead yet. The tasks of your leads show here."]);
    expect(count(html, "<button")).toBe(0);
  });
  it("a lead with no list yet: the page offers the first task for it", () => {
    const all = { areas: [], goals: [], leads: ["App", "Server"] };
    const html = draw({}, { all });
    expect(text(html)).toContain("No task yet. A lead adds its tasks, or you add one.");
    expect(text(html)).not.toContain("No lead yet");
    expect(text(html)).toContain("New task");
    expect(count(html, "data-lead=")).toBe(2);
    const open = draw({ dlg: { t: "task" } }, { all });
    const form = part(open, 'role="dialog"');
    expect(form).toContain("App");
    expect(form).toContain("Server");
  });
  it("leads with no task: the tiles at 0, one sentence, the folds", () => {
    const html = draw({}, { all: { areas: [view("App", []), view("Growth", [])], goals: [] } });
    expect(count(html, "data-zero")).toBe(5);
    expect(html).not.toContain("<section");
    expect(text(html)).toContain("No task yet. A lead adds its tasks, or you add one.");
    expect(visible(part(html, 'data-fold="done"'))).toEqual(["Done this week", "0"]);
    expect(visible(part(html, 'data-fold="ideas"'))).toEqual(["Ideas", "0", "In the Backlog"]);
  });
  it("all tasks are done: \"No open task.\"", () => {
    const html = draw({}, { all: { areas: [view("App", [row("d1", "done", "Tidy the menu", { doneAt: NOW })])], goals: [] } });
    expect(text(html)).toContain("No open task.");
    expect(text(html)).not.toContain("fits");
  });
});

describe("WorkAll markup", () => {
  const states: [WorkAllStart, Parameters<typeof draw>[1]?][] = [
    [{}], [{ folds: { done: true }, more: ["more:next"] }], [{ sel: "App/a1" }], [{ sel: "App/a3" }], [{ sel: "App/a6", folds: { done: true } }],
    [{ view: "goal", folds: { nogoal: true, reached: true } }], [{ dlg: { t: "task" } }], [{ view: "goal", dlg: { t: "remove", id: "g1" } }],
    [{}, { phone: true }], [{ sel: "App/a1" }, { phone: true }], [{ view: "goal" }, { phone: true }],
  ];
  it("no button inside a button or a link, in each state", () => {
    for (const [start, o] of states) {
      const html = draw(start, o);
      let open = 0;
      for (const m of html.matchAll(/<(\/?)(button|a)\b/g)) {
        if (m[1]) open -= 1;
        else { expect(open, JSON.stringify(start)).toBe(0); open += 1; }
      }
      expect(open).toBe(0);
    }
  });
  it("each button has a type, and each button with no text has a name", () => {
    for (const [start, o] of states) {
      const html = draw(start, o);
      const work = html.slice(html.indexOf("data-work-all"));
      for (const m of work.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)) {
        const [, attrs = "", inner = ""] = m;
        // The back arrow of the phone head is a part of the console, with its own rules.
        if (!attrs.includes("type=")) { expect(attrs, attrs).toContain("aria-label"); continue; }
        if (visible(inner).length === 0) expect(attrs, attrs).toContain("aria-label=");
      }
    }
  });
  it("texts of agents and of the user are escaped", () => {
    const bad = '<img src=x onerror=1> & "q"';
    const evil: AllWork = {
      goals: [{ id: "g1", name: bad, madeAt: 1 }],
      areas: [view("App", [
        row("e1", "you", bad, { note: bad, goal: "g1", ticket: { id: "q1", title: bad } }),
        row("e2", "next", bad, { note: bad, goal: "g1" }),
      ])],
    };
    for (const html of [draw({ sel: "App/e1" }, { all: evil }), draw({ view: "goal", sel: "App/e2" }, { all: evil }), draw({ view: "goal", dlg: { t: "remove", id: "g1" } }, { all: evil }), draw({ sel: "App/e1" }, { all: evil, phone: true })]) {
      expect(html).not.toContain("<img");
      expect(html).toContain("&lt;img src=x onerror=1&gt; &amp; &quot;q&quot;");
    }
  });
  it("a pull request with no web address has no link", () => {
    const odd: AllWork = { goals: [], areas: [view("App", [row("p1", "review", "Tidy the menu", { links: { tickets: [], agents: [], prs: [{ url: "javascript:alert(1)", number: 3, state: "open" }] } })])] };
    const html = draw({ sel: "App/p1" }, { all: odd });
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<a ");
  });
  it("the words of the page: none of the words that the console does not use", () => {
    const words = states.map(([start, o]) => text(draw(start, o))).join(" ");
    expect(words).not.toMatch(/sandbox|container|isolated|encrypted|vault|\bsafe\b/i);
  });
});

// The body of the first block that starts with `head` (to its closing brace), and the CSS with
// every block that starts with `head` taken out.
const blockAt = (css: string, at: number): [number, number] => {
  let i = css.indexOf("{", at), depth = 0;
  for (; i < css.length; i++) { if (css[i] === "{") depth++; else if (css[i] === "}" && --depth === 0) break; }
  return [at, i + 1];
};
const block = (css: string, head: string): string => { const at = css.indexOf(head); expect(at, head).toBeGreaterThan(-1); const [a, b] = blockAt(css, at); return css.slice(a, b); };
const withoutBlocks = (css: string, head: string): string => {
  let out = css;
  for (let at = out.indexOf(head); at > -1; at = out.indexOf(head)) { const [a, b] = blockAt(out, at); out = out.slice(0, a) + out.slice(b); }
  return out;
};

describe("WorkAll css", () => {
  const css = readFileSync(new URL("./WorkAll.module.css", import.meta.url), "utf8");
  const globals = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const code = ["WorkAll", "WorkAllParts", "WorkAllPane", "WorkAllGoals", "WorkAllKinds"].map((f) => readFileSync(new URL(`./${f}.tsx`, import.meta.url), "utf8")).join("\n");

  it("tokens only: no colour value, and each variable is a token of globals.css", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\b(rgb|hsl|oklch|lab)a?\(/);
    expect(css).not.toMatch(/:\s*(white|black)\b/);
    const tokens = new Set([...globals.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    for (const v of new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]!))) expect(tokens.has(v), v).toBe(true);
    // No colour in the code of the page.
    expect(code).not.toMatch(/#[0-9a-fA-F]{6}\b|\b(rgb|hsl)a?\(/);
  });
  it("the eight kind colours and the four colours of the added kinds are tokens, for dark and for light", () => {
    for (const k of ["feature", "bug", "infra", "chore", "marketing", "research", "design", "admin"]) {
      expect(count(globals, `--k-${k}:`), k).toBe(2);
      expect(css, k).toContain(`.kd[data-kind="${k}"]`);
      expect(css, k).toContain(`.kdot[data-kind="${k}"]`);
      expect(css, k).toContain(`var(--k-${k})`);
    }
    for (const n of [1, 2, 3, 4]) {
      expect(count(globals, `--k-c${n}:`), `c${n}`).toBe(2);
      expect(css).toContain(`.kd[data-kc="${n}"]`);
      expect(css).toContain(`.kdot[data-kc="${n}"]`);
      expect(css).toContain(`var(--k-c${n})`);
    }
    expect(css).not.toContain('[data-kc="5"]');
  });
  it("the ground of the list is the canvas, as the Queue", () => {
    expect(block(css, ".body {")).toMatch(/background: var\(--canvas\)/);
    expect(block(css, ".sh {")).toMatch(/background: var\(--canvas\)/);
  });
  it("each class of the code has a rule, and each rule has a use", () => {
    const used = new Set([...code.matchAll(/\bs\.([A-Za-z0-9_]+)/g)].map((m) => m[1]!));
    const made = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)(?=[^{}]*\{)/g)].map((m) => m[1]!));
    for (const c of used) expect(made.has(c), `.${c} has no rule`).toBe(true);
    for (const c of made) expect(used.has(c), `.${c} has no use`).toBe(true);
  });
  it("each hover rule is in the block of a pointer that can hover", () => {
    expect(css).toContain("@media (hover: hover) and (pointer: fine) {");
    expect(withoutBlocks(css, "@media (hover: hover)")).not.toContain(":hover");
    expect(block(css, "@media (hover: hover)")).toContain(":hover");
  });
  it("the motion: its keyframes are in the module, they move and fade only, and nothing starts at scale 0", () => {
    const frames = new Set([...css.matchAll(/@keyframes ([A-Za-z]+)/g)].map((m) => m[1]!));
    const names = new Set([...css.matchAll(/animation: ([A-Za-z]+) /g)].map((m) => m[1]!).filter((n) => n !== "none"));
    expect([...names].sort()).toEqual([...frames].sort());
    for (const f of frames) {
      const body = block(css, `@keyframes ${f} `);
      const props = [...body.slice(body.indexOf("{") + 1).matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]!);
      for (const p of props) expect(["transform", "opacity"], `${f}: ${p}`).toContain(p);
    }
    expect(css).not.toMatch(/scale[XY]?\(0\)/);
    // A transition moves, fades or changes a colour: no size and no place.
    for (const m of css.matchAll(/transition:\s*([^;}]+)/g)) {
      for (const one of m[1]!.split(/,(?![^(]*\))/)) expect(one.trim(), one).toMatch(/^(transform|opacity|background-color|color|border-color|box-shadow|none)\b/);
    }
  });
  it("the motion is short, with the curves of the console, and stops for a user who wants less motion", () => {
    const secs = [...css.matchAll(/(?:animation|transition):[^;}]*/g)].flatMap((m) => [...m[0].matchAll(/(\d*\.?\d+)s\b/g)].map((t) => Number(t[1])));
    // The one long motion: the slow pulse of the dot of a task in work.
    for (const t of secs.filter((x) => x !== 2.6)) expect(t).toBeLessThanOrEqual(0.3);
    expect(block(css, ".sheet {")).toContain("cubic-bezier(0.32, 0.72, 0, 1)");
    expect(block(css, ".pane {")).toContain("cubic-bezier(0.23, 1, 0.32, 1)");
    expect(css).toMatch(/\.btn:active \{ transform: scale\(0\.97\); \}/);
    expect(block(css, "@media (prefers-reduced-motion: reduce)")).toMatch(/animation: none !important; transition: none !important/);
  });
  it("a row is 44 px and its title button covers it; the ticket button lies above", () => {
    expect(block(css, ".rw {")).toMatch(/position: relative;[^}]*height: 44px/);
    expect(css).toMatch(/\.pick::after \{[^}]*position: absolute;[^}]*inset: 0/);
    expect(css).toMatch(/\.pick \{[^}]*width: 100%/);
    expect(block(css, ".tkb {")).toMatch(/position: relative;[^}]*z-index: 1/);
  });
  it("the head of a stage sticks to the top of the list", () => {
    expect(block(css, ".sh {")).toMatch(/position: sticky;[^}]*top: 0/);
  });
  it("the focus shows on each control", () => {
    expect(css).toMatch(/:focus-visible/);
  });
});
