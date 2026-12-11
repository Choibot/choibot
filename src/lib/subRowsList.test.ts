import { describe, it, expect, vi, afterEach } from "vitest";
import { SUBS_PAGE, fetchSubagents } from "./subAgents";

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
