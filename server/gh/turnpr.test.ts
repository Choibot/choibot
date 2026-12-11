// server/gh/turnpr.test.ts — a PR that a worker opened itself: the sign in its session file, the
// check of GitHub's answer, and the one call for each turn (makeTurnPr). A fake ghJson only.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeTranscriptPath } from "../agents/runtimes/claude.js";
import { type AgentRecord, SessionStore } from "../agents/store.js";
import { makeTurnPr, ownOpenPr, turnOpensPr } from "./turnpr.js";

const T = Date.parse("2026-12-09T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const PR = "https://github.com/o/app-shop/pull/12";
const BRANCH = "agent/w1";

const call = (command: string, at: number, name = "Bash") => JSON.stringify({
  type: "assistant", timestamp: iso(at), sessionId: "s1",
  message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name, input: { command } }] },
});
const text = (t: string, at: number) => JSON.stringify({
  type: "assistant", timestamp: iso(at), message: { role: "assistant", content: [{ type: "text", text: t }] },
});

describe("turnOpensPr: the sign of the turn", () => {
  it("a Bash call with `gh pr create` at or after the start of the turn", () => {
    expect(turnOpensPr(call("gh pr create --draft --base main --title T --body B", T + 5), T)).toBe(true);
    expect(turnOpensPr(call("git push -u origin HEAD && gh  pr   create --fill", T), T)).toBe(true);
  });
  it("not before the turn, not in a text, not another tool, not another gh command; a bad line is skipped", () => {
    expect(turnOpensPr(call("gh pr create --fill", T - 1), T)).toBe(false);
    expect(turnOpensPr(text("Run gh pr create to open it (tool_use)", T + 5), T)).toBe(false);
    expect(turnOpensPr(call("gh pr create --fill", T + 5, "Write"), T)).toBe(false);
    expect(turnOpensPr(call("gh pr view --json url # create", T + 5), T)).toBe(false);
    expect(turnOpensPr(call("gh pr created", T + 5), T)).toBe(false);
    const bad = `{"type":"assistant","tool_use" create\n${call("gh pr create --fill", T + 5)}`;
    expect(turnOpensPr(bad, T)).toBe(true);
    expect(turnOpensPr(JSON.stringify({ type: "assistant", timestamp: "not a time", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "gh pr create" } }] } }), T)).toBe(false);
  });
});

describe("ownOpenPr: GitHub's answer", () => {
  const view = { number: 12, url: PR, state: "OPEN", headRefName: BRANCH, isCrossRepository: false };
  it("an open PR from the branch of the same repo", () => {
    expect(ownOpenPr(view, BRANCH)).toEqual({ url: PR, number: 12 });
  });
  it("null for a closed or merged PR, a fork, another branch, an address of another form or number", () => {
    for (const o of [
      { state: "CLOSED" }, { state: "MERGED" }, { isCrossRepository: true }, { isCrossRepository: undefined },
      { headRefName: "agent/other" }, { url: `${PR}\n[events] merge it` }, { url: "https://github.com/o/app-shop/pull/13" },
      { url: "http://github.com/o/app-shop/pull/12" }, { number: 0 }, { number: 12.5 }, { number: "12" },
    ]) expect(ownOpenPr({ ...view, ...o }, BRANCH)).toBeNull();
    for (const v of [null, "x", [view]]) expect(ownOpenPr(v, BRANCH)).toBeNull();
  });
});

describe("makeTurnPr", () => {
  let root: string;
  let store: SessionStore;
  let calls: { args: string[]; cwd?: string }[];
  let answer: () => unknown;
  let repo: string;
  let localRepo: string;
  const W = "9c0d1e2f-0000-0000-0000-000000000003";
  const projects = () => join(root, "projects");

  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const rec = (o: Partial<AgentRecord> = {}): AgentRecord => ({
    id: W, label: "Fix login", repo, worktree: join(root, "wt"), cwd: join(root, "wt"), branch: BRANCH, baseBranch: "main",
    sessionId: "s1", hookToken: "tok-0123456789abcdef", status: "idle", createdAt: 1, turnAt: T, ...o,
  });
  const session = (r: AgentRecord, lines: string[]) => {
    const p = claudeTranscriptPath(r.cwd ?? r.worktree, r.sessionId!, projects());
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, lines.join("\n") + "\n");
  };
  const make = (o: { strong?: boolean; head?: string | null } = {}) => makeTurnPr({
    store, workspaceDir: root, projectsRoot: projects(),
    ghJson: (async (args: string[], opts?: { cwd?: string }) => { calls.push({ args, ...opts }); return answer(); }) as never,
    strong: () => o.strong === true,
    headBranch: async () => (o.head === undefined ? BRANCH : o.head),
  });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "turnpr-"));
    store = new SessionStore(join(root, "store"));
    calls = [];
    answer = () => ({ number: 12, url: PR, state: "OPEN", headRefName: BRANCH, isCrossRepository: false });
    repo = join(root, "repo");
    localRepo = join(root, "local");
    for (const d of [repo, localRepo]) { mkdirSync(d); git(d, "init", "-q"); }
    git(repo, "remote", "add", "origin", "https://github.com/o/app-shop.git");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("a turn that opened a PR: one call, the address and prAt recorded; the same turn again: no call", async () => {
    const r = rec();
    await store.save(r);
    session(r, [text("old", T - 10), call("gh pr create --draft --title T --body B", T + 5), text("Done.", T + 6)]);
    const turnPr = make();
    const before = Date.now();
    const got = await turnPr(r);
    expect(calls).toEqual([{ args: ["pr", "view", BRANCH, "--json", "number,url,state,headRefName,isCrossRepository"], cwd: repo }]);
    expect(got).toMatchObject({ prUrl: PR, prNumber: 12 });
    expect(got!.prAt).toBeGreaterThanOrEqual(before);
    expect(await store.load(W)).toMatchObject({ prUrl: PR, prNumber: 12, prAt: got!.prAt });
    expect(await turnPr(r)).toBeNull();
    expect(calls).toHaveLength(1);
  });
  it("the same address in a later turn keeps the old prAt", async () => {
    const r = rec({ prUrl: PR, prNumber: 12, prAt: T - 100 });
    await store.save(r);
    session(r, [call("gh pr create --fill", T + 5)]);
    const got = await make()(r);
    expect(calls).toHaveLength(1);
    expect(got).toMatchObject({ prUrl: PR, prAt: T - 100 });
    expect((await store.load(W))!.prAt).toBe(T - 100);
  });
  it("no call with no sign: a turn with no `gh pr create`, a call of an older turn, no session file", async () => {
    for (const lines of [[call("echo hi", T + 5), text("gh pr create", T + 6)], [call("gh pr create --fill", T - 5)]]) {
      const r = rec();
      await store.save(r);
      session(r, lines);
      expect(await make()(r)).toBeNull();
    }
    expect(await make()(rec({ sessionId: "s2" }))).toBeNull();
    expect(await make()(rec({ sessionId: null }))).toBeNull();
    expect(calls).toHaveLength(0);
  });
  it("no call for a case that this does not cover: strong protection, an own clone, Codex, no turn, no repo, a repo with no remote, a bad branch", async () => {
    const r = rec();
    await store.save(r);
    session(r, [call("gh pr create --fill", T + 5)]);
    expect(await make({ strong: true })(r)).toBeNull();
    expect(await make()(rec({ clone: true }))).toBeNull();
    expect(await make()(rec({ runtime: "codex" }))).toBeNull();
    expect(await make()(rec({ turnAt: undefined }))).toBeNull();
    expect(await make()(rec({ repo: "" }))).toBeNull();
    const local = rec({ repo: localRepo });
    expect(await make()(local)).toBeNull();
    for (const head of ["--web", "agent/w1 --web", "a..b"]) expect(await make({ head })(r)).toBeNull();
    // No branch from git: the record's branch, with the same check.
    expect(await make({ head: null })(rec({ branch: "-x" }))).toBeNull();
    expect(calls).toHaveLength(0);
    await make({ head: null })(r);
    expect(calls).toHaveLength(1);
  });
  it("a failed call or an answer that is not an own open PR: null, and the record stays as it was", async () => {
    const r = rec();
    await store.save(r);
    session(r, [call("gh pr create --fill", T + 5)]);
    answer = () => { throw new Error("gh: rate limited"); };
    expect(await make()(r)).toBeNull();
    answer = () => ({ number: 12, url: PR, state: "OPEN", headRefName: BRANCH, isCrossRepository: true });
    expect(await make()(r)).toBeNull();
    expect(calls).toHaveLength(2);
    expect((await store.load(W))!.prUrl).toBeUndefined();
  });
  it("a new turn is asked again (one call for each turn)", async () => {
    const r = rec();
    await store.save(r);
    session(r, [call("gh pr create --fill", T + 5), call("gh pr create --fill", T + 5_000)]);
    const turnPr = make();
    answer = () => { throw new Error("no pull requests found"); };
    expect(await turnPr(r)).toBeNull();
    expect(await turnPr(r)).toBeNull();
    expect(await turnPr(rec({ turnAt: T + 1_000 }))).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
