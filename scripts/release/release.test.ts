// scripts/release/release.test.ts — the rules of the release builder (release.mjs): the entry rules
// of the tree, app/release.json and index.json (format v1, release-format.md); index v2, the root
// copy manifest, the signers file and the join of several signatures.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ARCHES, COPY_LIST, EXPIRES_DAYS_MAX, NOTES_SHOWN, ROOT_PARTS, WORK_PREFIX, buildPathProblems, checkFacts, checkIndex, checkIndexV2, checkNotes, checkRelease, checkTree, cleanNote, cleanStage, copyManifest, expiresAt, expiresRefusal, indexJson, indexV2, joinSigs, notesOf, parseSigners, releaseJson, rootCopyHash, rootCopyOf, tarName, workNameIn } from "./release.mjs";

// A copy of the tool in a temp tree (scripts/release/release.mjs + deploy/local/release-signers): the
// tool finds the signers file of ITS OWN tree, so a made-up fixture text needs a tree that holds it.
const treeDirs: string[] = [];
const treeTool = (signersText: string | null) => {
  const dir = mkdtempSync(join(tmpdir(), "release-tree-tool-"));
  treeDirs.push(dir);
  mkdirSync(join(dir, "scripts", "release"), { recursive: true });
  writeFileSync(join(dir, "scripts", "release", "release.mjs"), readFileSync(join(process.cwd(), "scripts", "release", "release.mjs")));
  if (signersText !== null) {
    mkdirSync(join(dir, "deploy", "local"), { recursive: true });
    writeFileSync(join(dir, "deploy", "local", "release-signers"), signersText);
  }
  return join(dir, "scripts", "release", "release.mjs");
};
afterAll(() => { for (const d of treeDirs) rmSync(d, { recursive: true, force: true }); });

const COMMIT = "33c531a" + "1".repeat(33);
const facts = { version: 840, commit: COMMIT, channel: "test", builtAt: "2026-11-26T19:00:00Z", node: "24.22.3", pnpm: "10.34.9", gh: "2.105.0" };

describe("the release tree", () => {
  let stage: string;
  // Folders as the builder leaves them (0755), whatever the umask of the test is.
  const dirs = (p: string) => {
    mkdirSync(join(stage, p), { recursive: true });
    for (let d = p; d !== "." && d !== ""; d = join(d, "..")) chmodSync(join(stage, d), 0o755);
  };
  const file = (p: string, text = "x", mode = 0o644) => {
    dirs(join(p, ".."));
    writeFileSync(join(stage, p), text);
    chmodSync(join(stage, p), mode);
  };
  beforeEach(() => {
    stage = mkdtempSync(join(tmpdir(), "release-tree-"));
    chmodSync(stage, 0o755);
    for (const top of ["app", "node", "gh"]) dirs(top);
    file("app/package.json");
    file("node/bin/node", "elf", 0o755);
    dirs("app/node_modules/.pnpm/a@1/node_modules/a");
    symlinkSync(".pnpm/a@1/node_modules/a", join(stage, "app/node_modules/a"));
    symlinkSync("../lib/node_modules/pnpm/bin/pnpm.cjs", join(stage, "node/bin/pnpm")); // dangling, but inside
  });
  afterEach(() => { rmSync(stage, { recursive: true, force: true }); });

  it("passes a good tree", () => {
    expect(checkTree(stage)).toEqual([]);
  });

  it("refuses a link that is absolute or goes out of its top folder", () => {
    symlinkSync("/etc/shadow", join(stage, "app/abs"));
    symlinkSync("../node/bin/node", join(stage, "app/out"));
    symlinkSync("../../../../etc", join(stage, "app/node_modules/up"));
    expect(checkTree(stage)).toEqual([
      "app/abs: a link to an absolute path",
      "app/node_modules/up: a link out of app/ (../../../../etc)",
      "app/out: a link out of app/ (../node/bin/node)",
    ]);
  });

  it("refuses a link whose target goes up after a name", () => {
    symlinkSync("a/../../node/x", join(stage, "app/after"));
    symlinkSync("x/..", join(stage, "app/end"));
    expect(checkTree(stage)).toEqual([
      "app/after: a link that goes up after a name (a/../../node/x)",
      "app/end: a link that goes up after a name (x/..)",
    ]);
  });

  it("refuses a setuid bit, a wrong mode, a fifo, a folder of another mode", () => {
    file("gh/bin/gh", "elf", 0o4755);
    file("app/secret", "x", 0o600);
    execFileSync("mkfifo", [join(stage, "app/pipe")]);
    mkdirSync(join(stage, "app/open"), { mode: 0o777 });
    chmodSync(join(stage, "app/open"), 0o777);
    const p = checkTree(stage);
    expect(p).toContain("gh/bin/gh: a setuid, setgid or sticky bit");
    expect(p).toContain("app/secret: a file of mode 600, not 644 or 755");
    expect(p).toContain("app/pipe: not a file, a folder or a link (a device, a fifo or a socket)");
    expect(p).toContain("app/open: a folder of mode 777, not 755");
  });

  it("refuses another top folder and what must never be in a release", () => {
    dirs("data");
    file("app/.env", "CONSOLE_COOKIE_SECRET=x");
    dirs("app/.agent-data");
    dirs("app/.pages-data");
    dirs("app/.sites-data");
    dirs("app/.next/cache");
    const p = checkTree(stage);
    expect(p).toContain("the top folders are app, data, gh, node, not app, node, gh");
    expect(p).toContain("app/.env: it must not be in a release");
    expect(p).toContain("app/.agent-data: it must not be in a release");
    expect(p).toContain("app/.pages-data: it must not be in a release");
    expect(p).toContain("app/.sites-data: it must not be in a release");
    expect(p).toContain("app/.next/cache: it must not be in a release");
  });

  it("writes release.json and index.json of format 1", () => {
    for (const { from } of ROOT_PARTS) if (from) file(from, `text of ${from}`);
    const out = mkdtempSync(join(tmpdir(), "release-out-"));
    try {
      const name = tarName(840, COMMIT);
      expect(name).toBe("choibot-840-33c531a11111-linux-x64.tar.gz");
      writeFileSync(join(out, name), "the tar's bytes");
      const f = { ...facts, file: name, sudoers: "choibot ALL=(choibot-agent) NOPASSWD: /usr/local/bin/choibot-agent-exec\n", notes: ["#144 feat: one", "two\u0007\nlines", "", "x".repeat(250)] };
      expect(releaseJson(f)).toEqual({ v: 1, ...facts });
      const i = checkIndex(indexJson(f, join(out, name), stage));
      expect(Object.keys(i)).toEqual(["v", "channel", "version", "commit", "builtAt", "file", "size", "sha256", "arch", "os", "node", "pnpm", "gh", "minFrom", "security", "expires", "claude", "rootParts", "revoke", "hold", "notes"]);
      expect(i).toMatchObject({ v: 1, channel: "test", version: 840, commit: COMMIT, file: name, size: 15, arch: "x86_64", os: "ubuntu-24.04", minFrom: 0, security: false, expires: null, claude: null, revoke: [], hold: false });
      expect(i.sha256).toBe(execFileSync("sha256sum", [join(out, name)], { encoding: "utf8" }).slice(0, 64));
      expect(i.rootParts.map((r: { path: string }) => r.path)).toEqual(ROOT_PARTS.map((r) => r.path));
      expect(i.rootParts[0].sha256).toBe(execFileSync("sha256sum", [join(stage, "app/deploy/choibot-agent-exec")], { encoding: "utf8" }).slice(0, 64));
      expect(i.notes).toEqual(["#144 feat: one", "two lines", `${"x".repeat(199)}…`]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("install.sh's check of an extracted release: the entry rules, release.json, its build, its parts, the pins", () => {
    const pins = { node: "24.22.3", pnpm: "10.34.9", gh: "2.105.0" };
    const make = () => {
      file("app/release.json", JSON.stringify({ v: 1, ...facts }));
      file("app/.next/BUILD_ID", COMMIT);
      file("app/server/index.ts", "// the server");
      file("app/node_modules/.bin/tsx", "#!/bin/sh", 0o755);
      file("gh/bin/gh", "elf", 0o755);
    };
    make();
    expect(checkRelease(stage, pins)).toEqual({ version: 840, commit: COMMIT, channel: "test" });
    expect(() => checkRelease(stage, { ...pins, node: "24.23.0" })).toThrow("the release has node 24.22.3, and this install line pins 24.23.0: they do not belong together");
    file("app/.next/BUILD_ID", "f".repeat(40));
    expect(() => checkRelease(stage, pins)).toThrow("the build of the release is not its commit (app/.next/BUILD_ID)");
    file("app/.next/BUILD_ID", COMMIT);
    rmSync(join(stage, "app/node_modules/.bin/tsx"));
    expect(() => checkRelease(stage, pins)).toThrow("the release has no app/node_modules/.bin/tsx");
    file("app/node_modules/.bin/tsx", "#!/bin/sh", 0o755);
    file("app/release.json", JSON.stringify({ v: 2, ...facts }));
    expect(() => checkRelease(stage, pins)).toThrow("app/release.json is not of format 1");
    file("app/release.json", JSON.stringify({ v: 1, ...facts }));
    // The same entry rules as the builder's: a link out of its top folder.
    symlinkSync("../../etc", join(stage, "app/out"));
    expect(() => checkRelease(stage, pins)).toThrow(/the release breaks the entry rules: app\/out: a link out of app\//);
  });

  it("refuses wrong facts and an index of another shape", () => {
    expect(() => checkFacts({ ...facts, version: 0 })).toThrow(/version/);
    expect(() => checkFacts({ ...facts, commit: "33c531a" })).toThrow(/commit/);
    expect(() => checkFacts({ ...facts, channel: "beta" })).toThrow(/channel/);
    expect(() => checkFacts({ ...facts, node: "v24" })).toThrow(/node/);
    expect(() => checkFacts({ ...facts, file: "other.tar.gz" }, ["file"])).toThrow(/file/);
    expect(() => checkIndex({ v: 1 })).toThrow(/the index has the fields/);
    expect(cleanNote("  a\tb  ")).toBe("a b");
  });
});

// The names are made here from two parts: this file is in the tar too, and the tar names no work folder.
const WORK_NAME = WORK_PREFIX + "Ab3dE6gH";
const OTHER_NAME = WORK_PREFIX + "z9Y8x7W6";

describe("the build's work folder: no file of the release names it, no shim sets NODE_PATH", () => {
  let stage: string;
  let work: string;
  const put = (p: string, text: string | Buffer, mode = 0o644) => {
    mkdirSync(join(stage, p, ".."), { recursive: true });
    writeFileSync(join(stage, p), text);
    chmodSync(join(stage, p), mode);
  };
  const read = (p: string) => readFileSync(join(stage, p), "utf8");
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "release-work-"));
    stage = join(work, "stage");
    for (const top of ["app", "node", "gh"]) mkdirSync(join(stage, top), { recursive: true });
    put("app/package.json", "{}");
    put("node/bin/node", "elf", 0o755);
    put("app/node_modules/.bin/tsx", '#!/bin/sh\nexec node "$basedir/../tsx/dist/cli.mjs" "$@"\n', 0o755);
  });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  it("finds a name of mktemp's form only: 8 letters or digits, not the template, not a 9th", () => {
    expect(workNameIn(Buffer.from(`x /tmp/${WORK_NAME}/stage/app y`))).toBe(WORK_NAME);
    expect(workNameIn(Buffer.from(`"${WORK_NAME}"`))).toBe(WORK_NAME);
    expect(workNameIn(Buffer.from(`%2Ftmp%2F${WORK_NAME}%2Fstage`))).toBe(WORK_NAME);
    expect(workNameIn(Buffer.from(`${WORK_PREFIX}XXXXXXXX ${WORK_NAME}`))).toBe(WORK_NAME);
    expect(workNameIn(Buffer.from(`mktemp -d /tmp/${WORK_PREFIX}XXXXXXXX`))).toBeNull();
    expect(workNameIn(Buffer.from(`${WORK_PREFIX}source-XXXXXXXX ${WORK_PREFIX}main.123`))).toBeNull();
    expect(workNameIn(Buffer.from(`${WORK_NAME}9`))).toBeNull();
    expect(workNameIn(Buffer.from(`${WORK_PREFIX}Ab3d`))).toBeNull();
    expect(workNameIn(Buffer.from(WORK_PREFIX.slice(0, -1)))).toBeNull();
  });

  it("passes a tree with no name of a work folder and no NODE_PATH in a shim", () => {
    put("app/scripts/release/build.sh", `WORK=$(mktemp -d "/tmp/${WORK_PREFIX}XXXXXXXX")\n`);
    put("app/server/x.ts", "process.env.NODE_PATH; // not in a .bin folder\n");
    expect(buildPathProblems(stage, work)).toEqual([]);
    expect(buildPathProblems(stage)).toEqual([]);
  });

  it("stops on a .bin shim that sets NODE_PATH, also one deep in node_modules", () => {
    put("app/node_modules/.bin/next", '#!/bin/sh\nexport NODE_PATH="/opt/x/node_modules"\nexec node x\n', 0o755);
    put("app/node_modules/.pnpm/a@1/node_modules/a/node_modules/.bin/b", 'if [ -z "$NODE_PATH" ]; then :; fi\n', 0o755);
    expect(buildPathProblems(stage)).toEqual([
      "app/node_modules/.bin/next: a .bin shim that sets NODE_PATH",
      "app/node_modules/.pnpm/a@1/node_modules/a/node_modules/.bin/b: a .bin shim that sets NODE_PATH",
    ]);
  });

  it("stops on a file or a link text that names a work folder: by its form, or by the exact name given", () => {
    put("app/.next/server/a.js", `createProxy("/tmp/${OTHER_NAME}/stage/app/src/a.tsx")`);
    put("gh/share/b.bin", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`\\/tmp\\/${WORK_NAME}\\/stage`), Buffer.from([0xff])]));
    symlinkSync(`../../${WORK_NAME}/x`, join(stage, "node/bin/l"));
    // In the order of the walk: app, node, gh.
    expect(buildPathProblems(stage)).toEqual([
      `app/.next/server/a.js: names the build's work folder ${OTHER_NAME}`,
      `node/bin/l: a link to the build's work folder ${WORK_NAME}`,
      `gh/share/b.bin: names the build's work folder ${WORK_NAME}`,
    ]);
    // Another template of mktemp: only the exact name of the work folder finds it.
    rmSync(join(stage, "app/.next"), { recursive: true });
    rmSync(join(stage, "gh/share"), { recursive: true });
    rmSync(join(stage, "node/bin/l"));
    const odd = join(tmpdir(), "release-odd-123");
    put("app/a.txt", `cd ${odd}/stage`);
    expect(buildPathProblems(stage)).toEqual([]);
    expect(buildPathProblems(stage, odd)).toEqual(["app/a.txt: names the build's work folder release-odd-123"]);
  });

  it("clean: pnpm's state, node-gyp's files and Next's paths go; the built .node file, the modes and the rest stay", () => {
    const app = join(stage, "app");
    put("app/node_modules/.modules.yaml", `storeDir: ${work}/pnpm-store\n`);
    put("app/node_modules/.pnpm-workspace-state-v1.json", `{"dir":"${app}"}`);
    const ptyIn = ".pnpm/node-pty@1.1.0/node_modules/node-pty";
    const pty = `app/node_modules/${ptyIn}`;
    put(`${pty}/build/config.gypi`, `"nodedir": "${work}/home/.cache"`);
    put(`${pty}/build/Makefile`, `srcdir := ${app}`);
    put(`${pty}/build/binding.Makefile`, "export builddir_name ?= ./build/.");
    put(`${pty}/build/pty.target.mk`, `-I${work}/home`);
    put(`${pty}/build/Release/.deps/Release/pty.node.d`, `cmd_x := ${work}`);
    put(`${pty}/build/Release/obj.target/pty/src/unix/pty.o`, `${work}`);
    put(`${pty}/build/Release/pty.node`, "elf", 0o755);
    put(`${pty}/lib/index.js`, "module.exports = 1;");
    put("app/node_modules/.pnpm/node-pty@1.1.0/node-addon-api@7.1.1/node_modules/node-addon-api/node_addon_api.target.mk", `${work}`);
    put("app/node_modules/.pnpm/a@1/node_modules/a/build/index.js", "build output of a package, no config.gypi");
    put("app/.next/trace", `[{"tags":{"name":"${app}/x"}}]`);
    put("app/.next/types/app/page.ts", `import * as entry from '${app}/src/app/page.js'`);
    put("app/.next/server/app/page.js", `a("${app}/src/app/page.tsx");b("${app}");c("${app}/src/c.tsx")`, 0o755);
    put("app/.next/server/app/page_client-reference-manifest.js", `{"${app.replaceAll("/", "\\/")}\\/src\\/c.tsx":1}`);
    put("app/.next/server/app/icon.svg/route.js", `filePath=${encodeURIComponent(`${app}/src/app/icon.svg`)}&x=0`);
    put("app/.next/server/next-font-manifest.json", `{"app":{"${app}/src/app/layout":["a.woff2"]}}`);
    put("app/.next/BUILD_ID", "c0ffee");

    expect(cleanStage(stage)).toEqual({ removed: 11, written: 4 });
    const gone = [".modules.yaml", ".pnpm-workspace-state-v1.json", `${ptyIn}/build/config.gypi`, `${ptyIn}/build/Makefile`, `${ptyIn}/build/binding.Makefile`,
      `${ptyIn}/build/pty.target.mk`, `${ptyIn}/build/Release/.deps`, `${ptyIn}/build/Release/obj.target`, ".pnpm/node-pty@1.1.0/node-addon-api@7.1.1/node_modules/node-addon-api/node_addon_api.target.mk"];
    for (const g of gone) expect(existsSync(join(app, "node_modules", g)), g).toBe(false);
    expect(existsSync(join(app, ".next/trace"))).toBe(false);
    expect(existsSync(join(app, ".next/types"))).toBe(false);
    expect(read(`${pty}/build/Release/pty.node`)).toBe("elf");
    expect(read(`${pty}/lib/index.js`)).toBe("module.exports = 1;");
    expect(read("app/node_modules/.pnpm/a@1/node_modules/a/build/index.js")).toBe("build output of a package, no config.gypi");
    expect(read("app/.next/server/app/page.js")).toBe('a("./src/app/page.tsx");b(".");c("./src/c.tsx")');
    expect(statSync(join(app, ".next/server/app/page.js")).mode & 0o777).toBe(0o755);
    expect(read("app/.next/server/app/page_client-reference-manifest.js")).toBe('{".\\/src\\/c.tsx":1}');
    expect(read("app/.next/server/app/icon.svg/route.js")).toBe(`filePath=.${encodeURIComponent("/src/app/icon.svg")}&x=0`);
    expect(read("app/.next/server/next-font-manifest.json")).toBe('{"app":{"./src/app/layout":["a.woff2"]}}');
    expect(read("app/.next/BUILD_ID")).toBe("c0ffee");
    expect(buildPathProblems(stage, work)).toEqual([]);
    // Again: nothing more to do.
    expect(cleanStage(stage)).toEqual({ removed: 0, written: 0 });
  });

  it("clean: a stage given through a link, whose path is the end of the real one: both paths become \".\"", () => {
    // The real folder ends with the path of the link: the longer one must go first.
    const real = join(work, "r", work, "w");
    mkdirSync(join(real, "stage", "app", ".next"), { recursive: true });
    symlinkSync(real, join(work, "w"));
    const via = join(work, "w", "stage");
    writeFileSync(join(via, "app", ".next", "a.js"), `x("${join(real, "stage", "app")}/src/a.tsx");y("${join(via, "app")}/src/b.tsx")`);
    expect(cleanStage(via)).toEqual({ removed: 0, written: 1 });
    expect(readFileSync(join(real, "stage", "app", ".next", "a.js"), "utf8")).toBe('x("./src/a.tsx");y("./src/b.tsx")');
  });

  it("the commands: clean, then no-build-path with exit 0; a shim with NODE_PATH: exit 1", () => {
    const tool = join(process.cwd(), "scripts", "release", "release.mjs");
    const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", timeout: 60_000 });
    put("app/.next/server/a.js", `x("${join(stage, "app")}/src/a.tsx")`);
    expect(run("no-build-path", stage, work)).toMatchObject({ status: 1, stderr: expect.stringContaining("app/.next/server/a.js: names the build's work folder") });
    expect(run("clean", stage)).toMatchObject({ status: 0, stdout: "0 removed, 1 written again\n" });
    expect(run("no-build-path", stage, work)).toMatchObject({ status: 0, stderr: "" });
    put("app/node_modules/.bin/next", 'export NODE_PATH="/x"\n', 0o755);
    const r = run("no-build-path", stage);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("  - app/node_modules/.bin/next: a .bin shim that sets NODE_PATH");
    expect(r.stderr).toContain("✖ the release names the build's work folder or sets NODE_PATH (above)");
    expect(run("no-build-path")).toMatchObject({ status: 1, stderr: expect.stringContaining("give the folder") });
  });
});

describe("a published release: its end time and its notes for a person", () => {
  const BUILT = "2026-11-26T19:00:00Z";
  it("expires: null for a local release; else after builtAt and at most 400 days after it, in the index's time form", () => {
    expect(expiresRefusal(null, BUILT)).toBeNull();
    expect(expiresAt(BUILT, 90)).toBe("2027-02-24T19:00:00Z");
    expect(expiresRefusal(expiresAt(BUILT, 90), BUILT)).toBeNull();
    expect(expiresRefusal(expiresAt(BUILT, EXPIRES_DAYS_MAX), BUILT)).toBeNull();
    expect(expiresRefusal("2027-12-31T19:00:01Z", BUILT)).toBe("expires is more than 400 days after builtAt");
    expect(expiresRefusal(BUILT, BUILT)).toBe("expires is not after builtAt");
    expect(expiresRefusal("2026-11-25T19:00:00Z", BUILT)).toBe("expires is not after builtAt");
    for (const bad of ["2027-02-24T19:00:00.000Z", "2027-02-24 19:00:00Z", "2027-02-30T19:00:00Z", 90, ""]) expect([bad, expiresRefusal(bad, BUILT)]).toEqual([bad, "expires is not null or a UTC time in seconds"]);
    for (const bad of ["0", "401", "9x", "-1", "1.5"]) expect(() => expiresAt(BUILT, bad)).toThrow(/--expires-days is not a whole number from 1 to 400/);
  });

  it("checkIndex takes an end time in range, and refuses one out of it", () => {
    const i = { v: 1, channel: "test", version: 840, commit: COMMIT, builtAt: BUILT, file: tarName(840, COMMIT), size: 1, sha256: "a".repeat(64), arch: "x86_64", os: "ubuntu-24.04",
      node: "24.22.3", pnpm: "10.34.9", gh: "2.105.0", minFrom: 0, security: false, expires: null as string | null, claude: null,
      rootParts: ROOT_PARTS.map((r) => ({ path: r.path, sha256: "b".repeat(64), from: r.from })), revoke: [], hold: false, notes: ["One line."] };
    expect(checkIndex(i).expires).toBeNull();
    expect(checkIndex({ ...i, expires: "2027-02-24T19:00:00Z" }).expires).toBe("2027-02-24T19:00:00Z");
    expect(() => checkIndex({ ...i, expires: "2028-02-24T19:00:00Z" })).toThrow("expires is more than 400 days after builtAt");
    expect(() => checkIndex({ ...i, expires: "2026-11-26T18:59:59Z" })).toThrow("expires is not after builtAt");
    expect(() => checkFacts({ ...facts, expires: "soon" })).toThrow("expires is not null or a UTC time in seconds");
  });

  it("the notes: 1 to 5 lines of plain text, each at most 200 characters; blank lines are left out", () => {
    expect(checkNotes("ChoiBot updates itself now.\n\nThe Settings page shows the version.\n")).toEqual(["ChoiBot updates itself now.", "The Settings page shows the version."]);
    expect(checkNotes("Fix: the login works again.")).toEqual(["Fix: the login works again."]);
    expect(checkNotes(Array.from({ length: NOTES_SHOWN }, (_, n) => `Line ${n}.`).join("\n"))).toHaveLength(NOTES_SHOWN);
    const no: [string, string][] = [
      ["", "the notes have 0 lines: give 1 to 5"],
      ["\n \n", "the notes have 0 lines: give 1 to 5"],
      [Array.from({ length: 6 }, (_, n) => `Line ${n}.`).join("\n"), "the notes have 6 lines: give 1 to 5"],
      [`One.\n${"x".repeat(201)}`, "notes line 2 is longer than 200 characters"],
      ["One.\r\nTwo.", "notes line 1 holds a control character"],
      ["A bell \u0007 here.", "notes line 1 holds a control character"],
      ["The fix of #153 is in.", 'notes line 1 holds a "#<number>" of the private repo: say what changed in words'],
      ["feat(update): the Update button", 'notes line 1 is a commit subject ("feat(…): …"): write it for a person'],
      ["One.\nfix: a thing", 'notes line 2 is a commit subject ("feat(…): …"): write it for a person'],
      ["  Indented.", "notes line 1 starts or ends with white space"],
    ];
    for (const [text, why] of no) expect(() => checkNotes(text)).toThrow(why);
  });
});

// ---- index v2 ---------------------------------------------------------------------------------

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const EMPTY = sha("");
// The manifest of the shared fixture below. The updater's own test asserts the same literal.
const FIXTURE_ROOT_COPY = "12cd1eebfb211359ff8b65d00049fd378dcfc885fc4834a0eaa4c3ee9389ca2d";

describe("the root copy manifest", () => {
  let top: string;
  const put = (p: string, bytes: string | Buffer, mode: number) => {
    mkdirSync(join(top, p, ".."), { recursive: true });
    writeFileSync(join(top, p), bytes);
    chmodSync(join(top, p), mode);
  };
  // The shared fixture: a 0755 file, a link, a non-ASCII name, and two names whose line order is
  // not their path order ("node/n !" before "node/n"); gh/ is a folder with one 0755 file, the two
  // file entries are empty 0644 files.
  beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), "release-copy-"));
    put("node/bin/a", "a\n", 0o755);
    symlinkSync("a", join(top, "node/bin/l"));
    put("node/n", "1", 0o644);
    put("node/n !", "2", 0o644);
    put("app/deploy/é.txt", "x", 0o644);
    put("gh/bin/gh", "gh\n", 0o755);
    put("app/bin/lib/strong-root.ts", "", 0o644);
    put("app/package.json", "", 0o644);
  });
  afterEach(() => { rmSync(top, { recursive: true, force: true }); });

  it("the copy list", () => {
    expect(COPY_LIST).toEqual(["node/", "gh/", "app/bin/lib/strong-root.ts", "app/deploy/", "app/package.json"]);
  });

  it("one line per file and link, the whole lines sorted by UTF-8 bytes; the fixture's hash is the shared literal", () => {
    const text = copyManifest(top);
    expect(text).toBe([
      "app/bin/lib/strong-root.ts 0644 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "app/deploy/é.txt 0644 2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
      "app/package.json 0644 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "gh/bin/gh 0755 b8ce6a0b31240fe7461c73c46f6bd5641bdd352a5e668dbd9e36b278525ed1d0",
      "node/bin/a 0755 87428fc522803d31065e7bce3cf03fe475096631e5e07bbd7a0fde60c4cf25c7",
      "node/bin/l link ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
      "node/n ! 0644 d4735e3a265e16eee03f59718b9b5d03019c07d8b6c51f90da3a666eec13ab35",
      "node/n 0644 6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
      "",
    ].join("\n"));
    // The hashes of the lines, from the bytes of each entry.
    expect([EMPTY, sha("x"), sha("gh\n"), sha("a\n"), sha("a"), sha("2"), sha("1")].every((h) => text.includes(h))).toBe(true);
    // The path "node/n" comes before "node/n !", the line "node/n ! ..." before "node/n ...".
    expect(text.indexOf("node/n ! ")).toBeLessThan(text.indexOf("node/n 0644"));
    expect(sha(Buffer.from(text, "utf8"))).toBe(FIXTURE_ROOT_COPY);
  });

  it("a folder is walked, not listed; a mode change or a new file changes the hash", () => {
    mkdirSync(join(top, "node/empty"));
    expect(sha(copyManifest(top))).toBe(FIXTURE_ROOT_COPY);
    // gh/ with only an empty folder in it: no line for gh.
    rmSync(join(top, "gh/bin/gh"));
    expect(copyManifest(top)).not.toContain("gh/");
    put("gh/bin/gh", "gh\n", 0o755);
    chmodSync(join(top, "node/bin/a"), 0o644);
    expect(copyManifest(top)).toContain(`node/bin/a 0644 ${sha("a\n")}\n`);
    put("node/bin/a b", "", 0o644);
    expect(copyManifest(top)).toContain(`node/bin/a b 0644 ${EMPTY}\n`);
  });

  it("refuses a fifo in the copy list", () => {
    execFileSync("mkfifo", [join(top, "app/deploy/pipe")]);
    expect(() => copyManifest(top)).toThrow("app/deploy/pipe: not a file, a folder or a link (a device, a fifo or a socket)");
  });

  it("refuses a name with a newline or a DEL byte", () => {
    put("node/bin/x\ny", "", 0o644);
    expect(() => copyManifest(top)).toThrow('a path in the copy holds a control character: "node/bin/x\\ny"');
    rmSync(join(top, "node/bin/x\ny"));
    put("app/deploy/z\u007f", "", 0o644);
    expect(() => copyManifest(top)).toThrow('a path in the copy holds a control character: "app/deploy/z\u007f"');
  });

  it("refuses a name that is not UTF-8", () => {
    writeFileSync(Buffer.concat([Buffer.from(join(top, "node/bin/")), Buffer.from([0xff])]), "");
    expect(() => copyManifest(top)).toThrow("a path in the copy is not UTF-8");
  });

  it("refuses a missing copy list entry, and a link or a file in the middle of an entry's path", () => {
    rmSync(join(top, "app/package.json"));
    expect(() => copyManifest(top)).toThrow("the copy list entry app/package.json is missing");
    put("app/package.json", "", 0o644);
    rmSync(join(top, "app/bin"), { recursive: true });
    mkdirSync(join(top, "elsewhere/lib"), { recursive: true });
    writeFileSync(join(top, "elsewhere/lib/strong-root.ts"), "");
    symlinkSync("../elsewhere", join(top, "app/bin"));
    expect(() => copyManifest(top)).toThrow("the copy list entry app/bin/lib/strong-root.ts: app/bin is not a folder");
  });

  it("a folder entry must be a real folder, a file entry a regular file (by lstat)", () => {
    // app/deploy as a link to a folder.
    execFileSync("mv", [join(top, "app/deploy"), join(top, "deploy-elsewhere")]);
    symlinkSync("../deploy-elsewhere", join(top, "app/deploy"));
    expect(() => copyManifest(top)).toThrow("the copy list entry app/deploy/ is not a folder (a link or a file is refused)");
    rmSync(join(top, "app/deploy"));
    writeFileSync(join(top, "app/deploy"), "");
    expect(() => copyManifest(top)).toThrow("the copy list entry app/deploy/ is not a folder (a link or a file is refused)");
    rmSync(join(top, "app/deploy"));
    execFileSync("mv", [join(top, "deploy-elsewhere"), join(top, "app/deploy")]);
    rmSync(join(top, "gh"), { recursive: true });
    writeFileSync(join(top, "gh"), "");
    expect(() => copyManifest(top)).toThrow("the copy list entry gh/ is not a folder (a link or a file is refused)");
    rmSync(join(top, "gh"));
    put("gh/bin/gh", "gh\n", 0o755);
    expect(sha(copyManifest(top))).toBe(FIXTURE_ROOT_COPY);
    // app/package.json as a link to a file, then as a folder.
    rmSync(join(top, "app/package.json"));
    put("package-elsewhere.json", "", 0o644);
    symlinkSync("../package-elsewhere.json", join(top, "app/package.json"));
    expect(() => copyManifest(top)).toThrow("the copy list entry app/package.json is not a regular file (a link or a folder is refused)");
    rmSync(join(top, "app/package.json"));
    mkdirSync(join(top, "app/package.json"));
    expect(() => copyManifest(top)).toThrow("the copy list entry app/package.json is not a regular file (a link or a folder is refused)");
  });

  // A signer's check (release.mjs root-copy): the rootCopy again, from a folder or from the tar. The
  // tar is made as build.sh makes its tar; its extract goes into a temp folder of the check's own,
  // which is removed in all cases (`temp` stands for the system's temp folder here).
  describe("root-copy: the rootCopy of a folder or of a tar", () => {
    let box: string, temp: string;
    const tarOf = (name = "r.tar.gz") => {
      const f = join(box, name);
      execFileSync("tar", ["--sort=name", "--owner=0", "--group=0", "--numeric-owner", "--format=gnu", "-czf", f, "-C", top, "app", "node", "gh"]);
      return f;
    };
    beforeEach(() => {
      box = mkdtempSync(join(tmpdir(), "release-root-copy-test-"));
      temp = join(box, "temp");
      mkdirSync(temp);
    });
    afterEach(() => { rmSync(box, { recursive: true, force: true }); });

    it("the fixture folder gives the shared literal, the value of the build (rootCopyHash)", () => {
      expect(rootCopyOf(top, temp)).toEqual({ kind: "folder", hex: FIXTURE_ROOT_COPY });
      expect(rootCopyHash(top)).toBe(FIXTURE_ROOT_COPY);
      expect(readdirSync(temp)).toEqual([]);
    });

    it("a tar.gz of the fixture gives the same value; its extract is removed", () => {
      expect(rootCopyOf(tarOf(), temp)).toEqual({ kind: "tar", hex: FIXTURE_ROOT_COPY });
      expect(readdirSync(temp)).toEqual([]);
    });

    it("one changed byte in a root part changes the value", () => {
      put("app/deploy/é.txt", "y", 0o644);
      const changed = rootCopyOf(tarOf(), temp).hex;
      expect(changed).toMatch(/^[0-9a-f]{64}$/);
      expect(changed).not.toBe(FIXTURE_ROOT_COPY);
      expect(changed).toBe(rootCopyHash(top));
    });

    it("a missing part is refused, and the extract is removed; so is a folder without the write bit", () => {
      rmSync(join(top, "app/package.json"));
      const t = tarOf();
      expect(() => rootCopyOf(t, temp)).toThrow("the copy list entry app/package.json is missing");
      expect(readdirSync(temp)).toEqual([]);
      put("app/package.json", "", 0o644);
      chmodSync(join(top, "node/bin"), 0o555);
      try {
        expect(rootCopyOf(tarOf("ro.tar.gz"), temp)).toEqual({ kind: "tar", hex: FIXTURE_ROOT_COPY });
      } finally {
        chmodSync(join(top, "node/bin"), 0o755);
      }
      expect(readdirSync(temp)).toEqual([]);
    });

    it("a file that is not a .tar.gz, a broken tar and a path that is not there are refused", () => {
      writeFileSync(join(box, "r.tar"), "not a tar");
      expect(() => rootCopyOf(join(box, "r.tar"), temp)).toThrow("is not a folder or a .tar.gz file");
      writeFileSync(join(box, "broken.tar.gz"), "not a tar");
      expect(() => rootCopyOf(join(box, "broken.tar.gz"), temp)).toThrow(/^the tar could not be extracted \(tar stopped with exit code 2\) \(tar said: /);
      expect(readdirSync(temp)).toEqual([]);
      expect(() => rootCopyOf(join(box, "none"), temp)).toThrow("is not there");
    });
  });
});

// ed25519 public key blobs of the right form (not real keys): the fixed head and 32 bytes.
const ED_HEAD = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
const blob = (n: number) => Buffer.concat([ED_HEAD, Buffer.alloc(32, n)]).toString("base64");
const keyLine = (name: string, n: number) => `${name}@choibot namespaces="choibot-release" ssh-ed25519 ${blob(n)}`;
const text = (...lines: string[]) => `${lines.join("\n")}\n`;

describe("the signers file (each row of the shared table)", () => {
  it("1 key, seq 0, min 1, comments and blank lines between: ok", () => {
    const t = text("# the release signers", "", keyLine("key-1", 1), "# a comment", "", "# seq=0", "", "# min-signatures=1", "");
    expect(parseSigners(t)).toEqual({ keys: [{ name: "key-1", blob: blob(1) }], seq: 0, min: 1 });
  });

  it("2 keys, min 2: ok", () => {
    expect(parseSigners(text(keyLine("release", 1), keyLine("key-2", 2), "# seq=3", "# min-signatures=2"))).toEqual({
      keys: [{ name: "release", blob: blob(1) }, { name: "key-2", blob: blob(2) }], seq: 3, min: 2,
    });
  });

  it("a second seq line; a second min-signatures line: refused", () => {
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=0", "# min-signatures=1", "# seq=0"))).toThrow("signers line 4 is a second seq line");
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=0", "# min-signatures=1", "# min-signatures=1"))).toThrow("signers line 4 is a second min-signatures line");
  });

  it("no seq line; no min-signatures line: refused", () => {
    expect(() => parseSigners(text(keyLine("key-1", 1), "# min-signatures=1"))).toThrow('the signers file has no "# seq=<N>" line');
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=0"))).toThrow('the signers file has no "# min-signatures=<M>" line');
  });

  it("min 0; min 9; min more than the keys: refused", () => {
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=0", "# min-signatures=0"))).toThrow("min-signatures is 0: give 1 to 8");
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=0", "# min-signatures=9"))).toThrow("min-signatures is 9: give 1 to 8");
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=0", "# min-signatures=2"))).toThrow("min-signatures is 2, more than the 1 keys");
  });

  it("the same key under two names; the same name twice: refused", () => {
    expect(() => parseSigners(text(keyLine("key-1", 1), keyLine("key-2", 1), "# seq=0", "# min-signatures=1"))).toThrow("signers line 2: the key of key-2@choibot is there twice");
    expect(() => parseSigners(text(keyLine("key-1", 1), keyLine("key-1", 2), "# seq=0", "# min-signatures=1"))).toThrow("signers line 2: the name key-1@choibot is there twice");
  });

  it("an option other than namespaces=; a list of principals: refused", () => {
    const notKey = (n: number) => `signers line ${n} is not a key line of the form '<name>@choibot namespaces="choibot-release" ssh-ed25519 <key>', a comment or blank`;
    expect(() => parseSigners(text(`key-1@choibot cert-authority ssh-ed25519 ${blob(1)}`, "# seq=0", "# min-signatures=1"))).toThrow(notKey(1));
    expect(() => parseSigners(text(`key-1@choibot cert-authority,namespaces="choibot-release" ssh-ed25519 ${blob(1)}`, "# seq=0", "# min-signatures=1"))).toThrow(notKey(1));
    expect(() => parseSigners(text(`a@choibot,b@choibot namespaces="choibot-release" ssh-ed25519 ${blob(1)}`, "# seq=0", "# min-signatures=1"))).toThrow(notKey(1));
  });

  it('namespaces="other"; key type ssh-rsa; a name with upper case or 33 characters: refused', () => {
    const notKey = /signers line 1 is not a key line of the form/;
    expect(() => parseSigners(text(`key-1@choibot namespaces="other" ssh-ed25519 ${blob(1)}`, "# seq=0", "# min-signatures=1"))).toThrow(notKey);
    expect(() => parseSigners(text(`key-1@choibot namespaces="choibot-release" ssh-rsa ${blob(1)}`, "# seq=0", "# min-signatures=1"))).toThrow(notKey);
    expect(() => parseSigners(text(keyLine("Key-1", 1), "# seq=0", "# min-signatures=1"))).toThrow(notKey);
    expect(() => parseSigners(text(keyLine("k".repeat(33), 1), "# seq=0", "# min-signatures=1"))).toThrow(notKey);
    expect(parseSigners(text(keyLine("k".repeat(32), 1), "# seq=0", "# min-signatures=1")).keys[0].name).toBe("k".repeat(32));
  });

  it("9 keys: refused", () => {
    const keys = Array.from({ length: 9 }, (_, n) => keyLine(`key-${n + 1}`, n + 1));
    expect(parseSigners(text(...keys.slice(0, 8), "# seq=0", "# min-signatures=8")).keys).toHaveLength(8);
    expect(() => parseSigners(text(...keys, "# seq=0", "# min-signatures=1"))).toThrow("the signers file has more than 8 keys");
  });

  it("a seq or min-signatures line that is not of the exact form: refused", () => {
    const form = (n: number) => `signers line ${n} is not of the form "# seq=<N>" or "# min-signatures=<M>"`;
    for (const bad of ["# seq=01", "#seq=1", "# seq = 1", "#  seq=1", "# seq=", "# seq=1 ", "# seq=-1", "# seq-1", "#min-signatures=1", "# min-signatures=01", "# min-signatures = 1"]) {
      expect(() => parseSigners(text(keyLine("key-1", 1), bad, "# seq=0", "# min-signatures=1")), bad).toThrow(form(2));
    }
    // Other comments stay comments.
    expect(parseSigners(text(keyLine("key-1", 1), "# seqs=5", "# SEQ=5", "# the seq goes up", "# seq=0", "# min-signatures=1")).seq).toBe(0);
  });

  it("only lowercase seq and min-signatures lines count: a capital letter makes a plain comment (a shared case for each reader)", () => {
    expect(() => parseSigners(text(keyLine("key-1", 1), "# Seq=1", "# min-signatures=1"))).toThrow('the signers file has no "# seq=<N>" line');
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=1", "# Min-signatures=1"))).toThrow('the signers file has no "# min-signatures=<M>" line');
    const s = parseSigners(text(keyLine("key-1", 1), "# Seq=5", "# seq=0", "# min-signatures=1"));
    expect(s.seq).toBe(0);
    expect(s.min).toBe(1);
  });

  it("a CR in a line; blank space at the end of a key line; a file over 8 KiB: refused", () => {
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=0\r", "# min-signatures=1"))).toThrow("signers line 2 holds a carriage return");
    expect(() => parseSigners(text(`${keyLine("key-1", 1)} `, "# seq=0", "# min-signatures=1"))).toThrow(/signers line 1 is not a key line of the form/);
    const big = text(keyLine("key-1", 1), "# seq=0", "# min-signatures=1", `# ${"x".repeat(8192)}`);
    expect(() => parseSigners(big)).toThrow("the signers file is larger than 8192 bytes");
  });

  it("the rest of the strict form: printable ASCII only, a blank line is empty, a key is an ed25519 key, seq has at most 9 digits", () => {
    expect(() => parseSigners(text(keyLine("key-1", 1), "# é", "# seq=0", "# min-signatures=1"))).toThrow("signers line 2 holds a character that is not printable ASCII");
    expect(() => parseSigners(text(keyLine("key-1", 1), "#\tnote", "# seq=0", "# min-signatures=1"))).toThrow("signers line 2 holds a character that is not printable ASCII");
    expect(() => parseSigners(text(keyLine("key-1", 1), "  ", "# seq=0", "# min-signatures=1"))).toThrow(/signers line 2 is not a key line of the form/);
    expect(() => parseSigners(text(` ${keyLine("key-1", 1)}`, "# seq=0", "# min-signatures=1"))).toThrow(/signers line 1 is not a key line of the form/);
    const rsaHead = Buffer.concat([Buffer.from("00000007", "hex"), Buffer.from("ssh-rsa"), Buffer.alloc(40, 1)]).toString("base64");
    expect(rsaHead).toHaveLength(68);
    expect(() => parseSigners(text(`key-1@choibot namespaces="choibot-release" ssh-ed25519 ${rsaHead}`, "# seq=0", "# min-signatures=1"))).toThrow("signers line 1: the key is not an ed25519 public key");
    expect(parseSigners(text(keyLine("key-1", 1), "# seq=999999999", "# min-signatures=1")).seq).toBe(999999999);
    expect(() => parseSigners(text(keyLine("key-1", 1), "# seq=1000000000", "# min-signatures=1"))).toThrow(/signers line 2 is not of the form/);
    // The last line may have no newline.
    expect(parseSigners(`${keyLine("key-1", 1)}\n# seq=0\n# min-signatures=1`).min).toBe(1);
    expect(() => parseSigners("")).toThrow('the signers file has no "# seq=<N>" line');
  });
});

const BUILT_V2 = "2026-11-26T19:00:00Z";
// A good index v2 (the v1 fields with v 2, then the new ones), for the checks.
const v2 = (extra: Record<string, unknown> = {}) => ({
  v: 2, channel: "test", version: 840, commit: COMMIT, builtAt: BUILT_V2, file: tarName(840, COMMIT), size: 1, sha256: "a".repeat(64), arch: "x86_64", os: "ubuntu-24.04",
  node: "24.22.3", pnpm: "10.34.9", gh: "2.105.0", minFrom: 0, security: false, expires: null, claude: null,
  rootParts: ROOT_PARTS.map((r) => ({ path: r.path, sha256: "b".repeat(64), from: r.from })), revoke: [], hold: false, notes: ["One line."],
  rootCopy: "c".repeat(64), rootFloor: 0, rootRevoked: [] as number[], ...extra,
});
const V1_KEYS = ["v", "channel", "version", "commit", "builtAt", "file", "size", "sha256", "arch", "os", "node", "pnpm", "gh", "minFrom", "security", "expires", "claude", "rootParts", "revoke", "hold", "notes"];
const UPDATER_COMMIT = "5f5ccab" + "2".repeat(33);
const trustText = (seq: number, min: number) => text("# the release signers", keyLine("release", 1), keyLine("key-2", 2), `# seq=${seq}`, `# min-signatures=${min}`);

describe("two chips: the names and the checks", () => {
  it("one table of two chips; the x86_64 names are the names of before", () => {
    expect(Object.keys(ARCHES)).toEqual(["x86_64", "aarch64"]);
    expect(ARCHES.x86_64).toEqual({ tar: "x64", index: "index.json", indexV2: "index-v2.json" });
    expect(ARCHES.aarch64).toEqual({ tar: "arm64", index: "index-arm64.json", indexV2: "index-v2-arm64.json" });
    expect(tarName(840, COMMIT)).toBe(`choibot-840-${COMMIT.slice(0, 12)}-linux-x64.tar.gz`);
    expect(tarName(840, COMMIT, "x86_64")).toBe(tarName(840, COMMIT));
    expect(tarName(840, COMMIT, "aarch64")).toBe(`choibot-840-${COMMIT.slice(0, 12)}-linux-arm64.tar.gz`);
  });
  it("a third value is refused: the tar's name, the facts, the index", () => {
    for (const bad of ["riscv64", "arm64", "amd64", "x64", "", "AARCH64", null, 1]) {
      expect(() => tarName(840, COMMIT, bad as string)).toThrow(`arch is not one of x86_64, aarch64: ${JSON.stringify(bad)}`);
      expect(() => checkFacts({ ...facts, arch: bad })).toThrow(`arch is not one of x86_64, aarch64: ${JSON.stringify(bad)}`);
      expect(() => checkIndexV2(v2({ arch: bad }))).toThrow("v, arch or os is wrong");
    }
    expect(() => tarName(840, COMMIT, "toString")).toThrow("arch is not one of");
    expect(() => checkIndexV2(v2({ arch: "__proto__" }))).toThrow("v, arch or os is wrong");
    expect(checkFacts({ ...facts, arch: "aarch64" }).arch).toBe("aarch64");
  });
  it("notes-of: the notes of the x86_64 release of the same commit, published; nothing else", () => {
    const pub = (extra: Record<string, unknown> = {}) => Buffer.from(`${JSON.stringify(v2({ expires: "2027-01-25T19:00:00Z", notes: ["Line one.", "Line two."], ...extra }), null, 2)}\n`);
    expect(notesOf(pub(), "840", COMMIT, "test")).toEqual(["Line one.", "Line two."]);
    expect(notesOf(pub(), 840, COMMIT, "test")).toEqual(["Line one.", "Line two."]);
    expect(() => notesOf(pub({ arch: "aarch64", file: tarName(840, COMMIT, "aarch64") }), "840", COMMIT, "test")).toThrow('the index is of the chip "aarch64": give the x86_64 index-v2.json');
    expect(() => notesOf(pub(), "841", COMMIT, "test")).toThrow(`not of version 841 at ${COMMIT}`);
    expect(() => notesOf(pub(), "840", "1".repeat(40), "test")).toThrow("not of version 840");
    expect(() => notesOf(pub(), "840", COMMIT, "stable")).toThrow("the x86_64 index is of the channel test, not stable");
    expect(() => notesOf(pub({ expires: null }), "840", COMMIT, "test")).toThrow("the x86_64 index has no end time");
    expect(() => notesOf(pub({ notes: ["feat(x): a subject"] }), "840", COMMIT, "test")).toThrow("is a commit subject");
    expect(() => notesOf(pub({ arch: "riscv64" }), "840", COMMIT, "test")).toThrow("v, arch or os is wrong");
    expect(() => notesOf(Buffer.from("{"), "840", COMMIT, "test")).toThrow("the x86_64 index is not JSON");
    expect(() => notesOf(Buffer.alloc(64 * 1024 + 1, 32), "840", COMMIT, "test")).toThrow("the x86_64 index is larger than");
    const dir = mkdtempSync(join(tmpdir(), "release-notes-of-"));
    try {
      const tool = join(process.cwd(), "scripts", "release", "release.mjs");
      const run = (...args: string[]) => spawnSync(process.execPath, [tool, "notes-of", ...args], { encoding: "utf8", timeout: 60_000 });
      writeFileSync(join(dir, "index-v2.json"), pub());
      expect(run(join(dir, "index-v2.json"), "840", COMMIT, "test")).toMatchObject({ status: 0, stdout: "Line one.\nLine two.\n" });
      expect(run(join(dir, "index-v2.json"), "840", COMMIT)).toMatchObject({ status: 1, stderr: expect.stringContaining("usage: release.mjs notes-of") });
      expect(run(dir, "840", COMMIT, "test")).toMatchObject({ status: 1, stderr: expect.stringContaining("is not a file of at most") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("index v2: built from the stage, and checked", () => {
  let stage: string;
  let out: string;
  const put = (p: string, bytes: string, mode = 0o644) => {
    mkdirSync(join(stage, p, ".."), { recursive: true });
    writeFileSync(join(stage, p), bytes);
    chmodSync(join(stage, p), mode);
  };
  const name = tarName(840, COMMIT);
  const f = { ...facts, file: name, sudoers: "choibot ALL=(choibot-agent) NOPASSWD: /usr/local/bin/choibot-agent-exec\n" };
  beforeEach(() => {
    stage = mkdtempSync(join(tmpdir(), "release-v2-stage-"));
    out = mkdtempSync(join(tmpdir(), "release-v2-out-"));
    for (const { from } of ROOT_PARTS) if (from) put(from, `text of ${from}`);
    put("node/bin/node", "elf", 0o755);
    put("gh/bin/gh", "elf", 0o755);
    put("app/bin/lib/strong-root.ts", "// strong root");
    put("app/package.json", '{"type":"module"}');
    writeFileSync(join(out, name), "the tar's bytes");
  });
  afterEach(() => {
    rmSync(stage, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });

  it("the v1 fields with v 2, then rootCopy, rootFloor, rootRevoked; no updater and no trust when not given", () => {
    const i = checkIndexV2(indexV2(f, join(out, name), stage, { rootFloor: 0, rootRevoked: [] }));
    expect(Object.keys(i)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked"]);
    const v1 = indexJson(f, join(out, name), stage);
    expect(i).toEqual({ ...v1, v: 2, rootCopy: sha(copyManifest(stage)), rootFloor: 0, rootRevoked: [] });
    expect(i.rootCopy).toMatch(/^[0-9a-f]{64}$/);
  });

  it("security: false in both when not given; given, true in v2 only, and index.json keeps false", () => {
    const o = { rootFloor: 0, rootRevoked: [] };
    expect(checkIndexV2(indexV2(f, join(out, name), stage, o)).security).toBe(false);
    expect(checkIndexV2(indexV2(f, join(out, name), stage, { ...o, security: false })).security).toBe(false);
    const i = checkIndexV2(indexV2(f, join(out, name), stage, { ...o, security: true }));
    const v1 = checkIndex(indexJson(f, join(out, name), stage));
    expect(v1.security).toBe(false);
    expect(i).toEqual({ ...v1, v: 2, security: true, rootCopy: sha(copyManifest(stage)), rootFloor: 0, rootRevoked: [] });
    expect(Object.keys(i)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked"]);
    // v1 takes no other value; v2 takes true or false, and no other type.
    for (const bad of [true, "false", 0, null]) expect(() => checkIndex({ ...v1, security: bad })).toThrow("a field of a later phase is set");
    for (const bad of ["true", 1, 0, null, undefined]) expect(() => checkIndexV2(v2({ security: bad }))).toThrow("security is not true or false");
    // The other fields of a later phase stay refused in both.
    for (const bad of [{ minFrom: 1 }, { claude: "1.2.3" }, { hold: true }, { revoke: [3] }]) {
      expect(() => checkIndex({ ...v1, ...bad })).toThrow("a field of a later phase is set");
      expect(() => checkIndexV2(v2({ security: true, ...bad }))).toThrow("a field of a later phase is set");
    }
  });

  it("updater: only when the stage has the file, and then it needs the commit", () => {
    expect(() => indexV2(f, join(out, name), stage, { rootFloor: 0, rootRevoked: [], updaterCommit: UPDATER_COMMIT })).toThrow("an updater commit is given, and the stage has no app/deploy/choibot-update");
    put("app/deploy/choibot-update", "#!/usr/bin/python3\n", 0o755);
    expect(() => indexV2(f, join(out, name), stage, { rootFloor: 0, rootRevoked: [] })).toThrow("the stage has app/deploy/choibot-update, and no updater commit is given");
    expect(() => indexV2(f, join(out, name), stage, { rootFloor: 0, rootRevoked: [], updaterCommit: "5f5ccab" })).toThrow("the updater commit is not a full commit id (40 hex)");
    const i = checkIndexV2(indexV2(f, join(out, name), stage, { rootFloor: 3, rootRevoked: [5, 7], updaterCommit: UPDATER_COMMIT }));
    expect(Object.keys(i)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked", "updater"]);
    expect(i.updater).toEqual({ sha256: sha("#!/usr/bin/python3\n"), size: 19, commit: UPDATER_COMMIT });
    expect(Object.keys(i.updater)).toEqual(["sha256", "size", "commit"]);
    // The updater is in the copy too (through app/deploy/).
    expect(copyManifest(stage)).toContain(`app/deploy/choibot-update 0755 ${sha("#!/usr/bin/python3\n")}\n`);
  });

  it("updater: refused when app/deploy/choibot-update or app/deploy is not what lstat wants", () => {
    const o = { rootFloor: 0, rootRevoked: [], updaterCommit: UPDATER_COMMIT };
    put("updater-elsewhere", "#!/usr/bin/python3\n", 0o755);
    symlinkSync("../../updater-elsewhere", join(stage, "app/deploy/choibot-update"));
    expect(() => indexV2(f, join(out, name), stage, o)).toThrow("app/deploy/choibot-update is not a regular file");
    rmSync(join(stage, "app/deploy/choibot-update"));
    mkdirSync(join(stage, "app/deploy/choibot-update"));
    expect(() => indexV2(f, join(out, name), stage, o)).toThrow("app/deploy/choibot-update is not a regular file");
    rmSync(join(stage, "app/deploy/choibot-update"), { recursive: true });
    // app/deploy as a link to a folder that holds an updater: the manifest refuses it first.
    execFileSync("mv", [join(stage, "app/deploy"), join(stage, "deploy-elsewhere")]);
    put("deploy-elsewhere/choibot-update", "#!/usr/bin/python3\n", 0o755);
    symlinkSync("../deploy-elsewhere", join(stage, "app/deploy"));
    expect(() => indexV2(f, join(out, name), stage, o)).toThrow("the copy list entry app/deploy/ is not a folder (a link or a file is refused)");
  });

  it("trust: the block from the signers text, last; with the updater before it", () => {
    put("app/deploy/choibot-update", "#!/usr/bin/python3\n", 0o755);
    const t = trustText(1, 2);
    const i = checkIndexV2(indexV2(f, join(out, name), stage, { rootFloor: 0, rootRevoked: [], updaterCommit: UPDATER_COMMIT, trust: t }));
    expect(Object.keys(i)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked", "updater", "trust"]);
    expect(i.trust).toEqual({ seq: 1, minSignatures: 2, signers: t });
    expect(Object.keys(i.trust)).toEqual(["seq", "minSignatures", "signers"]);
    rmSync(join(stage, "app/deploy/choibot-update"));
    const j = checkIndexV2(indexV2(f, join(out, name), stage, { rootFloor: 0, rootRevoked: [], trust: t }));
    expect(Object.keys(j)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked", "trust"]);
    expect(() => indexV2(f, join(out, name), stage, { rootFloor: 0, rootRevoked: [], trust: "# seq=1\n" })).toThrow('the signers file has no "# min-signatures=<M>" line');
  });

  it("checkIndexV2: the key order, with the optional keys absent or in place", () => {
    expect(checkIndexV2(v2()).v).toBe(2);
    expect(() => checkIndexV2({ ...v2(), v: 1 })).toThrow("v, arch or os is wrong");
    const { rootCopy, ...noCopy } = v2();
    expect(rootCopy).toBeDefined();
    expect(() => checkIndexV2(noCopy)).toThrow(/the index has the fields/);
    const trust = { seq: 1, minSignatures: 2, signers: trustText(1, 2) };
    const updater = { sha256: "d".repeat(64), size: 19, commit: UPDATER_COMMIT };
    expect(Object.keys(checkIndexV2(v2({ updater, trust })))).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked", "updater", "trust"]);
    const { trust: _t, updater: _u, ...base } = v2({ updater, trust });
    expect(() => checkIndexV2({ ...base, trust, updater })).toThrow(/the index has the fields/);
    expect(() => checkIndexV2({ ...v2(), extra: 1 })).toThrow(/the index has the fields/);
    expect(() => checkIndexV2([])).toThrow("the index is not an object");
  });

  it("checkIndexV2: rootFloor, rootRevoked", () => {
    expect(checkIndexV2(v2({ rootFloor: 840, rootRevoked: [1, 2, 839] })).rootFloor).toBe(840);
    expect(() => checkIndexV2(v2({ rootFloor: 841 }))).toThrow("rootFloor is not a whole number from 0 to the version 840");
    expect(() => checkIndexV2(v2({ rootFloor: -1 }))).toThrow("rootFloor is not a whole number from 0 to the version 840");
    expect(() => checkIndexV2(v2({ rootFloor: "3" }))).toThrow("rootFloor is not a whole number from 0 to the version 840");
    expect(() => checkIndexV2(v2({ rootRevoked: [5, 4] }))).toThrow("rootRevoked is not in strictly ascending order");
    expect(() => checkIndexV2(v2({ rootRevoked: [4, 4] }))).toThrow("rootRevoked is not in strictly ascending order");
    expect(checkIndexV2(v2({ rootRevoked: Array.from({ length: 64 }, (_, n) => n + 1) })).rootRevoked).toHaveLength(64);
    expect(() => checkIndexV2(v2({ rootRevoked: Array.from({ length: 65 }, (_, n) => n + 1) }))).toThrow("rootRevoked is not a list of at most 64 release numbers");
    expect(() => checkIndexV2(v2({ rootRevoked: [840] }))).toThrow("rootRevoked: 840 is not a release number from 1 to 839");
    expect(() => checkIndexV2(v2({ rootRevoked: [0] }))).toThrow("rootRevoked: 0 is not a release number from 1 to 839");
    expect(() => checkIndexV2(v2({ rootRevoked: ["3"] }))).toThrow('rootRevoked: "3" is not a release number from 1 to 839');
    expect(() => checkIndexV2(v2({ rootCopy: "C".repeat(64) }))).toThrow("rootCopy is not a SHA-256");
  });

  it("checkIndexV2: the updater form", () => {
    const u = { sha256: "d".repeat(64), size: 19, commit: UPDATER_COMMIT };
    expect(checkIndexV2(v2({ updater: u })).updater).toEqual(u);
    expect(() => checkIndexV2(v2({ updater: { size: 19, sha256: u.sha256, commit: u.commit } }))).toThrow("updater has not exactly the fields sha256, size, commit");
    expect(() => checkIndexV2(v2({ updater: null }))).toThrow("updater has not exactly the fields sha256, size, commit");
    for (const bad of [{ ...u, sha256: ["d".repeat(64)] }, { ...u, size: 0 }, { ...u, size: 1.5 }, { ...u, commit: "5f5ccab" }]) {
      expect(() => checkIndexV2(v2({ updater: bad }))).toThrow("updater: sha256, size or commit is wrong");
    }
  });

  it("checkIndexV2: the trust block and its signers text agree", () => {
    const t = (seq: number, minSignatures: number, signers: unknown) => v2({ trust: { seq, minSignatures, signers } });
    expect(checkIndexV2(t(1, 2, trustText(1, 2))).trust.seq).toBe(1);
    expect(() => checkIndexV2(t(2, 2, trustText(1, 2)))).toThrow('trust: the signers text holds "# seq=1", not the seq 2 of the block');
    expect(() => checkIndexV2(t(1, 1, trustText(1, 2)))).toThrow('trust: the signers text holds "# min-signatures=2", not the minSignatures 1 of the block');
    expect(() => checkIndexV2(t(0, 1, trustText(0, 1)))).toThrow("trust: seq is not a whole number of 1 or more");
    expect(() => checkIndexV2(t(1, 9, trustText(1, 2)))).toThrow("trust: minSignatures is not a whole number from 1 to 8");
    expect(() => checkIndexV2(t(1, 0, trustText(1, 2)))).toThrow("trust: minSignatures is not a whole number from 1 to 8");
    expect(() => checkIndexV2(t(1, 2, 5))).toThrow("trust: signers is not text");
    expect(() => checkIndexV2(t(1, 3, trustText(1, 3)))).toThrow("trust: min-signatures is 3, more than the 2 keys");
    expect(() => checkIndexV2(v2({ trust: { minSignatures: 2, seq: 1, signers: trustText(1, 2) } }))).toThrow("trust has not exactly the fields seq, minSignatures, signers");
  });
});

describe("the join of several signatures", () => {
  let keys: string;
  const blobOf = (k: string) => readFileSync(join(keys, `${k}.pub`), "utf8").split(" ")[1];
  const signers = (names: string[], seq: number, min: number) =>
    text(...names.map((k) => `key-${k.slice(1)}@choibot namespaces="choibot-release" ssh-ed25519 ${blobOf(k)}`), `# seq=${seq}`, `# min-signatures=${min}`);
  // Signs the bytes with a test key of the temp folder, as a release signer does.
  const sign = (k: string, bytes: Buffer) => {
    const file = join(keys, "data");
    rmSync(`${file}.sig`, { force: true });
    writeFileSync(file, bytes);
    execFileSync("ssh-keygen", ["-Y", "sign", "-f", join(keys, k), "-n", "choibot-release", file], { stdio: ["ignore", "ignore", "ignore"], timeout: 30_000 });
    const sig = readFileSync(`${file}.sig`, "utf8");
    rmSync(`${file}.sig`);
    return sig;
  };
  const bytes = (i: object) => Buffer.from(`${JSON.stringify(i, null, 2)}\n`);
  beforeAll(() => {
    keys = mkdtempSync(join(tmpdir(), "release-keys-"));
    for (const k of ["k1", "k2", "k3"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", k, "-f", join(keys, k)], { stdio: ["ignore", "ignore", "ignore"], timeout: 30_000 });
  });
  afterAll(() => { rmSync(keys, { recursive: true, force: true }); });

  it("the signers of now want 1, one signature: ok (real ssh-keygen; its temp folders are removed)", () => {
    const index = bytes(v2());
    const sig = sign("k1", index);
    const tmp = mkdtempSync(join(tmpdir(), "release-join-tmp-"));
    const before = process.env.TMPDIR;
    try {
      // The verify makes its files in the temp folder: one that does not exist stops it.
      process.env.TMPDIR = join(tmp, "none");
      expect(() => joinSigs(index, signers(["k1"], 0, 1), [{ principal: "key-1@choibot", sig }])).toThrow(/ENOENT/);
      process.env.TMPDIR = tmp;
      expect(joinSigs(index, signers(["k1"], 0, 1), [{ principal: "key-1@choibot", sig }])).toEqual({ v: 1, sigs: [{ principal: "key-1@choibot", sig }] });
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the signers of now want 2, one signature: refused", () => {
    const index = bytes(v2());
    expect(() => joinSigs(index, signers(["k1", "k2"], 0, 2), [{ principal: "key-1@choibot", sig: sign("k1", index) }])).toThrow("the signers of now need 2 signatures, and 1 verify");
  });

  it("a trust block that wants 2: refused with k1 only, ok with k1 and k2", () => {
    const index = bytes(v2({ trust: { seq: 1, minSignatures: 2, signers: signers(["k1", "k2"], 1, 2) } }));
    const now = signers(["k1"], 0, 1);
    const s1 = { principal: "key-1@choibot", sig: sign("k1", index) };
    const s2 = { principal: "key-2@choibot", sig: sign("k2", index) };
    expect(() => joinSigs(index, now, [s1])).toThrow("the signers of the trust block need 2 signatures, and 1 verify");
    expect(joinSigs(index, now, [s1, s2])).toEqual({ v: 1, sigs: [s1, s2] });
  });

  it("one signers file for each generation a server can still hold: the threshold of each file holds (real ssh-keygen)", () => {
    // Two changes in a row: a server can hold seq 0 or seq 1; the trust block brings seq 2.
    const seq0 = signers(["k1"], 0, 1);
    const seq1 = signers(["k1", "k2"], 1, 2);
    const index = bytes(v2({ trust: { seq: 2, minSignatures: 2, signers: signers(["k1", "k3"], 2, 2) } }));
    const s1 = { principal: "key-1@choibot", sig: sign("k1", index) };
    const s2 = { principal: "key-2@choibot", sig: sign("k2", index) };
    const s3 = { principal: "key-3@choibot", sig: sign("k3", index) };
    const files = [{ name: "seq0", text: seq0 }, { name: "seq1", text: seq1 }];
    // The oldest file alone takes k1 and k3, but a server that holds seq 1 would not take the release.
    expect(joinSigs(index, seq0, [s1, s3]).sigs).toHaveLength(2);
    expect(() => joinSigs(index, files, [s1, s3])).toThrow(/^the signers of seq1 need 2 signatures, and 1 verify$/);
    expect(joinSigs(index, files, [s1, s2, s3])).toEqual({ v: 1, sigs: [s1, s2, s3] });
    // The order of the files does not matter; each signature must verify with one file or the trust block.
    expect(joinSigs(index, [...files].reverse(), [s1, s2, s3]).sigs).toHaveLength(3);
    const other = { principal: "key-2@choibot", sig: sign("k2", bytes(v2({ rootFloor: 1 }))) };
    expect(() => joinSigs(index, files, [s1, other, s3])).toThrow("the signature of key-2@choibot does not verify with any given signers file or the signers of the trust block");
    expect(() => joinSigs(bytes(v2()), [{ name: "seq1", text: seq1 }], [{ principal: "key-3@choibot", sig: sign("k3", bytes(v2())) }])).toThrow("the signature of key-3@choibot does not verify with the signers of seq1");
  });

  describe("several signers files, with a stand-in verify", () => {
    const armor = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
    const two = [{ principal: "key-1@choibot", sig: armor }, { principal: "key-2@choibot", sig: armor }];
    const yes = () => true;
    const withTrust = (t: string) => { const p = parseSigners(t); return bytes(v2({ trust: { seq: p.seq, minSignatures: p.min, signers: t } })); };

    it("two files with one seq: refused; no file: refused; a file that breaks a rule is named", () => {
      const a = signers(["k1"], 1, 1);
      const b = signers(["k1", "k2"], 1, 2);
      expect(() => joinSigs(bytes(v2()), [{ name: "a", text: a }, { name: "b", text: b }], two, yes)).toThrow("the signers files a and b both have the seq 1: give one file for each generation");
      expect(() => joinSigs(bytes(v2()), [], two, yes)).toThrow("give at least one signers file");
      expect(() => joinSigs(bytes(v2()), [{ name: "a", text: a }, { name: "c", text: "# seq=0\n" }], two, yes)).toThrow('c: the signers file has no "# min-signatures=<M>" line');
    });

    it("the trust rules hold against the newest file (the highest seq), whatever the order", () => {
      const old = { name: "old", text: signers(["k1"], 0, 1) };
      const newest = { name: "newest", text: signers(["k1", "k2"], 2, 2) };
      for (const files of [[old, newest], [newest, old]]) {
        expect(() => joinSigs(withTrust(signers(["k1", "k2"], 1, 2)), files, two, yes)).toThrow(/^the trust block has the seq 1, below the seq 2 of the signers of newest$/);
        expect(() => joinSigs(withTrust(`# another comment\n${newest.text}`), files, two, yes)).toThrow(/^the trust block has the seq 2 of the signers of newest, with another text$/);
        expect(() => joinSigs(withTrust(signers(["k1", "k2"], 3, 1)), files, two, yes)).toThrow(/^the trust block lowers min-signatures from 2 to 1 \(the signers of newest\); the updater never applies it$/);
        expect(joinSigs(withTrust(newest.text), files, two, yes).sigs).toHaveLength(2);
        expect(joinSigs(withTrust(signers(["k1", "k2"], 3, 2)), files, two, yes).sigs).toHaveLength(2);
      }
    });
  });

  it("index-v2.json in another form than index-v2 writes (a hand edit, other spaces, a key twice): refused before any verify", () => {
    const armor = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
    const one = [{ principal: "key-1@choibot", sig: armor }];
    const now = signers(["k1"], 0, 1);
    const calls: string[] = [];
    const yes = (_s: string, p: string) => { calls.push(p); return true; };
    const good = bytes(v2()).toString("utf8");
    expect(joinSigs(Buffer.from(good), now, one, yes).sigs).toHaveLength(1);
    calls.length = 0;
    const forms = [
      `${JSON.stringify(v2())}\n`,
      good.trimEnd(),
      `${good}\n`,
      good.replace(/\n/g, "\r\n"),
      good.replace('"channel": "test"', '"channel":  "test"'),
      good.replace('"rootFloor": 0,', '"rootFloor": 1,\n  "rootFloor": 0,'),
      good.replace('"channel": "test"', '"channel": "t\\u0065st"'),
    ];
    for (const bad of forms) {
      expect(bad).not.toBe(good);
      expect(JSON.parse(bad)).toEqual(v2());
      expect(() => joinSigs(Buffer.from(bad), now, one, yes), JSON.stringify(bad.slice(0, 40))).toThrow("index-v2.json is not in the exact form that index-v2 writes (JSON with 2 spaces, one newline at the end): make it again with index-v2; do not edit it");
    }
    expect(calls).toEqual([]);
  });

  it("the same principal twice: refused", () => {
    const index = bytes(v2());
    const s = { principal: "key-1@choibot", sig: sign("k1", index) };
    expect(() => joinSigs(index, signers(["k1"], 0, 1), [s, s])).toThrow("key-1@choibot is given twice");
  });

  it("a signature over other bytes: refused by its principal", () => {
    const index = bytes(v2());
    const other = sign("k1", bytes(v2({ rootFloor: 1 })));
    expect(() => joinSigs(index, signers(["k1"], 0, 1), [{ principal: "key-1@choibot", sig: other }])).toThrow("the signature of key-1@choibot does not verify with the signers of now");
    const withTrust = bytes(v2({ trust: { seq: 1, minSignatures: 1, signers: signers(["k2"], 1, 1) } }));
    expect(() => joinSigs(withTrust, signers(["k1"], 0, 1), [{ principal: "key-1@choibot", sig: other }])).toThrow("the signature of key-1@choibot does not verify with the signers of now or the signers of the trust block");
  });

  it("a valid signature from a principal that the signers file does not hold: refused", () => {
    const index = bytes(v2());
    const s2 = sign("k2", index);
    // A good signature of k2; the signers of now hold only key-1.
    expect(() => joinSigs(index, signers(["k1"], 0, 1), [{ principal: "key-2@choibot", sig: s2 }])).toThrow("the signature of key-2@choibot does not verify with the signers of now");
    // The key of k2 is in the file as key-2; the same signature under a name that is not there, or under key-1.
    expect(() => joinSigs(index, signers(["k1", "k2"], 0, 1), [{ principal: "key-9@choibot", sig: s2 }])).toThrow("the signature of key-9@choibot does not verify with the signers of now");
    expect(() => joinSigs(index, signers(["k1", "k2"], 0, 1), [{ principal: "key-1@choibot", sig: s2 }])).toThrow("the signature of key-1@choibot does not verify with the signers of now");
    expect(joinSigs(index, signers(["k1", "k2"], 0, 1), [{ principal: "key-2@choibot", sig: s2 }]).sigs).toHaveLength(1);
  });

  it("the call of ssh-keygen (a stand-in first on PATH): 0600 files, the index on stdin, exit 0 / 255 / other", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-standin-"));
    const bin = join(dir, "bin");
    const rec = join(dir, "rec");
    mkdirSync(bin);
    mkdirSync(rec);
    // The stand-in records its arguments, the modes of its files and folder, and its stdin; it
    // exits with the code of rec/code ("kill": a signal) after it writes rec/err to its stderr.
    writeFileSync(join(dir, "standin.cjs"), [
      'const fs = require("node:fs"), path = require("node:path");',
      `const rec = ${JSON.stringify(rec)};`,
      "const a = process.argv.slice(2), at = (k) => a[a.indexOf(k) + 1];",
      'const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8).padStart(4, "0");',
      'fs.writeFileSync(path.join(rec, "call.json"), JSON.stringify({ args: a, modes: [mode(at("-f")), mode(at("-s")), mode(path.dirname(at("-f")))], signers: fs.readFileSync(at("-f"), "utf8"), sig: fs.readFileSync(at("-s"), "utf8"), stdin: fs.readFileSync(0).toString("base64") }));',
      'if (fs.existsSync(path.join(rec, "err"))) fs.writeSync(2, fs.readFileSync(path.join(rec, "err")));',
      'const code = fs.readFileSync(path.join(rec, "code"), "utf8");',
      'if (code === "kill") process.kill(process.pid, "SIGKILL");',
      "process.exit(Number(code));",
    ].join("\n"));
    writeFileSync(join(bin, "ssh-keygen"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "standin.cjs"))} "$@"\n`);
    chmodSync(join(bin, "ssh-keygen"), 0o755);
    const index = bytes(v2());
    const now = signers(["k1"], 0, 1);
    const sig = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
    const one = [{ principal: "key-1@choibot", sig }];
    const before = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${before}`;
      writeFileSync(join(rec, "code"), "0");
      expect(joinSigs(index, now, one)).toEqual({ v: 1, sigs: one });
      const call = JSON.parse(readFileSync(join(rec, "call.json"), "utf8"));
      const tmp = dirname(call.args[3]);
      expect(call.args).toEqual(["-Y", "verify", "-f", join(tmp, "signers"), "-I", "key-1@choibot", "-n", "choibot-release", "-s", join(tmp, "sig")]);
      expect(call.modes).toEqual(["0600", "0600", "0700"]);
      expect(call.signers).toBe(now);
      expect(call.sig).toBe(sig);
      expect(Buffer.from(call.stdin, "base64").equals(index)).toBe(true);
      expect(existsSync(tmp)).toBe(false);

      // 255: the normal refusal, without the error output.
      writeFileSync(join(rec, "code"), "255");
      writeFileSync(join(rec, "err"), "Signature verification failed\n");
      expect(() => joinSigs(index, now, one)).toThrow(/^the signature of key-1@choibot does not verify with the signers of now$/);

      // Another code, or a signal: an error with the start of the error output, control characters made spaces.
      writeFileSync(join(rec, "code"), "1");
      writeFileSync(join(rec, "err"), `line one\n\u001b[31mline two\u0007${"x".repeat(400)}`);
      let message = "";
      try { joinSigs(index, now, one); } catch (e) { message = (e as Error).message; }
      expect(message).toMatch(/^ssh-keygen stopped with exit code 1 \(ssh-keygen said: line one \[31mline two x+\)$/);
      expect(message.match(/(x+)\)$/)![1].length).toBe(300 - "line one\n\u001b[31mline two\u0007".length);
      writeFileSync(join(rec, "code"), "kill");
      rmSync(join(rec, "err"));
      expect(() => joinSigs(index, now, one)).toThrow(/^ssh-keygen stopped with the signal SIGKILL$/);

      // No ssh-keygen on PATH.
      process.env.PATH = rec;
      expect(() => joinSigs(index, now, one)).toThrow(/^ssh-keygen could not run: spawnSync ssh-keygen ENOENT$/);
    } finally {
      process.env.PATH = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("9 signatures: refused", () => {
    const index = bytes(v2());
    const sig = sign("k1", index);
    const nine = Array.from({ length: 9 }, (_, n) => ({ principal: `key-${n + 1}@choibot`, sig }));
    expect(() => joinSigs(index, signers(["k1"], 0, 1), nine)).toThrow("give 1 to 8 signatures, not 9");
  });

  it("the forms, with a stand-in verify: the principal, the armor, the index, the 16 KiB cap", () => {
    const index = bytes(v2());
    const now = signers(["k1"], 0, 1);
    const calls: string[] = [];
    const yes = (s: string, p: string, g: string, i: Buffer) => { calls.push(`${p} ${s === now ? "now" : "trust"} ${i.equals(index)}`); return true; };
    const armor = (body: string) => `-----BEGIN SSH SIGNATURE-----\n${body}\n-----END SSH SIGNATURE-----\n`;
    expect(joinSigs(index, now, [{ principal: "key-1@choibot", sig: armor("AAAA") }], yes).sigs).toHaveLength(1);
    expect(calls).toEqual(["key-1@choibot now true"]);
    expect(() => joinSigs(index, now, [], yes)).toThrow("give 1 to 8 signatures, not 0");
    for (const p of ["Key-1@choibot", "a@choibot,b@choibot", "key-1@other", "key-1", `${"k".repeat(33)}@choibot`]) {
      expect(() => joinSigs(index, now, [{ principal: p, sig: armor("AAAA") }], yes)).toThrow(`${JSON.stringify(p)} is not a principal of the form <name>@choibot`);
    }
    expect(() => joinSigs(index, now, [{ principal: "key-1@choibot", sig: "AAAA" }], yes)).toThrow("the signature of key-1@choibot is not an armored SSH signature");
    expect(() => joinSigs(bytes({ ...v2(), v: 1 }), now, [{ principal: "key-1@choibot", sig: armor("AAAA") }], yes)).toThrow("v, arch or os is wrong");
    expect(() => joinSigs(Buffer.from("not json"), now, [{ principal: "key-1@choibot", sig: armor("AAAA") }], yes)).toThrow("index-v2.json is not JSON");
    const big = Array.from({ length: 6 }, (_, n) => ({ principal: `key-${n + 1}@choibot`, sig: armor("A".repeat(3000)) }));
    expect(() => joinSigs(index, now, big, yes)).toThrow("index-v2.json.sigs is larger than 16384 bytes");
    expect(() => joinSigs(index, "# seq=0\n", [{ principal: "key-1@choibot", sig: armor("AAAA") }], yes)).toThrow('the signers file has no "# min-signatures=<M>" line');
  });

  describe("a trust block that the updater never applies: refused before any verify", () => {
    const armor = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
    const two = [{ principal: "key-1@choibot", sig: armor }, { principal: "key-2@choibot", sig: armor }];
    const join2 = (trust: string, now: string) => {
      const calls: string[] = [];
      const yes = (_s: string, p: string) => { calls.push(p); return true; };
      const t = parseSigners(trust);
      const run = () => joinSigs(bytes(v2({ trust: { seq: t.seq, minSignatures: t.min, signers: trust } })), now, two, yes);
      return { run, calls };
    };

    it("a lower min-signatures: refused", () => {
      const { run, calls } = join2(signers(["k1", "k2"], 3, 1), signers(["k1", "k2"], 2, 2));
      expect(run).toThrow(/^the trust block lowers min-signatures from 2 to 1; the updater never applies it$/);
      expect(calls).toEqual([]);
    });

    it("a seq below the seq of now: refused", () => {
      const { run, calls } = join2(signers(["k1", "k2"], 1, 2), signers(["k1", "k2"], 2, 2));
      expect(run).toThrow(/^the trust block has the seq 1, below the seq 2 of the signers of now$/);
      expect(calls).toEqual([]);
    });

    it("the seq of now with another text: refused", () => {
      const now = signers(["k1", "k2"], 2, 2);
      const { run, calls } = join2(`# another comment\n${now}`, now);
      expect(run).toThrow(/^the trust block has the seq 2 of the signers of now, with another text$/);
      expect(calls).toEqual([]);
    });

    it("the seq of now with the same text (a later build carries the latest block again): ok", () => {
      const now = signers(["k1", "k2"], 2, 2);
      const { run, calls } = join2(now, now);
      expect(run().sigs).toHaveLength(2);
      expect(calls).toEqual(["key-1@choibot", "key-1@choibot", "key-2@choibot", "key-2@choibot"]);
    });
  });

  it("the commands: index-v2, join-sigs, signers, root-copy", () => {
    let tool = join(process.cwd(), "scripts", "release", "release.mjs");
    const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", timeout: 60_000 });
    const stage = mkdtempSync(join(tmpdir(), "release-cli-stage-"));
    const out = mkdtempSync(join(tmpdir(), "release-cli-out-"));
    try {
      const put = (p: string, b: string, mode = 0o644) => { mkdirSync(join(stage, p, ".."), { recursive: true }); writeFileSync(join(stage, p), b); chmodSync(join(stage, p), mode); };
      for (const { from } of ROOT_PARTS) if (from) put(from, `text of ${from}`);
      put("node/bin/node", "elf", 0o755);
      put("gh/bin/gh", "elf", 0o755);
      put("app/bin/lib/strong-root.ts", "// strong root");
      put("app/package.json", '{"type":"module"}');
      const name = tarName(840, COMMIT);
      writeFileSync(join(out, name), "the tar's bytes");
      writeFileSync(join(out, "facts.json"), JSON.stringify({ ...facts, file: name, sudoers: "choibot ALL=(choibot-agent) NOPASSWD: /usr/local/bin/choibot-agent-exec\n" }));
      const trust = join(keys, "trust");
      writeFileSync(trust, signers(["k1", "k2"], 1, 2));
      tool = treeTool(readFileSync(trust, "utf8"));
      const now = join(keys, "now");
      writeFileSync(now, signers(["k1"], 0, 1));

      expect(run("signers", trust)).toMatchObject({ status: 0, stdout: "1 2 2\n" });
      expect(run("signers", join(keys, "k1.pub"))).toMatchObject({ status: 1, stderr: expect.stringContaining("✖ signers line 1 is not a key line") });

      expect(run("index-v2", out, join(out, "facts.json"), stage, "--revoke", "3,x")).toMatchObject({ status: 1, stderr: expect.stringContaining('--revoke is not a list of release numbers: "3,x"') });
      expect(run("index-v2", out, join(out, "facts.json"), stage, "--root-floor", "x")).toMatchObject({ status: 1, stderr: expect.stringContaining('--root-floor is not a whole number: "x"') });
      expect(run("index-v2", out, join(out, "facts.json"), stage, "--revoke", "5,4")).toMatchObject({ status: 1, stderr: expect.stringContaining("rootRevoked is not in strictly ascending order") });
      expect(run("index-v2", out, join(out, "facts.json"), stage, "--other", "1")).toMatchObject({ status: 1, stderr: expect.stringContaining("--other is not an option of index-v2") });
      expect(existsSync(join(out, "index-v2.json"))).toBe(false);

      const r = run("index-v2", out, join(out, "facts.json"), stage, "--root-floor", "3", "--revoke", "5,7", "--trust", trust);
      expect(r).toMatchObject({ status: 0 });
      const raw = readFileSync(join(out, "index-v2.json"));
      const i = JSON.parse(raw.toString("utf8"));
      expect(Object.keys(i)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked", "trust"]);
      expect(i).toMatchObject({ v: 2, security: false, rootFloor: 3, rootRevoked: [5, 7], rootCopy: sha(copyManifest(stage)), trust: { seq: 1, minSignatures: 2 } });
      expect(existsSync(join(out, "index.json"))).toBe(false);

      // --security has no value, and it sets that one field.
      const index2 = (...args: string[]) => run("index-v2", out, join(out, "facts.json"), stage, "--root-floor", "3", "--revoke", "5,7", ...args, "--trust", trust);
      expect(index2("--security", "--security")).toMatchObject({ status: 1, stderr: expect.stringContaining("--security is given twice") });
      expect(index2("--security", "true")).toMatchObject({ status: 1, stderr: expect.stringContaining("usage: release.mjs index-v2") });
      expect(readFileSync(join(out, "index-v2.json"))).toEqual(raw);
      expect(index2("--security")).toMatchObject({ status: 0 });
      expect(JSON.parse(readFileSync(join(out, "index-v2.json"), "utf8"))).toEqual({ ...i, security: true });
      expect(index2()).toMatchObject({ status: 0 });
      expect(readFileSync(join(out, "index-v2.json"))).toEqual(raw);

      // root-copy: the stage, and a tar of it as build.sh makes it, give the rootCopy of the index.
      const tarFile = join(keys, name);
      execFileSync("tar", ["--sort=name", "--owner=0", "--group=0", "--numeric-owner", "--format=gnu", "-czf", tarFile, "-C", stage, "app", "node", "gh"]);
      expect(run("root-copy", stage)).toMatchObject({ status: 0, stdout: `${i.rootCopy}\n` });
      expect(run("root-copy", tarFile, "--index", join(out, "index-v2.json"))).toMatchObject({ status: 0, stdout: `tar    ${i.rootCopy}\nindex  ${i.rootCopy}\n`, stderr: "" });
      const otherIndex = join(keys, "other-index-v2.json");
      const other = "0".repeat(64);
      writeFileSync(otherIndex, `${JSON.stringify({ ...i, rootCopy: other }, null, 2)}\n`);
      expect(run("root-copy", tarFile, "--index", otherIndex)).toMatchObject({ status: 1, stdout: `tar    ${i.rootCopy}\nindex  ${other}\n`, stderr: `✖ the root copy of the tar is ${i.rootCopy}, the index names ${other}\n` });
      writeFileSync(otherIndex, "{}\n");
      expect(run("root-copy", tarFile, "--index", otherIndex)).toMatchObject({ status: 1, stdout: "", stderr: `✖ ${otherIndex} has no rootCopy (64 lowercase hex)\n` });
      expect(run("root-copy")).toMatchObject({ status: 1, stderr: expect.stringContaining("usage: release.mjs root-copy <a tar.gz or a folder> [--index <index-v2.json>]") });

      writeFileSync(join(keys, "s1"), sign("k1", raw));
      writeFileSync(join(keys, "s2"), sign("k2", raw));
      expect(run("join-sigs", out, "--signers", now, `key-1@choibot=${join(keys, "s1")}`)).toMatchObject({ status: 1, stderr: expect.stringContaining("the signers of the trust block need 2 signatures, and 1 verify") });
      writeFileSync(join(keys, "later"), signers(["k1", "k2"], 2, 2));
      expect(run("join-sigs", out, "--signers", join(keys, "later"), `key-1@choibot=${join(keys, "s1")}`, `key-2@choibot=${join(keys, "s2")}`)).toMatchObject({ status: 1, stderr: expect.stringContaining(`the trust block has the seq 1, below the seq 2 of the signers of ${join(keys, "later")}`) });
      // --signers once for each generation: each file's threshold holds, and the trust rules against the newest.
      writeFileSync(join(keys, "seq1"), signers(["k1", "k2"], 1, 2));
      expect(run("join-sigs", out, "--signers", now, "--signers", now, `key-1@choibot=${join(keys, "s1")}`)).toMatchObject({ status: 1, stderr: expect.stringContaining(`the signers files ${now} and ${now} both have the seq 0`) });
      expect(run("join-sigs", out, "--signers", now, "--signers", join(keys, "seq1"), `key-1@choibot=${join(keys, "s1")}`)).toMatchObject({ status: 1, stderr: expect.stringContaining(`the signers of ${join(keys, "seq1")} need 2 signatures, and 1 verify`) });
      expect(run("join-sigs", out, "--signers", now, "--signers")).toMatchObject({ status: 1, stderr: expect.stringContaining("--signers needs a value") });
      expect(existsSync(join(out, "index-v2.json.sigs"))).toBe(false);
      expect(run("join-sigs", out, "--signers", now, "--signers", join(keys, "seq1"), `key-1@choibot=${join(keys, "s1")}`, `key-2@choibot=${join(keys, "s2")}`)).toMatchObject({ status: 0 });
      rmSync(join(out, "index-v2.json.sigs"));
      expect(run("join-sigs", out, "--signers", now, `key-1@choibot=${join(keys, "s1")}`, `key-2@choibot=${join(keys, "s2")}`)).toMatchObject({ status: 0 });
      const sigsText = readFileSync(join(out, "index-v2.json.sigs"), "utf8");
      expect(sigsText.endsWith("}\n")).toBe(true);
      expect(sigsText.indexOf("\n")).toBe(sigsText.length - 1);
      expect(JSON.parse(sigsText)).toEqual({ v: 1, sigs: [{ principal: "key-1@choibot", sig: readFileSync(join(keys, "s1"), "utf8") }, { principal: "key-2@choibot", sig: readFileSync(join(keys, "s2"), "utf8") }] });
      expect(readdirSync(out).sort()).toEqual(["facts.json", "index-v2.json", "index-v2.json.sigs", name].sort());
    } finally {
      rmSync(stage, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("index-v2 --trust: a file that is not byte-equal to the signers file of the tool's own tree is refused, before anything is written", () => {
    const stage = mkdtempSync(join(tmpdir(), "release-trust-stage-"));
    const out = mkdtempSync(join(tmpdir(), "release-trust-out-"));
    try {
      const put = (p: string, b: string, mode = 0o644) => { mkdirSync(join(stage, p, ".."), { recursive: true }); writeFileSync(join(stage, p), b); chmodSync(join(stage, p), mode); };
      for (const { from } of ROOT_PARTS) if (from) put(from, `text of ${from}`);
      put("node/bin/node", "elf", 0o755);
      put("gh/bin/gh", "elf", 0o755);
      put("app/bin/lib/strong-root.ts", "// strong root");
      put("app/package.json", '{"type":"module"}');
      const name = tarName(840, COMMIT);
      writeFileSync(join(out, name), "the tar's bytes");
      writeFileSync(join(out, "facts.json"), JSON.stringify({ ...facts, file: name, sudoers: "choibot ALL=(choibot-agent) NOPASSWD: /usr/local/bin/choibot-agent-exec\n" }));
      const own = signers(["k1", "k2"], 1, 2);
      const other = join(keys, "trust-other");
      writeFileSync(other, signers(["k1", "k2"], 2, 2));
      const same = join(keys, "trust-same");
      writeFileSync(same, own);
      const index = (tool: string, trust: string) => spawnSync(process.execPath, [tool, "index-v2", out, join(out, "facts.json"), stage, "--trust", trust], { encoding: "utf8", timeout: 60_000 });
      const refusal = { status: 1, stderr: "✖ the --trust file is not byte-equal to deploy/local/release-signers of this tree\n" };
      expect(index(treeTool(own), other)).toMatchObject(refusal);
      expect(index(treeTool(null), same)).toMatchObject(refusal); // a tree without the file
      expect(index(treeTool(`${own}# more\n`), same)).toMatchObject(refusal);
      expect(readdirSync(out)).toEqual(["facts.json", name].sort());
      expect(index(treeTool(own), same)).toMatchObject({ status: 0 });
    } finally {
      rmSync(stage, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  // The second chip (aarch64): its own tar name and index names; the files of x86_64 keep theirs.
  describe("two chips: the commands", () => {
    let tool = join(process.cwd(), "scripts", "release", "release.mjs");
    const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", timeout: 60_000 });
    const sudoers = "choibot ALL=(choibot-agent) NOPASSWD: /usr/local/bin/choibot-agent-exec\n";
    let stage: string, out: string;
    const put = (p: string, b: string, mode = 0o644) => { mkdirSync(join(stage, p, ".."), { recursive: true }); writeFileSync(join(stage, p), b); chmodSync(join(stage, p), mode); };
    beforeEach(() => {
      stage = mkdtempSync(join(tmpdir(), "release-chip-stage-"));
      out = mkdtempSync(join(tmpdir(), "release-chip-out-"));
      for (const { from } of ROOT_PARTS) if (from) put(from, `text of ${from}`);
      put("node/bin/node", "elf", 0o755);
      put("gh/bin/gh", "elf", 0o755);
      put("app/bin/lib/strong-root.ts", "// strong root");
      put("app/package.json", '{"type":"module"}');
    });
    afterEach(() => {
      rmSync(stage, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    });

    it("aarch64: index-arm64.json, index-v2-arm64.json and index-v2-arm64.json.sigs, signed as today (same namespace, same signers file)", () => {
      const name = tarName(840, COMMIT, "aarch64");
      expect(name).toBe(`choibot-840-${COMMIT.slice(0, 12)}-linux-arm64.tar.gz`);
      writeFileSync(join(out, name), "the tar's bytes");
      writeFileSync(join(out, "facts.json"), JSON.stringify({ ...facts, arch: "aarch64", file: name, sudoers }));
      expect(run("index", out, join(out, "facts.json"), stage)).toMatchObject({ status: 0 });
      expect(run("index-v2", out, join(out, "facts.json"), stage, "--root-floor", "3")).toMatchObject({ status: 0 });
      expect(readdirSync(out).sort()).toEqual(["facts.json", "index-arm64.json", "index-v2-arm64.json", name].sort());
      const v1 = JSON.parse(readFileSync(join(out, "index-arm64.json"), "utf8"));
      const raw = readFileSync(join(out, "index-v2-arm64.json"));
      const i = JSON.parse(raw.toString("utf8"));
      expect([v1.arch, v1.file, i.arch, i.file, i.os]).toEqual(["aarch64", name, "aarch64", name, "ubuntu-24.04"]);
      expect(Object.keys(i)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked"]);

      const now = join(keys, "now-chip");
      writeFileSync(now, signers(["k1", "k2"], 0, 2));
      writeFileSync(join(keys, "c1"), sign("k1", raw));
      writeFileSync(join(keys, "c2"), sign("k2", raw));
      const pairs = [`key-1@choibot=${join(keys, "c1")}`, `key-2@choibot=${join(keys, "c2")}`];
      // The x86_64 names (the default) are not there: nothing is written.
      expect(run("join-sigs", out, "--signers", now, ...pairs)).toMatchObject({ status: 1, stderr: expect.stringContaining("index-v2.json") });
      expect(run("join-sigs", out, "--arch", "riscv64", "--signers", now, ...pairs)).toMatchObject({ status: 1, stderr: expect.stringContaining('arch is not one of x86_64, aarch64: "riscv64"') });
      // The minimum count holds as for x86_64: one signature of two is refused.
      expect(run("join-sigs", out, "--arch", "aarch64", "--signers", now, pairs[0])).toMatchObject({ status: 1, stderr: expect.stringContaining(`the signers of ${now} need 2 signatures, and 1 verify`) });
      expect(readdirSync(out)).not.toContain("index-v2-arm64.json.sigs");
      expect(run("join-sigs", out, "--arch", "aarch64", "--signers", now, ...pairs)).toMatchObject({ status: 0 });
      expect(readdirSync(out).sort()).toEqual(["facts.json", "index-arm64.json", "index-v2-arm64.json", "index-v2-arm64.json.sigs", name].sort());
      // The signatures verify with the namespace of today, and the signed bytes hold the chip.
      const sigs = JSON.parse(readFileSync(join(out, "index-v2-arm64.json.sigs"), "utf8"));
      expect(sigs.sigs.map((x: { principal: string }) => x.principal)).toEqual(["key-1@choibot", "key-2@choibot"]);
      const signersFile = join(keys, "now-chip-verify");
      writeFileSync(signersFile, signers(["k1", "k2"], 0, 2));
      writeFileSync(join(keys, "c1.sig"), sigs.sigs[0].sig);
      expect(spawnSync("ssh-keygen", ["-Y", "verify", "-f", signersFile, "-I", "key-1@choibot", "-n", "choibot-release", "-s", join(keys, "c1.sig")], { input: raw, timeout: 30_000 }).status).toBe(0);
      expect(raw.toString("utf8")).toContain('  "arch": "aarch64",\n');
    });

    it("aarch64 with the trust block of the x86_64 index: the same block, byte for byte; joined as today", () => {
      const trust = join(keys, "trust-chip");
      writeFileSync(trust, signers(["k1", "k2"], 1, 2));
      tool = treeTool(readFileSync(trust, "utf8"));
      const x = tarName(840, COMMIT);
      writeFileSync(join(out, x), "the x86_64 tar's bytes");
      writeFileSync(join(out, "facts-x.json"), JSON.stringify({ ...facts, file: x, sudoers }));
      expect(run("index-v2", out, join(out, "facts-x.json"), stage, "--root-floor", "3", "--trust", trust)).toMatchObject({ status: 0 });
      const xi = JSON.parse(readFileSync(join(out, "index-v2.json"), "utf8"));
      // The workflow writes .trust.signers of the x86_64 index as it is (jq -j) and gives it to --trust.
      const again = join(keys, "trust-chip-again");
      writeFileSync(again, xi.trust.signers);
      const a = tarName(840, COMMIT, "aarch64");
      writeFileSync(join(out, a), "the tar's bytes");
      writeFileSync(join(out, "facts-a.json"), JSON.stringify({ ...facts, arch: "aarch64", file: a, sudoers }));
      expect(run("index-v2", out, join(out, "facts-a.json"), stage, "--root-floor", "3", "--trust", again)).toMatchObject({ status: 0 });
      const raw = readFileSync(join(out, "index-v2-arm64.json"));
      const ai = JSON.parse(raw.toString("utf8"));
      expect(ai.trust).toEqual(xi.trust);
      expect(ai.trust.signers).toBe(readFileSync(trust, "utf8"));
      expect(Object.keys(ai)).toEqual([...V1_KEYS, "rootCopy", "rootFloor", "rootRevoked", "trust"]);
      const now = join(keys, "now-chip-trust");
      writeFileSync(now, signers(["k1", "k2"], 0, 2));
      writeFileSync(join(keys, "t1"), sign("k1", raw));
      writeFileSync(join(keys, "t2"), sign("k2", raw));
      const pairs = [`key-1@choibot=${join(keys, "t1")}`, `key-2@choibot=${join(keys, "t2")}`];
      expect(run("join-sigs", out, "--arch", "aarch64", "--signers", now, pairs[0])).toMatchObject({ status: 1 });
      expect(run("join-sigs", out, "--arch", "aarch64", "--signers", now, ...pairs)).toMatchObject({ status: 0 });
    });

    it("an index of one chip never passes as the other: renamed, its arch or its file changed, it is refused", () => {
      const name = tarName(840, COMMIT, "aarch64");
      writeFileSync(join(out, name), "the tar's bytes");
      writeFileSync(join(out, "facts.json"), JSON.stringify({ ...facts, arch: "aarch64", file: name, sudoers }));
      expect(run("index-v2", out, join(out, "facts.json"), stage)).toMatchObject({ status: 0 });
      const raw = readFileSync(join(out, "index-v2-arm64.json"));
      const i = JSON.parse(raw.toString("utf8"));
      const now = join(keys, "now-cross");
      writeFileSync(now, signers(["k1", "k2"], 0, 2));
      // The aarch64 index under the x86_64 name: join-sigs reads its chip and stops.
      writeFileSync(join(out, "index-v2.json"), raw);
      writeFileSync(join(keys, "x1"), sign("k1", raw));
      writeFileSync(join(keys, "x2"), sign("k2", raw));
      expect(run("join-sigs", out, "--arch", "x86_64", "--signers", now, `key-1@choibot=${join(keys, "x1")}`, `key-2@choibot=${join(keys, "x2")}`)).toMatchObject({ status: 1, stderr: expect.stringContaining('index-v2.json is of the chip "aarch64", not x86_64') });
      expect(existsSync(join(out, "index-v2.json.sigs"))).toBe(false);
      // Its arch or its file changed: the check of every reader of index v2 refuses it.
      expect(() => checkIndexV2({ ...i, arch: "x86_64" })).toThrow(`file is not ${tarName(840, COMMIT)}`);
      expect(() => checkIndexV2({ ...i, file: tarName(840, COMMIT) })).toThrow(`file is not ${name}`);
      expect(() => checkIndexV2({ ...i, arch: "riscv64" })).toThrow("v, arch or os is wrong");
      expect(() => checkIndexV2({ ...i, arch: "arm64" })).toThrow("v, arch or os is wrong");
      // An x86_64 index with the chip of the other: refused the same way.
      expect(() => checkIndexV2(v2({ arch: "aarch64" }))).toThrow(`file is not ${name}`);
      expect(() => checkIndexV2(v2({ arch: "aarch64", file: name }))).not.toThrow();
    });

    it("aarch64 never has the updater of a hosted server; a third chip is refused by each command", () => {
      const name = tarName(840, COMMIT, "aarch64");
      writeFileSync(join(out, name), "the tar's bytes");
      writeFileSync(join(out, "facts.json"), JSON.stringify({ ...facts, arch: "aarch64", file: name, sudoers }));
      expect(run("index-v2", out, join(out, "facts.json"), stage, "--updater-commit", UPDATER_COMMIT)).toMatchObject({ status: 1, stderr: expect.stringContaining("an updater commit is given, and the stage has no app/deploy/choibot-update") });
      put("app/deploy/choibot-update", "#!/usr/bin/python3\n", 0o755);
      expect(run("index-v2", out, join(out, "facts.json"), stage, "--updater-commit", UPDATER_COMMIT)).toMatchObject({ status: 1, stderr: expect.stringContaining("an aarch64 release has no app/deploy/choibot-update (the updater runs on x86_64 only)") });
      expect(() => checkIndexV2(v2({ arch: "aarch64", file: name, updater: { sha256: "d".repeat(64), size: 19, commit: UPDATER_COMMIT } }))).toThrow("an aarch64 index has no updater (the updater runs on x86_64 only)");
      for (const bad of ["riscv64", "arm64", "amd64", "x64", "", "X86_64"]) {
        writeFileSync(join(out, "facts.json"), JSON.stringify({ ...facts, arch: bad, file: name, sudoers }));
        expect(run("index", out, join(out, "facts.json"), stage)).toMatchObject({ status: 1, stderr: expect.stringContaining(`arch is not one of x86_64, aarch64: ${JSON.stringify(bad)}`) });
        expect(run("index-v2", out, join(out, "facts.json"), stage)).toMatchObject({ status: 1, stderr: expect.stringContaining(`arch is not one of x86_64, aarch64: ${JSON.stringify(bad)}`) });
      }
      expect(readdirSync(out).sort()).toEqual(["facts.json", name].sort());
    });

    // Fixed point 1: the files of x86_64 do not change. main 5c010b2e's release.mjs and this one, on
    // the same facts, tar and stage, write the same bytes (the facts with or without "arch"). The
    // public tree has no such commit: there the case is skipped.
    const BASE = "5c010b2e";
    const hasBase = spawnSync("git", ["-C", process.cwd(), "cat-file", "-e", `${BASE}^{commit}`]).status === 0;
    it.skipIf(!hasBase)("x86_64: index.json, index-v2.json, index-v2.json.sigs and the tar's name are byte for byte those of main 5c010b2e", async () => {
      const old = join(mkdtempSync(join(tmpdir(), "release-main-")), "release.mjs");
      writeFileSync(old, execFileSync("git", ["-C", process.cwd(), "show", `${BASE}:scripts/release/release.mjs`]));
      try {
        const oldMod = await import(pathToFileURL(old).href);
        expect(oldMod.tarName(840, COMMIT)).toBe(tarName(840, COMMIT));
        expect(oldMod.tarName(840, COMMIT)).toBe(tarName(840, COMMIT, "x86_64"));
        put("app/deploy/choibot-update", "#!/usr/bin/python3\n", 0o755);
        const name = tarName(840, COMMIT);
        const trust = join(keys, "trust-p1");
        writeFileSync(trust, signers(["k1", "k2"], 1, 2));
        const now = join(keys, "now-p1");
        writeFileSync(now, signers(["k1", "k2"], 0, 2));
        const made = (mjs: string, f: Record<string, unknown>) => {
          const dir = mkdtempSync(join(tmpdir(), "release-p1-out-"));
          writeFileSync(join(dir, name), "the tar's bytes");
          writeFileSync(join(dir, "facts.json"), JSON.stringify({ ...f, file: name, sudoers, notes: ["One line.", "Two."], expires: "2027-02-24T19:00:00Z" }));
          const r = (...a: string[]) => spawnSync(process.execPath, [mjs, ...a], { encoding: "utf8", timeout: 60_000 });
          expect(r("index", dir, join(dir, "facts.json"), stage)).toMatchObject({ status: 0 });
          expect(r("index-v2", dir, join(dir, "facts.json"), stage, "--root-floor", "3", "--revoke", "5,7", "--updater-commit", UPDATER_COMMIT, "--trust", trust, "--security")).toMatchObject({ status: 0 });
          const raw = readFileSync(join(dir, "index-v2.json"));
          writeFileSync(join(keys, "p1"), sign("k1", raw));
          writeFileSync(join(keys, "p2"), sign("k2", raw));
          expect(r("join-sigs", dir, "--signers", now, `key-1@choibot=${join(keys, "p1")}`, `key-2@choibot=${join(keys, "p2")}`)).toMatchObject({ status: 0 });
          return dir;
        };
        const was = made(old, facts);
        const dirs = [made(tool, facts), made(tool, { ...facts, arch: "x86_64" })];
        try {
          for (const now2 of dirs) {
            expect(readdirSync(now2).sort()).toEqual(readdirSync(was).sort());
            expect(readdirSync(now2).sort()).toEqual(["facts.json", "index-v2.json", "index-v2.json.sigs", "index.json", name].sort());
            for (const f of ["index.json", "index-v2.json"]) expect(readFileSync(join(now2, f)).equals(readFileSync(join(was, f))), f).toBe(true);
            // The signatures differ each time (ssh-keygen); the .sigs file's form and principals do not.
            const sig = (d: string) => JSON.parse(readFileSync(join(d, "index-v2.json.sigs"), "utf8")).sigs.map((x: { principal: string }) => x.principal);
            expect(sig(now2)).toEqual(sig(was));
          }
          expect(JSON.parse(readFileSync(join(was, "index-v2.json"), "utf8"))).toMatchObject({ arch: "x86_64", file: name, security: true, updater: { commit: UPDATER_COMMIT } });
        } finally {
          for (const d of [was, ...dirs]) rmSync(d, { recursive: true, force: true });
        }
      } finally {
        rmSync(dirname(old), { recursive: true, force: true });
      }
    });
  });
});
