// server/agents/localrepo.ts — a repo with no remote (spec F "No GitHub", build rules for PR 2):
// the git work of the console in the user's own repo folder: the first commit, the facts of a
// branch, and the merge of a branch into its base. Every git here runs as the CONSOLE ACCOUNT in
// the CONSOLE REPO (the user's repo folder, a main repo: runGit pins its common dir), through
// runGit, so hardened git when gitHardened(). Nothing here runs in an agent's clone.
// The branch content comes from an agent and may be hostile: the merge runs no command of it
// (build rules point 3), and a merge that does not end well leaves the folder as before (point 2),
// or says so when it cannot.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, rmdir, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitArgs, gitOpts, runGit, withRepoLock } from "./git.js";
import { gitTooOldLine, type GitVersionRead } from "./gitversion.js";
import { INFRA_DIRS, validBranchName } from "./worktree.js";

export const NEUTRAL_NAME = "ChoiBot";
export const NEUTRAL_EMAIL = "console@noreply.invalid";

// git's output here can be long (the paths of a large branch): never cut a git run short for it.
const MAX_BUFFER = 64 * 1024 * 1024;

// No hook on any git run here, in both modes: the repo config can name a hook folder in the
// repo (core.hooksPath=.husky), and a branch can bring hooks into it (--no-verify does not stop
// post-merge, post-checkout or reference-transaction).
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

// Each git run of a local merge (mergeLocalBranch) runs in the C locale: mergeFailure reads git's
// English text, so a server with another locale gets the same lines. GIT_LFS_SKIP_SMUDGE=1: a
// git-lfs filter of the console account's config writes the pointer file and fetches nothing. The
// other git runs here keep the server's env.
const mergeRuns = new AsyncLocalStorage<true>();
function mergeEnv(): { env?: NodeJS.ProcessEnv } {
  if (mergeRuns.getStore() !== true) return {};
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_LFS_SKIP_SMUDGE: "1" };
  delete env.LANGUAGE;
  return { env };
}

// timeout: a limit in ms for this one run (none: no limit, as for a merge of a large branch).
async function git(repo: string, args: string[], timeout?: number): Promise<string> {
  return (await runGit(repo, [...NO_HOOKS, "-C", repo, ...args], { maxBuffer: MAX_BUFFER, ...(timeout ? { timeout } : {}), ...mergeEnv() }, repo)).stdout;
}
// The same git run, with `input` on its stdin and its output as bytes (runGit gives text and
// takes no input): the argv and the env of runGit.
function gitBytes(repo: string, args: string[], input: string): Promise<Buffer> {
  return new Promise((done, fail) => {
    const child = execFile(
      "git",
      gitArgs(repo, [...NO_HOOKS, "-C", repo, ...args]),
      gitOpts(repo, { maxBuffer: MAX_BUFFER, encoding: "buffer" as const, ...mergeEnv() }, process.env, repo),
      (e, stdout) => (e ? fail(e) : done(stdout)),
    );
    // git can end before it reads all of the input: its exit code tells, not a pipe error.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}
// The exit code of a failed git run, or the errno code of a failed fs call.
const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;
// A git run whose exit 1 is an answer (no such ref, not an ancestor, no such key): false then.
async function holds(repo: string, args: string[]): Promise<boolean> {
  try {
    await git(repo, args);
    return true;
  } catch (e) {
    if (codeOf(e) === 1) return false;
    throw e;
  }
}
// The commit a rev names, or null when there is none (rev-parse exit 1).
async function commitOf(repo: string, rev: string): Promise<string | null> {
  try {
    return (await git(repo, ["rev-parse", "--verify", "-q", rev])).trim();
  } catch (e) {
    if (codeOf(e) === 1) return null;
    throw e;
  }
}
// git's error text, for the log only (never for a line the user reads).
function gitText(e: unknown): string {
  const err = e as { stderr?: unknown; message?: unknown } | null;
  return typeof err?.stderr === "string" && err.stderr.trim() ? err.stderr : String(err?.message ?? e);
}
// A branch or base name as git keeps it under refs/heads/ (no rev syntax: ~ ^ @{ .. and no
// leading "-"), so refs/heads/<name> names that branch and nothing else.
function plainBranch(name: string): string {
  if (validBranchName(name) !== name) throw new Error(`invalid branch name: ${JSON.stringify(name)}`);
  return name;
}

// True when the repo has no remote (`git remote` prints nothing). Not a git repo, or a git
// failure: false.
export async function isLocalRepo(repoPath: string): Promise<boolean> {
  try {
    // console account, console repo: its remotes.
    return (await git(repoPath, ["remote"])).trim() === "";
  } catch {
    return false;
  }
}

// The -c pair of the neutral name for each of user.name and user.email that has no value in the
// config git reads in this repo (the repo's own, the account's global); [] when both have one.
export async function identityArgs(repoPath: string, timeout?: number): Promise<string[]> {
  const out: string[] = [];
  for (const [key, neutral] of [["user.name", NEUTRAL_NAME], ["user.email", NEUTRAL_EMAIL]] as const) {
    let value = "";
    try {
      // console account, console repo: the value git would use (exit 1: none).
      value = (await git(repoPath, ["config", "--get", key], timeout)).trim();
    } catch (e) {
      if (codeOf(e) !== 1) throw e;
    }
    if (value === "") out.push("-c", `${key}=${neutral}`);
  }
  return out;
}

// The limit of each git run of "Make the repo": 15 s, the limit of the old `git init` of the
// repos route. A git that hangs (a lock, a slow disk) then ends, and the route gives its error.
const INIT_MS = 15_000;

// "Make the repo": a new repo on main with one empty first commit, in the git name of the account
// or, for a key with no value, the neutral one (on this one command, never written to config).
export async function initLocalRepo(dest: string): Promise<void> {
  // console account, the new console repo: git makes the folder. No -C and no common dir pin:
  // the repo is not there yet.
  await runGit(dest, [...NO_HOOKS, "init", "-q", "-b", "main", dest], { timeout: INIT_MS });
  // console account, console repo: the empty first commit, with no hook (not the account's either).
  await git(dest, [...(await identityArgs(dest, INIT_MS)), "commit", "-q", "--allow-empty", "--no-verify", "-m", "First commit"], INIT_MS);
}

export type LocalBranchView = { branch: string; base: string; head: string | null; ahead: number; behind: number; merged: boolean };

// The facts of a branch against its base, both under refs/heads/ of the console repo. head null:
// no such branch. A base that is not there: git's error.
export async function localBranchView(repoPath: string, branch: string, base: string): Promise<LocalBranchView> {
  plainBranch(branch);
  plainBranch(base);
  // console account, console repo: the commit of the branch.
  const head = await commitOf(repoPath, `refs/heads/${branch}^{commit}`);
  if (head === null) return { branch, base, head: null, ahead: 0, behind: 0, merged: false };
  // console account, console repo: commits only on the base (left), only on the branch (right).
  const [behind, ahead] = (await git(repoPath, ["rev-list", "--left-right", "--count", `refs/heads/${base}...${head}`]))
    .trim().split(/\s+/).map(Number);
  // console account, console repo: the branch is in the base.
  const merged = await holds(repoPath, ["merge-base", "--is-ancestor", head, `refs/heads/${base}`]);
  return { branch, base, head, ahead, behind, merged };
}

// error: a fixed line for the user (no git text). detail: git's text of a failure, for the log.
export type LocalMergeResult =
  | { ok: true; commit: string; fastForward: boolean; already: boolean }
  | { ok: false; reason: "dirty" | "not-base" | "moved" | "untracked" | "conflict" | "failed"; error: string; detail?: string };

const DIRTY = "Your repo folder has changes that are not committed. Commit them or remove them, then merge.";
const MOVED = "New commits since you opened this. Look again.";
const notBase = (base: string) => `Your repo folder is not on ${base}. Check out ${base}, then merge.`;
const inTheWay = (path: string) =>
  `This branch adds ${path}, and your repo folder has a file with that name that git does not keep. Move that file away, then merge.`;
const noClean = (base: string) =>
  `This branch does not merge cleanly into ${base}. Ask your helper to merge the newer ${base} into its branch first.`;
// The line of a merge that did not work, with the folder as before (also the route's line for a
// throw: each throw here comes before any write).
export const MERGE_FAILED = "The merge did not work. Your repo folder is as before.";
// The route's line for a read of the branch facts that failed (git's text goes to the log).
export const readFailed = (branch: string) => `Your server could not read the branch ${branch}. Try again.`;
const DAMAGED = "The merge did not work: this branch has a damaged tree. Your repo folder is as before.";
const NESTED = "This branch changes a folder that holds another repo. Merge it by hand.";
const KEPT = "The merge did not work: this branch changes a folder that your server keeps for its helpers. Your repo folder is as before.";
const tooLarge = (path: string) => `This branch replaces the folder ${path}, and that folder is too large to check. Merge it by hand.`;
const CHANGED = "The merge did not work: its result is not the one that was checked. Your repo folder is as before.";
const NOT_BACK = "The merge did not work. Your repo folder may not be as before: look at it before you merge again.";
const refuse = (reason: Exclude<LocalMergeResult, { ok: true }>["reason"], error: string, detail?: string): LocalMergeResult =>
  ({ ok: false, reason, error, ...(detail !== undefined ? { detail } : {}) });
const failed = (e: unknown): LocalMergeResult => refuse("failed", MERGE_FAILED, gitText(e));

// The refusal for a git merge that failed, with the folder put back as before. git's refusals of
// a file in its way get the line of that case; any other failure gets one fixed line. git's text
// goes only to the detail. Exported for its own test.
export function mergeFailure(e: unknown): LocalMergeResult {
  const text = gitText(e);
  if (/would lose untracked files|untracked working tree files would be overwritten/.test(text)) {
    // git lists the paths after the line, each after a tab, as they are (no quotes).
    const path = /^\t(.+)$/m.exec(text)?.[1];
    return path ? refuse("untracked", inTheWay(path), text) : refuse("failed", MERGE_FAILED, text);
  }
  if (/would be overwritten by merge/.test(text)) return refuse("dirty", DIRTY, text);
  return refuse("failed", MERGE_FAILED, text);
}

// One merge at a time per repo (two presses, two devices): a promise chain keyed by the real path.
// Inside it, the merge holds withRepoLock (agents/git.ts) too: the lock of the other console git
// work on the folder (the /api/pr routes). Nothing in mergeNow takes withRepoLock again.
const chains = new Map<string, Promise<unknown>>();
async function oneAtATime<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  let key: string;
  try { key = await realpath(repoPath); } catch { key = resolve(repoPath); }
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}

// The merge of the commit `head` (the one the confirm showed) of refs/heads/<branch> into <base>,
// in the user's repo folder (build rules point 2). Refused with a fixed line, the folder as it
// was: tracked changes or a merge in progress, HEAD not on <base>, the branch no longer at head,
// a conflict, a damaged branch tree, a change to a folder that holds another repo or that the
// console keeps for its agents, or a file the merge would write over that git does not keep.
// Any other failure: what the merge did is undone, with no reset --hard (a change of the user
// that is not in the index stays); a folder it cannot put back gets its own line. Throws on a
// name that is not a plain branch name, and on a git failure in a check (nothing written).
// A git older than 2.38 (no `merge-tree --write-tree`): refused with the fixed line of
// gitversion.ts before any git run. `gitVersion`: the text of `git --version` (default: the
// server's git, read once). `worktreeRoot`: the agents' worktree root (default:
// AGENT_WORKTREE_ROOT, else .agent-worktrees).
export async function mergeLocalBranch(
  repoPath: string, o: { branch: string; base: string; head: string }, deps: { gitVersion?: GitVersionRead; worktreeRoot?: string } = {},
): Promise<LocalMergeResult> {
  plainBranch(o.branch);
  plainBranch(o.base);
  const old = await gitTooOldLine(deps.gitVersion);
  if (old !== null) return refuse("failed", old, "git is older than 2.38");
  const kept = keptFolders(repoPath, deps.worktreeRoot ?? (process.env.AGENT_WORKTREE_ROOT?.trim() || ".agent-worktrees"));
  return oneAtATime(repoPath, () => withRepoLock(repoPath, () => mergeRuns.run(true, () => mergeNow(repoPath, o, kept))));
}

// The first folder names in the repo that the console keeps for its agents: INFRA_DIRS
// (worktree.ts), and the worktree root when it is a folder in the repo.
function keptFolders(repoPath: string, worktreeRoot: string): ReadonlySet<string> {
  const kept = new Set(INFRA_DIRS);
  const rel = relative(resolve(repoPath), resolve(repoPath, worktreeRoot));
  const first = rel.split(sep)[0];
  if (rel !== "" && first !== ".." && !isAbsolute(rel)) kept.add(first);
  return kept;
}

// True when the merge changes (adds, changes or removes) a path whose first part is a kept folder.
async function changesKept(repo: string, before: string, tree: string, kept: ReadonlySet<string>): Promise<boolean> {
  // console account, console repo: the paths that differ between the two trees. A diff of two
  // trees opens no nested repo; --ignore-submodules=none after the hardened =all: a gitlink too.
  const out = (await git(repo, ["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", before, tree])).split("\0");
  return out.some((p) => p !== "" && kept.has(p.split("/")[0]));
}

// Tracked files that differ from HEAD (staged or not); untracked files do not count.
async function trackedChanges(repo: string): Promise<boolean> {
  // console account, console repo.
  return (await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=no"])) !== "";
}

// The refusal for a folder not ready to merge into: a merge in progress or tracked changes, HEAD
// not on <base>, HEAD not at `before` (when given). null: ready.
async function notReady(repo: string, base: string, before?: string): Promise<LocalMergeResult | null> {
  // console account, console repo: a merge in progress, or tracked changes.
  if ((await holds(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])) || (await trackedChanges(repo))) return refuse("dirty", DIRTY);
  // console account, console repo: the branch HEAD is on (exit 1: detached).
  let on = "";
  try { on = (await git(repo, ["symbolic-ref", "-q", "HEAD"])).trim(); } catch (e) { if (codeOf(e) !== 1) throw e; }
  if (on !== `refs/heads/${base}`) return refuse("not-base", notBase(base));
  // console account, console repo: the commit HEAD is at.
  if (before !== undefined && (await commitOf(repo, "HEAD^{commit}")) !== before) return refuse("moved", MOVED);
  return null;
}

async function mergeNow(repo: string, o: { branch: string; base: string; head: string }, kept: ReadonlySet<string>): Promise<LocalMergeResult> {
  // 1, 2. A merge in progress or tracked changes; HEAD not on the base.
  const first = await notReady(repo, o.base);
  if (first !== null) return first;
  // 3. console account, console repo: the branch still at the commit of the press. From here on
  //    o.head is a full commit id.
  if ((await commitOf(repo, `refs/heads/${o.branch}^{commit}`)) !== o.head) return refuse("moved", MOVED);
  // console account, console repo: the commit of before.
  const before = await commitOf(repo, "HEAD^{commit}");
  if (before === null) throw new Error("the repo has no commit on its base");
  // 4. console account, console repo: the branch is in the base already.
  if (await holds(repo, ["merge-base", "--is-ancestor", o.head, before])) return { ok: true, commit: before, fastForward: false, already: true };
  // 5. A tree of the branch that git does not write itself, at any depth: refused before any
  //    write. A failed look: refused too (nothing is written yet).
  let damaged: boolean;
  try {
    damaged = await newTreeDamaged(repo, before, o.head);
  } catch (e) {
    return failed(e);
  }
  if (damaged) return refuse("failed", DAMAGED);
  // 6. console account, console repo: the tree the merge will make, with no write to the folder
  //    or the index (merge-tree: exit 1 is a conflict).
  let tree: string;
  try {
    tree = (await git(repo, ["merge-tree", "--write-tree", "--no-messages", "-z", before, o.head])).split("\0")[0];
  } catch (e) {
    return codeOf(e) === 1 ? refuse("conflict", noClean(o.base)) : failed(e);
  }
  // 7. console account, console repo: a fast-forward writes the branch's own tree, not the one
  //    merge-tree made; they differ only for a tree git does not make itself (step 5 refuses each
  //    such tree; this is the second guard). So on a fast-forward the merge-tree tree is the tree
  //    git writes, as on a true merge.
  if ((await holds(repo, ["merge-base", "--is-ancestor", before, o.head])) &&
      tree !== (await git(repo, ["rev-parse", "--verify", `${o.head}^{tree}`])).trim()) {
    return refuse("failed", DAMAGED);
  }
  // A path in a folder that the console keeps for its agents (an agent worktree, its hook and
  // skill folders): refused before any write. No branch has a reason to change one.
  if (await changesKept(repo, before, tree, kept)) return refuse("failed", KEPT);
  // 8. A gitlink of before that the merge would do more to than give a new commit id: refused
  //    before any write (git removes the folder of such a gitlink, the repo in it too, to write
  //    a file or a link at its name).
  if (await changesNested(repo, before, tree)) return refuse("failed", NESTED);
  // 9. What the merge adds, and a file or another repo in the way of it. A failed look: refused
  //    (nothing is written yet).
  let plan: Awaited<ReturnType<typeof planAdds>>;
  try {
    plan = await planAdds(repo, before, tree);
  } catch (e) {
    return failed(e);
  }
  if ("refusal" in plan) return plan.refusal;
  // 10. The first checks again, right before the merge: an edit or a commit since then.
  const again = await notReady(repo, o.base, before);
  if (again !== null) return again;
  // A window with no lock: between the check above and the start of git merge (milliseconds),
  // the user's own shell can still change the folder (a new ignored file at a path the merge
  // adds, a switch to another branch). Only a command at that exact moment can do it, so the
  // window is accepted. git merge still moves the base only from the commit it read itself (a
  // compare-and-swap on the ref), and step 13 compares the tree git wrote.
  // 11. console account, console repo: the merge of the commit id (never the branch name), with no
  //    hook, no signature check, a fast-forward when it can; the neutral name only for a key git
  //    has no value for.
  try {
    await git(repo, [
      ...(await identityArgs(repo)),
      "merge", "--no-edit", "--no-verify", "--no-verify-signatures", "--ff", "-m", `Merge branch '${o.branch}'`, o.head,
    ]);
  } catch (e) {
    // 12. console account, console repo: unmerged entries mean a conflict; a failed look: not a
    //     conflict. The put back runs in any case.
    let conflict = false;
    let back = false;
    try {
      conflict = (await git(repo, ["ls-files", "-u", "-z"])) !== "";
    } catch {
      conflict = false;
    } finally {
      back = await putBack(repo, before, o.head, tree, plan.adds);
    }
    if (!back) return refuse("failed", NOT_BACK, gitText(e));
    return conflict ? refuse("conflict", noClean(o.base), gitText(e)) : mergeFailure(e);
  }
  // 13. console account, console repo: the tree git wrote must be the tree merge-tree made, the
  //     one the checks above saw (a merge driver of the repo config can give another result on
  //     its second run). Another tree: put back from the tree git wrote, and refused.
  //     A failed look: no put back (the tree git wrote is not known), and the line says so.
  let written: string;
  let after: string | null;
  try {
    written = (await git(repo, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
    // 14. console account, console repo: the commit the base is at now.
    after = await commitOf(repo, "HEAD^{commit}");
  } catch (e) {
    return refuse("failed", NOT_BACK, gitText(e));
  }
  if (written !== tree) return refuse("failed", (await putBack(repo, before, o.head, written, plan.adds)) ? CHANGED : NOT_BACK);
  if (after === null) return refuse("failed", NOT_BACK, "no commit after the merge");
  return { ok: true, commit: after, fastForward: after === o.head, already: false };
}

// The modes git writes in a tree (a folder: 40000, with no 0 before it).
const TREE_MODES = new Set(["100644", "100755", "120000", "40000", "160000"]);
const SLASH = Buffer.from("/");

// A tree object of the branch that the base does not have and that git never writes. merge-tree
// and the checkout read such a tree in different ways (two entries of one name: merge-tree keeps
// one, the checkout writes both; a "/" in a name or entries out of git's order: the walk of two
// trees pairs the wrong entries), also in a folder that merge-tree takes from the branch as it
// is. So the folder could be left half merged. The walk is our own: rev-list --objects lists no
// tree whose first entry git cannot read (an empty name, a mode that is not a number), and it
// says nothing of it.
async function newTreeDamaged(repo: string, before: string, head: string): Promise<boolean> {
  // console account, console repo: the commits of the branch that the base does not have (no
  // tree is read for this).
  const commits = (await git(repo, ["rev-list", head, "--not", before])).split("\n").filter(Boolean);
  if (commits.length === 0) return false;
  // console account, console repo: the trees of the base (its folders and its top): not looked
  // at, and the walk does not go into them. The default output ("<mode> SP <type> SP <id> TAB
  // <path>", NUL at the end; git 2.36 added --format).
  const known = new Set((await git(repo, ["ls-tree", "-r", "-d", "-z", before])).split("\0").filter(Boolean).flatMap(treeIdOf));
  known.add((await git(repo, ["rev-parse", "--verify", `${before}^{tree}`])).trim());
  const idBytes = head.length / 2;
  let level: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!known.has(id) && !seen.has(id)) {
      seen.add(id);
      level.push(id);
    }
  };
  for (const c of await readObjects(repo, commits)) {
    const top = c?.type === "commit" ? /^tree ([0-9a-f]+)\n/.exec(c.body.toString("latin1")) : null;
    if (top === null) return true;
    add(top[1]);
  }
  // One folder level per git run, each tree once.
  while (level.length > 0) {
    const objs = await readObjects(repo, level);
    level = [];
    for (const t of objs) {
      const subs = t?.type === "tree" ? soundTree(t.body, idBytes) : null;
      if (subs === null) return true;
      subs.forEach(add);
    }
  }
  return false;
}

// The id of a folder entry of `ls-tree -r -d -z` ("<mode> SP tree SP <id> TAB <path>"): [id]. A
// gitlink entry ("commit"): []. A record that does not parse: an Error.
function treeIdOf(rec: string): string[] {
  const m = /^[0-7]+ (tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(rec);
  if (m === null) throw new Error("ls-tree: a record that does not parse");
  return m[1] === "tree" ? [m[2]] : [];
}

// console account, console repo: the objects as git keeps them, as bytes, in the order asked
// (null: an object git does not have).
async function readObjects(repo: string, ids: string[]): Promise<({ type: string; body: Buffer } | null)[]> {
  const out = await gitBytes(repo, ["cat-file", "--batch"], ids.map((id) => `${id}\n`).join(""));
  const objs: ({ type: string; body: Buffer } | null)[] = [];
  for (let at = 0; at < out.length;) {
    // "<id> <type> <size>\n<content>\n", or "<id> missing\n".
    const eol = out.indexOf(0x0a, at);
    if (eol < 0) throw new Error("cat-file: output cut short");
    const [, type, size] = out.toString("latin1", at, eol).split(" ");
    if (size === undefined) {
      objs.push(null);
      at = eol + 1;
      continue;
    }
    const length = Number(size);
    if (!Number.isSafeInteger(length) || eol + 1 + length > out.length) throw new Error("cat-file: output cut short");
    objs.push({ type, body: out.subarray(eol + 1, eol + 1 + length) });
    at = eol + 1 + length + 1;
  }
  if (objs.length !== ids.length) throw new Error("cat-file: not each object");
  return objs;
}

// A raw tree as git writes it: each entry "<mode> <name>\0<id>", a mode of TREE_MODES, a name
// that is not empty, ".", "..", ".git" in any case and has no "/", each name once, and the
// entries in git's order (bytes; a folder sorts as its name with a "/" after it), each after the
// one before. The ids of its folders, or null for a tree git never writes.
function soundTree(raw: Buffer, idBytes: number): string[] | null {
  const names = new Set<string>();
  const subs: string[] = [];
  let last: Buffer | null = null;
  for (let at = 0; at < raw.length;) {
    const space = raw.indexOf(0x20, at);
    const nul = space < 0 ? -1 : raw.indexOf(0x00, space + 1);
    if (nul < 0 || nul + 1 + idBytes > raw.length) return null;
    const mode = raw.toString("latin1", at, space);
    const name = raw.subarray(space + 1, nul);
    const id = raw.toString("hex", nul + 1, nul + 1 + idBytes);
    at = nul + 1 + idBytes;
    // latin1: one char per byte, so two names are one string only when their bytes are the same.
    const text = name.toString("latin1");
    if (!TREE_MODES.has(mode) || text === "" || text === "." || text === ".." || text.includes("/") ||
        text.toLowerCase() === ".git" || names.has(text)) return null;
    names.add(text);
    const key = mode === "40000" ? Buffer.concat([name, SLASH]) : name;
    if (last !== null && Buffer.compare(last, key) >= 0) return null;
    last = key;
    if (mode === "40000") subs.push(id);
  }
  return subs;
}

// The gitlink paths of a commit's tree (mode 160000): each can be a folder that holds another
// repo of the user.
async function gitlinksOf(repo: string, rev: string): Promise<Set<string>> {
  const links = new Set<string>();
  // console account, console repo: each file, link and gitlink of the tree, with its mode.
  for (const rec of (await git(repo, ["ls-tree", "-r", "-z", "--full-tree", rev])).split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab > 0 && rec.startsWith("160000 ")) links.add(rec.slice(tab + 1));
  }
  return links;
}

// The path is one of the gitlink paths, or in the folder of one.
function inNested(links: Set<string>, path: string): boolean {
  if (links.size === 0) return false;
  for (let at = path.length; at > 0; at = path.lastIndexOf("/", at - 1)) {
    if (links.has(path.slice(0, at))) return true;
  }
  return false;
}

// True when the change from before's tree to the merge's tree does more to a gitlink of before
// than give it a new commit id: the gitlink becomes a file or a link, or goes (a folder at its
// name is that too), or a path changes in its folder. True also when a file or a link of before
// becomes a gitlink. A new gitlink, and a new commit id for one, are not that: git writes only
// its own index and HEAD for them, never the folder. Exported for its own test.
export async function changesNested(repo: string, before: string, tree: string): Promise<boolean> {
  const links = await gitlinksOf(repo, before);
  // console account, console repo: each change between the two trees, as ":<mode before> <mode
  // after> <id> <id> <letter>", NUL, the path, NUL. --ignore-submodules=none after the hardened
  // =all (the last one counts): =all hides a gitlink that goes, comes, or gets a new id. A diff
  // of two trees opens no nested repo.
  const out = (await git(repo, ["diff", "--raw", "-z", "--no-renames", "--ignore-submodules=none", before, tree])).split("\0");
  for (let i = 0; i + 1 < out.length; i += 2) {
    const [was, is] = out[i].slice(1).split(" ");
    const idOnly = was === "160000" && is === "160000";
    if (inNested(links, out[i + 1]) && !idOnly) return true;
    if (is === "160000" && was !== "160000" && was !== "000000") return true;
  }
  return false;
}

// What the merge may add to the folder: each path it adds (wasDir: a real folder stood there, a
// folder that becomes a file), and the folders on the way that were not a real folder (git makes
// them).
export type Adds = { paths: { path: string; wasDir: boolean }[]; dirs: string[] };

// The limits of the walk of a real folder that the merge would replace: a folder deeper than
// WALK_DEPTH levels, or with more than WALK_ENTRIES entries in all, is not checked and is refused.
const WALK_DEPTH = 64;
const WALK_ENTRIES = 20_000;

// The paths the merge adds, or the refusal for the first one where it would write over something
// in the folder that git does not keep. git overwrites an ignored file (the user's .env), and
// removes one where it needs a folder; git itself refuses an untracked file that is not ignored,
// and this line is clearer. git lists nothing in a folder that holds another repo (a nested repo,
// a linked worktree, a submodule checkout), so the checks here look at the file system: a .git
// entry of any kind in a folder from the spot up to the repo folder (with no spot: from the
// deepest folder of the path that is there), and each entry in a real folder at the spot. A file
// or a link at the spot that before's tree does not have is refused too: the put back takes a
// file with the bytes of the merge's tree.
async function planAdds(repo: string, before: string, tree: string): Promise<{ refusal: LocalMergeResult } | { adds: Adds }> {
  // console account, console repo: the paths added against the tree merge-tree made, the tree git
  // writes (folder rename detection can move a new file; a damaged branch tree is refused
  // before). --ignore-submodules=none after the hardened =all (the last one counts): a gitlink is
  // a path too. A diff of two trees opens no nested repo.
  const added = (await git(repo, ["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", "--diff-filter=A", before, tree]))
    .split("\0").filter(Boolean);
  const adds: Adds = { paths: [], dirs: [] };
  const dirs = new Set<string>();
  const hasGit = new Map<string, boolean>();
  let tracked: Set<string> | null = null;
  // console account, console repo: each file, link and gitlink of before's tree. The index is at
  // before (no tracked change), so a file or a link that is not one of them is not git's.
  const trackedPaths = async (): Promise<Set<string>> =>
    (tracked ??= new Set((await git(repo, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", before])).split("\0").filter(Boolean)));
  for (const path of added) {
    const at = await look(repo, path);
    if (at === null) continue;
    // Nothing at the path: git writes it into the deepest folder of the path that is there. That
    // folder, or one above it, can hold another repo (a nested repo, a linked worktree).
    if (at.spot === null && at.under !== "" && (await inOtherRepo(repo, at.under, true, hasGit))) {
      return { refusal: refuse("failed", NESTED) };
    }
    if (at.spot !== null) {
      if (await inOtherRepo(repo, at.spot, at.wasDir, hasGit)) return { refusal: refuse("failed", NESTED) };
      if (at.wasDir) {
        const found = await notInBefore(repo, at.spot, await trackedPaths());
        if (found === "nested") return { refusal: refuse("failed", NESTED) };
        if (found === "file") return { refusal: refuse("untracked", inTheWay(at.spot)) };
        if (found === "large") return { refusal: refuse("untracked", tooLarge(at.spot)) };
      }
      // console account, console repo: anything at or under spot that git does not keep (ignored
      // files too: no exclude option).
      if ((await git(repo, ["ls-files", "-z", "--others", "--directory", "--no-empty-directory", "--", `:(literal)${at.spot}`])) !== "") {
        return { refusal: refuse("untracked", inTheWay(at.spot)) };
      }
      if (!at.wasDir && !(await trackedPaths()).has(at.spot)) return { refusal: refuse("untracked", inTheWay(at.spot)) };
    }
    adds.paths.push({ path, wasDir: at.wasDir });
    for (const d of at.newDirs) dirs.add(d);
  }
  adds.dirs = [...dirs];
  return { adds };
}

// True when a folder from `spot` (when a real folder is there) up to the repo folder, not the repo
// folder itself, has a .git entry of any kind (lstat: a folder, a file, a link). Each folder on the
// way is a real folder (look). `cache`: the answer for each folder looked at.
async function inOtherRepo(repo: string, spot: string, wasDir: boolean, cache: Map<string, boolean>): Promise<boolean> {
  const parts = spot.split("/");
  for (let i = wasDir ? parts.length : parts.length - 1; i >= 1; i--) {
    const folder = parts.slice(0, i).join("/");
    let has = cache.get(folder);
    if (has === undefined) {
      try {
        await lstat(join(repo, folder, ".git"));
        has = true;
      } catch (e) {
        if (codeOf(e) !== "ENOENT" && codeOf(e) !== "ENOTDIR") throw e;
        has = false;
      }
      cache.set(folder, has);
    }
    if (has) return true;
  }
  return false;
}

// What is in the real folder at `spot` that before's tree does not have, from the file system
// (lstat, no link followed): "nested" (a .git entry), "file" (a file, a link or any other entry
// that is not a folder), "large" (more than WALK_DEPTH levels or WALK_ENTRIES entries: not
// checked), or null (only folders, empty ones too, and paths of before's tree).
async function notInBefore(repo: string, spot: string, tracked: Set<string>): Promise<"nested" | "file" | "large" | null> {
  let entries = 0;
  let level = [spot];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth >= WALK_DEPTH) return "large";
    const next: string[] = [];
    for (const folder of level) {
      const names = await readdir(join(repo, folder));
      entries += names.length;
      if (entries > WALK_ENTRIES) return "large";
      for (const name of names) {
        if (name === ".git") return "nested";
        const rel = `${folder}/${name}`;
        if ((await lstat(join(repo, rel))).isDirectory()) next.push(rel);
        else if (!tracked.has(rel)) return "file";
      }
    }
    level = next;
  }
  return null;
}

// What of `path` is in the folder now. spot: the part of it that the merge would replace (the
// path itself, or a part before it that is not a folder: a file or a link where git needs a
// folder), null when nothing is there. newDirs: the parts before it that are not a real folder.
// wasDir: a real folder is at the path. under (spot null only): the deepest part of the path that
// is there, a real folder ("": the repo folder). The walk never goes through a link. null: a path
// git refuses itself (a part "", ".", ".." or .git in any case; a name too long), not looked up.
async function look(repo: string, path: string): Promise<{ spot: string | null; newDirs: string[]; wasDir: boolean; under: string } | null> {
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.toLowerCase() === ".git")) return null;
  const from = (i: number) => parts.slice(i, -1).map((_, k) => parts.slice(0, i + k + 1).join("/"));
  for (let i = 1; i <= parts.length; i++) {
    const spot = parts.slice(0, i).join("/");
    let isDir: boolean;
    try {
      isDir = (await lstat(join(repo, spot))).isDirectory();
    } catch (e) {
      if (codeOf(e) === "ENAMETOOLONG") return null;
      if (codeOf(e) !== "ENOENT") throw e;
      return { spot: null, newDirs: from(i - 1), wasDir: false, under: parts.slice(0, i - 1).join("/") };
    }
    if (i === parts.length) return { spot, newDirs: [], wasDir: isDir, under: "" };
    if (!isDir) return { spot, newDirs: from(i - 1), wasDir: false, under: "" };
  }
  return null;
}

// The folder back at `before` after a merge that did not end well, with no reset --hard. True:
// HEAD, the index and the folder are as before (a change of someone else to a tracked file
// stays). False: not all of it could be put back. Never throws.
async function putBack(repo: string, before: string, head: string, tree: string, adds: Adds): Promise<boolean> {
  try {
    // console account, console repo: end a merge git left in progress (abort keeps a change that
    // is not in the index).
    if (await holds(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])) await git(repo, ["merge", "--abort"]);
    // console account, console repo: HEAD and the index back at before when the merge moved them
    // (reset --merge keeps a change that is not in the index). Only from the merge's own result:
    // HEAD at the branch (a fast-forward) or at a merge commit of before and the branch, and the
    // index exactly the merge's tree. Anything else in the index (a change staged meanwhile) would
    // go: no reset then.
    const now = await commitOf(repo, "HEAD^{commit}");
    if (now !== before || !(await indexAt(repo, before))) {
      if (now === null) return false;
      if (now !== before) {
        const parents = (await git(repo, ["rev-list", "--parents", "-n", "1", now])).trim().split(" ").slice(1);
        if (now !== head && parents.join(" ") !== `${before} ${head}`) return false;
      }
      if (!(await indexAt(repo, tree))) return false;
      await git(repo, ["reset", "--merge", "-q", before]);
    }
    if ((await commitOf(repo, "HEAD^{commit}")) !== before || !(await indexAt(repo, before)) ||
        (await holds(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]))) return false;
    const removed = await removeAdds(repo, before, tree, adds);
    const restored = await restoreWritten(repo, before, tree);
    return removed && restored;
  } catch {
    return false;
  }
}

// The index has exactly the entries of `rev` (a commit or a tree).
async function indexAt(repo: string, rev: string): Promise<boolean> {
  // console account, console repo: index against the commit (exit 1: they differ; --cached opens
  // no nested repo).
  return holds(repo, ["diff", "--cached", "--quiet", "--no-renames", "--ignore-submodules=none", rev, "--"]);
}

// What stands at `path`, the walk never through a link: "none" (nothing there, or a part on the
// way missing), "odd" (a part on the way that is not a real folder), or the lstat of the path.
async function standing(repo: string, path: string): Promise<Stats | "none" | "odd"> {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    let s: Stats;
    try {
      s = await lstat(join(repo, parts.slice(0, i).join("/")));
    } catch (e) {
      if (codeOf(e) === "ENOENT") return "none";
      throw e;
    }
    if (i === parts.length) return s;
    if (!s.isDirectory()) return "odd";
  }
  return "none";
}

// Removes what the merge wrote at the paths it adds: a file or a link with exactly the bytes of
// the entry in the merge's tree, a folder it made that is empty; then the empty folders it made
// on the way, the deepest first. Never a file, a link or a gitlink that before's tree has,
// whatever the list says (a tracked file goes back from the index, restoreWritten). A folder of
// before's tree is not in that rule: the merge can write a file at its name, and a folder at the
// name of a file of before (a change of kind), and both must go so that restoreWritten can put
// the tracked paths back. rmdir takes only an empty folder. True: nothing the merge may have
// written is left there (a file with other bytes, or a folder with files, stays and gives false;
// a file of before's tree in the list gives false too: the list is not what git did). A gitlink
// path of before, and each path in its folder, is never removed (the folder can hold another repo
// of the user); one in the list gives false. Exported for its own test.
export async function removeAdds(repo: string, before: string, tree: string, adds: Adds): Promise<boolean> {
  if (adds.paths.length === 0) return true;
  // console account, console repo: each file, link and gitlink of before's tree (not its folders).
  const tracked = new Set((await git(repo, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", before])).split("\0").filter(Boolean));
  const links = await gitlinksOf(repo, before);
  // console account, console repo: the blob of each added path in the merge's tree.
  const wanted = new Set(adds.paths.map((p) => p.path));
  const blobs = new Map<string, { mode: string; oid: string }>();
  for (const rec of (await git(repo, ["ls-tree", "-r", "-z", "--full-tree", tree])).split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0 || !wanted.has(rec.slice(tab + 1))) continue;
    const [mode, , oid] = rec.slice(0, tab).split(" ");
    blobs.set(rec.slice(tab + 1), { mode, oid });
  }
  const algo = tree.length === 64 ? "sha256" : "sha1";
  let clean = true;
  for (const { path, wasDir } of adds.paths) {
    if (tracked.has(path) || inNested(links, path)) {
      clean = false;
      continue;
    }
    const s = await standing(repo, path);
    if (s === "none" || s === "odd") continue;
    const full = join(repo, path);
    if (s.isDirectory()) {
      if (!wasDir) clean = (await removeEmptyDir(full)) && clean;
      continue;
    }
    const blob = blobs.get(path);
    const isLink = blob?.mode === "120000";
    if (blob && (isLink ? s.isSymbolicLink() : s.isFile()) && (await blobIdOf(full, isLink, algo)) === blob.oid) await unlink(full);
    else clean = false;
  }
  for (const dir of [...adds.dirs].sort((a, b) => b.split("/").length - a.split("/").length)) {
    if (inNested(links, dir)) {
      clean = false;
      continue;
    }
    const s = await standing(repo, dir);
    if (s !== "none" && s !== "odd" && s.isDirectory()) clean = (await removeEmptyDir(join(repo, dir))) && clean;
  }
  return clean;
}

// rmdir; false when the folder has files in it.
async function removeEmptyDir(full: string): Promise<boolean> {
  try {
    await rmdir(full);
    return true;
  } catch (e) {
    if (codeOf(e) === "ENOTEMPTY" || codeOf(e) === "EEXIST") return false;
    throw e;
  }
}

// git's blob id of a file's bytes (no filter) or a link's target; null: not a regular file now.
async function blobIdOf(full: string, isLink: boolean, algo: string): Promise<string | null> {
  const hash = createHash(algo);
  if (isLink) {
    const target = await readlink(full, { encoding: "buffer" });
    return hash.update(`blob ${target.length}\0`).update(target).digest("hex");
  }
  const fh = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    hash.update(`blob ${st.size}\0`);
    const buf = Buffer.alloc(1 << 20);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    await fh.close();
  }
}

// The tracked files the merge wrote or removed, put back from the index (it is at before again):
// each path that differs from before and is as in the merge's tree. A path that differs from
// both is a change of someone else and stays. True: each such path is back.
async function restoreWritten(repo: string, before: string, tree: string): Promise<boolean> {
  // console account, console repo: the tracked paths whose file differs from a tree (a gitlink
  // never: its nested repo is not opened).
  const differs = async (rev: string) =>
    (await git(repo, ["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=all", rev, "--"])).split("\0").filter(Boolean);
  const fromTree = new Set(await differs(tree));
  const paths: string[] = [];
  let all = true;
  for (const path of await differs(before)) {
    if (fromTree.has(path)) continue;
    const s = await standing(repo, path);
    // A folder at the path, or a file or a link on the way: checkout-index -f would remove it
    // (a folder with all in it). It stays.
    if (s === "odd" || (s !== "none" && s.isDirectory())) all = false;
    else paths.push(path);
  }
  // console account, console repo: the files from the index, in parts (the length of a command line).
  for (let i = 0; i < paths.length; i += 200) await git(repo, ["checkout-index", "-f", "-q", "--", ...paths.slice(i, i + 200)]);
  return all;
}
