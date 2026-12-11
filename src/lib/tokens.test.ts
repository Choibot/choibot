// src/lib/tokens.test.ts — the Usage page's words: the number format, the day labels, the trend
// line, the top of the day chart's scale, and the read of the report.
import { describe, expect, it } from "vitest";
import { chartTop, dayLabel, dayWords, fetchTokens, fm, fmTick, trendWords } from "./tokens";

describe("the numbers of the Usage page", () => {
  it("fm: millions with one decimal, whole millions from 100 M, thousands under 100 K", () => {
    expect(fm(41_640_000)).toBe("41.6 M");
    expect(fm(4_000_000)).toBe("4.0 M");
    expect(fm(128_400_000)).toBe("128 M");
    expect(fm(100_000)).toBe("100 K");
    expect(fm(195_000)).toBe("195 K");
    expect(fm(999_700)).toBe("1.0 M");
    expect(fm(65_000)).toBe("65 K");
    expect(fm(8_420)).toBe("8.4 K");
    expect(fm(0)).toBe("0");
  });

  it("the day in words, and the label under a column", () => {
    expect(dayWords("2026-12-08")).toBe("Tue 8 Dec");
    expect(dayWords("2026-01-01")).toBe("Thu 1 Jan");
    expect(dayLabel("2026-12-08", 3, 7)).toBe("Tue");
    expect(dayLabel("2026-12-08", 0, 30)).toBe("8 Dec");
    expect(dayLabel("2026-12-15", 7, 30)).toBe("15 Dec");
    expect(dayLabel("2026-12-09", 1, 30)).toBe("");
  });

  it("the trend: only when the period before has tokens", () => {
    expect(trendWords(112, 100, 7)).toEqual({ up: true, text: "12 % more than the 7 days before" });
    expect(trendWords(92, 100, 30)).toEqual({ up: false, text: "8 % less than the 30 days before" });
    expect(trendWords(100, 100, 7)).toEqual({ up: null, text: "The same as the 7 days before" });
    expect(trendWords(100, null, 7)).toBeNull();
    expect(trendWords(100, 0, 7)).toBeNull();
  });

  it("the top of the chart's scale is a round number over the highest day", () => {
    expect(chartTop(41_600_000)).toBe(50_000_000);
    expect(chartTop(50_000_000)).toBe(50_000_000);
    expect(chartTop(12_000_000)).toBe(20_000_000);
    expect(chartTop(2_100_000)).toBe(3_000_000);
    expect(chartTop(52_000_000)).toBe(60_000_000);
    expect(chartTop(7_200_000)).toBe(8_000_000);
    expect([fmTick(60_000_000), fmTick(30_000_000), fmTick(1_500_000), fmTick(100_000_000)]).toEqual(["60 M", "30 M", "1.5 M", "100 M"]);
    expect(chartTop(0)).toBe(1);
  });
});

describe("fetchTokens", () => {
  const answer = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as never;
  it("asks for the days, and gives the report", async () => {
    let url = "";
    const fetch = (async (u: string) => { url = u; return new Response(JSON.stringify({ state: "first" }), { status: 200 }); }) as never;
    expect(await fetchTokens(30, { fetch })).toEqual({ ok: true, report: { state: "first" } });
    expect(url).toBe("/api/usage/tokens?days=30");
  });
  it("403: a device that is not paired; other errors: failed", async () => {
    expect(await fetchTokens(7, { fetch: answer(403) })).toEqual({ ok: false, why: "needs-pairing" });
    expect(await fetchTokens(7, { fetch: answer(500) })).toEqual({ ok: false, why: "failed" });
    expect(await fetchTokens(7, { fetch: (async () => { throw new Error("down"); }) as never })).toEqual({ ok: false, why: "failed" });
  });
});
