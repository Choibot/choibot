// server/setup/missionRecipe.test.ts — the page recipe of the first mission: the three files, the
// refresh script on real temp git repos (with each awk on this machine), and the mission text.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkParts, firstProblem } from "../widgets/parts.js";
import { MISSION_DAYS, MISSION_ROWS, MISSION_WIDGET, missionAsk, missionText, recipeFiles } from "./missionRecipe.js";

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mission-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// No git config of this machine: a neutral committer, no global or system file.
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_COMMITTER_NAME: "Test Person",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const BASE_PATH = process.env.PATH ?? "/usr/bin:/bin";

function git(repo: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", ["-C", repo, ...args], {
    env: { PATH: BASE_PATH, HOME: repo, ...GIT_ENV, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
}

function newRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  return dir;
}

// One empty commit with a fixed author date (seconds); the commit date is now, so it counts in the week.
function commit(repo: string, subject: string, author: string, authorAt: number): string {
  git(repo, ["commit", "--allow-empty", "-q", "-m", subject], {
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: "author@example.invalid",
    GIT_AUTHOR_DATE: `@${authorAt} +0000`,
  });
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

// Writes the recipe's refresh script for repoPath and runs it with sh and a minimal env.
function runRefresh(repoPath: string, binFirst?: string) {
  const files = recipeFiles({ repoPath, repoName: "site" });
  if (!files) throw new Error("recipeFiles gave null");
  const script = path.join(tempDir(), "refresh");
  fs.writeFileSync(script, files.refresh, { mode: 0o755 });
  return spawnSync("sh", [script], {
    cwd: path.dirname(script),
    env: { PATH: binFirst ? `${binFirst}:${BASE_PATH}` : BASE_PATH, HOME: path.dirname(script), LANG: "C.UTF-8", ...GIT_ENV } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 20_000,
  });
}

type Out = { week: number; rows: { what: string; who: string; at: number }[] };

const SUBJECT_ODD = 'Say "hi" to a\\b\tnow';
const AUTHOR_ODD = 'Test "Q" Person';
const AT = [1764590000, 1764600000, 1764610000];

// Three commits; the newest has the odd subject and the odd author name.
function threeCommits(repo: string): string[] {
  return [
    commit(repo, "First change", "Test Person", AT[0]),
    commit(repo, "Second change", "Test Person", AT[1]),
    commit(repo, SUBJECT_ODD, AUTHOR_ODD, AT[2]),
  ];
}

function expectThree(r: ReturnType<typeof runRefresh>) {
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as Out;
  expect(out.week).toBe(3);
  expect(out.rows).toHaveLength(3);
  // The script joins the tab-split fields with one space: a tab in a subject reads as a space.
  expect(out.rows[0]).toEqual({ what: SUBJECT_ODD.replace("\t", " "), who: AUTHOR_ODD, at: AT[2] * 1000 });
  expect(out.rows[1]).toEqual({ what: "Second change", who: "Test Person", at: AT[1] * 1000 });
  expect(out.rows[2]).toEqual({ what: "First change", who: "Test Person", at: AT[0] * 1000 });
  for (const row of out.rows) expect(Number.isInteger(row.at)).toBe(true);
}

describe("recipeFiles: parts.json and meta.json", () => {
  it("parts.json passes the widget check", () => {
    const files = recipeFiles({ repoPath: "/home/u/workspace/site", repoName: "site" });
    expect(files).not.toBeNull();
    expect(firstProblem(checkParts(JSON.parse(files!.parts)))).toBeNull();
  });

  it("meta.json names the repo and refreshes every 5 minutes", () => {
    const meta = JSON.parse(recipeFiles({ repoPath: "/home/u/workspace/site", repoName: "site" })!.meta);
    expect(meta).toEqual({ title: "site · last changes", width: "wide", height: 320, autoRefresh: 300 });
  });

  it("puts the path in single quotes in the REPO line", () => {
    const files = recipeFiles({ repoPath: "/srv/it's here", repoName: "site" })!;
    expect(files.refresh).toContain(`REPO='/srv/it'\\''s here'\n`);
    expect(files.refresh.startsWith("#!/bin/sh\n")).toBe(true);
  });

  it("gives null for a path that is not absolute or has a control character", () => {
    for (const repoPath of ["site", "./site", "", "/home/u/a\nb", "/home/u/a\tb", "/home/u/a\u0000b", "/home/u/a\u007fb"]) {
      expect(recipeFiles({ repoPath, repoName: "site" })).toBeNull();
      expect(missionText({ repoPath, repoName: "site" })).toBeNull();
    }
  });
});

describe("the refresh script on a temp git repo", () => {
  it("prints the week count and the last changes as JSON", () => {
    const repo = newRepo(path.join(tempDir(), "site"));
    threeCommits(repo);
    expectThree(runRefresh(repo));
  });

  it("reads refs/remotes/origin/HEAD when the repo has it", () => {
    const repo = newRepo(path.join(tempDir(), "site"));
    const [first] = threeCommits(repo);
    git(repo, ["update-ref", "refs/remotes/origin/HEAD", first]);
    const r = runRefresh(repo);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as Out;
    expect(out.week).toBe(1);
    expect(out.rows).toEqual([{ what: "First change", who: "Test Person", at: AT[0] * 1000 }]);
  });

  it("fails on a repo with no commit", () => {
    const repo = newRepo(path.join(tempDir(), "site"));
    expect(runRefresh(repo).status).not.toBe(0);
  });

  it("works on a detached HEAD", () => {
    const repo = newRepo(path.join(tempDir(), "site"));
    threeCommits(repo);
    git(repo, ["checkout", "-q", "--detach"]);
    expectThree(runRefresh(repo));
  });

  it("works in a folder with a space and a single quote", () => {
    const repo = newRepo(path.join(tempDir(), "it's here"));
    threeCommits(repo);
    expectThree(runRefresh(repo));
  });

  // Each awk on this machine, through an `awk` wrapper first in PATH; the wrapper marks that it ran.
  const where = (tool: string): string | null => {
    const r = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  };
  const awks: { name: string; bin: string | null; args: string }[] = [
    { name: "the default awk", bin: where("awk"), args: "" },
    { name: "mawk", bin: where("mawk"), args: "" },
    { name: "gawk", bin: where("gawk"), args: "" },
    { name: "busybox awk", bin: where("busybox"), args: " awk" },
  ];
  for (const a of awks) {
    it.skipIf(a.bin === null)(`runs with ${a.name}`, () => {
      const bin = tempDir();
      const mark = path.join(bin, "ran");
      fs.writeFileSync(path.join(bin, "awk"), `#!/bin/sh\n: > '${mark}'\nexec '${a.bin}'${a.args} "$@"\n`, { mode: 0o755 });
      const repo = newRepo(path.join(tempDir(), "site"));
      threeCommits(repo);
      expectThree(runRefresh(repo, bin));
      expect(fs.existsSync(mark)).toBe(true);
    });
  }
});

describe("the numbers of the ask are the numbers of the recipe", () => {
  it("7 days and 8 rows, from one place: the ask, the label of the number and the script", () => {
    expect([MISSION_DAYS, MISSION_ROWS]).toEqual([7, 8]);
    const files = recipeFiles({ repoPath: "/home/u/workspace/site", repoName: "site" })!;
    expect(missionAsk("site")).toContain(`the last ${MISSION_DAYS} days`);
    expect(missionAsk("site")).toContain(`the last ${MISSION_ROWS} changes`);
    expect(JSON.parse(files.parts).parts[0].items[0].label).toBe(`Changes, last ${MISSION_DAYS} days`);
    expect(files.refresh).toContain(`--since='${MISSION_DAYS} days ago'`);
    expect(files.refresh).toContain(`log -n ${MISSION_ROWS} `);
  });

  it("the script gives at most 8 rows, the newest first", () => {
    const repo = newRepo(path.join(tempDir(), "site"));
    for (let i = 0; i < 10; i++) commit(repo, `Change ${i}`, "Test Person", AT[0] + i * 100);
    const r = runRefresh(repo);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as Out;
    expect(out.week).toBe(10);
    expect(out.rows.map((x) => x.what)).toEqual([9, 8, 7, 6, 5, 4, 3, 2].map((i) => `Change ${i}`));
  });

  it("the ask is one sentence on one line, with the repo name", () => {
    const ask = missionAsk("my-shop");
    expect(ask).toContain(" for my-shop: ");
    expect(ask).not.toContain("\n");
    expect(ask.match(/[.!?]/g)).toEqual(["."]);
    expect(ask.endsWith(".")).toBe(true);
  });
});

describe("missionText", () => {
  const o = { repoPath: "/home/u/workspace/site", repoName: "site" };

  it("starts with the ask, then a blank line", () => {
    expect(missionAsk("site")).toBe("Make me a page for site: the number of changes in the last 7 days and a table of the last 8 changes.");
    expect(missionText(o)!.startsWith(`${missionAsk("site")}\n\n`)).toBe(true);
  });

  it("says that the page is a console page, then gives it to ONE worker", () => {
    expect(missionText(o)!.split("\n")[2]).toBe(
      'This is a console page (a live view for the sidebar). Spawn ONE worker with the title "Last changes page" and give it the text below as its prompt, with no change. Do not make the page yourself.');
  });

  it("holds the widget name, the three files and the pin ticket", () => {
    const text = missionText(o)!;
    const files = recipeFiles(o)!;
    expect(MISSION_WIDGET).toBe("last-changes");
    expect(text).toContain(MISSION_WIDGET);
    expect(text).toContain(files.meta);
    expect(text).toContain(files.parts);
    expect(text).toContain(files.refresh);
    expect(text).toContain('{"kind":"question","title":"Pin your first page?","body":"The last changes in site.","pin":{"widget":"last-changes"}}');
  });

  it("gives the steps to ONE worker, with no branch and no pull request", () => {
    const text = missionText(o)!;
    expect(text).toContain("ONE worker");
    expect(text).toContain("chmod +x refresh");
    expect(text).toContain("./refresh > data.json");
    expect(text).toContain("widget check last-changes");
    expect(text).toContain("queue add");
    expect(text).toContain("no branch and no pull request");
    expect(text).toContain("your file tool");
    expect(text).toContain("your instructions name it");
    expect(text).not.toMatch(/helper/i);
    expect(text.length).toBeLessThan(3000);
  });

  it("fences a file with more backticks than the file holds", () => {
    const text = missionText({ repoPath: "/srv/a```b", repoName: "site" })!;
    expect(text).toContain("````\n#!/bin/sh\n");
  });
});
