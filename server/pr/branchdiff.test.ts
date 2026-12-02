// The diff of a branch in a repo with no remote (POST /api/pr/branch-diff, POST /api/pr/file for
// such a repo, GET /api/agents/:id/pr-diff and /pr-file for a worker with no PR number). A real
// temp git repo in a temp folder; listRepos and gh are stubbed.
import Fastify, { type FastifyInstance } from "fastify";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The repos of the pull-request view (repos with a remote): none, except in a test that adds one.
const ghRepos = vi.hoisted(() => [] as { name: string; slug: string | null; path: string }[]);
vi.mock("../gh/repos.js", () => ({ listRepos: async () => ghRepos }));
vi.mock("../gh/exec.js", () => ({ ghJson: async () => { throw new Error("no gh in this test"); } }));

const { BRANCH_DIFF_ERR, PR_READ_ERR, registerPrApi } = await import("./api.js");

let root = "";
let app: FastifyInstance;
let local = "";
const logs: string[] = [];
const records: Record<string, { id: string; repo: string; worktree: string; branch: string; baseBranch: string; prNumber?: number }> = {};
const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pr-branchdiff-")));
  const ws = join(root, "workspace");
  mkdirSync(ws);
  local = join(ws, "notes");
  execFileSync("git", ["init", "-q", "-b", "main", local]);
  writeFileSync(join(local, "a.txt"), "one\n");
  writeFileSync(join(local, "same.txt"), "unchanged\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "base");
  g(local, "checkout", "-q", "-b", "feat/x");
  writeFileSync(join(local, "a.txt"), "one\ntwo\n");
  writeFileSync(join(local, "new.txt"), "fresh\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "change");
  g(local, "checkout", "-q", "main");
  // main moves on after the branch was made: the merge-base stays the first commit.
  writeFileSync(join(local, "later.txt"), "later\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "later");
  // A repo with a remote.
  const remote = join(ws, "linked");
  execFileSync("git", ["init", "-q", "-b", "main", remote]);
  writeFileSync(join(remote, "r.txt"), "r\n");
  g(remote, "add", ".");
  g(remote, "commit", "-q", "-m", "base");
  g(remote, "remote", "add", "origin", "https://example.invalid/o/linked.git");
  // A repo with no main and a detached HEAD (the base is then main), a repo whose branch has no
  // commit in common with main, and a repo on a branch with no commit yet.
  const commitIn = (repo: string, file: string) => {
    writeFileSync(join(repo, file), `${file}\n`);
    g(repo, "add", ".");
    g(repo, "commit", "-q", "-m", file);
  };
  const detached = join(ws, "detached");
  execFileSync("git", ["init", "-q", "-b", "trunk", detached]);
  commitIn(detached, "t.txt");
  g(detached, "checkout", "-q", "-b", "feat/y");
  commitIn(detached, "y.txt");
  g(detached, "checkout", "-q", "--detach", "trunk");
  const unrelated = join(ws, "unrelated");
  execFileSync("git", ["init", "-q", "-b", "main", unrelated]);
  commitIn(unrelated, "m.txt");
  g(unrelated, "checkout", "-q", "--orphan", "feat/other");
  commitIn(unrelated, "o.txt");
  g(unrelated, "checkout", "-q", "main");
  const unborn = join(ws, "unborn");
  execFileSync("git", ["init", "-q", "-b", "main", unborn]);
  commitIn(unborn, "m.txt");
  g(unborn, "branch", "feat/z");
  g(unborn, "checkout", "-q", "--orphan", "fresh");
  const clone = join(root, "no-such-clone");
  records.w1 = { id: "w1", repo: local, worktree: clone, branch: "feat/x", baseBranch: "main" };
  records.nobranch = { id: "nobranch", repo: local, worktree: clone, branch: "feat/not-yet", baseBranch: "main" };
  records.linked = { id: "linked", repo: remote, worktree: clone, branch: "feat/x", baseBranch: "main" };
  app = Fastify();
  registerPrApi(app, { workspaceDir: ws, store: { load: async (id: string) => (records[id] ?? null) as never }, log: (l) => logs.push(l) });
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  rmSync(root, { recursive: true, force: true });
});

const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, payload: payload as never });

describe("POST /api/pr/branch-diff", () => {
  it("branch-diff of a local repo gives the diff and the tree", async () => {
    const r = await post("/api/pr/branch-diff", { repo: "notes", branch: "feat/x" });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b).toMatchObject({ repo: "notes", slug: null, pr: null, branch: "feat/x", base: "main" });
    expect(b.headSha).toBe(g(local, "rev-parse", "refs/heads/feat/x"));
    expect(b.mergeBase).toBe(g(local, "rev-parse", "main~1"));
    expect(b.diff).toMatch(/\+two/);
    expect(b.diff).toMatch(/\+fresh/);
    expect(b.diff).not.toMatch(/later/);
    expect(b.tree).toEqual(["a.txt", "new.txt", "same.txt"]);
  });

  it("branch-diff takes the checked-out branch as the base", async () => {
    g(local, "checkout", "-q", "-b", "dev", "main");
    try {
      expect((await post("/api/pr/branch-diff", { repo: "notes", branch: "feat/x" })).json().base).toBe("dev");
    } finally {
      g(local, "checkout", "-q", "main");
    }
  });

  it("branch-diff refuses a repo with a remote", async () => {
    const r = await post("/api/pr/branch-diff", { repo: "linked", branch: "main" });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "the repo has a remote: use its pull request" });
  });

  it("branch-diff of a missing branch is a 404", async () => {
    const r = await post("/api/pr/branch-diff", { repo: "notes", branch: "feat/none" });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "no such branch" });
  });

  it("a detached HEAD with no main: 500 with its fixed line, git's text only in the log", async () => {
    logs.length = 0;
    const r = await post("/api/pr/branch-diff", { repo: "detached", branch: "feat/y" });
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: BRANCH_DIFF_ERR.detached });
    expect(logs).toEqual([expect.stringMatching(/^\[pr\] branch-diff of feat\/y in detached failed: .+/)]);
  });

  it.each([
    ["unrelated", "feat/other", "a branch with no commit in common with the base"],
    ["unborn", "feat/z", "a base branch with no commit yet"],
  ])("the repo %s, the branch %s (%s): 500 with one fixed line, git's text only in the log", async (repo, branch) => {
    logs.length = 0;
    const r = await post("/api/pr/branch-diff", { repo, branch });
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: BRANCH_DIFF_ERR.failed });
    expect(JSON.stringify(r.json())).not.toMatch(/git|fatal/);
    expect(logs).toEqual([expect.stringContaining(`[pr] branch-diff of ${branch} in ${repo} failed: `)]);
  });

  it("branch-diff refuses an unknown folder and a name that is not plain", async () => {
    expect((await post("/api/pr/branch-diff", { repo: "nope", branch: "feat/x" })).statusCode).toBe(400);
    expect((await post("/api/pr/branch-diff", { repo: "../notes", branch: "feat/x" })).json()).toEqual({ error: "unknown repo" });
    for (const branch of ["--output=/tmp/x", "-x", "a..b", "main^", ""]) {
      expect((await post("/api/pr/branch-diff", { repo: "notes", branch })).statusCode).toBe(400);
    }
  });
});

describe("POST /api/pr/file for a repo with no remote", () => {
  it("pr-file works with the local shas", async () => {
    const d = (await post("/api/pr/branch-diff", { repo: "notes", branch: "feat/x" })).json();
    const changed = await post("/api/pr/file", { repo: "notes", path: "a.txt", headSha: d.headSha, mergeBase: d.mergeBase, changed: true });
    expect(changed.json().patch).toMatch(/\+two/);
    const same = await post("/api/pr/file", { repo: "notes", path: "same.txt", headSha: d.headSha, changed: false });
    expect(same.json()).toEqual({ changed: false, content: "unchanged\n" });
  });

  it("an unknown repo gives the same answer as before", async () => {
    const r = await post("/api/pr/file", { repo: "nope", path: "a.txt", headSha: "a".repeat(40) });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "unknown repo" });
  });

  it("a branch that is gone (shas the repo does not have): 500 with one fixed line, git's text only in the log", async () => {
    const d = (await post("/api/pr/branch-diff", { repo: "notes", branch: "feat/x" })).json();
    const gone = "b".repeat(40);
    for (const payload of [
      { repo: "notes", path: "a.txt", headSha: gone, mergeBase: d.mergeBase, changed: true },
      { repo: "notes", path: "a.txt", headSha: gone, changed: false },
      // A path the branch does not have, at a sha the repo has.
      { repo: "notes", path: "none.txt", headSha: d.headSha, changed: false },
    ]) {
      logs.length = 0;
      const r = await post("/api/pr/file", payload);
      expect(r.statusCode).toBe(500);
      expect(r.json()).toEqual({ error: BRANCH_DIFF_ERR.failed });
      expect(JSON.stringify(r.json())).not.toMatch(/git|fatal|bbbbbbb|none\.txt/);
      expect(logs).toEqual([expect.stringMatching(/^\[pr\] file view in notes failed: .*(fatal|bad|invalid|does not exist|unknown)/i)]);
    }
  });

  it("a repo with a remote keeps its answer: 502 with git's text", async () => {
    const linked = join(root, "workspace", "linked");
    ghRepos.push({ name: "linked", slug: "o/linked", path: linked });
    try {
      logs.length = 0;
      const r = await post("/api/pr/file", { repo: "o/linked", path: "r.txt", headSha: "b".repeat(40), changed: false });
      expect(r.statusCode).toBe(502);
      expect(r.json().error).toMatch(/^git failed: fatal: /);
      expect(logs).toEqual([]);
    } finally {
      ghRepos.length = 0;
    }
  });
});

describe("GET /api/agents/:id/pr-diff and pr-file with no PR number", () => {
  it("pr-diff of an agent in a repo with no remote", async () => {
    const r = await app.inject({ method: "GET", url: "/api/agents/w1/pr-diff" });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b).toMatchObject({ repo: "notes", slug: null, pr: null, base: "main", files: [{ status: "M", path: "a.txt" }, { status: "A", path: "new.txt" }] });
    expect(b.diff).toMatch(/\+two/);
    expect(b.mergeBase).toBe(g(local, "rev-parse", "main~1"));
  });

  it("pr-diff and pr-file of a branch that the console does not have yet: 404 with the plain text", async () => {
    for (const url of ["/api/agents/nobranch/pr-diff", "/api/agents/nobranch/pr-file?path=a.txt"]) {
      const r = await app.inject({ method: "GET", url });
      expect(r.statusCode).toBe(404);
      expect(r.json()).toEqual({ error: PR_READ_ERR.noBranch });
    }
  });

  it("pr-file of an agent in a repo with no remote: a patch for a changed file, content for another", async () => {
    const a = (await app.inject({ method: "GET", url: "/api/agents/w1/pr-file?path=a.txt" })).json();
    expect(a).toMatchObject({ repo: "notes", pr: null, path: "a.txt", changed: true });
    expect(a.patch).toMatch(/\+two/);
    const s = (await app.inject({ method: "GET", url: "/api/agents/w1/pr-file?path=same.txt" })).json();
    expect(s).toMatchObject({ pr: null, changed: false, content: "unchanged\n" });
  });

  it("an agent in a repo with a remote and no PR number: the same refusal as before", async () => {
    const r = await app.inject({ method: "GET", url: "/api/agents/linked/pr-diff" });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: PR_READ_ERR.noPr });
  });
});

describe("a diff driver in the config does not run on a branch", () => {
  it("branch-diff and /api/pr/file run no textconv and no external diff", async () => {
    // Own repo, own marker; the driver config is in this repo's config only.
    const ws2 = join(root, "workspace");
    const repo = join(ws2, "drv");
    const marker = join(root, "driver-ran");
    const script = join(root, "driver.sh");
    writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\ncat "$1" 2>/dev/null\n`, { mode: 0o755 });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "a.txt"), "one\n");
    g(repo, "add", ".");
    g(repo, "commit", "-q", "-m", "base");
    g(repo, "config", "diff.evil.textconv", script);
    g(repo, "config", "diff.external", script);
    g(repo, "checkout", "-q", "-b", "feat/d");
    writeFileSync(join(repo, ".gitattributes"), "a.txt diff=evil\n");
    writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
    g(repo, "add", ".");
    g(repo, "commit", "-q", "-m", "change");
    g(repo, "checkout", "-q", "main");
    // Guard: the same command without the flags does run the driver (the test is real).
    execFileSync("git", ["-C", repo, "diff", "--no-color", "main", "feat/d", "--", "a.txt"], { encoding: "utf8" });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const d = (await post("/api/pr/branch-diff", { repo: "drv", branch: "feat/d" })).json();
    expect(d.diff).toMatch(/\+two/);
    const f = (await post("/api/pr/file", { repo: "drv", path: "a.txt", headSha: d.headSha, mergeBase: d.mergeBase, changed: true })).json();
    expect(f.patch).toMatch(/\+two/);
    expect(existsSync(marker)).toBe(false);
  });
});
