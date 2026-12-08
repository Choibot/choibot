// scripts/release/build.test.ts — the version that build.sh gives a commit (--print-version: no
// build, no download): the first-parent count, or a public tree's release-source.json, and the
// refusals of the format (release-format.md section 2). A small git repo of its own for each case.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARCHES, ROOT_PARTS, WORK_PREFIX, tarName } from "./release.mjs";

const BUILD = join(process.cwd(), "scripts", "release", "build.sh");
const SRC_A = "a".repeat(40), SRC_B = "b".repeat(40), SRC_C = "c".repeat(40);
const source = (version: number, commit: string) => `${JSON.stringify({ v: 1, version, commit })}\n`;
// B1: the line of a build with no Mac window program (at its start and again at its end). The
// tests of the other warnings count them without it.
const B1 = "warning: the archive has no Mac window program (no --mac-window): on a Mac, ChoiBot opens in the browser";
const warnings = (all: string) => all.split("\n").filter((l) => l.startsWith("warning:") && l !== B1);

// This tree holds release-source.json (the export writes it): its releases keep the number of
// their source commit.
describe("this tree", () => {
  it("holds release-source.json of the format, and build.sh --print-version gives its number", () => {
    const text = readFileSync(join(process.cwd(), "release-source.json"), "utf8");
    expect(text).toMatch(/^\{"v":1,"version":[1-9][0-9]*,"commit":"[0-9a-f]{40}"\}\n$/);
    const { version } = JSON.parse(text) as { version: number };
    // A clone of this checkout, with its HEAD as its origin/main (a new repo has no remote).
    const dir = mkdtempSync(join(tmpdir(), "release-tree-"));
    try {
      const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8" };
      const clone = join(dir, "r");
      execFileSync("git", ["clone", "-q", "--no-hardlinks", process.cwd(), clone], { env });
      const head = execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], { encoding: "utf8", env }).trim();
      execFileSync("git", ["-C", clone, "update-ref", "refs/remotes/origin/main", head], { env });
      expect(execFileSync("git", ["-C", clone, "show", `${head}:release-source.json`], { encoding: "utf8", env })).toBe(text);
      const r = spawnSync("bash", [BUILD, "--repo", clone, "--ref", head, "--print-version"], { encoding: "utf8", env });
      expect([r.status, r.stdout]).toEqual([0, `${version} ${head}\n`]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// /etc/os-release sets NAME and VERSION: sourced in the builder's own shell, it replaced the
// release's number and the tar's name (release 845 stopped on it). It is read in a subshell only.
describe("build.sh and /etc/os-release", () => {
  it("never sources /etc/os-release into its own shell", () => {
    const lines = readFileSync(BUILD, "utf8").split("\n").filter((l) => /(^|[;&|]\s*)(\.|source)\s+\/etc\/os-release/.test(l) && !/\$\(\s*\.\s+\/etc\/os-release/.test(l));
    expect(lines, "build.sh sources /etc/os-release in its own shell: read it in a subshell, $( . /etc/os-release && … )").toEqual([]);
  });
});

// The shims of pnpm set no NODE_PATH, and the clean step and the check run in this order (release.mjs
// has the rules; its tests have the cases). try.sh runs the same check on the extracted tar.
describe("build.sh: no work folder in the tar, no NODE_PATH in a shim", () => {
  const text = readFileSync(BUILD, "utf8");
  const at = (t: string, s: string) => {
    const k = t.indexOf(s);
    expect(k, `not found: ${s}`).toBeGreaterThan(-1);
    return k;
  };
  it("makes its work folder with the template that the check of try.sh knows (WORK_PREFIX and 8 X)", () => {
    expect(text).toContain(`WORK=$(mktemp -d "\${TMPDIR:-/tmp}/${WORK_PREFIX}XXXXXXXX")`);
  });
  it("writes extend-node-path=false into the build's own .npmrc, before pnpm install", () => {
    const npmrc = text.split("\n").find((l) => l.includes('> "$WORK/home/.npmrc"'));
    expect(npmrc).toContain("\\nextend-node-path=false\\n");
    expect(at(text, '> "$WORK/home/.npmrc"')).toBeLessThan(at(text, "pnpm install --frozen-lockfile >"));
  });
  it("cleans the stage after pnpm prune; checks it after the entry rules and before the tar", () => {
    const prune = at(text, "pnpm prune --prod >");
    const clean = at(text, '"$HERE/release.mjs" clean "$STAGE"');
    const check = at(text, '"$HERE/release.mjs" check "$STAGE"');
    const none = at(text, '"$HERE/release.mjs" no-build-path "$STAGE" "$WORK"');
    const tar = at(text, 'step "the tar');
    expect(prune < clean && clean < check && check < none && none < tar).toBe(true);
  });
  it("try.sh checks the extracted tar before it starts the console", () => {
    const t = readFileSync(join(dirname(BUILD), "try.sh"), "utf8");
    const extract = at(t, 'tar -xzf "$REL/$FILE" -C "$ROOT/rel"');
    const none = at(t, '"$HERE/release.mjs" no-build-path "$ROOT/rel" || die');
    const start = at(t, "exec setsid");
    expect(extract < none && none < start).toBe(true);
  });
});

describe("build.sh --print-version", () => {
  let repo: string;
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8" };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env }).trim();
  // One commit with these files; returns its id.
  const commit = (files: Record<string, string>, msg = "c") => {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(join(repo, p, ".."), { recursive: true });
      writeFileSync(join(repo, p), text);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const main = () => git("update-ref", "refs/remotes/origin/main", "HEAD");
  const print = (ref: string, ...more: string[]) => spawnSync("bash", [BUILD, "--repo", repo, "--ref", ref, "--print-version", ...more], { encoding: "utf8", env });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "release-version-"));
    git("init", "-q");
    commit({ "server/buildid.mjs": "// stand-in\n", "package.json": "{}\n" }, "one");
  });
  afterEach(() => { rmSync(repo, { recursive: true, force: true }); });

  it("gives the first-parent count with no release-source.json (the private repo)", () => {
    commit({ "a.txt": "1" });
    const head = commit({ "a.txt": "2" });
    main();
    const r = print("HEAD");
    expect([r.status, r.stdout]).toEqual([0, `3 ${head}\n`]);
  });

  it("gives a public tree's version from its file, export after export", () => {
    const first = commit({ "release-source.json": source(840, SRC_A) }, "export 840");
    const second = commit({ "release-source.json": source(842, SRC_B), "a.txt": "new" }, "export 842");
    main();
    expect(print(first).stdout).toBe(`840 ${first}\n`);
    expect(print(second).stdout).toBe(`842 ${second}\n`);
  });

  it("refuses a public commit that is not an export: the same file as its first parent", () => {
    commit({ "release-source.json": source(842, SRC_B) }, "export 842");
    const readme = commit({ "README.md": "a fix in the public repo" }, "readme");
    main();
    const r = print(readme);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the first parent holds the same release-source.json: this commit is not an export (no new source)");
    expect(r.stdout).toBe("");
  });

  it("refuses a number that does not go up, and a file of another form", () => {
    commit({ "release-source.json": source(842, SRC_B) }, "export 842");
    const lower = commit({ "release-source.json": source(841, SRC_C) }, "export 841");
    main();
    expect(print(lower).stderr).toContain("version 841 is not greater than 842 of the first parent");
    for (const bad of [
      `${JSON.stringify({ v: 1, version: 843, commit: SRC_C, extra: 1 })}\n`,
      `${JSON.stringify({ v: 1, version: "843", commit: SRC_C })}\n`,
      `${JSON.stringify({ v: 2, version: 843, commit: SRC_C })}\n`,
      `${JSON.stringify({ v: 1, version: 843, commit: "abc1234" })}\n`,
      JSON.stringify({ v: 1, version: 843, commit: SRC_C }),
      `${JSON.stringify({ v: 1, version: 843, commit: SRC_C })}\n\n`,
    ]) {
      const c = commit({ "release-source.json": bad }, "bad");
      main();
      const r = print(c);
      expect([bad, r.status]).toEqual([bad, 1]);
      expect(r.stderr).toContain("release-source.json of");
    }
  });

  it("still refuses a commit off origin/main's first-parent line, and names a proof", () => {
    main();
    const off = commit({ "release-source.json": source(850, SRC_A) }, "not merged");
    expect(print(off).stderr).toContain("is not on the first-parent line of origin/main");
    const r = print(off, "--unmerged");
    expect([r.status, r.stdout]).toEqual([0, `850 ${off}\n`]);
  });
});

// A published release (--expires-days): its end, its notes for a person and their scan are checked
// before anything is built (the commit is looked at only after them).
describe("build.sh: a published release, checked before the build", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "release-publish-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8" };
  const build = (...args: string[]) => {
    const r = spawnSync("bash", [BUILD, "--ref", "no-such-commit-here", "--out", join(dir, "out"), ...args], { encoding: "utf8", env });
    return { code: r.status, err: r.stderr.trim().split("\n").at(-1) ?? "", out: r.stdout, all: r.stderr };
  };
  const notes = (text: string) => { writeFileSync(join(dir, "notes.txt"), text); return join(dir, "notes.txt"); };
  // The scan tool: its "scan-text" names a finding (exit 1) or passes (exit 0).
  const tool = (finding: boolean) => {
    const f = join(dir, finding ? "finds.mjs" : "passes.mjs");
    writeFileSync(f, finding ? 'console.log("release-notes.txt:1  private word"); process.exit(1);\n' : 'if (process.argv[2] !== "scan-text" || process.argv[3] !== "--file") process.exit(9); console.log("passes");\n');
    return f;
  };
  const PAST = /no-such-commit-here is not a commit/;

  it("--expires-days needs --notes-file and --scan, a commit of main, and a whole number from 1 to 400", () => {
    expect(build("--expires-days", "90").err).toBe("✖ a published release (--expires-days) needs --notes-file: it never carries raw commit subjects");
    expect(build("--expires-days", "90", "--notes-file", notes("One line.\n")).err).toBe("✖ a published release (--expires-days) needs --scan <the export tool>: its notes must pass the public tree's checks");
    expect(build("--expires-days", "90", "--notes-file", notes("One line.\n"), "--scan", tool(false), "--unmerged").err).toBe("✖ a published release is a commit of main: not with --unmerged");
    for (const n of ["0", "401", "90d"]) expect(build("--expires-days", n, "--notes-file", notes("One line.\n"), "--scan", tool(false)).err).toBe("✖ --expires-days is not a whole number from 1 to 400");
  });

  it("the notes: refused with the line that says why; a private word found by the scan stops the build", () => {
    expect(build("--notes-file", notes("feat(update): the button\n")).err).toBe('✖ the notes are refused (the line above says why)');
    expect(spawnSync("bash", [BUILD, "--ref", "x", "--out", join(dir, "o"), "--notes-file", notes("feat(update): the button\n")], { encoding: "utf8", env }).stderr).toContain('notes line 1 is a commit subject ("feat(…): …"): write it for a person');
    const r = build("--expires-days", "90", "--notes-file", notes("One line.\n"), "--scan", tool(true));
    expect(r.err).toBe("✖ the notes fail the public tree's checks (above): change them");
    expect(r.out).toContain("release-notes.txt:1  private word");
    expect(build("--notes-file", notes("One.\n"), "--notes-from", "HEAD").err).toBe("✖ give --notes-file or --notes-from, not both");
  });

  it("good notes and a passing scan go on to the build (here: the commit is looked at next); notes with no scan say so", () => {
    expect(build("--expires-days", "90", "--notes-file", notes("ChoiBot updates itself now.\n"), "--scan", tool(false)).err).toMatch(PAST);
    const local = build("--notes-file", notes("A local proof.\n"));
    expect(local.err).toMatch(PAST);
    expect(local.out).toContain("the notes are not scanned (no --scan): a local release only");
  });

  it("a published release without --updater-from: one warning line, not a refusal; none with it, none for a local release", () => {
    const published = ["--expires-days", "90", "--notes-file", notes("One line.\n"), "--scan", tool(false)];
    const r = build(...published);
    expect(r.err).toMatch(PAST);
    expect(warnings(r.all)).toEqual(["warning: a published release without --updater-from: index-v2.json has no updater field, so no server updates its updater"]);
    // With the updater flags the warning is not given (here the bad commit id stops it next).
    const w = build(...published, "--updater-from", dir, "--updater-commit", "x");
    expect(w.err).toBe("✖ --updater-commit is not a full commit id (40 lowercase hex)");
    expect(warnings(w.all)).toEqual([]);
    expect(warnings(build("--notes-file", notes("A local proof.\n")).all)).toEqual([]);
  });

  it("the same warning is the last line of a build (no test here reaches the end of a build: the script's text is read)", () => {
    const lines = readFileSync(BUILD, "utf8").trimEnd().split("\n");
    expect(lines.at(-1)).toBe(`[ -z "$UPDATER_WARNING" ] || printf '%s\\n' "$UPDATER_WARNING" >&2`);
  });
});

// The index v2 flags and the updater file: every refusal comes before any download (the commit
// is not even looked at). A small git repo of its own stands for the second checkout.
describe("build.sh: index v2 flags, checked before the build", () => {
  let dir: string, other: string, good: string;
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8" };
  const git = (...args: string[]) => execFileSync("git", ["-C", other, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env }).trim();
  const build = (...args: string[]) => {
    const r = spawnSync("bash", [BUILD, "--ref", "no-such-commit-here", "--out", join(dir, "out"), ...args], { encoding: "utf8", env });
    return { code: r.status, err: r.stderr.trim().split("\n").at(-1) ?? "", all: r.stderr, out: r.stdout };
  };
  const PAST = /no-such-commit-here is not a commit/;
  const signers = (text: string) => { writeFileSync(join(dir, "signers.txt"), text); return join(dir, "signers.txt"); };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-v2-"));
    other = join(dir, "other");
    mkdirSync(other);
    git("init", "-q");
    mkdirSync(join(other, "image", "update"), { recursive: true });
    writeFileSync(join(other, "image", "update", "choibot-update"), "#!/usr/bin/env python3\nprint(1)\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    good = git("rev-parse", "HEAD");
    // The second checkout's main, as a fetch leaves it.
    git("update-ref", "refs/remotes/origin/main", good);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("the two updater flags come together; a bad value names its flag", () => {
    expect(build("--updater-commit", good).err).toBe("✖ --updater-commit needs --updater-from <checkout>");
    expect(build("--updater-from", other).err).toBe("✖ --updater-from needs --updater-commit <40 hex>");
    expect(build("--root-floor", "x").err).toBe("✖ --root-floor is not a whole number (0 or more)");
    expect(build("--root-floor", "-1").err).toBe("✖ --root-floor is not a whole number (0 or more)");
    expect(build("--revoke", "3,x").err).toContain("--revoke: 'x' is not a release number");
    expect(build("--revoke", "0").err).toContain("--revoke: '0' is not a release number");
    expect(build("--revoke", "").err).toContain("--revoke holds no release number");
    expect(build("--revoke", "3,,4").err).toContain("or an empty item");
    expect(build("--revoke", "3,").err).toContain("or an empty item");
    expect(build("--revoke", "5,4").err).toContain("the numbers must rise");
    expect(build("--revoke", "3,3").err).toContain("the numbers must rise");
  });

  it("the updater commit must be 40 lowercase hex and hold the updater file", () => {
    for (const c of [good.slice(0, 12), good.toUpperCase(), "HEAD", `${good}0`]) expect(build("--updater-from", other, "--updater-commit", c).err).toBe("✖ --updater-commit is not a full commit id (40 lowercase hex)");
    writeFileSync(join(other, "x.txt"), "x");
    git("add", "-A");
    git("commit", "-q", "-m", "none");
    git("rm", "-q", "-r", "image");
    git("commit", "-q", "-m", "without");
    const bare = git("rev-parse", "HEAD");
    expect(build("--updater-from", other, "--updater-commit", bare).err).toContain("has no image/update/choibot-update");
    expect(build("--updater-from", join(dir, "no-such-checkout"), "--updater-commit", good).err).toContain("is not a commit of");
  });

  it("an annotated tag id is refused, with its own message: the index pins a commit", () => {
    git("tag", "-a", "v1", "-m", "v1", good);
    const tag = git("rev-parse", "v1");
    expect(tag).toMatch(/^[0-9a-f]{40}$/);
    expect(tag).not.toBe(good);
    expect(build("--updater-from", other, "--updater-commit", tag).err).toBe(`✖ --updater-commit ${tag.slice(0, 12)} is a tag of ${other}, not a commit: give the commit id (git rev-parse <tag>^{commit})`);
    expect(build("--updater-from", other, "--updater-commit", tag, "--unmerged").err).toContain("is a tag of");
  });

  it("the updater commit must be on origin/main of its checkout; --unmerged skips only that check; the main id is printed", () => {
    // A commit of a branch that is not merged: the file is there, the commit is not on main.
    writeFileSync(join(other, "image", "update", "choibot-update"), "#!/usr/bin/env python3\nprint(2)\n");
    git("commit", "-q", "-a", "-m", "a branch");
    const side = git("rev-parse", "HEAD");
    const r = build("--updater-from", other, "--updater-commit", side);
    expect(r.err).toBe(`✖ --updater-commit ${side.slice(0, 12)} is not on origin/main of ${other} (${good.slice(0, 12)}): fetch, or merge it`);
    const proof = build("--updater-from", other, "--updater-commit", side, "--unmerged");
    expect(proof.err).toMatch(PAST);
    expect(proof.out).toContain(`the updater commit ${side.slice(0, 12)} is NOT on origin/main of ${other} (${good.slice(0, 12)}): a proof build (--unmerged)`);
    // On main: one line names the main id that was used.
    const ok = build("--updater-from", other, "--updater-commit", good);
    expect(ok.err).toMatch(PAST);
    expect(ok.out.split("\n").filter((l) => l.includes("origin/main of"))).toEqual([`  the updater commit ${good.slice(0, 12)} is on origin/main of ${other} (${good.slice(0, 12)})`]);
    // After a fetch that brings the branch in, the same commit passes.
    git("update-ref", "refs/remotes/origin/main", side);
    expect(build("--updater-from", other, "--updater-commit", side).err).toMatch(PAST);
  });

  it("a later commit on main that changes the updater: the list and a warning, not a refusal; --unmerged skips it", () => {
    const WARNING = `warning: origin/main of ${other} has later commits that change the updater (listed above); give the newest, or agree on the older one`;
    writeFileSync(join(other, "image", "update", "choibot-update"), "#!/usr/bin/env python3\nprint(3)\n");
    git("commit", "-q", "-a", "-m", "a later updater");
    const later = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", later);
    const r = build("--updater-from", other, "--updater-commit", good);
    expect(r.err).toMatch(PAST);
    expect(r.out).toContain(`  later commits on origin/main that change image/update/choibot-update (after ${good.slice(0, 12)}):\n    ${git("log", "-1", "--format=%h", later)} a later updater\n`);
    expect(warnings(r.all)).toEqual([WARNING]);
    // The commit given is the newest: no list, no warning.
    const newest = build("--updater-from", other, "--updater-commit", later);
    expect(newest.out).toContain("  no later commit on origin/main changes image/update/choibot-update\n");
    expect(warnings(newest.all)).toEqual([]);
    const proof = build("--updater-from", other, "--updater-commit", good, "--unmerged");
    expect(proof.err).toMatch(PAST);
    expect(proof.out).not.toContain("later commit");
    expect(warnings(proof.all)).toEqual([]);
  });

  it("a later commit on main that changes another file only: no warning", () => {
    writeFileSync(join(other, "README.md"), "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "another file");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const r = build("--updater-from", other, "--updater-commit", good);
    expect(r.err).toMatch(PAST);
    expect(r.out).toContain("  no later commit on origin/main changes image/update/choibot-update\n");
    expect(warnings(r.all)).toEqual([]);
  });

  it("the later-updater warning is also a last line of the build, after a warning given before it", () => {
    // The block of the script and its last line, run alone (no test here reaches the end of a build).
    const text = readFileSync(BUILD, "utf8");
    const a = text.indexOf("    # A later updater on main is named");
    const b = text.indexOf("\n    fi\n", a) + 8;
    expect(a).toBeGreaterThan(0);
    writeFileSync(join(other, "image", "update", "choibot-update"), "later\n");
    git("commit", "-q", "-a", "-m", "a later updater");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const last = text.trimEnd().split("\n").at(-1);
    const script = `set -euo pipefail\nsay() { :; }\ndie() { echo "$*" >&2; exit 1; }\nUPDATER_WARNING="warning: one before"\n${text.slice(a, b)}echo "the build"\n${last}\n`;
    writeFileSync(join(dir, "run.sh"), script);
    const at = (main: string) => spawnSync("bash", [join(dir, "run.sh")], { encoding: "utf8", env: { ...env, UNMERGED: "0", UPDATER_FROM: other, UPDATER_COMMIT: good, UPD_MAIN: main } });
    const r = at(git("rev-parse", "HEAD"));
    const WARNING = `warning: origin/main of ${other} has later commits that change the updater (listed above); give the newest, or agree on the older one`;
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("the build\n");
    expect(r.stderr).toBe(`${WARNING}\nwarning: one before\n${WARNING}\n`);
    // The list is of the main that the ancestor check read (UPD_MAIN), not of a later fetch.
    expect(at(good).stderr).toBe("warning: one before\n");
  });

  it("a checkout with no origin/main is refused, also with --unmerged", () => {
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect(build("--updater-from", other, "--updater-commit", good).err).toBe(`✖ ${other} has no origin/main: fetch it first (the updater commit must be on its main)`);
    expect(build("--updater-from", other, "--updater-commit", good, "--unmerged").err).toBe(`✖ ${other} has no origin/main: fetch it first (the updater commit must be on its main)`);
  });

  it("--trust: a signers file that breaks a rule is refused with the parser's reason, before the build", () => {
    expect(build("--trust", join(dir, "none.txt")).err).toContain("is not a file");
    const r = build("--trust", signers("# seq=1\n"));
    expect(r.err).toBe("✖ the signers file is refused (the line above says why)");
    expect(r.all).toContain('the signers file has no "# min-signatures=<M>" line');
  });

  it("--trust: the signers file of this tree passes the early check; another good signers file is refused (not byte-equal)", () => {
    const blob = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 7)]).toString("base64");
    const f = signers(`# seq=1\n# min-signatures=1\nk1@choibot namespaces="choibot-release" ssh-ed25519 ${blob}\n`);
    expect(build("--trust", f).err).toBe("✖ the --trust file is not byte-equal to deploy/local/release-signers of this tree");
    expect(build("--trust", join(process.cwd(), "deploy", "local", "release-signers")).err).toMatch(PAST);
  });

  it("the updater path must be a plain file of a commit: a folder, or a tree id, is refused", () => {
    git("rm", "-q", "image/update/choibot-update");
    mkdirSync(join(other, "image", "update", "choibot-update"), { recursive: true });
    writeFileSync(join(other, "image", "update", "choibot-update", "f"), "x");
    git("add", "-A");
    git("commit", "-q", "-m", "now a folder");
    const folder = git("rev-parse", "HEAD");
    expect(build("--updater-from", other, "--updater-commit", folder).err).toContain("as a plain file");
    const tree = git("rev-parse", "HEAD^{tree}");
    expect(build("--updater-from", other, "--updater-commit", tree).err).toContain("is not a commit of");
  });

  it("--revoke with a line break is refused", () => {
    expect(build("--revoke", "3\n2").err).toBe("✖ --revoke holds a line break");
  });

  it("good flags go on to the build (here: the commit is looked at next)", () => {
    expect(build("--updater-from", other, "--updater-commit", good, "--root-floor", "4", "--revoke", "3,5,9").err).toMatch(PAST);
    expect(build().err).toMatch(PAST);
  });

  it("--security has no value; it goes to index-v2 only, and only when given", () => {
    expect(build("--security").err).toMatch(PAST);
    expect(build("--security", "true").err).toContain("unknown argument: true");
    // No test here reaches the end of a build: the lines of its step run with a stand-in for release.mjs.
    const text = readFileSync(BUILD, "utf8");
    const from = text.indexOf('step "$INDEX"');
    const to = text.indexOf("# No half release:");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const stage = join(dir, "stage");
    mkdirSync(join(stage, "node", "bin"), { recursive: true });
    writeFileSync(join(stage, "node", "bin", "node"), '#!/bin/sh\nshift\necho "$@"\n', { mode: 0o755 });
    const calls = (security: string) => execFileSync("bash", ["-c", `set -euo pipefail; step() { :; }; HERE=h REL=r FACTS=f STAGE=$1 INDEX=index.json INDEX_V2=index-v2.json ROOT_FLOOR=4 REVOKE=3 UPDATER_COMMIT= TRUST= ${security}\n${text.slice(from, to)}`, "x", stage], { encoding: "utf8", env }).trim().split("\n");
    expect(text).toMatch(/^UPDATER_FROM=.* SECURITY=0$/m);
    expect(calls("SECURITY=0")).toEqual([`index r f ${stage}`, `index-v2 r f ${stage} --root-floor 4 --revoke 3`]);
    expect(calls("SECURITY=1")).toEqual([`index r f ${stage}`, `index-v2 r f ${stage} --root-floor 4 --revoke 3 --security`]);
  });

  it("the updater step ends with a regular file of mode 0755 whatever the umask, and the later chmod keeps it", () => {
    const text = readFileSync(BUILD, "utf8");
    const a = text.indexOf('if [ -n "$UPDATER_COMMIT" ]; then\n  step "the updater');
    const b = text.indexOf("chmod -R u+rwX,go+rX,go-w,ug-s,-t");
    const fi = text.indexOf("\nfi\n", a) + 4;
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    // A later commit changes the file: the pinned commit's content must be the one written.
    writeFileSync(join(other, "image", "update", "choibot-update"), "later version\n");
    git("commit", "-q", "-a", "-m", "later");
    const script = `set -euo pipefail\nstep() { :; }\ndie() { echo "$*" >&2; exit 1; }\numask 077\n${text.slice(a, fi)}${text.slice(b, text.indexOf("\n", b))}\n`;
    const stage = join(dir, "stage");
    mkdirSync(join(stage, "app"), { recursive: true });
    writeFileSync(join(dir, "run.sh"), script);
    const r = spawnSync("bash", [join(dir, "run.sh")], { encoding: "utf8", env: { ...env, STAGE: stage, UPDATER_FROM: other, UPDATER_COMMIT: good } });
    expect(r.stderr).toBe("");
    const f = join(stage, "app", "deploy", "choibot-update");
    expect(readFileSync(f, "utf8")).not.toContain("later");
    expect(statSync(f).isFile()).toBe(true);
    expect(statSync(f).mode & 0o7777).toBe(0o755);
    expect(readFileSync(f, "utf8")).toContain("print(1)");
  });
});

// The checks that need the console commit (its version, its tree): still before any download.
describe("build.sh: index v2 bounds and the console tree, checked before the build", () => {
  let repo: string, out: string;
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8" };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(join(repo, p, ".."), { recursive: true }); writeFileSync(join(repo, p), text); }
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    return git("rev-parse", "HEAD");
  };
  const build = (ref: string, ...args: string[]) => {
    const r = spawnSync("bash", [BUILD, "--repo", repo, "--ref", ref, "--out", out, ...args], { encoding: "utf8", env });
    return r.stderr.trim().split("\n").at(-1) ?? "";
  };
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "release-v2b-"));
    out = join(repo, "..", `${repo.split("/").at(-1)}-out`);
    git("init", "-q");
  });
  afterEach(() => { rmSync(repo, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });

  it("a console tree that already has deploy/choibot-update is refused", () => {
    const c = commit({ "server/buildid.mjs": "x\n", "deploy/choibot-update": "x\n" });
    expect(build(c)).toContain("already has deploy/choibot-update");
  });

  it("rootFloor above the version, a revoked number from the version up, and more than 64 numbers are refused", () => {
    const c = commit({ "server/buildid.mjs": "x\n" }); // version 1
    expect(build(c, "--root-floor", "2")).toBe("✖ --root-floor 2 is above the version 1");
    expect(build(c, "--revoke", "1")).toBe("✖ --revoke: 1 is not below the version 1");
    const many = Array.from({ length: 65 }, (_, i) => i + 1).join(",");
    expect(build(c, "--revoke", many)).toBe("✖ --revoke holds 65 numbers (at most 64)");
  });
});

// No Python byte code in node/ or gh/ (a signer compares each byte with a published file). No test
// here reaches that point of a build: the check is one function of the script, read from its text
// and run alone; the env and the order of the calls are read from the text.
describe("build.sh: no Python byte code in node/ or gh/", () => {
  const text = readFileSync(BUILD, "utf8");
  let dir: string, stage: string;
  const fn = () => {
    const a = text.indexOf("no_bytecode() {");
    expect(a).toBeGreaterThan(0);
    return text.slice(a, text.indexOf("\n}\n", a) + 3);
  };
  const check = () => {
    const script = `set -euo pipefail\ndie() { printf '✖ %s\\n' "$*" >&2; exit 1; }\n${fn()}no_bytecode "$1/node" "$1/gh"\n`;
    const r = spawnSync("bash", ["-c", script, "bash", stage], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
    return { code: r.status, err: r.stderr };
  };
  const put = (p: string) => { mkdirSync(join(stage, p, ".."), { recursive: true }); writeFileSync(join(stage, p), "x"); };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-bytecode-"));
    stage = join(dir, "stage");
    put("node/bin/node");
    put("node/lib/node_modules/pnpm/dist/node_modules/node-gyp/gyp/pylib/gyp/__init__.py");
    put("node/lib/x.pyc.txt");
    put("gh/bin/gh");
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("node/ and gh/ with .py files only: passes", () => {
    expect(check()).toEqual({ code: 0, err: "" });
  });

  it("a __pycache__ folder (also an empty one) or a .pyc file in node/ or gh/: refused, the first one named, nothing removed", () => {
    const cache = join(stage, "node/lib/node_modules/pnpm/dist/node_modules/node-gyp/gyp/pylib/gyp/__pycache__");
    mkdirSync(cache);
    expect(check()).toEqual({ code: 1, err: `✖ the root copy holds Python byte code: ${cache} (no published file gives its bytes)\n` });
    writeFileSync(join(cache, "__init__.cpython-312.pyc"), "x");
    expect(check().err).toBe(`✖ the root copy holds Python byte code: ${cache} (no published file gives its bytes)\n`);
    expect(existsSync(join(cache, "__init__.cpython-312.pyc"))).toBe(true);
    rmSync(cache, { recursive: true });
    put("gh/share/a.pyc");
    expect(check()).toEqual({ code: 1, err: `✖ the root copy holds Python byte code: ${join(stage, "gh/share/a.pyc")} (no published file gives its bytes)\n` });
  });

  it("the build's env writes no byte code; the check comes after the last step that can run Python and before the tar and the index", () => {
    const b = text.slice(text.indexOf("B=(env -i "), text.indexOf(")\n", text.indexOf("B=(env -i ")));
    expect(b.split(/\s+/)).toContain("PYTHONDONTWRITEBYTECODE=1");
    // Each npm, pnpm and tsx run under the stage has that env (not the step names, comments, refusals).
    const runs = text.split("\n").filter((l) => /\b(npm|pnpm) (install|build|prune)\b|tsx -e/.test(l) && !/^\s*(#|step |\|\|)/.test(l));
    expect(runs.length).toBe(5);
    for (const l of runs) expect(l).toContain('"${B[@]}"');
    const call = text.indexOf('\nno_bytecode "$STAGE/node" "$STAGE/gh"\n');
    expect(text.split("\n").filter((l) => /^no_bytecode /.test(l))).toEqual(['no_bytecode "$STAGE/node" "$STAGE/gh"']);
    expect(call).toBeGreaterThan(text.indexOf("pnpm prune --prod >"));
    expect(call).toBeGreaterThan(text.indexOf("tsx -e"));
    expect(call).toBeGreaterThan(text.indexOf('release.mjs" check "$STAGE"'));
    expect(call).toBeLessThan(text.indexOf('step "the tar ($NAME)"'));
    expect(call).toBeLessThan(text.indexOf('release.mjs" index-v2 "$REL" "$FACTS" "$STAGE"'));
  });
});

// No half release: the tar, index.json and index-v2.json are made in the work folder and go into
// --out together, after index-v2.json passed. No test here reaches the end of a build: the move
// is one function of the script, read from its text and run alone; the order of the calls is
// read from the text.
describe("build.sh: the three files of a release go into --out together, or none", () => {
  const text = readFileSync(BUILD, "utf8");
  const NAME = "choibot-840-33c531a11111-linux-x64.tar.gz";
  const THREE = [NAME, "index.json", "index-v2.json"];
  const ARM = ["choibot-840-33c531a11111-linux-arm64.tar.gz", "index-arm64.json", "index-v2-arm64.json"];
  let dir: string, from: string, out: string;
  const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
  const fn = () => {
    const a = text.indexOf("publish_release() {");
    expect(a).toBeGreaterThan(0);
    return text.slice(a, text.indexOf("\n}\n", a) + 3);
  };
  const publish = (path = env.PATH, three = THREE) => {
    const script = `set -euo pipefail\ndie() { printf '✖ %s\\n' "$*" >&2; exit 1; }\nINDEX=$4 INDEX_V2=$5\n${fn()}publish_release "$1" "$2" "$3"\n`;
    const r = spawnSync("bash", ["-c", script, "bash", from, out, ...three], { encoding: "utf8", env: { ...env, PATH: path } });
    return { code: r.status, err: r.stderr.trim().split("\n").at(-1) ?? "" };
  };
  const ls = (d: string) => readdirSync(d).sort();
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    from = join(dir, "work", "release");
    out = join(dir, "out");
    mkdirSync(from, { recursive: true });
    mkdirSync(out);
    for (const f of THREE) writeFileSync(join(from, f), `bytes of ${f}`);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("all three are there: all three move, with their bytes", () => {
    expect(publish()).toEqual({ code: 0, err: "" });
    expect(ls(out)).toEqual([...THREE].sort());
    for (const f of THREE) expect(readFileSync(join(out, f), "utf8")).toBe(`bytes of ${f}`);
    expect(ls(from)).toEqual([]);
  });

  it("the three of aarch64 move with their own names; one missing: --out gets none", () => {
    for (const f of ARM) writeFileSync(join(from, f), `bytes of ${f}`);
    rmSync(join(from, "index-v2-arm64.json"));
    expect(publish(env.PATH, ARM)).toEqual({ code: 1, err: "✖ the release has no index-v2-arm64.json: --out gets none of the three" });
    expect(ls(out)).toEqual([]);
    writeFileSync(join(from, "index-v2-arm64.json"), "bytes of index-v2-arm64.json");
    expect(publish(env.PATH, ARM)).toEqual({ code: 0, err: "" });
    expect(ls(out)).toEqual([...ARM].sort());
    for (const f of ARM) expect(readFileSync(join(out, f), "utf8")).toBe(`bytes of ${f}`);
  });

  it("one is missing (index-v2.json failed): --out gets none", () => {
    rmSync(join(from, "index-v2.json"));
    expect(publish()).toEqual({ code: 1, err: "✖ the release has no index-v2.json: --out gets none of the three" });
    expect(ls(out)).toEqual([]);
  });

  it("a move that fails, in either half: what came into --out goes again", () => {
    // The second file cannot take its temp name: the tar's temp file went in first.
    mkdirSync(join(out, ".index.json.part", "x"), { recursive: true });
    expect(publish()).toEqual({ code: 1, err: expect.stringMatching(/✖ the release could not be moved into .*: --out gets none of the three$/) });
    expect(ls(out)).toEqual([".index.json.part"]);
    rmSync(join(out, ".index.json.part"), { recursive: true });
    for (const f of THREE) writeFileSync(join(from, f), `bytes of ${f}`);
    // The last rename fails: the two renamed before it go again.
    mkdirSync(join(out, "index-v2.json", "x"), { recursive: true });
    expect(publish()).toEqual({ code: 1, err: expect.stringMatching(/✖ the release could not be moved into .*: --out gets none of the three$/) });
    expect(ls(out)).toEqual(["index-v2.json"]);
  });

  it("a move that fails after its temp file is there (a copy that stopped half way): that temp file goes too", () => {
    // A fake mv first on PATH: the move of index.json writes half of its temp file, then fails.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "mv"), '#!/bin/sh\nfor last; do :; done\ncase "$last" in */.index.json.part) printf half > "$last"; exit 1;; esac\nexec /usr/bin/mv "$@"\n', { mode: 0o755 });
    expect(publish(`${bin}:${env.PATH}`)).toEqual({ code: 1, err: expect.stringMatching(/✖ the release could not be moved into .*: --out gets none of the three$/) });
    expect(ls(out)).toEqual([]);
  });

  it("the build makes the three in its work folder and moves them after index-v2.json; nothing else writes into --out", () => {
    const work = text.indexOf('WORK=$(mktemp -d');
    const v2 = text.indexOf('release.mjs" index-v2 "$REL" "$FACTS" "$STAGE"');
    const call = text.indexOf('publish_release "$REL" "$OUT" "$NAME"');
    expect(work).toBeGreaterThan(0);
    expect(v2).toBeGreaterThan(work);
    expect(call).toBeGreaterThan(v2);
    expect(text).toContain('gzip -n -6 > "$REL/$NAME.part"');
    expect(text).toContain('release.mjs" index "$REL" "$FACTS" "$STAGE"');
    // From the work folder to the move: no write into --out.
    expect(text.slice(work, call)).not.toMatch(/\$OUT\b/);
    expect(text.split("\n").filter((l) => /^publish_release /.test(l))).toEqual(['publish_release "$REL" "$OUT" "$NAME"']);
  });
});

// The chip of the machine (`uname -m`; here a stand-in first in PATH): its names, its pins and its
// rules. A third chip is refused before anything is looked at.
describe("build.sh: the chip of the machine", () => {
  let dir: string, repo: string, out: string;
  const env = (machine: string) => ({ PATH: `${join(dir, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8", FAKE_MACHINE: machine });
  const build = (machine: string, ...args: string[]) => {
    const r = spawnSync("bash", [BUILD, "--ref", "no-such-commit-here", "--out", join(dir, "out"), ...args], { encoding: "utf8", env: env(machine) });
    return { code: r.status, err: r.stderr.trim().split("\n").at(-1) ?? "", all: r.stderr, out: r.stdout };
  };
  const inRepo = (machine: string, ...args: string[]) => {
    const r = spawnSync("bash", [BUILD, "--repo", repo, "--ref", "HEAD", "--out", out, ...args], { encoding: "utf8", env: env(machine) });
    return { code: r.status, err: r.stderr.trim().split("\n").at(-1) ?? "", all: r.stderr, out: r.stdout };
  };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  const HEX = (c: string) => c.repeat(64);
  const pins = (o: Record<string, string> = {}) => Object.entries({
    NODE_VERSION: "24.22.3", NODE_SHA256_x64: HEX("1"), NODE_SHA256_arm64: HEX("2"), PNPM_VERSION: "10.34.9",
    GH_VERSION: "2.105.0", GH_SHA256_amd64: HEX("3"), GH_SHA256_arm64: HEX("4"), ...o,
  }).map(([k, v]) => `${k}=${v}`).join("\n");
  // One commit of main with this install.sh; returns its id.
  const commit = (install: string) => {
    writeFileSync(join(repo, "install.sh"), `#!/bin/sh\n${install}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    return git("rev-parse", "HEAD");
  };
  const PAST = /no-such-commit-here is not a commit/;
  const FULL = /is not empty$/;
  const file = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-chip-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "uname"), '#!/bin/sh\nif [ "$*" = -m ]; then printf \'%s\\n\' "$FAKE_MACHINE"; exit 0; fi\nexec /usr/bin/uname "$@"\n', { mode: 0o755 });
    repo = join(dir, "repo");
    mkdirSync(join(repo, "server"), { recursive: true });
    writeFileSync(join(repo, "server", "buildid.mjs"), "// stand-in\n");
    writeFileSync(join(repo, "package.json"), "{}\n");
    git("init", "-q");
    // A full --out: the build stops just after the pins, before any download.
    out = join(dir, "full");
    mkdirSync(out);
    writeFileSync(join(out, "x"), "x");
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("a third chip is refused before anything else; --print-version does not look at the chip", () => {
    for (const m of ["riscv64", "armv7l", "i686", "arm64", "amd64", ""]) {
      expect(build(m).err).toBe(`✖ a release is built on x86_64 or aarch64 (this machine: ${m})`);
    }
    expect(build("x86_64").err).toMatch(PAST);
    expect(build("aarch64").err).toMatch(PAST);
    expect(build("riscv64", "--print-version").err).toMatch(PAST);
  });

  it("the case table of build.sh holds the names of release.mjs ARCHES, and no other chip", () => {
    const text = readFileSync(BUILD, "utf8");
    const rows = text.split("\n").filter((l) => /^  [a-z0-9_]+\) TAR_ARCH=/.test(l));
    expect(rows.map((l) => l.trim().split(")")[0])).toEqual(Object.keys(ARCHES));
    for (const l of rows) {
      const arch = l.trim().split(")")[0] as keyof typeof ARCHES;
      expect(l).toContain(` TAR_ARCH=${ARCHES[arch].tar} `);
      expect(l).toContain(` INDEX=${ARCHES[arch].index} `);
      expect(l).toContain(` INDEX_V2=${ARCHES[arch].indexV2} ;;`);
    }
  });

  it("the names and the pins of the chip: aarch64 reads the arm64 pins, x86_64 the x64 pins of before", () => {
    const head = commit(pins());
    const c12 = head.slice(0, 12);
    const arm = inRepo("aarch64");
    expect(arm.err).toMatch(FULL);
    expect(arm.out).toContain(`the chip aarch64: choibot-1-${c12}-linux-arm64.tar.gz, index-arm64.json, index-v2-arm64.json`);
    expect(arm.out).toContain("(NODE_SHA256_arm64, GH_SHA256_arm64)");
    const x = inRepo("x86_64");
    expect(x.err).toMatch(FULL);
    expect(x.out).toContain(`the chip x86_64: choibot-1-${c12}-linux-x64.tar.gz, index.json, index-v2.json`);
    expect(x.out).toContain("(NODE_SHA256_x64, GH_SHA256_amd64)");
    // A bad arm64 pin stops aarch64 only; a bad x64 pin stops x86_64 only.
    for (const bad of ["NODE_SHA256_arm64", "GH_SHA256_arm64"]) {
      commit(pins({ [bad]: "not-hex" }));
      expect(inRepo("aarch64").err).toBe("✖ a SHA-256 pin of install.sh is not 64 hex characters");
      expect(inRepo("x86_64").err).toMatch(FULL);
    }
    for (const bad of ["NODE_SHA256_x64", "GH_SHA256_amd64"]) {
      commit(pins({ [bad]: "not-hex" }));
      expect(inRepo("x86_64").err).toBe("✖ a SHA-256 pin of install.sh is not 64 hex characters");
      expect(inRepo("aarch64").err).toMatch(FULL);
    }
  });

  it("--notes-of: aarch64 only, for a published release, not with --notes-file, --scan or --notes-from", () => {
    const of = file("x86.json", "{}\n");
    const notes = file("notes.txt", "One line.\n");
    const scan = file("scan.mjs", "process.exit(0);\n");
    expect(build("x86_64", "--expires-days", "90", "--notes-of", of).err).toBe("✖ --notes-of is for an aarch64 release (the notes of the x86_64 release of its commit): on x86_64 give --notes-file and --scan");
    expect(build("aarch64", "--notes-of", of).err).toBe("✖ --notes-of is for a published release: give --expires-days too");
    for (const more of [["--notes-file", notes], ["--scan", scan], ["--notes-from", "HEAD"]]) {
      expect(build("aarch64", "--expires-days", "90", "--notes-of", of, ...more).err).toBe("✖ give --notes-of, or --notes-file with --scan: not both (and no --notes-from)");
    }
    expect(build("aarch64", "--expires-days", "90").err).toBe("✖ a published release (--expires-days) needs --notes-file: it never carries raw commit subjects");
    expect(build("aarch64", "--expires-days", "90", "--notes-of", of, "--unmerged").err).toBe("✖ a published release is a commit of main: not with --unmerged");
    // Good flags go on (here: the commit is looked at next); no updater warning on aarch64.
    const r = build("aarch64", "--expires-days", "90", "--notes-of", of);
    expect(r.err).toMatch(PAST);
    expect(warnings(r.all)).toEqual([]);
  });

  it("--trust with --notes-of on aarch64 (the signers text of the x86_64 trust block): checked early as on x86_64", () => {
    const of = file("x86.json", "{}\n");
    const blob = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 7)]).toString("base64");
    const other = file("trust.txt", `# seq=1\n# min-signatures=1\nk1@choibot namespaces="choibot-release" ssh-ed25519 ${blob}\n`);
    expect(build("aarch64", "--expires-days", "90", "--notes-of", of, "--trust", other).err).toBe("✖ the --trust file is not byte-equal to deploy/local/release-signers of this tree");
    const good = join(process.cwd(), "deploy", "local", "release-signers");
    expect(build("aarch64", "--expires-days", "90", "--notes-of", of, "--trust", good).err).toMatch(PAST);
    const bad = build("aarch64", "--expires-days", "90", "--notes-of", of, "--trust", file("bad.txt", "# seq=1\n"));
    expect(bad.err).toBe("✖ the signers file is refused (the line above says why)");
    expect(bad.all).toContain('the signers file has no "# min-signatures=<M>" line');
  });

  it("--notes-of reads the x86_64 index of the same commit and version; another one is refused", () => {
    const head = commit(pins());
    const v2 = (o: Record<string, unknown> = {}) => `${JSON.stringify({
      v: 2, channel: "test", version: 1, commit: head, builtAt: "2026-11-26T19:00:00Z", file: tarName(1, head), size: 1, sha256: HEX("a"), arch: "x86_64", os: "ubuntu-24.04",
      node: "24.22.3", pnpm: "10.34.9", gh: "2.105.0", minFrom: 0, security: false, expires: "2027-01-25T19:00:00Z", claude: null,
      rootParts: ROOT_PARTS.map((p: { path: string; from: string | null }) => ({ path: p.path, sha256: HEX("b"), from: p.from })), revoke: [], hold: false,
      notes: ["The first line.", "The second line."], rootCopy: HEX("c"), rootFloor: 0, rootRevoked: [], ...o,
    }, null, 2)}\n`;
    const good = inRepo("aarch64", "--expires-days", "60", "--notes-of", file("good.json", v2()));
    expect(good.err).toMatch(FULL);
    expect(good.out).toContain(`2 lines, the notes of the x86_64 release of ${head.slice(0, 12)}`);
    for (const o of [{ version: 2 }, { channel: "stable" }, { expires: null }, { arch: "aarch64", file: tarName(1, head, "aarch64") }]) {
      const r = inRepo("aarch64", "--expires-days", "60", "--notes-of", file("bad.json", v2(o)));
      expect(r.err).toBe("✖ the x86_64 index is refused as the source of the notes (the line above says why)");
    }
    expect(inRepo("aarch64", "--expires-days", "60", "--notes-of", join(dir, "none.json")).err).toBe(`✖ --notes-of ${join(dir, "none.json")} is not a file`);
  });

  it("the updater is refused on aarch64: it runs on x86_64 only", () => {
    const msg = "✖ --updater-from is for an x86_64 release: the updater of a hosted server runs on x86_64 only (an aarch64 release has no updater field)";
    expect(build("aarch64", "--updater-from", dir, "--updater-commit", "1".repeat(40)).err).toBe(msg);
    expect(build("aarch64", "--updater-commit", "1".repeat(40)).err).toBe(msg);
    expect(build("aarch64", "--updater-from", dir).err).toBe(msg);
    expect(build("x86_64", "--updater-from", dir).err).toBe("✖ --updater-from needs --updater-commit <40 hex>");
  });
});

// The Mac window program (--mac-window, --mac-window-sha256): a universal Mac file of two chips,
// built by .github/workflows/release-mac-window.yaml, pinned by its SHA-256. Every refusal comes
// before any download (the commit is not even looked at). The seam of the accept case: the run
// goes on to the next check, the commit (here "no-such-commit-here is not a commit"), which needs
// no network. A release never waits for the program: with no flag, line B1, and the build goes on.
describe("build.sh: the Mac window program, checked before the build", () => {
  let dir: string;
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8" };
  const build = (...args: string[]) => {
    const r = spawnSync("bash", [BUILD, "--ref", "no-such-commit-here", "--out", join(dir, "out"), ...args], { encoding: "utf8", env });
    return { code: r.status, err: r.stderr.trim().split("\n").at(-1) ?? "", all: r.stderr, out: r.stdout };
  };
  const PAST = /no-such-commit-here is not a commit/;
  const X86 = 0x01000007, ARM = 0x0100000c;
  // A made-up universal header: the magic, the slice count, then one fat_arch (20 bytes) per slice,
  // all big-endian; then some bytes of "program".
  const fat = (cpus: number[], magic = 0xcafebabe, count = cpus.length) => {
    const b = Buffer.alloc(8 + 20 * cpus.length + 64, 0x5a);
    b.writeUInt32BE(magic, 0);
    b.writeUInt32BE(count, 4);
    cpus.forEach((c, k) => {
      const at = 8 + 20 * k;
      b.writeUInt32BE(c, at);
      b.writeUInt32BE(k === 0 ? 3 : 0, at + 4);
      b.writeUInt32BE(0x4000 * (k + 1), at + 8);
      b.writeUInt32BE(0x40, at + 12);
      b.writeUInt32BE(14, at + 16);
    });
    return b;
  };
  const put = (name: string, bytes: Buffer) => { writeFileSync(join(dir, name), bytes); return join(dir, name); };
  const sum = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "release-mac-window-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("the two flags come together", () => {
    const f = put("ChoiBot-window", fat([X86, ARM]));
    expect(build("--mac-window", f).err).toBe("✖ --mac-window needs --mac-window-sha256 <64 lowercase hex>");
    expect(build("--mac-window-sha256", sum(f)).err).toBe("✖ --mac-window-sha256 needs --mac-window <file>");
  });

  it("refuses a sum of another form", () => {
    const f = put("ChoiBot-window", fat([X86, ARM]));
    for (const bad of [sum(f).toUpperCase(), sum(f).slice(0, 63), `${sum(f)}0`, `${sum(f).slice(0, 63)}g`, ` ${sum(f).slice(1)}`]) {
      expect([bad, build("--mac-window", f, "--mac-window-sha256", bad).err]).toEqual([bad, "✖ --mac-window-sha256 is not a SHA-256 (64 lowercase hex)"]);
    }
  });

  it("refuses a file that is not there, and a file whose sum differs", () => {
    const f = put("ChoiBot-window", fat([X86, ARM]));
    const none = join(dir, "none");
    expect(build("--mac-window", none, "--mac-window-sha256", sum(f)).err).toBe(`✖ --mac-window ${none} is not a file`);
    expect(build("--mac-window", dir, "--mac-window-sha256", sum(f)).err).toBe(`✖ --mac-window ${dir} is not a file`);
    const other = "0".repeat(64);
    expect(build("--mac-window", f, "--mac-window-sha256", other).err).toBe(`✖ --mac-window ${f} has the SHA-256 ${sum(f)}, not the one of --mac-window-sha256 (${other})`);
  });

  it("refuses a file that is not a universal program of the two Mac chips", () => {
    const cases: [Buffer, string][] = [
      [Buffer.from("feedface", "hex"), "is not a universal Mac program: its first 4 bytes are feedface, not cafebabe"],
      [Buffer.from("cffaedfe07000001030000000200000000000000", "hex"), "is not a universal Mac program: its first 4 bytes are cffaedfe, not cafebabe"],
      [Buffer.alloc(0), "is not a universal Mac program: its first 4 bytes are none, not cafebabe"],
      [fat([X86]), "has not 2 slices (x86_64 and arm64): bytes 4-7 are 00000001"],
      [fat([X86, ARM, 0x00000007]), "has not 2 slices (x86_64 and arm64): bytes 4-7 are 00000003"],
      [fat([X86, ARM], 0xcafebabe, 2).subarray(0, 6), "has not 2 slices (x86_64 and arm64): bytes 4-7 are 0000"],
      [fat([X86, X86]), "is not of the two Mac chips: its cputypes are 01000007 and 01000007 (x86_64 is 01000007, arm64 is 0100000c)"],
      [fat([ARM, 0x00000007]), "is not of the two Mac chips: its cputypes are 0100000c and 00000007 (x86_64 is 01000007, arm64 is 0100000c)"],
      [fat([X86, ARM]).subarray(0, 30), "is not of the two Mac chips: its cputypes are 01000007 and 0100 (x86_64 is 01000007, arm64 is 0100000c)"],
    ];
    for (const [bytes, why] of cases) {
      const f = put("bad", bytes);
      expect(build("--mac-window", f, "--mac-window-sha256", sum(f)).err).toBe(`✖ --mac-window ${f} ${why}`);
    }
  });

  it("accepts a made-up universal header (x86_64 and arm64, in either order): the run goes on to the commit, with no B1", () => {
    for (const cpus of [[X86, ARM], [ARM, X86]]) {
      const f = put("ChoiBot-window", fat(cpus));
      const r = build("--mac-window", f, "--mac-window-sha256", sum(f));
      expect(r.err).toMatch(PAST);
      expect(r.all).not.toContain("Mac window program");
    }
  });

  it("with no flag: B1 once at the start (before the commit is looked at), and the build goes on; --print-version: no B1 and no check", () => {
    const r = build();
    expect(r.err).toMatch(PAST);
    expect(r.all.split("\n").filter((l) => l === B1)).toEqual([B1]);
    expect(r.all.indexOf(B1)).toBeLessThan(r.all.indexOf("✖ "));
    const p = spawnSync("bash", [BUILD, "--ref", "no-such-commit-here", "--print-version"], { encoding: "utf8", env });
    expect(p.stderr).toMatch(PAST);
    expect(p.stderr).not.toContain(B1);
    // --print-version builds nothing: the file is not read (the pair rule still holds).
    const bad = put("bad", Buffer.from("feedface", "hex"));
    const q = spawnSync("bash", [BUILD, "--ref", "no-such-commit-here", "--print-version", "--mac-window", bad, "--mac-window-sha256", "0".repeat(64)], { encoding: "utf8", env });
    expect(q.stderr).toMatch(PAST);
  });

  it("B1 is also a last line of the build, just before the updater warning (no test here reaches the end of a build: the text is read)", () => {
    const text = readFileSync(BUILD, "utf8");
    const lines = text.trimEnd().split("\n");
    expect(lines.at(-2)).toBe(`[ -z "$MAC_WINDOW_WARNING" ] || printf '%s\\n' "$MAC_WINDOW_WARNING" >&2`);
    expect(text).toContain(`MAC_WINDOW_WARNING="${B1}"`);
    // B1 is set with the other early checks, before the commit and before any download.
    expect(text.indexOf(`MAC_WINDOW_WARNING="${B1}"`)).toBeLessThan(text.indexOf('step "the commit"'));
    expect(text.indexOf(`MAC_WINDOW_WARNING="${B1}"`)).toBeLessThan(text.indexOf("fetch() {"));
  });

  it("the install step: after git archive, mode 0755 whatever the umask, the later chmod keeps it", () => {
    const text = readFileSync(BUILD, "utf8");
    const a = text.indexOf('if [ -n "$MAC_WINDOW" ]; then\n  # The Mac window program into the stage');
    const fi = text.indexOf("\nfi\n", a) + 4;
    const b = text.indexOf("chmod -R u+rwX,go+rX,go-w,ug-s,-t");
    expect(a).toBeGreaterThan(text.indexOf('git -C "$REPO" archive --format=tar "$COMMIT" | tar -x -C "$STAGE/app"'));
    expect(a).toBeLessThan(text.indexOf('step "its packages'));
    expect(b).toBeGreaterThan(fi);
    const f = put("ChoiBot-window", fat([X86, ARM]));
    const stage = join(dir, "stage");
    mkdirSync(join(stage, "app", "deploy", "local", "mac"), { recursive: true });
    const script = `set -euo pipefail\nsay() { :; }\ndie() { echo "$*" >&2; exit 1; }\numask 077\n${text.slice(a, fi)}${text.slice(b, text.indexOf("\n", b))}\n`;
    writeFileSync(join(dir, "run.sh"), script);
    const r = spawnSync("bash", [join(dir, "run.sh")], { encoding: "utf8", env: { ...env, STAGE: stage, MAC_WINDOW: f } });
    expect(r.stderr).toBe("");
    const to = join(stage, "app", "deploy", "local", "mac", "ChoiBot-window");
    expect(statSync(to).isFile()).toBe(true);
    expect(statSync(to).mode & 0o7777).toBe(0o755);
    expect(sum(to)).toBe(sum(f));
  });

  it("the tar is read back for the program when it was given: there, mode 0755, the bytes of its SHA-256", () => {
    const text = readFileSync(BUILD, "utf8");
    const a = text.indexOf('if [ -n "$MAC_WINDOW" ]; then\n  # The Mac window program, read back');
    const fi = text.indexOf("\nfi\n", a) + 4;
    expect(a).toBeGreaterThan(text.indexOf('tar -tzf "$REL/$NAME" > "$WORK/names.txt"'));
    expect(a).toBeLessThan(text.indexOf('step "$INDEX"'));
    const script = `set -euo pipefail\ndie() { printf '✖ %s\\n' "$*" >&2; exit 1; }\n${text.slice(a, fi)}`;
    writeFileSync(join(dir, "run.sh"), script);
    const program = fat([X86, ARM]);
    const want = createHash("sha256").update(program).digest("hex");
    // A tar as build.sh makes it, and its two lists.
    const tarOf = (mode: number, bytes: Buffer | null) => {
      const stage = mkdtempSync(join(dir, "stage-"));
      mkdirSync(join(stage, "app", "deploy", "local", "mac"), { recursive: true });
      writeFileSync(join(stage, "app", "server.txt"), "x");
      if (bytes) {
        writeFileSync(join(stage, "app", "deploy", "local", "mac", "ChoiBot-window"), bytes);
        execFileSync("chmod", [mode.toString(8), join(stage, "app", "deploy", "local", "mac", "ChoiBot-window")]);
      }
      const work = mkdtempSync(join(dir, "work-"));
      execFileSync("bash", ["-c", 'tar --sort=name --owner=0 --group=0 --numeric-owner --format=gnu -C "$1" -cf - app | gzip -n > "$2/r.tar.gz" && tar -tvzf "$2/r.tar.gz" > "$2/list.txt" && tar -tzf "$2/r.tar.gz" > "$2/names.txt"', "x", stage, work]);
      return work;
    };
    const run = (work: string, given: string) => {
      const r = spawnSync("bash", [join(dir, "run.sh")], { encoding: "utf8", env: { ...env, WORK: work, REL: work, NAME: "r.tar.gz", MAC_WINDOW: given, MAC_WINDOW_SHA256: want } });
      return { code: r.status, err: r.stderr };
    };
    expect(run(tarOf(0o755, program), "/x/ChoiBot-window")).toEqual({ code: 0, err: "" });
    expect(run(tarOf(0o755, null), "/x/ChoiBot-window")).toEqual({ code: 1, err: "✖ the tar has no app/deploy/local/mac/ChoiBot-window (--mac-window)\n" });
    expect(run(tarOf(0o644, program), "/x/ChoiBot-window")).toEqual({ code: 1, err: "✖ app/deploy/local/mac/ChoiBot-window in the tar is not a file of mode 0755 (-rw-r--r--)\n" });
    const other = fat([ARM, X86]);
    expect(run(tarOf(0o755, other), "/x/ChoiBot-window")).toEqual({ code: 1, err: `✖ app/deploy/local/mac/ChoiBot-window in the tar has the SHA-256 ${createHash("sha256").update(other).digest("hex")}, not ${want} (--mac-window-sha256)\n` });
    // Not given: no check (a release with no program).
    expect(run(tarOf(0o755, null), "")).toEqual({ code: 0, err: "" });
  });

  it("a console commit that holds deploy/local/mac/ChoiBot-window is refused: the program comes from --mac-window only", () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "server"), { recursive: true });
    mkdirSync(join(repo, "deploy", "local", "mac"), { recursive: true });
    writeFileSync(join(repo, "server", "buildid.mjs"), "x\n");
    writeFileSync(join(repo, "deploy", "local", "mac", "ChoiBot-window"), "x\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env }).trim();
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const r = spawnSync("bash", [BUILD, "--repo", repo, "--ref", "HEAD", "--out", join(dir, "out")], { encoding: "utf8", env });
    expect(r.stderr.trim().split("\n").at(-1)).toBe(`✖ commit ${git("rev-parse", "--short=12", "HEAD")} already has deploy/local/mac/ChoiBot-window: the Mac window program of a release comes from --mac-window only`);
  });
});

// The two workflows of a release on GitHub machines. Their inputs reach the steps as environment
// values only, never as script text; they pin the same actions; the Mac one has no secret.
describe("the release workflows (release-mac-window.yaml, release-arm64.yaml)", () => {
  const WF = join(process.cwd(), ".github", "workflows");
  const mac = existsSync(join(WF, "release-mac-window.yaml")) ? readFileSync(join(WF, "release-mac-window.yaml"), "utf8") : "";
  const arm = readFileSync(join(WF, "release-arm64.yaml"), "utf8");
  // The text of every run: script of a workflow (a block or one line).
  const runs = (yaml: string) => {
    const lines = yaml.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(?:- )?run: ?(.*)$/.exec(lines[i]);
      if (!m) continue;
      if (m[1] !== "|") { out.push(m[1]); continue; }
      const col = lines[i].indexOf("run:");
      while (i + 1 < lines.length && (lines[i + 1].trim() === "" || lines[i + 1].search(/\S/) > col)) out.push(lines[++i]);
    }
    return out;
  };
  // The run: block of the step of this name, without its indent.
  const stepRun = (yaml: string, name: string) => {
    const lines = yaml.split("\n");
    const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
    expect(at, `no step "${name}"`).toBeGreaterThan(-1);
    const r = lines.findIndex((l, k) => k > at && /^\s+run: \|$/.test(l));
    const col = lines[r].indexOf("run:");
    const body: string[] = [];
    for (let k = r + 1; k < lines.length && (lines[k].trim() === "" || lines[k].search(/\S/) > col); k++) body.push(lines[k]);
    const cut = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
    return body.map((l) => l.slice(cut)).join("\n");
  };
  const pins = (yaml: string) => Object.fromEntries([...yaml.matchAll(/uses: ([\w./-]+)@(\S+)/g)].map((m) => [m[1], m[2]]));
  const step = (yaml: string, name: string, vars: Record<string, string>, cwd?: string) => {
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepRun(yaml, name)], { cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ...vars } });
    return { code: r.status, out: r.stdout };
  };
  const C = "1".repeat(40), S = "e".repeat(64);

  it("release-mac-window.yaml is there, as .yaml (no .yml file in the folder)", () => {
    expect(mac, "no .github/workflows/release-mac-window.yaml").not.toBe("");
    expect(readdirSync(WF).filter((f) => f.endsWith(".yml"))).toEqual([]);
  });

  it("inputs reach the steps as env values only: no ${{ in a script, each input on an env line", () => {
    for (const y of [mac, arm]) {
      expect(runs(y).length).toBeGreaterThan(3);
      expect(runs(y).filter((l) => l.includes("${{"))).toEqual([]);
      const uses = y.split("\n").filter((l) => l.includes("${{ inputs."));
      expect(uses.length).toBeGreaterThan(0);
      for (const l of uses) expect(l).toMatch(/^ {6}[A-Z][A-Z0-9_]*: \$\{\{ inputs\.[a-z][a-z0-9_]*( \|\| '[0-9]*')? \}\}$/);
    }
  });

  it("the Mac workflow pins the same actions as release-arm64.yaml, has no secret and no login, and reads only", () => {
    const a = pins(arm), m = pins(mac);
    expect(Object.keys(m).sort()).toEqual(["actions/checkout", "actions/upload-artifact"]);
    for (const [k, v] of Object.entries(m)) {
      expect(v).toMatch(/^[0-9a-f]{40}$/);
      expect(v).toBe(a[k]);
    }
    expect(mac).not.toContain("secrets.");
    expect(mac).not.toContain("github.token");
    expect(mac).not.toContain("GH_TOKEN");
    expect(mac).toMatch(/^permissions:\n {2}contents: read\njobs:$/m);
    expect(mac).toContain("persist-credentials: false");
    expect(mac).toMatch(/^ {4}runs-on: macos-15$/m);
    expect(mac).toMatch(/^ {4}timeout-minutes: 20$/m);
    expect(mac).toContain('bash deploy/local/mac/window/build.sh "$RUNNER_TEMP/out/ChoiBot-window"');
    expect(mac).toContain("name: mac-window-${{ env.COMMIT }}");
    expect(mac).toContain("retention-days: 7");
    expect(mac).toContain("if-no-files-found: error");
    expect(mac).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(mac).not.toMatch(/^\s+(push|pull_request|schedule):/m);
  });

  it("the Mac workflow: its input is 40 hex; the checkout is checked and origin/main is printed", () => {
    expect(step(mac, "The input", { COMMIT: C }).code).toBe(0);
    for (const bad of ["", C.slice(1), C.toUpperCase().replace(/1/g, "A"), `${C}\n`, "main"]) expect([bad, step(mac, "The input", { COMMIT: bad }).code]).toEqual([bad, 1]);
    const tools = stepRun(mac, "The machine and its tools");
    expect(tools).toContain('[ "$(git rev-parse HEAD)" = "$COMMIT" ] ||');
    expect(tools).toContain('echo "origin/main: $(git rev-parse refs/remotes/origin/main)"');
  });

  // RUNBOOK step 0: the commit is on public main first. A small repo with a made-up public main.
  it("the Mac workflow: a commit that is not on origin/main stops; origin/main is fetched when the checkout has none", () => {
    const top = mkdtempSync(join(tmpdir(), "release-mac-window-main-"));
    try {
      const pub = join(top, "public.git"), repo = join(top, "work");
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", pub]);
      execFileSync("git", ["init", "-q", "-b", "main", repo]);
      const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
      mkdirSync(join(repo, "deploy/local/mac/window"), { recursive: true });
      writeFileSync(join(repo, "deploy/local/mac/window/build.sh"), "# made-up\n");
      git("add", ".");
      git("commit", "-q", "-m", "on main");
      const onMain = git("rev-parse", "HEAD");
      git("remote", "add", "origin", pub);
      git("push", "-q", "origin", "main");
      git("commit", "-q", "--allow-empty", "-m", "not on main");
      const off = git("rev-parse", "HEAD");
      const tools = (commit: string) => step(mac, "The machine and its tools", { COMMIT: commit, HOME: top }, repo);
      const r = tools(off);
      expect(r.code).toBe(1);
      expect(r.out.trimEnd().split("\n").at(-1)).toBe(`::error::commit ${off} is not on main: put it on public main first (deploy/RUNBOOK.md, step 0)`);
      git("checkout", "-q", "--detach", onMain);
      git("update-ref", "-d", "refs/remotes/origin/main");
      const ok = tools(onMain);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain(`origin/main: ${onMain}`);
      expect(ok.out).not.toContain("::error::");
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });

  it("release-arm64.yaml: the two Mac inputs, both or neither, digits and 64 hex; actions: read", () => {
    for (const k of ["mac_window_run", "mac_window_sha256"]) expect(arm).toMatch(new RegExp(` {6}${k}:\\n(?: {8}.*\\n)*? {8}default: ""\\n`));
    expect(arm).toMatch(/^permissions:\n {2}contents: read\n {2}actions: read\njobs:$/m);
    const inputs = (o: Record<string, string>) => step(arm, "The inputs", { COMMIT: C, NOTES_OF: "", EXPIRES_DAYS: "90", MAC_RUN: "", MAC_SHA256: "", ...o }).code;
    expect(inputs({})).toBe(0);
    expect(inputs({ MAC_RUN: "12345678901", MAC_SHA256: S })).toBe(0);
    expect(inputs({ MAC_RUN: "12345678901" })).toBe(1);
    expect(inputs({ MAC_SHA256: S })).toBe(1);
    for (const bad of ["12a", "-1", "0", "1 2", "1;x"]) expect([bad, inputs({ MAC_RUN: bad, MAC_SHA256: S })]).toEqual([bad, 1]);
    for (const bad of [S.toUpperCase(), S.slice(1), `${S}0`]) expect([bad, inputs({ MAC_RUN: "7", MAC_SHA256: bad })]).toEqual([bad, 1]);
  });

  it("release-arm64.yaml: the program comes from the Mac run, is checked by its SHA-256, and goes to build.sh", () => {
    const get = stepRun(arm, "The Mac window program (the artifact of release-mac-window)");
    expect(get).toContain('gh run download "$MAC_RUN" --repo "$GITHUB_REPOSITORY" -n "mac-window-$COMMIT" -D "$RUNNER_TEMP/macwin"');
    expect(get).toContain("sha256sum");
    expect(get).toContain('"$MAC_SHA256"');
    const lines = arm.split("\n");
    const at = lines.findIndex((l) => l.trim() === "- name: The Mac window program (the artifact of release-mac-window)");
    expect(lines.slice(at, at + 5).join("\n")).toMatch(/if: env\.MAC_RUN != ''\n\s+env:\n\s+GH_TOKEN: \$\{\{ github\.token \}\}/);
    expect(at).toBeLessThan(lines.findIndex((l) => l.trim() === "- name: The build (scripts/release/build.sh)"));
    const b = stepRun(arm, "The build (scripts/release/build.sh)");
    expect(b).toContain('flags+=(--mac-window "$RUNNER_TEMP/macwin/ChoiBot-window" --mac-window-sha256 "$MAC_SHA256")');
    expect(b.indexOf("--mac-window")).toBeLessThan(b.indexOf("bash scripts/release/build.sh"));
  });

  // Before the download: the run is one of release-mac-window.yaml (the id of that file and its
  // name), ended with success, started by hand. A made-up gh answers; its command lines go to a log.
  it("release-arm64.yaml: only a run of release-mac-window.yaml, with success, started by hand, is downloaded", () => {
    const top = mkdtempSync(join(tmpdir(), "release-arm64-macrun-"));
    try {
      const bin = join(top, "bin"), log = join(top, "gh.log");
      mkdirSync(bin);
      writeFileSync(join(bin, "gh"), [
        "#!/bin/bash",
        'printf "%s\\n" "$*" >>"$GH_LOG"',
        'case "$1 $2" in',
        '  "api repos/"*) [ "$WF_RC" = 0 ] && echo "$WF_ID"; exit "$WF_RC" ;;',
        '  "run view") [ "$RUN_RC" = 0 ] && echo "$RUN_SEEN"; exit "$RUN_RC" ;;',
        '  "run download") d=${!#}; mkdir -p "$d"; printf "made-up program\\n" >"$d/ChoiBot-window" ;;',
        "  *) exit 9 ;;",
        "esac",
        "",
      ].join("\n"), { mode: 0o755 });
      const program = createHash("sha256").update("made-up program\n").digest("hex");
      const GOOD = "555 release-mac-window success workflow_dispatch";
      const get = (o: Record<string, string>) => {
        rmSync(log, { force: true });
        rmSync(join(top, "tmp"), { recursive: true, force: true });
        mkdirSync(join(top, "tmp"));
        const r = step(arm, "The Mac window program (the artifact of release-mac-window)", {
          PATH: `${bin}:/usr/bin:/bin`, GH_LOG: log, GITHUB_REPOSITORY: "made-up/repo", COMMIT: C, MAC_RUN: "42",
          MAC_SHA256: program, RUNNER_TEMP: join(top, "tmp"), WF_ID: "555", WF_RC: "0", RUN_SEEN: GOOD, RUN_RC: "0", ...o,
        });
        return { ...r, gh: existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [] };
      };
      const ok = get({});
      expect(ok.code).toBe(0);
      expect(ok.gh).toEqual([
        "api repos/made-up/repo/actions/workflows/release-mac-window.yaml --jq .id",
        'run view 42 --repo made-up/repo --json workflowDatabaseId,workflowName,conclusion,event --jq "\\(.workflowDatabaseId) \\(.workflowName) \\(.conclusion) \\(.event)"',
        `run download 42 --repo made-up/repo -n mac-window-${C} -D ${join(top, "tmp/macwin")}`,
      ]);
      const bad: [string, Record<string, string>][] = [
        ["a run of another workflow file", { RUN_SEEN: "556 release-mac-window success workflow_dispatch" }],
        ["a run of another name", { RUN_SEEN: "555 release-arm64 success workflow_dispatch" }],
        ["a run that failed", { RUN_SEEN: "555 release-mac-window failure workflow_dispatch" }],
        ["a run that was cancelled", { RUN_SEEN: "555 release-mac-window cancelled workflow_dispatch" }],
        ["a run that is not done", { RUN_SEEN: "555 release-mac-window  workflow_dispatch" }],
        ["a run of a push", { RUN_SEEN: "555 release-mac-window success push" }],
        ["no workflow file", { WF_RC: "1", WF_ID: "" }],
        ["no such run", { RUN_RC: "1", RUN_SEEN: "" }],
      ];
      for (const [name, o] of bad) {
        const r = get(o);
        expect(r.code, name).toBe(1);
        expect(r.out, name).toMatch(/^::error::/m);
        expect(r.gh.filter((l) => l.startsWith("run download")), name).toEqual([]);
      }
      // The SHA-256 check stays: another program of a good run stops too.
      expect(get({ MAC_SHA256: "e".repeat(64) }).code).toBe(1);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });
});
