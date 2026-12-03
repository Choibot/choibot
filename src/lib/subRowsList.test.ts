import { describe, it, expect, vi, afterEach } from "vitest";
import { SUBS_PAGE, subRows, subLine, fetchSubagents } from "./subAgents";
import type { SubagentState } from "./thread";

const sub = (id: string, over: Partial<SubagentState> = {}): SubagentState => ({ id, description: id, agentType: "t", state: "done", last: 1, ...over });

describe("subRows", () => {
  it("joins by id, the newer state wins, running first, then newest end first", () => {
    const server = [sub("a", { state: "done", end: 50, last: 50 }), sub("b", { state: "done", end: 90, last: 90 }), sub("c", { state: "running", last: 5, start: 1 })];
    const thread = { a: sub("a", { state: "done", end: 60, last: 60 }), d: sub("d", { state: "running", last: 7, start: 6 }) };
    expect(subRows(server, thread).map((r) => [r.id, r.end])).toEqual([["d", undefined], ["c", undefined], ["b", 90], ["a", 60]]);
  });
  it("works with no thread states", () => {
    expect(subRows([sub("a")], undefined)).toHaveLength(1);
    expect(subRows([], undefined)).toEqual([]);
  });
});

describe("subLine", () => {
  const now = 10_000_000;
  it("running: model, time, step; leaves out what is not known", () => {
    expect(subLine(sub("a", { state: "running", model: "Opus 5.5", start: now - 4 * 60_000, step: "Reads store.ts" }), now)).toBe("Opus 5.5 · 4 min · Reads store.ts");
    expect(subLine(sub("a", { state: "running" }), now)).toBe("");
    expect(subLine(sub("a", { state: "running", step: "Reads x" }), now)).toBe("Reads x");
  });
  it("shows the model as the rest of the console does", () => {
    expect(subLine(sub("a", { state: "running", model: "claude-opus-5-5" }), now)).toBe("opus-5-5");
    expect(subLine(sub("a", { state: "running", model: "sonnet" }), now)).toBe("sonnet");
  });
  it("done and stopped", () => {
    expect(subLine(sub("a", { start: 0, end: 6 * 60_000 }), now)).toBe("Done in 6 min");
    expect(subLine(sub("a", { state: "stopped", start: 0, end: 6 * 60_000 }), now)).toBe("Stopped after 6 min");
    expect(subLine(sub("a", { end: 5 }), now)).toBe("Done");
    expect(subLine(sub("a", { state: "stopped" }), now)).toBe("Stopped");
  });
});

describe("fetchSubagents", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("asks the route with from, and throws on a failed answer", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, rows: [] }) }));
    vi.stubGlobal("fetch", f);
    await fetchSubagents("ag 1", SUBS_PAGE);
    expect(String((f.mock.calls[0] as unknown[])[0])).toContain("/api/agents/ag%201/subagents?from=24");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) })));
    await expect(fetchSubagents("a", 0)).rejects.toThrow("403");
  });
});
