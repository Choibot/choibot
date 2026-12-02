// server/pr/api.ts
//
// PR diff review: fetch a GitHub pull request by number from any workspace repo
// that has a github.com `origin`, compute the same diff GitHub shows under
// "Files changed" (merge-base..head, i.e. a three-dot diff), and return it as a
// unified patch the existing <DiffViewer> renders file-by-file, line-by-line.
//
// Read-only with respect to the target repos: we only `git fetch` (which updates
// FETCH_HEAD / remote-tracking refs) and `git diff` — never touch their working
// tree or local branches. `gh` is used only to read the PR's base branch (which
// is GitHub metadata git can't derive); the diff itself is pure git.
import type { FastifyInstance } from "fastify";
import { stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { runGit, withRepoLock } from "../agents/git.js";
import { isLocalRepo, localBranchView } from "../agents/localrepo.js";
import { validBranchName } from "../agents/worktree.js";
import { WORK_FOLDER } from "../chief/leads/workfolder.js";
import type { SessionStore } from "../agents/store.js";
import { listRepos } from "../gh/repos.js";
import { ghJson } from "../gh/exec.js";


// A base ref the operator may override with. Conservative on purpose — it is
// passed to `git fetch origin <ref>`, so keep it to branch-name-ish characters.
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const GIT_MAX_BUFFER = 96 * 1024 * 1024; // big PRs produce big patches

async function git(path: string, args: string[]): Promise<string> {
  const { stdout } = await runGit(path, ["-C", path, ...args], { maxBuffer: GIT_MAX_BUFFER }, path);
  return stdout;
}

// git work per repo runs under withRepoLock (agents/git.ts): two requests against the same repo
// must not interleave their `fetch` calls, or one's FETCH_HEAD clobbers the other's before it is
// read back. The local merge (agents/localrepo.ts) holds the same lock.

// The range of a PR as GitHub's "Files changed" shows it, in the CONSOLE's own repo (never an
// agent's clone): fetch its head and capture the sha before any further fetch overwrites
// FETCH_HEAD; its base (the PR's ACTUAL base from gh with the console's login, else the default
// branch); merge-base..head. The caller holds withRepoLock. The user's review (POST /api/pr/diff)
// and an agent's read of its worker's PR (GET /api/agents/:id/pr-diff) both use it.
async function prRange(repoPath: string, pr: number, baseIn = ""): Promise<{ base: string; headSha: string; baseSha: string; mergeBase: string }> {
  let base = baseIn;
  await git(repoPath, ["fetch", "--no-tags", "--quiet", "origin", `pull/${pr}/head`]);
  const headSha = (await git(repoPath, ["rev-parse", "FETCH_HEAD"])).trim();
  if (!base) {
    try {
      const view = await ghJson<{ baseRefName?: string }>(["pr", "view", String(pr), "--json", "baseRefName"], { cwd: repoPath });
      const b = (view.baseRefName ?? "").trim();
      if (b && REF_RE.test(b)) base = b;
    } catch { /* fall through to default-branch resolution */ }
  }
  if (!base) {
    const symref = await git(repoPath, ["ls-remote", "--symref", "origin", "HEAD"]);
    base = symref.match(/ref:\s+refs\/heads\/(\S+)\s+HEAD/)?.[1] ?? "main";
  }
  await git(repoPath, ["fetch", "--no-tags", "--quiet", "origin", base]);
  const baseSha = (await git(repoPath, ["rev-parse", "FETCH_HEAD"])).trim();
  const mergeBase = (await git(repoPath, ["merge-base", baseSha, headSha])).trim();
  return { base, headSha, baseSha, mergeBase };
}

// An agent's read of its worker's PR (a lead or the fleet master, with strong protection: they
// have no GitHub login, and they run nothing in a worker's folder): at most 1 MB in one answer.
export const AGENT_READ_MAX = 1024 * 1024;
export const PR_READ_ERR = {
  noPr: "This worker has no pull request that the console recorded.",
  tooLarge: "The diff of the pull request is larger than 1 MB: read it file by file (agents pr-file <id> <path>).",
  fileTooLarge: "The file is larger than 1 MB.",
  notARepo: "The worker's repo is not a repo of this console.",
  noBranch: "Run agents pr first: the console does not have this branch yet.",
} as const;
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
// The diff flags of an agent's read: no external diff driver and no text conversion, whatever a
// config says (as the clone views, since #112). The console's own repo config is the console's
// today; these keep a later config from running a program for an agent's read.
const AGENT_DIFF = ["--no-color", "--no-ext-diff", "--no-textconv"] as const;

// The range of a branch in a repo with no remote, in the CONSOLE's own repo: the commit of
// refs/heads/<branch> and its merge-base with refs/heads/<base>. Null when the console has no such
// branch. Both names reach git only as plain names, inside a full refs/heads/ name. The caller holds
// withRepoLock.
async function localRange(repoPath: string, branch: string, base: string): Promise<{ base: string; headSha: string; mergeBase: string } | null> {
  // localBranchView refuses a name that is not plain (it throws before any git run).
  const view = await localBranchView(repoPath, branch, base);
  if (view.head === null) return null;
  // console account, console repo: the common ancestor of the base and the branch commit.
  const mergeBase = (await git(repoPath, ["merge-base", `refs/heads/${base}`, view.head])).trim();
  return { base, headSha: view.head, mergeBase };
}

// The base of a branch ticket: the branch the console repo has checked out, else main.
async function checkedOutBase(repoPath: string): Promise<string> {
  try {
    // console account, console repo: the short name of HEAD (fails on a detached HEAD).
    const b = (await git(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim();
    if (validBranchName(b) === b) return b;
  } catch { /* detached HEAD or no commit: main */ }
  return "main";
}

// The shared reads of a range, for a GitHub PR and a local branch alike. Account: console; repo:
// the console repo (the caller holds withRepoLock).
const changedFiles = async (repoPath: string, mergeBase: string, headSha: string): Promise<{ status: string; path: string }[]> =>
  (await git(repoPath, ["diff", ...AGENT_DIFF, "--name-status", mergeBase, headSha]))
    .split("\n").filter(Boolean).map((l) => { const [status, ...p] = l.split("\t"); return { status, path: p.join("\t") }; });
const fileTree = async (repoPath: string, headSha: string): Promise<string[]> =>
  (await git(repoPath, ["ls-tree", "-r", "--name-only", headSha])).split("\n").filter(Boolean);
async function oneFile(repoPath: string, range: { mergeBase: string; headSha: string }, path: string): Promise<{ changed: boolean; text: string; headSha: string }> {
  const changed = (await git(repoPath, ["diff", ...AGENT_DIFF, "--name-only", range.mergeBase, range.headSha, "--", path])).trim() !== "";
  const text = changed
    ? await git(repoPath, ["diff", ...AGENT_DIFF, "-U1000000", range.mergeBase, range.headSha, "--", path])
    : await git(repoPath, ["show", "--no-textconv", `${range.headSha}:${path}`]);
  return { changed, text, headSha: range.headSha };
}

// The lines of a branch-diff that git could not read (git's text goes only to the log).
export const BRANCH_DIFF_ERR = {
  detached: "Your repo folder is not on a branch. Check out a branch, then look again.",
  failed: "Your server could not read the changes of this branch.",
} as const;

export function registerPrApi(app: FastifyInstance, deps: { workspaceDir: string; store?: Pick<SessionStore, "load">; log?: (line: string) => void }): void {
  const { workspaceDir } = deps;
  const log = deps.log ?? ((line: string) => console.warn(line));

  // The PR RECORDED on the worker's record (the number the console wrote when it opened it) and
  // the console's own repo of it: never a repo or a number that the caller gives.
  type Found = { name: string; slug: string | null; path: string };
  // A repo of the workspace by folder name, for a branch with no remote: a direct child folder
  // that is a git repo. "remote" when the repo has a remote (use its pull request), null when the
  // name is no such repo. Account: console; repo: the console repo.
  const localFolder = async (name: unknown): Promise<{ repo: Found } | "remote" | null> => {
    if (typeof name !== "string" || !name || name.startsWith("-") || name === WORK_FOLDER || name !== basename(name) || name === "." || name === "..") return null;
    const path = join(workspaceDir, name);
    try { await stat(join(path, ".git")); } catch { return null; }
    return (await isLocalRepo(path)) ? { repo: { name, slug: null, path } } : "remote";
  };
  // A repo of the user's pull-request view by folder name or slug; else a repo with no remote.
  const findRepo = async (name: unknown): Promise<Found | null> => {
    const repos = await listRepos(workspaceDir);
    const hit = repos.find((r) => r.name === name || r.slug === name);
    if (hit) return hit;
    const local = await localFolder(name);
    return local && local !== "remote" ? local.repo : null;
  };

  const recordedPr = async (id: string): Promise<{ repo: Found; pr: number } | { repo: Found; pr: null; branch: string; base: string } | { code: number; error: string }> => {
    const rec = deps.store ? await deps.store.load(id) : null;
    if (!rec) return { code: 404, error: "unknown agent" };
    // No PR number, and the repo has no remote: the worker's branch in the console repo.
    if (!rec.prNumber && rec.repo && rec.branch && rec.baseBranch
      && resolve(dirname(rec.repo)) === resolve(workspaceDir) && (await isLocalRepo(rec.repo))) {
      return { repo: { name: basename(rec.repo), slug: null, path: resolve(rec.repo) }, pr: null, branch: rec.branch, base: rec.baseBranch };
    }
    if (!rec.prNumber || !rec.repo || !Number.isInteger(rec.prNumber) || rec.prNumber <= 0) return { code: 404, error: PR_READ_ERR.noPr };
    const repos = await listRepos(workspaceDir);
    const repo = repos.find((r) => resolve(r.path) === resolve(rec.repo)) ?? repos.find((r) => r.name === basename(rec.repo));
    return repo ? { repo, pr: rec.prNumber } : { code: 404, error: PR_READ_ERR.notARepo };
  };

  // Repos available to review PRs from (those with a github.com origin).
  app.get("/api/pr/repos", async () => {
    const repos = await listRepos(workspaceDir);
    return { repos: repos.map((r) => ({ name: r.name, slug: r.slug })) };
  });

  // Load a PR's diff. Body: { repo, pr, base? }. `repo` matches either the
  // directory name or the owner/repo slug; `base` defaults to the repo's
  // GitHub default branch.
  app.post("/api/pr/diff", async (req, reply) => {
    const body = (req.body ?? {}) as { repo?: string; pr?: number | string; base?: string };

    const repos = await listRepos(workspaceDir);
    const repo = repos.find((r) => r.name === body.repo || r.slug === body.repo);
    if (!repo) { reply.code(400); return { error: "unknown repo" }; }

    const pr = Number(body.pr);
    if (!Number.isInteger(pr) || pr <= 0) { reply.code(400); return { error: "PR must be a positive integer" }; }

    let base = (body.base ?? "").trim();
    if (base && !REF_RE.test(base)) { reply.code(400); return { error: "invalid base ref" }; }

    try {
      const result = await withRepoLock(repo.path, async () => {
        const r = await prRange(repo.path, pr, base);
        const diff = await git(repo.path, ["diff", "--no-color", r.mergeBase, r.headSha]);
        // 5. Full file list at the PR head, so the tree can show every file,
        //    not just the changed ones.
        const tree = await fileTree(repo.path, r.headSha);
        return { diff, ...r, tree };
      });

      return { repo: repo.name, slug: repo.slug, pr, ...result };
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      const detail = String(err.stderr || err.message || e).trim().slice(0, 600);
      reply.code(502);
      return { error: `git failed: ${detail}` };
    }
  });

  // The diff of a worker's recorded PR, as GitHub shows it: the console's own fetch in its own
  // repo (prRange, the user's view), never the worker's clone. Its changed files, and the patch;
  // over 1 MB a 413 with the files, to read one by one.
  app.get("/api/agents/:id/pr-diff", async (req, reply) => {
    const got = await recordedPr((req.params as { id: string }).id);
    if ("error" in got) return reply.code(got.code).send({ error: got.error });
    const { repo, pr } = got;
    try {
      const r = await withRepoLock(repo.path, async () => {
        const range = got.pr === null ? await localRange(repo.path, got.branch, got.base) : await prRange(repo.path, got.pr);
        if (!range) return null;
        const files = await changedFiles(repo.path, range.mergeBase, range.headSha);
        const diff = await git(repo.path, ["diff", ...AGENT_DIFF, range.mergeBase, range.headSha]);
        return { ...range, files, diff };
      });
      if (!r) return reply.code(404).send({ error: PR_READ_ERR.noBranch });
      const head = { repo: repo.name, slug: repo.slug, pr, ...(got.pr === null ? { branch: got.branch } : {}), base: r.base, headSha: r.headSha, mergeBase: r.mergeBase, files: r.files };
      if (bytes(r.diff) > AGENT_READ_MAX) return reply.code(413).send({ error: PR_READ_ERR.tooLarge, ...head });
      return { ...head, diff: r.diff };
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      return reply.code(502).send({ error: `git failed: ${String(err.stderr || err.message || e).trim().slice(0, 400)}` });
    }
  });

  // One file of a worker's recorded PR: its full-context diff when the PR changes it, else its
  // content at the PR head. The same fetch as above; at most 1 MB.
  app.get("/api/agents/:id/pr-file", async (req, reply) => {
    const path = String((req.query as { path?: unknown }).path ?? "");
    if (!path || path.includes("\0") || path.startsWith("-")) return reply.code(400).send({ error: "invalid path" });
    const got = await recordedPr((req.params as { id: string }).id);
    if ("error" in got) return reply.code(got.code).send({ error: got.error });
    const { repo, pr } = got;
    try {
      const out = await withRepoLock(repo.path, async () => {
        const range = got.pr === null ? await localRange(repo.path, got.branch, got.base) : await prRange(repo.path, got.pr);
        return range ? oneFile(repo.path, range, path) : null;
      });
      if (!out) return reply.code(404).send({ error: PR_READ_ERR.noBranch });
      if (bytes(out.text) > AGENT_READ_MAX) return reply.code(413).send({ error: PR_READ_ERR.fileTooLarge });
      return { repo: repo.name, pr, path, headSha: out.headSha, changed: out.changed, ...(out.changed ? { patch: out.text } : { content: out.text }) };
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      return reply.code(502).send({ error: `git failed: ${String(err.stderr || err.message || e).trim().slice(0, 400)}` });
    }
  });

  // Load the diff of a branch in a repo with no remote (the console's own repo; the branch came
  // there through agents pr). Body: { repo: folder name, branch }. Base: the branch the repo has
  // checked out, else main. The answer has the shape of /api/pr/diff, with pr and slug null.
  // No caller gate, on purpose: the posture of the other /api/pr routes (read only, runs no command).
  app.post("/api/pr/branch-diff", async (req, reply) => {
    const body = (req.body ?? {}) as { repo?: string; branch?: string };
    const found = await localFolder(body.repo);
    if (!found) { reply.code(400); return { error: "unknown repo" }; }
    if (found === "remote") { reply.code(400); return { error: "the repo has a remote: use its pull request" }; }
    const { repo } = found;
    const branch = typeof body.branch === "string" ? body.branch : "";
    if (!branch || validBranchName(branch) !== branch) { reply.code(400); return { error: "invalid branch" }; }
    try {
      const result = await withRepoLock(repo.path, async () => {
        const base = await checkedOutBase(repo.path);
        const r = await localRange(repo.path, branch, base);
        if (!r) return null;
        const diff = await git(repo.path, ["diff", ...AGENT_DIFF, r.mergeBase, r.headSha]);
        return { diff, ...r, tree: await fileTree(repo.path, r.headSha) };
      });
      if (!result) { reply.code(404); return { error: "no such branch" }; }
      return { repo: repo.name, slug: null, pr: null, branch, base: result.base, headSha: result.headSha, mergeBase: result.mergeBase, diff: result.diff, tree: result.tree };
    } catch (e) {
      // A fixed line, git's text only in the log; 500, not 502 (the hosted edge hides a 502 body).
      // A detached HEAD (the base is then main) has its own line.
      const err = e as { stderr?: string; message?: string };
      log(`[pr] branch-diff of ${branch} in ${repo.name} failed: ${String(err.stderr || err.message || e).trim().slice(0, 600)}`);
      let detached = false;
      try {
        // console account, console repo: the branch HEAD is on (exit 1: detached).
        await git(repo.path, ["symbolic-ref", "-q", "HEAD"]);
      } catch (d) {
        detached = (d as { code?: unknown }).code === 1;
      }
      reply.code(500);
      return { error: detached ? BRANCH_DIFF_ERR.detached : BRANCH_DIFF_ERR.failed };
    }
  });

  // One file's content for the right pane. For a changed file we return the
  // full-context diff (whole file, with +/- highlighting); for any other file
  // we return its full content at the PR head so it can be browsed/read.
  // headSha/mergeBase come from a prior /api/pr/diff response (validated here).
  const SHA = /^[0-9a-fA-F]{7,40}$/;
  app.post("/api/pr/file", async (req, reply) => {
    const body = (req.body ?? {}) as { repo?: string; path?: string; headSha?: string; mergeBase?: string; changed?: boolean };

    const repo = await findRepo(body.repo);
    if (!repo) { reply.code(400); return { error: "unknown repo" }; }

    const path = String(body.path ?? "");
    if (!path || path.includes("\0") || path.startsWith("-")) { reply.code(400); return { error: "invalid path" }; }

    const headSha = String(body.headSha ?? "");
    if (!SHA.test(headSha)) { reply.code(400); return { error: "invalid headSha" }; }

    try {
      if (body.changed) {
        const mergeBase = String(body.mergeBase ?? "");
        if (!SHA.test(mergeBase)) { reply.code(400); return { error: "invalid mergeBase" }; }
        // -U with a huge context → the entire file as a diff (all lines shown).
        // A repo with no remote (slug null): the branch is from an agent, so no diff driver and no
        // text conversion (AGENT_DIFF), whatever the repo or account config says. Account: console;
        // repo: the console repo. A GitHub repo keeps its flags as before.
        const flags = repo.slug === null ? AGENT_DIFF : (["--no-color"] as const);
        const patch = await git(repo.path, ["diff", ...flags, "-U1000000", mergeBase, headSha, "--", path]);
        return { changed: true, patch };
      }
      const content = await git(repo.path, repo.slug === null ? ["show", "--no-textconv", `${headSha}:${path}`] : ["show", `${headSha}:${path}`]);
      return { changed: false, content };
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      const detail = String(err.stderr || err.message || e).trim().slice(0, 400);
      if (repo.slug === null) {
        // A repo with no remote: the fixed line of branch-diff, git's text only in the log; 500,
        // not 502 (the hosted edge hides a 502 body).
        log(`[pr] file view in ${repo.name} failed: ${detail}`);
        reply.code(500);
        return { error: BRANCH_DIFF_ERR.failed };
      }
      reply.code(502);
      return { error: `git failed: ${detail}` };
    }
  });
}
