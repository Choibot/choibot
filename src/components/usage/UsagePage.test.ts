// src/components/usage/UsagePage.test.ts — the states of the Usage page: no answer yet, the first
// count, no tokens, one day, 30 days; the TypeSafe card only when the report has the checks; and
// the Tokens / Cost switch: the cost of each row, "no price", the work items by cost.
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { UsageReport } from "../../lib/tokens";
import { UsageBody, UsagePage } from "./UsagePage";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const M = 1_000_000;
const DAY_MS = 86_400_000;
const days = (n: number, last: string) => {
  const end = Date.parse(`${last}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(end - (n - 1 - i) * DAY_MS).toISOString().slice(0, 10));
};
// Tokens and their cost: Opus 5.5 prices for the made-up rows (new × 4 + read × 0.20 per million).
const T = (nw: number, read: number) => ({ nw, read, usd: { nw: (nw * 4) / M, read: (read * 0.2) / M }, unpriced: 0 });
// Tokens of a model with no list price: no cost.
const U = (nw: number, read: number) => ({ nw, read, usd: { nw: 0, read: 0 }, unpriced: nw + read });
const empty = (n: 7 | 30, state: UsageReport["state"] = "ready"): UsageReport => ({
  state, days: n, today: "2026-12-10", total: 0, before: null, nw: 0, read: 0, split: { sent: 0, cache: 0, out: 0 },
  usd: { nw: 0, read: 0 }, usdBefore: null, unpriced: 0, pricesRead: "2026-12-10",
  perDay: days(n, "2026-12-10").map((day) => ({ day, ...T(0, 0) })), areas: [], models: [], items: [], costItems: [], more: 0, checks: null,
});
const body = (report: UsageReport | null, why: "needs-pairing" | "failed" | null = null, n: 7 | 30 = 7, cost = false) =>
  renderToStaticMarkup(createElement(UsageBody, { report, why, days: n, cost }));

// One day with tokens: one area (the lead alone), one model, no work item, no checks.
function oneDay(): UsageReport {
  const r = empty(7);
  r.perDay[6] = { day: "2026-12-10", ...T(4 * M, 37.6 * M) };
  Object.assign(r, { total: 41.6 * M, ...T(4 * M, 37.6 * M), split: { sent: 1 * M, cache: 2.5 * M, out: 0.5 * M } });
  r.areas = [{ kind: "area", area: "web", ...T(4 * M, 37.6 * M), lead: T(4 * M, 37.6 * M) }];
  r.models = [{ label: "Opus 5.5", ...T(4 * M, 37.6 * M) }];
  return r;
}

// 30 days: each day has tokens, every kind of row, 7 work items (5 shown), the checks.
function month(): UsageReport {
  const r = empty(30);
  r.perDay = r.perDay.map((d, i) => ({ ...d, ...T((1 + (i % 3)) * M, 10 * M) }));
  const nw = r.perDay.reduce((a, d) => a + d.nw, 0);
  Object.assign(r, { total: nw + 300 * M, ...T(nw, 300 * M), before: (nw + 300 * M) / 0.92, split: { sent: nw / 2, cache: nw / 4, out: nw / 4 } });
  r.areas = [
    { kind: "area", area: "web", ...T(30 * M, 150 * M), lead: T(10 * M, 50 * M), workers: { n: 2, ...T(15 * M, 90 * M) }, subs: T(5 * M, 10 * M) },
    { kind: "master", ...T(10 * M, 80 * M) },
    { kind: "coordinator", ...T(5 * M, 40 * M) },
    { kind: "other", ...T(3 * M, 30 * M) },
  ];
  r.models = [{ label: "Opus 5.5", ...T(40 * M, 250 * M) }, { label: "Codex", ...U(8 * M, 50 * M) }];
  r.items = Array.from({ length: 5 }, (_, i) => ({ area: "web", title: `Item ${i + 1}`, ...T((6 - i) * M, 10 * M) }));
  r.costItems = [{ area: "web", title: "Costly item", ...T(9 * M, 0) }, ...r.items.slice(0, 4)];
  r.more = 2;
  r.checks = { wake: 3, back: 2, avg: 65_000, saved: 195_000 };
  return r;
}

describe("the Usage page", () => {
  it("no answer yet: nothing; a device that is not paired, or a server that does not answer: one line", () => {
    expect(body(null)).toBe("");
    expect(body(null, "needs-pairing")).toContain("This page is for a paired device.");
    expect(body(null, "failed")).toContain("Your server did not answer. The page tries again.");
  });

  it("the first count: one line, no card", () => {
    const html = body(empty(7, "first"));
    expect(html).toContain("The tokens of past work are being counted.");
    expect(html).not.toContain("Tokens used");
  });

  it("no tokens in the period: one line with the days", () => {
    expect(body(empty(7))).toContain("No tokens were used in the last 7 days.");
    expect(body(empty(30), null, 30)).toContain("No tokens were used in the last 30 days.");
  });

  it("one day: the total, the two tones, a weekday under each column, no trend, no TypeSafe card", () => {
    const html = body(oneDay());
    expect(html).toContain(">Tokens used<");
    expect(html).toContain(">41.6 M<");
    expect(html).toMatch(/>New<\/span><b>4\.0 M</);
    expect(html).toMatch(/>Read again<\/span><b>37\.6 M</);
    expect(html).toContain("Read again is text the model saw before. It costs much less than new text.");
    // Tokens: no cost, no "$", no estimate words.
    expect(html).not.toContain("$");
    expect(html).not.toContain("estimate");
    expect(html).toContain("What counts as new");
    expect(html).toMatch(/Sent to the model<\/span><b>1\.0 M/);
    expect(html).toContain('aria-label="Thu 10 Dec: 41.6 M in all, 4.0 M new"');
    for (const wd of ["Fri", "Sat", "Sun", "Mon", "Tue", "Wed", "Thu"]) expect(html).toContain(`>${wd}</span>`);
    expect(html).not.toContain("days before");
    expect(html).not.toContain("TypeSafe");
    expect(html).not.toContain("data-usage-checks");
    expect(html).not.toContain("Work items");
    // The lead's area folds open to its one part.
    expect(html).toMatch(/<details[^>]*>\s*<summary[^>]*>[\s\S]*data-lead-avatar="web"[\s\S]*>web<\/span>/);
    expect(html).toMatch(/>Lead<\/span>/);
    expect(html).not.toContain("worker");
  });

  it("30 days: a label each 7th day, the trend, every kind of row, the checks with \"about\" and the formula", () => {
    const html = body(month(), null, 30);
    expect(html.match(/class="[^"]*xl[^"]*" aria-hidden="true">\d+ (Nov|Dec)</g)).toHaveLength(5);
    expect(html).toContain("11 Nov<");
    expect(html).toContain("8 % less than the 30 days before");
    expect(html).toMatch(/>Lead<\/span>[\s\S]*>2 workers<\/span>[\s\S]*>Sub-agents<\/span>/);
    expect(html).toMatch(/>Fleet master<[\s\S]*>Coordinator<[\s\S]*>Other agents</);
    expect(html).toMatch(/>Opus 5\.5<[\s\S]*>Codex</);
    expect(html).toContain("TypeSafe checks");
    expect(html).toMatch(/Wake-ups not needed<\/span><b>3</);
    expect(html).toMatch(/Tickets sent back to fix<\/span><b>2</);
    expect(html).toMatch(/Tokens saved<\/span><span[^>]*><em>about<\/em>195 K/);
    expect(html).toContain("3 wake-ups × 65 K, the average size of a wake-up");
    expect(html).toContain("Work items");
    for (let i = 1; i <= 5; i++) expect(html).toContain(`>Item ${i}<`);
    expect(html).toContain("+2 more");
  });

  it("the checks: no saved line with no wake-up, one wake-up in the singular", () => {
    const r = month();
    r.checks = { wake: 0, back: 4, avg: 65_000, saved: 0 };
    expect(body(r, null, 30)).not.toContain("Tokens saved");
    r.checks = { wake: 1, back: 0, avg: 65_000, saved: 65_000 };
    expect(body(r, null, 30)).toContain("1 wake-up × 65 K, the average size of a wake-up");
    r.checks = null;
    expect(body(r, null, 30)).not.toContain("TypeSafe");
  });

  it("the head: the title and the 7 / 30 days switch, on the desktop and on the phone", () => {
    const desk = renderToStaticMarkup(createElement(UsagePage, {}));
    expect(desk).toMatch(/<h1[^>]*>Usage<\/h1>/);
    expect(desk).toMatch(/aria-pressed="true"[^>]*>7 days</);
    expect(desk).toMatch(/aria-pressed="false"[^>]*>30 days</);
    expect(desk).not.toContain("data-phone");
    const phone = renderToStaticMarkup(createElement(UsagePage, { onBack: () => {} }));
    expect(phone).toContain("data-phone");
    expect(phone).toContain(">Usage<");
    expect(phone).toContain(">30 days<");
  });

  it("the head: the Tokens / Cost switch, on Tokens at first", () => {
    for (const el of [createElement(UsagePage, {}), createElement(UsagePage, { onBack: () => {} })]) {
      const html = renderToStaticMarkup(el);
      expect(html).toMatch(/role="group" aria-label="Numbers shown"/);
      expect(html).toMatch(/aria-pressed="true"[^>]*>Tokens</);
      expect(html).toMatch(/aria-pressed="false"[^>]*>Cost</);
    }
  });

  it("cost: the total \"about\", the cost of new and read again, the estimate words, the cost per day", () => {
    const html = body(oneDay(), null, 7, true);
    // 4 M new × 4 = 16; 37.6 M read again × 0.20 = 7.52.
    expect(html).toContain(">Cost at API prices<");
    expect(html).toMatch(/<em>about<\/em>\$23\.52</);
    expect(html).toMatch(/>New<\/span><b>\$16\.00</);
    expect(html).toMatch(/>Read again<\/span><b>\$7\.52</);
    expect(html).toContain("It is an estimate at the API list prices. A subscription has a fixed price.");
    expect(html).not.toContain("It does not include");
    expect(html).not.toContain("What counts as new");
    expect(html).not.toContain("Read again is text the model saw before.");
    expect(html).toContain('aria-label="Cost per day"');
    expect(html).toContain('aria-label="Thu 10 Dec: $23.52 in all, $16.00 new"');
    expect(html).toMatch(/>web<\/span>[\s\S]*>\$23\.52</);
    // A scale of at least 2 cents, never a tick of "<$0.01".
    const tiny = oneDay();
    tiny.perDay[6] = { day: "2026-12-10", ...T(1000, 0) };
    const small = body(tiny, null, 7, true);
    expect(small).toContain("<span>$0.02</span>");
    expect(small).toContain("<span>$0.01</span>");
  });

  it("cost: \"no price\" for a row of models with no list price, the tokens with no price, the work items by cost", () => {
    const r = month();
    r.unpriced = 58 * M;
    r.areas.push({ kind: "area", area: "api", ...U(1 * M, 2 * M), lead: U(1 * M, 2 * M) });
    // A row with only a part of its tokens with no price shows its cost.
    r.models.push({ label: "Mixed", nw: 2 * M, read: 0, usd: { nw: 4, read: 0 }, unpriced: 1 * M });
    const html = body(r, null, 30, true);
    expect(html).toContain("It does not include 58.0 M tokens of models with no list price.");
    expect(html).toMatch(/>Codex<\/span>[\s\S]*?>no price</);
    expect(html).toMatch(/>api<\/span>[\s\S]*?>no price</);
    expect(html).toMatch(/>Mixed<\/span>[\s\S]*?>\$4\.00</);
    // The rows with no price come last.
    expect(html.indexOf(">api<")).toBeGreaterThan(html.indexOf(">Other agents<"));
    // The work items by cost, and the same count of the rest.
    expect(html).toContain(">Costly item<");
    expect(html).not.toContain(">Item 5<");
    expect(html).toContain("+2 more");
    // The TypeSafe card stays in tokens.
    expect(html).toMatch(/Tokens saved<\/span><span[^>]*><em>about<\/em>195 K/);
    // In tokens, the work items by tokens.
    expect(body(r, null, 30)).not.toContain("Costly item");
  });
});

describe("the style of the day chart", () => {
  const css = readFileSync(new URL("./Usage.module.css", import.meta.url), "utf8");
  const px = (rule: string, prop: string) => Number(new RegExp(`^${rule.replace(/\./g, "\\.")} \\{[^}]*?[ {;]${prop}: (\\d+)px`, "m").exec(css)?.[1]);

  // A bar lower than its parts and the gap between them lets them out at the bottom, under zero.
  it("keeps a very small day on the zero line: the bar is never lower than its two parts", () => {
    expect(px(".bar", "min-height")).toBeGreaterThanOrEqual(px(".bar .r", "min-height") + px(".bar", "gap") + px(".bar .n", "min-height"));
  });
});
