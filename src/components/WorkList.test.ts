// src/components/WorkList.test.ts — the work list of a lead as cards: the order (waits cards, work
// cards, then the closed stacks "To sort", "Later", "Done this week", "Not work"); a closed card is
// its title and line 2 only; the ticket line is a sibling of the title button and opens the ticket,
// never the card; an open card shows each fact one time, in a fixed order; the panel and the Work
// tab; a dropped item has a grey dash; "Make it an item" opens an empty field; no button in a button;
// agents' texts are escaped; the CSS uses tokens only.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Nest, NestWorker, NotWorkRow, SortRow, Strip, WorkRow, WorkView } from "../../server/chief/work/types";
import { cardFace } from "../lib/workRow";
import { DoneMark, ItemRow, keepOpen, NotWorkEntry, StateDot, WorkList } from "./WorkList";
import s from "./WorkList.module.css";
import wa from "./WorkAll.module.css";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const count = (html: string, t: string) => html.split(t).length - 1;
// The visible text parts of markup: the tags out (React's text separators too), blank parts out.
const visible = (html: string): string[] =>
  html.replace(/<!--.*?-->/g, "").replace(/<[^>]*>/g, "\u0000").split("\u0000").map((t) => t.trim()).filter(Boolean);

const row: NotWorkRow = { ticket: "q1a2b3c4d", title: "Rename the export folder", line: "not work", at: 1 };
const entry = (making: boolean) => renderToStaticMarkup(createElement(NotWorkEntry, {
  row, making, onMake: () => {}, onCancel: () => {}, onSubmit: async () => ({ ok: true as const }),
}));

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

describe("StateDot and DoneMark", () => {
  it("a dot has a name for a screen reader; a dot with no state is an empty, hidden box", () => {
    const names = { turn: "Waits for you", snoozed: "Snoozed", runs: "Runs", held: "Held", idle: "Idle", error: "Error", done: "Done" } as const;
    for (const [dot, name] of Object.entries(names)) {
      const html = renderToStaticMarkup(createElement(StateDot, { dot: dot as keyof typeof names }));
      expect(html).toBe(`<span class="${s.dot}" data-dot="${dot}" role="img" aria-label="${name}"></span>`);
    }
    const none = renderToStaticMarkup(createElement(StateDot, { dot: null }));
    expect(none).toBe(`<span class="${s.dot}" aria-hidden="true"></span>`);
  });
  it("a done item: the check; a dropped item: the grey dash", () => {
    const done = renderToStaticMarkup(createElement(DoneMark, { dropped: false }));
    const dropped = renderToStaticMarkup(createElement(DoneMark, { dropped: true }));
    expect(done).not.toContain("data-dropped");
    expect(done).toContain('d="m3.5 8.5 3 3 6-7"');
    expect(dropped).toContain("data-dropped");
    expect(dropped).not.toContain('d="m3.5 8.5 3 3 6-7"');
    expect(dropped).toContain('d="M4.5 8h7"');
  });
});

// ---- fixtures: a made-up shop ----
const DAY = 86_400_000;
const T0 = Date.now();
let seq = 0;
const strip = (o: Partial<Strip> & { title: string }): Strip => ({ id: `q${++seq}`, kind: "turn", at: T0, ...o });
const worker = (o: Partial<NestWorker> & { label: string }): NestWorker =>
  ({ id: `agent-${++seq}`, open: true, dot: "run", word: "running", held: false, tickets: [], ...o });
const nest = (o: Partial<Nest> = {}): Nest => ({ state: "quiet", own: [], workers: [], prs: [], ...o });
const item = (id: string, group: WorkRow["group"], title: string, o: Partial<WorkRow> = {}): WorkRow => ({
  id, title, origin: "lead", group, stage: group === "waits" || group === "sort" ? "you" : group === "work" ? "build" : group, stepAt: 0, order: 1, line: `line of ${id}`, facts: "", lateDays: 0,
  links: { tickets: [], agents: [], prs: [] }, openWorkers: 0, ...o,
});
const GH = (n: number) => `https://github.com/o/r/pull/${n}`;

// Waits: w1 has a ticket that waits (2 days); w2 has only a snoozed ticket.
const w1 = item("w1", "waits", "Label printer set-up", { nest: nest({ own: [strip({ id: "q-paper", title: "Pick the paper size", at: T0 - 2 * DAY })] }) });
const w2 = item("w2", "waits", "Shop front sign", { nest: nest({ own: [strip({ id: "q-sign", title: "Approve the sign text", kind: "snoozed", until: T0 + 3 * 3600_000 })] }) });
// In work: k1 has a nest (a worker that runs, a worker whose word is "your turn", a pull request)
// and a note; k2 has no nest, no link and no note.
const k1 = item("k1", "work", "Stock count for May", {
  note: "Count the back room first",
  nest: nest({
    state: "runs",
    workers: [worker({ id: "agent-c", label: "Counter" }), worker({ id: "agent-h", label: "Helper", dot: "turn", word: "your turn" })],
    prs: [{ url: GH(7), number: 7, state: "open" }],
  }),
});
const k2 = item("k2", "work", "Sweep the floor");
// k3: late, held, three open workers (held, error, idle) and a closed one.
const k3 = item("k3", "work", "Repaint the till", {
  lateDays: 4, note: "Grey, not white",
  nest: nest({
    state: "held",
    workers: [
      worker({ id: "agent-p", label: "Painter", held: true }), worker({ id: "agent-f", label: "Fixer", dot: "err" }),
      worker({ id: "agent-s", label: "Sander", dot: "idle" }), worker({ id: "agent-o", label: "Old helper", open: false, dot: "ok" }),
    ],
    prs: [{ url: GH(412), number: 412, state: "open" }],
  }),
});
const nexts = (n: number) => Array.from({ length: n }, (_, i) => item(`n${i + 1}`, "next", `Order more tape ${i + 1}`));
const sorts: SortRow[] = [
  { ticket: "q5", title: "Choose the box colour", line: "You picked Blue on 28 Nov", answeredAt: 1, lateDays: 0 },
  { ticket: "q6", title: "Price for the gift card", line: "You answered on 27 Nov", answeredAt: 2, lateDays: 2 },
];
const fixture: WorkView = {
  area: "a1", count: 8,
  waits: [w1, w2], sort: sorts, work: [k1, k2], next: nexts(2),
  done: [item("d1", "done", "Clean the shelf", { line: "Done: shelf is clean" })],
  notWork: [{ ticket: "q7", title: "Lunch order", line: "not work", at: 1 }], goalDone: {},
};
const EMPTY: WorkView = { area: "a1", count: 0, waits: [], sort: [], work: [], next: [], done: [], notWork: [], goalDone: {} };
const actions = { area: "a1", openAgent: () => {}, openTicket: () => {} };
const full = (v: WorkView = fixture) => renderToStaticMarkup(createElement(WorkList, { view: v, refusal: null, actions }));
const quick = (v: WorkView = fixture) => renderToStaticMarkup(createElement(WorkList, { view: v, refusal: null, actions, quick: { onOpenFull: () => {} } }));

// The markup of one item: from its tag to the next item, stack or foot (or the end).
const rowHtml = (html: string, id: string): string => {
  const at = html.indexOf(`data-work-row="${id}"`);
  expect(at, id).toBeGreaterThan(-1);
  const ends = ['data-work-row="', "data-stack=", `class="${s.foot}"`, "data-add-form"]
    .map((m) => html.indexOf(m, at + 1)).filter((i) => i > -1).map((i) => html.lastIndexOf("<", i));
  return html.slice(html.lastIndexOf("<", at), ends.length ? Math.min(...ends) : undefined);
};
const rowIds = (html: string, g?: string) =>
  [...html.matchAll(/data-work-row="([^"]+)" data-work-group="([^"]+)"/g)].filter((m) => !g || m[2] === g).map((m) => m[1]);

// The visible parts of line 2, from cardFace: what a closed card may show after its title.
const faceParts = (r: WorkRow): string[] => {
  const f = cardFace(r, T0);
  switch (f.kind) {
    case "ticket": case "snoozed": case "line": return [f.text];
    case "workers": return [...f.workers.map((w) => w.label), ...(f.more > 0 ? [`+${f.more}`] : []), ...(f.pr !== null ? [`#${f.pr}`] : [])];
    case "none": return [];
  }
};

// The <a> and <button> tags that open while a <button> is open (none = no button in a button).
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

// A walk of an element tree by props.children. The list's own parts with no hook are run as
// functions on the way (so a closed stack has no rows, as on the page); the field (hooks) is not.
type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
const isEl = (x: unknown): x is El => !!x && typeof x === "object" && "props" in x;
const PURE = new Set(["ItemRow", "Stack", "Face", "StateDot", "DoneMark", "NotWorkEntry", "Line"]);
function find(node: unknown, pred: (e: El) => boolean): El | null {
  if (Array.isArray(node)) {
    for (const n of node) { const f = find(n, pred); if (f) return f; }
    return null;
  }
  if (!isEl(node)) return null;
  if (pred(node)) return node;
  if (typeof node.type === "function" && PURE.has(node.type.name)) return find((node.type as (p: unknown) => unknown)(node.props), pred);
  return find(node.props.children, pred);
}
function findAll(node: unknown, pred: (e: El) => boolean, out: El[] = []): El[] {
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out; }
  if (!isEl(node)) return out;
  if (pred(node)) { out.push(node); return out; }
  if (typeof node.type === "function" && PURE.has(node.type.name)) return findAll((node.type as (p: unknown) => unknown)(node.props), pred, out);
  return findAll(node.props.children, pred, out);
}
const has = (k: string) => (e: El) => e.props[k] !== undefined;
const isRow = (id: string) => (e: El) => e.type === ItemRow && (e.props.row as WorkRow).id === id;
const press = (e: El | null) => { expect(e).not.toBeNull(); (e!.props.onClick as () => void)(); };

type RowProps = Parameters<typeof ItemRow>[0];
const props = (r: WorkRow, o: Partial<RowProps> = {}): RowProps => ({
  row: r, group: r.group, now: T0, opened: false, answeredOpen: false, quick: true, dragging: false, error: null,
  onToggle: vi.fn(), onAnswered: vi.fn(), openTicket: vi.fn(), openAgent: vi.fn(), acts: [], ...o,
});
const rowMarkup = (p: RowProps) => renderToStaticMarkup(ItemRow(p));

// No DOM here: a small hook host runs a component as a function, with its state kept by call order
// (as React does). A test calls an onClick of the tree, then runs the component again.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function hookHost(run: () => unknown): () => unknown {
  const slots: unknown[] = [];
  return () => {
    let i = 0;
    const H = {
      useState: (init: unknown) => {
        const k = i++;
        if (!(k in slots)) slots[k] = init;
        return [slots[k], (v: unknown) => { slots[k] = typeof v === "function" ? (v as (x: unknown) => unknown)(slots[k]) : v; }];
      },
      useRef: (v: unknown) => { const k = i++; if (!(k in slots)) slots[k] = { current: v }; return slots[k]; },
      useEffect: () => { i++; },
    };
    const prev = internals.H;
    internals.H = H;
    try { return run(); } finally { internals.H = prev; }
  };
}
// The list in a hook host: `run` gives the tree, `html` its markup (rendered after the host ends).
const host = (v: WorkView = fixture, inPanel = false) => {
  const acts = { area: "a1", openAgent: vi.fn(), openTicket: vi.fn() };
  const run = hookHost(() => WorkList({ view: v, refusal: null, actions: acts, quick: inPanel ? { onOpenFull: vi.fn() } : undefined }));
  return { acts, run, html: () => renderToStaticMarkup(run() as React.ReactElement) };
};

// A card with each part of the open card: note, a ticket that waits, two workers (one with a pull
// request), a hand-linked pull request and one that is not on GitHub, two answered tickets.
const fullRow = (): WorkRow => item("k9", "work", "Window display", {
  note: "Use the spring colours",
  nest: nest({
    state: "runs",
    own: [strip({ id: "q-ask", title: "Which shelf goes first?", at: T0 - DAY })],
    workers: [
      worker({ id: "agent-1", label: "Painter", pr: { url: GH(5), number: 5, state: "open" }, tickets: [strip({ id: "q-a1", title: "Pick a blue", kind: "answered", word: "Approved" })] }),
      worker({ id: "agent-2", label: "Helper", dot: "turn", word: "your turn", tickets: [strip({ id: "q-a2", title: "Buy more hooks", kind: "answered" })] }),
    ],
    prs: [{ url: GH(9), number: 9, state: "unknown" }, { url: "https://example.com/pr/3", number: null, state: "closed" }],
  }),
});
const tabActs = [
  { key: "change", label: "Change", onSelect: () => {} },
  { key: "top", label: "Move to top", onSelect: () => {} },
  { key: "drop", label: "Drop", onSelect: () => {} },
];
const STATE_WORDS = /\b(Runs|Held|Idle|Error|Waits for you|running|your turn)\b/;

describe("WorkList order and stacks", () => {
  it("the order: waits cards, work cards, To sort, Later, Done this week, Not work (tab), then the foot", () => {
    const at = (html: string, t: string) => { const i = html.indexOf(t); expect(i, t).toBeGreaterThan(-1); return i; };
    const tab = full();
    const tabOrder = ['data-work-row="w1"', 'data-work-row="w2"', 'data-work-row="k1"', 'data-work-row="k2"',
      'data-stack="sort"', 'data-stack="later"', 'data-stack="done"', 'data-stack="notwork"', `class="${s.foot}"`].map((t) => at(tab, t));
    expect([...tabOrder].sort((a, b) => a - b)).toEqual(tabOrder);
    expect(rowIds(tab, "waits")).toEqual(["w1", "w2"]);
    expect(rowIds(tab, "work")).toEqual(["k1", "k2"]);
    const panel = quick();
    const panelOrder = ['data-work-row="w1"', 'data-work-row="k2"', 'data-stack="sort"', 'data-stack="later"', 'data-stack="done"', ">Add an item<", ">Full list<"]
      .map((t) => at(panel, t));
    expect([...panelOrder].sort((a, b) => a - b)).toEqual(panelOrder);
    expect(panel).not.toContain('data-stack="notwork"');
    expect(panel).not.toContain("Not work");
    expect(tab).not.toContain("Full list");
    // Waits and work items are cards; no group head, no wait words, no "N more" fold.
    for (const html of [tab, panel, quick({ ...fixture, next: nexts(8) })]) {
      for (const id of ["w1", "w2", "k1", "k2"]) expect(rowHtml(html, id), id).toMatch(new RegExp(`^<div class="${s.card}"[^>]*data-card=""`));
      expect(html).not.toContain("<h3");
      expect(html).not.toContain("data-wait");
      expect(visible(html).join("\n")).not.toMatch(/waits? for you/i);
      expect(visible(html).join("\n")).not.toMatch(/^\d+ more$|In work|^Next$/m);
    }
  });

  it("each stack: a head button with its label and count; all stacks start closed", () => {
    const tab = full();
    const head = (mark: string, label: string, n: number) =>
      new RegExp(`<button type="button" class="${s.stackHead}" ${mark}="" aria-expanded="false"[^>]*><span class="${wa.mk}"[^>]*>(?:(?!</button>).)*?</span><span class="${s.stackLabel}">${label}</span><span class="${s.count}">${n}</span>`);
    expect(tab).toMatch(head("data-sort-fold", "To sort", 2));
    expect(tab).toMatch(head("data-next-fold", "Later", 2));
    expect(tab).toMatch(head("data-done-fold", "Done this week", 1));
    expect(tab).toMatch(head("data-notwork-fold", "Not work", 1));
    expect(quick({ ...fixture, next: nexts(27) })).toMatch(head("data-next-fold", "Later", 27));
    // The mark before each label is the Work page's: "Later" has the mark of its "Next", "Done" its check.
    const mark = (fold: string) => new RegExp(`${fold}="" [^>]*><span class="${wa.mk}"( data-tone="([^"]+)")?`).exec(tab)?.[2];
    expect(mark("data-sort-fold")).toBe("ink2");
    expect(mark("data-next-fold")).toBe("ink2");
    expect(mark("data-done-fold")).toBe("ok");
    expect(mark("data-notwork-fold")).toBe("ink2");
    // Closed: no row of a stack.
    expect(tab).not.toContain('aria-expanded="true"');
    for (const t of ["data-sort-ticket", 'data-work-row="n1"', 'data-work-row="d1"', "Lunch order", "Choose the box colour"]) expect(tab, t).not.toContain(t);
    // A stack with no row is not there.
    const bare = full({ ...EMPTY, waits: [w1], work: [k1] });
    expect(bare).not.toContain("data-stack");
    expect(full({ ...fixture, sort: [], done: [] })).not.toMatch(/data-stack="(sort|done)"/);
  });

  it("the Later stack with no card above it: open before a press; a press closes it and it stays closed", () => {
    const h = host({ ...fixture, waits: [], work: [], next: nexts(3) });
    expect(find(h.run(), has("data-next-fold"))!.props["aria-expanded"]).toBe(true);
    expect(rowIds(h.html(), "next")).toEqual(["n1", "n2", "n3"]);
    press(find(h.run(), has("data-next-fold")));
    expect(find(h.run(), has("data-next-fold"))!.props["aria-expanded"]).toBe(false);
    expect(rowIds(h.html(), "next")).toEqual([]);
  });

  it("the Later stack: a press opens it; one row for each next item (all of them), with the grip; a press on a row opens it in place", () => {
    const h = host({ ...fixture, next: nexts(8) });
    press(find(h.run(), has("data-next-fold")));
    expect(find(h.run(), has("data-next-fold"))!.props["aria-expanded"]).toBe(true);
    const html = h.html();
    expect(html).toMatch(/<section class="[^"]*" data-stack="later" data-open="">/);
    expect(rowIds(html, "next")).toEqual(["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"]);
    for (const id of rowIds(html, "next")) {
      const r = rowHtml(html, id);
      expect(r, id).toMatch(new RegExp(`^<div class="${s.srow}"`));
      expect(r, id).not.toContain("data-card");
      expect(count(r, 'title="Drag to reorder"'), id).toBe(1);
      expect(visible(r), id).toEqual([`Order more tape ${id.slice(1)}`]);
    }
    press(find(find(h.run(), isRow("n3")), has("data-pick")));
    const open = rowHtml(h.html(), "n3");
    expect(open).toContain("data-open-part");
    expect(open).toMatch(/data-note="">line of n3</);
    expect(open).toMatch(/data-acts=""(?:(?!<\/div>).)*>Change<(?:(?!<\/div>).)*>Move to top<(?:(?!<\/div>).)*>Drop</);
    // A second press on the head closes the stack.
    press(find(h.run(), has("data-next-fold")));
    expect(h.html()).not.toContain('data-work-row="n1"');
  });

  it("the Done stack, open: a done row has the check, no grip, the act 'Bring back', and it can open", () => {
    const h = host();
    expect(find(h.run(), isRow("d1"))).toBeNull();
    press(find(h.run(), has("data-done-fold")));
    const d1 = find(h.run(), isRow("d1"));
    expect(d1).not.toBeNull();
    const p = d1!.props as RowProps;
    expect(p.quick).toBe(false);
    expect(p.onGripDown).toBeUndefined();
    expect(p.acts.map((a) => a.label)).toEqual(["Bring back"]);
    const closed = rowMarkup(p);
    expect(closed).not.toContain("Drag to reorder");
    expect(closed).toContain('d="m3.5 8.5 3 3 6-7"');
    expect(closed).toMatch(/<button[^>]*data-pick=""[^>]*aria-expanded="false"/);
    expect(rowMarkup({ ...p, opened: true })).toMatch(/data-acts=""(?:(?!<\/div>).)*>Bring back</);
    const dropped = rowMarkup({ ...p, row: { ...p.row, dropped: true } });
    expect(dropped).toContain("data-dropped");
  });

  it("the To sort stack: each row is one button (title, line, late word, no dot); a press opens the ticket", () => {
    const h = host();
    press(find(h.run(), has("data-sort-fold")));
    const html = h.html();
    const sortBtn = /<button[^>]*data-sort-ticket="q6"[^>]*>(?:(?!<\/button>).)*<\/button>/.exec(html)?.[0] ?? "";
    expect(sortBtn).toContain(">Price for the gift card<");
    expect(sortBtn).not.toContain("Ticket “");
    expect(sortBtn).toContain("You answered on 27 Nov");
    expect(sortBtn).toContain(`<span class="${s.late}">not sorted for 2 days</span>`);
    expect(sortBtn).not.toContain("aria-expanded");
    expect(sortBtn).not.toContain("data-dot");
    expect(count(html, "data-sort-ticket")).toBe(2);
    press(find(h.run(), (e) => e.props["data-sort-ticket"] === "q6"));
    expect(h.acts.openTicket).toHaveBeenCalledWith("q6");
  });

  it("the Not work stack (Work tab only): today's entry", () => {
    const h = host();
    press(find(h.run(), has("data-notwork-fold")));
    const html = h.html();
    expect(html).toContain("Ticket “Lunch order”");
    expect(html).toContain(">Make it an item<");
    expect(host(fixture, true).html()).not.toContain("data-notwork-fold");
  });

  it("the panel and the Work tab both have the actions and the grip; only the panel has Full list", () => {
    for (const html of [full(), quick()]) {
      expect(count(html, 'title="Drag to reorder"')).toBe(4);
      for (const id of ["w1", "w2", "k1", "k2"]) expect(rowHtml(html, id), id).toMatch(/<button[^>]*data-pick=""[^>]*aria-expanded="false"/);
    }
    const h = host(fixture, true);
    (find(h.run(), isRow("k2"))!.props.onToggle as () => void)();
    const k = rowHtml(h.html(), "k2");
    expect(k).toMatch(/data-acts=""(?:(?!<\/div>).)*>Change<(?:(?!<\/div>).)*>Move to top<(?:(?!<\/div>).)*>Drop</);
    const onOpenFull = vi.fn();
    const tree = hookHost(() => WorkList({ view: fixture, refusal: null, actions, quick: { onOpenFull } }))();
    press(find(tree, (e) => e.props.children === "Full list"));
    expect(onOpenFull).toHaveBeenCalledTimes(1);
  });

  it("Change: the form takes the place of the card's content, on the same surface", () => {
    const h = host();
    (find(h.run(), isRow("k1"))!.props.onToggle as () => void)();
    press(find(h.run(), (e) => e.type === "button" && e.props.children === "Change"));
    const html = h.html();
    expect(html).toMatch(new RegExp(`<div class="${s.card}" data-work-row="k1" data-work-group="work" data-edit="">`));
    const k = rowHtml(html, "k1");
    expect(k).toMatch(/<input[^>]*value="Stock count for May"/);
    expect(k).not.toContain("data-pick");
  });

  it("Add an item: the form opens in a card; the foot keeps Full list in the panel", () => {
    const h = host(fixture, true);
    press(find(h.run(), (e) => e.type === "button" && Array.isArray(e.props.children) && (e.props.children as unknown[]).includes("Add an item")));
    const html = h.html();
    expect(html).toMatch(new RegExp(`<div class="${s.card}" data-add-form="">(?:(?!</form>).)*<input`));
    expect(html).not.toContain(">Add an item<");
    expect(html).toContain(">Full list<");
  });
});

describe("WorkList kind pill", () => {
  it("a card with a kind: the Work page's pill after the title, in the title button; a card with none: no pill", () => {
    const html = full({ ...EMPTY, work: [item("k7", "work", "Fix the till", { kind: "bug" }), item("k8", "work", "Sweep the floor")] });
    expect(html).toMatch(new RegExp(`<b class="${s.title}">Fix the till</b><span class="${wa.kd}" data-kind="bug">Bug</span>`));
    expect(html).toMatch(new RegExp(`<b class="${s.title}">Sweep the floor</b></button>`));
  });
  it("a dropped row: its pill goes muted, as the rest of the row", () => {
    const css = readFileSync(new URL("./WorkList.module.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.srow\[data-dropped\] \.pick > :is\(\[data-kind\], \[data-kc\]\) \{ color: var\(--ink-2\); background: var\(--bg-2\); \}/);
  });
  it("an added kind: its name and colour slot from the view; a gone added kind: no pill", () => {
    const kinds = [{ id: "k2", name: "Sales", color: 3, madeAt: 1 }];
    const html = full({ ...EMPTY, kinds, work: [item("k7", "work", "Call a buyer", { kind: "k2" }), item("k8", "work", "Old kind", { kind: "k5" })] });
    expect(html).toMatch(new RegExp(`<b class="${s.title}">Call a buyer</b><span class="${wa.kd}" data-kc="3" title="Sales">Sales</span>`));
    expect(html).toMatch(new RegExp(`<b class="${s.title}">Old kind</b><span></span></button>`));
  });
});

describe("WorkList closed card", () => {
  const cards = [w1, w2, k1, k2, k3];
  const list = { ...fixture, work: [k1, k2, k3] };

  it("a closed card shows only its title and line 2", () => {
    for (const html of [full(list), quick(list)]) {
      for (const r of cards) {
        const c = rowHtml(html, r.id);
        expect(visible(c), r.id).toEqual([r.title, ...faceParts(r)]);
        expect(c, r.id).not.toContain("data-open-part");
        expect(c, r.id).not.toContain("data-line");
        expect(visible(c).join(" "), r.id).not.toMatch(/no step for/i);
        expect(visible(c).join(" "), r.id).not.toMatch(STATE_WORDS);
      }
      // A work card names a pull request by its number only.
      for (const id of ["k1", "k2", "k3"]) expect(visible(rowHtml(html, id)).join(" "), id).not.toMatch(/pull request/i);
    }
  });

  it("line 2 by kind: ticket, snoozed, workers with dots and #N, the server line", () => {
    const html = full(list);
    const go = rowHtml(html, "w1");
    expect(go).toContain('data-face="ticket"');
    expect(go).toContain(">Pick the paper size<");
    expect(go).not.toContain("2 days");
    const snz = rowHtml(html, "w2");
    expect(snz).toMatch(/data-face="snoozed"><span[^>]*data-dot="snoozed"[^>]*><\/span><span[^>]*>Snoozed until /);
    const k = rowHtml(html, "k1");
    expect(k).toMatch(/data-face="workers">/);
    expect(k).toMatch(/data-dot="runs"[^>]*><\/span><span[^>]*>Counter</);
    expect(k).toMatch(/data-dot="idle"[^>]*><\/span><span[^>]*>Helper</);
    expect(k).toContain(`<span class="${s.pr}">#7</span>`);
    const k3h = rowHtml(html, "k3");
    expect(k3h).toMatch(/data-dot="held"[^>]*><\/span><span[^>]*>Painter</);
    expect(k3h).toMatch(/data-dot="error"[^>]*><\/span><span[^>]*>Fixer</);
    expect(k3h).not.toContain("Sander");
    expect(k3h).not.toContain("Old helper");
    expect(visible(k3h)).toEqual(["Repaint the till", "Painter", "Fixer", "+1", "#412"]);
    const line = rowHtml(html, "k2");
    expect(line).toMatch(/data-face="line"><span[^>]*data-dot="idle"[^>]*><\/span><span[^>]*>line of k2</);
    // Five open workers: two names, then +3. An empty line: no line 2.
    const five = item("k5", "work", "Big clean", { nest: nest({ state: "runs", workers: ["A", "B", "C", "D", "E"].map((l) => worker({ label: `Cleaner ${l}` })) }) });
    expect(visible(rowMarkup(props(five)))).toEqual(["Big clean", "Cleaner A", "Cleaner B", "+3"]);
    const blank = item("k6", "work", "Quiet item", { line: "" });
    expect(visible(rowMarkup(props(blank, { acts: tabActs })))).toEqual(["Quiet item"]);
    expect(rowMarkup(props(blank, { acts: tabActs }))).not.toContain("data-face");
  });

  it("the ticket line: a sibling button after the title button, named by its visible line", () => {
    for (const html of [full(), quick()]) {
      const r = rowHtml(html, "w1");
      expect(r).toMatch(/<button[^>]*data-pick[^>]*>(?:(?!<\/button>).)*<\/button><span[^>]*title="Drag to reorder"[^>]*>(?:(?!<button).)*<button[^>]*data-go-ticket="q-paper"/);
      expect(/<button[^>]*data-pick[^>]*>(?:(?!<\/button>).)*<\/button>/.exec(r)?.[0]).not.toContain("Pick the paper size");
      expect(r).toContain('aria-label="Pick the paper size: open the ticket"');
      expect(nestedInButton(html)).toEqual([]);
    }
    expect(count(full(), "data-go-ticket")).toBe(1);
    // A pull request ticket: the visible line is not the ticket's title; the name starts with that line.
    const pr = item("w4", "waits", "Shelf labels", { nest: nest({ own: [strip({ id: "q-pr", title: "Merge the label change", prNumber: 7, at: T0 - DAY })] }) });
    const seen = "Pull request #7 waits for your merge";
    expect(rowMarkup(props(pr))).toContain(`>${seen}<`);
    expect(find(ItemRow(props(pr)), has("data-go-ticket"))?.props["aria-label"]).toBe(`${seen}: open the ticket`);
    // More tickets that wait: " · N more" on the same line.
    const two = item("w5", "waits", "Two asks", { nest: nest({ own: [strip({ id: "q-x", title: "First ask", at: T0 - DAY }), strip({ id: "q-y", title: "Second ask" })] }) });
    expect(rowMarkup(props(two))).toContain(">First ask · 1 more<");
  });

  it("a press on the ticket line opens the ticket and does not open the card", () => {
    const p = props(w1);
    const go = find(ItemRow(p), has("data-go-ticket"));
    expect(go?.type).toBe("button");
    press(go);
    expect(p.openTicket).toHaveBeenCalledWith("q-paper");
    expect(p.onToggle).not.toHaveBeenCalled();
    // In the list: the call of the actions, and the card stays closed.
    const h = host();
    press(find(h.run(), has("data-go-ticket")));
    expect(h.acts.openTicket).toHaveBeenCalledWith("q-paper");
    expect(find(h.run(), isRow("w1"))!.props.opened).toBe(false);
    expect(h.html()).not.toContain("data-open-part");
  });

  it("a press on the title opens the card in place; line 2 goes", () => {
    const p = props(w1);
    const pick = find(ItemRow(p), has("data-pick"));
    expect(pick?.type).toBe("button");
    expect(pick?.props["aria-expanded"]).toBe(false);
    press(pick);
    expect(p.onToggle).toHaveBeenCalledTimes(1);
    expect(p.openTicket).not.toHaveBeenCalled();
    const h = host();
    press(find(find(h.run(), isRow("w1")), has("data-pick")));
    const w = rowHtml(h.html(), "w1");
    expect(w).toMatch(/^<div[^>]*data-card="" data-open="">/);
    expect(w).toContain("data-open-part");
    expect(w).not.toContain("data-go-ticket");
    expect(w).not.toContain("data-face");
  });
});

describe("WorkList open card", () => {
  it("the open part: tickets, workers, pull requests, note, late mark, answered fold, actions — in this order", () => {
    const html = rowMarkup(props({ ...fullRow(), lateDays: 4 }, { opened: true, quick: false, acts: tabActs }));
    const at = (t: string) => { const i = html.indexOf(t); expect(i, t).toBeGreaterThan(-1); return i; };
    const order = ["data-pick", "data-open-part", 'data-line="ticket"', 'data-line="worker"', 'data-line="pr"', "data-note", "data-late", "data-answered-fold", "data-acts"].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain(`<p class="${s.note}" data-note="">Use the spring colours</p>`);
    expect(html).toContain(`<p class="${s.lateMark}" data-late="">No step for 4 days</p>`);
    expect(html).toContain(">Which shelf goes first? · 1 day<");
    // A worker: its dot and its label, no state word.
    expect(html).toMatch(/data-line="worker"[^>]*><span[^>]*data-dot="runs"[^>]*><\/span><span[^>]*>Painter</);
    expect(html).toMatch(/data-line="worker"[^>]*><span[^>]*data-dot="idle"[^>]*><\/span><span[^>]*>Helper</);
    expect(visible(html).join(" ")).not.toMatch(STATE_WORDS);
    const acts = ["Change", "Move to top", "Drop"].map((t) => at(`>${t}<`));
    expect([...acts].sort((a, b) => a - b)).toEqual(acts);
    // The title button controls the open part.
    expect(html).toContain('aria-expanded="true"');
    const ctl = /aria-controls="([^"]+)"/.exec(html)?.[1];
    expect(html).toContain(`data-open-part="" id="${ctl}"`);
    // Presses: a ticket line opens the ticket, a worker line opens the worker.
    const p = props(fullRow(), { opened: true });
    press(find(ItemRow(p), (e) => e.props["data-line"] === "ticket"));
    expect(p.openTicket).toHaveBeenCalledWith("q-ask");
    press(find(ItemRow(p), (e) => e.props["data-line"] === "worker"));
    expect(p.openAgent).toHaveBeenCalledWith("agent-1");
    expect(p.onToggle).not.toHaveBeenCalled();
  });

  it("no text of line 2 shows two times in an open card", () => {
    const k = rowMarkup(props(k3, { opened: true, acts: tabActs }));
    const text = visible(k).join("\n");
    for (const t of ["Painter", "Fixer", "Sander", "#412"]) expect(count(text, t), t).toBe(1);
    expect(k).toContain(">Old helper · closed<");
    expect(k).not.toContain("data-face");
    expect(count(text, "No step for 4 days")).toBe(1);
    const w = rowMarkup(props(w1, { opened: true, acts: tabActs }));
    expect(count(visible(w).join("\n"), "Pick the paper size")).toBe(1);
    expect(w).toContain(">Pick the paper size · 2 days<");
    // A closed worker has no dot; a not-late card has no late mark.
    expect(k).toMatch(/data-line="worker"[^>]*><span class="[^"]*" aria-hidden="true"><\/span><span[^>]*>Old helper · closed</);
    expect(rowMarkup(props(k1, { opened: true }))).not.toContain("data-late");
  });

  it("with no nest, the open item lists the links; a next row with no note shows its line", () => {
    const r = item("n7", "next", "Order receipt rolls", {
      line: "Added on 24 Nov",
      links: { tickets: [{ id: "q-roll", title: "Which roll width?", status: "open" as never }], agents: [{ id: "agent-x", label: "Buyer", open: false }], prs: [] },
    });
    const html = rowMarkup(props(r, { opened: true }));
    expect(html).toMatch(/data-note="">Added on 24 Nov</);
    expect(html).toMatch(/data-line="ticket"[^>]*>(?:(?!<\/button>).)*Which roll width\?/);
    expect(html).toContain("Buyer · closed");
  });

  it("with no nest, a linked ticket that no longer waits is a muted line with its state, after the waiting ones", () => {
    type Linked = WorkRow["links"]["tickets"][number];
    const tk = (id: string, title: string, status: Linked["status"]): Linked => ({ id, title, status });
    const r = item("n8", "next", "Order gift wrap", {
      links: { tickets: [tk("q-old", "Which ribbon colour?", "answered"), tk("q-new", "How many rolls?", "open")], agents: [{ id: "agent-y", label: "Wrapper", open: true }], prs: [] },
    });
    const p = props(r, { opened: true });
    const html = rowMarkup(p);
    // The open ticket: a ticket line with the blue dot. The answered one: no dot, "· answered".
    expect(html).toMatch(/<button[^>]*data-line="ticket"[^>]*><span[^>]*data-dot="turn"[^>]*><\/span><span[^>]*>How many rolls\?<\/span>/);
    expect(html).toMatch(/<button[^>]*data-line="answered"[^>]*><span[^>]*aria-hidden="true"><\/span><span[^>]*>Which ribbon colour\? · answered<\/span>/);
    expect(count(html, 'data-line="ticket"')).toBe(1);
    expect(count(html, 'data-line="answered"')).toBe(1);
    expect(html).not.toContain("data-answered-fold");
    const at = (t: string) => html.indexOf(t);
    expect(at("How many rolls?")).toBeLessThan(at("Which ribbon colour?"));
    expect(at("Which ribbon colour?")).toBeLessThan(at("Wrapper"));
    press(find(ItemRow(p), (e) => e.props["data-line"] === "answered"));
    expect(p.openTicket).toHaveBeenCalledWith("q-old");
    // Another closed state: "· closed". A snoozed ticket still waits. An old ticket alone can open the item.
    const other = item("n9", "next", "Clean the till", { line: "", links: { tickets: [tk("q-w", "Keep the old till?", "withdrawn"), tk("q-s", "Which day?", "snoozed")], agents: [], prs: [] } });
    const o = rowMarkup(props(other, { opened: true }));
    expect(o).toContain(">Keep the old till? · closed<");
    expect(o).toMatch(/data-line="ticket"[^>]*><span[^>]*data-dot="snoozed"[^>]*><\/span><span[^>]*>Which day\?</);
    const alone = item("n10", "next", "Fix the door", { line: "", links: { tickets: [tk("q-a", "New hinge?", "auto")], agents: [], prs: [] } });
    expect(rowMarkup(props(alone))).toMatch(/<button[^>]*data-pick=""/);
    expect(rowMarkup(props(alone, { opened: true }))).toContain(">New hinge? · closed<");
    const raw = item("n11", "next", "Raw", { links: { tickets: [tk("q-r", "<b>old</b>", "answered")], agents: [], prs: [] } });
    const rh = rowMarkup(props(raw, { opened: true }));
    expect(rh).not.toContain("<b>old</b>");
    expect(rh).toContain("&lt;b&gt;old&lt;/b&gt; · answered");
  });

  it("a ticket on hold: in a nest, the snoozed dot and \"· on hold\" after the ones that wait; with no nest, a muted line, said one time", () => {
    const card = item("w8", "waits", "Fill the shelf", {
      nest: nest({
        own: [strip({ id: "q-t", title: "Which box?" })],
        workers: [worker({ id: "agent-z", label: "Filler", tickets: [strip({ id: "q-h", title: "Which shelf first?", kind: "hold", at: T0 - 2 * DAY })] })],
      }),
    });
    const html = rowMarkup(props(card, { opened: true }));
    expect(html).toMatch(/<button[^>]*data-line="ticket"[^>]*><span[^>]*data-dot="snoozed"[^>]*><\/span><span[^>]*>Which shelf first\? · on hold<\/span>/);
    expect(html.indexOf("Which box?")).toBeLessThan(html.indexOf("Which shelf first?"));
    // The dot looks as a snooze, but a screen reader says "On hold"; the other dots keep their names.
    expect(html).toMatch(/<span[^>]*data-dot="snoozed"[^>]*aria-label="On hold"[^>]*><\/span><span[^>]*>Which shelf first\? · on hold</);
    expect(html).toMatch(/<span[^>]*data-dot="turn"[^>]*aria-label="Waits for you"[^>]*><\/span><span[^>]*>Which box\?</);
    expect(html).not.toContain('aria-label="Snoozed"');
    const snz = rowMarkup(props(w2, { opened: true }));
    expect(snz).toMatch(/data-dot="snoozed"[^>]*aria-label="Snoozed"/);
    // A "Later" row (no nest): a muted line with no dot. The row's line names the same ticket: it does not show again.
    const later = item("n12", "next", "Fill the shelf", {
      line: "Ticket “Which shelf first?” · on hold",
      links: { tickets: [{ id: "q-h", title: "Which shelf first?", status: "snoozed", hold: true }], agents: [], prs: [] },
    });
    const p = props(later, { opened: true });
    const l = rowMarkup(p);
    expect(l).toMatch(/<button[^>]*data-line="answered"[^>]*><span[^>]*aria-hidden="true"><\/span><span[^>]*>Which shelf first\? · on hold<\/span>/);
    expect(l).not.toContain('data-line="ticket"');
    expect(l).not.toContain("data-note");
    expect(count(visible(l).join("\n"), "Which shelf first?")).toBe(1);
    press(find(ItemRow(p), (e) => e.props["data-line"] === "answered"));
    expect(p.openTicket).toHaveBeenCalledWith("q-h");
  });

  it("the answered fold is closed, with its count; open, it shows each title and word", () => {
    const closed = rowMarkup(props(fullRow(), { opened: true }));
    expect(closed).toMatch(/<button[^>]*data-answered-fold=""[^>]*aria-expanded="false"[^>]*>(?:(?!<\/button>).)*2 answered today/);
    expect(closed).not.toContain('data-line="answered"');
    expect(closed).not.toContain("Pick a blue");
    const open = rowMarkup(props(fullRow(), { opened: true, answeredOpen: true }));
    expect(open).toMatch(/data-answered-fold=""[^>]*aria-expanded="true"/);
    expect(count(open, 'data-line="answered"')).toBe(2);
    for (const t of ["Pick a blue", "Approved", "Buy more hooks", "Answered"]) expect(open, t).toContain(`>${t}<`);
    const p = props(fullRow(), { opened: true, answeredOpen: true });
    press(find(ItemRow(p), has("data-answered-fold")));
    expect(p.onAnswered).toHaveBeenCalledTimes(1);
    press(find(ItemRow(p), (e) => e.props["data-line"] === "answered"));
    expect(p.openTicket).toHaveBeenCalledWith("q-a1");
  });

  it("the words 'your turn' are in no card", () => {
    for (const html of [full(), quick(), rowMarkup(props(fullRow(), { opened: true, answeredOpen: true })), rowMarkup(props(k1, { opened: true }))]) {
      expect(html).not.toMatch(/your turn/i);
    }
  });

  it("a pull request that is not a GitHub url is a span", () => {
    const html = rowMarkup(props(fullRow(), { opened: true }));
    expect(html).not.toContain("example.com");
    expect(html).toMatch(/<span[^>]*data-line="pr"[^>]*>(?:(?!<\/span><\/span>).)*Pull request · closed/);
    expect(html).toMatch(new RegExp(`<a[^>]*data-line="pr"[^>]*href="${GH(5)}" target="_blank" rel="noopener noreferrer"[^>]*>(?:(?!</a>).)*Pull request #5 · open`));
    expect(html).toMatch(new RegExp(`href="${GH(9)}"[^>]*>(?:(?!</a>).)*Pull request #9<`));
    expect(count(html, 'data-line="pr"')).toBe(3);
  });

  it("an error shows in the item, closed or open; an item with nothing to open is no button", () => {
    expect(rowMarkup(props(k2, { error: "Not saved — try again" }))).toMatch(/role="status"[^>]*>Not saved — try again</);
    expect(rowMarkup(props(k2, { opened: true, acts: tabActs, error: "Not saved — try again" }))).toMatch(/data-open-part=""(?:(?!data-open-part).)*role="status"[^>]*>Not saved/);
    const plain = rowMarkup(props(k2));
    expect(plain).toMatch(/<div[^>]*data-pick=""/);
    expect(plain).not.toContain("aria-expanded");
    expect(plain).not.toContain("<button");
    // A late item with no other part still opens (the late mark).
    expect(rowMarkup(props({ ...k2, lateDays: 2 }))).toMatch(/<button[^>]*data-pick=""[^>]*aria-expanded="false"/);
  });
});

describe("WorkList sizes and states", () => {
  // The shape of a real list: 1 item waits, 6 in work (0 to 3 workers, held, error, closed, late,
  // with and without a line), 27 next.
  const big = (): WorkView => ({
    area: "a1", count: 34, sort: [], done: [], notWork: [], goalDone: {},
    waits: [item("b-w1", "waits", "Gift wrap for the window", { nest: nest({ own: [strip({ title: "Pick the ribbon", at: T0 - DAY })] }) })],
    work: [
      item("b-k1", "work", "Count the stock", { nest: nest({ state: "runs", workers: [worker({ label: "Counter" })] }) }),
      item("b-k2", "work", "Fix the till", { nest: nest({ state: "held", workers: [worker({ label: "Fixer", held: true }), worker({ label: "Tester", dot: "err" })], prs: [{ url: GH(412), number: 412, state: "open" }] }) }),
      item("b-k3", "work", "Price the new mugs and the matching saucers for the spring window display", { lateDays: 3, nest: nest({ workers: [worker({ label: "A" }), worker({ label: "B" }), worker({ label: "C" })] }) }),
      item("b-k4", "work", "Clean the shelves", { nest: nest({ workers: [worker({ label: "Cleaner", open: false, dot: "ok" })] }) }),
      item("b-k5", "work", "Order bags", { line: "" }),
      item("b-k6", "work", "Plan the sale", { note: "Start on Monday" }),
    ],
    next: Array.from({ length: 27 }, (_, i) => item(`b-n${i + 1}`, "next", `Order more tape ${i + 1}`, { line: `Added on ${i + 1} Nov` })),
  });

  it("34 items, 1 item and an empty list render with no error", () => {
    for (const inPanel of [false, true]) {
      const h = host(big(), inPanel);
      expect(() => h.html()).not.toThrow();
      expect(rowIds(h.html())).toHaveLength(7);
      press(find(h.run(), has("data-next-fold")));
      const html = h.html();
      expect(rowIds(html)).toHaveLength(34);
      expect(findAll(h.run(), (e) => e.type === ItemRow)).toHaveLength(34);
      expect(nestedInButton(html)).toEqual([]);
    }
    const one = full({ ...EMPTY, count: 1, work: [k1] });
    expect(rowIds(one)).toEqual(["k1"]);
    expect(one).not.toContain("data-stack");
    const empty = full(EMPTY);
    expect(empty).toContain("No items yet. The lead adds its work here.");
    expect(empty).toContain(">Add an item<");
    expect(empty).not.toContain("data-stack");
    expect(empty).not.toContain("<h3");
  });

  it("loading and refusal: today's texts", () => {
    expect(renderToStaticMarkup(createElement(WorkList, { view: null, refusal: "Only the owner can see this list.", actions }))).toContain("Only the owner can see this list.");
    expect(renderToStaticMarkup(createElement(WorkList, { view: null, refusal: null, actions }))).toContain('aria-busy="true"');
  });

  it("keepOpen: keeps an id of the view, drops an id that left", () => {
    expect(keepOpen("k1", fixture)).toBe("k1");
    expect(keepOpen("d1", fixture)).toBe("d1");
    expect(keepOpen("n2", fixture)).toBe("n2");
    expect(keepOpen("gone", fixture)).toBeNull();
    expect(keepOpen(null, fixture)).toBeNull();
    expect(keepOpen("k1", null)).toBeNull();
  });

  it("titles, notes, labels and words are escaped", () => {
    const r = fullRow();
    r.title = "<b>x</b>";
    r.note = "<i>n</i>";
    r.nest!.workers[0]!.label = "<u>w</u>";
    r.nest!.own[0]!.title = "<s>t</s>";
    r.nest!.workers[0]!.tickets[0]!.word = "<em>y</em>";
    const html = rowMarkup(props(r, { opened: true, answeredOpen: true }));
    for (const raw of ["<b>x</b>", "<i>n</i>", "<u>w</u>", "<s>t</s>", "<em>y</em>"]) {
      expect(html).not.toContain(raw);
      expect(html).toContain(raw.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    }
    const closed = rowMarkup(props(r));
    expect(closed).not.toMatch(/<b>x<\/b>|<u>w<\/u>/);
    expect(closed).toContain("&lt;u&gt;w&lt;/u&gt;");
    const h = host({ ...fixture, waits: [{ ...w1, title: "<b>w</b>" }], sort: [{ ...sorts[0]!, title: "<q>s</q>" }] });
    press(find(h.run(), has("data-sort-fold")));
    const list = h.html();
    expect(list).toContain("&lt;b&gt;w&lt;/b&gt;");
    expect(list).toContain("&lt;q&gt;s&lt;/q&gt;");
    expect(list).not.toMatch(/<b>w<\/b>|<q>s<\/q>/);
  });

  it("no button or link inside a button", () => {
    expect(full()).toContain("data-go-ticket");
    expect(nestedInButton(full())).toEqual([]);
    expect(nestedInButton(quick({ ...fixture, next: nexts(8) }))).toEqual([]);
    const h = host();
    for (const mark of ["data-sort-fold", "data-next-fold", "data-done-fold", "data-notwork-fold"]) press(find(h.run(), has(mark)));
    expect(nestedInButton(h.html())).toEqual([]);
    const open = rowMarkup(props(fullRow(), { opened: true, answeredOpen: true, quick: false, acts: tabActs }));
    expect(count(open, "<a ")).toBe(2);
    expect(nestedInButton(open)).toEqual([]);
    expect(nestedInButton(rowMarkup(props(w1)))).toEqual([]);
    // The walk itself finds a nested one.
    expect(nestedInButton("<button><a href=\"x\">x</a></button>")).toHaveLength(1);
  });
});

// The body of the first block that starts with `head` (to its closing brace), and the CSS with
// all such blocks out.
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

describe("WorkList css", () => {
  const css = readFileSync(new URL("./WorkList.module.css", import.meta.url), "utf8");
  const globals = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

  it("tokens only: no colour value, and each variable is a token of globals.css", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\b(rgb|hsl|oklch|lab)a?\(/);
    expect(css).not.toMatch(/:\s*(white|black)\b/);
    const tokens = new Set([...globals.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    for (const v of new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]!))) expect(tokens.has(v), v).toBe(true);
    // A card: the surface, the radius and the shadow tokens.
    expect(block(css, ".card {")).toMatch(/background: var\(--bg-1\);[^}]*border-radius: var\(--radius\);[^}]*box-shadow: var\(--shadow\)/);
  });

  it("text sizes: 14.5 px, 16 px, --text-sm, 12 px and 11.5 px only", () => {
    const sizes = new Set([...css.matchAll(/font-size:\s*([^;}]+)/g)].map((m) => m[1]!.trim()));
    for (const z of ["14.5px", "16px", "12px", "11.5px"]) expect(sizes.has(z), z).toBe(true);
    for (const z of sizes) expect(["14.5px", "16px", "var(--text-sm)", "12px", "11.5px"], z).toContain(z);
    expect(css).toMatch(/\.wl \{[^}]*font: [^;]*var\(--text-sm\)/);
    expect(block(css, ".count {")).toMatch(/font-family: var\(--font-mono\)/);
    expect(block(css, ".more, .pr {")).toMatch(/font-family: var\(--font-mono\)/);
  });

  it("the state dots: 8 px in 16 px, a 3 px halo; the blue dot pulses with the keyframes of globals.css", () => {
    expect(block(css, "\n.dot {")).toMatch(/width: 16px; height: 16px/);
    expect(block(css, "\n.dot::before {")).toMatch(/width: 8px; height: 8px/);
    for (const [dot, token] of [["held", "warn"], ["error", "err"]]) {
      expect(css, dot).toContain(`.dot[data-dot="${dot}"]::before { background: var(--${token}); box-shadow: 0 0 0 3px color-mix(in srgb, var(--${token}) 24%, transparent); }`);
    }
    // Runs: the green of the Work page, never gray (gray is idle only), with a slow pulse. Done: a green ring.
    expect(block(css, '\n.dot[data-dot="runs"]::before {')).toMatch(/background: var\(--ok\); box-shadow: 0 0 0 3px color-mix\(in srgb, var\(--ok\) 26%, transparent\);\s*animation: runPulse 1\.6s/);
    expect(css).not.toMatch(/data-dot="runs"\]::before \{[^}]*var\(--run\)/);
    expect(css).toContain('.dot[data-dot="done"]::before { border: 1.5px solid var(--ok); }');
    expect(css).toMatch(/\.dot\[data-dot="idle"\]::before \{ border: 1\.5px solid var\(--idle\); \}/);
    expect(css).toContain("animation: global(ringPulse) 2.2s ease-out infinite");
    expect(globals).toContain("@keyframes ringPulse");
  });

  it("a long ticket title ends inside the card, on one line with an ellipsis", () => {
    // A button is as wide as its text, so with no limit it runs past the card. The limit is the
    // card's content plus the two paddings that the negative margins take back.
    expect(block(css, "\n.go {\n  all: unset")).toContain("max-width: calc(100% + 28px)");
    expect(block(css, ".goText {")).toMatch(/min-width: 0; overflow: hidden; text-overflow: ellipsis/);
  });

  it("no room is kept for the grip: the kind pill ends on the card's right line; the grip sits in the right padding", () => {
    expect(css).not.toMatch(/:has\(> \.grip\)/);
    expect(css).not.toMatch(/(padding|margin)-right: (18|22|36)px/);
    // 14 px wide at the edge: the width of the right padding of a card and of a row.
    expect(block(css, ".grip {")).toMatch(/right: 0;[^}]*width: 14px/);
    expect(block(css, ".card {")).toContain("padding: 11px 14px");
  });

  it("hover only with a fine pointer (the form's own block aside); the grip shows only there", () => {
    expect(withoutBlocks(css, "@media (hover: hover)")).not.toContain(":hover");
    const fine = block(css, "@media (hover: hover) and (pointer: fine)");
    expect(fine).toContain("background: color-mix(in srgb, var(--ink-0) 3%, var(--bg-1))");
    expect(fine).toMatch(/\.card:not\(\[data-open\]\)/);
    expect(fine).toMatch(/> \.grip[^{]*\{ display: grid; \}/);
    expect(block(css, ".grip {")).toContain("display: none");
  });

  it("44 px targets on a coarse pointer; larger text there", () => {
    const coarse = block(css, "@media (pointer: coarse)");
    for (const sel of ["[data-go-ticket]", "[data-line]", "[data-pick]", ".stackHead", ".sortRow", ".sub", ".act", ".add", ".full"]) expect(coarse, sel).toContain(sel);
    expect(coarse).toContain("min-height: 44px");
    expect(coarse).toContain("min-height: 48px");
    expect(coarse).toMatch(/\.title, \.soloTitle \{ font-size: 16px; line-height: 22px; \}/);
    expect(coarse).toContain(".card { margin: 0 12px 10px; }");
  });

  it("reduced motion: no animation and no transition", () => {
    const calm = block(css, "@media (prefers-reduced-motion: reduce)");
    expect(calm).toContain("transition: none");
    expect(calm).toContain("animation: none");
    // The rule of the pulse is named with its own selector: a weaker one loses to it.
    expect(css).toContain('.dot[data-dot="turn"]::before { background: var(--turn); animation: global(ringPulse)');
    expect(calm).toMatch(/\.dot\[data-dot="turn"\]::before \{ animation: none; \}/);
    expect(calm).toContain('.dot[data-dot="runs"]::before,');
    expect(calm).toContain("transform: none");
    // Each part with a transition or an animation is in the block.
    const plain = withoutBlocks(css.replace(/\/\*[\s\S]*?\*\//g, ""), "@media (prefers-reduced-motion");
    const moving = new Set<string>();
    for (const m of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/\b(transition|animation):/.test(m[2]!)) continue;
      for (const sel of m[1]!.split(",")) moving.add(/\.[\w-]+/.exec(sel)?.[0] ?? sel.trim());
    }
    expect(moving.size).toBeGreaterThan(3);
    for (const sel of moving) expect(calm, sel).toContain(sel);
  });
});
