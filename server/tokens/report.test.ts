import { describe, expect, it } from "vitest";
import type { AgentInfo, Owner } from "./finder.js";
import type { FileDays, Part } from "./reader.js";
import { buildReport, modelLabel, type ReportOpts } from "./report.js";
import type { FileEntry, RollupState } from "./rollup.js";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const P = (i: number, cw = 0, cr = 0, out = 0, long = 0): Part => [i, cw, cr, out, 1, 0, long];
const PROMPTS = (n: number): Part => [0, 0, 0, 0, 0, n, 0];

let n = 0;
const fe = (o: Owner, d: FileDays): FileEntry => ({ p: `/f${n++}`, sz: 1, mt: 1, c: { pos: 1, open: [] }, d, o, r: 1, ck: 0, gr: 0 });

function state(files: FileEntry[], agents: Record<string, AgentInfo> = {}, from = "2026-10-09"): RollupState {
  return { v: 2, firstDone: true, passes: 1, from, files: Object.fromEntries(files.map((f, i) => [`1:${i}`, f])), sessions: {}, agents };
}
const opts = (o: Partial<ReportOpts> = {}): ReportOpts => ({ days: 7, now: NOW, checks: { wake: 0, back: 0 }, checksOn: false, ...o });

const LEAD: Owner = { agent: "L", kind: "lead", area: "web" };
const W1: Owner = { agent: "W1", kind: "worker", area: "web" };
const W2: Owner = { agent: "W2", kind: "worker", area: "web" };
const API_LEAD: Owner = { agent: "L2", kind: "lead", area: "api" };
const MASTER: Owner = { agent: "M", kind: "master" };
const COORD: Owner = { agent: "C", kind: "coordinator" };
const LOOSE: Owner = { kind: "other" };

describe("buildReport", () => {
  it("is the first state until the first pass is done", () => {
    expect(buildReport(null, opts()).state).toBe("first");
    const st = state([fe(LEAD, { "2026-12-10": { "m|claude-opus-5-5": P(5) } })]);
    st.firstDone = false;
    const r = buildReport(st, opts());
    expect(r).toMatchObject({ state: "first", total: 0, areas: [], checks: null, today: "2026-12-10" });
  });

  it("with no record yet: ready, zero, 7 empty days", () => {
    const r = buildReport(state([]), opts());
    expect(r.state).toBe("ready");
    expect(r.total).toBe(0);
    expect(r.perDay.map((d) => d.day)).toEqual(["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]);
    expect(r.areas).toEqual([]);
    expect(r.before).toBe(0);
  });

  it("7 days: totals, the split of new, days, areas (lead / workers / sub-agents) and flat rows sorted by value", () => {
    const st = state([
      fe(LEAD, { "2026-12-09": { "m|claude-opus-5-5": P(10, 20, 100, 5), "s|claude-opus-5-5": P(1, 0, 9, 0) } }),
      fe(W1, { "2026-12-10": { "m|claude-sonnet-5-5": P(30, 0, 300, 10) } }),
      fe(W2, { "2026-12-04": { "m|claude-sonnet-5-5": P(2, 0, 0, 0) } }),
      fe(API_LEAD, { "2026-12-10": { "m|claude-opus-5-5": P(1, 0, 0, 0) } }),
      fe(MASTER, { "2026-12-08": { "m|claude-opus-5-5": P(50, 0, 0, 0), "s|claude-haiku-5-5": P(4, 0, 0, 0) } }),
      fe(COORD, { "2026-12-08": { "m|claude-opus-5-5": P(3, 0, 0, 0) } }),
      fe(LOOSE, { "2026-12-07": { "m|other": P(7, 0, 0, 0) } }),
      // Out of the period: the day before it, and a day after today.
      fe(W1, { "2026-12-03": { "m|claude-opus-5-5": P(1000, 0, 0, 0) }, "2026-12-11": { "m|claude-opus-5-5": P(1000, 0, 0, 0) } }),
    ]);
    const r = buildReport(st, opts());
    expect(r.split).toEqual({ sent: 108, cache: 20, out: 15 });
    expect(r.nw).toBe(143);
    expect(r.read).toBe(409);
    expect(r.total).toBe(552);
    expect(r.before).toBe(1000);
    expect(r.perDay.find((d) => d.day === "2026-12-09")).toMatchObject({ day: "2026-12-09", nw: 36, read: 109 });
    expect(r.perDay.find((d) => d.day === "2026-12-04")).toMatchObject({ day: "2026-12-04", nw: 2, read: 0 });
    expect(r.areas).toMatchObject([
      { kind: "area", area: "web", nw: 78, read: 409, lead: { nw: 35, read: 100 }, workers: { nw: 42, read: 300, n: 2 }, subs: { nw: 1, read: 9 } },
      { kind: "master", nw: 54, read: 0 },
      { kind: "other", nw: 7, read: 0 },
      { kind: "coordinator", nw: 3, read: 0 },
      { kind: "area", area: "api", nw: 1, read: 0, lead: { nw: 1, read: 0 } },
    ]);
    expect(r.areas[4]).not.toHaveProperty("workers");
    expect(r.models).toMatchObject([
      { label: "Sonnet 5.5", nw: 42, read: 300, unpriced: 0 },
      { label: "Opus 5.5", nw: 90, read: 109, unpriced: 0 },
      { label: "Other", nw: 7, read: 0, unpriced: 7 },
      { label: "Haiku 5.5", nw: 4, read: 0, unpriced: 0 },
    ]);
    expect(r.unpriced).toBe(7);
    expect(r.areas.find((a) => a.kind === "other")!.unpriced).toBe(7);
    expect(r.areas.find((a) => a.area === "web")!.unpriced).toBe(0);
  });

  it("the cost at the API prices: totals, days, areas, models, items; the long write, the tier, and no cost for a model with no price", () => {
    const M = 1_000_000;
    const agents: Record<string, AgentInfo> = { W1: { k: "worker", ar: "web", it: "web/i1", ti: "Item 1" } };
    const st = state([
      // Opus 5.5: 1M new × 4 + 0.6M write × 5 + 0.4M long write × 8 + 0.1M out × 20 = 12.2; 10M read × 0.20 = 2.
      fe(LEAD, { "2026-12-09": { "m|claude-opus-5-5": P(M, M, 10 * M, M / 10, 0.4 * M) } }),
      fe(W1, {
        "2026-12-10": {
          // Haiku 5.5 over the tier: 0.2M × 0.50 + 0.01M × 2.50 = 0.125; under it: 0.05M × 0.10 + 0.01M × 0.50 = 0.01.
          "m|claude-haiku-5-5|hi": P(0.2 * M, 0, 0, 0.01 * M),
          "m|claude-haiku-5-5": P(0.05 * M, 0, 0, 0.01 * M),
          // gpt-6.2-astra: 0.1M × 8 + 0.01M write × 10 + 0.01M out × 40 = 1.3; 1M cached × 0.40 = 0.4.
          "s|gpt-6.2-astra": P(0.1 * M, 0.01 * M, M, 0.01 * M),
          // A dated name has the price of its model: 1M × 3.
          "m|claude-sonnet-4-5-20250929": P(M),
          "m|other": P(5000),
          "m|gpt-5.1-codex": P(1000),
        },
      }),
      // The period before: 1M × 4.
      fe(W2, { "2026-12-03": { "m|claude-opus-5-5": P(M) } }),
    ], agents);
    const r = buildReport(st, opts());
    expect(r.usd).toEqual({ nw: 16.635, read: 2.4 });
    expect(r.usdBefore).toBe(4);
    expect(r.unpriced).toBe(6000);
    expect(r.pricesRead).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.perDay.find((d) => d.day === "2026-12-09")!.usd).toEqual({ nw: 12.2, read: 2 });
    expect(r.perDay.find((d) => d.day === "2026-12-10")!.usd).toEqual({ nw: 4.435, read: 0.4 });
    const web = r.areas.find((a) => a.area === "web")!;
    expect(web.usd).toEqual({ nw: 16.635, read: 2.4 });
    expect(web.lead!.usd).toEqual({ nw: 12.2, read: 2 });
    expect(web.workers!.usd).toEqual({ nw: 3.135, read: 0 });
    expect(web.subs!.usd).toEqual({ nw: 1.3, read: 0.4 });
    const model = (label: string) => r.models.find((m) => m.label === label)!;
    expect(model("Haiku 5.5").usd).toEqual({ nw: 0.135, read: 0 });
    expect(model("Haiku 5.5").nw).toBe(270_000);
    expect(model("Sonnet 4.5").usd).toEqual({ nw: 3, read: 0 });
    expect(model("gpt-6.2-astra").usd).toEqual({ nw: 1.3, read: 0.4 });
    expect(model("Other")).toMatchObject({ unpriced: 5000, usd: { nw: 0, read: 0 } });
    expect(model("gpt-5.1-codex")).toMatchObject({ unpriced: 1000, usd: { nw: 0, read: 0 } });
    expect(model("Opus 5.5").unpriced).toBe(0);
    // Each row counts its tokens with no price: the workers' row, the area, the day, the item.
    expect(web.workers!.unpriced).toBe(6000);
    expect(web.lead!.unpriced).toBe(0);
    expect(web.unpriced).toBe(6000);
    expect(r.perDay.find((d) => d.day === "2026-12-10")!.unpriced).toBe(6000);
    expect(r.items).toMatchObject([{ title: "Item 1", usd: { nw: 4.435, read: 0.4 }, unpriced: 6000 }]);
    expect(r.costItems).toEqual(r.items);
  });

  it("the period before has no cost while its tokens are not known", () => {
    const st = state([fe(W1, { "2026-12-10": { "m|claude-opus-5-5": P(1_000_000) } })], {}, "2026-12-05");
    const r = buildReport(st, opts());
    expect(r.usd.nw).toBe(4);
    expect(r.usdBefore).toBeNull();
    expect(buildReport(null, opts())).toMatchObject({ usd: { nw: 0, read: 0 }, usdBefore: null, unpriced: 0 });
  });

  it("30 days: 30 days, with the period before it", () => {
    const st = state([fe(W1, {
      "2026-11-11": { "m|claude-opus-5-5": P(1) },
      "2026-11-10": { "m|claude-opus-5-5": P(2) },
      "2026-10-12": { "m|claude-opus-5-5": P(4) },
      "2026-10-11": { "m|claude-opus-5-5": P(8) },
    })]);
    const r = buildReport(st, opts({ days: 30 }));
    expect(r.days).toBe(30);
    expect(r.perDay).toHaveLength(30);
    expect(r.perDay[0].day).toBe("2026-11-11");
    expect(r.perDay[29].day).toBe("2026-12-10");
    expect(r.total).toBe(1);
    expect(r.before).toBe(6);
  });

  it("has no change line while the roll-up does not hold all of the period before", () => {
    const st = state([fe(W1, { "2026-12-10": { "m|x": P(1) } })], {}, "2026-12-05");
    expect(buildReport(st, opts()).before).toBeNull();
    st.from = "2026-11-27";
    expect(buildReport(st, opts()).before).toBe(0);
    delete st.from;
    expect(buildReport(st, opts()).before).toBeNull();
  });

  it("work items: the top 5 with their area, then the count of the rest; never the lead's own turns", () => {
    const agents: Record<string, AgentInfo> = { L: { k: "lead", ar: "web", it: "web/i0", ti: "Lead item" } };
    const files = [fe(LEAD, { "2026-12-10": { "m|x": P(999) } })];
    for (let i = 1; i <= 7; i++) {
      agents[`W${i}`] = { k: "worker", ar: "web", it: `web/i${i}`, ti: `Item ${i}` };
      files.push(fe({ agent: `W${i}`, kind: "worker", area: "web" }, { "2026-12-10": { "m|x": P(i * 10), "s|x": P(i) } }));
    }
    // Two workers of one item count together.
    agents.W8 = { k: "worker", ar: "web", it: "web/i1", ti: "Item 1" };
    files.push(fe({ agent: "W8", kind: "worker", area: "web" }, { "2026-12-10": { "m|x": P(100) } }));
    const r = buildReport(state(files, agents), opts());
    expect(r.items.map((i) => [i.title, i.area, i.nw])).toEqual([
      ["Item 1", "web", 111], ["Item 7", "web", 77], ["Item 6", "web", 66], ["Item 5", "web", 55], ["Item 4", "web", 44],
    ]);
    expect(r.more).toBe(2);
    expect(r.items.some((i) => i.title === "Lead item")).toBe(false);
    // The model "x" has no price: no cost, so the cost list keeps the order of the tokens.
    expect(r.costItems.map((i) => i.title)).toEqual(r.items.map((i) => i.title));
  });

  it("work items by cost: the top 5 by their cost, then by tokens when the cost is the same", () => {
    const agents: Record<string, AgentInfo> = {};
    const files: FileEntry[] = [];
    const add = (i: number, key: string, part: Part) => {
      agents[`W${i}`] = { k: "worker", ar: "web", it: `web/i${i}`, ti: `Item ${i}` };
      files.push(fe({ agent: `W${i}`, kind: "worker", area: "web" }, { "2026-12-10": { [key]: part } }));
    };
    // Many tokens of a model with no price: first by tokens, last by cost.
    add(1, "m|other", P(9_000_000));
    // Opus 5.5 at 4 per 1M new: 0.4, 0.8, 1.2.
    add(2, "m|claude-opus-5-5", P(100_000));
    add(3, "m|claude-opus-5-5", P(200_000));
    add(4, "m|claude-opus-5-5", P(300_000));
    // Sonnet 5.5 at 2 per 1M new: 1.2, the cost of item 4 with more tokens.
    add(5, "m|claude-sonnet-5-5", P(600_000));
    add(6, "m|claude-haiku-5-5", P(1000));
    const r = buildReport(state(files, agents), opts());
    expect(r.items.map((i) => i.title)).toEqual(["Item 1", "Item 5", "Item 4", "Item 3", "Item 2"]);
    expect(r.costItems.map((i) => i.title)).toEqual(["Item 5", "Item 4", "Item 3", "Item 2", "Item 6"]);
    expect(r.costItems[0].usd).toEqual({ nw: 1.2, read: 0 });
    expect(r.more).toBe(1);
  });

  it("the TypeSafe card: off and no count → none; on, or a count → the counts, the average wake-up and the saved tokens", () => {
    const st = state([
      fe(LEAD, { "2026-12-10": { "m|x": P(100, 0, 500, 0), "s|x": P(1000), p: PROMPTS(2) } }),
      fe(COORD, { "2026-12-09": { "m|x": P(200, 0, 0, 0), p: PROMPTS(2) } }),
      fe(W1, { "2026-12-10": { "m|x": P(5000), p: PROMPTS(9) } }),
    ]);
    expect(buildReport(st, opts()).checks).toBeNull();
    expect(buildReport(st, opts({ checksOn: true })).checks).toEqual({ wake: 0, back: 0, avg: 200, saved: 0 });
    expect(buildReport(st, opts({ checks: { wake: 3, back: 1 } })).checks).toEqual({ wake: 3, back: 1, avg: 200, saved: 600 });
    // No prompt in the period: no average, no saved number.
    const quiet = state([fe(W1, { "2026-12-10": { "m|x": P(1) } })]);
    expect(buildReport(quiet, opts({ checksOn: true, checks: { wake: 2, back: 0 } })).checks).toEqual({ wake: 2, back: 0, avg: null, saved: null });
  });

  it("names the models", () => {
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-sonnet-4-20250514")).toBe("Sonnet 4");
    expect(modelLabel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelLabel("claude-3-5-sonnet-20241022")).toBe("Sonnet 3.5");
    expect(modelLabel("other")).toBe("Other");
    expect(modelLabel("codex")).toBe("Codex");
    expect(modelLabel("gpt-5.1-codex")).toBe("gpt-5.1-codex");
  });
});
