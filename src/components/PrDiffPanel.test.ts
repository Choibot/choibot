// src/components/PrDiffPanel.test.ts — what an embedded review loads: a PR's diff by its number,
// or the diff of a branch with no PR (a repo with no GitHub) by the repo folder and the branch.
import { afterEach, describe, expect, it, vi } from "vitest";
import { diffTarget } from "./PrDiffPanel";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
afterEach(() => { vi.unstubAllGlobals(); });

describe("diffTarget", () => {
  it("a branch: the branch diff, remembered by repo and branch", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => json(200, { repo: "my-project", slug: null, pr: null, branch: "agent/x", base: "main", diff: "", headSha: "b", mergeBase: "c", tree: [] }));
    vi.stubGlobal("fetch", f);
    const t = diffTarget("my-project", undefined, "agent/x");
    expect(t?.key).toBe("my-project@agent/x");
    expect(await t?.load()).toMatchObject({ ok: true, data: { branch: "agent/x", pr: null } });
    expect(f.mock.calls[0][0]).toBe("/api/pr/branch-diff");
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ repo: "my-project", branch: "agent/x" });
  });

  it("a PR: the PR diff as before; no repo, or neither a PR nor a branch: nothing to load", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => json(200, { repo: "shop", slug: "acme/shop", pr: 12 }));
    vi.stubGlobal("fetch", f);
    const t = diffTarget("acme/shop", 12);
    expect(t?.key).toBe("acme/shop#12");
    await t?.load();
    expect(f.mock.calls[0][0]).toBe("/api/pr/diff");
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ repo: "acme/shop", pr: 12 });
    expect(diffTarget(undefined, 12)).toBeNull();
    expect(diffTarget("acme/shop")).toBeNull();
  });
});
