// server/agents/uploadSweep.test.ts — the clean-up of old uploads: which names, which folders (both
// layouts), never through a link, and the timer. Each test has its own temp workspace, records and
// clone folders: the sweep takes them all from its deps and reads nothing from the environment.
import { execFileSync } from "node:child_process";
import {
  chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { unlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveDraft, takeDrafts } from "../chief/queue/answerImages.js";
import { QueueStore } from "../chief/queue/store.js";
import { WORK_FOLDER } from "../chief/leads/workfolder.js";
import { names, repoFoldersToRead } from "../names.mjs";
import type { CloneFolders } from "./agentclone.js";
import { fdPath, openDirIn } from "./nofollow.js";
import type { AgentRecord } from "./store.js";
import { EXT_BY_TYPE, FILE_EXTS, saveAgentUpload, uploadDirs, uploadName } from "./upload.js";
import { UPLOAD_KEEP_MS, startUploadSweep, sweepUploads, type UploadSweepDeps } from "./uploadSweep.js";

const FOLDER = names().repoFolder;
const DAY = 86_400_000;
const MIN = 60_000;
const OLD = UPLOAD_KEEP_MS + MIN;
const NOW = Date.now();
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);

let root: string;
let ws: string;
let recs: AgentRecord[];
let lines: string[];
let clones: CloneFolders | null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "upload-sweep-"));
  ws = join(root, "ws");
  mkdirSync(ws);
  recs = [];
  lines = [];
  clones = null;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

const rec = (id: string, worktree: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
const deps = (o: Partial<UploadSweepDeps> = {}): UploadSweepDeps => ({
  agents: { list: async () => recs }, workspaceDir: ws, clones, now: () => NOW, log: (s) => { lines.push(s); }, ...o,
});
const age = (path: string, ms: number): void => utimesSync(path, (NOW - ms) / 1000, (NOW - ms) / 1000);
function put(dir: string, name: string, ms = OLD, data: string | Buffer = "data"): string {
  mkdirSync(dir, { recursive: true, mode: 0o750 }); // no group write, whatever the umask
  const p = join(dir, name);
  writeFileSync(p, data);
  age(p, ms);
  return p;
}
const ups = (worktree: string, folder = FOLDER): string => join(worktree, folder, "uploads");
const ls = (d: string): string[] => readdirSync(d).sort();
// The open files of this process that are in the test's folder.
const open = (): string[] => readdirSync("/proc/self/fd").flatMap((fd) => {
  try { const to = readlinkSync(`/proc/self/fd/${fd}`); return to.startsWith(root) ? [to] : []; } catch { return []; }
});
// The layout with separate users: the console's own uploads folder, with one folder for each agent.
function cloneLayout(): CloneFolders {
  const homes = join(root, "homes");
  clones = { clones: join(homes, "clones"), uploads: join(homes, "uploads"), settings: join(homes, "settings") };
  for (const d of Object.values(clones)) { mkdirSync(d, { recursive: true }); chmodSync(d, 0o750); }
  return clones;
}

describe("uploadName: exactly the names that the upload route writes", () => {
  it("takes each type of the route's lists with the stem of that type", () => {
    for (const ext of Object.values(EXT_BY_TYPE)) {
      expect(uploadName(`screenshot-1764100000000-0.${ext}`)).toEqual({ ext, picture: true });
      expect(uploadName(`file-1764100000000-0.${ext}`)).toBeNull();
    }
    for (const ext of FILE_EXTS) {
      expect(uploadName(`file-1764100000000-12.${ext}`)).toEqual({ ext, picture: false });
      expect(uploadName(`screenshot-1764100000000-12.${ext}`)).toBeNull();
    }
  });
  it("takes the names that the route's own function makes", async () => {
    const wt = join(root, "wt");
    mkdirSync(wt);
    for (const ext of [...Object.values(EXT_BY_TYPE), ...FILE_EXTS]) {
      const path = await saveAgentUpload(rec("a1", wt), Buffer.from("x"), ext);
      expect(uploadName(path.slice(path.lastIndexOf("/") + 1))).toEqual({ ext, picture: !FILE_EXTS.has(ext) });
    }
  });
  it.each([
    "", "notes.txt", "screenshot-1.png", "screenshot-1-1.svg", "screenshot-1-1.html", "file-1-1.png", "screenshot-1-1.png.bak", "screenshot-1-1.PNG",
    "screenshot-1-1.png\n", " screenshot-1-1.png", "x-screenshot-1-1.png", "screenshot-1-1-1.png", "screenshot--1.png", "screenshot-a-1.png",
    "screenshot-1-1", "screenshot-1-1.", "../screenshot-1-1.png", "a/screenshot-1-1.png", "screenshot-1-1.constructor", "file-1-1.constructor", "Screenshot-1-1.png",
  ])("refuses %j", (name) => { expect(uploadName(name)).toBeNull(); });
});

describe("uploadDirs: where the uploads of a record are", () => {
  it("a worktree: the uploads folder in each per-repo folder that the console reads", () => {
    expect(uploadDirs(rec("a1", "/w/a1"))).toEqual(repoFoldersToRead().map((f) => ({ base: "/w/a1", rel: [f, "uploads"] })));
  });
  it("an own clone: uploads/<id> of AGENT_HOME_ROOT, never the clone", () => {
    const homes = join(root, "homes");
    for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242", AGENT_HOME_ROOT: homes })) vi.stubEnv(k, v);
    expect(uploadDirs(rec("a1", join(homes, "clones", "a1"), { clone: true }))).toEqual([{ base: join(homes, "uploads"), rel: ["a1"] }]);
    expect(uploadDirs(rec("../clones", "/w/x", { clone: true }))).toEqual([]);
  });
  it("is empty with no worktree, a relative one, or a clone with no clone folders", () => {
    vi.stubEnv("AGENT_HOME_ROOT", "");
    expect(uploadDirs(rec("a1", ""))).toEqual([]);
    expect(uploadDirs(rec("a1", "some/where"))).toEqual([]);
    expect(uploadDirs({ ...rec("a1", ""), worktree: undefined as unknown as string })).toEqual([]);
    expect(uploadDirs(rec("a1", "/w/a1", { clone: true }))).toEqual([]);
  });
});

describe("openDirIn: a folder below a base, never through a link, and nothing made", () => {
  it("opens the last part for reading; the base can be a link", async () => {
    put(join(root, "a", "b"), "one");
    symlinkSync(join(root, "a"), join(root, "alias"));
    for (const [base, rel] of [[join(root, "a"), ["b"]], [join(root, "alias"), ["b"]]] as const) {
      const dir = await openDirIn(base, [...rel]);
      expect(readdirSync(fdPath(dir!))).toEqual(["one"]);
      await dir!.close();
    }
  });
  it("a missing part, or a missing base, is null; nothing is made", async () => {
    mkdirSync(join(root, "a"));
    expect(await openDirIn(join(root, "a"), ["b", "c"])).toBeNull();
    expect(await openDirIn(join(root, "none"), ["b"])).toBeNull();
    expect(ls(join(root, "a"))).toEqual([]);
    expect(existsSync(join(root, "none"))).toBe(false);
  });
  it("a link or a file at any part is refused and named", async () => {
    mkdirSync(join(root, "real", "b"), { recursive: true });
    mkdirSync(join(root, "a"));
    symlinkSync(join(root, "real"), join(root, "a", "mid"));
    symlinkSync(join(root, "none"), join(root, "a", "dangling"));
    writeFileSync(join(root, "a", "file"), "x");
    await expect(openDirIn(join(root, "a"), ["mid", "b"])).rejects.toThrow(`[chief] ${join(root, "a", "mid")} is a symlink or not a dir; refused`);
    for (const last of ["mid", "dangling", "file"]) await expect(openDirIn(join(root, "a"), [last])).rejects.toThrow(/is a symlink or not a dir; refused/);
    await expect(openDirIn(join(root, "a", "file"), ["b"])).rejects.toThrow(/is a symlink or not a dir; refused/);
  });
  it("a part is one name: no separator, no step up", async () => {
    mkdirSync(join(root, "a", "b"), { recursive: true });
    for (const bad of ["..", ".", "", "a/b", "../a"]) await expect(openDirIn(root, [bad])).rejects.toThrow(/not the name of a folder/);
  });
});

describe("sweepUploads: which files go", () => {
  it("a file goes after 7 days, not before; one line says the count and the size", async () => {
    const wt = join(root, "wt");
    recs = [rec("a1", wt)];
    put(ups(wt), "screenshot-1-1.png", UPLOAD_KEEP_MS - MIN);
    put(ups(wt), "screenshot-1-2.png", UPLOAD_KEEP_MS + MIN, Buffer.alloc(1024 * 1024));
    put(ups(wt), "file-1-3.pdf", UPLOAD_KEEP_MS + MIN, Buffer.alloc(512 * 1024));
    expect(await sweepUploads(deps())).toEqual({ files: 2, bytes: 1536 * 1024 });
    expect(ls(ups(wt))).toEqual(["screenshot-1-1.png"]);
    expect(lines).toEqual(["[uploads] removed 2 files (1.5 MB) older than 7 days"]);
    // The next round has nothing to do and says nothing.
    lines = [];
    expect(await sweepUploads(deps())).toEqual({ files: 0, bytes: 0 });
    expect(lines).toEqual([]);
  });
  it("a big folder: each old file goes in one round, though the folder is read while files go", async () => {
    for (let i = 0; i < 1000; i++) put(ups(ws), `file-1-${i}.txt`, i % 10 === 0 ? DAY : OLD);
    expect((await sweepUploads(deps())).files).toBe(900);
    expect(ls(ups(ws))).toHaveLength(100);
  });
  it("a strange name stays, however old", async () => {
    const strange = ["screenshot-1.png", "screenshot-1-1.svg", "file-1-1.png", "screenshot-1-1.png.bak", "notes.txt", "screenshot-1-1.pdf"].sort();
    for (const n of strange) put(ups(ws), n, 400 * DAY);
    expect(await sweepUploads(deps())).toEqual({ files: 0, bytes: 0 });
    expect(ls(ups(ws))).toEqual(strange);
    expect(lines).toEqual([]);
  });
  it("only regular files: a link with a good name stays and so does its target, a folder with a good name too", async () => {
    const target = put(join(root, "other"), "screenshot-1-1.png");
    mkdirSync(ups(ws), { recursive: true });
    symlinkSync(target, join(ups(ws), "screenshot-1-1.png"));
    const inner = put(join(ups(ws), "screenshot-1-2.png"), "screenshot-1-3.png");
    age(dirname(inner), OLD);
    put(ups(ws), "screenshot-1-4.png");
    expect((await sweepUploads(deps())).files).toBe(1);
    expect(ls(ups(ws))).toEqual(["screenshot-1-1.png", "screenshot-1-2.png"]);
    expect(lstatSync(join(ups(ws), "screenshot-1-1.png")).isSymbolicLink()).toBe(true);
    expect(existsSync(target) && existsSync(inner)).toBe(true);
  });
  it("a pipe and a socket with a good name stay, and the round ends", async () => {
    const pipe = join(ups(ws), "screenshot-1-1.png");
    const sock = join(ups(ws), "file-1-2.md");
    const old = put(ups(ws), "screenshot-1-3.png");
    execFileSync("mkfifo", [pipe]);
    const s = createServer();
    await new Promise<void>((ok) => { s.listen(sock, ok); });
    try {
      for (const p of [pipe, sock]) age(p, OLD);
      const before = open();
      expect((await sweepUploads(deps())).files).toBe(1);
      expect(open()).toEqual(before);
      expect([existsSync(old), lstatSync(pipe).isFIFO(), lstatSync(sock).isSocket()]).toEqual([false, true, true]);
      expect(lines).toEqual(["[uploads] removed 1 file (0.0 MB) older than 7 days"]);
    } finally {
      await new Promise((ok) => s.close(ok));
    }
  });
  it("the other folders beside uploads are not touched", async () => {
    const stay = ["previews", "tickets"].map((d) => put(join(ws, FOLDER, d), "screenshot-1-1.png"));
    stay.push(put(join(ws, FOLDER), "screenshot-1-1.png"), put(ws, "screenshot-1-1.png"), put(join(ws, "uploads"), "screenshot-1-1.png"));
    put(ups(ws), "screenshot-1-1.png");
    expect((await sweepUploads(deps())).files).toBe(1);
    for (const p of stay) expect(existsSync(p)).toBe(true);
    expect(existsSync(ups(ws))).toBe(true); // the empty folder stays
  });
  it("a file that a program has open goes, and the program still reads it", async () => {
    const p = put(ups(ws), "file-1-1.txt", OLD, "still here");
    const fd = openSync(p, "r");
    try {
      expect((await sweepUploads(deps())).files).toBe(1);
      expect(existsSync(p)).toBe(false);
      expect(readFileSync(fd, "utf8")).toBe("still here");
    } finally {
      closeSync(fd);
    }
  });
  it("a file with a second name somewhere else: that name stays", async () => {
    const p = put(ups(ws), "screenshot-1-1.png", OLD, "two names");
    linkSync(p, join(root, "kept.png"));
    expect((await sweepUploads(deps())).files).toBe(1);
    expect(readFileSync(join(root, "kept.png"), "utf8")).toBe("two names");
  });
});

describe("sweepUploads: which folders", () => {
  it("each record (a closed one, a lead), the workspace folder and each work folder; a missing folder is silent", async () => {
    recs = [
      rec("a1", join(root, "wt1"), { status: "done", closedAt: NOW }),
      rec("lead-app", join(root, "leads", "app", "agent"), { kind: "lead", repo: "" }),
      rec("none", join(root, "gone")), rec("empty", join(root, "wt-empty")), rec("nowhere", ""),
    ];
    mkdirSync(join(root, "wt-empty"));
    const gone = [
      ...recs.slice(0, 2).map((r) => ups(r.worktree)), ups(ws), ups(join(ws, WORK_FOLDER, "copy")), ups(join(ws, WORK_FOLDER, "design")),
    ].map((d) => put(d, "screenshot-1-1.png"));
    // Not an agent's folder: a project of the workspace, and a folder beside the work folders with
    // a name that the console gives to none of them.
    const others = [ups(join(ws, "app")), ups(join(ws, WORK_FOLDER, "Not_An_Area")), ups(join(ws, WORK_FOLDER, ".hidden"))].map((d) => put(d, "screenshot-1-1.png"));
    expect((await sweepUploads(deps())).files).toBe(gone.length);
    for (const p of gone) expect(existsSync(p)).toBe(false);
    for (const p of others) expect(existsSync(p)).toBe(true);
    expect(lines).toEqual(["[uploads] removed 5 files (0.0 MB) older than 7 days"]);
    expect(ls(join(root, "wt-empty"))).toEqual([]); // it makes no folder
    expect(existsSync(join(root, "gone"))).toBe(false);
  });
  it("a new install reads both per-repo folders", async () => {
    vi.resetModules();
    vi.doMock("../names.mjs", async (importOriginal) => {
      const real = await importOriginal<typeof import("../names.mjs")>();
      return { ...real, names: () => real.NEW_NAMES, repoFoldersToRead: () => real.repoFoldersToRead(real.NEW_NAMES) };
    });
    try {
      const mod = await import("./uploadSweep.js");
      const wt = join(root, "wt");
      recs = [rec("a1", wt)];
      put(ups(wt, ".choibot"), "screenshot-1-1.png");
      put(ups(wt, ".choibot"), "screenshot-1-2.png");
      expect((await mod.sweepUploads(deps())).files).toBe(2);
    } finally {
      vi.doUnmock("../names.mjs");
      vi.resetModules();
    }
  });
  it("separate users: each uploads/<id>, also with no record; never the clone", async () => {
    const c = cloneLayout();
    recs = [rec("a1", join(c.clones, "a1"), { clone: true })];
    const inClone = put(ups(join(c.clones, "a1")), "screenshot-1-1.png");
    const mine = put(join(c.uploads, "a1"), "screenshot-1-1.png");
    const orphan = put(join(c.uploads, "a2"), "file-1-1.md");
    const young = put(join(c.uploads, "a2"), "file-1-2.md", DAY);
    const badId = put(join(c.uploads, "not an id"), "file-1-1.md");
    const loose = put(c.uploads, "file-1-1.md");
    expect((await sweepUploads(deps())).files).toBe(2);
    for (const p of [mine, orphan]) expect(existsSync(p)).toBe(false);
    for (const p of [inClone, young, badId, loose]) expect(existsSync(p)).toBe(true);
    expect(lines).toHaveLength(1);
  });
  it("separate users: a folder that is not the console's alone is left, with one line", async () => {
    const c = cloneLayout();
    const wide = put(join(c.uploads, "a1"), "screenshot-1-1.png");
    const fine = put(join(c.uploads, "a2"), "screenshot-1-1.png");
    chmodSync(join(c.uploads, "a1"), 0o770);
    await sweepUploads(deps());
    expect([existsSync(wide), existsSync(fine)]).toEqual([true, false]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[uploads\] .*writable by its group or others/);
    // The folder of all of them: nothing below it is opened, and it is one line.
    put(join(c.uploads, "a2"), "screenshot-1-1.png");
    chmodSync(c.uploads, 0o770);
    lines = [];
    expect((await sweepUploads(deps())).files).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/writable by its group or others/);
  });
  it("separate users: the check is of the open folder, not of what has its name by then", async () => {
    const c = cloneLayout();
    const dir = join(c.uploads, "a1");
    put(dir, "screenshot-1-1.png");
    chmodSync(dir, 0o770);
    vi.resetModules();
    vi.doMock("./nofollow.js", async (importOriginal) => {
      const real = await importOriginal<typeof import("./nofollow.js")>();
      return {
        ...real,
        openDirIn: async (base: string, rel: string[]) => {
          const fh = await real.openDirIn(base, rel);
          if (join(base, ...rel) === dir) { renameSync(dir, join(root, "moved")); mkdirSync(dir, { mode: 0o750 }); }
          return fh;
        },
      };
    });
    try {
      const mod = await import("./uploadSweep.js");
      expect((await mod.sweepUploads(deps())).files).toBe(0);
      expect(ls(join(root, "moved"))).toEqual(["screenshot-1-1.png"]);
      expect(lines).toEqual([`[uploads] ${dir} is writable by its group or others`]);
    } finally {
      vi.doUnmock("./nofollow.js");
      vi.resetModules();
    }
  });
  it("separate users: uploads as a link, or uploads/<id> as a link, is refused; a missing uploads is silent", async () => {
    const c = cloneLayout();
    const victim = join(root, "victim");
    const kept = [put(victim, "screenshot-1-1.png"), put(join(victim, "a1"), "screenshot-1-1.png")];
    symlinkSync(victim, join(c.uploads, "a1"));
    const fine = put(join(c.uploads, "a2"), "screenshot-1-1.png");
    expect((await sweepUploads(deps())).files).toBe(1);
    expect(existsSync(fine)).toBe(false);
    expect(lines[0]).toMatch(/^\[uploads\] .*is a symlink or not a dir; refused$/);
    rmSync(c.uploads, { recursive: true });
    symlinkSync(victim, c.uploads);
    lines = [];
    expect((await sweepUploads(deps())).files).toBe(0);
    expect(lines).toHaveLength(1);
    for (const p of kept) expect(existsSync(p)).toBe(true);
    unlinkSync(c.uploads);
    lines = [];
    await sweepUploads(deps());
    expect(lines).toEqual([]);
  });
  it("two records with one folder: one pass", async () => {
    const wt = join(root, "wt");
    recs = [rec("a1", wt), rec("a2", `${wt}/`), rec("a3", ws), rec("a4", join(ws, WORK_FOLDER, "copy"))];
    put(ups(wt), "screenshot-1-1.png");
    put(ups(ws), "screenshot-1-1.png");
    put(ups(join(ws, WORK_FOLDER, "copy")), "screenshot-1-1.png");
    const calls = vi.fn(async () => { throw Object.assign(new Error("no"), { code: "EPERM" }); });
    expect((await sweepUploads(deps({ unlink: calls }))).files).toBe(0);
    expect(calls).toHaveBeenCalledTimes(3);
  });
});

describe("sweepUploads: never through a link, and a failure never stops the round", () => {
  it("uploads or the per-repo folder as a link: nothing goes there, one line for each, the next folder is done", async () => {
    const victim = join(root, "victim");
    const kept = [put(victim, "screenshot-1-1.png"), put(join(victim, "uploads"), "screenshot-1-1.png")];
    const [w1, w2, w3] = ["wt1", "wt2", "wt3"].map((n) => join(root, n)) as [string, string, string];
    mkdirSync(join(w1, FOLDER), { recursive: true });
    symlinkSync(victim, ups(w1));
    mkdirSync(w2);
    symlinkSync(victim, join(w2, FOLDER));
    put(ups(w3), "screenshot-1-1.png");
    recs = [rec("a1", w1), rec("a2", w2), rec("a3", w3)];
    expect((await sweepUploads(deps())).files).toBe(1);
    for (const p of kept) expect(existsSync(p)).toBe(true);
    expect(ls(ups(w3))).toEqual([]);
    expect(lines).toEqual([
      `[uploads] ${ups(w1)} is a symlink or not a dir; refused`,
      `[uploads] ${join(w2, FOLDER)} is a symlink or not a dir; refused`,
      "[uploads] removed 1 file (0.0 MB) older than 7 days",
    ]);
  });
  it("the worktree itself as a link is refused; the workspace folder can be one", async () => {
    const victim = join(root, "victim");
    const kept = put(ups(victim), "screenshot-1-1.png");
    symlinkSync(victim, join(root, "wt"));
    const real = join(root, "real-ws");
    const gone = put(ups(real), "screenshot-1-1.png");
    const alias = join(root, "ws-alias");
    symlinkSync(real, alias);
    recs = [rec("a1", join(root, "wt")), rec("a2", alias, { repo: "" })];
    expect((await sweepUploads(deps({ workspaceDir: alias }))).files).toBe(1);
    expect([existsSync(kept), existsSync(gone)]).toEqual([true, false]);
    expect(lines).toEqual([
      ...repoFoldersToRead().map(() => `[uploads] ${join(root, "wt")} is a symlink or not a dir; refused`),
      "[uploads] removed 1 file (0.0 MB) older than 7 days",
    ]);
  });
  it("a work folder as a link is refused, also when a record names it", async () => {
    const victim = join(root, "victim");
    const kept = [put(ups(victim), "screenshot-1-1.png"), put(ups(join(victim, "design")), "screenshot-1-1.png")];
    mkdirSync(join(ws, WORK_FOLDER));
    symlinkSync(victim, join(ws, WORK_FOLDER, "copy"));
    recs = [rec("a1", join(ws, WORK_FOLDER, "copy"), { repo: "" }), rec("a2", join(ws, WORK_FOLDER, "design"), { repo: "" })];
    expect((await sweepUploads(deps())).files).toBe(0);
    expect(lines).toHaveLength(1);
    // The parent of the work folders as a link.
    rmSync(join(ws, WORK_FOLDER), { recursive: true });
    symlinkSync(victim, join(ws, WORK_FOLDER));
    lines = [];
    expect((await sweepUploads(deps())).files).toBe(0);
    expect(lines).toEqual([`[uploads] ${join(ws, WORK_FOLDER)} is a symlink or not a dir; refused`]);
    for (const p of kept) expect(existsSync(p)).toBe(true);
  });
  it("a folder that becomes a link in the middle of its pass: the files of the open folder go, none behind the link", async () => {
    const victim = join(root, "victim");
    // Young behind the link: an age that is read by the path and not in the open folder keeps the second file.
    for (const n of ["screenshot-1-1.png", "screenshot-1-2.png"]) { put(ups(ws), n); put(victim, n, MIN); }
    const moved = join(root, "moved");
    let first = true;
    const swap = async (p: string): Promise<void> => {
      if (first) { renameSync(ups(ws), moved); symlinkSync(victim, ups(ws)); }
      first = false;
      await unlink(p);
    };
    expect((await sweepUploads(deps({ unlink: swap }))).files).toBe(2);
    expect(ls(moved)).toEqual([]);
    expect(ls(victim)).toEqual(["screenshot-1-1.png", "screenshot-1-2.png"]);
  });
  it("a file that fails is one line and the rest goes; a file that is gone already is no error", async () => {
    for (const n of ["screenshot-1-1.png", "screenshot-1-2.png", "screenshot-1-3.png"]) put(ups(ws), n);
    const wt = join(root, "wt");
    recs = [rec("a1", wt)];
    put(ups(wt), "screenshot-1-4.png");
    const fails = async (p: string): Promise<void> => {
      if (p.endsWith("-1-1.png")) throw Object.assign(new Error("EIO: i/o error, unlink"), { code: "EIO" });
      if (p.endsWith("-1-2.png")) throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      await unlink(p);
    };
    expect((await sweepUploads(deps({ unlink: fails }))).files).toBe(2);
    expect(lines).toEqual([
      `[uploads] ${join(ups(ws), "screenshot-1-1.png")}: EIO`,
      "[uploads] removed 2 files (0.0 MB) older than 7 days",
    ]);
  });
  it.each([[20, null], [21, "[uploads] 1 more failure"], [45, "[uploads] 25 more failures"]] as const)("%i failures: at most 20 lines, then the count of the rest", async (n, rest) => {
    const fails = async (): Promise<void> => { throw Object.assign(new Error("no"), { code: "EACCES" }); };
    for (let i = 0; i < n; i++) put(ups(ws), `file-1-${i}.txt`);
    expect((await sweepUploads(deps({ unlink: fails }))).files).toBe(0);
    expect(lines.slice(0, 20).every((l) => l.startsWith(`[uploads] ${ups(ws)}/file-1-`) && l.endsWith(": EACCES"))).toBe(true);
    expect(lines.slice(20)).toEqual(rest ? [rest] : []);
    // Each round counts from zero.
    lines = [];
    await sweepUploads(deps({ unlink: fails }));
    expect(lines).toHaveLength(rest ? 21 : 20);
  });
  it("links in place of the folders of many agents count too", async () => {
    for (let i = 0; i < 25; i++) {
      symlinkSync(root, join(root, `wt${i}`));
      recs.push(rec(`a${i}`, join(root, `wt${i}`)));
    }
    await sweepUploads(deps());
    expect(lines).toHaveLength(21);
    expect(lines[20]).toBe(`[uploads] ${25 * repoFoldersToRead().length - 20} more failures`);
  });
  it("no folder stays open after a round: removed, failed, missing, a link, not the console's", async () => {
    const c = cloneLayout();
    put(join(c.uploads, "a1"), "screenshot-1-1.png");
    put(join(c.uploads, "a2"), "screenshot-1-1.png");
    chmodSync(join(c.uploads, "a2"), 0o770);
    symlinkSync(root, join(c.uploads, "a3"));
    put(ups(ws), "screenshot-1-1.png");
    put(ups(ws), "screenshot-1-2.png");
    put(ups(join(ws, WORK_FOLDER, "copy")), "screenshot-1-1.png");
    mkdirSync(join(root, "wt", FOLDER), { recursive: true }); // no uploads in it
    symlinkSync(root, join(root, "wt-link"));
    recs = [rec("a1", join(root, "wt")), rec("a2", join(root, "wt-link"))];
    const fails = async (p: string): Promise<void> => {
      if (p.endsWith("-1-2.png")) throw Object.assign(new Error("no"), { code: "EIO" });
      await unlink(p);
    };
    const before = open();
    expect((await sweepUploads(deps({ unlink: fails }))).files).toBe(3);
    expect(open()).toEqual(before);
    expect(lines).toHaveLength(4 + repoFoldersToRead().length); // EIO, group write, the link, each wt-link, the sum
  });
  it.skipIf(process.getuid?.() === 0)("a folder with no write or no read permission is named and the rest goes", async () => {
    const [w1, w2, w3] = ["wt1", "wt2", "wt3"].map((n) => join(root, n)) as [string, string, string];
    const held = [w1, w2].map((w) => put(ups(w), "screenshot-1-1.png"));
    put(ups(w3), "screenshot-1-1.png");
    recs = [rec("a1", w1), rec("a2", w2), rec("a3", w3)];
    chmodSync(ups(w1), 0o500);
    chmodSync(ups(w2), 0o000);
    try {
      expect((await sweepUploads(deps())).files).toBe(1);
    } finally {
      for (const w of [w1, w2]) chmodSync(ups(w), 0o700);
    }
    for (const p of held) expect(existsSync(p)).toBe(true);
    expect(lines).toEqual([
      `[uploads] ${join(ups(w1), "screenshot-1-1.png")}: EACCES`,
      `[uploads] no access to ${ups(w2)} (EACCES)`,
      "[uploads] removed 1 file (0.0 MB) older than 7 days",
    ]);
  });
  it("records that cannot be read: one line, and the folders that need no record are done", async () => {
    put(ups(ws), "screenshot-1-1.png");
    expect((await sweepUploads(deps({ agents: { list: async () => { throw new Error("no records"); } } }))).files).toBe(1);
    expect(lines[0]).toBe("[uploads] no records");
  });
});

// The real way of an answer picture (chief/queue/answerImages.ts): a draft in the ticket's media
// folder, then the copy for the agent, then the draft gets its kept name.
describe("a picture of a ticket answer", () => {
  it.each(["worktree", "separate users"])("the agent's copy goes after 7 days, the ticket keeps its own (%s)", async (layout) => {
    const queue = new QueueStore(join(root, "chief", "queue"));
    const media = join(queue.mediaDir, "q7k2m9x1a");
    let target = rec("a1", join(root, "wt"));
    if (layout === "worktree") mkdirSync(target.worktree);
    else {
      const c = cloneLayout();
      for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242", AGENT_HOME_ROOT: dirname(c.uploads) })) vi.stubEnv(k, v);
      target = rec("a1", join(c.clones, "a1"), { clone: true });
    }
    recs = [target];
    const draft = await saveDraft(media, PNG, NOW);
    if (!draft.ok) throw new Error(draft.error);
    const taken = await takeDrafts(media, [draft.name], 1, target);
    if (!taken.ok) throw new Error(taken.error);
    const image = taken.images[0]!;
    const agentCopy = layout === "worktree" ? join(target.worktree, image.path) : image.path;
    const ticketCopy = join(media, image.name);
    expect(readFileSync(agentCopy)).toEqual(PNG);
    // A young copy stays. Then both files are old: the sweep takes the one of the agent only.
    expect((await sweepUploads(deps())).files).toBe(0);
    for (const p of [agentCopy, ticketCopy]) age(p, OLD);
    expect(await sweepUploads(deps())).toEqual({ files: 1, bytes: PNG.length });
    expect(existsSync(agentCopy)).toBe(false);
    expect(ls(media)).toEqual(["a1-1.png"]);
    expect(readFileSync(ticketCopy)).toEqual(PNG);
  });
});

describe("startUploadSweep", () => {
  // Only the timers are fake: the file work of a round needs the real event loop.
  const fake = (): void => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }); };
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 100_000 && !ok(); i++) await new Promise((r) => setImmediate(r));
    expect(ok()).toBe(true);
  };
  const done = (): number => lines.filter((l) => l.startsWith("[uploads] removed")).length;

  it("runs soon after the start, again after 24 hours, and stops", async () => {
    fake();
    const list = vi.fn(async () => recs);
    put(ups(ws), "screenshot-1-1.png");
    const stop = startUploadSweep(deps({ agents: { list } }));
    expect(list).not.toHaveBeenCalled(); // the start itself does no work
    vi.advanceTimersByTime(MIN);
    await until(() => done() === 1);
    put(ups(ws), "screenshot-1-2.png");
    vi.advanceTimersByTime(DAY - 2 * MIN);
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(MIN);
    await until(() => done() === 2);
    expect(list).toHaveBeenCalledTimes(2);
    expect(ls(ups(ws))).toEqual([]);
    stop();
    vi.advanceTimersByTime(5 * DAY);
    expect(list).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("a stop before the first round: no round at all", () => {
    fake();
    const list = vi.fn(async () => recs);
    startUploadSweep(deps({ agents: { list } }))();
    vi.advanceTimersByTime(5 * DAY);
    expect(list).not.toHaveBeenCalled();
  });
  it("neither timer keeps the process alive", () => {
    const made = [vi.spyOn(globalThis, "setTimeout"), vi.spyOn(globalThis, "setInterval")];
    try {
      startUploadSweep(deps())();
      for (const m of made) {
        expect(m).toHaveBeenCalledTimes(1);
        expect((m.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
      }
    } finally {
      for (const m of made) m.mockRestore();
    }
  });
  it.each(["now", "log"] as const)("a round that fails as a whole (%s throws): one line, and the next round runs", async (what) => {
    fake();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const loose: unknown[] = [];
    const onLoose = (e: unknown): void => { loose.push(e); };
    process.on("unhandledRejection", onLoose);
    try {
      const d = deps();
      const real = d[what] as (...a: never[]) => unknown;
      const no = new Error("no");
      const fails = vi.fn(real).mockImplementationOnce(() => { throw no; });
      put(ups(ws), "screenshot-1-1.png");
      const stop = startUploadSweep({ ...d, [what]: fails });
      vi.advanceTimersByTime(MIN);
      await until(() => warn.mock.calls.length === 1);
      expect(warn.mock.calls).toEqual([["[uploads] the round failed:", no]]);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect(loose).toEqual([]);
      put(ups(ws), "screenshot-1-2.png");
      vi.advanceTimersByTime(DAY);
      await until(() => done() === 1);
      expect(ls(ups(ws))).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      process.off("unhandledRejection", onLoose);
      warn.mockRestore();
    }
  });
  it("one round at a time: a slow round is not joined by the next", async () => {
    fake();
    let free = (): void => {};
    const list = vi.fn(() => new Promise<AgentRecord[]>((r) => { free = () => r(recs); }));
    const stop = startUploadSweep(deps({ agents: { list } }));
    vi.advanceTimersByTime(3 * DAY);
    await until(() => list.mock.calls.length === 1);
    put(ups(ws), "screenshot-1-1.png");
    free();
    await until(() => done() === 1);
    vi.advanceTimersByTime(DAY);
    await until(() => list.mock.calls.length === 2);
    free();
    stop();
  });
});
