// server/agents/localrepo.test.ts — the git core of a repo with no remote (plan Task 1; spec F,
// build rules for PR 2). Real git in a mkdtemp folder; HOME at an empty temp folder, no system
// config, no inherited git name. Hostile trees are built with mktree / commit-tree (git's
// porcelain refuses some of them); each hostile command only touches a file in the marks folder.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHardened, resetCredentialHelpers, withRepoLock } from "./git.js";
import { GIT_TOO_OLD } from "./gitversion.js";
import { INFRA_DIRS } from "./worktree.js";
import { MERGE_FAILED, NEUTRAL_EMAIL, NEUTRAL_NAME, changesNested, identityArgs, initLocalRepo, isLocalRepo, localBranchView, mergeFailure, mergeLocalBranch, removeAdds } from "./localrepo.js";

let dir = "";
let home = "";
let repo = "";
let marks = "";
let outside = "";

// The test's own git (never the code under test): a fixed name, the temp HOME, no system config.
const testEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid",
}) as unknown as NodeJS.ProcessEnv;
const g = (cwd: string, ...a: string[]): string =>
  execFileSync("git", a, { cwd, encoding: "utf8", env: testEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();
const gIn = (input: string, ...a: string[]): string =>
  execFileSync("git", a, { cwd: repo, encoding: "utf8", env: testEnv(), input, stdio: ["pipe", "pipe", "pipe"] }).trim();
const gFails = (cwd: string, ...a: string[]): boolean => {
  try { execFileSync("git", a, { cwd, env: testEnv(), stdio: "ignore" }); return false; } catch { return true; }
};
const marked = (): string[] => readdirSync(marks).sort();
const touch = (name: string): string => `touch ${join(marks, name)}`;

// A tree: path -> content (a 100644 file), an exec file, a link, or a gitlink. Paths split on "/".
type Entry = string | { exec: string } | { link: string } | { gitlink: string };
function mkTree(files: Record<string, Entry>): string {
  const lines: string[] = [];
  const subs = new Map<string, Record<string, Entry>>();
  for (const [path, e] of Object.entries(files)) {
    const slash = path.indexOf("/");
    if (slash >= 0) {
      const sub = subs.get(path.slice(0, slash)) ?? {};
      sub[path.slice(slash + 1)] = e;
      subs.set(path.slice(0, slash), sub);
    } else if (typeof e === "object" && "gitlink" in e) {
      lines.push(`160000 commit ${e.gitlink}\t${path}`);
    } else {
      const [mode, text] = typeof e === "string" ? ["100644", e] : "exec" in e ? ["100755", e.exec] : ["120000", e.link];
      lines.push(`${mode} blob ${gIn(text, "hash-object", "-w", "--stdin")}\t${path}`);
    }
  }
  for (const [name, sub] of subs) lines.push(`040000 tree ${mkTree(sub)}\t${name}`);
  return gIn(lines.map((l) => `${l}\0`).join(""), "mktree", "-z");
}
// A tree with its entries exactly as given: git's own commands never write two entries of one name.
const blob = (text: string): string => gIn(text, "hash-object", "-w", "--stdin");
const rawTree = (entries: [mode: string, oid: string, name: string][]): string =>
  gIn(entries.map(([mode, oid, name]) => `${mode} ${mode === "040000" ? "tree" : "blob"} ${oid}\t${name}\0`).join(""), "mktree", "-z", "--missing");
// A tree object with its entries in the order given (mktree sorts them; git writes them sorted).
const literalTree = (entries: [mode: string, oid: string, name: string][]): string =>
  execFileSync("git", ["hash-object", "-t", "tree", "--literally", "-w", "--stdin"], {
    cwd: repo, encoding: "utf8", env: testEnv(), stdio: ["pipe", "pipe", "pipe"],
    input: Buffer.concat(entries.map(([mode, oid, name]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")]))),
  }).trim();
const DAMAGED = "The merge did not work: this branch has a damaged tree. Your repo folder is as before.";
const NOT_BACK = "The merge did not work. Your repo folder may not be as before: look at it before you merge again.";
const commit = (files: Record<string, Entry>, parents: string[], msg = "work"): string =>
  g(repo, "commit-tree", mkTree(files), ...parents.flatMap((p) => ["-p", p]), "-m", msg);
const head = (): string => g(repo, "rev-parse", "HEAD");
// main gets one more commit through the porcelain (the folder follows it).
function commitOnMain(path: string, text: string): string {
  writeFileSync(join(repo, path), text);
  g(repo, "add", "--", path);
  g(repo, "commit", "-q", "-m", `main: ${path}`);
  return head();
}
// The branch agent/a1 at c.
const branchAt = (c: string): void => { g(repo, "update-ref", "refs/heads/agent/a1", c); };
const merge = (h: string, path = repo) => mergeLocalBranch(path, { branch: "agent/a1", base: "main", head: h });
// The folder as git and the eye see it: HEAD, status with untracked and ignored files, file bytes.
const snapshot = (files: string[]) => ({
  head: head(),
  status: g(repo, "status", "--porcelain", "--ignored"),
  bytes: files.map((f) => readFileSync(join(repo, f), "utf8")),
  mergeHead: !gFails(repo, "rev-parse", "-q", "--verify", "MERGE_HEAD"),
});
const hooksOf = (): string => readdirSync(join(repo, ".git", "hooks")).sort()
  .map((f) => `${f}:${readFileSync(join(repo, ".git", "hooks", f), "utf8")}`).join("\n");

const BASE: Record<string, Entry> = { "a.txt": "1\n2\n3\n4\n5\n", ".gitignore": ".env\n" };

function stubHardened(on: boolean): void {
  if (!on) return;
  // The console as a hosted server has it (the recipe of server/gh/f3proof.test.ts).
  vi.stubEnv("CHIEF_ENABLED", "1");
  vi.stubEnv("CHIEF_USER_AUTH", "log");
  vi.stubEnv("CHIEF_CONSOLE_URL", "http://127.0.0.1:1");
  vi.stubEnv("CHIEF_AGENT_UID", "1001");
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "localrepo-")));
  home = join(dir, "home");
  marks = join(dir, "marks");
  outside = join(dir, "outside");
  for (const d of [home, marks, outside]) mkdirSync(d);
  writeFileSync(join(outside, "keep.txt"), "outside\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  // No git name from the env (vitest.setup.ts sets one): git config alone decides.
  for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) vi.stubEnv(k, undefined);
  resetCredentialHelpers();
  // The user's repo folder: main with one commit, no remote. ws/my-project, so ../../outside is dir/outside.
  repo = join(dir, "ws", "my-project");
  mkdirSync(repo, { recursive: true });
  g(repo, "init", "-q", "-b", "main");
  for (const [p, e] of Object.entries(BASE)) writeFileSync(join(repo, p), e as string);
  g(repo, "add", ".");
  g(repo, "commit", "-q", "-m", "c0");
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetCredentialHelpers();
  rmSync(dir, { recursive: true, force: true });
});

describe("mergeLocalBranch", () => {
  it("fast-forward: main moves to the head, no new commit", async () => {
    const c0 = head();
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [c0]);
    branchAt(c1);
    expect(await merge(c1)).toEqual({ ok: true, commit: c1, fastForward: true, already: false });
    expect(g(repo, "rev-parse", "main")).toBe(c1);
    expect(g(repo, "rev-list", "--count", "main")).toBe("2");
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("new\n");
    expect(g(repo, "status", "--porcelain")).toBe("");
  });

  it("true merge with no git name: the commit has ChoiBot <console@noreply.invalid>, and no config keeps it", async () => {
    const c0 = head();
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [c0]);
    branchAt(c1);
    const m1 = commitOnMain("main.txt", "main\n");
    const r = await merge(c1);
    expect(r).toMatchObject({ ok: true, fastForward: false, already: false });
    expect(r.ok && r.commit).toBe(head());
    expect(g(repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%P|%s")).toBe(
      `${NEUTRAL_NAME} <${NEUTRAL_EMAIL}>|${NEUTRAL_NAME} <${NEUTRAL_EMAIL}>|${m1} ${c1}|Merge branch 'agent/a1'`);
    expect(gFails(repo, "config", "--get", "user.name")).toBe(true);
    expect(gFails(repo, "config", "--get", "user.email")).toBe(true);
    expect(existsSync(join(home, ".gitconfig"))).toBe(false);
  });

  it("true merge keeps the repo's own name", async () => {
    g(repo, "config", "user.name", "Own");
    g(repo, "config", "user.email", "own@t.invalid");
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    commitOnMain("main.txt", "main\n");
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: false });
    expect(g(repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>")).toBe("Own <own@t.invalid>|Own <own@t.invalid>");
  });

  it("already merged: ok, nothing changes", async () => {
    const c0 = head();
    const m1 = commitOnMain("main.txt", "main\n");
    branchAt(c0);
    expect(await merge(c0)).toEqual({ ok: true, commit: m1, fastForward: false, already: true });
    expect(head()).toBe(m1);
  });

  it("dirty tree: refused, the file and HEAD stay", async () => {
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    writeFileSync(join(repo, "a.txt"), "my edit\n");
    const before = snapshot(["a.txt"]);
    expect(await merge(c1)).toEqual({
      ok: false, reason: "dirty", error: "Your repo folder has changes that are not committed. Commit them or remove them, then merge.",
    });
    expect(snapshot(["a.txt"])).toEqual(before);
    expect(before.bytes).toEqual(["my edit\n"]);
  });

  it("a merge in progress with a clean tree: refused as dirty", async () => {
    const c0 = head();
    const side = commit({ ...BASE, "side.txt": "side\n" }, [c0]);
    g(repo, "update-ref", "refs/heads/side", side);
    g(repo, "merge", "-q", "--no-commit", "--no-ff", "-s", "ours", "side");
    expect(g(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [c0]);
    branchAt(c1);
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "dirty" });
    expect(head()).toBe(c0);
    expect(gFails(repo, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toBe(false);
  });

  it("not on the base: refused", async () => {
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    g(repo, "checkout", "-q", "-b", "other");
    expect(await merge(c1)).toEqual({ ok: false, reason: "not-base", error: "Your repo folder is not on main. Check out main, then merge." });
    expect(g(repo, "symbolic-ref", "HEAD")).toBe("refs/heads/other");
    g(repo, "checkout", "-q", "--detach", "main");
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "not-base" });
  });

  it("moved: the branch points at another commit than the press carried", async () => {
    const c0 = head();
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [c0]);
    const c2 = commit({ ...BASE, "new.txt": "newer\n" }, [c1]);
    branchAt(c2);
    expect(await merge(c1)).toEqual({ ok: false, reason: "moved", error: "New commits since you opened this. Look again." });
    expect(g(repo, "rev-parse", "main")).toBe(c0);
    g(repo, "update-ref", "-d", "refs/heads/agent/a1");
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "moved" });
    expect(await merge("main")).toMatchObject({ ok: false, reason: "moved" });
    expect(g(repo, "rev-parse", "main")).toBe(c0);
  });

  it("conflict: aborted, the tree is as before", async () => {
    const c1 = commit({ ...BASE, "a.txt": "branch\n2\n3\n4\n5\n" }, [head()]);
    branchAt(c1);
    commitOnMain("a.txt", "main\n2\n3\n4\n5\n");
    const before = snapshot(["a.txt"]);
    expect(await merge(c1)).toEqual({
      ok: false, reason: "conflict",
      error: "This branch does not merge cleanly into main. Ask your helper to merge the newer main into its branch first.",
    });
    expect(snapshot(["a.txt"])).toEqual(before);
    expect(before.mergeHead).toBe(false);
    expect(g(repo, "status", "--porcelain")).toBe("");
  });

  it("a conflict that only the merge itself meets: aborted, the tree is as before", async () => {
    // A merge driver of the user's own config that answers "clean" on its first run (the plan of
    // the merge) and "conflict" on its second (the merge): the abort path after git merge.
    g(repo, "config", "merge.own.driver", `sh -c 'if [ -e ${join(marks, "once")} ]; then exit 1; fi; ${touch("once")}'`);
    commitOnMain(".gitattributes", "a.txt merge=own\n");
    const c1 = commit({ ...BASE, ".gitattributes": "a.txt merge=own\n", "a.txt": "one\n2\n3\n4\n5\n" }, [g(repo, "rev-parse", "HEAD~1")]);
    branchAt(c1);
    commitOnMain("a.txt", "1\n2\n3\n4\nfive\n");
    const before = snapshot(["a.txt", ".gitattributes"]);
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "conflict" });
    expect(marked()).toEqual(["once"]);
    expect(snapshot(["a.txt", ".gitattributes"])).toEqual(before);
  });

  it("a tracked edit while git plans the merge: refused as dirty, the edit stays", async () => {
    // The user's own merge driver stands for an edit after the first look: it runs while git plans
    // the merge (merge-tree) and changes b.txt, which the branch changes too.
    commitOnMain("b.txt", "b\n");
    commitOnMain(".gitattributes", "a.txt merge=own\n");
    g(repo, "config", "merge.own.driver", `sh -c 'echo user-edit > ${join(repo, "b.txt")}'`);
    const c1 = commit({ ...BASE, ".gitattributes": "a.txt merge=own\n", "a.txt": "one\n2\n3\n4\n5\n", "b.txt": "theirs\n" }, [head()]);
    branchAt(c1);
    const m1 = commitOnMain("a.txt", "1\n2\n3\n4\nfive\n");
    expect(await merge(c1)).toEqual({
      ok: false, reason: "dirty", error: "Your repo folder has changes that are not committed. Commit them or remove them, then merge.",
    });
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("user-edit\n");
    expect(head()).toBe(m1);
    expect(g(repo, "status", "--porcelain")).toBe("M b.txt");
  });

  it("two presses at once: one merge, the other sees it done", async () => {
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    const link = join(dir, "link-to-repo");
    symlinkSync(repo, link);
    const rs = await Promise.all([merge(c1), merge(c1, link)]);
    expect(rs.map((r) => r.ok && r.already).sort()).toEqual([false, true]);
    expect(rs.every((r) => r.ok && r.commit === c1)).toBe(true);
    expect(g(repo, "rev-parse", "main")).toBe(c1);
  });

  it("a name that is not a plain branch name: refused before any git", async () => {
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [head()]);
    await expect(mergeLocalBranch(repo, { branch: "agent/a1@{1}", base: "main", head: c1 })).rejects.toThrow(/invalid branch/);
    await expect(mergeLocalBranch(repo, { branch: "agent/a1", base: "-main", head: c1 })).rejects.toThrow(/invalid branch/);
    await expect(localBranchView(repo, "main~1", "main")).rejects.toThrow(/invalid branch/);
  });

  it.each([false, true])("a git older than 2.38: refused with the fixed line, the folder as before (true merge: %s)", async (twoWay) => {
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    if (twoWay) commitOnMain("main.txt", "main\n");
    writeFileSync(join(repo, ".env"), "mine\n");
    const index = g(repo, "ls-files", "--stage");
    const before = snapshot(["a.txt", ".env"]);
    const r = await mergeLocalBranch(repo, { branch: "agent/a1", base: "main", head: c1 }, { gitVersion: async () => "git version 2.34.1\n" });
    expect(r).toEqual({ ok: false, reason: "failed", error: GIT_TOO_OLD, detail: "git is older than 2.38" });
    expect(snapshot(["a.txt", ".env"])).toEqual(before);
    expect(g(repo, "ls-files", "--stage")).toBe(index);
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
    // git 2.38.0 and a suffix after the version: the merge runs.
    for (const text of ["git version 2.38.0", "git version 2.39.2.windows.1"]) {
      g(repo, "update-ref", "refs/heads/main", before.head);
      g(repo, "reset", "-q", "--hard", before.head);
      const ok = await mergeLocalBranch(repo, { branch: "agent/a1", base: "main", head: c1 }, { gitVersion: async () => text });
      expect(ok, text).toMatchObject({ ok: true, fastForward: !twoWay });
    }
  });
});

describe.each([false, true])("a file git does not keep is in the way (hardened git: %s)", (hardened) => {
  beforeEach(() => stubHardened(hardened));

  it("the branch adds an ignored file that is in the folder: refused", async () => {
    expect(gitHardened()).toBe(hardened);
    const c1 = commit({ ...BASE, ".env": "theirs\n" }, [head()]);
    branchAt(c1);
    writeFileSync(join(repo, ".env"), "mine\n");
    const before = snapshot([".env"]);
    expect(await merge(c1)).toEqual({
      ok: false, reason: "untracked",
      error: "This branch adds .env, and your repo folder has a file with that name that git does not keep. Move that file away, then merge.",
    });
    expect(snapshot([".env"])).toEqual(before);
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("mine\n");
  });

  it("a file main stopped keeping (rm --cached, now ignored) that an older branch still has: merges, the user's file stays", async () => {
    commitOnMain("config.json", "{}\n");
    const c1 = commit({ ...BASE, "config.json": "{}\n", "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    g(repo, "rm", "-q", "--cached", "config.json");
    writeFileSync(join(repo, ".gitignore"), ".env\nconfig.json\n");
    g(repo, "add", ".gitignore");
    g(repo, "commit", "-q", "-m", "stop keeping config.json");
    writeFileSync(join(repo, "config.json"), "mine\n");
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: false, already: false });
    expect(readFileSync(join(repo, "config.json"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("new\n");
    expect(g(repo, "ls-files", "config.json")).toBe("");
  });

  it("an ignored file where the branch needs a folder: refused", async () => {
    // git removes an ignored file "build" to write build/out.txt.
    commitOnMain(".gitignore", ".env\nbuild\n");
    const c1 = commit({ ...BASE, ".gitignore": ".env\nbuild\n", "build/out.txt": "theirs\n" }, [head()]);
    branchAt(c1);
    writeFileSync(join(repo, "build"), "mine\n");
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "untracked", error: expect.stringContaining("This branch adds build,") });
    expect(readFileSync(join(repo, "build"), "utf8")).toBe("mine\n");
  });

  it("an ignored file where the branch adds a gitlink: refused", async () => {
    // git writes the gitlink's empty folder in place of the ignored file; a hardened diff with
    // --ignore-submodules=all would not show the gitlink.
    commitOnMain(".gitignore", ".env\nsub\n");
    const c1 = commit({ ...BASE, ".gitignore": ".env\nsub\n", sub: { gitlink: "1".repeat(40) } }, [head()]);
    branchAt(c1);
    writeFileSync(join(repo, "sub"), "mine\n");
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "untracked", error: expect.stringContaining("This branch adds sub,") });
    expect(readFileSync(join(repo, "sub"), "utf8")).toBe("mine\n");
  });

  it("a folder that main renamed: a new file of the branch moves onto an ignored file, refused", async () => {
    // git's folder rename detection puts the branch's d1/new.txt at d2/new.txt.
    commitOnMain(".gitignore", ".env\nd2/new.txt\n");
    mkdirSync(join(repo, "d1"));
    writeFileSync(join(repo, "d1", "a"), "a\n");
    writeFileSync(join(repo, "d1", "b"), "b\n");
    g(repo, "add", "d1");
    g(repo, "commit", "-q", "-m", "d1");
    const files = { ...BASE, ".gitignore": ".env\nd2/new.txt\n", "d1/a": "a\n", "d1/b": "b\n" };
    const c1 = commit({ ...files, "d1/new.txt": "theirs\n" }, [head()]);
    branchAt(c1);
    g(repo, "mv", "d1", "d2");
    g(repo, "commit", "-q", "-m", "mv");
    writeFileSync(join(repo, "d2", "new.txt"), "mine\n");
    // git's default (merge.directoryRenames=conflict): a conflict, and the file stays.
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "conflict" });
    expect(readFileSync(join(repo, "d2", "new.txt"), "utf8")).toBe("mine\n");
    // The user's own merge.directoryRenames=true: a clean merge that would write d2/new.txt.
    g(repo, "config", "merge.directoryRenames", "true");
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "untracked", error: expect.stringContaining("This branch adds d2/new.txt,") });
    expect(readFileSync(join(repo, "d2", "new.txt"), "utf8")).toBe("mine\n");
    expect(g(repo, "status", "--porcelain")).toBe("");
  });

  it("a tracked file that the branch turns into a folder: merged", async () => {
    commitOnMain("doc", "file\n");
    const c1 = commit({ ...BASE, "doc/page.md": "page\n" }, [head()]);
    branchAt(c1);
    expect(await merge(c1)).toEqual({ ok: true, commit: c1, fastForward: true, already: false });
    expect(readFileSync(join(repo, "doc", "page.md"), "utf8")).toBe("page\n");
  });

  // The folder n holds another repo of the user that this repo does not keep (no gitlink). git
  // lists nothing in such a folder as a file it does not keep; the .git of n refuses it.
  it.each(
    [false, true].flatMap((moved) => (["the same bytes", "other bytes"] as const).map((bytes) => [bytes, moved] as const)),
  )("the branch adds a file that is in a folder with another repo that this repo does not keep, with %s (main moved: %s): refused, the user's file stays", async (bytes, moved) => {
    const n = join(repo, "n");
    g(dir, "init", "-q", "-b", "main", n);
    writeFileSync(join(n, "kept.txt"), "kept\n");
    g(n, "add", "kept.txt");
    g(n, "commit", "-q", "-m", "inner");
    // x is in no commit of the other repo.
    writeFileSync(join(n, "x"), "mine\n");
    const c1 = commit({ ...BASE, "n/x": bytes === "the same bytes" ? "mine\n" : "theirs\n" }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = { ...snapshot(["a.txt"]), inner: g(n, "status", "--porcelain"), innerHead: g(n, "rev-parse", "HEAD") };
    expect(before.inner).toBe("?? x");
    expect(await merge(c1)).toEqual({
      ok: false, reason: "failed", error: "This branch changes a folder that holds another repo. Merge it by hand.",
    });
    expect(readFileSync(join(n, "x"), "utf8")).toBe("mine\n");
    expect({ ...snapshot(["a.txt"]), inner: g(n, "status", "--porcelain"), innerHead: g(n, "rev-parse", "HEAD") }).toEqual(before);
  });
});

// A spot of the merge (a path it adds, or a part before it that is not a folder) in a folder that
// holds another repo that this repo does not keep: git lists nothing in it, and git merge would
// remove the user's files there. Refused before any write.
describe.each([false, true])("a spot in a folder of another repo (hardened git: %s)", (hardened) => {
  const NESTED = "This branch changes a folder that holds another repo. Merge it by hand.";
  beforeEach(() => stubHardened(hardened));
  // The other repo at `at`, with `committed` in a commit of it and `wip` in no commit (the user's
  // work that a removal would lose).
  function otherRepo(at: string, committed: string, wip: string): void {
    g(dir, "init", "-q", "-b", "main", join(repo, at));
    mkdirSync(join(repo, at, committed, ".."), { recursive: true });
    writeFileSync(join(repo, at, committed), "committed\n");
    g(join(repo, at), "add", "--", committed);
    g(join(repo, at), "commit", "-q", "-m", "inner");
    mkdirSync(join(repo, at, wip, ".."), { recursive: true });
    writeFileSync(join(repo, at, wip), "uncommitted work\n");
  }
  // The folder as the user has it: HEAD, the index, status with untracked and ignored files, no
  // merge in progress, and the bytes of the user's files.
  const state = (files: string[]) => ({ ...snapshot(["a.txt", ...files]), index: g(repo, "ls-files", "--stage") });
  async function refused(files: Record<string, Entry>, moved: boolean, kept: string[]): Promise<void> {
    const c1 = commit(files, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = state(kept);
    expect(before.mergeHead).toBe(false);
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: NESTED });
    expect(state(kept)).toEqual(before);
    for (const f of kept) expect(readFileSync(join(repo, f), "utf8")).toMatch(/^(committed|uncommitted work)\n$/);
  }
  const MOVED = [false, true];

  it.each((["a file", "a link"] as const).flatMap((kind) => MOVED.map((moved) => [kind, moved] as const)))(
    "another repo n that this repo ignores (n/), the branch has %s at n/d (main moved: %s): refused, the user's files stay",
    async (kind, moved) => {
      commitOnMain(".gitignore", ".env\nn/\n");
      otherRepo("n", "d/f.txt", "d/wip.txt");
      await refused({ ...BASE, ".gitignore": ".env\nn/\n", "n/d": kind === "a file" ? "theirs\n" : { link: "a.txt" } }, moved, ["n/d/f.txt", "n/d/wip.txt"]);
    },
  );

  it.each(MOVED)("another repo n that ignores its folder d (n/.gitignore has d/), the branch has a file at n/d (main moved: %s): refused, the user's files stay", async (moved) => {
    commitOnMain(".gitignore", ".env\nn/\n");
    otherRepo("n", ".gitignore", "d/wip.txt");
    writeFileSync(join(repo, "n", ".gitignore"), "d/\n");
    g(join(repo, "n"), "commit", "-q", "-am", "ignore d");
    await refused({ ...BASE, ".gitignore": ".env\nn/\n", "n/d": "theirs\n" }, moved, ["n/d/wip.txt"]);
    expect(readFileSync(join(repo, "n", ".gitignore"), "utf8")).toBe("d/\n");
  });

  it.each(MOVED)("another repo n that this repo does not ignore, the branch has a file at n/d (main moved: %s): refused, the user's files stay", async (moved) => {
    otherRepo("n", "d/f.txt", "d/wip.txt");
    await refused({ ...BASE, "n/d": "theirs\n" }, moved, ["n/d/f.txt", "n/d/wip.txt"]);
  });

  it.each(MOVED)("a linked worktree .wt/x (a .git file) that this repo ignores (.wt/), the branch has a file at .wt/x/d (main moved: %s): refused, the user's file stays", async (moved) => {
    commitOnMain(".gitignore", ".env\n.wt/\n");
    g(repo, "worktree", "add", "-q", "-b", "wt", join(repo, ".wt", "x"));
    expect(lstatSync(join(repo, ".wt", "x", ".git")).isFile()).toBe(true);
    mkdirSync(join(repo, ".wt", "x", "d"));
    writeFileSync(join(repo, ".wt", "x", "d", "wip.txt"), "uncommitted work\n");
    await refused({ ...BASE, ".gitignore": ".env\n.wt/\n", ".wt/x/d": "theirs\n" }, moved, [".wt/x/d/wip.txt"]);
    expect(g(join(repo, ".wt", "x"), "status", "--porcelain")).toBe("?? d/");
  });

  it.each(MOVED)("another repo n that this repo ignores, the branch has a file at n/d/e, two folders below the top of n (main moved: %s): refused, the user's files stay", async (moved) => {
    commitOnMain(".gitignore", ".env\nn/\n");
    otherRepo("n", "d/e/f.txt", "d/e/wip.txt");
    await refused({ ...BASE, ".gitignore": ".env\nn/\n", "n/d/e": "theirs\n" }, moved, ["n/d/e/f.txt", "n/d/e/wip.txt"]);
  });

  it.each(MOVED)("an ignored folder d with another repo below it (d/in/.git), the branch has a file at d (main moved: %s): refused, the user's files stay", async (moved) => {
    commitOnMain(".gitignore", ".env\nd/\n");
    otherRepo("d/in", "f.txt", "wip.txt");
    await refused({ ...BASE, ".gitignore": ".env\nd/\n", d: "theirs\n" }, moved, ["d/in/f.txt", "d/in/wip.txt"]);
  });

  // The other repo at `at` as its user sees it: its files (not its .git), its status, its HEAD.
  const inner = (at: string) => ({
    files: readdirSync(join(repo, at), { recursive: true }).map(String).filter((f) => f !== ".git" && !f.startsWith(".git/")).sort(),
    status: g(join(repo, at), "status", "--porcelain", "--ignored"),
    head: g(join(repo, at), "rev-parse", "HEAD"),
  });

  it.each(["n/new.txt", "n/d/new.txt", "n/sub/new.txt"].flatMap((path) => MOVED.map((moved) => [path, moved] as const)))(
    "another repo n that this repo ignores (n/), the branch adds the new file %s, absent before (main moved: %s): refused, HEAD, the index and the folder n stay",
    async (path, moved) => {
      commitOnMain(".gitignore", ".env\nn/\n");
      otherRepo("n", "d/f.txt", "d/wip.txt");
      expect(existsSync(join(repo, path))).toBe(false);
      const before = inner("n");
      await refused({ ...BASE, ".gitignore": ".env\nn/\n", [path]: "theirs\n" }, moved, ["n/d/f.txt", "n/d/wip.txt"]);
      expect(existsSync(join(repo, path))).toBe(false);
      expect(existsSync(join(repo, "n", "sub"))).toBe(false);
      expect(inner("n")).toEqual(before);
    },
  );

  it.each(MOVED)("a linked worktree .wt/x (a .git file) that this repo ignores (.wt/), the branch adds the new file .wt/x/new.txt (main moved: %s): refused, the worktree stays", async (moved) => {
    commitOnMain(".gitignore", ".env\n.wt/\n");
    g(repo, "worktree", "add", "-q", "-b", "wt", join(repo, ".wt", "x"));
    expect(lstatSync(join(repo, ".wt", "x", ".git")).isFile()).toBe(true);
    const before = inner(".wt/x");
    await refused({ ...BASE, ".gitignore": ".env\n.wt/\n", ".wt/x/new.txt": "theirs\n" }, moved, []);
    expect(existsSync(join(repo, ".wt", "x", "new.txt"))).toBe(false);
    expect(inner(".wt/x")).toEqual(before);
  });

  it.each(MOVED)("new files in a folder of this repo and in a new folder, with no .git on the way: merged, no false refusal (main moved: %s)", async (moved) => {
    mkdirSync(join(repo, "doc"));
    commitOnMain("doc/page.md", "page\n");
    const c1 = commit({ ...BASE, "doc/page.md": "page\n", "doc/new.txt": "new\n", "fresh/deep/new.txt": "deep\n" }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: !moved });
    expect(readFileSync(join(repo, "doc", "new.txt"), "utf8")).toBe("new\n");
    expect(readFileSync(join(repo, "fresh", "deep", "new.txt"), "utf8")).toBe("deep\n");
    expect(g(repo, "status", "--porcelain")).toBe("");
  });

  it.each(MOVED)("a tracked folder with empty folders in it that the branch turns into a file: merged (main moved: %s)", async (moved) => {
    commitOnMain("doc", "x");
    g(repo, "rm", "-q", "doc");
    mkdirSync(join(repo, "doc", "empty", "deeper"), { recursive: true });
    writeFileSync(join(repo, "doc", "page.md"), "page\n");
    g(repo, "add", "doc/page.md");
    g(repo, "commit", "-q", "-m", "main: doc/");
    const c1 = commit({ ...BASE, doc: "file\n" }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: !moved });
    expect(readFileSync(join(repo, "doc"), "utf8")).toBe("file\n");
    expect(g(repo, "status", "--porcelain")).toBe("");
  });

  it("a tracked folder deeper than the walk looks, that the branch turns into a file: refused, the folder stays", async () => {
    const deep = ["doc", ...Array.from({ length: 70 }, () => "a"), "f.txt"].join("/");
    mkdirSync(join(repo, deep, ".."), { recursive: true });
    writeFileSync(join(repo, deep), "deep\n");
    g(repo, "add", "--", deep);
    g(repo, "commit", "-q", "-m", "main: deep");
    const c1 = commit({ ...BASE, doc: "file\n" }, [head()]);
    branchAt(c1);
    const before = state([deep]);
    expect(await merge(c1)).toEqual({
      ok: false, reason: "untracked", error: "This branch replaces the folder doc, and that folder is too large to check. Merge it by hand.",
    });
    expect(state([deep])).toEqual(before);
  });
});

describe.each([false, true])("a merge that does not end well (hardened git: %s)", (hardened) => {
  beforeEach(() => stubHardened(hardened));

  it("a merge that stops halfway: what it wrote, added and removed is put back, and a second press says the same", async () => {
    // A required smudge filter of the user's own config fails on z.txt. Before that, git wrote
    // a.txt, aaa.txt and dd/ee/f and removed d.txt.
    commitOnMain("d.txt", "d\n");
    commitOnMain(".gitattributes", "z.txt filter=req\n");
    g(repo, "config", "filter.req.smudge", "sh -c 'exit 1'");
    g(repo, "config", "filter.req.required", "true");
    const c1 = commit({ ...BASE, ".gitattributes": "z.txt filter=req\n", "a.txt": "new\n", "aaa.txt": "aaa\n", "dd/ee/f": "f\n", "z.txt": "z\n" }, [head()]);
    branchAt(c1);
    const before = snapshot(["a.txt", "d.txt"]);
    for (const press of [1, 2]) {
      const r = await merge(c1);
      expect([press, r]).toMatchObject([press, { ok: false, reason: "failed" }]);
      expect(!r.ok && r.error).toBe(MERGE_FAILED);
      expect(!r.ok && r.detail).toMatch(/filter/);
      expect(snapshot(["a.txt", "d.txt"])).toEqual(before);
      for (const p of ["aaa.txt", "dd", "z.txt"]) expect(existsSync(join(repo, p))).toBe(false);
    }
  });

  it("a new file whose bytes are not the branch's (a filter of the user wrote it) stays, and the line says so", async () => {
    commitOnMain(".gitattributes", "u.txt filter=up\nz.txt filter=req\n");
    g(repo, "config", "filter.up.smudge", "tr a-z A-Z");
    g(repo, "config", "filter.req.smudge", "sh -c 'exit 1'");
    g(repo, "config", "filter.req.required", "true");
    const c1 = commit({ ...BASE, ".gitattributes": "u.txt filter=up\nz.txt filter=req\n", "aaa.txt": "aaa\n", "u.txt": "up\n", "z.txt": "z\n" }, [head()]);
    branchAt(c1);
    const h0 = head();
    const r = await merge(c1);
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    expect(!r.ok && r.error).toBe(NOT_BACK);
    expect(!r.ok && r.detail).toMatch(/filter/);
    expect(head()).toBe(h0);
    expect(readFileSync(join(repo, "u.txt"), "utf8")).toBe("UP\n");
    expect(existsSync(join(repo, "aaa.txt"))).toBe(false);
  });

  it("a change staged while git writes: no reset, it stays staged, and the line says so", async () => {
    // The user's own filter on z.txt stands for a change staged while git merge runs: it stages a
    // change of b.txt and a new n.txt in the index file, then fails.
    commitOnMain("b.txt", "b\n");
    commitOnMain(".gitattributes", "z.txt filter=req\n");
    const stage = join(dir, "stage.sh");
    writeFileSync(stage, [
      "#!/bin/sh", 'I=$(git rev-parse --git-path index)', 'cp "$I" "$I.user"', "echo staged > b.txt", "echo n > n.txt",
      'GIT_INDEX_FILE="$I.user" git update-index --add b.txt n.txt', 'mv "$I.user" "$I"', "exit 1", "",
    ].join("\n"));
    chmodSync(stage, 0o755);
    g(repo, "config", "filter.req.smudge", stage);
    g(repo, "config", "filter.req.required", "true");
    const c1 = commit({ ...BASE, ".gitattributes": "z.txt filter=req\n", "a.txt": "new\n", "b.txt": "b\n", "z.txt": "z\n" }, [head()]);
    branchAt(c1);
    const h0 = head();
    const r = await merge(c1);
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    expect(!r.ok && r.error).toBe(NOT_BACK);
    expect(head()).toBe(h0);
    expect(g(repo, "diff", "--cached", "--name-only")).toBe("b.txt\nn.txt");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("staged\n");
    expect(readFileSync(join(repo, "n.txt"), "utf8")).toBe("n\n");
  });

  it("the removal of the put back never takes a file of before's tree, whatever the add list says: the file stays, and it says so", async () => {
    // A list that names tracked paths (sub/m, a.txt, the folder sub) next to a real add (new.txt),
    // all with the bytes of the tree: only new.txt goes.
    mkdirSync(join(repo, "sub"));
    const c = commitOnMain("sub/m", "m\n");
    writeFileSync(join(repo, "new.txt"), "new\n");
    const t = mkTree({ ...BASE, "sub/m": "m\n", "new.txt": "new\n" });
    const adds = { paths: [{ path: "sub/m", wasDir: false }, { path: "a.txt", wasDir: false }, { path: "new.txt", wasDir: false }], dirs: ["sub"] };
    expect(await removeAdds(repo, c, t, adds)).toBe(false);
    expect(readFileSync(join(repo, "sub", "m"), "utf8")).toBe("m\n");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe(BASE["a.txt"]);
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
    expect(g(repo, "status", "--porcelain", "--ignored")).toBe("");
    // A tracked file in the list and no folder: it says so too.
    expect(await removeAdds(repo, c, t, { paths: [{ path: "a.txt", wasDir: false }], dirs: [] })).toBe(false);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe(BASE["a.txt"]);
  });

  it("the removal of the put back takes what the merge made at a name of before's tree of the other kind: an empty folder for a file, a file for a folder", async () => {
    // before keeps a file doc and a folder d. The merge made a folder doc (its page.md is in the
    // list) and a file d: both go, so that the tracked doc and d/a can come back from the index.
    commitOnMain("doc", "user doc\n");
    mkdirSync(join(repo, "d"));
    const c = commitOnMain("d/a", "user d/a\n");
    const t = mkTree({ ...BASE, "doc/page.md": "page\n", d: "branch d\n" });
    rmSync(join(repo, "doc"));
    rmSync(join(repo, "d"), { recursive: true });
    mkdirSync(join(repo, "doc"));
    writeFileSync(join(repo, "doc", "page.md"), "page\n");
    writeFileSync(join(repo, "d"), "branch d\n");
    const adds = { paths: [{ path: "doc/page.md", wasDir: false }, { path: "d", wasDir: true }], dirs: ["doc"] };
    expect(await removeAdds(repo, c, t, adds)).toBe(true);
    expect(existsSync(join(repo, "doc"))).toBe(false);
    expect(existsSync(join(repo, "d"))).toBe(false);
    // A folder in the list that has a file of the user in it stays, and it says so.
    mkdirSync(join(repo, "doc"));
    writeFileSync(join(repo, "doc", "mine.txt"), "mine\n");
    expect(await removeAdds(repo, c, t, adds)).toBe(false);
    expect(readFileSync(join(repo, "doc", "mine.txt"), "utf8")).toBe("mine\n");
  });

  // A tracked path that the branch turns into the other kind (a file into a folder, a folder into
  // a file), and a merge that fails. With the filter, git has made the change when it fails; with
  // the missing object, git has made it on a fast-forward; with the long name, git writes nothing.
  const LONG = "L".repeat(300);
  it.each(
    (["file to folder", "folder to file"] as const).flatMap((shape) =>
      (["a required filter of the user fails", "an object of the branch is missing", "a name too long"] as const).flatMap((trigger) =>
        [false, true].map((moved) => [shape, trigger, moved] as const))),
  )("a tracked path of the other kind on the branch (%s), and the merge fails (%s, main moved: %s): the tracked path is back", async (shape, trigger, moved) => {
    const toFolder = shape === "file to folder";
    const filter = trigger === "a required filter of the user fails";
    if (toFolder) commitOnMain("doc", "user doc\n");
    else {
      mkdirSync(join(repo, "d"));
      commitOnMain("d/a", "user d/a\n");
    }
    if (filter) {
      // The user's own filter on z.txt: it notes that git made the change of kind, then fails.
      commitOnMain(".gitattributes", "z.txt filter=req\n");
      g(repo, "config", "filter.req.smudge", `sh -c '${toFolder ? "test -f doc/page.md && test -f doc/in/deep.md" : "test -f d"} && ${touch("changed")}; exit 1'`);
      g(repo, "config", "filter.req.required", "true");
    }
    const sound = mkTree({
      ...BASE,
      ...(filter ? { ".gitattributes": "z.txt filter=req\n", "z.txt": "z\n" } : {}),
      ...(trigger === "a name too long" ? { [LONG]: "long\n" } : {}),
      ...(toFolder ? { "doc/page.md": "page\n", "doc/in/deep.md": "deep\n" } : { d: "branch d\n" }),
    });
    // The missing object: a file entry zz with an id that the repo does not have.
    const tree = trigger === "an object of the branch is missing"
      ? gIn(`${g(repo, "ls-tree", "-z", sound)}100644 blob ${"e".repeat(40)}\tzz\0`, "mktree", "-z", "--missing")
      : sound;
    const c1 = g(repo, "commit-tree", tree, "-p", head(), "-m", "work");
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const kept = toFolder ? "doc" : "d/a";
    const before = snapshot(["a.txt", kept]);
    expect(before.status).toBe("");
    const r = await merge(c1);
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    expect(!r.ok && r.error).toBe(MERGE_FAILED);
    expect(!r.ok && r.detail).toBeTruthy();
    expect(marked()).toEqual(filter ? ["changed"] : []);
    // HEAD, status with untracked and ignored files, no merge in progress, the bytes.
    expect(snapshot(["a.txt", kept])).toEqual(before);
    expect(readFileSync(join(repo, kept), "utf8")).toBe(toFolder ? "user doc\n" : "user d/a\n");
    if (toFolder) expect(lstatSync(join(repo, "doc")).isFile()).toBe(true);
    else expect(readdirSync(join(repo, "d"))).toEqual(["a"]);
    for (const p of ["z.txt", "zz", LONG]) expect(existsSync(join(repo, p))).toBe(false);
  });

  it("a merge driver of the repo config that gives another result in git merge than in the plan: put back and refused", async () => {
    // The driver writes "first" on its first run (merge-tree, the plan) and "second" on its next
    // run (git merge).
    g(repo, "config", "merge.own.driver", `sh -c 'if [ -e ${join(marks, "once")} ]; then echo second > %A; else ${touch("once")}; echo first > %A; fi'`);
    commitOnMain(".gitattributes", "a.txt merge=own\n");
    const c1 = commit({ ...BASE, ".gitattributes": "a.txt merge=own\n", "a.txt": "one\n2\n3\n4\n5\n", "new.txt": "new\n" }, [g(repo, "rev-parse", "HEAD~1")]);
    branchAt(c1);
    commitOnMain("a.txt", "1\n2\n3\n4\nfive\n");
    const before = { ...snapshot(["a.txt", ".gitattributes"]), index: g(repo, "ls-files", "--stage") };
    expect(await merge(c1)).toEqual({
      ok: false, reason: "failed", error: "The merge did not work: its result is not the one that was checked. Your repo folder is as before.",
    });
    expect(marked()).toEqual(["once"]);
    expect({ ...snapshot(["a.txt", ".gitattributes"]), index: g(repo, "ls-files", "--stage") }).toEqual(before);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("1\n2\n3\n4\nfive\n");
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
  });

  // git's own refusals of a merge that would write over something: the line of that case, never
  // git's text (it goes to the detail, for the log).
  const DIRTY = "Your repo folder has changes that are not committed. Commit them or remove them, then merge.";
  const inTheWay = (path: string) =>
    `This branch adds ${path}, and your repo folder has a file with that name that git does not keep. Move that file away, then merge.`;
  const state = (files: string[]) => ({ ...snapshot(["a.txt", ...files]), index: g(repo, "ls-files", "--stage"), flags: g(repo, "ls-files", "-v") });

  it("the line of a failed git merge is fixed text: git's text goes only to the detail", () => {
    const err = (stderr: string) => Object.assign(new Error("Command failed: git merge"), { stderr });
    expect(mergeFailure(err("error: Your local changes to the following files would be overwritten by merge:\n\tb.txt\nAborting\n")))
      .toMatchObject({ ok: false, reason: "dirty", error: DIRTY });
    expect(mergeFailure(err("error: Updating the following directories would lose untracked files in them:\n\tdoc\n\nAborting\n")))
      .toMatchObject({ ok: false, reason: "untracked", error: inTheWay("doc") });
    // No path in the text: the fixed line.
    expect(mergeFailure(err("error: The following untracked working tree files would be overwritten by merge:\n")))
      .toEqual({ ok: false, reason: "failed", error: MERGE_FAILED, detail: expect.stringContaining("would be overwritten") });
    expect(mergeFailure(err("fatal: something else:\n"))).toEqual({ ok: false, reason: "failed", error: MERGE_FAILED, detail: "fatal: something else:\n" });
    expect(mergeFailure(new Error("spawn git ENOENT"))).toEqual({ ok: false, reason: "failed", error: MERGE_FAILED, detail: "spawn git ENOENT" });
  });

  it.each([false, true])("a tracked file marked skip-worktree with a local edit that the branch changes (main moved: %s): refused as dirty, the edit stays", async (moved) => {
    commitOnMain("b.txt", "b\n");
    const c1 = commit({ ...BASE, "b.txt": "branch\n" }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    g(repo, "update-index", "--skip-worktree", "b.txt");
    writeFileSync(join(repo, "b.txt"), "local edit\n");
    const before = state(["b.txt"]);
    expect(before.status).toBe("");
    expect(await merge(c1)).toEqual({ ok: false, reason: "dirty", error: DIRTY, detail: expect.stringContaining("would be overwritten by merge") });
    expect(state(["b.txt"])).toEqual(before);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("local edit\n");
  });

  it("the same with a server locale in another language (LC_ALL and LANG de_DE.UTF-8, LANGUAGE de): each git run of the merge has LC_ALL=C and no LANGUAGE, the line is the dirty one", async () => {
    commitOnMain("b.txt", "b\n");
    const c1 = commit({ ...BASE, "b.txt": "branch\n" }, [head()]);
    branchAt(c1);
    g(repo, "update-index", "--skip-worktree", "b.txt");
    writeFileSync(join(repo, "b.txt"), "local edit\n");
    const before = state(["b.txt"]);
    // A git with its text in German (the test server needs no German locale): the git first on PATH
    // writes the locale of each run to a log, and gives git's text in German when LC_ALL is not C.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const runs = join(dir, "runs.log");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      `echo "LC_ALL=\${LC_ALL-unset} LANGUAGE=\${LANGUAGE-unset} $*" >> '${runs}'`,
      `if [ "\${LC_ALL-}" = C ]; then exec '${realGit}' "$@"; fi`,
      `err='${dir}'/err.$$`,
      `'${realGit}' "$@" 2> "$err"; code=$?`,
      `sed 's/would be overwritten by merge/würden beim Zusammenführen überschrieben werden/' "$err" >&2`,
      "exit $code", "",
    ].join("\n"));
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    vi.stubEnv("LC_ALL", "de_DE.UTF-8");
    vi.stubEnv("LANG", "de_DE.UTF-8");
    vi.stubEnv("LANGUAGE", "de");
    vi.stubEnv("PATH", `${bin}:${path}`);
    let r: Awaited<ReturnType<typeof mergeLocalBranch>>;
    try {
      r = await mergeLocalBranch(repo, { branch: "agent/a1", base: "main", head: c1 }, { gitVersion: async () => "git version 2.43.0" });
    } finally {
      vi.stubEnv("PATH", path);
    }
    expect(r).toEqual({ ok: false, reason: "dirty", error: DIRTY, detail: expect.stringContaining("would be overwritten by merge") });
    expect(state(["b.txt"])).toEqual(before);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("local edit\n");
    // Hardened: git.ts reads the console's global credential helpers once, with the console's env
    // (keys and values, no text of git): not a run of the merge.
    const lines = readFileSync(runs, "utf8").trim().split("\n").filter((l) => !/ config --global --includes --null --get-regexp /.test(l));
    expect(lines.some((l) => / merge --no-edit /.test(l))).toBe(true);
    expect(lines.some((l) => / cat-file --batch/.test(l))).toBe(true);
    expect(lines.filter((l) => !l.startsWith("LC_ALL=C LANGUAGE=unset "))).toEqual([]);
  });

  it("a git run outside a merge keeps the server's locale", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const runs = join(dir, "runs.log");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "LC_ALL=\${LC_ALL-unset} LANGUAGE=\${LANGUAGE-unset} $*" >> '${runs}'\nexec '${realGit}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    vi.stubEnv("LC_ALL", "de_DE.UTF-8");
    vi.stubEnv("LANGUAGE", "de");
    vi.stubEnv("PATH", `${bin}:${path}`);
    try {
      expect(await isLocalRepo(repo)).toBe(true);
    } finally {
      vi.stubEnv("PATH", path);
    }
    expect(readFileSync(runs, "utf8").split("\n").filter((l) => / remote$/.test(l))).toEqual([expect.stringMatching(/^LC_ALL=de_DE\.UTF-8 LANGUAGE=de /)]);
  });

  // A merge driver of the repo config that, on its second run (git merge, after the plan), makes
  // what stands in the way: a file at a path the branch adds, or a file in a tracked folder that
  // the branch turns into a file.
  function driverMakes(path: string): string {
    const driver = join(dir, "driver.sh");
    writeFileSync(driver, [
      "#!/bin/sh", `P='${join(repo, path)}'`,
      `if [ -e ${join(marks, "once")} ]; then mkdir -p "$(dirname "$P")" && echo user > "$P"; else ${touch("once")}; fi`, "",
    ].join("\n"));
    chmodSync(driver, 0o755);
    g(repo, "config", "merge.own.driver", `${driver} %A`);
    commitOnMain(".gitattributes", "a.txt merge=own\n");
    return g(repo, "rev-parse", "HEAD~1");
  }

  it("git refuses a file where the branch adds a folder (the file came after the plan): the in-the-way line, the file stays", async () => {
    const name = 'é "q"';
    const parent = driverMakes(name);
    const c1 = commit({ ...BASE, ".gitattributes": "a.txt merge=own\n", "a.txt": "one\n2\n3\n4\n5\n", [`${name}/f`]: "branch\n" }, [parent]);
    branchAt(c1);
    commitOnMain("a.txt", "1\n2\n3\n4\nfive\n");
    const before = state([]);
    const r = await merge(c1);
    expect(r).toEqual({ ok: false, reason: "untracked", error: inTheWay(name), detail: expect.stringContaining("untracked working tree files would be overwritten") });
    expect(marked()).toEqual(["once"]);
    expect(readFileSync(join(repo, name), "utf8")).toBe("user\n");
    const after = state([]);
    expect({ ...after, status: after.status.replace(/^\?\? .*\n?/m, "") }).toEqual(before);
  });

  it("git refuses a new file of the branch that is in the folder (it came after the plan): the file stays, and the line says to look", async () => {
    // The put back cannot tell this file from one the merge wrote with other bytes, so it keeps it
    // and says that the folder may not be as before.
    const parent = driverMakes("new.txt");
    const c1 = commit({ ...BASE, ".gitattributes": "a.txt merge=own\n", "a.txt": "one\n2\n3\n4\n5\n", "new.txt": "branch\n" }, [parent]);
    branchAt(c1);
    commitOnMain("a.txt", "1\n2\n3\n4\nfive\n");
    const before = state([]);
    const r = await merge(c1);
    expect(r).toEqual({ ok: false, reason: "failed", error: NOT_BACK, detail: expect.stringContaining("untracked working tree files would be overwritten") });
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("user\n");
    const after = state(["new.txt"]);
    expect({ ...after, bytes: after.bytes.slice(0, 1), status: after.status.replace(/^\?\? new\.txt\n?/m, "") }).toEqual(before);
  });

  it("git refuses a tracked folder that the branch turns into a file, with a file in it that git does not keep (it came after the plan): the in-the-way line, the file stays", async () => {
    mkdirSync(join(repo, "doc"));
    commitOnMain("doc/x", "x\n");
    const parent = driverMakes("doc/user.txt");
    const c1 = commit({ ...BASE, ".gitattributes": "a.txt merge=own\n", "a.txt": "one\n2\n3\n4\n5\n", doc: "branch doc\n" }, [parent]);
    branchAt(c1);
    commitOnMain("a.txt", "1\n2\n3\n4\nfive\n");
    const before = state(["doc/x"]);
    const r = await merge(c1);
    expect(r).toEqual({ ok: false, reason: "untracked", error: inTheWay("doc"), detail: expect.stringContaining("would lose untracked files") });
    expect(readFileSync(join(repo, "doc", "user.txt"), "utf8")).toBe("user\n");
    const after = state(["doc/x"]);
    expect({ ...after, status: after.status.replace(/^\?\? .*\n?/m, "") }).toEqual(before);
  });

  it("a look before the merge that fails (a folder the console cannot read): the fixed line, nothing written", async () => {
    mkdirSync(join(repo, "locked"));
    const c1 = commit({ ...BASE, "locked/x": "x\n" }, [head()]);
    branchAt(c1);
    commitOnMain("main.txt", "main\n");
    const before = state([]);
    chmodSync(join(repo, "locked"), 0o000);
    let r: Awaited<ReturnType<typeof merge>>;
    try {
      r = await merge(c1);
    } finally {
      chmodSync(join(repo, "locked"), 0o755);
    }
    expect(r).toEqual({ ok: false, reason: "failed", error: MERGE_FAILED, detail: expect.stringContaining("EACCES") });
    expect(state([])).toEqual(before);
    expect(readdirSync(join(repo, "locked"))).toEqual([]);
  });

  it("a tracked file that changes while git writes is kept; what git wrote is put back", async () => {
    // The user's own filter on z.txt stands for an edit while git writes: it changes b.txt, which
    // git wrote just before, then fails.
    commitOnMain("b.txt", "b\n");
    commitOnMain(".gitattributes", "z.txt filter=req\n");
    g(repo, "config", "filter.req.smudge", `sh -c 'echo user-edit > ${join(repo, "b.txt")}; exit 1'`);
    g(repo, "config", "filter.req.required", "true");
    const c1 = commit({ ...BASE, ".gitattributes": "z.txt filter=req\n", "a.txt": "new\n", "b.txt": "theirs\n", "z.txt": "z\n" }, [head()]);
    branchAt(c1);
    const h0 = head();
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "failed" });
    expect(head()).toBe(h0);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe(BASE["a.txt"]);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("user-edit\n");
    expect(g(repo, "status", "--porcelain")).toBe("M b.txt");
  });
});

// main keeps s as a gitlink, and the folder s holds another repo of the user: a commit (inner.txt)
// and a file that this other repo does not keep (wip.txt, in its own exclude list, so the status
// of both repos is clean). Git removes such a folder, its .git too, to write a file or a link at s.
describe.each([false, true])("a folder that holds another repo (hardened git: %s)", (hardened) => {
  const NESTED = "This branch changes a folder that holds another repo. Merge it by hand.";
  let s = "";
  let one = "";
  let two = "";
  beforeEach(() => {
    stubHardened(hardened);
    s = join(repo, "s");
    g(dir, "init", "-q", "-b", "main", s);
    writeFileSync(join(s, "inner.txt"), "inner\n");
    g(s, "add", "inner.txt");
    g(s, "commit", "-q", "-m", "inner");
    one = g(s, "rev-parse", "HEAD");
    // A second commit of the other repo; its HEAD stays at the first.
    two = g(s, "commit-tree", `${one}^{tree}`, "-p", one, "-m", "two");
    mkdirSync(join(s, ".git", "info"), { recursive: true });
    writeFileSync(join(s, ".git", "info", "exclude"), "wip.txt\n");
    writeFileSync(join(s, "wip.txt"), "wip\n");
    g(repo, "update-index", "--add", "--cacheinfo", `160000,${one},s`);
    g(repo, "commit", "-q", "-m", "main: s");
  });
  // The other repo as the user has it: its HEAD, its status, its files and their bytes.
  const other = () => ({
    head: g(s, "rev-parse", "HEAD"),
    status: g(s, "status", "--porcelain", "--ignored"),
    files: readdirSync(s).sort(),
    gitHead: readFileSync(join(s, ".git", "HEAD"), "utf8"),
    inner: readFileSync(join(s, "inner.txt"), "utf8"),
    wip: readFileSync(join(s, "wip.txt"), "utf8"),
  });
  // The tree, plus a file entry zz with an id that the repo does not have (git merge fails on it).
  const plusMissing = (tree: string): string =>
    gIn(`${g(repo, "ls-tree", "-z", tree)}100644 blob ${"e".repeat(40)}\tzz\0`, "mktree", "-z", "--missing");
  const KEPT: Record<string, Entry> = { ...BASE, s: { gitlink: "" } };
  const kept = (): Record<string, Entry> => ({ ...KEPT, s: { gitlink: one } });
  // The branch at a commit of `files` (with the missing object when asked), main moved when asked:
  // refused before any write, both repos as before.
  async function refusedAsBefore(files: Record<string, Entry>, moved: boolean, missing: boolean): Promise<void> {
    const tree = missing ? plusMissing(mkTree(files)) : mkTree(files);
    const c1 = g(repo, "commit-tree", tree, "-p", head(), "-m", "work");
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = { ...snapshot(["a.txt"]), other: other(), kind: lstatSync(s).isDirectory() };
    expect(before.status).toBe("");
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: NESTED });
    expect({ ...snapshot(["a.txt"]), other: other(), kind: lstatSync(s).isDirectory() }).toEqual(before);
    expect(existsSync(join(repo, "zz"))).toBe(false);
  }
  const CASES = [false, true].flatMap((moved) => [false, true].map((missing) => [moved, missing] as const));

  it.each(
    (["a file", "a link"] as const).flatMap((kind) => CASES.map(([moved, missing]) => [kind, moved, missing] as const)),
  )("the branch has %s at its name (main moved: %s, an object of the branch missing: %s): refused before any write, the other repo is as before", async (kind, moved, missing) => {
    await refusedAsBefore({ ...BASE, s: kind === "a file" ? "branch s\n" : { link: "a.txt" } }, moved, missing);
  });

  it.each(CASES)("the branch has no entry at its name (main moved: %s, an object of the branch missing: %s): refused, the other repo is as before", async (moved, missing) => {
    await refusedAsBefore({ ...BASE, "more.txt": "more\n" }, moved, missing);
  });

  it.each(CASES)("the branch has a folder at its name, with a file that the other repo has with the same bytes (main moved: %s, an object of the branch missing: %s): refused, the user's file stays", async (moved, missing) => {
    // wip.txt is in no commit of the other repo: a removal would lose it.
    await refusedAsBefore({ ...BASE, "s/wip.txt": "wip\n" }, moved, missing);
    expect(readFileSync(join(s, "wip.txt"), "utf8")).toBe("wip\n");
  });

  it.each(CASES)("the branch turns a tracked file into a gitlink (main moved: %s, an object of the branch missing: %s): refused, the file stays", async (moved, missing) => {
    commitOnMain("doc", "user doc\n");
    await refusedAsBefore({ ...kept(), doc: { gitlink: two } }, moved, missing);
    expect(readFileSync(join(repo, "doc"), "utf8")).toBe("user doc\n");
    expect(lstatSync(join(repo, "doc")).isFile()).toBe(true);
  });

  it.each(CASES)("the branch gives one gitlink a new commit id and has a file at the name of the next one (main moved: %s, an object of the branch missing: %s): refused, the other repo is as before", async (moved, missing) => {
    // e sorts before s: the new id of e is not the end of the look.
    mkdirSync(join(repo, "e"));
    g(repo, "update-index", "--add", "--cacheinfo", `160000,${one},e`);
    g(repo, "commit", "-q", "-m", "main: e");
    await refusedAsBefore({ ...BASE, e: { gitlink: two }, s: "branch s\n" }, moved, missing);
  });

  it("the look at the change says no for a new commit id, a new gitlink and a folder that becomes a gitlink; yes for a path in the folder of a gitlink of before", async () => {
    const c = head();
    expect(await changesNested(repo, c, mkTree({ ...kept() }))).toBe(false);
    expect(await changesNested(repo, c, mkTree({ ...BASE, s: { gitlink: two } }))).toBe(false);
    expect(await changesNested(repo, c, mkTree({ ...kept(), n: { gitlink: two }, "new.txt": "new\n" }))).toBe(false);
    expect(await changesNested(repo, c, mkTree({ ...BASE, s: "file\n" }))).toBe(true);
    expect(await changesNested(repo, c, mkTree({ ...BASE, s: { link: "a.txt" } }))).toBe(true);
    expect(await changesNested(repo, c, mkTree({ ...BASE }))).toBe(true);
    expect(await changesNested(repo, c, mkTree({ ...BASE, "s/inner.txt": "inner\n" }))).toBe(true);
    expect(await changesNested(repo, c, mkTree({ ...kept(), "a.txt": { gitlink: two } }))).toBe(true);
    // A folder of before that becomes a gitlink: as today (its files are in before's commit).
    g(repo, "rm", "-q", "--cached", "s");
    mkdirSync(join(repo, "d"));
    writeFileSync(join(repo, "d", "f.txt"), "f\n");
    g(repo, "add", "d/f.txt");
    g(repo, "commit", "-q", "-m", "main: d, no s");
    expect(await changesNested(repo, head(), mkTree({ ...BASE, d: { gitlink: two } }))).toBe(false);
    // A tree with the gitlink s and a folder s at once (git makes no such tree): the path in
    // the folder of the gitlink counts, with no other change to the gitlink.
    const both = gIn(`${g(repo, "ls-tree", "-z", `${c}^{tree}`)}40000 tree ${mkTree({ "inner.txt": "inner\n" })}\ts\0`, "mktree", "-z");
    expect(g(repo, "diff", "--raw", "--no-renames", "--ignore-submodules=none", c, both)).toMatch(/^:000000 100644 \S+ \S+ A\ts\/inner\.txt$/);
    expect(await changesNested(repo, c, both)).toBe(true);
  });

  it("the removal of the put back never takes a path in a folder that holds another repo, nor that folder, whatever the add list says", async () => {
    // A list that names the user's s/wip.txt (the bytes of the tree), a new file in an empty
    // folder s/made, and the folder e of a second gitlink (empty), next to a real add (new.txt).
    mkdirSync(join(repo, "e"));
    g(repo, "update-index", "--add", "--cacheinfo", `160000,${one},e`);
    g(repo, "commit", "-q", "-m", "main: e");
    const c = head();
    mkdirSync(join(s, "made"));
    writeFileSync(join(repo, "new.txt"), "new\n");
    const t = mkTree({ ...BASE, "s/wip.txt": "wip\n", "s/made/y": "y\n", "e/z": "z\n", "new.txt": "new\n" });
    const before = other();
    const adds = {
      paths: [{ path: "s/wip.txt", wasDir: false }, { path: "s/made/y", wasDir: false }, { path: "e/z", wasDir: false }, { path: "new.txt", wasDir: false }],
      dirs: ["s/made", "s", "e"],
    };
    expect(await removeAdds(repo, c, t, adds)).toBe(false);
    expect(other()).toEqual(before);
    expect(lstatSync(join(s, "made")).isDirectory()).toBe(true);
    expect(lstatSync(join(repo, "e")).isDirectory()).toBe(true);
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
    // Each of them alone says so too: a file in it, a folder in it, the folder of a gitlink.
    expect(await removeAdds(repo, c, t, { paths: [{ path: "s/wip.txt", wasDir: false }], dirs: [] })).toBe(false);
    expect(await removeAdds(repo, c, t, { paths: [{ path: "new.txt", wasDir: false }], dirs: ["s/made"] })).toBe(false);
    expect(await removeAdds(repo, c, t, { paths: [{ path: "new.txt", wasDir: false }], dirs: ["e"] })).toBe(false);
    expect(other()).toEqual(before);
    expect(lstatSync(join(s, "made")).isDirectory()).toBe(true);
    expect(lstatSync(join(repo, "e")).isDirectory()).toBe(true);
  });

  it.each([false, true])("the branch changes only the commit id of the gitlink: merged, git does not touch the other repo (main moved: %s)", async (moved) => {
    const c1 = commit({ ...BASE, s: { gitlink: two } }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = other();
    const r = await merge(c1);
    expect(r).toMatchObject({ ok: true, fastForward: !moved, already: false });
    expect(g(repo, "rev-parse", "HEAD:s")).toBe(two);
    // The other repo stays at its own commit, with its files.
    expect(other()).toEqual(before);
    expect(before.head).toBe(one);
  });

  it.each([false, true])("the branch keeps the gitlink as it is and adds files and a new gitlink: merged, no false refusal (main moved: %s)", async (moved) => {
    const c1 = commit({ ...kept(), "new.txt": "new\n", "sub/deep.txt": "deep\n", n: { gitlink: two } }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = other();
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: !moved, already: false });
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("new\n");
    expect(readFileSync(join(repo, "sub", "deep.txt"), "utf8")).toBe("deep\n");
    expect(g(repo, "rev-parse", "HEAD:s")).toBe(one);
    expect(g(repo, "rev-parse", "HEAD:n")).toBe(two);
    expect(other()).toEqual(before);
    expect(g(repo, "status", "--porcelain", "--ignored")).toBe("");
  });
});

describe.each([true, false])("hostile branch content (hardened git: %s)", (hardened) => {
  beforeEach(() => stubHardened(hardened));

  it("hostile branch content runs no command", async () => {
    expect(gitHardened()).toBe(hardened);
    const c0 = head();
    const c1 = commit({
      ...BASE,
      ".gitattributes": "* filter=evil merge=evil diff=evil\n",
      ".gitmodules": `[submodule "sub"]\n\tpath = sub\n\turl = ext::sh -c touch% ${join(marks, "submodule")}\n`,
      sub: { gitlink: "1".repeat(40) },
      ".githooks/post-merge": { exec: `#!/bin/sh\n${touch("branch-hook")}\n` },
      "new\nline": "a name with a line break\n",
      link: { link: "../../outside" },
    }, [c0]);
    branchAt(c1);
    commitOnMain("main.txt", "main\n");
    if (hardened) {
      // The user's own hooks: the hardened git turns them off (core.hooksPath=/dev/null).
      for (const h of ["post-merge", "post-checkout", "reference-transaction", "pre-merge-commit"]) {
        writeFileSync(join(repo, ".git", "hooks", h), `#!/bin/sh\n${touch(`own-${h}`)}\n`);
        chmodSync(join(repo, ".git", "hooks", h), 0o755);
      }
    }
    const r = await merge(c1);
    expect(r).toMatchObject({ ok: true, fastForward: false, already: false });
    expect(marked()).toEqual([]);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("outside\n");
    expect(lstatSync(join(repo, "link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(repo, "link"))).toBe("../../outside");
    expect(lstatSync(join(repo, "new\nline")).isFile()).toBe(true);
  });

  it.each([false, true])("a damaged tree with two entries named .env (a file, an empty folder): refused before any write, the ignored .env stays (main moved: %s)", async (moved) => {
    const c0 = head();
    const t = rawTree([
      ["100644", blob(".env\n"), ".gitignore"], ["100644", blob(BASE["a.txt"] as string), "a.txt"],
      ["100644", blob("theirs\n"), ".env"], ["040000", gIn("", "mktree", "-z"), ".env"],
    ]);
    const c1 = g(repo, "commit-tree", t, "-p", c0, "-m", "damaged");
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    writeFileSync(join(repo, ".env"), "mine\n");
    const before = snapshot([".env"]);
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(snapshot([".env"])).toEqual(before);
    expect(before.bytes).toEqual(["mine\n"]);
  });

  it.each([false, true])("a damaged tree with a file x and a folder x/: refused, nothing is staged (main moved: %s)", async (moved) => {
    const t = rawTree([
      ["100644", blob(".env\n"), ".gitignore"], ["100644", blob(BASE["a.txt"] as string), "a.txt"],
      ["100644", blob("x\n"), "x"], ["040000", mkTree({ f: "f\n" }), "x"],
    ]);
    const c1 = g(repo, "commit-tree", t, "-p", head(), "-m", "damaged");
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = snapshot(["a.txt"]);
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(snapshot(["a.txt"])).toEqual(before);
    expect(existsSync(join(repo, "x"))).toBe(false);
  });

  // One folder down, merge-tree takes a folder main did not change from the branch as it is: its
  // tree is the branch's own one, so only a look at each tree object of the branch sees the damage.
  it.each([
    ["sub/x a file and a folder, two sub/.env", false], ["sub/x a file and a folder, two sub/.env", true],
    ["sub/x kept as it was, a folder sub/x added", false], ["sub/x kept as it was, a folder sub/x added", true],
  ] as const)("a damaged tree one folder down (%s): refused before any write (main moved: %s)", async (shape, moved) => {
    mkdirSync(join(repo, "sub"));
    commitOnMain("sub/x", "x\n");
    const xBlob = g(repo, "rev-parse", "HEAD:sub/x");
    const twoEnv = shape.includes(".env") ? [["100644", blob("theirs\n"), ".env"], ["040000", gIn("", "mktree", "-z"), ".env"]] as [string, string, string][] : [];
    const sub = rawTree([...twoEnv, ["100644", shape.includes("kept") ? xBlob : blob("x2\n"), "x"], ["040000", mkTree({ f: "f\n" }), "x"]]);
    const t = rawTree([
      ["100644", blob(".env\n"), ".gitignore"], ["100644", blob(BASE["a.txt"] as string), "a.txt"], ["040000", sub, "sub"],
    ]);
    const c1 = g(repo, "commit-tree", t, "-p", head(), "-m", "damaged");
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const h0 = head();
    const before = snapshot(["sub/x"]);
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(head()).toBe(h0);
    expect(snapshot(["sub/x"])).toEqual(before);
    expect(g(repo, "status", "--porcelain", "--ignored")).toBe("");
  });

  it("a branch tree out of git's order: the fast-forward is refused", async () => {
    const t = literalTree([
      ["100644", blob(BASE["a.txt"] as string), "a.txt"], ["100644", blob(".env\n"), ".gitignore"], ["100644", blob("n\n"), "n.txt"],
    ]);
    const c1 = g(repo, "commit-tree", t, "-p", head(), "-m", "unsorted");
    branchAt(c1);
    const h0 = head();
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(head()).toBe(h0);
    expect(existsSync(join(repo, "n.txt"))).toBe(false);
  });

  // main with sub/m; the branch: .gitignore and a.txt as on main, the folder sub as given, and the
  // extra entries at the top.
  const withSub = (sub: string, extra: [mode: string, oid: string, name: string][] = []): string => g(repo, "commit-tree", rawTree([
    ["100644", blob(".env\n"), ".gitignore"], ["100644", blob(BASE["a.txt"] as string), "a.txt"], ["040000", sub, "sub"], ...extra,
  ]), "-p", head(), "-m", "damaged");
  const subM = (): string => {
    mkdirSync(join(repo, "sub"));
    commitOnMain("sub/m", "m\n");
    return g(repo, "rev-parse", "HEAD:sub/m");
  };

  it.each([false, true])('a name with a "/" in it one folder down (a file sub/p, an entry named p/q): refused before any write (main moved: %s)', async (moved) => {
    const m = subM();
    const c1 = withSub(literalTree([["100644", m, "m"], ["100644", blob("p\n"), "p"], ["100644", blob("pq\n"), "p/q"]]));
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = snapshot(["sub/m"]);
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(snapshot(["sub/m"])).toEqual(before);
    expect(g(repo, "status", "--porcelain", "--ignored")).toBe("");
    expect(existsSync(join(repo, "sub", "p"))).toBe(false);
  });

  it.each([false, true])("a folder out of git's order one folder down, and a merge that would fail: refused before any write, the tracked sub/m stays (main moved: %s)", async (moved) => {
    // sub/m is as on main; the name of 300 bytes makes git merge fail after it wrote a part.
    const m = subM();
    const c1 = withSub(literalTree([["100644", blob("z\n"), "z"], ["100644", blob("new a\n"), "a"], ["100644", m, "m"]]),
      [["100644", blob("long\n"), "L".repeat(300)]]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = snapshot(["sub/m"]);
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(snapshot(["sub/m"])).toEqual(before);
    expect(g(repo, "status", "--porcelain", "--ignored")).toBe("");
    for (const p of ["sub/z", "sub/a"]) expect(existsSync(join(repo, p))).toBe(false);
  });

  it.each([
    // git's own rev-list --objects lists no tree whose first entry it cannot read: these two.
    ["an empty name", (m: string) => [["100644", blob("e\n"), ""], ["100644", m, "m"]]],
    ["a mode that is not a number (10a644)", (m: string) => [["10a644", blob("n\n"), "a"], ["100644", m, "m"]]],
    ['the name "."', (m: string) => [["100644", blob("dot\n"), "."], ["100644", m, "m"]]],
    ['the name ".."', (m: string) => [["100644", blob("dots\n"), ".."], ["100644", m, "m"]]],
    ["a folder .GIT", (m: string) => [["40000", mkTree({ "hooks/post-merge": { exec: `#!/bin/sh\n${touch("planted")}\n` } }), ".GIT"], ["100644", m, "m"]]],
    ["a mode git does not write (100664)", (m: string) => [["100644", m, "m"], ["100664", blob("n\n"), "n"]]],
    ["a folder mode with a 0 before it (040000)", (m: string) => [["040000", mkTree({ f: "f\n" }), "d"], ["100644", m, "m"]]],
  ] as const)("an entry git never writes, one folder down (%s): refused before any write", async (_shape, entries) => {
    const m = subM();
    const c1 = withSub(literalTree(entries(m) as [string, string, string][]));
    branchAt(c1);
    const before = snapshot(["sub/m"]);
    expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(snapshot(["sub/m"])).toEqual(before);
    expect(g(repo, "status", "--porcelain", "--ignored")).toBe("");
    expect(readdirSync(join(repo, "sub"))).toEqual(["m"]);
    expect(marked()).toEqual([]);
  });

  it("a damaged tree in an older commit of the branch, its last commit sound: refused", async () => {
    const m = subM();
    const c1 = withSub(literalTree([["100644", m, "m"], ["100644", blob("p\n"), "p"], ["100644", blob("pq\n"), "p/q"]]));
    const c2 = commit({ ...BASE, "sub/m": "m\n", "new.txt": "new\n" }, [c1]);
    branchAt(c2);
    const before = snapshot(["sub/m"]);
    expect(await merge(c2)).toEqual({ ok: false, reason: "failed", error: DAMAGED });
    expect(snapshot(["sub/m"])).toEqual(before);
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
  });

  it.each([false, true])("names that sort close to each other (a, a-b, a.b, a0, a folder sub/a/, a gitlink c next to c-1 and c.1): merged, no false refusal (main moved: %s)", async (moved) => {
    const c1 = commit({
      ...BASE, a: "a\n", "a-b": "a-b\n", "a.b": "a.b\n", a0: "a0\n",
      "sub/a/x": "x\n", "sub/a-b": "a-b\n", "sub/a.b": "a.b\n", "sub/a0": "a0\n",
      c: { gitlink: "1".repeat(40) }, "c-1": "c-1\n", "c.1": "c.1\n",
    }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: !moved, already: false });
    for (const [p, text] of [["a", "a\n"], ["a0", "a0\n"], ["sub/a/x", "x\n"], ["sub/a.b", "a.b\n"], ["sub/a0", "a0\n"], ["c.1", "c.1\n"]]) {
      expect(readFileSync(join(repo, p), "utf8")).toBe(text);
    }
    expect(g(repo, "status", "--porcelain", "--ignored")).toBe("");
  });

  it.each([false, true])("hooks from the branch in the hook folder the repo config names (core.hooksPath=.husky): none runs (main moved: %s)", async (moved) => {
    const names = ["post-merge", "post-checkout", "reference-transaction", "pre-merge-commit", "post-commit"];
    const hooks = Object.fromEntries(names.map((h) => [`.husky/${h}`, { exec: `#!/bin/sh\n${touch(h)}\n` }]));
    const c1 = commit({ ...BASE, ...hooks }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    g(repo, "config", "core.hooksPath", ".husky");
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: !moved });
    expect(lstatSync(join(repo, ".husky", "post-merge")).mode & 0o111).not.toBe(0);
    expect(marked()).toEqual([]);
  });

  it("hostile conflict with merge=evil: text merge, abort, no command", async () => {
    const c1 = commit({ ...BASE, ".gitattributes": "a.txt merge=evil filter=evil\n", "a.txt": "branch\n2\n3\n4\n5\n" }, [head()]);
    branchAt(c1);
    commitOnMain("a.txt", "main\n2\n3\n4\n5\n");
    const before = snapshot(["a.txt"]);
    expect(await merge(c1)).toMatchObject({ ok: false, reason: "conflict" });
    expect(marked()).toEqual([]);
    expect(snapshot(["a.txt"])).toEqual(before);
  });

  it.each([
    [".git/hooks/post-merge", false], [".GIT/hooks/post-merge", false], ["x".repeat(300), false],
    [".git/hooks/post-merge", true], [".GIT/hooks/post-merge", true], ["x".repeat(300), true],
  ])("paths git refuses: .git, .GIT and a name too long (%s, main moved: %s)", async (path, moved) => {
    const c1 = commit({ ...BASE, "aaa.txt": "first\n", [path]: { exec: `#!/bin/sh\n${touch("planted")}\n` } }, [head()]);
    branchAt(c1);
    if (moved) commitOnMain("main.txt", "main\n");
    const before = { ...snapshot(["a.txt"]), hooks: hooksOf() };
    const r = await merge(c1);
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    // .git and .GIT: the tree check refuses before git runs; the long name: git refuses it.
    if (path.startsWith("x")) {
      expect(!r.ok && r.error).toBe(MERGE_FAILED);
      expect(!r.ok && r.detail).toBeTruthy();
    } else expect(!r.ok && r.error).toBe(DAMAGED);
    expect({ ...snapshot(["a.txt"]), hooks: hooksOf() }).toEqual(before);
    expect(existsSync(join(repo, "aaa.txt"))).toBe(false);
    expect(marked()).toEqual([]);
  });

  it("a filter that the user set in their own repo config runs (it is the user's own)", async () => {
    // Spec F, build rules point 3: the console does not turn off the user's own filter. An agent
    // cannot write this config (strong console: the console repo is the console account's).
    g(repo, "config", "filter.evil.smudge", `sh -c '${touch("own")}; cat'`);
    const c1 = commit({ ...BASE, ".gitattributes": "* filter=evil\n", "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    expect(await merge(c1)).toMatchObject({ ok: true, fastForward: true });
    expect(marked()).toEqual(["own"]);
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("new\n");
  });
});

describe.each([false, true])("the env, the kept folders and the lock of a merge (hardened git: %s)", (hardened) => {
  beforeEach(() => stubHardened(hardened));
  const KEPT = "The merge did not work: this branch changes a folder that your server keeps for its helpers. Your repo folder is as before.";

  it("each merge git run has GIT_LFS_SKIP_SMUDGE=1: a filter of the global config sees it", async () => {
    // The console account's global config (HOME is the temp home): a filter that writes the value
    // it sees to the marks folder and passes the bytes through.
    g(home, "config", "--global", "filter.lfs.smudge", `sh -c 'printf %s "$GIT_LFS_SKIP_SMUDGE" > ${join(marks, "lfs")}; cat'`);
    const c1 = commit({ ...BASE, ".gitattributes": "*.bin filter=lfs\n", "x.bin": "data\n" }, [head()]);
    branchAt(c1);
    expect(await merge(c1)).toMatchObject({ ok: true, commit: c1 });
    expect(readFileSync(join(marks, "lfs"), "utf8")).toBe("1");
    expect(readFileSync(join(repo, "x.bin"), "utf8")).toBe("data\n");
  });

  it("a branch that adds or changes a path in a kept folder: refused, the folder as before", async () => {
    const c0 = commitOnMain("main.txt", "main\n");
    const files = ["a.txt", ".gitignore", "main.txt"];
    const before = snapshot(files);
    // An add in each folder of INFRA_DIRS.
    for (const kept of INFRA_DIRS) {
      const c1 = commit({ ...BASE, "main.txt": "main\n", [`${kept}/a2/x.txt`]: "x\n" }, [c0]);
      branchAt(c1);
      expect(await merge(c1)).toEqual({ ok: false, reason: "failed", error: KEPT });
      expect(snapshot(files)).toEqual(before);
      expect(existsSync(join(repo, kept))).toBe(false);
    }
    // A change of a file that the base has in one (some repos keep .agents/ in git).
    g(repo, "update-ref", "refs/heads/main", commit({ ...BASE, "main.txt": "main\n", ".agents/k.md": "k\n" }, [c0]));
    g(repo, "reset", "-q", "--hard");
    const withKept = snapshot([...files, ".agents/k.md"]);
    const changed = commit({ ...BASE, "main.txt": "main\n", ".agents/k.md": "k2\n" }, [head()]);
    branchAt(changed);
    expect(await merge(changed)).toEqual({ ok: false, reason: "failed", error: KEPT });
    expect(snapshot([...files, ".agents/k.md"])).toEqual(withKept);
  });

  it("the configured worktree root is a kept folder too; a root outside the repo keeps none", async () => {
    const c0 = head();
    const c1 = commit({ ...BASE, "trees/a2/x.txt": "x\n" }, [c0]);
    branchAt(c1);
    const files = ["a.txt", ".gitignore"];
    const before = snapshot(files);
    for (const root of ["trees", "./trees/sub", join(repo, "trees")]) {
      expect(await mergeLocalBranch(repo, { branch: "agent/a1", base: "main", head: c1 }, { worktreeRoot: root })).toEqual({ ok: false, reason: "failed", error: KEPT });
      expect(snapshot(files)).toEqual(before);
      expect(existsSync(join(repo, "trees"))).toBe(false);
    }
    expect(await mergeLocalBranch(repo, { branch: "agent/a1", base: "main", head: c1 }, { worktreeRoot: join(dir, "elsewhere") })).toMatchObject({ ok: true, commit: c1 });
    expect(readFileSync(join(repo, "trees", "a2", "x.txt"), "utf8")).toBe("x\n");
  });

  it("the merge waits for withRepoLock of the same repo (the lock of the /api/pr routes)", async () => {
    const c1 = commit({ ...BASE, "new.txt": "new\n" }, [head()]);
    branchAt(c1);
    let release!: () => void;
    const held = withRepoLock(repo, () => new Promise<void>((r) => { release = r; }));
    let done = false;
    const m = merge(c1).then((r) => { done = true; return r; });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
    expect(done).toBe(false);
    expect(head()).not.toBe(c1);
    release();
    await held;
    expect(await m).toMatchObject({ ok: true, commit: c1 });
    expect(head()).toBe(c1);
  });
});

describe.each([false, true])("localBranchView (hardened git: %s)", (hardened) => {
  beforeEach(() => stubHardened(hardened));

  it("head, ahead, behind and merged; a branch that is not there", async () => {
    const c0 = head();
    const c1 = commit({ ...BASE, "new.txt": "1\n" }, [c0]);
    const c2 = commit({ ...BASE, "new.txt": "2\n" }, [c1]);
    branchAt(c2);
    commitOnMain("main.txt", "main\n");
    expect(await localBranchView(repo, "agent/a1", "main")).toEqual({ branch: "agent/a1", base: "main", head: c2, ahead: 2, behind: 1, merged: false });
    expect((await merge(c2)).ok).toBe(true);
    expect(await localBranchView(repo, "agent/a1", "main")).toEqual({ branch: "agent/a1", base: "main", head: c2, ahead: 0, behind: 2, merged: true });
    expect(await localBranchView(repo, "agent/none", "main")).toEqual({ branch: "agent/none", base: "main", head: null, ahead: 0, behind: 0, merged: false });
  });
});

describe.each([false, true])("identityArgs, isLocalRepo, initLocalRepo (hardened git: %s)", (hardened) => {
  beforeEach(() => stubHardened(hardened));

  it("identityArgs: per key", async () => {
    expect(await identityArgs(repo)).toEqual(["-c", "user.name=ChoiBot", "-c", "user.email=console@noreply.invalid"]);
    g(repo, "config", "user.name", "Own");
    g(repo, "config", "user.email", "");
    expect(await identityArgs(repo)).toEqual(["-c", "user.email=console@noreply.invalid"]);
    // The account's global config counts too.
    g(repo, "config", "--unset", "user.email");
    g(repo, "config", "--global", "user.email", "own@t.invalid");
    expect(await identityArgs(repo)).toEqual([]);
  });

  it("isLocalRepo: no remote true; a GitLab remote false; not a repo false", async () => {
    expect(await isLocalRepo(repo)).toBe(true);
    g(repo, "remote", "add", "origin", "https://gitlab.com/o/r.git");
    expect(await isLocalRepo(repo)).toBe(false);
    const plain = join(dir, "plain");
    mkdirSync(plain);
    expect(await isLocalRepo(plain)).toBe(false);
    expect(await isLocalRepo(join(dir, "missing"))).toBe(false);
  });

  it("initLocalRepo: main with one empty commit; ChoiBot when no name; the own name when set", async () => {
    const dest = join(dir, "ws", "new-project");
    await initLocalRepo(dest);
    expect(g(dest, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(g(dest, "rev-list", "--count", "main")).toBe("1");
    expect(g(dest, "ls-tree", "main")).toBe("");
    expect(g(dest, "log", "-1", "--format=%s|%an <%ae>|%cn <%ce>")).toBe(
      `First commit|${NEUTRAL_NAME} <${NEUTRAL_EMAIL}>|${NEUTRAL_NAME} <${NEUTRAL_EMAIL}>`);
    expect(gFails(dest, "config", "--get", "user.name")).toBe(true);
    expect(await isLocalRepo(dest)).toBe(true);

    g(home, "config", "--global", "user.name", "Own");
    g(home, "config", "--global", "user.email", "own@t.invalid");
    const dest2 = join(dir, "ws", "own-project");
    await initLocalRepo(dest2);
    expect(g(dest2, "log", "-1", "--format=%an <%ae>")).toBe("Own <own@t.invalid>");
    expect(gFails(dest2, "config", "--local", "--get", "user.name")).toBe(true);
  });

  it("initLocalRepo runs no hook of the account's hook folder", async () => {
    const hooks = join(dir, "hooks");
    mkdirSync(hooks);
    for (const h of ["post-commit", "reference-transaction", "pre-commit", "commit-msg"]) {
      writeFileSync(join(hooks, h), `#!/bin/sh\n${touch(h)}\n`);
      chmodSync(join(hooks, h), 0o755);
    }
    g(home, "config", "--global", "core.hooksPath", hooks);
    await initLocalRepo(join(dir, "ws", "hooked"));
    expect(g(join(dir, "ws", "hooked"), "rev-list", "--count", "main")).toBe("1");
    expect(marked()).toEqual([]);
  });
});
