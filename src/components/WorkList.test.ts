// src/components/WorkList.test.ts — marks of the work list: "Make it an item" opens an empty
// field (the ticket's title shows only as the quote), a dropped item in "Done this week" has a
// grey dash, not the check, and the nest of an item (workers, ticket strips, PR marks).
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Nest, NotWorkRow, WorkRow, WorkView } from "../../server/chief/work/types";
import { NotWorkEntry, prMarkText, RowMark, WorkList } from "./WorkList";
import s from "./WorkList.module.css";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const row: NotWorkRow = { ticket: "q1a2b3c4d", title: "Rename the export folder", line: "not work", at: 1 };
const entry = (making: boolean) => renderToStaticMarkup(createElement(NotWorkEntry, {
  row, making, onMake: () => {}, onCancel: () => {}, onSubmit: async () => ({ ok: true as const }),
}));
const count = (html: string, s: string) => html.split(s).length - 1;

describe("NotWorkEntry", () => {
  it("shows the ticket's title only as the quote, and a button to make an item", () => {
    const html = entry(false);
    expect(html).toContain("Ticket “Rename the export folder”");
    expect(count(html, "Rename the export folder")).toBe(1);
    expect(html).toContain("Make it an item");
    expect(html).not.toContain("<input");
  });
  it("\"Make it an item\" opens an EMPTY field; the title stays only in the quote", () => {
    const html = entry(true);
    const input = /<input[^>]*>/.exec(html)?.[0] ?? "";
    expect(input).toContain('value=""');
    expect(input).not.toContain("Rename the export folder");
    expect(count(html, "Rename the export folder")).toBe(1);
    expect(html).toContain("Ticket “Rename the export folder”");
  });
});

describe("RowMark", () => {
  it("a done item: the check; a dropped item: the grey dash; an open group: its dot", () => {
    const done = renderToStaticMarkup(createElement(RowMark, { group: "done", dropped: false }));
    const dropped = renderToStaticMarkup(createElement(RowMark, { group: "done", dropped: true }));
    expect(done).not.toContain("data-dropped");
    expect(done).toContain('d="m3.5 8.5 3 3 6-7"');
    expect(dropped).toContain("data-dropped");
    expect(dropped).not.toContain('d="m3.5 8.5 3 3 6-7"');
    expect(dropped).toContain('d="M4.5 8h7"');
    expect(renderToStaticMarkup(createElement(RowMark, { group: "work", dropped: false }))).toContain('data-g="work"');
  });
});

const mk = (id: string, group: WorkRow["group"], extra: Partial<WorkRow> = {}): WorkRow => ({
  id, title: `Item ${id}`, origin: "lead", group, order: 1, line: `line ${id}`, facts: "", lateDays: 0,
  links: { tickets: [{ id: "q9", title: "A ticket", status: "open" as never }], agents: [], prs: [] }, openWorkers: 0, ...extra,
});
const fixture: WorkView = {
  area: "a1", count: 5,
  waits: [mk("w1", "waits"), mk("w2", "waits")],
  sort: [{ ticket: "q5", title: "Sort me", line: "answered", answeredAt: 1, lateDays: 0 }, { ticket: "q6", title: "Sort me too", line: "answered", answeredAt: 2, lateDays: 0 }],
  work: [mk("k1", "work")],
  next: [mk("n1", "next"), mk("n2", "next")],
  done: [mk("d1", "done")],
  notWork: [{ ticket: "q7", title: "Not mine", line: "not work", at: 1 }],
};
const actions = { area: "a1", openAgent: () => {}, openTicket: () => {} };
const full = () => renderToStaticMarkup(createElement(WorkList, { view: fixture, refusal: null, actions }));
const quickHtml = () => renderToStaticMarkup(createElement(WorkList, { view: fixture, refusal: null, actions, quick: { onOpenFull: () => {} } }));
const ids = (html: string, g: string) => [...html.matchAll(new RegExp(`data-work-row="([^"]+)" data-work-group="${g}"`, "g"))].map((m) => m[1]);
const sortTitles = (html: string) => [...html.matchAll(/Ticket “(Sort me[^”]*)”/g)].map((m) => m[1]);

describe("WorkList quick mode", () => {
  it("has the same rows for waits, in work and next, in the same order", () => {
    const f = full(), q = quickHtml();
    for (const g of ["waits", "work", "next"]) {
      expect(ids(q, g)).toEqual(ids(f, g));
      expect(ids(q, g).length).toBeGreaterThan(0);
    }
  });
  it("has the same to-sort titles", () => {
    expect(sortTitles(quickHtml())).toEqual(sortTitles(full()));
    expect(sortTitles(quickHtml())).toEqual(["Sort me", "Sort me too"]);
  });
  it("marks the root and leaves out the grip, the row menu and the Not work fold", () => {
    const q = quickHtml();
    expect(q).toContain("data-quick");
    expect(q).not.toContain("Actions for");
    expect(q).not.toContain("Drag to reorder");
    expect(q).not.toContain("Not work");
    const f = full();
    expect(f).toContain("Actions for");
    expect(f).toContain("Drag to reorder");
    expect(f).toContain("Not work");
    expect(f).not.toContain("data-quick");
  });
  it("shows Done this week as a closed fold with its count and no done rows", () => {
    const q = quickHtml();
    expect(q).toContain("Done this week");
    expect(q).toMatch(/aria-expanded="false"[^>]*>.*Done this week <span[^>]*>1</);
    expect(q).not.toContain('data-work-row="d1"');
  });
  it("keeps Add an item and ends with Open the full list; the full view has no such button", () => {
    const q = quickHtml();
    expect(q).toContain("Add an item");
    expect(q).toContain("Open the full list");
    expect(q.indexOf("Open the full list")).toBeGreaterThan(q.indexOf("Add an item"));
    const f = full();
    expect(f).not.toContain("Open the full list");
    expect(f).toContain('data-work-row="d1"');
  });
});

// The nest of an "In work" item (the user's page): own strips, then each worker and its strips,
// then the hand-linked pull requests. The server orders the arrays; the page keeps the order.
const GH = (n: number) => `https://github.com/o/r/pull/${n}`;
const SNOOZE_UNTIL = Date.now() + 2 * 3600_000;
const nested = (id: string, state: Nest["state"] = "runs"): WorkRow => mk(id, "work", {
  title: `Build ${id}`,
  nest: {
    state,
    own: [{ id: `${id}-own`, title: "Lead question", kind: "turn" }],
    workers: [
      {
        id: "agent-1", label: "Worker A", open: true, dot: "run", word: "running", held: false, pr: { url: GH(5), number: 5, state: "open" },
        tickets: [{ id: `${id}-a1`, title: "Plan it", kind: "turn" }, { id: `${id}-a2`, title: "Ship it", kind: "answered", word: "Approved" }],
      },
      {
        id: "agent-2", label: "Worker B", open: true, dot: "err", word: "stopped at a limit", held: true, pr: { url: GH(9), number: 9, state: "unknown" },
        tickets: [{ id: `${id}-b1`, title: "Wait a bit", kind: "snoozed", until: SNOOZE_UNTIL }, { id: `${id}-b2`, title: "<b>x</b>", kind: "answered" }],
      },
    ],
    prs: [{ url: GH(7), number: 7, state: "open" }, { url: "https://gitlab.com/o/r/-/merge_requests/3", number: null, state: "merged" }],
  },
});
const nestView: WorkView = { ...fixture, waits: [], work: [nested("k2")], next: [], done: [], notWork: [], count: 1 };
const nestFull = () => renderToStaticMarkup(createElement(WorkList, { view: nestView, refusal: null, actions }));
const nestQuick = () => renderToStaticMarkup(createElement(WorkList, { view: nestView, refusal: null, actions, quick: { onOpenFull: () => {} } }));
const workerIds = (html: string) => [...html.matchAll(/data-worker="([^"]+)"/g)].map((m) => m[1]);

// The depth of open <button> tags when each <a> or <button> opens (0 = not inside a button).
const nestedInButton = (html: string): string[] => {
  let depth = 0;
  const bad: string[] = [];
  for (const m of html.matchAll(/<(\/?)(button|a)\b[^>]*>/g)) {
    if (m[1] === "/") { if (m[2] === "button") depth -= 1; continue; }
    if (depth > 0) bad.push(m[0]);
    if (m[2] === "button") depth += 1;
  }
  return bad;
};

describe("WorkList nest", () => {
  it("a row with nest: own strip, then workers in order, then the PR line", () => {
    const html = nestFull();
    const at = (t: string) => { const i = html.indexOf(t); expect(i, t).toBeGreaterThan(-1); return i; };
    const order = ["Lead question", "Worker A", "Plan it", "Ship it", "Worker B", "Wait a bit", "Pull request #7", "Pull request<"].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(at("Build k2")).toBeLessThan(order[0]);
    expect(workerIds(html)).toEqual(["agent-1", "agent-2"]);
  });
  it("a row with nest: the title button does not toggle the flat links list", () => {
    const html = nestFull();
    const pick = /<button[^>]*>(?:(?!<\/button>).)*Build k2/.exec(html)?.[0] ?? "";
    expect(pick).not.toBe("");
    expect(pick).not.toContain("aria-expanded");
    // A row without nest keeps today's tap list.
    expect(full()).toMatch(/aria-expanded="false"[^>]*><b[^>]*>Item w1</);
  });
  it("no <a> or <button> inside a <button>", () => {
    const html = nestFull();
    // The nest is there: 2 worker buttons, 5 strip buttons and the PR links.
    expect(count(html, 'aria-label="Open Worker')).toBe(2);
    expect(count(html, "data-strip")).toBe(5);
    expect(count(html, "<a ")).toBeGreaterThanOrEqual(3);
    expect(nestedInButton(html)).toEqual([]);
    expect(nestedInButton(nestQuick())).toEqual([]);
    // The walk itself finds a nested one.
    expect(nestedInButton("<button><a href=\"x\">x</a></button>")).toHaveLength(1);
  });
  it("labels: the worker button and the strip button", () => {
    const html = nestFull();
    expect(html).toContain('aria-label="Open Worker A, running"');
    expect(html).toContain('aria-label="Open Worker B, stopped at a limit"');
    expect(html).toContain('aria-label="Open ticket Plan it, Your turn"');
    expect(html).toContain('aria-label="Open ticket Ship it, Approved"');
    expect(html).toContain('aria-label="Open ticket Lead question, Your turn"');
    expect(html).toMatch(/aria-label="Open ticket Wait a bit, Snoozed until (\w{3} )?\d\d:\d\d"/);
    // An answered strip with no word says "Answered".
    expect(html).toContain('aria-label="Open ticket &lt;b&gt;x&lt;/b&gt;, Answered"');
    for (const k of ["turn", "snoozed", "answered"]) expect(html).toContain(`data-kind="${k}"`);
    expect(count(html, "data-strip")).toBe(5);
  });
  it("a held worker: the word has the held class; a worker line is its plain dot with the state word, its label, its word (no avatar)", () => {
    const html = nestFull();
    expect(html).toMatch(new RegExp(`<span class="[^"]*\\b${s.held}\\b[^"]*">stopped at a limit</span>`));
    expect(html).not.toMatch(new RegExp(`<span class="[^"]*\\b${s.held}\\b[^"]*">running</span>`));
    // The dot says the state word (the sidebar's StatusDot), then the label and the word.
    expect(html).toMatch(new RegExp(`<button type="button" class="${s.wBtn}" aria-label="Open [^"]*, running"><span class="[^"]*dotw[^"]*" role="img" title="running" aria-label="running"><i class="[^"]*"></i></span><span class="${s.wText}"><span class="${s.wLabel}">`));
    for (const id of ["agent-1", "agent-2"]) expect(html).toContain(`data-worker="${id}"`);
    expect(html).not.toContain("data-worker-robot");
    expect(html).not.toContain("data-size");
    expect(html).not.toContain("<svg width=\"12\"");
  });
  it("PR marks: #7 open as a link, #9 alone as text for unknown; a non-GitHub url is plain text", () => {
    const html = nestFull();
    expect(html).toMatch(new RegExp(`<a[^>]*href="${GH(7)}" target="_blank" rel="noopener noreferrer"[^>]*>(?:(?!</a>).)*Pull request #7(?:(?!</a>).)*>open</span></a>`));
    expect(html).toMatch(new RegExp(`<a[^>]*href="${GH(5)}" target="_blank" rel="noopener noreferrer"[^>]*>#5 open</a>`));
    expect(html).toMatch(new RegExp(`<a[^>]*href="${GH(9)}"[^>]*>#9</a>`));
    expect(html).not.toContain("gitlab.com");
    expect(html).toMatch(new RegExp(`<span class="${s.prLine}">(?:(?!</span></span>).)*<span class="${s.prText}">Pull request</span><span class="${s.prMark}">merged</span></span>`));
    expect(prMarkText({ url: GH(7), number: 7, state: "open" })).toBe("#7 open");
    expect(prMarkText({ url: GH(7), number: 7, state: "merged" })).toBe("#7 merged");
    expect(prMarkText({ url: GH(7), number: 7, state: "closed" })).toBe("#7 closed");
    expect(prMarkText({ url: GH(9), number: 9, state: "unknown" })).toBe("#9");
    expect(prMarkText({ url: "x", number: null, state: "open" })).toBe("open");
    expect(prMarkText({ url: "x", number: null, state: "unknown" })).toBe("");
  });
  it("a worker PR that is not a GitHub url is a span, not a link", () => {
    const row = nested("k3");
    row.nest!.workers[0].pr = { url: "https://example.com/pr/5", number: null, state: "closed" };
    const html = renderToStaticMarkup(createElement(WorkList, { view: { ...nestView, work: [row] }, refusal: null, actions }));
    expect(html).not.toContain("example.com");
    expect(html).toMatch(new RegExp(`<span class="${s.prMark}">closed</span>`));
  });
  it("titles are escaped", () => {
    const row = nested("k4");
    row.nest!.workers[0].label = "<i>w</i>";
    const html = renderToStaticMarkup(createElement(WorkList, { view: { ...nestView, work: [row] }, refusal: null, actions }));
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;i&gt;w&lt;/i&gt;");
    expect(html).not.toContain("<i>w</i>");
  });
  it("quick mode keeps the nest", () => {
    const q = nestQuick(), f = nestFull();
    expect(workerIds(q)).toEqual(workerIds(f));
    expect(workerIds(q)).toEqual(["agent-1", "agent-2"]);
    expect(count(q, "data-strip")).toBe(count(f, "data-strip"));
    expect(q).toContain("Pull request #7");
  });
  it("item dot: data-nest runs/held/quiet on work rows", () => {
    const v: WorkView = { ...nestView, waits: [mk("w9", "waits", { nest: { state: "held", own: [], workers: [], prs: [] } })], work: [nested("r1", "runs"), nested("h1", "held"), nested("q1", "quiet")], next: [mk("n9", "next")] };
    const html = renderToStaticMarkup(createElement(WorkList, { view: v, refusal: null, actions }));
    for (const st of ["runs", "held", "quiet"]) expect(html).toContain(`data-g="work" data-nest="${st}"`);
    expect(html).not.toMatch(/data-g="waits" data-nest/);
    expect(html).not.toMatch(/data-g="next" data-nest/);
    expect(renderToStaticMarkup(createElement(RowMark, { group: "work", dropped: false, nest: "held" }))).toContain('data-nest="held"');
  });
  it("an empty nest shows nothing; only a shown nest marks the row (menu at the top)", () => {
    const empty = mk("e1", "work", { nest: { state: "quiet", own: [], workers: [], prs: [] } });
    const html = renderToStaticMarkup(createElement(WorkList, { view: { ...nestView, work: [empty, nested("k3")] }, refusal: null, actions }));
    const row = (id: string) => html.match(new RegExp(`<div[^>]*data-work-row="${id}"[^>]*>`))?.[0] ?? "";
    expect(row("e1")).not.toContain("data-nested");
    expect(row("k3")).toContain('data-nested=""');
    expect(count(html, `class="${s.nest}"`)).toBe(1);
  });
  // The pick button (title + line) of one row.
  const pickOf = (html: string, id: string): string => {
    const at = html.indexOf(`data-work-row="${id}"`);
    expect(at, id).toBeGreaterThan(-1);
    return /<button[^>]*>(?:(?!<\/button>).)*<\/button>/.exec(html.slice(at))?.[0] ?? "";
  };
  it("a shown nest: the line is the lead's note, not the ticket or worker fact", () => {
    const k4 = nested("k4");
    const row = { ...k4, line: "Ticket “Lead question” · asked today", note: "Waits on the pick of a name" };
    const pick = pickOf(renderToStaticMarkup(createElement(WorkList, { view: { ...nestView, work: [row] }, refusal: null, actions })), "k4");
    expect(pick).toContain("Waits on the pick of a name");
    expect(pick).not.toContain("Lead question");
    expect(pick).not.toContain("asked today");
  });
  it("a shown nest with no note: no line; the late word stays alone", () => {
    const row = { ...nested("k5"), line: "1 worker at work · no pull request yet" };
    const html = renderToStaticMarkup(createElement(WorkList, { view: { ...nestView, work: [row, { ...nested("k6"), line: "x", lateDays: 2 }] }, refusal: null, actions }));
    const k5 = pickOf(html, "k5");
    expect(k5).not.toContain("worker at work");
    expect(k5).not.toContain(`class="${s.line}"`);
    const k6 = pickOf(html, "k6");
    expect(k6).toContain(`<span class="${s.line}"><span class="${s.late}">no step for 2 days</span></span>`);
  });
  it("a row with no nest keeps its line", () => {
    expect(pickOf(full(), "k1")).toContain(`<span class="${s.line}">line k1</span>`);
  });
  it("an empty nest with a link keeps the tap list", () => {
    const empty = mk("e2", "work", { nest: { state: "quiet", own: [], workers: [], prs: [] } });
    const pick = pickOf(renderToStaticMarkup(createElement(WorkList, { view: { ...nestView, work: [empty] }, refusal: null, actions })), "e2");
    expect(pick).toContain('aria-expanded="false"');
    expect(pick).toContain("line e2");
  });
  it("css: wrap and tokens", () => {
    const css = readFileSync(new URL("./WorkList.module.css", import.meta.url), "utf8");
    const rule = (sel: string) => css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.[\]"=]/g, "\\$&")} \\{[^}]*\\}`))?.[0] ?? "";
    expect(rule(".wLabel")).toContain("overflow-wrap: anywhere");
    expect(rule(".prMark")).toContain("flex: none");
    for (const sel of [".stripTitle", ".pill"]) {
      const r = rule(sel);
      for (const d of ["text-overflow: ellipsis", "overflow: hidden", "white-space: nowrap", "min-width: 0"]) expect(r, `${sel} ${d}`).toContain(d);
    }
    expect(rule(".pill")).toContain("flex: none"); // the title gives way, not the pill
    // Strips and a hand-linked PR's text sit under the worker's label: dot 16 + gap 10.
    expect(rule(".strip")).toContain("margin-left: 26px");
    expect(rule(".prIcon")).toContain("width: 16px");
    expect(rule(".prLine")).toContain("gap: 10px");
    expect(rule(".wBtn")).toContain("gap: 10px");
    expect(rule(".row[data-nested] .menuWrap")).toContain("align-self: flex-start");
    expect(rule(".dot[data-g=\"next\"]")).toMatch(/box-shadow: inset 0 0 0 1\.5px var\(--idle\)/);
    expect(rule(".dot[data-g=\"next\"]")).not.toContain("background");
    expect(rule(".dot[data-g=\"work\"][data-nest=\"runs\"]")).toContain("box-shadow: 0 0 0 3px color-mix(in srgb, var(--run) 28%, transparent)");
    expect(rule(".dot[data-g=\"work\"][data-nest=\"held\"]")).toContain("background: var(--warn)");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\b(animation|transition)\b/);
    expect(css).not.toContain("data-worker-robot");
  });
});
