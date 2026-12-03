import { describe, expect, it, vi } from "vitest";
import type { PartSlot } from "../../server/widgets/parts";
import { ageText, cleanText, FUTURE_SLACK_MS, formatValue, KEEP_CHARS, keptColumns, narrowSpans, safeLink, seriesPoints, toMs, valueView } from "./parts";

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
