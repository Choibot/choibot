import { describe, it, expect, vi, beforeEach } from "vitest";

// A fake helper: every read of a file is one counted call, and no file is there.
const counter = vi.hoisted(() => ({ n: 0 }));
vi.mock("../chief/hardened.js", async (orig) => ({ ...(await orig<object>()), helperSpawn: () => true }));
vi.mock("./sessionread.js", async (orig) => ({
  ...(await orig<object>()),
  openTranscript: async () => { counter.n++; return null; },
  readCalls: () => counter.n,
}));

import { clearSubagentSummaries, hasLaterSubagents, subagentStates } from "./subagents.js";

const ids = Array.from({ length: 6 }, (_, i) => `e${String(i).padStart(7, "0")}`);
const ctx = { alive: true, now: 1 };
beforeEach(() => { clearSubagentSummaries(); counter.n = 0; });

describe("subagentStates: the helper calls of one request", () => {
  it("`calls` limits what first looks cost; the rest waits for a later request", async () => {
    await subagentStates("/x/s.jsonl", ids, ctx, undefined, { calls: 5, max: ids.length });
    expect(counter.n).toBe(4); // two sub-agents at 2 calls (meta and file); the third would pass the budget
    expect(hasLaterSubagents("/x/s.jsonl")).toBe(true);
  });

  it("a bigger `calls` reads more in one request", async () => {
    await subagentStates("/x/s.jsonl", ids, ctx, undefined, { calls: 36, max: ids.length });
    expect(counter.n).toBe(12);
    expect(hasLaterSubagents("/x/s.jsonl")).toBe(false);
  });

  it("an id the `max` cut stays for the next request", async () => {
    const [x, y] = ids;
    // x is left for later (a budget of 0 calls), then a request with max 1 names y: x is cut.
    await subagentStates("/x/s.jsonl", [x], ctx, undefined, { calls: 0, max: 1 });
    await subagentStates("/x/s.jsonl", [y], ctx, undefined, { calls: 36, max: 1 });
    expect(hasLaterSubagents("/x/s.jsonl")).toBe(true);
    expect(hasLaterSubagents("/x/s.jsonl", [x])).toBe(true);
    expect(hasLaterSubagents("/x/s.jsonl", [y])).toBe(false); // the list of y has nothing to wait for
    counter.n = 0;
    await subagentStates("/x/s.jsonl", [], ctx, undefined, { calls: 36 });
    expect(counter.n).toBe(2); // x was kept: its meta file and its file are looked at
  });
});
