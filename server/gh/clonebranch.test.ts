// cloneBranchBack (spec F, "No GitHub"): a repo with no remote on a strong console. The agent's
// branch comes from its own clone into the console's repo as refs/heads/<branch>, fast-forward only,
// with a compare-and-swap on the old value. The recipe of clonepr.test.ts and agent-exec.test.ts:
// the real helper behind a fake sudo, real git in a throwaway folder, the console's git hardened
// (CHIEF_* keys as a hosted console has them). Each git run is logged with its account and its
// folder: a `git` wrapper first on the console's PATH ("console") and first on the helper's
// AGENT_PATH ("agent"). The agent's clone is hostile: every place where it can name a command.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloneForAgent } from "../agents/agentclone.js";
import type { AgentRecord } from "../agents/store.js";
import { startCommit } from "../agents/worktree.js";
import { BODY_MAX as QUEUE_BODY_MAX, TITLE_MAX as QUEUE_TITLE_MAX, parseAddInput } from "../chief/queue/schema.js";
import { ClonePrError, cloneBranchBack } from "./clonepr.js";

const HELPER = fileURLToPath(new URL("../../deploy/choibot-agent-exec", import.meta.url));
const DTACH_BIN = (() => { try { return execFileSync("/bin/sh", ["-c", "command -v dtach || echo /home/dev/.local/bin/dtach"], { encoding: "utf8" }).trim(); } catch { return "/usr/bin/dtach"; } })();
const ID = "a1";
const BRANCH = "agent/a1";
const ZERO = "0".repeat(40);

let dir = "";
let home = "";
let repo = "";
let clone = "";
let marks = "";
let ownMarks = "";
let log = "";
let moveFile = "";
let folders = { clones: "", uploads: "", settings: "" };
let X = { sudo: "", helper: HELPER, uid: process.getuid?.() ?? 0 };

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
const marked = () => (existsSync(marks) ? readdirSync(marks).sort() : []);
// The agent's own git in its own clone (the agent's account): the "agent" wrapper.
const agentGit = (...a: string[]) => execFileSync(join(dir, "bin-agent", "git"), ["-c", "user.name=agent", "-c", "user.email=agent@t.invalid", ...a], { cwd: clone, encoding: "utf8", env: env({ PATH: "/usr/bin:/bin", HOME: home, WHO: "agent (own work)", AGENT_OWN: "1" }) }).trim();
// A read or a write of the test itself: never logged, never part of the flow.
const peek = (cwd: string, ...a: string[]) => execFileSync("/usr/bin/git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, encoding: "utf8", env: env({ PATH: "/usr/bin:/bin", AGENT_OWN: "1" }) }).trim();
const logLines = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
const mark = (text: string) => writeFileSync(log, `--- ${text} ---\n`, { flag: "a" });
// The git runs after the last mark: [account, folder, args].
const runsSinceMark = () => {
  const lines = logLines();
  const from = lines.map((l) => l.startsWith("--- ")).lastIndexOf(true);
  return lines.slice(from + 1).map((l) => l.split("\t") as [string, string, string]);
};
const headOf = (branch: string) => { try { return peek(repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`); } catch { return null; } };

// One line per git run: the account, the folder it runs in, its args; then the real git. On the
// console's PATH it is also the test's hook between the read and the write: when moveFile is
// there, the first update-ref of the console first sets refs/heads/<BRANCH> to the commit in it
// (another writer of the same branch), then runs.
function wrapper(label: string): void {
  const d = join(dir, `bin-${label}`);
  mkdirSync(d);
  const hook = label !== "console" ? "" :
    `case " $* " in *" update-ref "*) if [ -f ${moveFile} ]; then /usr/bin/git -C ${repo} update-ref refs/heads/${BRANCH} "$(cat ${moveFile})"; rm -f ${moveFile}; fi;; esac\n`;
  writeFileSync(join(d, "git"), `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "\${WHO:-${label}}" "$PWD" "$*" >> ${log}\n${hook}exec /usr/bin/git "$@"\n`);
  chmodSync(join(d, "git"), 0o755);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join("/tmp", "clonebranch-")));
  log = join(dir, "git.log");
  writeFileSync(log, "");
  marks = join(dir, "marks");
  mkdirSync(marks);
  ownMarks = join(dir, "own-marks");
  mkdirSync(ownMarks);
  moveFile = join(dir, "move-before-update-ref");
  const ws = join(dir, "ws");
  repo = join(ws, "my-project");
  wrapper("console");
  wrapper("agent");
  // The console as a hosted server has it: hardened git (core.hooksPath=/dev/null, …), its own HOME.
  const consoleHome = join(dir, "console-home");
  mkdirSync(consoleHome);
  vi.stubEnv("CHIEF_ENABLED", "1");
  vi.stubEnv("CHIEF_USER_AUTH", "log");
  vi.stubEnv("CHIEF_CONSOLE_URL", "http://127.0.0.1:1");
  vi.stubEnv("CHIEF_AGENT_UID", "1001");
  vi.stubEnv("HOME", consoleHome);
  vi.stubEnv("PATH", `${join(dir, "bin-console")}:/usr/bin:/bin`);
  vi.stubEnv("GIT_AUTHOR_NAME", "console"); vi.stubEnv("GIT_AUTHOR_EMAIL", "console@t.invalid");
  vi.stubEnv("GIT_COMMITTER_NAME", "console"); vi.stubEnv("GIT_COMMITTER_EMAIL", "console@t.invalid");
  // The console's repo: `git init -b main` and one empty first commit (the new "Make the repo"). No remote.
  mkdirSync(repo, { recursive: true });
  execFileSync("/usr/bin/git", ["init", "-q", "-b", "main", repo]);
  execFileSync("/usr/bin/git", ["-C", repo, "-c", "user.name=console", "-c", "user.email=console@t.invalid", "commit", "-q", "--allow-empty", "-m", "First commit"]);
  // The helper's roots; the agent's Claude folder in this user's home (the helper wants it under the passwd home).
  const homes = join(dir, "homes");
  folders = { clones: join(homes, "clones"), uploads: join(homes, "uploads"), settings: join(homes, "settings") };
  for (const d of Object.values(folders)) mkdirSync(d, { recursive: true });
  home = mkdtempSync(join(userInfo().homedir, ".clonebranch-"));
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(dir, "dtach"));
  mkdirSync(join(dir, "wt"));
  const conf = join(dir, "agent-exec.conf");
  writeFileSync(conf, [`DTACH_DIR=${join(dir, "dtach")}`, `DTACH_BIN=${DTACH_BIN}`, `WORKTREE_ROOT=${join(dir, "wt")}`, `WORKSPACE_DIR=${ws}`, `AGENT_HOME_ROOT=${homes}`,
    `AGENT_PATH=${join(dir, "bin-agent")}:${join(process.execPath, "..")}:/usr/bin:/bin`, ""].join("\n"));
  // A fake sudo: logs the call, drops its own options, keeps CLAUDE_CONFIG_DIR (sudo's env_keep), resets the rest.
  const sudo = join(dir, "fake-sudo");
  writeFileSync(sudo, `#!/bin/sh\nprintf 'sudo -u agent\\t-\\t%s\\n' "$*" >> ${log}\nshift 3\nexec /usr/bin/env -i PATH=/usr/bin:/bin CHOIBOT_AGENT_EXEC_CONF=${conf} \${CLAUDE_CONFIG_DIR:+CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR} "$@"\n`);
  chmodSync(sudo, 0o755);
  X = { sudo, helper: HELPER, uid: process.getuid?.() ?? 0 };
  clone = join(folders.clones, ID);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  if (home.includes(".clonebranch-")) rmSync(home, { recursive: true, force: true });
});

const rec = (o: Partial<AgentRecord> = {}): AgentRecord => ({
  id: ID, label: ID, repo, worktree: clone, branch: BRANCH, baseBranch: "main", sessionId: null,
  hookToken: "tok", status: "idle", createdAt: 1, clone: true, ...o,
});
const back = (input = { title: "", body: "" }, o: Partial<AgentRecord> = {}) => cloneBranchBack(rec(o), input, { exec: X, folders });
async function refusal(p: Promise<unknown>): Promise<[number, string]> {
  try { await p; } catch (e) { if (e instanceof ClonePrError) return [e.code, e.message]; throw e; }
  throw new Error("no refusal");
}
const ticket = (title: string, body: string, branch = BRANCH) => JSON.stringify({ kind: "pr", title, body, pr: { branch } });

// The console's spawn: startCommit in its repo, then the helper's repo-clone as the agent.
async function makeClone(): Promise<string> {
  const start = await startCommit(repo, "main", BRANCH);
  await cloneForAgent(X, folders, repo, ID, BRANCH, start, join(home, ".claude"));
  return start;
}
// The agent's work: a commit on its branch, in its clone, with its own git.
function agentCommit(file: string, more: string[] = []): string {
  writeFileSync(join(clone, file), `${file}\n`);
  agentGit("add", file, ...more);
  agentGit("commit", "-qm", `agent: ${file}`);
  return agentGit("rev-parse", "HEAD");
}

// Every place where the clone can name a command (the list of clonepr.test.ts). A run from the
// agent's own git (AGENT_OWN in its env) marks its own folder: only a mark in `marks` can come
// from the console's actions.
function makeHostile(): void {
  const cmd = (name: string) => {
    const p = join(dir, `evil-${name}`);
    writeFileSync(p, `#!/bin/sh\nif [ -n "$AGENT_OWN" ]; then touch ${join(ownMarks, name)}; else touch ${join(marks, name)}; fi\ncat >/dev/null 2>&1\nexit 0\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const c = (k: string, v: string) => execFileSync("/usr/bin/git", ["-C", clone, "config", k, v]);
  c("core.sshCommand", cmd("ssh"));
  c("credential.helper", `!${cmd("credential")}`);
  c("core.fsmonitor", cmd("fsmonitor"));
  c("filter.evil.clean", cmd("filter-clean"));
  c("filter.evil.smudge", cmd("filter-smudge"));
  c("diff.external", cmd("diff"));
  c("core.pager", cmd("pager"));
  c("uploadpack.packObjectsHook", cmd("pack-objects-hook"));
  c("core.hooksPath", join(clone, ".git", "hooks"));
  for (const h of ["pre-push", "reference-transaction", "post-update", "pre-receive", "update", "post-checkout", "post-merge", "pre-merge-commit", "pre-auto-gc"]) {
    writeFileSync(join(clone, ".git", "hooks", h), `#!/bin/sh\nif [ -n "$AGENT_OWN" ]; then touch ${join(ownMarks, `hook-${h}`)}; else touch ${join(marks, `hook-${h}`)}; fi\n`);
    chmodSync(join(clone, ".git", "hooks", h), 0o755);
  }
  writeFileSync(join(clone, ".gitattributes"), "* filter=evil diff=evil\n");
}

describe("cloneBranchBack: the agent's branch from its own clone into the console's repo (no remote)", () => {
  it("the branch lands at refs/heads with no command of the clone run as the console", async () => {
    await makeClone();
    const one = agentCommit("one.txt");
    makeHostile();
    // The hostile attributes go into the branch too; the agent's own git runs its own config.
    const two = agentCommit("two.txt", [".gitattributes"]);
    mark("agents pr");
    const r = await back();
    // No title and no body from the caller: the suggestion from the commits of the branch.
    expect(r).toEqual({ branch: BRANCH, head: two, ahead: 2, ticket: ticket("agent: one.txt", "agent: two.txt") });
    expect(r.ticket).not.toContain("\n");
    expect(headOf(BRANCH)).toBe(two);
    expect(peek(repo, "branch", "--format=%(refname:short)").split("\n").sort()).toEqual([BRANCH, "main"]);
    expect(peek(repo, "remote")).toBe("");
    // Each git run of the call: the console's in the console's repo only; the agent account's
    // only upload-pack in its clone, through the helper.
    const runs = runsSinceMark().filter(([, , args]) => !args.startsWith("config --global"));
    const consoleRuns = runs.filter(([who]) => who === "console");
    expect(consoleRuns.length).toBeGreaterThan(0);
    for (const [, , args] of consoleRuns) {
      expect(args).toContain(`-C ${repo} `);
      expect(args).not.toContain(`-C ${clone}`);
    }
    expect(consoleRuns.some(([, , args]) => args.includes(`update-ref refs/heads/${BRANCH} ${two} ${ZERO}`))).toBe(true);
    const agentRuns = runs.filter(([who]) => who !== "console");
    expect(agentRuns.length).toBeGreaterThan(0);
    for (const [who, , args] of agentRuns) {
      if (who === "sudo -u agent") expect(args).toMatch(new RegExp(` upload-pack ${ID} ${clone}$`));
      else expect([who, args]).toEqual(["agent", `upload-pack --strict --timeout=60 ${clone}/.git`]);
    }
    // No command of the clone ran (no mark); the agent's own git did run them (the marks are live).
    expect(marked()).toEqual([]);
    expect(readdirSync(ownMarks).length).toBeGreaterThan(0);
  });

  it("a second call fast-forwards the same branch", async () => {
    await makeClone();
    const one = agentCommit("one.txt");
    expect(await back({ title: "T", body: "B" })).toEqual({ branch: BRANCH, head: one, ahead: 1, ticket: ticket("T", "B") });
    expect(headOf(BRANCH)).toBe(one);
    const two = agentCommit("two.txt");
    mark("agents pr (second)");
    expect(await back({ title: "T", body: "B" })).toEqual({ branch: BRANCH, head: two, ahead: 2, ticket: ticket("T", "B") });
    expect(headOf(BRANCH)).toBe(two);
    const args = runsSinceMark().filter(([who]) => who === "console").map(([, , a]) => a);
    expect(args.some((a) => a.includes(`merge-base --is-ancestor ${one} ${two}`))).toBe(true);
    expect(args.some((a) => a.includes(`update-ref refs/heads/${BRANCH} ${two} ${one}`))).toBe(true);
  });

  it("not a fast-forward: refused, refs/heads unchanged", async () => {
    const start = await makeClone();
    const one = agentCommit("one.txt");
    await back();
    agentGit("reset", "-q", "--hard", start);
    agentCommit("other.txt");
    expect(await refusal(back())).toEqual([409, `The console has other commits on ${BRANCH}. Run git fetch console ${BRANCH}, then git merge FETCH_HEAD, then try again.`]);
    expect(headOf(BRANCH)).toBe(one);
  });

  it("compare-and-swap: a change between the read and the write is refused", async () => {
    await makeClone();
    const one = agentCommit("one.txt");
    // Another writer makes the branch (at main) after the console read it and before its write.
    const main = peek(repo, "rev-parse", "main");
    writeFileSync(moveFile, `${main}\n`);
    expect(await refusal(back())).toEqual([409, `${BRANCH} changed while the console took it. Try again.`]);
    expect(existsSync(moveFile)).toBe(false); // the hook did run
    expect(headOf(BRANCH)).toBe(main);
    // Try again: the branch is now a fast-forward of the other writer's.
    expect((await back()).head).toBe(one);
    expect(headOf(BRANCH)).toBe(one);
  });

  it("kept names, the base and main are refused", async () => {
    for (const [branch, base] of [["main", "main"], ["main", "dev"], ["master", "main"], ["develop", "main"], ["release/2.0", "main"], ["gh-pages", "main"], ["work/x", "work/x"]]) {
      expect(await refusal(back(undefined, { branch, baseBranch: base }))).toEqual([400, `Work on a branch of your own: ${branch} is a kept name.`]);
    }
    expect(logLines()).toEqual([]); // before any git
  });

  it("a branch checked out in a worktree is refused", async () => {
    await makeClone();
    agentCommit("one.txt");
    const main = peek(repo, "rev-parse", "main");
    // In a linked worktree of the console's repo.
    const linked = join(dir, "linked");
    peek(repo, "worktree", "add", "-q", "-b", BRANCH, linked, "main");
    const text = `${BRANCH} is checked out in your repo folder. Use another branch name.`;
    expect(await refusal(back())).toEqual([409, text]);
    expect(headOf(BRANCH)).toBe(main);
    // In the repo folder itself.
    peek(repo, "worktree", "remove", "--force", linked);
    peek(repo, "checkout", "-q", BRANCH);
    expect(await refusal(back())).toEqual([409, text]);
    expect(headOf(BRANCH)).toBe(main);
  });

  it("a worktree list line that does not parse (a path with a line break): refused, the branch as before", async () => {
    await makeClone();
    const one = agentCommit("one.txt");
    // Another branch in a worktree whose path has a line break: `worktree list --porcelain`
    // gives the path as it is, so one line of the list does not parse.
    peek(repo, "worktree", "add", "-q", "-b", "other", join(dir, "a\nb"), "main");
    expect(await refusal(back())).toEqual([409, `${BRANCH} is checked out in your repo folder. Use another branch name.`]);
    expect(headOf(BRANCH)).toBeNull();
    // Without that worktree: the branch comes back.
    peek(repo, "worktree", "remove", "--force", join(dir, "a\nb"));
    expect(await back({ title: "T", body: "B" })).toEqual({ branch: BRANCH, head: one, ahead: 1, ticket: ticket("T", "B") });
    expect(headOf(BRANCH)).toBe(one);
  });

  it("a long title and body are cut to the limits of queue add, and the line passes its check", async () => {
    await makeClone();
    writeFileSync(join(clone, "long.txt"), "long\n");
    agentGit("add", "long.txt");
    agentGit("commit", "-q", "-m", "s".repeat(300), "-m", "b".repeat(5000));
    // The queue's own check of the line, as `queue add` sends it.
    const queued = (line: string) => {
      const r = parseAddInput(JSON.parse(line), { previewEnabled: false });
      if (!r.ok) throw new Error(r.error);
      expect(r.value.title.length).toBeLessThanOrEqual(QUEUE_TITLE_MAX);
      expect(r.value.body.length).toBeLessThanOrEqual(QUEUE_BODY_MAX);
      return [r.value.title, r.value.body];
    };
    // From the log: a subject of 300 characters and a body of 5000.
    expect(queued((await back()).ticket)).toEqual([`${"s".repeat(QUEUE_TITLE_MAX - 1)}…`, `${"b".repeat(QUEUE_BODY_MAX - 1)}…`]);
    // From the caller: a title of 300 with the cut point inside a surrogate pair (not split).
    const title = `${"a".repeat(QUEUE_TITLE_MAX - 2)}\u{1F600}${"a".repeat(300 - QUEUE_TITLE_MAX)}`;
    expect(title.length).toBe(300);
    expect(queued((await back({ title, body: "c".repeat(5000) })).ticket)).toEqual([`${"a".repeat(QUEUE_TITLE_MAX - 2)}…`, `${"c".repeat(QUEUE_BODY_MAX - 1)}…`]);
  });

  it("no commit ahead: refused", async () => {
    await makeClone();
    expect(await refusal(back())).toEqual([409, "Your branch has no commit that main does not have. Commit your work first."]);
    expect(headOf(BRANCH)).toBe(null);
  });
});
