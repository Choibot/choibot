import { describe, expect, it, vi } from "vitest";
import type { Part, PartSlot } from "../../server/widgets/parts";
import { ageText, BAR_MAX, barValues, cleanText, FUTURE_SLACK_MS, formatValue, KEEP_CHARS, keptColumns, narrowSpans, pageLayers, safeLink, seriesPoints, spanOf, toMs, valueView } from "./parts";

describe("cleanText", () => {
  it("removes controls and bidi marks, turns whitespace controls into a space", () => {
    expect(cleanText("a‮b\u0007c\nd", 80)).toBe("abc d");
    expect(cleanText("a\r\tb​c﻿d\u0085e؜f⁦g", 80)).toBe("a  bcdefg");
  });
  it("gives an empty text for a cap under 1", () => {
    expect(cleanText("abc", 0)).toBe("");
  });
  it("cuts over the cap", () => {
    const out = cleanText("x".repeat(81), 80);
    expect(out.length).toBe(80);
    expect(out.endsWith("…")).toBe(true);
    expect(cleanText("x".repeat(80), 80)).toBe("x".repeat(80));
  });
});

describe("toMs", () => {
  it("reads numbers and ISO strings", () => {
    expect(toMs(5)).toBe(5);
    expect(toMs("2026-01-01T00:00:00Z")).toBe(Date.UTC(2026, 0, 1));
    expect(toMs(NaN)).toBeNull();
    expect(toMs("nope")).toBeNull();
    expect(toMs({})).toBeNull();
    expect(toMs("Item 1")).toBeNull();
    expect(toMs("build 5")).toBeNull();
    expect(toMs("2026-01-01T10:00")).toBeNull();
    expect(toMs("2026-01-01T10:00:00+02:00")).toBe(Date.UTC(2026, 0, 1, 8));
  });
});

describe("formatValue", () => {
  it("handles numbers", () => {
    expect(formatValue(NaN, {}, 0)).toBe("—");
    expect(formatValue(Infinity, { format: "percent" }, 0)).toBe("—");
    expect(formatValue(1234567.891, { digits: 2 }, 0)).toBe("1,234,567.89");
    expect(formatValue(1234.5, {}, 0)).toBe("1,234.5");
    expect(formatValue(3, { digits: 2 }, 0)).toBe("3.00");
  });
  it("handles percent", () => {
    expect(formatValue(0.42, { format: "percent" }, 0)).toBe("42%");
    expect(formatValue(0.4234, { format: "percent", digits: 1 }, 0)).toBe("42.3%");
  });
  it("handles age and time", () => {
    expect(formatValue(1000, { format: "age" }, 13_000)).toBe("12 s");
    expect(formatValue(Date.now(), { format: "time" }, 0)).toMatch(/^\d{2}:\d{2}$/);
  });
  it("kept formatters give the same text as a new one each time, in any order of kinds and digits", () => {
    const fresh = (n: number, percent: boolean, digits?: number) => new Intl.NumberFormat("en-US", {
      ...(percent ? { style: "percent" as const } : {}),
      ...(digits === undefined ? { maximumFractionDigits: percent ? 2 : 20 } : { minimumFractionDigits: digits, maximumFractionDigits: digits }),
    }).format(n);
    for (const n of [0.4234, 1234567.891, -3, 0.000012345]) {
      for (const digits of [undefined, 0, 2, 2, 6]) {
        expect(formatValue(n, { format: "percent", digits }, 0)).toBe(fresh(n, true, digits));
        expect(formatValue(n, { digits }, 0)).toBe(fresh(n, false, digits));
        expect(formatValue(n, { format: "number", digits }, 0)).toBe(fresh(n, false, digits));
      }
    }
  });
  it("makes one formatter per kind and digits, then reuses it", () => {
    const made = vi.spyOn(Intl, "NumberFormat");
    try {
      formatValue(1.5, { digits: 5 }, 0);
      formatValue(1.5, { format: "percent", digits: 5 }, 0);
      const first = made.mock.calls.length;
      expect(first).toBeLessThanOrEqual(2);
      for (let i = 0; i < 50; i++) {
        formatValue(i, { digits: 5 }, 0);
        formatValue(i, { format: "number", digits: 5 }, 0);
        formatValue(i / 100, { format: "percent", digits: 5 }, 0);
      }
      expect(made.mock.calls.length).toBe(first);
    } finally {
      made.mockRestore();
    }
  });
});

describe("ageText", () => {
  it("picks the unit", () => {
    expect(ageText(12_000)).toBe("12 s");
    expect(ageText(6 * 60_000)).toBe("6 min");
    expect(ageText(5 * 3_600_000)).toBe("5 h");
    expect(ageText(3 * 86_400_000)).toBe("3 d");
    expect(ageText(-5000)).toBe("0 s");
  });
});

describe("safeLink", () => {
  it("refuses unsafe links", () => {
    for (const h of ["http://a.com", "https://u@a.com", "https://u:p@a.com", "https://a.com:8443/x", "javascript:x", 5, "nope"]) {
      expect(safeLink(h)).toBeNull();
    }
  });
  it("accepts https", () => {
    expect(safeLink("https://a.com:443/p")).toEqual({ href: "https://a.com/p", host: "a.com", path: "/p" });
    const v = safeLink("https://bücher.example/a?q=1#h");
    expect(v?.host).toBe("xn--bcher-kva.example");
    expect(v?.path).toBe("/a");
  });
  it("cuts a long path", () => {
    const v = safeLink("https://a.com/" + "p".repeat(100));
    expect(v?.path.length).toBe(60);
    expect(v?.path.endsWith("…")).toBe(true);
  });
});

describe("valueView", () => {
  const o = { cap: 80 };
  it("keeps markup as text", () => {
    expect(valueView("<script>x</script>", o, 0).text).toBe("<script>x</script>");
  });
  it("shows a dash for other shapes", () => {
    expect(valueView([1, 2], o, 0).text).toBe("—");
    expect(valueView(undefined, o, 0).text).toBe("—");
    expect(valueView(null, o, 0).text).toBe("—");
    expect(valueView(true, o, 0).text).toBe("—");
  });
  it("formats numbers", () => {
    expect(valueView(1234, o, 0)).toEqual({ text: "1,234", tone: null, link: null, since: null });
  });
  it("reads objects", () => {
    const v = valueView({ text: "up", tone: "ok", href: "https://a.com/x", since: 5 }, o, 0);
    expect(v).toEqual({ text: "up", tone: "ok", link: { href: "https://a.com/x", host: "a.com", path: "/x" }, since: 5 });
    expect(valueView({ text: "x", tone: "red", href: "http://a.com" }, o, 0)).toMatchObject({ tone: null, link: null });
    expect(valueView({ at: 1000 }, { ...o, format: "age" }, 61_000).text).toBe("1 min");
    expect(valueView({ at: Date.now() }, o, 0).text).toMatch(/^\d{2}:\d{2}$/);
    expect(valueView({ at: "bad" }, o, 0).text).toBe("—");
    expect(valueView({ tone: "ok" }, o, 0).text).toBe("—");
  });
  it("reads times from numbers and ISO strings", () => {
    expect(valueView("2026-01-01T00:00:00Z", { ...o, format: "age" }, Date.UTC(2026, 0, 1) + 90_000).text).toBe("1 min");
    expect(valueView(1000, { ...o, format: "age" }, 4000).text).toBe("3 s");
  });
  it("keeps a loose label as text with a time format", () => {
    expect(valueView("build 5", { cap: 80, format: "age" }, 0).text).toBe("build 5");
  });
  it("cleans and cuts text", () => {
    expect(valueView("a‮b", o, 0).text).toBe("ab");
    expect(valueView("x".repeat(90), o, 0).text.length).toBe(80);
  });
});

describe("seriesPoints", () => {
  const H = 3_600_000;
  it("keeps finite numbers in the window", () => {
    const now = 100 * H;
    const hist = [
      { at: now - 3 * H, data: { v: 1 } },
      { at: now - 1.5 * H, data: { v: "x" } },
      { at: now - 1 * H, data: { v: 2 } },
      { at: now, data: { v: NaN } },
    ];
    expect(seriesPoints(hist, "v", 2, now)).toEqual({ points: [[now - H, 2]], first: now - H });
    expect(seriesPoints([], "v", 2, now)).toEqual({ points: [], first: null });
  });
  it("sorts the points by time; first is the earliest", () => {
    const now = 100 * H;
    const hist = [
      { at: now - 1 * H, data: { v: 3 } },
      { at: now - 3 * H, data: { v: 1 } },
      { at: now - 2 * H, data: { v: 2 } },
    ];
    expect(seriesPoints(hist, "v", 6, now)).toEqual({ points: [[now - 3 * H, 1], [now - 2 * H, 2], [now - H, 3]], first: now - 3 * H });
  });
  it("keeps a point up to FUTURE_SLACK_MS after now (a browser clock behind the server); leaves out a later one", () => {
    expect(FUTURE_SLACK_MS).toBe(60_000);
    const now = 100 * H;
    const hist = [
      { at: now - 2 * H, data: { v: 1 } },
      { at: now + H, data: { v: 9 } },
      { at: now + 2 * 60_000, data: { v: 7 } },
      { at: now + FUTURE_SLACK_MS + 1, data: { v: 6 } },
      { at: now, data: { v: 2 } },
      { at: now + 5_000, data: { v: 3 } },
      { at: now + FUTURE_SLACK_MS, data: { v: 4 } },
    ];
    expect(seriesPoints(hist, "v", 6, now)).toEqual({
      points: [[now - 2 * H, 1], [now, 2], [now + 5_000, 3], [now + FUTURE_SLACK_MS, 4]],
      first: now - 2 * H,
    });
  });
  it("thins about 2 MB of history", () => {
    const now = 1_000_000_000;
    const hist = Array.from({ length: 20_000 }, (_, i) => ({
      at: now - (20_000 - i) * 1000,
      data: { a: { b: i % 7 === 0 ? "str" : i }, pad: "x".repeat(90) },
    }));
    expect(JSON.stringify(hist).length).toBeGreaterThan(2_000_000);
    const r = seriesPoints(hist, "a.b", 168, now);
    expect(r.points.length).toBeLessThanOrEqual(500);
    expect(r.points.some(([, v]) => typeof v !== "number")).toBe(false);
    expect(r.points[r.points.length - 1]).toEqual([hist[19_998].at, 19_998]);
    expect(r.first).toBe(r.points[0][0]);
    expect(r.first).toBe(hist[1].at);
  });
});

describe("narrowSpans", () => {
  const single = (spark?: number): PartSlot => ({ ok: true, part: { type: "stats", items: [{ label: "a", from: "a", spark }] } });
  const state: PartSlot = { ok: true, part: { type: "state", from: "a" } };
  const chart: PartSlot = { ok: true, part: { type: "chart", from: "a", hours: 1 } };
  const bad: PartSlot = { ok: false, problem: "x", span: 1 };
  it("pairs runs of single stats", () => {
    expect(narrowSpans([state, single(), single(), single(), chart])).toEqual([2, 1, 1, 2, 2]);
    expect(narrowSpans([single(), single()])).toEqual([1, 1]);
    expect(narrowSpans([single(), bad, single()])).toEqual([2, 2, 2]);
    expect(narrowSpans([])).toEqual([]);
  });
  it("gives a spark stat a full row", () => {
    expect(narrowSpans([single(24)])).toEqual([2]);
    const multi: PartSlot = { ok: true, part: { type: "stats", items: [{ label: "a", from: "a" }, { label: "b", from: "b" }] } };
    expect(narrowSpans([multi, single(), single()])).toEqual([2, 1, 1]);
  });
});

describe("keptColumns", () => {
  const col = (lens: number[], right = false) => ({ right, lens });

  it("a text column of short values keeps one line when another text column takes the wrap", () => {
    expect(KEEP_CHARS).toBe(16);
    expect(keptColumns([col([35, 17]), col([7, 16]), col([6, 3], true)])).toEqual([false, true, false]);
  });

  it("one value over the limit: the column wraps as before", () => {
    expect(keptColumns([col([35]), col([7, 17])])).toEqual([false, false]);
  });

  it("a table of short text columns only stays as it is", () => {
    expect(keptColumns([col([7, 4]), col([9, 12]), col([3], true)])).toEqual([false, false, false]);
  });

  it("a right column is never in the count: it has its own rule", () => {
    expect(keptColumns([col([4], true), col([40], true)])).toEqual([false, false]);
    expect(keptColumns([col([40]), col([4], true)])).toEqual([false, false]);
  });
});

describe("pageLayers", () => {
  const slot = (part: Part): PartSlot => ({ ok: true, part });
  const item = { label: "a", from: "a" };
  const one = (span = 1) => slot({ type: "stats", span, items: [item] });
  const three = (span = 1) => slot({ type: "stats", span, items: [item, item, item] });
  const chart = (span = 1) => slot({ type: "chart", span, from: "a", hours: 6 });
  const state = (span = 1) => slot({ type: "state", span, from: "a" });
  const kv = (span = 1) => slot({ type: "kv", span, from: "a" });
  const text = (span = 1) => slot({ type: "text", span, value: "a" });
  const buttons = slot({ type: "buttons", items: [{ label: "Run", action: "run" }] });
  const acts = slot({ type: "state", from: "a", acts: [{ label: "Run", action: "run" }] });
  const form = slot({ type: "form", action: "run", submit: "Run", fields: [{ name: "n", label: "N", kind: "text" }] });
  const bad: PartSlot = { ok: false, problem: "x", span: 1 };

  it("the stage takes the whole rows of numbers, charts, states and texts from the start", () => {
    expect(pageLayers([one(), one(), chart(2), kv(2)], 2).stage).toBe(3);
    expect(pageLayers([state(2), text(2), one(2), kv(2), one(2)], 2).stage).toBe(3);
    // The second row has a list in it: the row goes on the sheet with all its parts.
    expect(pageLayers([one(2), chart(), kv()], 2).stage).toBe(1);
    // A part that does not fit starts the next row.
    expect(pageLayers([one(2), one(2), one(1), kv(3)], 4).stage).toBe(2);
    expect(pageLayers([one(), bad], 1).stage).toBe(1);
  });

  it("with no number or chart in front there is no stage", () => {
    expect(pageLayers([], 2)).toEqual({ still: false, stage: 0, hero: null });
    expect(pageLayers([state(), text(), kv()], 1)).toEqual({ still: false, stage: 0, hero: null });
    expect(pageLayers([kv(), one()], 1).stage).toBe(0);
    expect(pageLayers([bad, one()], 1).stage).toBe(0);
  });

  it("the hero is the first stats part, with its row, when it has one number or a row of its own", () => {
    expect(pageLayers([one(), one(), kv(2)], 2).hero).toEqual({ at: 0, from: 0, to: 2 });
    expect(pageLayers([state(2), one(), chart()], 2).hero).toEqual({ at: 1, from: 1, to: 3 });
    expect(pageLayers([chart(2), three(2)], 2).hero).toEqual({ at: 1, from: 1, to: 2 });
    // Several numbers with a neighbour: no room for a large one.
    expect(pageLayers([three(), chart()], 2).hero).toBeNull();
    // The first number is on the sheet: the stage has a chart only.
    expect(pageLayers([chart(2), one(), kv()], 2)).toEqual({ still: false, stage: 1, hero: null });
  });

  it("a page with a button, a form or an act is still: the same layers and no hero", () => {
    for (const control of [buttons, acts, form]) {
      expect(pageLayers([one(), kv(), control], 1)).toEqual({ still: true, stage: 1, hero: null });
    }
    // A control ends the stage, but a state with acts is a state.
    expect(pageLayers([one(), buttons, one()], 1).stage).toBe(1);
    expect(pageLayers([acts, one(), kv()], 1).stage).toBe(2);
  });

  it("a span is never over the columns; a wrong part keeps the span of the file", () => {
    expect(spanOf(one(4), 2)).toBe(2);
    expect(spanOf(slot({ type: "kv", from: "a" }), 3)).toBe(1);
    expect(spanOf({ ok: false, problem: "x", span: 3 }, 4)).toBe(3);
  });
});

describe("barValues", () => {
  const M = 60_000;
  const T = Date.UTC(2026, 11, 1, 12, 0, 0);

  it("one bar per step, its value the last one of the step, null for a step with no value", () => {
    // 6 hours: steps of 15 minutes.
    const points: [number, number][] = [[T, 1], [T + 5 * M, 2], [T + 14 * M, 3], [T + 31 * M, 4]];
    expect(barValues(points, 6)).toEqual([3, null, 4]);
    expect(barValues([], 6)).toEqual([]);
    expect(barValues([[T, 7]], 168)).toEqual([7]);
  });

  it("the steps that the guide names: an hour for a day, 6 hours for a week", () => {
    const span = (hours: number) => barValues([[T - hours * 60 * M, 1], [T, 2]], hours).length - 1;
    expect([span(24), span(168)]).toEqual([24, 28]);
  });

  it("never more than BAR_MAX bars, and the newest ones stay", () => {
    for (const hours of [1, 2, 6, 12, 24, 48, 72, 100, 168]) {
      const every = (hours * 60 * M) / 400;
      const points = Array.from({ length: 401 }, (_, i): [number, number] => [T - (400 - i) * every, i]);
      const bars = barValues(points, hours);
      expect(bars.length, `${hours} h`).toBeLessThanOrEqual(BAR_MAX);
      expect(bars.length, `${hours} h`).toBeGreaterThanOrEqual(8);
      expect(bars.at(-1)).toBe(400);
    }
  });

  it("the steps start at round times: a later clock does not move a full step", () => {
    const points = Array.from({ length: 25 }, (_, i): [number, number] => [T + i * 60 * M, i]);
    const first = barValues(points.slice(0, 20), 24);
    const later = barValues(points.slice(0, 21), 24);
    expect(later.slice(0, first.length)).toEqual(first);
  });
});
