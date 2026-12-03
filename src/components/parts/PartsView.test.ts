// src/components/parts/PartsView.test.ts — widget parts drawn in the console look (look B): every agent
// value is a text node, the fixed lines of a wrong file and a wrong part, the caps, the links, the empty
// states, the cards switch, the narrow spans, the number fit count and the two boundaries.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { checkParts, NOT_SHOWN, PART_NOT_SHOWN, type CheckedParts } from "../../../server/widgets/parts";
import { formatValue } from "../../lib/parts";
import type { HistoryEntry } from "../../lib/widgets";
import { Line } from "./Line";
import { PartBoundary, PartsBoundary, PartsView } from "./PartsView";
import styles from "./parts.module.css";

// Vitest names a class of the CSS module "_<name>_<hash of the file>". The tests read the plain names.
const hash = (styles as Record<string, string>).root.replace(/^_root/, "");
const plain = (html: string): string => (hash === "" || hash === "root" ? html : html.replace(new RegExp(`_([A-Za-z]\\w*?)${hash}\\b`, "g"), "$1"));
const render = (el: React.ReactElement): string => plain((toMarkup as (el: React.ReactElement) => string)(el));
(globalThis as { React?: unknown }).React = React;

const NOW = Date.UTC(2026, 11, 1, 14, 15, 0);
const HOUR = 3_600_000;

type Opts = { data?: unknown; history?: HistoryEntry[]; cards?: boolean; columns?: number };
function draw(parts: unknown[], o: Opts = {}): string {
  const checked = checkParts(o.columns === undefined ? { parts } : { layout: { columns: o.columns }, parts });
  return render(createElement(PartsView, { parts: checked, data: o.data ?? {}, history: o.history ?? [], cards: o.cards ?? true, now: NOW }));
}
const count = (html: string, piece: string): number => html.split(piece).length - 1;
// The opening tags of the grid cells, in order.
const cells = (html: string): string[] => html.match(/<div class="cell[^>]*>/g) ?? [];

describe("PartsView: agent values are text", () => {
  it("draws markup in a value as text, never as elements", () => {
    const html = draw([{ type: "text", value: "<script>alert(1)</script><b>x</b>" }]);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
  });

  it("draws markup from data.json as text in every part", () => {
    const bad = "<img src=x onerror=alert(1)>";
    const html = draw(
      [
        { type: "state", title: "T", from: "bad" },
        { type: "stats", items: [{ label: "L", from: "bad" }] },
        { type: "table", from: "rows", columns: [{ key: "a", label: "A" }] },
        { type: "kv", from: "obj" },
        { type: "text", from: "bad" },
      ],
      { data: { bad, rows: [{ a: bad }], obj: { k: bad } } },
    );
    expect(html).not.toContain("<img");
    expect(count(html, "&lt;img src=x onerror=alert(1)&gt;")).toBe(5);
  });
});

describe("PartsView: wrong file, wrong part", () => {
  it("shows the fixed line for a wrong file, the problem in its title, and no grid", () => {
    const checked = checkParts({ parts: [], extra: 1 });
    expect(checked.ok).toBe(false);
    const html = render(createElement(PartsView, { parts: checked, data: {}, history: [], cards: true, now: NOW }));
    expect(html).toContain(NOT_SHOWN);
    expect(html).toContain(`title="${(checked as { problem: string }).problem.replace(/"/g, "&quot;")}"`);
    expect(html).toContain("parts.json: ");
    expect(html).not.toContain('class="grid"');
  });

  it("shows the fixed line in the place of one wrong part; the others draw", () => {
    const html = draw(
      [
        { type: "text", value: "first" },
        { type: "stats", span: 2, items: [], nope: 1 },
        { type: "text", value: "third" },
      ],
      { columns: 2 },
    );
    expect(count(html, PART_NOT_SHOWN)).toBe(1);
    expect(html).toContain("first");
    expect(html).toContain("third");
    expect(html).toMatch(/title="part 2 \(stats\): [^"]+"/);
    // The wrong part keeps its own card, at its span.
    const all = cells(html);
    expect(all).toHaveLength(3);
    expect(all[1]).toContain('class="cell card"');
    expect(all[1]).toContain("--span:2");
  });
});

describe("PartsView: caps", () => {
  it("draws 50 table rows, then +N more", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ name: `row-${i}` }));
    const html = draw([{ type: "table", from: "rows", columns: [{ key: "name" }] }], { data: { rows } });
    const body = html.slice(html.indexOf("<tbody>"), html.indexOf("</tbody>"));
    expect(count(body, "<tr")).toBe(50);
    expect(html).toContain("row-49");
    expect(html).not.toContain("row-50");
    expect(html).toContain("+10 more");
  });

  it("draws 12 kv rows of an object, then +N more; a name that is not a segment is left out", () => {
    const obj: Record<string, number> = { "not a segment": 0 };
    for (let i = 0; i < 15; i++) obj[`key${i}`] = i;
    const html = draw([{ type: "kv", from: "obj" }], { data: { obj } });
    expect(count(html, "<dt")).toBe(12);
    expect(html).toContain("key11");
    expect(html).not.toContain("key12");
    expect(html).toContain("+3 more");
    expect(html).not.toContain("not a segment");
  });

  it("cuts a text of 400 characters to 300 with …", () => {
    const html = draw([{ type: "text", from: "long" }], { data: { long: "x".repeat(400) } });
    expect(html).toContain(`${"x".repeat(299)}…<`);
    expect(html).not.toContain("x".repeat(300));
  });

  it("no +N more at the cap itself", () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ name: `row-${i}` }));
    expect(draw([{ type: "table", from: "rows", columns: [{ key: "name" }] }], { data: { rows } })).not.toContain("more");
  });
});

describe("PartsView: links", () => {
  it("keeps an http link as plain text", () => {
    const html = draw([{ type: "state", from: "s" }], { data: { s: { text: "Site", href: "http://a.com" } } });
    expect(html).toContain("Site");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("a.com");
  });

  it("draws an https link as a new-tab link, then host and path with no query, then a drawn mark", () => {
    const html = draw([{ type: "state", from: "s" }], { data: { s: { text: "Site", href: "https://a.com/p?q=1" } } });
    expect(html).toMatch(/<a [^>]*href="https:\/\/a\.com\/p\?q=1"[^>]*>Site<\/a>/);
    expect(html).toMatch(/<a [^>]*target="_blank"/);
    expect(html).toMatch(/<a [^>]*rel="noopener noreferrer"/);
    expect(html).toContain(">a.com/p<svg");
    expect(html).toMatch(/<svg [^>]*aria-hidden="true"/);
    expect(html).not.toContain("↗");
    expect(html).not.toContain("q=1<");
  });

  it("draws the link of a table cell, a kv value and a text the same way", () => {
    const v = { text: "Open", href: "https://b.example/x/y" };
    const html = draw(
      [
        { type: "table", from: "rows", columns: [{ key: "a" }] },
        { type: "kv", items: [{ label: "L", from: "v" }] },
        { type: "text", from: "v" },
      ],
      { data: { rows: [{ a: v }], v } },
    );
    expect(count(html, 'rel="noopener noreferrer"')).toBe(3);
    expect(count(html, ">b.example/x/y<svg")).toBe(3);
  });

  it("shows the host alone for a link with no path", () => {
    const html = draw([{ type: "text", value: { text: "Home", href: "https://a.com" } }]);
    expect(html).toContain(">a.com<svg");
  });
});

describe("PartsView: empty states", () => {
  it("shows — for a missing value", () => {
    const html = draw([
      { type: "state", from: "none" },
      { type: "stats", items: [{ label: "L", from: "none" }] },
      { type: "kv", items: [{ label: "K", from: "none" }] },
      { type: "text", from: "none" },
    ]);
    expect(count(html, "—")).toBe(4);
  });

  it("shows — for a number that is not finite", () => {
    expect(draw([{ type: "stats", items: [{ label: "L", from: "n" }] }], { data: { n: Number.POSITIVE_INFINITY } })).toContain(">—<");
  });

  it("shows No rows yet for a table with no list or an empty list, and for a kv with no object", () => {
    const table = { type: "table", title: "Readings", from: "rows", columns: [{ key: "a", label: "A" }] };
    for (const rows of [undefined, "text", {}, []]) {
      const html = draw([table], { data: { rows } });
      expect(html).toContain("No rows yet");
      expect(html).toContain("Readings");
      expect(html).not.toContain("<table");
    }
    expect(draw([{ type: "kv", from: "obj" }], { data: { obj: [1, 2] } })).toContain("No rows yet");
  });

  it("shows No history yet for a chart with no points", () => {
    const chart = { type: "chart", title: "Balance", from: "balance", hours: 6 };
    const old = [{ at: NOW - 7 * HOUR, data: { balance: 1 } }];
    for (const history of [[], old, [{ at: NOW - HOUR, data: { balance: "x" } }]]) {
      const html = draw([chart], { history });
      expect(html).toContain("No history yet");
      expect(html).toContain("Balance");
      expect(html).not.toContain("<svg");
    }
  });
});

describe("PartsView: chart and spark", () => {
  const history: HistoryEntry[] = [
    { at: NOW - 3 * HOUR, data: { balance: 8190 } },
    { at: NOW - 2 * HOUR, data: { balance: 8300.4 } },
    { at: NOW - HOUR, data: { balance: 8412.5 } },
  ];

  it("draws the chart line, high and low, the first and the last time", () => {
    const html = draw([{ type: "chart", title: "Balance", from: "balance", hours: 6, unit: "USD" }], { history });
    expect(html).toContain('<path d="M0.0 100.00 L500.0 ');
    expect(html).toContain("L1000.0 0.00");
    expect(html).toContain("8,413");
    expect(html).toContain("8,190");
    expect(html).toContain("USD");
    expect(html).toContain(`>${formatValue(NOW - 3 * HOUR, { format: "time" }, NOW)}<`);
    expect(html).toContain(`>${formatValue(NOW - HOUR, { format: "time" }, NOW)}<`);
    expect(html).toContain('class="line chart"');
  });

  it("draws the spark under the number; the number still shows with no history", () => {
    const part = { type: "stats", items: [{ label: "Balance, last 6 h", from: "balance", unit: "USD", digits: 2, spark: 6 }] };
    const withLine = draw([part], { data: { balance: 8412.5 }, history });
    expect(withLine).toContain("8,412.50");
    expect(withLine).toContain('class="line spark"');
    expect(withLine.indexOf("8,412.50")).toBeLessThan(withLine.indexOf('class="line spark"'));
    expect(withLine).toContain('class="stats sparked"');
    const noLine = draw([part], { data: { balance: 8412.5 } });
    expect(noLine).toContain("8,412.50");
    expect(noLine).not.toContain("<svg");
  });

  // Every x of the line's path, from its d.
  const xs = (html: string): number[] => {
    const d = /<path d="([^"]*)"/.exec(html)?.[1] ?? "";
    return [...d.matchAll(/[ML](-?[\d.]+) /g)].map((m) => Number(m[1]));
  };

  it("a history out of time order with points after now: the line is in time order, inside the plot", () => {
    const mixed: HistoryEntry[] = [
      { at: NOW - HOUR, data: { balance: 8412.5 } },
      { at: NOW + 2 * HOUR, data: { balance: 9999 } },
      { at: NOW - 3 * HOUR, data: { balance: 8190 } },
      { at: NOW - 2 * HOUR, data: { balance: 8300.4 } },
    ];
    const html = draw([{ type: "chart", from: "balance", hours: 6 }], { history: mixed });
    expect(xs(html)).toEqual([0, 500, 1000]);
    expect(html).not.toContain("9,999");
    expect(html).toContain(`>${formatValue(NOW - 3 * HOUR, { format: "time" }, NOW)}<`);
    expect(html).toContain(`>${formatValue(NOW - HOUR, { format: "time" }, NOW)}<`);

    // A browser clock behind the server: a point 5 s after now is kept, at the right end (x = 1000);
    // a point 2 min after now is left out.
    const behind: HistoryEntry[] = [...mixed, { at: NOW + 5_000, data: { balance: 8500 } }, { at: NOW + 2 * 60_000, data: { balance: 9000 } }];
    const late = draw([{ type: "chart", from: "balance", hours: 6 }], { history: behind });
    const all = xs(late);
    expect(all).toHaveLength(4);
    expect(all[0]).toBe(0);
    expect(all[3]).toBe(1000);
    expect(all).toEqual([...all].sort((a, b) => a - b));
    expect(late).toContain("8,500");
    expect(late).not.toContain("9,000");
    expect(late).not.toContain("9,999");
    expect(late).toContain(`>${formatValue(NOW + 5_000, { format: "time" }, NOW)}<`);
  });

  it("the line keeps every x in 0..1000, even for points given out of time order", () => {
    const html = render(createElement(Line, { points: [[NOW - HOUR, 2], [NOW - 3 * HOUR, 1], [NOW, 5], [NOW - 2 * HOUR, 3]], variant: "chart" }));
    const all = xs(html);
    expect(all).toHaveLength(4);
    for (const x of all) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1000);
    }
  });

  it("puts the dot on the last value", () => {
    const html = draw([{ type: "chart", from: "balance", hours: 6 }], { history: [...history, { at: NOW - 1000, data: { balance: 8301.25 } }] });
    // 8301.25 is half way between 8190 and 8412.5.
    expect(html).toMatch(/<i class="end" style="top:50%"><\/i>/);
  });
});

describe("PartsView: cards, spans and the narrow fold", () => {
  const parts = [
    { type: "state", value: "Running" },
    { type: "stats", items: [{ label: "Processed", value: 1 }] },
    { type: "stats", items: [{ label: "Skipped", value: 2 }] },
    { type: "stats", items: [{ label: "Failed", value: 3 }] },
    { type: "stats", span: 2, items: [{ label: "Balance", from: "balance", spark: 6 }] },
    { type: "table", span: 4, from: "rows", columns: [{ key: "a" }] },
  ];

  it("cards on: each cell is a card", () => {
    const html = draw(parts, { columns: 4, cards: true });
    expect(html).toContain('class="root cards"');
    expect(cells(html)).toHaveLength(6);
    for (const cell of cells(html)) expect(cell).toContain('class="cell card"');
  });

  it("cards off: no cell is a card", () => {
    const html = draw(parts, { columns: 4, cards: false });
    expect(html).toContain('class="root bare"');
    expect(cells(html)).toHaveLength(6);
    expect(html).not.toMatch(/class="[^"]*\bcard\b/);
  });

  it("gives each cell its span and the narrow span of the fold", () => {
    const html = draw(parts, { columns: 4 });
    expect(html).toContain("--cols:4");
    // state full; Processed + Skipped side by side; the odd Failed full; spark and table full.
    expect(cells(html).map((c) => /--span:(\d);--nspan:(\d)/.exec(c)?.slice(1).join("/"))).toEqual(["1/2", "1/1", "1/1", "1/2", "2/2", "4/2"]);
  });

  it("one column when the file has no layout", () => {
    expect(draw([{ type: "text", value: "a" }])).toContain("--cols:1");
  });
});

describe("PartsView: the number fit (lead point 1)", () => {
  it("gives the number its character count", () => {
    const html = draw([{ type: "stats", items: [{ label: "Total", value: 123456789012 }] }]);
    expect(html).toMatch(/<span class="num" style="--n:15">123,456,789,012<\/span>/);
  });

  it("worst case: a 40-character label is whole; 12 digits are whole, with the unit as its own piece", () => {
    const label = "A label of forty characters, to the cap.";
    expect(label).toHaveLength(40);
    const html = draw([{ type: "stats", items: [{ label, value: 123456789012, unit: "ABCDEFGH" }] }]);
    expect(html).toContain(`<div class="label">${label}</div>`);
    expect(html).toContain('<div class="numline"><span class="num" style="--n:15">123,456,789,012</span><span class="unit">ABCDEFGH</span></div>');
    expect(html).not.toContain("…");
  });

  it("worst case: 4 items in one part are one card with 4 stats, no box per item", () => {
    const items = ["A", "B", "C", "D"].map((label) => ({ label, value: 123456789012 }));
    const html = draw([{ type: "stats", span: 1, items }], { columns: 4 });
    expect(cells(html)).toHaveLength(1);
    expect(html).toContain('class="stats multi"');
    expect(count(html, 'class="stat"')).toBe(4);
    expect(count(html, "--n:15")).toBe(4);
    expect(count(html, "card")).toBe(2); // the root's "cards" and the one cell
  });

  it("counts the characters of a formatted value, never under 1", () => {
    expect(draw([{ type: "stats", items: [{ label: "Rate", value: 0.4256, format: "percent", digits: 1 }] }])).toContain('style="--n:5">42.6%<');
    expect(draw([{ type: "stats", items: [{ label: "Name", value: "" }] }])).toContain('style="--n:1"');
  });

  it("a single stat is 'single'; an age reads the clock", () => {
    const html = draw([{ type: "stats", items: [{ label: "Age", from: "at", format: "age" }] }], { data: { at: NOW - 12_000 } });
    expect(html).toContain('class="stats single"');
    expect(html).toContain(">12 s<");
  });
});

describe("PartsView: the top line of a card (lead points 2 and 3)", () => {
  const firstChild = (html: string): string => /<div class="cell card"[^>]*>(<[^>]+>)/.exec(html)?.[1] ?? "";

  it("a state with no title starts with its state line, the dot inside it", () => {
    const html = draw([{ type: "state", value: { text: "Running", tone: "ok", since: NOW - HOUR } }]);
    expect(firstChild(html)).toBe('<div class="state">');
    expect(html).toContain('<div class="state"><i class="dot t_ok stateDot" aria-hidden="true"></i>');
    expect(html).toContain(`Running since ${formatValue(NOW - HOUR, { format: "time" }, NOW)}`);
  });

  it("a state with a title, a chart, a table and a kv start with the label line", () => {
    for (const part of [
      { type: "state", title: "Title", value: "x" },
      { type: "chart", title: "Title", from: "a", hours: 1 },
      { type: "table", title: "Title", from: "a", columns: [{ key: "k" }] },
      { type: "kv", title: "Title", from: "a" },
    ]) {
      expect(draw([part])).toMatch(/<div class="cell card"[^>]*><div class="label">Title<\/div>/);
    }
  });

  it("a stat starts with its label; nothing sits between the card and that line but the plain stats boxes", () => {
    const html = draw([{ type: "stats", items: [{ label: "Processed", value: 1 }] }]);
    expect(html).toMatch(/<div class="cell card"[^>]*><div class="stats single"><div class="stat"><div class="label">Processed<\/div>/);
  });

  it("an empty span-2 card keeps its cell and its span, with its content first in the card", () => {
    const html = draw(
      [
        { type: "stats", span: 2, items: [{ label: "Balance", from: "balance", spark: 6 }] },
        { type: "state", span: 2, from: "none" },
      ],
      { columns: 4 },
    );
    const all = cells(html);
    expect(all).toHaveLength(2);
    expect(all[1]).toContain('class="cell card"');
    expect(all[1]).toContain("--span:2");
    expect(html).toContain('<div class="state"><span class="stateText">—</span></div></div>');
  });
});

describe("PartsView: table details", () => {
  it("draws an empty head cell for a column with no label, right cells and a tone dot", () => {
    const html = draw(
      [{ type: "table", from: "rows", columns: [{ key: "name" }, { key: "value", label: "Value", align: "right" }, { key: "at", label: "Age", align: "right", format: "age" }] }],
      { data: { rows: [{ name: "alpha", value: 1.0412, at: { at: NOW - 360_000, tone: "warn" } }] } },
    );
    expect(html).toContain("<th></th>");
    expect(html).toContain('<th class="right">Value</th>');
    expect(html).toContain('<td class="right">1.0412</td>');
    expect(html).toMatch(/<td class="right age"><i class="dot t_warn inlineDot" aria-hidden="true"><\/i>6 min<\/td>/);
  });

  it("aligns a column with a format right by default; align wins; the head follows; no format stays left", () => {
    const html = draw(
      [{ type: "table", from: "rows", columns: [
        { key: "name", label: "Name" },
        { key: "n", label: "Count", format: "number" },
        { key: "at", label: "Age", format: "age" },
        { key: "t", label: "Time", format: "time", align: "left" },
        { key: "v", label: "Value", align: "right" },
      ] }],
      { data: { rows: [{ name: "alpha", n: 1204, at: NOW - 360_000, t: NOW, v: "x" }] } },
    );
    expect(html).toContain("<th>Name</th>");
    expect(html).toContain("<td>alpha</td>");
    expect(html).toContain('<th class="right">Count</th>');
    expect(html).toContain('<td class="right">1,204</td>');
    expect(html).toContain('<th class="right">Age</th>');
    expect(html).toContain('<td class="right age">6 min</td>');
    expect(html).toContain("<th>Time</th>");
    expect(html).toMatch(/<td>\d\d:\d\d<\/td>/);
    expect(html).toContain('<th class="right">Value</th>');
    expect(html).toContain('<td class="right">x</td>');
  });

  it("marks a table of more than 3 columns for the sideways scroll", () => {
    const cols = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `c${i}` }));
    const rows = [{ c0: 1 }];
    expect(draw([{ type: "table", from: "rows", columns: cols(4) }], { data: { rows } })).toContain('class="tableWrap wide"');
    expect(draw([{ type: "table", from: "rows", columns: cols(3) }], { data: { rows } })).toContain('class="tableWrap"');
  });
});

describe("the boundaries", () => {
  it("PartsBoundary turns an error into the widget line, in the view's root (as a wrong file)", () => {
    expect(PartsBoundary.getDerivedStateFromError()).toEqual({ failed: true });
    const b = new PartsBoundary({ children: "inside", resetKey: "k", cards: true });
    expect(b.render()).toBe("inside");
    b.state = { failed: true };
    const html = render(b.render() as React.ReactElement);
    expect(html).toBe(`<div class="root cards"><p class="note">${NOT_SHOWN}</p></div>`);
    const bare = new PartsBoundary({ children: "inside", resetKey: "k", cards: false });
    bare.state = { failed: true };
    expect(render(bare.render() as React.ReactElement)).toBe(`<div class="root bare"><p class="note">${NOT_SHOWN}</p></div>`);
  });

  it("PartBoundary turns an error into the part line", () => {
    expect(PartBoundary.getDerivedStateFromError()).toEqual({ failed: true });
    const b = new PartBoundary({ children: "inside", watch: [] });
    expect(b.render()).toBe("inside");
    b.state = { failed: true };
    const html = render(b.render() as React.ReactElement);
    expect(html).toContain(PART_NOT_SHOWN);
    expect(html).not.toContain(NOT_SHOWN);
  });

  it("a boundary draws again when its key changes, and only then", () => {
    const b = new PartsBoundary({ children: "inside", resetKey: "b", cards: true });
    const sets: unknown[] = [];
    b.setState = (st: unknown) => void sets.push(st);
    b.state = { failed: true };
    b.componentDidUpdate({ children: "inside", resetKey: "b", cards: true });
    expect(sets).toEqual([]);
    b.componentDidUpdate({ children: "inside", resetKey: "a", cards: true });
    expect(sets).toEqual([{ failed: false }]);

    const data = {};
    const p = new PartBoundary({ children: "inside", watch: [data, 1] });
    const partSets: unknown[] = [];
    p.setState = (st: unknown) => void partSets.push(st);
    p.state = { failed: true };
    p.componentDidUpdate({ children: "inside", watch: [data, 1] });
    expect(partSets).toEqual([]);
    p.componentDidUpdate({ children: "inside", watch: [{}, 1] });
    expect(partSets).toEqual([{ failed: false }]);
  });

  it("a wrong file in the strip box: the line with the problem in its title, no cell", () => {
    const wrong: CheckedParts = { ok: false, problem: 'parts.json: unknown field "x"' };
    const html = render(createElement(PartsView, { parts: wrong, data: {}, history: [], cards: false, now: NOW }));
    expect(html).toContain('title="parts.json: unknown field &quot;x&quot;"');
    expect(html).not.toContain("cell");
  });
});

describe("PartsView: a short text column of a table keeps one line", () => {
  const columns = [{ key: "what", label: "Change" }, { key: "who", label: "By" }, { key: "at", label: "Age", format: "age" }];
  const table = (rows: unknown[]) => draw([{ type: "table", from: "rows", columns }], { data: { rows } });

  it("the names keep one line; the long text takes the wrap; the age cell is as before", () => {
    const html = table([{ what: "Fix the login form on small screens", who: "Ada Dev", at: NOW - HOUR }]);
    expect(html).toContain('<th class="keep">By</th>');
    expect(html).toContain('<td class="keep">');
    expect(count(html, 'class="keep"')).toBe(2);
    expect(html).toContain("<th>Change</th>");
    expect(html).toContain('<td class="right age">');
  });

  it("a long name: the column wraps as before", () => {
    const html = table([{ what: "Fix the login form on small screens", who: "A person with a long name", at: NOW - HOUR }]);
    expect(html).not.toContain('class="keep"');
  });
});
