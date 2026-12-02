// src/lib/pr.test.ts — the client of the diff of a branch with no pull request (POST
// /api/pr/branch-diff): its body, its answer and its refusals.
import { describe, expect, it, vi } from "vitest";
import { fetchBranchDiff } from "./pr";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const DIFF = {
  repo: "my-project", slug: null, pr: null, branch: "agent/x", base: "main", headSha: "b".repeat(40), mergeBase: "c".repeat(40),
  diff: "diff --git a/README.md b/README.md\n", tree: ["README.md"],
};

describe("fetchBranchDiff", () => {
  it("posts the repo folder and the branch, and gives the diff", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => json(200, DIFF));
    expect(await fetchBranchDiff("my-project", "agent/x", { fetch: f as unknown as typeof fetch })).toEqual({ ok: true, data: DIFF });
    expect(f.mock.calls[0][0]).toBe("/api/pr/branch-diff");
    expect(f.mock.calls[0][1]?.method).toBe("POST");
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ repo: "my-project", branch: "agent/x" });
  });

  it("a refusal gives the server's text; no text gives the status", async () => {
    const no = (status: number, body: unknown) => ({ fetch: (async () => json(status, body)) as unknown as typeof fetch });
    expect(await fetchBranchDiff("my-project", "agent/x", no(404, { error: "no such branch" }))).toEqual({ ok: false, error: "no such branch" });
    expect(await fetchBranchDiff("my-project", "agent/x", no(502, {}))).toEqual({ ok: false, error: "failed (502)" });
  });
});
