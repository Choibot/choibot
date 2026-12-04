// server/gh/pr.test.ts
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suggestFromLog, createPr, prRecord, registerGhPrApi } from "./pr.js";
import { resetBaseFetches } from "./clonepr.js";
import { BODY_MAX as QUEUE_BODY_MAX, TITLE_MAX as QUEUE_TITLE_MAX, parseAddInput } from "../chief/queue/schema.js";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { setCloneExec } from "../agents/agentclone.js";
import { configureMask } from "../secrets/mask.js";
import { SecretStore } from "../secrets/store.js";

describe("suggestFromLog", () => {
  it("uses first commit line as title, rest as body", () => {
    const log = "feat: add widget\n\nlonger explanation\nsecond line\n";
    expect(suggestFromLog(log, "agent/x")).toEqual({ title: "feat: add widget", body: "longer explanation\nsecond line" });
  });
  it("falls back to the branch name when the log is empty", () => {
    expect(suggestFromLog("   \n", "agent/x")).toEqual({ title: "agent/x", body: "" });
  });
});

describe("createPr", () => {
  it("calls gh pr create with base/head/title/body and parses the url+number", async () => {
    const calls: string[][] = [];
    const fakeGh: (a: string[], o?: { cwd?: string }) => Promise<string> = async (a) => {
      calls.push(a);
      return "https://github.com/example-org/sorrel/pull/42\n";
    };
    const pr = await createPr({ repoPath: "/r", base: "main", head: "agent/x", title: "T", body: "B" }, fakeGh);
    expect(pr).toEqual({ url: "https://github.com/example-org/sorrel/pull/42", number: 42 });
    expect(calls[0]).toEqual(["pr", "create", "--base", "main", "--head", "agent/x", "--title", "T", "--body", "B"]);
  });
  it("adds --draft when requested", async () => {
    const calls: string[][] = [];
    const fakeGh = async (a: string[]) => { calls.push(a); return "https://github.com/o/r/pull/1\n"; };
    await createPr({ repoPath: "/r", base: "main", head: "b", title: "T", body: "B", draft: true }, fakeGh);
    expect(calls[0]).toContain("--draft");
  });
});

// The mask of secrets (server/secrets/mask.ts) on the title and the body that go to gh. The branch
// is a git name: never masked (gh would look for another branch).
describe("createPr: the mask of secrets", () => {
  const V = "fake-rpc-value-0001";
  const TOKEN = "[secret HELIUS_RPC_URL]";
  let secrets = "";
  beforeEach(async () => {
    secrets = join(mkdtempSync(join(tmpdir(), "pr-secrets-")), "secrets");
    await new SecretStore(secrets).add({ name: "HELIUS_RPC_URL", value: V, by: "device:Test phone" });
  });
  afterEach(() => configureMask(null));
  const createWith = async () => {
    const calls: string[][] = [];
    const fakeGh = async (a: string[]) => { calls.push(a); return "https://github.com/o/r/pull/1\n"; };
    await createPr({ repoPath: "/r", base: "main", head: `agent/${V}`, title: `Use ${V}`, body: `The key ${V}\nline 2` }, fakeGh);
    return calls;
  };

  it("the title and the body that gh gets hold the token, not the value; the branch is unchanged", async () => {
    configureMask(secrets);
    expect(await createWith()).toEqual([["pr", "create", "--base", "main", "--head", `agent/${V}`, "--title", `Use ${TOKEN}`, "--body", `The key ${TOKEN}\nline 2`]]);
  });

  it("with the mask off, gh gets the title and the body as given", async () => {
    expect(await createWith()).toEqual([["pr", "create", "--base", "main", "--head", `agent/${V}`, "--title", `Use ${V}`, "--body", `The key ${V}\nline 2`]]);
  });
});

// The routes for a repo with no remote (spec F, "No GitHub"), and the same routes with a remote as
// before. Real git in a throwaway folder; gh is a fake that records each call.
describe("POST /api/agents/:id/pr and /fetch-base: a repo with no remote", () => {
  let app: FastifyInstance | undefined;
  let root = "";
  afterEach(async () => {
    await app?.close();
    app = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
    setCloneExec(null);
    resetBaseFetches();
    vi.unstubAllEnvs();
  });
  const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
    id, label: id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null,
    hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
  });
  const g = (cwd: string, ...a: string[]) => execFileSync("/usr/bin/git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8" }).trim();
  const ticket = (title: string, body: string, branch: string) => JSON.stringify({ kind: "pr", title, body, pr: { branch } });

  // A throwaway folder: the console's repo (one first commit on main), with a bare origin when
  // `remote`; a git wrapper first on PATH logs each git run of the console.
  async function setup(o: { remote?: boolean } = {}) {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pr-local-")));
    const log = join(root, "git.log");
    writeFileSync(log, "");
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\nexec /usr/bin/git "$@"\n`);
    chmodSync(join(root, "bin", "git"), 0o755);
    mkdirSync(join(root, "home"));
    vi.stubEnv("PATH", `${join(root, "bin")}:/usr/bin:/bin`);
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("GIT_AUTHOR_NAME", "console"); vi.stubEnv("GIT_AUTHOR_EMAIL", "console@t.invalid");
    vi.stubEnv("GIT_COMMITTER_NAME", "console"); vi.stubEnv("GIT_COMMITTER_EMAIL", "console@t.invalid");
    const repo = join(root, "repo");
    if (o.remote) {
      const origin = join(root, "origin.git");
      g(root, "init", "-q", "--bare", origin);
      g(root, "clone", "-q", origin, repo);
    } else g(root, "init", "-q", "-b", "main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    g(repo, "add", "README.md");
    g(repo, "commit", "-qm", "First commit");
    if (o.remote) g(repo, "push", "-q", "origin", "main");
    const store = new SessionStore(join(root, "store"));
    const ghCalls: { args: string[]; cwd?: string }[] = [];
    app = Fastify();
    registerGhPrApi(app, { store, gh: async (a, op) => { ghCalls.push({ args: a, cwd: op?.cwd }); return "https://github.com/o/r/pull/5\n"; }, ghCwd: join(root, "gh") });
    const post = async (id: string, what: "pr" | "fetch-base", payload: object = {}) => {
      const r = await app!.inject({ method: "POST", url: `/api/agents/${id}/${what}`, payload });
      return [r.statusCode, r.json()] as const;
    };
    const gitRuns = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { repo, store, post, ghCalls, gitRuns };
  }

  it("no remote, worktree agent: the answer has the ticket line and gh is never called", async () => {
    const { repo, store, post, ghCalls, gitRuns } = await setup();
    const wt = join(root, "wt");
    g(repo, "worktree", "add", "-q", "-b", "agent/w9", wt);
    await store.save(rec("w9", { repo, worktree: wt, branch: "agent/w9", baseBranch: "main" }));
    // Nothing to take yet.
    expect(await post("w9", "pr")).toEqual([409, { error: "Your branch has no commit that main does not have. Commit your work first." }]);
    // Work that is not committed: the route commits it, then gives the ticket of the branch.
    writeFileSync(join(wt, "work.txt"), "work\n");
    const [code, answer] = await post("w9", "pr");
    const head = g(repo, "rev-parse", "refs/heads/agent/w9");
    expect([code, answer]).toEqual([200, { branch: "agent/w9", head, ahead: 1, ticket: ticket("console: commit pending edits", "", "agent/w9") }]);
    expect(g(repo, "ls-tree", "--name-only", "agent/w9")).toContain("work.txt");
    // The caller's title and body go into the ticket.
    expect(await post("w9", "pr", { title: "Add the work", body: "B" })).toEqual([200, { branch: "agent/w9", head, ahead: 1, ticket: ticket("Add the work", "B", "agent/w9") }]);
    expect((await post("w9", "pr", { title: "two\nlines" }))[0]).toBe(400);
    // No push, no gh, no pull request on the record.
    expect(ghCalls).toEqual([]);
    expect(gitRuns().filter((l) => / push( |$)/.test(l))).toEqual([]);
    const after = await store.load("w9");
    expect([after?.prUrl, after?.prNumber]).toEqual([undefined, undefined]);
  });

  it("no remote, worktree agent: a long title and body are cut to the limits of queue add, and the line passes its check", async () => {
    const { repo, store, post } = await setup();
    const wt = join(root, "wt");
    g(repo, "worktree", "add", "-q", "-b", "agent/w9", wt);
    await store.save(rec("w9", { repo, worktree: wt, branch: "agent/w9", baseBranch: "main" }));
    writeFileSync(join(wt, "long.txt"), "long\n");
    g(wt, "add", "long.txt");
    g(wt, "commit", "-q", "-m", "s".repeat(300), "-m", "b".repeat(5000));
    // The queue's own check of the line, as `queue add` sends it.
    const queued = (line: string) => {
      const r = parseAddInput(JSON.parse(line), { previewEnabled: false });
      if (!r.ok) throw new Error(r.error);
      expect(r.value.title.length).toBeLessThanOrEqual(QUEUE_TITLE_MAX);
      expect(r.value.body.length).toBeLessThanOrEqual(QUEUE_BODY_MAX);
      return [r.value.title, r.value.body];
    };
    // From the log: a subject of 300 characters and a body of 5000.
    const [code, answer] = await post("w9", "pr");
    expect(code).toBe(200);
    expect(queued(answer.ticket)).toEqual([`${"s".repeat(QUEUE_TITLE_MAX - 1)}…`, `${"b".repeat(QUEUE_BODY_MAX - 1)}…`]);
    // From the caller: the cut point is inside a surrogate pair, the pair is not split.
    const [code2, answer2] = await post("w9", "pr", { title: `${"a".repeat(QUEUE_TITLE_MAX - 2)}${"\u{1F600}".repeat(10)}`, body: "c".repeat(5000) });
    expect(code2).toBe(200);
    expect(queued(answer2.ticket)).toEqual([`${"a".repeat(QUEUE_TITLE_MAX - 2)}…`, `${"c".repeat(QUEUE_BODY_MAX - 1)}…`]);
  });

  it("no remote, clone: fetch-base gives git fetch console main && git merge FETCH_HEAD and fetches nothing", async () => {
    const { repo, store, post, ghCalls, gitRuns } = await setup();
    await store.save(rec("c1", { repo, worktree: join(root, "homes", "clones", "c1"), branch: "agent/c1", baseBranch: "main", clone: true }));
    expect(await post("c1", "fetch-base")).toEqual([200, { base: "main", next: "git fetch console main && git merge FETCH_HEAD" }]);
    expect(gitRuns().filter((l) => / fetch( |$)/.test(l))).toEqual([]);
    expect(g(repo, "for-each-ref", "refs/remotes")).toBe("");
    expect(ghCalls).toEqual([]);
  });

  it("no remote, clone: pr takes the branch back (no GitHub address needed), gh is never called", async () => {
    const { repo, store, post, ghCalls } = await setup();
    // A strong console with a helper that cannot run: the route reaches the fetch from the agent's copy.
    for (const [k, v] of Object.entries({ AGENT_HOME_ROOT: join(root, "homes"), CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242" })) vi.stubEnv(k, v);
    setCloneExec({ sudo: join(root, "no-sudo"), helper: join(root, "no-helper"), uid: 4242 });
    await store.save(rec("c1", { repo, worktree: join(root, "homes", "clones", "c1"), branch: "agent/c1", baseBranch: "main", clone: true }));
    await store.save(rec("c2", { repo, worktree: join(root, "homes", "clones", "c2"), branch: "main", baseBranch: "main", clone: true }));
    const [code, answer] = await post("c1", "pr");
    expect([code, answer.error]).toEqual([502, expect.stringMatching(/^The console could not fetch agent\/c1 from the agent's copy: /)]);
    expect(await post("c2", "pr")).toEqual([400, { error: "Work on a branch of your own: main is a kept name." }]);
    expect(ghCalls).toEqual([]);
    expect(existsSync(join(root, "gh"))).toBe(false);
  });

  it("with a GitHub remote: the answer is today's", async () => {
    const { repo, store, post, ghCalls } = await setup({ remote: true });
    const wt = join(root, "wt");
    g(repo, "worktree", "add", "-q", "-b", "agent/w9", wt);
    writeFileSync(join(wt, "work.txt"), "work\n");
    await store.save(rec("w9", { repo, worktree: wt, branch: "agent/w9", baseBranch: "main" }));
    await store.save(rec("c9", { repo, worktree: join(root, "homes", "clones", "c9"), branch: "agent/c9", baseBranch: "main", clone: true }));
    expect(await post("w9", "pr", { title: "T", body: "B" })).toEqual([200, { url: "https://github.com/o/r/pull/5", number: 5 }]);
    expect(ghCalls).toEqual([{ args: ["pr", "create", "--base", "main", "--head", "agent/w9", "--title", "T", "--body", "B"], cwd: repo }]);
    expect(g(join(root, "origin.git"), "ls-tree", "--name-only", "agent/w9")).toContain("work.txt");
    expect((await store.load("w9"))?.prNumber).toBe(5);
    // fetch-base of a clone: the console fetches the base from the remote, as before.
    const [code, answer] = await post("c9", "fetch-base");
    expect([code, answer]).toEqual([200, { fetched: true, at: expect.any(Number), sha: g(repo, "rev-parse", "main"), base: "main", next: "git fetch console && git merge console/main" }]);
  });
});

describe("prRecord", () => {
  it("a new PR address gets the time the console recorded it (prAt); the same address again keeps the old time", () => {
    expect(prRecord({}, { url: "https://github.com/o/r/pull/5", number: 5 }, 123)).toEqual({ prUrl: "https://github.com/o/r/pull/5", prNumber: 5, prAt: 123 });
    expect(prRecord({ prUrl: "https://github.com/o/r/pull/4" }, { url: "https://github.com/o/r/pull/5", number: 5 }, 123)).toEqual({ prUrl: "https://github.com/o/r/pull/5", prNumber: 5, prAt: 123 });
    expect(prRecord({ prUrl: "https://github.com/o/r/pull/5" }, { url: "https://github.com/o/r/pull/5", number: 5 }, 123)).toEqual({ prUrl: "https://github.com/o/r/pull/5", prNumber: 5 });
  });
});
