// bin/lib/strong-root.homes.test.ts — the homes folder of root's set-up (bin/lib/strong-root.ts):
// the homes folder 2750 in the full plan, the strays that move out of it, the deny files of cron
// and at, the helper's config keys, the copy of the console's layout check, the layout check as
// root runs it, and the `--homes` step of a root copy. Each file of a test is in a temp folder.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Console from "../../server/chief/homeslayout.js";
import { SSHD_DIRS, SSHD_DROPIN } from "./agentjobs.js";
import {
  COPY_DIRS, COPY_FILES, FIXED_PATH, HELPER_SESSIONS_LINE, HELPER_SESSIONS_SH, HOMES_DONE, HOMES_ENTRIES, HOMES_FILE_CHECK, JOBS_DENY, LOADED_NAMES, SSH_DENY, SSHD_FOLDER,
  RESTART_SESSIONS_LINE, SESSIONS_MARK, SHARED_ACL_SH, STRONG_DEFAULTS, USER_RE,
  CORE_COMMENT, CORE_KNOWN_SH, CORE_SOCKET_SH, applyPlan, chiefGroupProblem, chiefHomes, chiefTmpDir, confWithKeys, helperConfText, findOldHomes, findStrays, homesLayoutProblem, homesPlan, homesRefusal,
  homesRootMode, homesRootWant, layoutNow, movedDir, moveStrays, noTrailingSlash, planText, runRootCopy, strongPlan, sudoersWithCore,
  type Action, type CopyFs, type DirAction, type Exec, type HomesFs, type LayoutAction, type LayoutFs, type LayoutStat, type Proc, type Step,
  type StrayIds, type StraysAction, type StraysFs, type StrongFacts,
} from "./strong-root.js";

// ---- fixtures (copied from strong-root.test.ts: they are not exported there)

const FILE = fileURLToPath(new URL("./strong-root.ts", import.meta.url));
const CONSOLE_FILE = fileURLToPath(new URL("../../server/chief/homeslayout.ts", import.meta.url));
const COPY = "/var/lib/choibot-update/root-copy/857";
const FACTS: StrongFacts = {
  user: "choibot", uid: 1000, home: "/home/choibot", legacy: false,
  app: "/opt/choibot/app", envFile: "/opt/choibot/console.env",
  privateDirs: ["/home/choibot/.local/share/choibot", "/home/choibot/.local/share/choibot/agents", "/home/choibot/.local/share/choibot/services"],
  privateFiles: ["/opt/choibot/install.log"],
  widgetsDir: "/opt/choibot/widgets", workspace: "/srv/choibot/workspace", worktreeRoot: null,
  agentDataDir: "/home/choibot/.local/share/choibot/agents", claudeDir: "/home/choibot/.claude",
  nodeDir: "/opt/choibot/node", claude: "/home/choibot/.local/share/claude/versions/2.1.400", gh: "/opt/choibot/gh/bin/gh", dtach: "/usr/bin/dtach",
  unit: "choibot.service", persistent: [{ id: "lead-console", cwd: "/srv/choibot/agent-homes/chief/leads/console/agent" }],
};
type Run = Extract<Action, { run: string[] }>;
const actions = (steps: Step[]): Action[] => steps.flatMap((s) => s.actions);
const stepOf = (steps: Step[], id: string): Step => {
  const s = steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};

// An in-memory copy for copyRefusal (strong-root.test.ts copyTree).
type CopyEntry = { kind: "dir" | "file" | "link" | "fifo"; uid?: number; mode?: number };
function copyTree(more: Record<string, CopyEntry> = {}): CopyFs {
  const all: Record<string, CopyEntry> = {};
  for (let d = COPY; ; d = dirname(d)) { all[d] = { kind: "dir" }; if (d === "/") break; }
  for (const x of COPY_DIRS) all[`${COPY}/${x}`] = { kind: "dir" };
  for (const x of COPY_FILES) all[`${COPY}/${x}`] = { kind: "file", mode: 0o755 };
  Object.assign(all, {
    [`${COPY}/node/lib`]: { kind: "dir" }, [`${COPY}/node/lib/npm.js`]: { kind: "file" },
    [`${COPY}/node/bin/npm`]: { kind: "link", mode: 0o777 }, [`${COPY}/app/package.json`]: { kind: "file" },
  }, more);
  const type = { dir: 0o040000, file: 0o100000, link: 0o120000, fifo: 0o010000 };
  return {
    lstat: (p) => {
      const e = all[p];
      if (!e) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { isSymbolicLink: () => e.kind === "link", isDirectory: () => e.kind === "dir", isFile: () => e.kind === "file", uid: e.uid ?? 0, mode: type[e.kind] | (e.mode ?? (e.kind === "dir" ? 0o755 : 0o644)) } as unknown as Stats;
    },
    readdir: (p) => Object.keys(all).filter((k) => k.startsWith(`${COPY}/`) && dirname(k) === p).map((k) => k.slice(p.length + 1)),
  };
}
const PROC: Proc = { env: { PATH: FIXED_PATH }, execArgv: [], execPath: `${COPY}/node/bin/node`, cwd: COPY, uid: 0, self: `${COPY}/app/bin/lib/strong-root.ts` };

// ---- an in-memory server: the homes folder and the folders above it

const H = STRONG_DEFAULTS.homesRoot; // /srv/choibot/agent-homes
const CHIEF_DIR = chiefHomes(STRONG_DEFAULTS);
const IDS = { consoleUid: 1000, workerUid: 1001, chiefUid: 1002 };
const GID = { shared: 3000, chief: 3001 };
const PASSWD = [
  "root:x:0:0:root:/root:/bin/bash", "choibot:x:1000:1000::/home/choibot:/bin/bash",
  "choibot-agent:x:1001:1001::/home/choibot-agent:/bin/bash", "choibot-chief:x:1002:3001::/home/choibot-chief:/bin/bash", "",
].join("\n");
const GROUP = ["root:x:0:", "choibot:x:1000:", "choibot-agent:x:1001:", "choibot-shared:x:3000:choibot,choibot-agent", "choibot-chief:x:3001:choibot", ""].join("\n");

type Kind = "dir" | "file" | "link";
type Node = { kind: Kind; uid?: number; gid?: number; mode?: number };
const TYPE: Record<Kind, number> = { dir: 0o040000, file: 0o100000, link: 0o120000 };
const fakeStat = (n: Node): Stats => ({
  isSymbolicLink: () => n.kind === "link", isDirectory: () => n.kind === "dir", isFile: () => n.kind === "file",
  uid: n.uid ?? 0, gid: n.gid ?? 0, mode: TYPE[n.kind] | (n.mode ?? (n.kind === "dir" ? 0o755 : n.kind === "link" ? 0o777 : 0o644)),
}) as unknown as Stats;
const err = (code: string, p: string): Error => Object.assign(new Error(`${code}: ${p}`), { code });

// The layout of the set-up: every folder up to "/" root's 0755; the homes folder root's, the shared
// group, 2750; its entries as the set-up makes them. `null` removes an entry.
function world(over: Record<string, Node | null> = {}): Record<string, Node> {
  const w: Record<string, Node | null> = {
    "/": { kind: "dir" }, "/srv": { kind: "dir" }, "/srv/choibot": { kind: "dir" },
    [H]: { kind: "dir", gid: GID.shared, mode: 0o2750 },
    [`${H}/clones`]: { kind: "dir", gid: GID.shared, mode: 0o3770 },
    [CHIEF_DIR]: { kind: "dir", gid: GID.chief, mode: 0o3770 },
    [`${H}/uploads`]: { kind: "dir", uid: IDS.consoleUid, gid: GID.shared, mode: 0o2750 },
    [`${H}/settings`]: { kind: "dir", uid: IDS.consoleUid, gid: GID.shared, mode: 0o2750 },
    [`${H}/cron-spool`]: { kind: "dir", uid: IDS.consoleUid, gid: GID.shared, mode: 0o2770 },
    [`${H}/.headless`]: { kind: "dir", uid: IDS.workerUid, gid: 1001, mode: 0o700 },
    [`${CHIEF_DIR}/.headless`]: { kind: "dir", uid: IDS.chiefUid, gid: GID.chief, mode: 0o700 },
    ...over,
  };
  return Object.fromEntries(Object.entries(w).filter((e): e is [string, Node] => e[1] !== null));
}
const childrenOf = (w: Record<string, Node>, p: string): string[] =>
  Object.keys(w).filter((k) => k !== p && dirname(k) === p).map((k) => k.slice(p.length + 1));
function layoutFs(w: Record<string, Node>, more: Partial<LayoutFs> = {}): LayoutFs {
  return {
    lstat: (p) => { const n = w[p]; if (!n) throw err("ENOENT", p); return fakeStat(n); },
    readdir: (p) => childrenOf(w, p),
    realpath: (p) => p,
    readFile: (p) => { if (p === "/etc/passwd") return PASSWD; if (p === "/etc/group") return GROUP; throw err("ENOENT", p); },
    ...more,
  };
}
const LAYOUT: LayoutAction = { layout: H, consoleUser: "choibot", chiefUser: "choibot-chief", agentUser: "choibot-agent" };

// ======================================================================= 1

// The modes and groups that the plan gives each folder of `chain`, in its order: each problem is
// a folder with "other" write, or with group write while its group is `group`.
function chainProblems(steps: Step[], chain: string[], group: string): { problems: string[]; last: Map<string, { group?: string; mode?: number }> } {
  const last = new Map<string, { group?: string; mode?: number }>();
  const problems: string[] = [];
  const set = (p: string, g: string | undefined, m: number | undefined, what: string) => {
    if (!chain.includes(p)) return;
    const s = { ...last.get(p) };
    if (g !== undefined) s.group = g;
    if (m !== undefined) s.mode = m;
    last.set(p, s);
    if (s.mode === undefined) return;
    if (Number.isNaN(s.mode)) problems.push(`${what}: a mode that is not octal on ${p}`);
    if (s.mode & 0o002) problems.push(`${what}: other write on ${p}`);
    if (s.mode & 0o020 && s.group === group) problems.push(`${what}: group write for ${group} on ${p}`);
  };
  for (const a of actions(steps)) {
    if ("dir" in a) set(a.dir, a.group, a.mode, `folder ${a.dir}`);
    else if ("write" in a) {
      // A tmpfiles line: "d <path> <mode> <user> <group> -".
      for (const l of a.text.split("\n")) {
        const m = /^[dDvqQ]\s+(\S+)\s+([0-7]+)\s+\S+\s+(\S+)/.exec(l);
        if (m) set(m[1], m[3], parseInt(m[2], 8), `write ${a.write}`);
      }
    } else if ("run" in a) {
      const [cmd, ...rest] = a.run;
      const args = rest.filter((x) => x !== "--");
      const target = args.at(-1) ?? "";
      const what = a.run.join(" ");
      const opt = (f: string): string | undefined => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
      if (cmd === "install" && args.includes("-d")) {
        const m = opt("-m");
        set(target, opt("-g"), m === undefined ? undefined : parseInt(m, 8), what);
      } else if (cmd === "chown") {
        const spec = args.find((x) => !x.startsWith("-")) ?? "";
        set(target, spec.includes(":") ? spec.split(":")[1] : undefined, undefined, what);
      } else if (cmd === "chgrp") {
        set(target, args.find((x) => !x.startsWith("-")), undefined, what);
      } else if (cmd === "chmod") {
        const m = args.find((x) => !x.startsWith("-")) ?? "";
        set(target, undefined, /^[0-7]+$/.test(m) ? parseInt(m, 8) : NaN, what);
      } else if (cmd === "setfacl" && chain.includes(target)) {
        problems.push(`${what}: an ACL on ${target}`);
      } else if (cmd === "sh" && a.run[2] === SHARED_ACL_SH && chain.includes(a.run[4])) {
        // The access list of a shared folder ($1 of the script).
        problems.push(`an ACL on ${a.run[4]}`);
      }
    }
  }
  return { problems, last };
}
const CHAIN = [CHIEF_DIR, H, "/srv/choibot", "/srv", "/"];

describe("the full plan: the homes folder", () => {
  const full = strongPlan(FACTS);
  const fromCopy = strongPlan(FACTS, undefined, undefined, { copy: COPY });

  it("the shared step makes the homes folder root:choibot-shared 2750, after a test that it is not a link", () => {
    const runs = stepOf(full, "shared").actions.filter((a): a is Run => "run" in a).map((a) => a.run);
    const at = runs.findIndex((r) => r[0] === "test" && r.at(-1) === H);
    expect(runs[at]).toEqual(["test", "!", "-L", H]);
    expect(runs.slice(at + 1, at + 4)).toEqual([
      ["install", "-d", "-o", "root", "-g", "choibot-shared", "-m", "2750", H],
      ["chown", "root:choibot-shared", H],
      ["chmod", "2750", H],
    ]);
    // Its parent becomes root's 0755 before that test.
    expect(runs.slice(0, 3)).toEqual([
      ["install", "-d", "-o", "root", "-g", "root", "-m", "0755", "/srv/choibot"],
      ["chown", "root:root", "/srv/choibot"],
      ["chmod", "0755", "/srv/choibot"],
    ]);
  });

  it("no action gives the homes folder 3770", () => {
    for (const plan of [full, fromCopy]) {
      for (const a of actions(plan)) {
        if ("dir" in a) expect(a.dir).not.toBe(H);
        if ("write" in a) expect(a.text).not.toContain(`${H} `);
        if ("run" in a && a.run.at(-1) === H && ["install", "chmod"].includes(a.run[0])) expect(a.run).toContain("2750");
      }
    }
  });

  it("no folder from the second account's homes up to / gets group write for the shared group, or other write", () => {
    for (const plan of [full, fromCopy]) {
      const { problems, last } = chainProblems(plan, CHAIN, "choibot-shared");
      expect(problems).toEqual([]);
      expect(last.get(H)).toEqual({ group: "choibot-shared", mode: 0o2750 });
      expect(last.get("/srv/choibot")).toEqual({ group: "root", mode: 0o755 });
      expect(last.get(CHIEF_DIR)).toEqual({ group: "choibot-chief", mode: 0o3770 });
    }
  });

  it("the property finds a folder of the chain with group write for the shared group", () => {
    const bad: Step[] = [...full, { id: "x", why: "", actions: [{ dir: H, owner: "root", group: "choibot-shared", mode: 0o3770 }] }];
    expect(chainProblems(bad, CHAIN, "choibot-shared").problems).toEqual([`folder ${H}: group write for choibot-shared on ${H}`]);
    const other: Step[] = [...full, { id: "x", why: "", actions: [{ run: ["chmod", "0757", "/srv"] }] }];
    expect(chainProblems(other, CHAIN, "choibot-shared").problems).toEqual(["chmod 0757 /srv: other write on /srv"]);
  });

  it("cron-spool is the console's, the shared group, 2770; the other folders of the homes as the set-up makes them", () => {
    const dirs = stepOf(full, "shared").actions.filter((a): a is DirAction => "dir" in a);
    expect(dirs).toEqual([
      { dir: `${H}/clones`, owner: "root", group: "choibot-shared", mode: 0o3770 },
      { dir: `${H}/uploads`, owner: "choibot", group: "choibot-shared", mode: 0o2750 },
      { dir: `${H}/settings`, owner: "choibot", group: "choibot-shared", mode: 0o2750 },
      { dir: `${H}/cron-spool`, owner: "choibot", group: "choibot-shared", mode: 0o2770 },
      { dir: `${H}/.headless`, owner: "choibot-agent", group: "choibot-agent", mode: 0o700, exact: true },
      { dir: CHIEF_DIR, owner: "root", group: "choibot-chief", mode: 0o3770 },
      { dir: `${CHIEF_DIR}/.headless`, owner: "choibot-chief", group: "choibot-chief", mode: 0o700, exact: true },
      { dir: "/srv/choibot/services", owner: "choibot", group: "choibot-shared", mode: 0o2750 },
    ]);
  });

  it("the folders of the agents with no terminal: each of its account, 0700, and the helper's config names both", () => {
    for (const plan of [full, fromCopy]) {
      const dirs = actions(plan).filter((a): a is DirAction => "dir" in a && a.dir.endsWith("/.headless"));
      expect(dirs.map((d) => [d.dir, d.owner, d.mode])).toEqual([[`${H}/.headless`, "choibot-agent", 0o700], [`${CHIEF_DIR}/.headless`, "choibot-chief", 0o700]]);
      // The second account's folder comes after its homes folder.
      const acts = actions(plan);
      expect(acts.findIndex((a) => "dir" in a && a.dir === `${CHIEF_DIR}/.headless`)).toBe(acts.findIndex((a) => "dir" in a && a.dir === CHIEF_DIR) + 1);
    }
    const conf = helperConfText(FACTS, STRONG_DEFAULTS).split("\n");
    expect(conf).toContain(`HEADLESS_DIR=${H}/.headless`);
    expect(conf).toContain(`CHIEF_HEADLESS_DIR=${CHIEF_DIR}/.headless`);
  });

  it("the strays step comes after the chmod of the homes folder and before the folder actions", () => {
    for (const plan of [full, fromCopy]) {
      const acts = stepOf(plan, "shared").actions;
      const chmod = acts.findIndex((a) => "run" in a && a.run.join(" ") === `chmod 2750 ${H}`);
      const strays = acts.findIndex((a) => "strays" in a);
      const firstDir = acts.findIndex((a) => "dir" in a);
      expect(chmod).toBeGreaterThan(-1);
      expect(strays).toBe(chmod + 1);
      expect(firstDir).toBe(strays + 1);
      expect(acts[strays]).toEqual({ strays: H, owner: "choibot", agent: "choibot-agent" });
      expect(actions(plan).filter((a) => "strays" in a)).toHaveLength(1);
    }
  });

  it("the check step checks the homes folder, a file of the console in the second account's homes, and the layout", () => {
    for (const plan of [full, fromCopy]) {
      expect(plan.slice(-2).map((s) => s.id)).toEqual(["check", "sessions"]);
      const check = stepOf(plan, "check").actions;
      const runs = check.filter((a): a is Run => "run" in a).map((a) => a.run);
      expect(runs).toContainEqual(["sh", "-c", expect.stringContaining("stat -c"), "sh", H, "root:choibot-shared 2750"]);
      expect(runs).toContainEqual(["sh", "-c", expect.stringContaining("stat -c"), "sh", CHIEF_DIR, "root:choibot-chief 3770"]);
      expect(runs).toContainEqual(["sh", "-c", HOMES_FILE_CHECK, "sh", CHIEF_DIR, "choibot", "choibot-chief", "choibot-agent"]);
      expect(check).toContainEqual({ layout: H, consoleUser: "choibot", chiefUser: "choibot-chief", agentUser: "choibot-agent" });
    }
  });

  it("the jobs and ssh steps are there: the deny script with the two accounts, /etc and the linger folder; sshd's drop-in; after chief-git and before settings", () => {
    for (const plan of [full, fromCopy]) {
      const ids = plan.map((s) => s.id);
      expect(ids.indexOf("jobs")).toBe(ids.indexOf("chief-git") + 1);
      expect(ids.indexOf("ssh")).toBe(ids.indexOf("jobs") + 1);
      expect(ids.indexOf("settings")).toBe(ids.indexOf("ssh") + 1);
      expect(stepOf(plan, "ssh").actions).toEqual([{
        run: ["sh", "-c", SSH_DENY, "sh", "choibot-agent", "choibot-chief", "/etc/ssh/sshd_config.d/choibot-agents.conf", SSHD_DIRS.join(" "), "/etc/ssh/sshd_config", "/run/sshd", "/var/backups/choibot-agents-sshd.conf.old"],
        fail: "sshd does not deny choibot-agent and choibot-chief (the lines above say what changed).", say: true,
      }]);
      expect(stepOf(plan, "ssh").why).toContain("This changes a system file outside the console's folders.");
      const jobs = stepOf(plan, "jobs").actions;
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        run: ["sh", "-c", JOBS_DENY, "sh", "choibot-agent", "choibot-chief", "/etc", "/var/lib/systemd/linger", "/var/spool"], say: true,
      });
    }
  });

  it("the plan text names the strays move and the layout check", () => {
    const text = planText(full);
    expect(text).toContain(`move out of ${H}: each entry that the set-up does not make`);
    expect(text).toContain(`(${H}-moved-<UTC time>, 0700); nothing is removed`);
    expect(text).toContain(`check the layout of ${H}: owners, modes, groups, links and entries`);
  });
});

// ======================================================================= 2

const NON_UTF8 = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "caf" and one latin1 byte: not UTF-8
const AT = new Date("2026-11-29T10:15:00.123Z");
const asUid = (st: Stats, uid: number): Stats =>
  ({ uid, gid: st.gid, mode: st.mode, isSymbolicLink: () => st.isSymbolicLink(), isDirectory: () => st.isDirectory(), isFile: () => st.isFile() }) as unknown as Stats;
const latin1 = (b: Buffer[]): string[] => b.map((n) => n.toString("latin1"));

describe("findStrays and moveStrays on a real folder", () => {
  const uid = process.getuid?.() ?? -1;
  // The console's uid, and a workers' uid that owns no entry here (a real folder is of this user).
  const ids = (consoleUid: number, agentUid: number | null = uid + 7): StrayIds => ({ consoleUid, agentUid });
  let base = "";
  let homes = "";
  let nonUtf8 = false;
  let moved = "";

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "strong-homes-"));
    homes = join(base, "agent-homes");
    moved = `${homes}-moved-20261129T101500Z`;
    mkdirSync(homes);
    mkdirSync(join(base, "outside"));
    writeFileSync(join(base, "outside", "keep.txt"), "kept\n");
    mkdirSync(join(base, "spool-target"));
    writeFileSync(join(base, "spool-target", "job"), "job\n");
    writeFileSync(join(homes, "notes.txt"), "n\n");
    mkdirSync(join(homes, "old"));
    writeFileSync(join(homes, "old", "inner.txt"), "i\n");
    symlinkSync(join(base, "outside"), join(homes, "out"));
    writeFileSync(join(homes, "a\nb"), "");
    writeFileSync(join(homes, "CLAUDE.md"), "");
    for (const d of ["leads", "uploads", "settings", "clones"]) mkdirSync(join(homes, d));
    // A folder name of the set-up that is a link.
    symlinkSync(join(base, "spool-target"), join(homes, "cron-spool"));
    // A name that is not UTF-8. A file system that refuses it skips that entry.
    try { writeFileSync(Buffer.concat([Buffer.from(`${homes}/`), NON_UTF8]), ""); nonUtf8 = true; } catch { nonUtf8 = false; }
  });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); });

  const all = (): string[] => [
    "CLAUDE.md", "a\nb", ...(nonUtf8 ? [NON_UTF8.toString("latin1")] : []), "clones", "cron-spool", "leads", "notes.txt", "old", "out",
  ];
  // The real file system; the moved folder and `rootNames` in the homes folder as root's.
  const seam = (rootNames: string[], more: Partial<StraysFs> = {}): StraysFs & { mkdirs: [string, number][] } => {
    const mkdirs: [string, number][] = [];
    return {
      mkdirs,
      readdir: (d) => readdirSync(d, { encoding: "buffer" }),
      lstat: (x) => {
        const st = lstatSync(x);
        const s = Buffer.isBuffer(x) ? x.toString("latin1") : x;
        return s === moved || rootNames.some((n) => s === `${homes}/${n}`) ? asUid(st, 0) : st;
      },
      mkdir: (d, mode) => { mkdirs.push([d, mode]); mkdirSync(d, { mode }); },
      rename: (a, b) => { renameSync(a, b); },
      ...more,
    };
  };

  it("finds each entry that the set-up does not make, and each folder of the set-up that is a link or of another owner, sorted by bytes", () => {
    // As the console user: uploads and settings are its own; clones is not root's here.
    expect(latin1(findStrays(homes, ids(uid)))).toEqual(all());
    // As root sees clones (root's): it stays.
    expect(latin1(findStrays(homes, ids(uid), seam(["clones"])))).toEqual(all().filter((n) => n !== "clones"));
    // Another console uid: uploads and settings are not of the console.
    expect(latin1(findStrays(homes, ids(uid + 1), seam(["clones"])))).toEqual(
      [...all().filter((n) => n !== "clones"), "settings", "uploads"].sort((a, b) => Buffer.compare(Buffer.from(a, "latin1"), Buffer.from(b, "latin1"))),
    );
    // A folder of the console's that is root's is not of its owner either.
    expect(latin1(findStrays(homes, ids(uid), seam(["clones", "uploads"])))).toContain("uploads");
  });

  it(".headless stays only as a real folder of the workers' account", () => {
    mkdirSync(join(homes, ".headless"), { mode: 0o700 });
    // Of the workers' uid: it stays (uploads and settings stay as the console's).
    expect(latin1(findStrays(homes, ids(uid, uid), seam(["clones"])))).toEqual(all().filter((n) => n !== "clones"));
    // Of another uid than the workers' (the console's here), with no workers' uid known, or root's: it moves.
    expect(latin1(findStrays(homes, ids(uid), seam(["clones"])))).toContain(".headless");
    expect(latin1(findStrays(homes, ids(uid, null), seam(["clones"])))).toContain(".headless");
    expect(latin1(findStrays(homes, ids(uid, uid), seam(["clones", ".headless"])))).toContain(".headless");
    // A link or a file of that name moves.
    rmSync(join(homes, ".headless"), { recursive: true });
    symlinkSync(join(base, "outside"), join(homes, ".headless"));
    expect(latin1(findStrays(homes, ids(uid, uid), seam(["clones"])))).toContain(".headless");
    rmSync(join(homes, ".headless"));
    writeFileSync(join(homes, ".headless"), "");
    expect(latin1(findStrays(homes, ids(uid, uid), seam(["clones"])))).toContain(".headless");
  });

  it("a name that only looks like one of the set-up is a stray", () => {
    mkdirSync(join(homes, "Uploads"));
    mkdirSync(join(homes, "uploads "));
    const s = latin1(findStrays(homes, ids(uid), seam(["clones"])));
    expect(s).toContain("Uploads");
    expect(s).toContain("uploads ");
    expect(s).not.toContain("uploads");
  });

  it("the moved folder is a sibling of the homes folder, named by the UTC time", () => {
    expect(movedDir("/srv/choibot/agent-homes", AT)).toBe("/srv/choibot/agent-homes-moved-20261129T101500Z");
    expect(movedDir("/srv/choibot/agent-homes", new Date("2027-01-02T03:04:05Z"))).toBe("/srv/choibot/agent-homes-moved-20270102T030405Z");
    expect(dirname(movedDir(homes, AT))).toBe(base);
  });

  it.skipIf(uid === 0)("the real mkdir makes the new folder 0700; it is not root's here, so nothing moves", () => {
    const before = readdirSync(homes, { encoding: "buffer" }).length;
    const r = moveStrays({ strays: homes, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT);
    expect(r).toEqual({ lines: [], stuck: [], why: `${moved} is not a real folder of root with mode 0700. Nothing was moved.` });
    const st = statSync(moved);
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o7777).toBe(0o700);
    expect(readdirSync(moved)).toEqual([]);
    expect(readdirSync(homes, { encoding: "buffer" })).toHaveLength(before);
  });

  it("an existing folder of that name: the real mkdir fails with EEXIST (no recursive mkdir), and nothing moves", () => {
    mkdirSync(moved);
    writeFileSync(join(moved, "earlier"), "e\n");
    const r = moveStrays({ strays: homes, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT);
    expect(r).toEqual({ lines: [], stuck: [], why: `${moved} cannot be made (EEXIST). Nothing was moved.` });
    expect(readdirSync(moved)).toEqual(["earlier"]);
    expect(latin1(findStrays(homes, ids(uid)))).toEqual(all());
  });

  it("the real mkdir of the strays has no recursive option (the source text)", () => {
    expect(readFileSync(FILE, "utf8")).toContain("mkdir: (p, mode) => { mkdirSync(p, { mode }); }");
  });

  it("a homes folder that cannot be read: why, and nothing is made", () => {
    const none = join(base, "none");
    expect(moveStrays({ strays: none, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT)).toEqual({ lines: [], stuck: [], why: `${none} cannot be read (ENOENT).` });
    expect(readdirSync(base).sort()).toEqual(["agent-homes", "outside", "spool-target"]);
  });

  it("a new folder that cannot be read after its mkdir: one line, and nothing moves", () => {
    const base0 = seam([]);
    const fsx = seam([], { lstat: (x) => { if (x === moved) throw Object.assign(new Error("gone"), { code: "EIO" }); return base0.lstat(x); } });
    expect(moveStrays({ strays: homes, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT, fsx)).toEqual({ lines: [], stuck: [], why: `${moved} cannot be read (EIO). Nothing was moved.` });
    expect(readdirSync(moved)).toEqual([]);
  });

  it("only the folders of the set-up: one line, and no new folder", () => {
    const clean = join(base, "clean");
    mkdirSync(clean);
    for (const d of ["uploads", "settings", "cron-spool"]) mkdirSync(join(clean, d));
    expect(moveStrays({ strays: clean, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT)).toEqual({ lines: [`${clean} holds only the folders of the set-up.`], stuck: [], why: null });
    expect(readdirSync(base).filter((n) => n.includes("-moved-"))).toEqual([]);
  });

  it("with a new folder of root: each stray moves by a rename; links move as links; nothing is followed or removed; the folders of the right owner stay", () => {
    const fsx = seam(["clones"]);
    const r = moveStrays({ strays: homes, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT, fsx);
    expect(fsx.mkdirs).toEqual([[moved, 0o700]]);
    expect(r.why).toBeNull();
    expect(r.stuck).toEqual([]);
    const names = all().filter((n) => n !== "clones");
    expect(r.lines).toEqual([
      ...names.map((n) => `moved ${JSON.stringify(Buffer.from(n, "latin1").toString("utf8"))} to ${moved}`),
      RESTART_SESSIONS_LINE,
    ]);
    expect(r.lines).toContain(`moved "a\\nb" to ${moved}`);
    expect(readdirSync(homes).sort()).toEqual(["clones", "settings", "uploads"]);
    expect(latin1(readdirSync(moved, { encoding: "buffer" })).sort()).toEqual([...names].sort());
    // The links: moved as links, with the same target; the targets and their files stay.
    expect(lstatSync(join(moved, "out")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(moved, "out"))).toBe(join(base, "outside"));
    expect(readFileSync(join(base, "outside", "keep.txt"), "utf8")).toBe("kept\n");
    expect(lstatSync(join(moved, "cron-spool")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(base, "spool-target", "job"), "utf8")).toBe("job\n");
    // A folder moves with its files.
    expect(readFileSync(join(moved, "old", "inner.txt"), "utf8")).toBe("i\n");
  });

  it("an entry that cannot move stays, with its line; the others move; no restart line without a loaded name", () => {
    rmSync(join(homes, "CLAUDE.md"));
    const fsx = seam(["clones"], {
      rename: (a, b) => {
        if (a.toString("latin1") === `${homes}/old`) throw err("EXDEV", "old");
        renameSync(a, b);
      },
    });
    const r = moveStrays({ strays: homes, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT, fsx);
    expect(r.why).toBeNull();
    expect(r.stuck).toEqual([`"old" stays in ${homes} (EXDEV): move it out of that folder, then run the set-up again.`]);
    expect(r.lines).not.toContain(RESTART_SESSIONS_LINE);
    expect(readdirSync(homes).sort()).toEqual(["clones", "old", "settings", "uploads"]);
  });

  it("a new folder of root with another mode: nothing moves", () => {
    const fsx = seam(["clones"], { mkdir: (d) => { mkdirSync(d, { mode: 0o750 }); } });
    const r = moveStrays({ strays: homes, owner: "choibot", agent: "choibot-agent" }, ids(uid), AT, fsx);
    expect(r.why).toBe(`${moved} is not a real folder of root with mode 0700. Nothing was moved.`);
    expect(readdirSync(moved)).toEqual([]);
  });

  it("a loaded name is each of LOADED_NAMES", () => {
    expect(LOADED_NAMES).toEqual(expect.arrayContaining(["CLAUDE.md", ".claude", ".mcp.json", "tsconfig.json", "package.json"]));
  });
});

// ======================================================================= 3

describe("JOBS_DENY, run against a temp etc folder, a temp linger folder and a temp spool folder", () => {
  let t = "";
  let etc = "";
  let linger = "";
  let spool = "";
  let bin = "";
  let chownLog = "";
  beforeEach(() => {
    t = mkdtempSync(join(tmpdir(), "strong-jobs-"));
    etc = join(t, "etc");
    linger = join(t, "linger");
    spool = join(t, "spool");
    bin = join(t, "bin");
    chownLog = join(t, "chown.log");
    for (const d of [etc, linger, bin, join(spool, "cron", "crontabs"), join(spool, "cron", "atjobs"), join(spool, "at")]) mkdirSync(d, { recursive: true });
    // chown to root needs root: a stub writes its arguments.
    writeFileSync(join(bin, "chown"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CHOWN_LOG"\n', { mode: 0o755 });
  });
  afterEach(() => { rmSync(t, { recursive: true, force: true }); });

  const run = (agent = "choibot-agent"): { code: number | null; out: string } => {
    const r = spawnSync("sh", ["-c", JOBS_DENY, "sh", agent, "choibot-chief", etc, linger, spool], {
      encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, CHOWN_LOG: chownLog } as unknown as NodeJS.ProcessEnv,
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  // The etc folder: each name, its kind, its bytes and its mode.
  const snapshot = (): Record<string, string> => Object.fromEntries(readdirSync(etc).sort().map((n) => {
    const f = join(etc, n);
    const st = lstatSync(f);
    if (st.isSymbolicLink()) return [n, `link ${readlinkSync(f)}`];
    if (st.isDirectory()) return [n, "folder"];
    return [n, `${(st.mode & 0o7777).toString(8)} ${JSON.stringify(readFileSync(f, "utf8"))}`];
  }));
  const changeLine = (f: string, lines: string) => `A change to a system file outside the console's folders: ${join(etc, f)} gets the lines ${lines}`;
  const resultLine = () => `The result: choibot-agent and choibot-chief cannot add cron or at jobs (${join(etc, "cron.deny")} and ${join(etc, "at.deny")} list both, no allow file lists them), and have no crontab file, no at job and no lingering.`;
  const resultRootAt = () => `The result: choibot-agent and choibot-chief cannot add cron or at jobs (${join(etc, "cron.deny")} lists both, no allow file lists them, and with no at file only root may use at), and have no crontab file, no at job and no lingering.`;
  const noAtLine = () => `No change for at: with no ${join(etc, "at.allow")} and no ${join(etc, "at.deny")}, only root may use at.`;
  const inPlace = "The deny lines are in place; this step changed nothing else.";
  const CRON_BOTH = "choibot-agent\nchoibot-chief\n";
  // The spool folder: each path below it, its kind and its bytes.
  const spoolSnapshot = (): string[] => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d).sort()) {
        const f = join(d, n);
        if (lstatSync(f).isDirectory()) { out.push(`${f}/`); walk(f); } else out.push(`${f} ${JSON.stringify(readFileSync(f, "utf8"))}`);
      }
    };
    walk(spool);
    return out;
  };

  it("an at.allow without the names and no deny files: both deny files are made with both names, root:root 0644, each named before", () => {
    writeFileSync(join(etc, "at.allow"), "root\n");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out.split("\n").filter(Boolean)).toEqual([changeLine("cron.deny", "choibot-agent choibot-chief "), changeLine("at.deny", "choibot-agent choibot-chief "), resultLine()]);
    for (const f of ["cron.deny", "at.deny"]) {
      expect(readFileSync(join(etc, f), "utf8")).toBe("choibot-agent\nchoibot-chief\n");
      expect(statSync(join(etc, f)).mode & 0o7777).toBe(0o644);
    }
    const chowns = readFileSync(chownLog, "utf8").trim().split("\n");
    expect(chowns).toHaveLength(2);
    for (const c of chowns) expect(c).toMatch(/^root:root -- .*\.deny\.strong-[A-Za-z0-9]{6}$/);
    expect(readdirSync(etc).sort()).toEqual(["at.allow", "at.deny", "cron.deny"]);
  });

  it("no at.allow and no at.deny (only root may use at): no at file is made; cron.deny is made; a second run changes nothing", () => {
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out.split("\n").filter(Boolean)).toEqual([changeLine("cron.deny", "choibot-agent choibot-chief "), noAtLine(), resultRootAt()]);
    expect(readdirSync(etc)).toEqual(["cron.deny"]);
    const first = snapshot();
    const again = run();
    expect(again.code).toBe(0);
    expect(again.out.split("\n").filter(Boolean)).toEqual([`${join(etc, "cron.deny")} lists both accounts.`, noAtLine(), resultRootAt()]);
    expect(snapshot()).toEqual(first);
  });

  it("a crontab file of an agent account (Debian and cronie paths): the deny lines first, then one line per account and the stop; it removes nothing", () => {
    writeFileSync(join(spool, "cron", "crontabs", "choibot-agent"), "* * * * * true\n");
    writeFileSync(join(spool, "cron", "choibot-chief"), "");
    writeFileSync(join(spool, "cron", "crontabs", "choibot-agent2"), "x\n");
    const spoolBefore = spoolSnapshot();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter(Boolean)).toEqual([
      changeLine("cron.deny", "choibot-agent choibot-chief "),
      noAtLine(),
      `choibot-agent has jobs that run outside the console (the crontab file ${join(spool, "cron", "crontabs", "choibot-agent")}). Remove them as root (crontab -r -u choibot-agent), then run the set-up again.`,
      `choibot-chief has jobs that run outside the console (the crontab file ${join(spool, "cron", "choibot-chief")}). Remove them as root (crontab -r -u choibot-chief), then run the set-up again.`,
      inPlace,
    ]);
    // Only the deny file changed (the lines only take a right away).
    expect(snapshot()).toEqual({ "cron.deny": `644 ${JSON.stringify(CRON_BOTH)}` });
    expect(spoolSnapshot()).toEqual(spoolBefore);
  });

  it("an at job of an agent account (by its owner; Debian and cronie spools) fails with one line, and removes nothing; a folder and .SEQ are no job", () => {
    // The test's own account stands in for the workers' account: it owns the files it makes.
    const me = userInfo().username;
    writeFileSync(join(spool, "cron", "atjobs", "a0000101b2c3d4"), "#!/bin/sh\ntrue\n", { mode: 0o700 });
    writeFileSync(join(spool, "cron", "atjobs", ".SEQ"), "2\n");
    writeFileSync(join(spool, "at", "a0000201b2c3d4"), "#!/bin/sh\ntrue\n", { mode: 0o700 });
    mkdirSync(join(spool, "at", "spool"));
    writeFileSync(join(spool, "cron", "crontabs", me), "");
    const r = run(me);
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter(Boolean)).toEqual([
      changeLine("cron.deny", `${me} choibot-chief `),
      noAtLine(),
      `${me} has jobs that run outside the console (the crontab file ${join(spool, "cron", "crontabs", me)}, 2 at jobs). Remove them as root (crontab -r -u ${me}; atq, then atrm <job number> for each job of ${me}), then run the set-up again.`,
      inPlace,
    ]);
    const before = snapshot();
    rmSync(join(spool, "cron", "crontabs", me));
    rmSync(join(spool, "at", "a0000201b2c3d4"));
    const spoolBefore = spoolSnapshot();
    const again = run(me);
    expect(again.code).toBe(1);
    expect(again.out.split("\n").filter(Boolean)).toEqual([
      `${join(etc, "cron.deny")} lists both accounts.`,
      noAtLine(),
      `${me} has jobs that run outside the console (1 at job). Remove them as root (atq, then atrm <job number> for each job of ${me}), then run the set-up again.`,
      inPlace,
    ]);
    expect(snapshot()).toEqual(before);
    expect(spoolSnapshot()).toEqual(spoolBefore);
  });

  it("existing lines stay and are not duplicated; the owner and the mode of the file stay; a last line without a new line gets one", () => {
    writeFileSync(join(etc, "cron.deny"), "daemon\nchoibot-agent\n", { mode: 0o640 });
    writeFileSync(join(etc, "at.deny"), "nobody");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain(changeLine("cron.deny", "choibot-chief "));
    expect(r.out).toContain(`A change to a system file outside the console's folders: ${join(etc, "at.deny")} gets a new line at the end of its last line and the lines choibot-agent choibot-chief `);
    expect(readFileSync(join(etc, "cron.deny"), "utf8")).toBe("daemon\nchoibot-agent\nchoibot-chief\n");
    expect(readFileSync(join(etc, "at.deny"), "utf8")).toBe("nobody\nchoibot-agent\nchoibot-chief\n");
    expect(statSync(join(etc, "cron.deny")).mode & 0o7777).toBe(0o640);
    for (const c of readFileSync(chownLog, "utf8").trim().split("\n")) expect(c).toMatch(/^--reference=/);
  });

  it("a deny file with both names whose last line has no new line (crontab drops its last character) gets one; its other bytes, owner and mode stay; a second run changes nothing", () => {
    writeFileSync(join(etc, "cron.deny"), "choibot-agent\nchoibot-chief", { mode: 0o640 });
    writeFileSync(join(etc, "at.deny"), "choibot-chief\nchoibot-agent");
    const r = run();
    expect(r.code).toBe(0);
    const nl = (f: string) => `A change to a system file outside the console's folders: ${join(etc, f)} gets a new line at the end of its last line`;
    expect(r.out.split("\n").filter(Boolean)).toEqual([nl("cron.deny"), nl("at.deny"), resultLine()]);
    expect(readFileSync(join(etc, "cron.deny"), "utf8")).toBe(CRON_BOTH);
    expect(readFileSync(join(etc, "at.deny"), "utf8")).toBe("choibot-chief\nchoibot-agent\n");
    expect(statSync(join(etc, "cron.deny")).mode & 0o7777).toBe(0o640);
    const first = snapshot();
    const again = run();
    expect(again.out.split("\n").filter(Boolean)).toEqual([`${join(etc, "cron.deny")} lists both accounts.`, `${join(etc, "at.deny")} lists both accounts.`, resultLine()]);
    expect(snapshot()).toEqual(first);
  });

  it("the read-back as root: a deny file whose last line still has no new line after the change fails, with no result line", () => {
    writeFileSync(join(etc, "cron.deny"), "choibot-agent\nchoibot-chief");
    writeFileSync(join(bin, "mv"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${join(etc, "cron.deny")} has a last line with no new line after the change.`);
    expect(r.out).not.toContain("The result:");
  });

  it("an empty deny file gets the two lines and no empty line", () => {
    writeFileSync(join(etc, "cron.deny"), "");
    expect(run().code).toBe(0);
    expect(readFileSync(join(etc, "cron.deny"), "utf8")).toBe("choibot-agent\nchoibot-chief\n");
  });

  it("a second run changes nothing: the same bytes, and each file lists both accounts", () => {
    writeFileSync(join(etc, "cron.deny"), "daemon\n");
    writeFileSync(join(etc, "at.deny"), "daemon\n");
    expect(run().code).toBe(0);
    const first = snapshot();
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out.split("\n").filter(Boolean)).toEqual([`${join(etc, "cron.deny")} lists both accounts.`, `${join(etc, "at.deny")} lists both accounts.`, resultLine()]);
    expect(snapshot()).toEqual(first);
  });

  it("an allow file that lists an agent account: the deny lines first, then a clear line and the stop; the allow files stay", () => {
    writeFileSync(join(etc, "cron.allow"), "root\nchoibot-agent\n");
    writeFileSync(join(etc, "at.allow"), "choibot-chief\n");
    writeFileSync(join(etc, "cron.deny"), "daemon\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter(Boolean)).toEqual([
      changeLine("cron.deny", "choibot-agent choibot-chief "),
      changeLine("at.deny", "choibot-agent choibot-chief "),
      `${join(etc, "cron.allow")} lists choibot-agent: that account can add cron jobs. Remove that line, then run the set-up again.`,
      `${join(etc, "at.allow")} lists choibot-chief: that account can add at jobs. Remove that line, then run the set-up again.`,
      inPlace,
    ]);
    const text = (f: string) => readFileSync(join(etc, f), "utf8");
    expect(readdirSync(etc).sort()).toEqual(["at.allow", "at.deny", "cron.allow", "cron.deny"]);
    expect([text("at.allow"), text("at.deny"), text("cron.allow"), text("cron.deny")]).toEqual(["choibot-chief\n", CRON_BOTH, "root\nchoibot-agent\n", `daemon\n${CRON_BOTH}`]);
  });

  it("the read-back as root: a deny file that still lacks an account after the change fails, with no result line", () => {
    // A mv that reports success but leaves the old file: the read-back finds the missing line.
    writeFileSync(join(bin, "mv"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${join(etc, "cron.deny")} does not list choibot-agent after the change.`);
    expect(r.out).not.toContain("The result:");
  });

  it("an allow file without the two accounts (exact lines: a space makes another name): the deny files are made", () => {
    writeFileSync(join(etc, "cron.allow"), "root\nchoibot-agent2\n# choibot-chief\n choibot-agent \n");
    const r = run();
    expect(r.code).toBe(0);
    expect(readFileSync(join(etc, "cron.deny"), "utf8")).toBe("choibot-agent\nchoibot-chief\n");
    expect(readFileSync(join(etc, "cron.allow"), "utf8")).toBe("root\nchoibot-agent2\n# choibot-chief\n choibot-agent \n");
  });

  it("lingering of one account: the deny lines first, then its line and the stop; the linger file stays", () => {
    writeFileSync(join(linger, "choibot-chief"), "");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter(Boolean)).toEqual([
      changeLine("cron.deny", "choibot-agent choibot-chief "), noAtLine(),
      "choibot-chief has lingering on: its own user manager runs without a login. Turn its lingering off, then run the set-up again.", inPlace,
    ]);
    expect(snapshot()).toEqual({ "cron.deny": `644 ${JSON.stringify(CRON_BOTH)}` });
    expect(existsSync(join(linger, "choibot-chief"))).toBe(true);
  });

  it("a deny file that is a link or a folder fails before any write, and changes nothing (even with a job of an account)", () => {
    writeFileSync(join(spool, "cron", "crontabs", "choibot-agent"), "x\n");
    writeFileSync(join(t, "elsewhere"), "x\n");
    symlinkSync(join(t, "elsewhere"), join(etc, "cron.deny"));
    mkdirSync(join(etc, "at.deny"));
    const before = snapshot();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${join(etc, "cron.deny")} is not a regular file. Look at it, then run the set-up again.`);
    expect(r.out).toContain(`${join(etc, "at.deny")} is not a regular file. Look at it, then run the set-up again.`);
    expect(r.out.trim().split("\n").at(-1)).toBe("This step changed nothing.");
    expect(r.out).not.toContain("has jobs");
    expect(snapshot()).toEqual(before);
    expect(readFileSync(join(t, "elsewhere"), "utf8")).toBe("x\n");
  });

  it("the file is named before it changes: a failed rename leaves it as it was, and no temp file", () => {
    writeFileSync(join(etc, "cron.deny"), "daemon\n");
    writeFileSync(join(bin, "mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter(Boolean)).toEqual([changeLine("cron.deny", "choibot-agent choibot-chief ")]);
    expect(readFileSync(join(etc, "cron.deny"), "utf8")).toBe("daemon\n");
    expect(readdirSync(etc)).toEqual(["cron.deny"]);
  });
});

// ======================================================================= 3b

describe("SSH_DENY, with a fake sshd and a fake systemctl", () => {
  let t: string;
  let dropDir: string;
  let drop: string;
  let bin: string;
  let main: string;
  let privsep: string;
  let bkDir: string;
  let bk: string;
  const WANT = "DenyUsers choibot-agent choibot-chief\n";
  // sshd -t: fails with $SSHD_T_FAIL; with SSHD_T_PRIVSEP while $P is not a folder ("always":
  // each time; SSHD_T_PRIVSEP_TAIL goes after the folder's name; SSHD_T_WARN: a line before); with SSHD_T_FAIL_NEW while the drop-in holds the wanted line. sshd -T as a login
  // of one account: the names of the drop-in's line when it is "included" (SSHD_INCLUDE=1), and
  // those of the main config (SSHD_MAIN). SSHD_CR=1: each line on stderr ends with CR LF, as the
  // real sshd writes it (its log to stderr).
  const SSHD = [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "$T/sshd.log"',
    'e() { if [ -n "$SSHD_CR" ]; then printf "%s\\r\\n" "$1" >&2; else printf "%s\\n" "$1" >&2; fi; }',
    'case "$1" in',
    '  -t) [ -n "$SSHD_T_WARN" ] && e "$SSHD_T_WARN"',
    '      if [ -n "$SSHD_T_PRIVSEP" ] && { [ "$SSHD_T_PRIVSEP" = always ] || [ ! -d "$P" ]; }; then e "Missing privilege separation directory: $P$SSHD_T_PRIVSEP_TAIL"; exit 255; fi',
    '      if [ -n "$SSHD_T_FAIL" ]; then e "$SSHD_T_FAIL"; e "a second line"; exit 255; fi',
    '      if [ -n "$SSHD_T_FAIL_NEW" ] && grep -qx "DenyUsers choibot-agent choibot-chief" "$DROP" 2>/dev/null; then e "$SSHD_T_FAIL_NEW"; exit 255; fi',
    '      exit 0;;',
    '  -T) [ "$2" = -C ] || exit 1',
    '      if [ "$SSHD_INCLUDE" = 1 ] && [ -f "$DROP" ]; then read -r k rest < "$DROP"; for n in $rest; do echo "denyusers $n"; done; fi',
    '      for n in $SSHD_MAIN; do echo "denyusers $n"; done',
    '      echo "port 22"; exit 0;;',
    'esac',
    'exit 1',
  ].join("\n");
  // systemctl: KILL_AT names a command (cat, try-reload-or-restart) at which it sends the signal
  // KILL_SIG to the step's shell (its parent), as a lost SSH session or Ctrl-C does.
  const SYSTEMCTL = [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "$T/systemctl.log"',
    '[ -n "$KILL_AT" ] && [ "$1" = "$KILL_AT" ] && kill -"$KILL_SIG" "$PPID"',
    'case "$1" in',
    '  cat) [ -n "$NO_UNIT" ] && exit 1; [ "$3" = "${SSH_UNIT:-ssh.service}" ] && exit 0; exit 1;;',
    '  try-reload-or-restart) [ -n "$RELOAD_FAIL" ] && exit 1; exit 0;;',
    'esac',
    'exit 1',
  ].join("\n");
  const MAIN = "Include sshd_config.d/*.conf\nPort 22\n";
  beforeEach(() => {
    t = mkdtempSync(join(tmpdir(), "strong-ssh-"));
    dropDir = join(t, "sshd_config.d");
    drop = join(dropDir, "choibot-agents.conf");
    bin = join(t, "bin");
    main = join(t, "sshd_config");
    privsep = join(t, "run", "sshd");
    bkDir = join(t, "backups");
    bk = join(bkDir, "choibot-agents-sshd.conf.old");
    for (const d of [dropDir, bin, join(t, "run"), bkDir]) mkdirSync(d, { recursive: true });
    writeFileSync(main, MAIN);
    writeFileSync(join(bin, "sshd"), `${SSHD}\n`, { mode: 0o755 });
    writeFileSync(join(bin, "systemctl"), `${SYSTEMCTL}\n`, { mode: 0o755 });
    // chown to root needs root: a stub writes its arguments (and fails for the path $CHOWN_FAIL).
    writeFileSync(join(bin, "chown"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$T/chown.log"\n[ -n "$CHOWN_FAIL" ] && [ "$3" = "$CHOWN_FAIL" ] && exit 1\nexit 0\n', { mode: 0o755 });
    // stat: the test's own uid and gid read as root's (STAT_REAL=1: as they are).
    writeFileSync(join(bin, "stat"), '#!/bin/sh\n[ -n "$STAT_REAL" ] && exec /usr/bin/stat "$@"\n/usr/bin/stat "$@" | sed "s/^$(id -u):$(id -g) /0:0 /"\n', { mode: 0o755 });
    // mktemp fails for the second name of an old file (MKTEMP_FAIL=old) or for the new file (new);
    // ln fails for the second name of an old file with LN_FAIL, and with LN_TAKEN because another
    // process made that name first. LN_LS: what the folder of that name
    // holds when ln starts, and its arguments, go into ln.log.
    writeFileSync(join(bin, "mktemp"), '#!/bin/sh\ncase "$2" in */.strong-old-XXXXXX) [ "$MKTEMP_FAIL" = old ] && exit 1;; */.strong-XXXXXX) [ "$MKTEMP_FAIL" = new ] && exit 1;; esac\nexec /usr/bin/mktemp "$@"\n', { mode: 0o755 });
    writeFileSync(join(bin, "ln"), '#!/bin/sh\nfor last; do :; done\ncase "$last" in */.strong-old-*) [ -n "$LN_FAIL" ] && exit 1; [ -n "$LN_TAKEN" ] && { echo other > "$last"; exit 1; }; [ -n "$LN_LS" ] && { ls -A "${last%/*}"; printf "%s\\n" "ln $1 $2"; } >> "$T/ln.log";; esac\nexec /usr/bin/ln "$@"\n', { mode: 0o755 });
    // rm fails for the empty temp file of that name with RM_FAIL.
    writeFileSync(join(bin, "rm"), '#!/bin/sh\nfor last; do :; done\ncase "$last" in */.strong-old-*) [ -n "$RM_FAIL" ] && exit 1;; esac\nexec /usr/bin/rm "$@"\n', { mode: 0o755 });
  });
  afterEach(() => { rmSync(t, { recursive: true, force: true }); });

  // The folders where the step looks for sshd: the fake's folder, unless a test names others.
  // `ended` holds the signal that ended the last run, if any.
  let ended: string | null = null;
  const run = (env: Record<string, string> = {}, o: { path?: string; dirs?: string; cwd?: string } = {}): { code: number | null; lines: string[] } => {
    const r = spawnSync("/bin/sh", ["-c", SSH_DENY, "sh", "choibot-agent", "choibot-chief", drop, o.dirs ?? bin, main, privsep, bk], {
      encoding: "utf8", cwd: o.cwd, env: { PATH: o.path ?? `${bin}:/usr/bin:/bin`, T: t, DROP: drop, P: privsep, SSHD_INCLUDE: "1", ...env } as unknown as NodeJS.ProcessEnv,
    });
    ended = r.signal;
    return { code: r.status, lines: `${r.stdout}${r.stderr}`.split("\n").filter(Boolean) };
  };
  const log = (name: string): string[] => (existsSync(join(t, name)) ? readFileSync(join(t, name), "utf8").trim().split("\n") : []);
  const changeLine = () => `A change to a system file outside the console's folders: ${drop} gets only the line DenyUsers choibot-agent choibot-chief`;
  const result = () => `The result: sshd denies choibot-agent and choibot-chief (sshd -T for each, a login from localhost), and no DenyUsers line comes after a Match line in ${main} and the files it includes. Not covered: an sshd started with -f and another file or with -o options (SSHD_OPTS), or a second sshd.`;
  const reloaded = "sshd reads the file now (ssh.service: a reload when it runs, else at its next start).";
  const holds = () => `${drop} holds only the line DenyUsers choibot-agent choibot-chief.`;
  const removed = () => ` ${drop} is removed again.`;
  const oldAgain = () => ` ${drop} has its old text again.`;
  const notDenied = (back: string, who = "choibot-agent"): string => `sshd does not deny ${who} (sshd -T, a login from localhost): the folder ${dropDir} is not included in ${main}, or only inside a Match block.${back} Add the line "DenyUsers choibot-agent choibot-chief" to ${main} before its first Match line, then reload sshd and run this step again.`;
  const firstFail = (line: string) => `sshd -t fails before any change, and this step changed nothing: ${line}`;
  const afterMatch = (den: string, mat: string) => `${den}: a DenyUsers line after a Match line (${mat}). Inside a Match block such a line replaces the global list for the logins that match. Put each DenyUsers line before the first Match line, in the order sshd reads its files, then run this step again.`;
  const NOTHING = " This step changed nothing.";
  const keptIn = (path: string) => `The old text of ${drop} is kept in ${path}.`;
  const stray = (name: string) => `A file of an earlier run of this step that was stopped: ${join(dropDir, name)}. This step leaves it as it is.`;
  const cutLine = (back: string) => `The step was stopped by a signal.${back} Run this step again.`;
  const failedReload = (back: string) => `systemctl try-reload-or-restart ssh.service failed.${back} The running sshd can have the old list, the new list, or be stopped ("systemctl status ssh.service" shows if it runs, and why the reload failed). Repair the reload, then run this step again.`;
  const isBack = (back: string) => ` The file is back as it was before the run:${back}`;
  const setMode = (om: string) => `${drop} had the owner and mode ${om} (uid:gid mode): now root:root 0644.`;
  const asItWas = () => ` ${drop} is as it was.`;
  const entries = () => readdirSync(dropDir).sort();

  it("the paths of the set-up: the drop-in that doctor reads, the same sshd folders as doctor, sshd's main config and its privilege separation folder", () => {
    expect(STRONG_DEFAULTS.sshDropin).toBe(SSHD_DROPIN);
    expect(STRONG_DEFAULTS.sshdDirs).toBe(SSHD_DIRS.join(" "));
    expect(SSHD_DIRS).toEqual(["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"]);
    expect(STRONG_DEFAULTS.sshdConfig).toBe("/etc/ssh/sshd_config");
    expect(STRONG_DEFAULTS.sshdPrivsep).toBe("/run/sshd");
    expect(STRONG_DEFAULTS.sshdBackup).toBe("/var/backups/choibot-agents-sshd.conf.old");
  });

  it("no sshd in the folders: one line, no change; an sshd only on PATH does not count, and one in the folders but not on PATH does", () => {
    mkdirSync(join(t, "empty"));
    expect(run({}, { dirs: `${join(t, "empty")} ${join(t, "none")}` })).toEqual({ code: 0, lines: ["No sshd on this server: no change for SSH."] });
    expect(entries()).toEqual([]);
    expect(log("sshd.log")).toEqual([]);
    const sbin = join(t, "sbin");
    mkdirSync(sbin);
    renameSync(join(bin, "sshd"), join(sbin, "sshd"));
    expect(run({}, { dirs: `${join(t, "empty")} ${sbin}` })).toEqual({ code: 0, lines: [changeLine(), reloaded, result()] });
    expect(log("sshd.log")[0]).toBe("-t");
  });

  it("a new file: sshd -t before and after the write, only the DenyUsers line, root:root 0644, then sshd -T for each account, then a reload; a second run changes nothing, and proves and reloads again", () => {
    const r = run();
    expect(r).toEqual({ code: 0, lines: [changeLine(), reloaded, result()] });
    expect(readFileSync(drop, "utf8")).toBe(WANT);
    expect(statSync(drop).mode & 0o7777).toBe(0o644);
    expect(entries()).toEqual(["choibot-agents.conf"]);
    expect(log("chown.log")).toEqual([expect.stringMatching(/^root:root -- .*\/\.strong-[A-Za-z0-9]{6}$/)]);
    expect(log("sshd.log")).toEqual(["-t", "-t", "-T -C user=choibot-agent,host=localhost,addr=127.0.0.1", "-T -C user=choibot-chief,host=localhost,addr=127.0.0.1"]);
    expect(log("systemctl.log")).toEqual(["cat -- ssh.service", "try-reload-or-restart -- ssh.service"]);
    const again = run();
    expect(again).toEqual({ code: 0, lines: [holds(), reloaded, result()] });
    expect(log("systemctl.log")).toEqual(["cat -- ssh.service", "try-reload-or-restart -- ssh.service", "cat -- ssh.service", "try-reload-or-restart -- ssh.service"]);
    expect(log("sshd.log").slice(4)).toEqual(["-t", "-T -C user=choibot-agent,host=localhost,addr=127.0.0.1", "-T -C user=choibot-chief,host=localhost,addr=127.0.0.1"]);
    expect(readFileSync(drop, "utf8")).toBe(WANT);
  });

  it("another text in the file: no print; a copy goes to the backup file (root, 0600) and one line names it; an earlier copy is never overwritten (the next free number), one with the same text is named again; on success the kept copy goes", () => {
    const old = ["DenyUsers choibot-agent", "PasswordAuthentication no", ...Array.from({ length: 23 }, (_, i) => `# line ${i + 3}`)];
    writeFileSync(drop, `${old.join("\n")}\n`);
    expect(run()).toEqual({ code: 0, lines: [keptIn(bk), changeLine(), reloaded, result()] });
    expect(readFileSync(drop, "utf8")).toBe(WANT);
    expect(readFileSync(bk, "utf8")).toBe(`${old.join("\n")}\n`);
    expect(statSync(bk).mode & 0o7777).toBe(0o600);
    expect(log("chown.log")[0]).toMatch(new RegExp(`^root:root -- ${bkDir}/\\.choibot-agents-sshd\\.conf\\.old\\.[A-Za-z0-9]{6}$`));
    expect(entries()).toEqual(["choibot-agents.conf"]);
    // The same line without its new line is another text too: the next number.
    writeFileSync(drop, WANT.trimEnd());
    expect(run().lines).toEqual([keptIn(`${bk}.1`), changeLine(), reloaded, result()]);
    expect(readFileSync(`${bk}.1`, "utf8")).toBe(WANT.trimEnd());
    // The text of an earlier copy: that copy is named, no new one.
    writeFileSync(drop, `${old.join("\n")}\n`);
    expect(run().lines[0]).toBe(keptIn(bk));
    // A link at a free name is passed over, never written through.
    symlinkSync(join(t, "elsewhere"), `${bk}.2`);
    writeFileSync(drop, "X11Forwarding no\n");
    expect(run().lines[0]).toBe(keptIn(`${bk}.3`));
    expect(existsSync(join(t, "elsewhere"))).toBe(false);
    expect(readdirSync(bkDir).sort()).toEqual(["choibot-agents-sshd.conf.old", "choibot-agents-sshd.conf.old.1", "choibot-agents-sshd.conf.old.2", "choibot-agents-sshd.conf.old.3"]);
  });

  it("the backup folder is not there: the old text cannot be copied, and the step changed nothing", () => {
    rmSync(bkDir, { recursive: true });
    writeFileSync(drop, "PasswordAuthentication no\n");
    const ino = statSync(drop).ino;
    expect(run()).toEqual({ code: 1, lines: [`The old text of ${drop} cannot be copied to ${bk}. This step changed nothing.`] });
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    expect(statSync(drop).ino).toBe(ino);
    expect(entries()).toEqual(["choibot-agents.conf"]);
    expect(log("systemctl.log")).toEqual([]);
  });

  it("sshd -t fails before any change: one line with sshd's first line; no file is made, an old file stays as it was", () => {
    expect(run({ SSHD_T_FAIL: "line 1: Bad configuration option" })).toEqual({ code: 1, lines: [firstFail("line 1: Bad configuration option")] });
    expect(entries()).toEqual([]);
    writeFileSync(drop, "PasswordAuthentication no\n");
    const ino = statSync(drop).ino;
    expect(run({ SSHD_T_FAIL: "line 1: Bad configuration option" })).toEqual({ code: 1, lines: [firstFail("line 1: Bad configuration option")] });
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    expect(statSync(drop).ino).toBe(ino);
    expect(entries()).toEqual(["choibot-agents.conf"]);
    expect(log("systemctl.log")).toEqual([]);
    expect(log("chown.log")).toEqual([]);
  });

  it("sshd -t fails only with the new file: a new file is removed again, an old file gets its old text again (the same file); no reload", () => {
    expect(run({ SSHD_T_FAIL_NEW: "line 1: Bad configuration option" })).toEqual({ code: 1, lines: [changeLine(), `sshd -t fails with the new file (line 1: Bad configuration option).${removed()}`] });
    expect(entries()).toEqual([]);
    writeFileSync(drop, "PasswordAuthentication no\n");
    const ino = statSync(drop).ino;
    const r = run({ SSHD_T_FAIL_NEW: "line 1: Bad configuration option" });
    expect(r).toEqual({ code: 1, lines: [keptIn(bk), changeLine(), `sshd -t fails with the new file (line 1: Bad configuration option).${oldAgain()}`] });
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    expect(statSync(drop).ino).toBe(ino);
    expect(entries()).toEqual(["choibot-agents.conf"]);
    expect(log("systemctl.log")).toEqual([]);
  });

  it("the first sshd -t asks for its privilege separation folder: the step makes it (root:root 0755), one line, and runs sshd -t again", () => {
    const made = `sshd -t asks for its folder ${privsep}: made it (root:root 0755).`;
    expect(run({ SSHD_T_PRIVSEP: "1" })).toEqual({ code: 0, lines: [made, changeLine(), reloaded, result()] });
    expect(statSync(privsep).isDirectory()).toBe(true);
    expect(statSync(privsep).mode & 0o7777).toBe(0o755);
    expect(log("chown.log")[0]).toBe(`root:root -- ${privsep}`);
    expect(log("sshd.log").slice(0, 3)).toEqual(["-t", "-t", "-t"]);
    // sshd -t still fails with the folder: no other change.
    rmSync(privsep, { recursive: true });
    rmSync(drop);
    expect(run({ SSHD_T_PRIVSEP: "always" })).toEqual({ code: 1, lines: [made, `sshd -t still fails, and this step changed nothing else: Missing privilege separation directory: ${privsep}`] });
    expect(entries()).toEqual([]);
    // Something is there at that path: the step makes nothing.
    rmSync(privsep, { recursive: true });
    writeFileSync(privsep, "x\n");
    expect(run({ SSHD_T_PRIVSEP: "always" })).toEqual({ code: 1, lines: [firstFail(`Missing privilege separation directory: ${privsep}`)] });
    expect(readFileSync(privsep, "utf8")).toBe("x\n");
    // The output ends with that line: a warning line before it does not count.
    rmSync(privsep);
    expect(run({ SSHD_T_PRIVSEP: "1", SSHD_T_WARN: "line 9: Deprecated option UsePrivilegeSeparation" }).lines[0]).toBe(made);
    rmSync(privsep, { recursive: true });
    rmSync(drop);
    // Only a line that ends with the folder's name counts: another folder is a failure.
    expect(run({ SSHD_T_PRIVSEP: "1", SSHD_T_PRIVSEP_TAIL: "-other" })).toEqual({ code: 1, lines: [firstFail(`Missing privilege separation directory: ${privsep}-other`)] });
    expect(existsSync(privsep)).toBe(false);
  });

  it("sshd ends each line of its stderr with CR LF (the real sshd does): the step makes the folder in the same way, and no line of the step holds a CR", () => {
    const made = `sshd -t asks for its folder ${privsep}: made it (root:root 0755).`;
    expect(run({ SSHD_T_PRIVSEP: "1", SSHD_CR: "1" })).toEqual({ code: 0, lines: [made, changeLine(), reloaded, result()] });
    expect(statSync(privsep).isDirectory()).toBe(true);
    expect(statSync(privsep).mode & 0o7777).toBe(0o755);
    expect(log("sshd.log").slice(0, 3)).toEqual(["-t", "-t", "-t"]);
    // A warning line before it (also with CR LF) does not count.
    rmSync(privsep, { recursive: true });
    rmSync(drop);
    expect(run({ SSHD_T_PRIVSEP: "1", SSHD_CR: "1", SSHD_T_WARN: "line 9: Deprecated option UsePrivilegeSeparation" }).lines[0]).toBe(made);
    // Another folder is still a failure, and its line has no CR.
    rmSync(privsep, { recursive: true });
    rmSync(drop);
    expect(run({ SSHD_T_PRIVSEP: "1", SSHD_CR: "1", SSHD_T_PRIVSEP_TAIL: "-other" })).toEqual({ code: 1, lines: [firstFail(`Missing privilege separation directory: ${privsep}-other`)] });
    expect(existsSync(privsep)).toBe(false);
    // The three lines that quote sshd: no CR in them.
    expect(run({ SSHD_T_PRIVSEP: "always", SSHD_CR: "1" })).toEqual({ code: 1, lines: [made, `sshd -t still fails, and this step changed nothing else: Missing privilege separation directory: ${privsep}`] });
    rmSync(privsep, { recursive: true });
    expect(run({ SSHD_T_FAIL: "line 1: Bad configuration option", SSHD_CR: "1" })).toEqual({ code: 1, lines: [firstFail("line 1: Bad configuration option")] });
    expect(run({ SSHD_T_FAIL_NEW: "line 1: Bad configuration option", SSHD_CR: "1" })).toEqual({ code: 1, lines: [changeLine(), `sshd -t fails with the new file (line 1: Bad configuration option).${removed()}`] });
    expect(entries()).toEqual([]);
  });

  it("the file has no effect (no Include of its folder, or one inside a Match block): a new file is removed, an old file gets its old text again, a file that was there with the line stays; the line names what to add; no reload", () => {
    expect(run({ SSHD_INCLUDE: "0" })).toEqual({ code: 1, lines: [changeLine(), notDenied(removed())] });
    expect(entries()).toEqual([]);
    expect(log("systemctl.log")).toEqual([]);
    writeFileSync(drop, "PasswordAuthentication no\n");
    expect(run({ SSHD_INCLUDE: "0" }).lines.at(-1)).toBe(notDenied(oldAgain()));
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    // A file that was there before the run is never removed.
    writeFileSync(drop, WANT);
    chmodSync(drop, 0o644);
    expect(run({ SSHD_INCLUDE: "0" })).toEqual({ code: 1, lines: [holds(), notDenied("")] });
    expect(readFileSync(drop, "utf8")).toBe(WANT);
    expect(entries()).toEqual(["choibot-agents.conf"]);
  });

  it("one account only in the list is no proof: the line names the other account", () => {
    const r = run({ SSHD_INCLUDE: "0", SSHD_MAIN: "choibot-agent" });
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(notDenied(removed(), "choibot-chief"));
  });

  it("no drop-in folder: no file is made; the main config's DenyUsers line is the proof, else the line names what to add", () => {
    rmSync(dropDir, { recursive: true });
    expect(run({ SSHD_MAIN: "choibot-agent choibot-chief" })).toEqual({ code: 0, lines: [`No folder ${dropDir}: no file is made.`, reloaded, result()] });
    expect(run()).toEqual({ code: 1, lines: [`No folder ${dropDir}: no file is made.`, notDenied("")] });
    expect(existsSync(dropDir)).toBe(false);
    expect(log("systemctl.log")).toEqual(["cat -- ssh.service", "try-reload-or-restart -- ssh.service"]);
  });

  it("the file is a link or a folder: the step stops before any change", () => {
    writeFileSync(join(t, "elsewhere"), "x\n");
    symlinkSync(join(t, "elsewhere"), drop);
    const r = run();
    expect(r).toEqual({ code: 1, lines: [`${drop} is not a regular file. Look at it, then run the set-up again. This step changed nothing.`] });
    expect(readFileSync(join(t, "elsewhere"), "utf8")).toBe("x\n");
    expect(log("sshd.log")).toEqual([]);
  });

  it("the unit sshd.service (another distribution), no ssh unit, and a reload that fails: the state from before the run comes back, and the line names the next action", () => {
    expect(run({ SSH_UNIT: "sshd.service" }).lines).toContain("sshd reads the file now (sshd.service: a reload when it runs, else at its next start).");
    rmSync(drop);
    expect(run({ NO_UNIT: "1" })).toEqual({ code: 0, lines: [changeLine(), "No ssh unit in systemd: sshd reads the file at its next start.", result()] });
    rmSync(drop);
    expect(run({ RELOAD_FAIL: "1" })).toEqual({ code: 1, lines: [changeLine(), failedReload(isBack(removed()))] });
    expect(entries()).toEqual([]);
    expect(run()).toEqual({ code: 0, lines: [changeLine(), reloaded, result()] });
    // The file is already the wanted one: the reload runs all the same; its failure puts nothing back.
    expect(run({ RELOAD_FAIL: "1" })).toEqual({ code: 1, lines: [holds(), failedReload(` This run did not change the text of ${drop}.`)] });
    expect(readFileSync(drop, "utf8")).toBe(WANT);
    writeFileSync(drop, "PasswordAuthentication no\n");
    expect(run({ RELOAD_FAIL: "1" }).lines.at(-1)).toBe(failedReload(isBack(oldAgain())));
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    expect(entries()).toEqual(["choibot-agents.conf"]);
  });

  it("a signal (HUP, INT, TERM, PIPE) after the write and before the reload: the state from before the run comes back, one line, exit 1; the next run does the whole change", () => {
    for (const sig of ["HUP", "INT", "TERM", "PIPE"]) {
      expect(run({ KILL_AT: "cat", KILL_SIG: sig })).toEqual({ code: 1, lines: [changeLine(), cutLine(removed())] });
      expect(entries()).toEqual([]);
    }
    writeFileSync(drop, "PasswordAuthentication no\n");
    const ino = statSync(drop).ino;
    expect(run({ KILL_AT: "cat", KILL_SIG: "HUP" })).toEqual({ code: 1, lines: [keptIn(bk), changeLine(), cutLine(oldAgain())] });
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    expect(statSync(drop).ino).toBe(ino);
    expect(entries()).toEqual(["choibot-agents.conf"]);
    expect(run()).toEqual({ code: 0, lines: [keptIn(bk), changeLine(), reloaded, result()] });
    expect(readFileSync(drop, "utf8")).toBe(WANT);
    // A signal in a run that writes nothing: nothing to put back.
    expect(run({ KILL_AT: "cat", KILL_SIG: "HUP" })).toEqual({ code: 1, lines: [holds(), cutLine("")] });
    expect(readFileSync(drop, "utf8")).toBe(WANT);
  });

  it("a signal in a run that makes a new file removes only the files of that run: a file in the current folder with the name of a config keyword stays", () => {
    const cwd = join(t, "cwd");
    mkdirSync(cwd);
    for (const n of ["Port", "Include", "DenyUsers"]) writeFileSync(join(cwd, n), "x\n");
    expect(run({ KILL_AT: "cat", KILL_SIG: "TERM" }, { cwd })).toEqual({ code: 1, lines: [changeLine(), cutLine(removed())] });
    expect(readdirSync(cwd).sort()).toEqual(["DenyUsers", "Include", "Port"]);
    expect(entries()).toEqual([]);
  });

  it("from the reload on, a signal (HUP, INT, TERM, PIPE: also a closed output) ends the step and puts nothing back: the new file stays, the old text stays under its second name, and the next run names that file and proves the new one", () => {
    for (const sig of ["HUP", "INT", "TERM", "PIPE"]) {
      writeFileSync(drop, "PasswordAuthentication no\n");
      expect(run({ KILL_AT: "try-reload-or-restart", KILL_SIG: sig })).toEqual({ code: null, lines: [keptIn(bk), changeLine()] });
      expect(ended).toBe(`SIG${sig}`);
      expect(readFileSync(drop, "utf8")).toBe(WANT);
      const copy = entries().find((e) => e.startsWith(".strong-old-")) ?? "";
      expect(readFileSync(join(dropDir, copy), "utf8")).toBe("PasswordAuthentication no\n");
      expect(run()).toEqual({ code: 0, lines: [stray(copy), holds(), reloaded, result()] });
      rmSync(join(dropDir, copy));
    }
    expect(entries()).toEqual(["choibot-agents.conf"]);
  });

  it("a file with the wanted text but another owner or mode: chown and chmod before the proof, one line; a failure stops the step with one line", () => {
    writeFileSync(drop, WANT);
    chmodSync(drop, 0o600);
    expect(run()).toEqual({ code: 0, lines: [holds(), setMode("0:0 600"), reloaded, result()] });
    expect(statSync(drop).mode & 0o7777).toBe(0o644);
    expect(log("chown.log")).toEqual([`root:root -- ${drop}`]);
    // The owner is not root (here: the test's own account, as it is).
    const me = `${userInfo().uid}:${userInfo().gid}`;
    expect(run({ STAT_REAL: "1" }).lines.slice(0, 2)).toEqual([holds(), setMode(`${me} 644`)]);
    // root:root 0644 already: no chown, no line.
    expect(run()).toEqual({ code: 0, lines: [holds(), reloaded, result()] });
    expect(log("chown.log")).toHaveLength(2);
    // chown fails: the step stops before the proof.
    chmodSync(drop, 0o640);
    rmSync(join(t, "sshd.log"));
    expect(run({ CHOWN_FAIL: drop })).toEqual({ code: 1, lines: [holds(), `${drop} has the owner and mode 0:0 640 (uid:gid mode) and cannot get root:root 0644. Look at it, then run this step again.`] });
    expect(log("sshd.log")).toEqual(["-t"]);
    expect(statSync(drop).mode & 0o7777).toBe(0o640);
  });

  it("a temp file or a second name that cannot be made: one line, and the file is as it was", () => {
    writeFileSync(drop, "PasswordAuthentication no\n");
    const ino = statSync(drop).ino;
    expect(run({ MKTEMP_FAIL: "old" })).toEqual({ code: 1, lines: [keptIn(bk), `No second name for ${drop} can be made in ${dropDir} (mktemp).${asItWas()}`] });
    expect(run({ LN_FAIL: "1" })).toEqual({ code: 1, lines: [keptIn(bk), `No second name for ${drop} can be made in ${dropDir} (ln).${asItWas()}`] });
    expect(run({ MKTEMP_FAIL: "new" })).toEqual({ code: 1, lines: [keptIn(bk), changeLine(), `No temp file for the new text can be made in ${dropDir} (mktemp).${asItWas()}`] });
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    expect(statSync(drop).ino).toBe(ino);
    expect(entries()).toEqual(["choibot-agents.conf"]);
    rmSync(drop);
    expect(run({ MKTEMP_FAIL: "new" })).toEqual({ code: 1, lines: [changeLine(), `No temp file for the new text can be made in ${dropDir} (mktemp).${asItWas()}`] });
    expect(entries()).toEqual([]);
  });

  it("a second name that fails: the line names the true step, and a name that another process made stays", () => {
    writeFileSync(drop, "PasswordAuthentication no\n");
    const others = () => entries().filter((e) => e.startsWith(".strong-old-"));
    expect(run({ LN_TAKEN: "1" })).toEqual({ code: 1, lines: [keptIn(bk), `No second name for ${drop} can be made in ${dropDir} (ln).${asItWas()}`] });
    expect(others().map((e) => readFileSync(join(dropDir, e), "utf8"))).toEqual(["other\n"]);
    for (const e of others()) rmSync(join(dropDir, e));
    expect(run({ RM_FAIL: "1" })).toEqual({ code: 1, lines: [keptIn(bk), `No second name for ${drop} can be made in ${dropDir} (rm).${asItWas()}`] });
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
  });

  it("the second name is made by a plain link to a free name: no ln -f, whose own temp name (Cu*) a stop can leave in the folder", () => {
    writeFileSync(drop, "PasswordAuthentication no\n");
    expect(run({ LN_LS: "1" }).code).toBe(0);
    expect(log("ln.log")).toEqual(["choibot-agents.conf", "ln -T --"]);
    expect(entries()).toEqual(["choibot-agents.conf"]);
  });

  it("files of an earlier run that was stopped: one line for each at the start; the step removes none", () => {
    writeFileSync(join(dropDir, ".strong-old-AbC123"), "PasswordAuthentication no\n");
    writeFileSync(join(dropDir, ".strong-XyZ789"), WANT);
    expect(run()).toEqual({ code: 0, lines: [stray(".strong-XyZ789"), stray(".strong-old-AbC123"), changeLine(), reloaded, result()] });
    expect(entries()).toEqual([".strong-XyZ789", ".strong-old-AbC123", "choibot-agents.conf"]);
  });

  it("a move back that fails: the line names the copy of the old text and says that the config can now fail sshd -t; the next run names that copy at its start", () => {
    writeFileSync(drop, "PasswordAuthentication no\n");
    writeFileSync(join(bin, "mv"), '#!/bin/sh\n[ -e "$T/mv.once" ] && exit 1\n: > "$T/mv.once"\nexec /bin/mv "$@"\n', { mode: 0o755 });
    const r = run({ SSHD_INCLUDE: "0" });
    expect(r.code).toBe(1);
    const copy = entries().find((e) => e.startsWith(".strong-old-")) ?? "";
    expect(copy).toMatch(/^\.strong-old-[A-Za-z0-9]{6}$/);
    expect(r.lines.at(-1)).toBe(notDenied(` The move back failed: ${drop} keeps the new line, its old text is in ${join(dropDir, copy)}, and the config can now fail sshd -t.`));
    expect(readFileSync(drop, "utf8")).toBe(WANT);
    rmSync(join(bin, "mv"));
    expect(run().lines[0]).toBe(stray(copy));
    expect(readFileSync(join(dropDir, copy), "utf8")).toBe("PasswordAuthentication no\n");
  });

  it("a failed rename leaves no temp file, no new file, and an old file as it was", () => {
    writeFileSync(join(bin, "mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failed = `The new text cannot be put in ${drop} (a write, chown, chmod or mv failed).${asItWas()}`;
    expect(run()).toEqual({ code: 1, lines: [changeLine(), failed] });
    expect(entries()).toEqual([]);
    writeFileSync(drop, "PasswordAuthentication no\n");
    expect(run()).toEqual({ code: 1, lines: [keptIn(bk), changeLine(), failed] });
    expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
    expect(entries()).toEqual(["choibot-agents.conf"]);
  });

  describe("a DenyUsers line after a Match line", () => {
    it("in the main config before the change: one line, and this step changed nothing (any case, Keyword=value)", () => {
      for (const [m, d] of [["Match Address 10.0.0.0/8", "  DenyUsers other"], ["match all", "\tdenyusers=other"], ["  MATCH User git", "DENYUSERS other"]]) {
        writeFileSync(main, `${MAIN}${m}\n${d}\n`);
        writeFileSync(drop, "PasswordAuthentication no\n");
        expect(run()).toEqual({ code: 1, lines: [`${afterMatch(`${main} line 4`, `${main} line 3`)}${NOTHING}`] });
        expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
        expect(log("sshd.log")).toEqual(["-t"]);
        rmSync(join(t, "sshd.log"));
      }
    });

    it("a Match block in an earlier drop-in (as a stock 60-sftp.conf): sshd ends it at the end of that file, so the step passes", () => {
      writeFileSync(join(dropDir, "50-cloud-init.conf"), "PasswordAuthentication no\n");
      writeFileSync(join(dropDir, "60-sftp.conf"), "Match Group sftp\n  ChrootDirectory %h\n  ForceCommand internal-sftp\n");
      expect(run()).toEqual({ code: 0, lines: [changeLine(), reloaded, result()] });
      expect(run()).toEqual({ code: 0, lines: [holds(), reloaded, result()] });
    });

    it("an Include inside a Match block of the main config: found after the change, the old state comes back; a file that was there with the line stays", () => {
      writeFileSync(main, "Match User deploy\n  PasswordAuthentication yes\nInclude sshd_config.d/*.conf\n");
      const den = `${drop} line 1`;
      const mat = `${main} line 1`;
      expect(run()).toEqual({ code: 1, lines: [changeLine(), `${afterMatch(den, mat)}${removed()}`] });
      expect(entries()).toEqual([]);
      writeFileSync(drop, "PasswordAuthentication no\n");
      expect(run().lines.at(-1)).toBe(`${afterMatch(den, mat)}${oldAgain()}`);
      expect(readFileSync(drop, "utf8")).toBe("PasswordAuthentication no\n");
      // A file that was there with the line: found before any change; it stays.
      writeFileSync(drop, WANT);
      chmodSync(drop, 0o644);
      expect(run()).toEqual({ code: 1, lines: [`${afterMatch(den, mat)}${NOTHING}`] });
      expect(readFileSync(drop, "utf8")).toBe(WANT);
      expect(log("systemctl.log")).toEqual([]);
    });

    it("a keyword in double quotes or with a CR before it or at the end of its line counts, as for sshd", () => {
      for (const [m, d] of [['"Match" User git', "  DenyUsers other"], ["Match all\r", '"Deny"Users other\r'], ["match\r", "DenyUsers\tother"], ["\rMatch all", "\r \tDenyUsers other"]]) {
        writeFileSync(main, `${MAIN}${m}\n${d}\n`);
        expect(run()).toEqual({ code: 1, lines: [`${afterMatch(`${main} line 4`, `${main} line 3`)}${NOTHING}`] });
      }
      // An Include line with a CR at its end reads its file.
      writeFileSync(join(t, "extra.conf"), "Match all\nDenyUsers other\n");
      writeFileSync(main, `${MAIN}Include extra.conf\r\n`);
      expect(run()).toEqual({ code: 1, lines: [`${afterMatch(`${join(t, "extra.conf")} line 2`, `${join(t, "extra.conf")} line 1`)}${NOTHING}`] });
    });

    it("a DenyUsers line before the first Match line, and a Match block with no DenyUsers line: no stop", () => {
      writeFileSync(main, `DenyUsers other\n${MAIN}Match User git\n  ForceCommand git-shell\n# DenyUsers in a comment\n`);
      expect(run()).toEqual({ code: 0, lines: [changeLine(), reloaded, result()] });
    });

    it("Include lines in included files, relative and absolute, with a glob: the files are read in place, in order, with their own line numbers; the Match state of the includer comes back after each file", () => {
      mkdirSync(join(t, "sub"));
      const late = join(t, "late.conf");
      writeFileSync(join(t, "extra.conf"), "Include sub/*.conf\nDenyUsers x\n");
      writeFileSync(join(t, "sub", "a.conf"), "X11Forwarding no\n");
      writeFileSync(join(t, "sub", "b.conf"), `Include = ${late}\n`);
      writeFileSync(late, "Match LocalPort 2222\n");
      writeFileSync(main, `${MAIN}Include extra.conf\nPermitRootLogin no\nDenyUsers other\n`);
      // late.conf's Match block ends with late.conf: extra.conf line 2 and the main config's line 5 pass.
      expect(run().code).toBe(0);
      // In the same file, a DenyUsers line after its Match line stops the step.
      writeFileSync(late, "Match LocalPort 2222\n  DenyUsers other\n");
      expect(run()).toEqual({ code: 1, lines: [`${afterMatch(`${late} line 2`, `${late} line 1`)}${NOTHING}`] });
      // A Match line before an Include: the included files are inside that block.
      writeFileSync(late, "ClientAliveInterval 30\n");
      writeFileSync(join(t, "sub", "a.conf"), "DenyUsers y\n");
      writeFileSync(join(t, "extra.conf"), "Match all\nInclude sub/*.conf\n");
      expect(run()).toEqual({ code: 1, lines: [`${afterMatch(`${join(t, "sub", "a.conf")} line 1`, `${join(t, "extra.conf")} line 1`)}${NOTHING}`] });
    });

    it("an Include loop stops after 16 levels; a main config that is not there stops; both change nothing", () => {
      writeFileSync(join(t, "loop.conf"), "Include loop.conf\n");
      writeFileSync(main, `${MAIN}Include loop.conf\n`);
      expect(run()).toEqual({ code: 1, lines: [`${join(t, "loop.conf")}: Include lines more than 16 levels deep. Look at the sshd config, then run this step again.${NOTHING}`] });
      rmSync(main);
      expect(run()).toEqual({ code: 1, lines: [`${main} cannot be read as a file. Look at the sshd config, then run this step again.${NOTHING}`] });
      expect(entries()).toEqual([]);
    });
  });

  describe("SSHD_FOLDER, the first step of a root copy", () => {
    const folder = (env: Record<string, string> = {}, dirs = bin): { code: number | null; lines: string[] } => {
      const r = spawnSync("/bin/sh", ["-c", SSHD_FOLDER, "sh", dirs, privsep], {
        encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, T: t, DROP: drop, P: privsep, ...env } as unknown as NodeJS.ProcessEnv,
      });
      return { code: r.status, lines: `${r.stdout}${r.stderr}`.split("\n").filter(Boolean) };
    };
    const made = () => `sshd -t asks for its folder ${privsep}: made it (root:root 0755).`;
    const asks = () => `Missing privilege separation directory: ${privsep}`;

    it("the same text as the ssh step for the two shared pieces: no second copy", () => {
      const [head, find, none, ...asked] = SSHD_FOLDER.split("\n");
      expect(head).toBe('p=$2 s="" c=$(printf "\\r")');
      expect(none).toBe('[ -n "$s" ] || exit 0');
      const deny = SSH_DENY.split("\n");
      expect(deny).toContain(find.replace('"$1"', '"$4"').replace("$1;", "$4;"));
      const at = deny.indexOf(asked[0]);
      expect(at).toBeGreaterThan(0);
      expect(deny.slice(at, at + asked.length)).toEqual(asked);
      expect(asked.at(-1)).toBe("fi");
    });

    it("sshd -t asks for its folder: made (root:root 0755) with one line, and sshd -t runs again; the same with CR LF and with a warning line before", () => {
      const envs: Record<string, string>[] = [{}, { SSHD_CR: "1" }, { SSHD_CR: "1", SSHD_T_WARN: "line 9: Deprecated option UsePrivilegeSeparation" }];
      for (const env of envs) {
        expect(folder({ SSHD_T_PRIVSEP: "1", ...env })).toEqual({ code: 0, lines: [made()] });
        expect(lstatSync(privsep).isDirectory()).toBe(true);
        expect(lstatSync(privsep).mode & 0o7777).toBe(0o755);
        expect(log("chown.log")).toEqual([`root:root -- ${privsep}`]);
        expect(log("sshd.log")).toEqual(["-t", "-t"]);
        // A second run: the folder is there, sshd -t passes, no line and no change.
        expect(folder({ SSHD_T_PRIVSEP: "1", ...env })).toEqual({ code: 0, lines: [] });
        expect(log("chown.log")).toHaveLength(1);
        rmSync(privsep, { recursive: true });
        rmSync(join(t, "chown.log"));
        rmSync(join(t, "sshd.log"));
      }
    });

    it("sshd -t passes, or no sshd in the folders: no line and no change", () => {
      expect(folder()).toEqual({ code: 0, lines: [] });
      expect(log("sshd.log")).toEqual(["-t"]);
      mkdirSync(join(t, "empty"));
      // The sshd on PATH does not count: only the folders of the step.
      expect(folder({ SSHD_T_PRIVSEP: "always" }, join(t, "empty"))).toEqual({ code: 0, lines: [] });
      expect(log("sshd.log")).toEqual(["-t"]);
      expect(existsSync(privsep)).toBe(false);
      expect(log("chown.log")).toEqual([]);
    });

    it("a name of another type at the folder's path: said, the step fails, and the name and what a link names stay as they are", () => {
      // A file.
      writeFileSync(privsep, "x\n");
      expect(folder({ SSHD_T_PRIVSEP: "always" })).toEqual({ code: 1, lines: [firstFail(asks())] });
      expect(readFileSync(privsep, "utf8")).toBe("x\n");
      rmSync(privsep);
      // A link to a folder: nothing is made in it, and its mode stays.
      const other = join(t, "other");
      mkdirSync(other, { mode: 0o700 });
      symlinkSync(other, privsep);
      expect(folder({ SSHD_T_PRIVSEP: "always", SSHD_CR: "1" })).toEqual({ code: 1, lines: [firstFail(asks())] });
      expect(lstatSync(privsep).isSymbolicLink()).toBe(true);
      expect(statSync(other).mode & 0o7777).toBe(0o700);
      expect(readdirSync(other)).toEqual([]);
      rmSync(privsep);
      // A link to a name that is not there: the name is not made.
      symlinkSync(join(t, "gone"), privsep);
      expect(folder({ SSHD_T_PRIVSEP: "1" })).toEqual({ code: 1, lines: [firstFail(asks())] });
      expect(lstatSync(privsep).isSymbolicLink()).toBe(true);
      expect(existsSync(join(t, "gone"))).toBe(false);
      expect(log("chown.log")).toEqual([]);
    });

    it("sshd -t fails for another cause, or still fails with the folder: said with the ssh step's words, and the step fails", () => {
      expect(folder({ SSHD_T_FAIL: "line 1: Bad configuration option", SSHD_CR: "1" })).toEqual({ code: 1, lines: [firstFail("line 1: Bad configuration option")] });
      expect(folder({ SSHD_T_PRIVSEP: "1", SSHD_T_PRIVSEP_TAIL: "-other" })).toEqual({ code: 1, lines: [firstFail(`${asks()}-other`)] });
      expect(existsSync(privsep)).toBe(false);
      expect(log("chown.log")).toEqual([]);
      expect(folder({ SSHD_T_PRIVSEP: "always" })).toEqual({ code: 1, lines: [made(), `sshd -t still fails, and this step changed nothing else: ${asks()}`] });
      rmSync(privsep, { recursive: true });
      // The folder cannot get its owner: it is removed again.
      expect(folder({ SSHD_T_PRIVSEP: "1", CHOWN_FAIL: privsep })).toEqual({ code: 1, lines: [`sshd -t asks for its folder ${privsep}, and it cannot get the owner root. This step changed nothing.`] });
      expect(existsSync(privsep)).toBe(false);
    });

    // The plan of a root copy, run with sshd's folder missing. The folder's command runs for real
    // (with the stand-in sshd); each other command is a fake that passes, but for `failAt`.
    const runCopy = (failAt: (argv: string[]) => boolean): { code: number; log: string[]; calls: string[] } => {
      const envFile = join(t, "console.env");
      writeFileSync(envFile, "PORT=1\n");
      const calls: string[] = [];
      const exec: Exec = (argv, x = {}) => {
        calls.push(argv[2] === SSHD_FOLDER ? "sshd-folder" : argv.join(" "));
        if (argv[2] === SSHD_FOLDER) {
          const r = spawnSync("/bin/sh", argv.slice(1), { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, T: t, DROP: drop, P: privsep, SSHD_T_PRIVSEP: "1", SSHD_CR: "1" } as unknown as NodeJS.ProcessEnv });
          return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
        }
        if (failAt(argv)) return { code: 1, out: "setfacl: data.json: Operation not permitted\n" };
        if (argv[0] === "id" && argv[1] === "-u") return { code: 0, out: argv.at(-1) === "choibot-chief" ? "1002\n" : "1001\n" };
        if (argv[0] === "timeout" && x.as) return { code: 0, out: readFileSync(argv.at(-1)!, "utf8") };
        return { code: 0, out: "" };
      };
      const out: string[] = [];
      const code = applyPlan(strongPlan({ ...FACTS, envFile }, { ...STRONG_DEFAULTS, sshdDirs: bin, sshdPrivsep: privsep }, undefined, { copy: COPY }), {
        exec, envFile, log: (s) => out.push(s), writeFile: () => {}, dir: () => null,
        strays: () => ({ lines: [], stuck: [], why: null }), layout: () => null,
      });
      return { code, log: out, calls };
    };

    it("a root copy whose shared step fails: sshd's folder is there after the run, for the ssh step of a later run in the same boot", () => {
      expect(existsSync(privsep)).toBe(false);
      const r = runCopy((argv) => argv[2] === SHARED_ACL_SH);
      expect(r.code).toBe(1);
      const steps = r.log.filter((l) => l.startsWith("→ ")).map((l) => l.slice(2, l.indexOf(":")));
      expect(steps[0]).toBe("sshd-folder");
      expect(steps.at(-1)).toBe("shared");
      expect(steps).not.toContain("ssh");
      expect(r.log.at(-1)).toMatch(/^✖ shared: The access list of \/opt\/choibot\/widgets is not set on each entry of choibot\./);
      // The folder was made by the first command of the run, and the run says it.
      expect(r.calls[0]).toBe("sshd-folder");
      expect(r.log[1]).toBe(`    ${made()}`);
      expect(lstatSync(privsep).isDirectory()).toBe(true);
      expect(lstatSync(privsep).mode & 0o7777).toBe(0o755);
      expect(log("chown.log")).toEqual([`root:root -- ${privsep}`]);
    });

    it("a root copy whose stopped check fails: the folder is there too; a first set-up has no such step", () => {
      const r = runCopy((argv) => argv[0] === "bash" && (argv[2] ?? "").startsWith("systemctl is-active --quiet"));
      expect(r.code).toBe(1);
      expect(r.log.at(-1)).toMatch(/^✖ stopped: /);
      expect(r.calls).toHaveLength(2);
      expect(lstatSync(privsep).isDirectory()).toBe(true);
      expect(strongPlan(FACTS).map((s) => s.id)).not.toContain("sshd-folder");
    });
  });
});

// ======================================================================= 4

describe("confWithKeys", () => {
  it("adds new keys at the end, in their order, with a last new line", () => {
    expect(confWithKeys("A=1\n", { B: "2", C: "3" })).toBe("A=1\nB=2\nC=3\n");
    expect(confWithKeys("A=1", { B: "2" })).toBe("A=1\nB=2\n");
    expect(confWithKeys("", { B: "2" })).toBe("B=2\n");
  });

  it("replaces a key in its place; comments, blank lines and other lines stay", () => {
    expect(confWithKeys("# the helper\n\nA=1\nCHIEF_TMP_DIR=/old\nB=2\n", { CHIEF_TMP_DIR: "/new" })).toBe("# the helper\n\nA=1\nCHIEF_TMP_DIR=/new\nB=2\n");
  });

  it("a key that only shares a prefix is another key", () => {
    expect(confWithKeys("CHIEF_TMP_DIR=/d\n", { CHIEF_TMP: "/t" })).toBe("CHIEF_TMP_DIR=/d\nCHIEF_TMP=/t\n");
    expect(confWithKeys("CHIEF_TMP=/t\n", { CHIEF_TMP_DIR: "/d" })).toBe("CHIEF_TMP=/t\nCHIEF_TMP_DIR=/d\n");
  });

  it("a commented-out key stays a comment, and the key is added at the end", () => {
    expect(confWithKeys("#CHIEF_TMP_DIR=/old\n# CHIEF_TSCONFIG=/x\n", { CHIEF_TMP_DIR: "/new" })).toBe("#CHIEF_TMP_DIR=/old\n# CHIEF_TSCONFIG=/x\nCHIEF_TMP_DIR=/new\n");
  });

  it("a key twice: the first line gets the value, the later lines go", () => {
    expect(confWithKeys("K=1\nX=0\nK=2\n", { K: "v" })).toBe("K=v\nX=0\n");
  });

  it("a line with spaces before the key or around = is that key, as the helper's load_conf reads it", () => {
    expect(confWithKeys("  K=1\nK =2\n\tK\t= 3\nKK=4\n", { K: "v" })).toBe("K=v\nKK=4\n");
  });

  it("a line that ends with a carriage return: the key line is new, the other lines keep it", () => {
    expect(confWithKeys("A=1\r\nK=1\r\n", { K: "v" })).toBe("A=1\r\nK=v\n");
  });

  it("homesPlan writes CHIEF_TMP_DIR, CHIEF_TSCONFIG, HEADLESS_DIR and CHIEF_HEADLESS_DIR into the helper's config by it", () => {
    const conf = "DTACH_DIR=/run/choibot-dtach\n# a note\nCHIEF_TMP_DIR=/tmp/old\nHEADLESS_DIR=/tmp/h\nAGENT_HOME_ROOT=/srv/choibot/agent-homes\n";
    const w = stepOf(homesPlan(STRONG_DEFAULTS, "/opt/choibot/app", "choibot", COPY, conf, ""), "helper-config").actions[0];
    expect(w).toEqual({
      write: "/etc/choibot-agent-exec.conf", mode: 0o644, owner: "root", group: "root", sessions: true,
      text: "DTACH_DIR=/run/choibot-dtach\n# a note\nCHIEF_TMP_DIR=/home/choibot-chief/.tmp\nHEADLESS_DIR=/srv/choibot/agent-homes/.headless\nAGENT_HOME_ROOT=/srv/choibot/agent-homes\n"
        + "CHIEF_TSCONFIG=/opt/choibot/app/tsconfig.json\nCHIEF_HEADLESS_DIR=/srv/choibot/agent-homes/chief/.headless\n",
    });
  });
});

// ======================================================================= 5

describe("the copy of the console's layout check", () => {
  it("the text between the BEGIN and END marks equals server/chief/homeslayout.ts after its import line", () => {
    const src = readFileSync(FILE, "utf8");
    const begin = src.indexOf("// ---- BEGIN COPY of server/chief/homeslayout.ts");
    const end = src.indexOf("// ---- END COPY of server/chief/homeslayout.ts");
    expect(begin).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(begin);
    expect(src.indexOf("// ---- BEGIN COPY", begin + 1)).toBe(-1);
    const region = src.slice(src.indexOf("\n", begin) + 1, end).split("\n");
    // The region opens with one line that says what fails when the texts differ.
    expect(region[0]).toMatch(/^\/\/ strong-root\.homes\.test\.ts fails when the two texts differ/);
    const copy = region.slice(1).join("\n").trim();
    const server = readFileSync(CONSOLE_FILE, "utf8");
    const imp = 'import { dirname } from "node:path";\n';
    expect(server).toContain(imp);
    expect(copy).toBe(server.slice(server.indexOf(imp) + imp.length).trim());
  });

  it("homesRootMode and homesRootWant give the same answers for every mode", () => {
    for (let m = 0; m <= 0o7777; m++) {
      for (const two of [true, false]) {
        expect(homesRootMode(0o040000 | m, two)).toBe(Console.homesRootMode(0o040000 | m, two));
      }
    }
    expect([homesRootWant(true), homesRootWant(false)]).toEqual([Console.homesRootWant(true), Console.homesRootWant(false)]);
    expect([homesRootMode(0o2750, true), homesRootMode(0o3770, true), homesRootMode(0o3770, false), homesRootMode(0o2750, false)]).toEqual(["ok", "older", "ok", "wrong"]);
  });

  it("HOMES_ENTRIES, noTrailingSlash and chiefGroupProblem give the same answers", () => {
    expect(HOMES_ENTRIES).toEqual(Console.HOMES_ENTRIES);
    for (const x of ["/", "//", "/srv/", "/srv//", "/srv/choibot/agent-homes", "a/", ""]) expect(noTrailingSlash(x)).toBe(Console.noTrailingSlash(x));
    const files = { passwd: PASSWD, group: GROUP };
    const otherGroup = { passwd: PASSWD, group: `${GROUP}other:x:3002:choibot-agent\n` };
    for (const [f, gid, c, w] of [
      [files, 3001, 1002, 1001], [files, 3000, 1002, 1001], [files, 3003, 1002, 1001], [otherGroup, 3002, 1002, 1001],
      [files, 1001, 1002, 1001], [files, 3001, null, null], [files, 3003, 1002, null], [files, 3003, 9999, 9998],
    ] as const) {
      expect(chiefGroupProblem(f, gid, c, w)).toBe(Console.chiefGroupProblem(f, gid, c, w));
    }
  });

  it("homesLayoutProblem gives the same answers for each layout of the table", () => {
    for (const [, over] of LAYOUT_CASES) {
      const w = world(over);
      const lstat = (x: string): LayoutStat => { const n = w[x]; if (!n) throw err("ENOENT", x); const s = fakeStat(n); return { uid: s.uid, gid: s.gid, mode: s.mode, link: s.isSymbolicLink(), dir: s.isDirectory() }; };
      const o = {
        root: H, real: H, chiefDir: CHIEF_DIR, lstat,
        entries: { readdir: (x: string) => childrenOf(w, x), consoleUid: IDS.consoleUid, agentUid: IDS.workerUid },
        accounts: { files: { passwd: PASSWD, group: GROUP }, chiefUid: IDS.chiefUid, workerUid: IDS.workerUid },
      };
      expect(homesLayoutProblem(o)).toEqual(Console.homesLayoutProblem(o));
    }
  });
});

// ======================================================================= 6

// Each layout, and the line of layoutNow (null: no problem).
const LAYOUT_CASES: [string, Record<string, Node | null>, string | null][] = [
  ["the layout of the set-up", {}, null],
  ["the homes folder 3770 (an older set-up)", { [H]: { kind: "dir", gid: GID.shared, mode: 0o3770 } }, `${H}: mode 3770, want 2750`],
  ["the homes folder 2770", { [H]: { kind: "dir", gid: GID.shared, mode: 0o2770 } }, `${H}: mode 2770, want 2750`],
  ["the homes folder of the console", { [H]: { kind: "dir", uid: IDS.consoleUid, gid: GID.shared, mode: 0o2750 } }, `${H}: owner uid 1000, want root`],
  ["the homes folder is a link (a change after the real path)", { [H]: { kind: "link" } }, `${H}: a link`],
  ["a folder above with group write", { "/srv/choibot": { kind: "dir", mode: 0o775 } }, "/srv/choibot: mode 0775, its group can write"],
  ["a folder above with other write", { "/srv": { kind: "dir", mode: 0o757 } }, "/srv: mode 0757, others can write"],
  ["a folder above of another owner", { "/srv": { kind: "dir", uid: IDS.consoleUid } }, "/srv: owner uid 1000, want root"],
  ["an unknown entry", { [`${H}/notes`]: { kind: "dir", uid: IDS.consoleUid } }, `${H}/notes: an entry that the set-up does not make`],
  ["an unknown entry with a new line in its name", { [`${H}/a\nb`]: { kind: "file" } }, `${H}/a\\nb: an entry that the set-up does not make`],
  ["a cron-master of the console (allowed)", { [`${H}/cron-master`]: { kind: "dir", uid: IDS.consoleUid } }, null],
  ["a cron-master of root", { [`${H}/cron-master`]: { kind: "dir" } }, `${H}/cron-master: owner uid 0, want the console (uid 1000)`],
  ["a lost+found of root (allowed)", { [`${H}/lost+found`]: { kind: "dir", mode: 0o700 } }, null],
  ["a lost+found of the console", { [`${H}/lost+found`]: { kind: "dir", uid: IDS.consoleUid, mode: 0o700 } }, `${H}/lost+found: owner uid 1000, want root`],
  ["uploads is a link", { [`${H}/uploads`]: { kind: "link", uid: IDS.consoleUid } }, `${H}/uploads: a link`],
  ["settings is a file", { [`${H}/settings`]: { kind: "file", uid: IDS.consoleUid } }, `${H}/settings: not a folder`],
  ["clones of the console", { [`${H}/clones`]: { kind: "dir", uid: IDS.consoleUid, gid: GID.shared, mode: 0o3770 } }, `${H}/clones: owner uid 1000, want root`],
  ["cron-spool of the workers' account", { [`${H}/cron-spool`]: { kind: "dir", uid: IDS.workerUid, gid: GID.shared, mode: 0o2770 } }, `${H}/cron-spool: owner uid 1001, want the console (uid 1000)`],
  [".headless of the console", { [`${H}/.headless`]: { kind: "dir", uid: IDS.consoleUid, mode: 0o700 } }, `${H}/.headless: owner uid 1000, want the workers' account (uid 1001)`],
  [".headless of root", { [`${H}/.headless`]: { kind: "dir", mode: 0o700 } }, `${H}/.headless: owner uid 0, want the workers' account (uid 1001)`],
  [".headless of the second account", { [`${H}/.headless`]: { kind: "dir", uid: IDS.chiefUid, mode: 0o700 } }, `${H}/.headless: owner uid 1002, want the workers' account (uid 1001)`],
  [".headless is a link", { [`${H}/.headless`]: { kind: "link", uid: IDS.workerUid } }, `${H}/.headless: a link`],
  [".headless is a file", { [`${H}/.headless`]: { kind: "file", uid: IDS.workerUid } }, `${H}/.headless: not a folder`],
  ["no .headless (an older set-up)", { [`${H}/.headless`]: null }, null],
  ["a name that only looks like .headless", { [`${H}/.Headless`]: { kind: "dir", uid: IDS.workerUid, mode: 0o700 } }, `${H}/.Headless: an entry that the set-up does not make`],
  ["the second account's folder with the workers' group", { [CHIEF_DIR]: { kind: "dir", gid: GID.shared, mode: 0o3770 } }, `${CHIEF_DIR}: the workers' group (gid 3000)`],
  ["the second account's folder in a group that is not its own", { [CHIEF_DIR]: { kind: "dir", gid: 3003, mode: 0o3770 } }, `${CHIEF_DIR}: group gid 3003, want the group of the second account (gid 3001)`],
  ["the second account's folder of the console", { [CHIEF_DIR]: { kind: "dir", uid: IDS.consoleUid, gid: GID.chief, mode: 0o3770 } }, `${CHIEF_DIR}: owner uid 1000, want root`],
  ["the second account's folder with other write", { [CHIEF_DIR]: { kind: "dir", gid: GID.chief, mode: 0o3777 } }, `${CHIEF_DIR}: mode 3777, others can write`],
  ["the second account's folder is a link", { [CHIEF_DIR]: { kind: "link" } }, `${CHIEF_DIR}: a link`],
  ["no second account's folder yet", { [CHIEF_DIR]: null }, null],
];

describe("layoutNow and homesLayoutProblem", () => {
  for (const [name, over, want] of LAYOUT_CASES) {
    it(`${name}: ${want ?? "no problem"}`, () => {
      expect(layoutNow(LAYOUT, IDS, layoutFs(world(over)))).toBe(want);
    });
  }

  it("the workers' account in the group of the second account's folder", () => {
    const fsx = layoutFs(world({ [CHIEF_DIR]: { kind: "dir", gid: 3002, mode: 0o3770 } }), {
      readFile: (x) => (x === "/etc/passwd" ? PASSWD : `${GROUP}other:x:3002:choibot,choibot-agent\n`),
    });
    expect(layoutNow(LAYOUT, IDS, fsx)).toBe(`${CHIEF_DIR}: the workers' account (uid 1001) is in its group (gid 3002)`);
  });

  it("a link in the path of the settings: the real path is checked, then the settings path", () => {
    const w: Record<string, Node> = {};
    for (const [k, v] of Object.entries(world())) w[k.startsWith(`${H}`) ? k.replace(H, "/data/agent-homes") : k] = v;
    w["/data"] = { kind: "dir" };
    w["/srv/choibot"] = { kind: "link" };
    const fsx = layoutFs(w, { realpath: (x) => (x === H ? "/data/agent-homes" : x) });
    expect(layoutNow(LAYOUT, IDS, fsx)).toBe("/srv/choibot: a link");
    // The same real folder without the link: no problem.
    expect(layoutNow({ ...LAYOUT, layout: "/data/agent-homes" }, IDS, fsx)).toBeNull();
  });

  it("a trailing slash in the settings path: the real path of the path without it", () => {
    const asked: string[] = [];
    const fsx = layoutFs(world(), { realpath: (x) => { asked.push(x); return x; } });
    expect(layoutNow({ ...LAYOUT, layout: `${H}/` }, IDS, fsx)).toBeNull();
    expect(asked).toEqual([H]);
  });

  it("no real path, or account files that cannot be read: a line, and no lstat", () => {
    let lstats = 0;
    const counted = (more: Partial<LayoutFs>): LayoutFs => {
      const f = layoutFs(world(), more);
      return { ...f, lstat: (x) => { lstats++; return f.lstat(x); } };
    };
    expect(layoutNow(LAYOUT, IDS, counted({ realpath: (x) => { throw err("ENOENT", x); } }))).toBe(`${H}: no real path (ENOENT)`);
    expect(layoutNow(LAYOUT, IDS, counted({ readFile: (x) => { throw err("EACCES", x); } }))).toBe("the account files cannot be read (EACCES)");
    expect(lstats).toBe(0);
  });

  it("homesLayoutProblem without `entries`: an unknown entry is no problem; an unreadable second account's folder is", () => {
    const w = world({ [`${H}/notes`]: { kind: "dir" } });
    const lstat = (x: string): LayoutStat => { const n = w[x]; if (!n) throw err("ENOENT", x); const s = fakeStat(n); return { uid: s.uid, gid: s.gid, mode: s.mode, link: s.isSymbolicLink(), dir: s.isDirectory() }; };
    expect(homesLayoutProblem({ root: H, real: H, chiefDir: CHIEF_DIR, lstat })).toBeNull();
    const denied = (x: string): LayoutStat => { if (x === CHIEF_DIR) throw err("EACCES", x); return lstat(x); };
    expect(homesLayoutProblem({ root: H, real: H, chiefDir: CHIEF_DIR, lstat: denied })).toEqual({ path: CHIEF_DIR, why: "unreadable (EACCES)" });
  });
});

// ======================================================================= 7

const APP = "/opt/choibot/app";
const CONF = "DTACH_DIR=/run/choibot-dtach\nAGENT_HOME_ROOT=/srv/choibot/agent-homes\n";
const WHO = { user: "choibot", uid: 1000, home: "/home/choibot" };
// The sudoers file of an older set-up, with lines of the server's owner, and the two lines that
// --homes adds.
const SUDO_FILE = "/etc/sudoers.d/choibot-agent-exec";
const SUDOERS = [
  "# the owner's line: it stays", "choibot ALL=(choibot-agent) NOPASSWD: /usr/local/bin/choibot-agent-exec", "",
  "choibot ALL=(choibot-chief) NOPASSWD: /usr/local/bin/choibot-agent-exec", "Defaults!/usr/local/bin/choibot-agent-exec !log_input, !log_output  ", "",
].join("\n");
const CORE_LINE = "Defaults!/usr/local/bin/choibot-agent-exec rlimit_core=1";
const CORE_LINES = `${CORE_COMMENT}\n${CORE_LINE}\n`;
// The check that sudo knows the option, then the same check of the whole new file: visudo reads a
// text on stdin. Before them: is the crash setting a socket? These are the only commands of the refusals that are no account lookup.
const CORE_KNOWN = ["sh", "-c", CORE_KNOWN_SH, "sh", CORE_LINE];
const NO_SOCKET = ["sh", "-c", CORE_SOCKET_SH];
const onlyLookups = (calls: string[][]): void => {
  for (const c of calls) if (c[0] !== "id" && c[0] !== "getent" && c[2] !== CORE_SOCKET_SH) expect([...c.slice(0, 4), c[4].endsWith(CORE_LINE) || c[4].endsWith(CORE_LINES), c.length]).toEqual([...CORE_KNOWN.slice(0, 4), true, 5]);
};

// A server for `--homes`: the layout of the set-up (the homes folder still 3770 of an older
// set-up), the helper's config, and the console's tsconfig.json.
function homesFs(over: Record<string, Node | null> = {}, more: Partial<HomesFs> = {}): HomesFs {
  const w = world({
    [H]: { kind: "dir", gid: GID.shared, mode: 0o3770 },
    "/etc": { kind: "dir" }, "/etc/choibot-agent-exec.conf": { kind: "file" },
    "/etc/sudoers.d": { kind: "dir", mode: 0o750 }, [SUDO_FILE]: { kind: "file", mode: 0o440 },
    "/opt": { kind: "dir" }, "/opt/choibot": { kind: "dir", uid: 1000 }, [APP]: { kind: "dir", uid: 1000 }, [`${APP}/tsconfig.json`]: { kind: "file", uid: 1000 },
    ...over,
  });
  return {
    lstat: (x) => { const n = w[x]; if (!n) throw err("ENOENT", x); return fakeStat(n); },
    realpath: (x) => { if (!w[x]) throw err("ENOENT", x); return x; },
    readFile: (x) => { if (x === "/etc/choibot-agent-exec.conf") return CONF; if (x === SUDO_FILE) return SUDOERS; throw err("ENOENT", x); },
    ...more,
  };
}
// Root's lookups of a server with both accounts; every other command passes. `calls` holds each one.
function homesExec(o: { chief?: boolean; group?: boolean; consoleId?: boolean; oldSudo?: boolean; badSudoers?: boolean; socket?: boolean } = {}): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = (argv, x = {}) => {
    calls.push(x.as ? [`as ${x.as}`, ...argv] : argv);
    if (o.socket && argv[2] === CORE_SOCKET_SH) return { code: 1, out: "" };
    if (o.oldSudo && argv[2] === CORE_KNOWN_SH) return { code: 1, out: "" };
    if (o.badSudoers && argv[2] === CORE_KNOWN_SH && argv[4] !== CORE_LINE) return { code: 1, out: "" };
    if (argv[0] === "getent" && argv[1] === "passwd") return { code: 0, out: "choibot:x:1000:1000:,,,:/home/choibot:/bin/bash\n" };
    if (argv[0] === "getent" && argv[1] === "group") return o.group === false ? { code: 2, out: "" } : { code: 0, out: "choibot-shared:x:3000:choibot,choibot-agent\n" };
    if (argv[0] === "id" && argv[1] === "-u") {
      if (argv.at(-1) === "choibot-chief") return o.chief === false ? { code: 1, out: "id: 'choibot-chief': no such user\n" } : { code: 0, out: "1002\n" };
      if (argv.at(-1) === "choibot") return o.consoleId ? { code: 0, out: "1000\n" } : { code: 1, out: "" };
      return { code: 1, out: "" };
    }
    return { code: 0, out: "" };
  };
  return { exec, calls };
}
const ONE = "This server has one account for all agents (no account choibot-chief, or no /srv/choibot/agent-homes/chief): the homes folder stays 3770. Nothing was changed.";
const NO_GROUP = "There is no group choibot-shared. Nothing was changed.";
const HOMES_NOT = "/srv/choibot/agent-homes is not a real folder of root:choibot-shared. Nothing was changed.";
const ABOVE = (d: string) => `${d} (above the homes folder) is not a real folder of root that only root can write. Nothing was changed.`;
const CONF_NOT = "/etc/choibot-agent-exec.conf is not a file of root that only root can write: run the full set-up (strong-setup). Nothing was changed.";
const SUDO_NOT = `${SUDO_FILE} is not a file of root that only root can write: run the full set-up (strong-setup). Nothing was changed.`;
const SUDO_BYTES = `${SUDO_FILE} cannot be read as UTF-8 text: run the full set-up (strong-setup). Nothing was changed.`;
const SUDO_BAD = `visudo does not accept ${SUDO_FILE} with the core limit of the helper: run visudo -cf ${SUDO_FILE} and repair that file first. Nothing was changed.`;
const SOCKET = 'kernel.core_pattern starts with "@": an agent that crashes would give its memory to a socket, and no limit stops that. Change kernel.core_pattern first. Nothing was changed.';
const OLD_SUDO = "visudo did not take the option rlimit_core: sudo is older than 1.9.9, or visudo is not on the PATH of root (look in /usr/sbin). Without it, an agent that crashes could give its memory to another program. Nothing was changed.";
const TS_NOT = "/opt/choibot/app/tsconfig.json is not a file at its own real path: is --app the running code folder of choibot? Nothing was changed.";

describe("homesPlan (--homes)", () => {
  const plan = homesPlan(STRONG_DEFAULTS, APP, "choibot", COPY, CONF, SUDOERS);

  it("its steps, in this order", () => {
    expect(plan.map((s) => s.id)).toEqual(["jobs", "ssh", "helper-config", "chief-tmp", "sudoers", "helper", "homes", "check", "sessions"]);
  });

  it("the two account names are plain user names (USER_RE) before any step is planned; another name stops the plan", () => {
    for (const n of [STRONG_DEFAULTS.agentUser, STRONG_DEFAULTS.chiefUser, "choibot-agent", "choibot-chief", "choibot-agent", "choibot-chief"]) expect(USER_RE.test(n)).toBe(true);
    for (const bad of ["a b", "agent*", "Agent", "", "x".repeat(33)]) {
      for (const k of ["agentUser", "chiefUser"] as const) {
        expect(() => homesPlan({ ...STRONG_DEFAULTS, [k]: bad }, APP, "choibot", COPY, CONF, SUDOERS)).toThrow(`The account name ${JSON.stringify(bad)} is not a plain user name. Nothing was changed.`);
      }
    }
  });

  it("the helper's config gets CHIEF_TMP_DIR, CHIEF_TSCONFIG, HEADLESS_DIR and CHIEF_HEADLESS_DIR; its other lines stay", () => {
    expect(stepOf(plan, "helper-config").actions).toEqual([{
      write: "/etc/choibot-agent-exec.conf", mode: 0o644, owner: "root", group: "root", sessions: true,
      text: `${CONF}CHIEF_TMP_DIR=/home/choibot-chief/.tmp\nCHIEF_TSCONFIG=/opt/choibot/app/tsconfig.json\n`
        + `HEADLESS_DIR=${H}/.headless\nCHIEF_HEADLESS_DIR=${CHIEF_DIR}/.headless\n`,
    }]);
  });

  it("the second account makes its own temp folder, 0700, never a link", () => {
    const d = chiefTmpDir(STRONG_DEFAULTS);
    expect(d).toBe("/home/choibot-chief/.tmp");
    const acts = stepOf(plan, "chief-tmp").actions as Run[];
    expect(acts.map((a) => a.as)).toEqual(["choibot-chief", "choibot-chief", "choibot-chief", "choibot-chief"]);
    expect(acts.map((a) => a.run.slice(0, 4))).toEqual([["install", "-d", "-m", "0700"], ["test", "!", "-L", d], ["chmod", "0700", d], ["sh", "-c", expect.stringContaining('"$2 700"'), "sh"]]);
    expect(acts[0].run.at(-1)).toBe(d);
    expect(acts[3].run.slice(-2)).toEqual([d, "choibot-chief"]);
    expect(acts[1].fail).toBe(`${d} is a symbolic link.`);
    // The full plan has the same actions in its helper step, after the config.
    const helper = stepOf(strongPlan(FACTS), "helper").actions;
    expect(helper.slice(1, 5)).toEqual(acts);
  });

  it("the sudoers file gets the core limit of the helper before the new helper is in place; its other bytes stay", () => {
    expect(stepOf(plan, "sudoers").actions).toEqual([
      { write: SUDO_FILE, text: `${SUDOERS}${CORE_LINES}`, mode: 0o440, owner: "root", group: "root", check: ["visudo", "-cf"], sessions: true },
    ]);
    const w = (text: string): string => (stepOf(homesPlan(STRONG_DEFAULTS, APP, "choibot", COPY, CONF, text), "sudoers").actions[0] as { text: string }).text;
    // A second run: the same bytes. A file with no last new line gets one before the two lines.
    expect(w(`${SUDOERS}${CORE_LINES}`)).toBe(`${SUDOERS}${CORE_LINES}`);
    expect(w(SUDOERS.slice(0, -1))).toBe(`${SUDOERS}${CORE_LINES}`);
    expect(w(`${CORE_LINE}\n# a later line of the owner`)).toBe(`${CORE_LINE}\n# a later line of the owner`);
  });

  it("the helper comes from the copy", () => {
    const runs = (stepOf(plan, "helper").actions as Run[]).map((a) => a.run);
    expect(runs[0]).toEqual(["install", "-o", "root", "-g", "root", "-m", "0755", "-T", "--", `${COPY}/app/deploy/choibot-agent-exec`, "/usr/local/bin/choibot-agent-exec.new"]);
    expect(runs.at(-1)).toEqual(["chmod", "0755", "--", "/usr/local/bin/choibot-agent-exec"]);
  });

  it("the homes step: a check of its owner, 2750, the strays, then its folders", () => {
    const acts = stepOf(plan, "homes").actions;
    expect((acts[0] as Run).run.slice(-2)).toEqual([H, "root:choibot-shared"]);
    expect(acts.slice(1)).toEqual([
      { run: ["chmod", "2750", H] },
      { strays: H, owner: "choibot", agent: "choibot-agent" },
      { dir: `${H}/clones`, owner: "root", group: "choibot-shared", mode: 0o3770 },
      { dir: `${H}/uploads`, owner: "choibot", group: "choibot-shared", mode: 0o2750 },
      { dir: `${H}/settings`, owner: "choibot", group: "choibot-shared", mode: 0o2750 },
      { dir: `${H}/cron-spool`, owner: "choibot", group: "choibot-shared", mode: 0o2770 },
      { dir: `${H}/.headless`, owner: "choibot-agent", group: "choibot-agent", mode: 0o700, exact: true },
      { dir: CHIEF_DIR, owner: "root", group: "choibot-chief", mode: 0o3770 },
      { dir: `${CHIEF_DIR}/.headless`, owner: "choibot-chief", group: "choibot-chief", mode: 0o700, exact: true },
    ]);
    expect(chainProblems(plan, CHAIN, "choibot-shared").problems).toEqual([]);
  });

  it("the jobs, ssh and check steps: the deny script; sshd's drop-in; the two probes and the two core checks as the console; the layout", () => {
    expect(stepOf(plan, "jobs")).toEqual(stepOf(strongPlan(FACTS), "jobs"));
    expect(stepOf(plan, "ssh")).toEqual(stepOf(strongPlan(FACTS), "ssh"));
    const check = stepOf(plan, "check").actions;
    expect(check.slice(0, 4).map((a) => [(a as Run).as, ...(a as Run).run])).toEqual([
      ["choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "core-check"],
      ["choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "core-check"],
    ]);
    expect(check.slice(4)).toEqual([LAYOUT]);
  });

  it("nothing else: no package, account, group, settings file or restart of the console (sshd's reload is in the ssh script)", () => {
    for (const a of actions(plan)) {
      expect("env" in a || "settingsCheck" in a).toBe(false);
      if ("write" in a) expect(["/etc/choibot-agent-exec.conf", SUDO_FILE]).toContain(a.write);
      if ("run" in a) expect(["apt-get", "useradd", "groupadd", "usermod", "gpasswd", "systemctl", "loginctl", "visudo"]).not.toContain(a.run[0]);
    }
  });

  it("the run: each step in order, the strays before the folders, and HOMES_DONE as the last line", () => {
    const events: string[] = [];
    const log: string[] = [];
    const { exec } = homesExec();
    const spy: Exec = (argv, x) => { events.push(`run ${argv.join(" ")}`); return exec(argv, x); };
    const code = applyPlan(plan, {
      exec: spy, envFile: "", log: (s) => log.push(s), opts: STRONG_DEFAULTS, done: HOMES_DONE,
      writeFile: (f) => { events.push(`write ${f}`); },
      dir: (a) => { events.push(`dir ${a.dir}`); return null; },
      strays: (a) => { events.push(`strays ${a.strays}`); return { lines: [`moved "x" to ${H}-moved-x`], stuck: [], why: null }; },
      layout: (a) => { events.push(`layout ${a.layout}`); return null; },
    });
    expect(code).toBe(0);
    expect(log.at(-1)).toBe(HOMES_DONE);
    expect(log.filter((l) => l.startsWith("→ ")).map((l) => l.slice(2, l.indexOf(":")))).toEqual(["jobs", "ssh", "helper-config", "chief-tmp", "sudoers", "helper", "homes", "check", "sessions"]);
    expect(log).toContain(`    moved "x" to ${H}-moved-x`);
    // The jobs step first, then sshd's drop-in, then the helper's config.
    expect(events.slice(0, 3)).toEqual([
      `run sh -c ${JOBS_DENY} sh choibot-agent choibot-chief /etc /var/lib/systemd/linger /var/spool`,
      `run sh -c ${SSH_DENY} sh choibot-agent choibot-chief /etc/ssh/sshd_config.d/choibot-agents.conf ${SSHD_DIRS.join(" ")} /etc/ssh/sshd_config /run/sshd /var/backups/choibot-agents-sshd.conf.old`,
      "write /etc/choibot-agent-exec.conf.tmp-strong",
    ]);
    const at = (e: string) => events.indexOf(e);
    // The sudoers file: a new name, visudo on it, then its place, before the new helper is in place.
    const sudoers = at(`write ${SUDO_FILE}.tmp-strong`);
    expect(events.slice(sudoers, sudoers + 6)).toEqual([
      `write ${SUDO_FILE}.tmp-strong`, `run visudo -cf ${SUDO_FILE}.tmp-strong`, `run cmp -s -- ${SUDO_FILE}.tmp-strong ${SUDO_FILE}`,
      `run chown root:root ${SUDO_FILE}.tmp-strong`, `run chmod 440 ${SUDO_FILE}.tmp-strong`, `run mv -f ${SUDO_FILE}.tmp-strong ${SUDO_FILE}`,
    ]);
    // (The first command of the helper step names the helper of the copy.)
    expect(sudoers + 5).toBeLessThan(events.findIndex((e) => e.includes(`${COPY}/app/deploy/choibot-agent-exec`)));
    expect(at(`run chmod 2750 ${H}`)).toBeLessThan(at(`strays ${H}`));
    expect(at(`strays ${H}`)).toBeLessThan(at(`dir ${H}/clones`));
    expect(events.at(-2)).toBe(`layout ${H}`);
    // The fake answers "the same bytes" to each cmp: no change of the helper or its config.
    expect(events.at(-1)).toBe(`run sh -c ${HELPER_SESSIONS_SH} sh 0 ${HELPER_SESSIONS_LINE}`);
  });

  // A run of a plan with the fake exec: confSame answers the config write's cmp, sudoSame the
  // sudoers write's (as confSame when not given), helperSame the helper's "same file" check; stopAt makes the strays of the homes step fail.
  const runPlan = (p: Step[], o: { helperSame: boolean; confSame: boolean; sudoSame?: boolean; stopAt?: "homes" | "jobs" }): { code: number; log: string[] } => {
    const log: string[] = [];
    const { exec } = homesExec();
    const code = applyPlan(p, {
      exec: (argv, x) => {
        if (argv[2] === HELPER_SESSIONS_SH) {
          const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
          return { code: r.status ?? 1, out: r.stdout };
        }
        if (argv[0] === "cmp") return { code: (argv.at(-1) === SUDO_FILE ? o.sudoSame ?? o.confSame : o.confSame) ? 0 : 1, out: "" };
        if (argv[0] === "sh" && argv[2]?.includes('cmp -s -- "$1" "$2"')) return { code: o.helperSame ? 0 : 1, out: "" };
        if (o.stopAt === "jobs" && argv[2] === JOBS_DENY) return { code: 1, out: "The deny lines are in place; this step changed nothing else.\n" };
        return exec(argv, x);
      },
      envFile: "", log: (l) => log.push(l), opts: STRONG_DEFAULTS, done: HOMES_DONE,
      writeFile: () => {}, dir: () => null, layout: () => null,
      strays: () => ({ lines: [], stuck: [], why: o.stopAt === "homes" ? `${H}-moved-x cannot be made (EEXIST). Nothing was moved.` : null }),
    });
    return { code, log };
  };

  it("the sessions step, last: a change of the helper or of its config asks for new starts of the persistent sessions; no change, no ask", () => {
    expect(stepOf(plan, "sessions").actions).toEqual([{ run: ["sh", "-c", HELPER_SESSIONS_SH, "sh", SESSIONS_MARK, HELPER_SESSIONS_LINE], say: true }]);
    // The config's write and the helper's rename mark a change; the run decides by the bytes (cmp).
    const keys = `${CONF}CHIEF_TMP_DIR=/home/choibot-chief/.tmp\nCHIEF_TSCONFIG=/opt/choibot/app/tsconfig.json\n`;
    const same = homesPlan(STRONG_DEFAULTS, APP, "choibot", COPY, keys, sudoersWithCore(SUDOERS, STRONG_DEFAULTS));
    const mv = (p: Step[]) => (stepOf(p, "helper").actions as Run[]).filter((a) => "run" in a && a.run[0] === "mv");
    for (const p of [plan, same]) {
      expect(stepOf(p, "helper-config").actions[0]).toMatchObject({ write: "/etc/choibot-agent-exec.conf", sessions: true });
      expect(mv(p)).toEqual([expect.objectContaining({ sessions: true })]);
    }
    // The full plan marks the same three (strong-setup asks for the new starts too).
    const fullHelper = stepOf(strongPlan(FACTS, STRONG_DEFAULTS, { oldHomes: [] }, { copy: COPY }), "helper").actions;
    expect(fullHelper[0]).toMatchObject({ write: "/etc/choibot-agent-exec.conf", sessions: true });
    expect(mv([{ id: "helper", why: "", actions: fullHelper }])).toEqual([expect.objectContaining({ sessions: true })]);
    expect(fullHelper.filter((a) => "write" in a && a.write === SUDO_FILE)).toEqual([expect.objectContaining({ sessions: true })]);
    const NO_CHANGE = "    This run did not change the helper, its config or its sudoers file.";
    expect(runPlan(plan, { helperSame: true, confSame: false }).log).toContain(`    ${HELPER_SESSIONS_LINE}`);
    expect(runPlan(same, { helperSame: false, confSame: true }).log).toContain(`    ${HELPER_SESSIONS_LINE}`);
    // A new sudoers line asks too: a session that runs keeps the limits of its start.
    expect(runPlan(plan, { helperSame: true, confSame: true, sudoSame: false }).log).toContain(`    ${HELPER_SESSIONS_LINE}`);
    const quiet = runPlan(same, { helperSame: true, confSame: true });
    expect(quiet.code).toBe(0);
    expect(quiet.log).toContain(NO_CHANGE);
    expect(quiet.log).not.toContain(`    ${HELPER_SESSIONS_LINE}`);
    expect(quiet.log.at(-1)).toBe(HOMES_DONE);
  });

  it("a stop after a change of the helper or its config prints the line that asks for the new starts; a stop at the jobs step (before them) does not", () => {
    const changed = runPlan(plan, { helperSame: false, confSame: false, stopAt: "homes" });
    expect(changed.code).toBe(1);
    expect(changed.log.at(-2)?.split("\n")[0]).toBe(`✖ homes: ${H}-moved-x cannot be made (EEXIST). Nothing was moved.`);
    expect(changed.log.at(-1)).toBe(HELPER_SESSIONS_LINE);
    const quiet = runPlan(plan, { helperSame: true, confSame: true, stopAt: "homes" });
    expect(quiet.log.at(-1)?.split("\n")[0]).toBe(`✖ homes: ${H}-moved-x cannot be made (EEXIST). Nothing was moved.`);
    const jobs = runPlan(plan, { helperSame: false, confSame: false, stopAt: "jobs" });
    expect(jobs.code).toBe(1);
    expect(jobs.log.at(-1)).toContain("✖ jobs:");
    expect(jobs.log.join("\n")).not.toContain(HELPER_SESSIONS_LINE);
  });

  it("an entry that stays: the other steps run, the layout check is not run, and the run fails with that entry's line", () => {
    const log: string[] = [];
    let layouts = 0;
    let jobs = 0;
    const { exec } = homesExec();
    const code = applyPlan(plan, {
      exec: (argv, x) => { if (argv[2] === JOBS_DENY) jobs++; return exec(argv, x); }, envFile: "", log: (s) => log.push(s), opts: STRONG_DEFAULTS, done: HOMES_DONE,
      writeFile: () => {}, dir: () => null, layout: () => { layouts++; return null; },
      strays: () => ({ lines: [], stuck: [`"old" stays in ${H} (EXDEV): move it out of that folder, then run the set-up again.`], why: null }),
    });
    expect(code).toBe(1);
    expect(jobs).toBe(1);
    expect(layouts).toBe(0);
    expect(log).not.toContain(HOMES_DONE);
    expect(log.at(-1)).toBe(`✖ Entries stay in the homes folder:\n    "old" stays in ${H} (EXDEV): move it out of that folder, then run the set-up again.`);
  });

  it("no new folder for the strays: the run stops at the homes step, before its folders", () => {
    const log: string[] = [];
    const dirs: string[] = [];
    const { exec } = homesExec();
    const code = applyPlan(plan, {
      exec, envFile: "", log: (s) => log.push(s), opts: STRONG_DEFAULTS, done: HOMES_DONE,
      writeFile: () => {}, dir: (a) => { dirs.push(a.dir); return null; }, layout: () => null,
      strays: () => ({ lines: [], stuck: [], why: `${H}-moved-x cannot be made (EEXIST). Nothing was moved.` }),
    });
    expect(code).toBe(1);
    expect(dirs).toEqual([]);
    expect(log.at(-1)?.split("\n")[0]).toBe(`✖ homes: ${H}-moved-x cannot be made (EEXIST). Nothing was moved.`);
  });
});

// The sudoers step on a real file in a temp folder: the real write, cmp, chmod, mv and rm (chown to
// root is not for this account), with a fake visudo that answers `visudo` for the new text.
describe("the sudoers step of --homes on a real file", () => {
  const withFile = (f: (p: string, run: (visudo: (tmp: string) => { code: number; out: string }) => { code: number; log: string[]; calls: string[] }) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), "strong-sudoers-"));
    const p = join(dir, "choibot-agent-exec");
    try {
      f(p, (visudo) => {
        const o = { ...STRONG_DEFAULTS, sudoers: p };
        const log: string[] = [];
        const calls: string[] = [];
        const steps = homesPlan(o, APP, "choibot", COPY, CONF, readFileSync(p, "utf8")).filter((x) => x.id === "sudoers" || x.id === "sessions");
        const code = applyPlan(steps, {
          exec: (argv) => {
            calls.push(argv[0]);
            if (argv[0] === "visudo") return visudo(argv.at(-1)!);
            if (argv[0] === "chown") return { code: 0, out: "" };
            const x = spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
            return { code: x.status ?? 1, out: `${x.stdout}${x.stderr}` };
          },
          envFile: "", log: (l) => log.push(l), opts: o, done: HOMES_DONE,
        });
        return { code, log, calls };
      });
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("the file comes back byte for byte plus the two lines, 0440; visudo read the whole new text before; a second run leaves the same bytes and asks for nothing", () => {
    withFile((p, run) => {
      writeFileSync(p, SUDOERS, { mode: 0o440 });
      let seen = "";
      const pass = (tmp: string) => { seen = readFileSync(tmp, "utf8"); return { code: 0, out: "" }; };
      const a = run(pass);
      expect(a.code).toBe(0);
      expect(seen).toBe(`${SUDOERS}${CORE_LINES}`);
      expect(readFileSync(p, "utf8")).toBe(`${SUDOERS}${CORE_LINES}`);
      expect(statSync(p).mode & 0o7777).toBe(0o440);
      expect(a.log).toContain(`    ${HELPER_SESSIONS_LINE}`);
      const b = run(pass);
      expect(b.code).toBe(0);
      expect(readFileSync(p, "utf8")).toBe(`${SUDOERS}${CORE_LINES}`);
      expect(b.log).toContain("    This run did not change the helper, its config or its sudoers file.");
      expect(readdirSync(dirname(p))).toEqual(["choibot-agent-exec"]);
    });
  });

  it("visudo refuses the new text: the old file stays (the same file, bytes and mode), no temp file stays, and the run stops with visudo's line", () => {
    withFile((p, run) => {
      writeFileSync(p, SUDOERS, { mode: 0o440 });
      const before = statSync(p);
      const r = run((tmp) => ({ code: 1, out: `${tmp}:8:53: unknown defaults entry\n` }));
      expect(r.code).toBe(1);
      expect(r.calls).toEqual(["visudo", "rm"]);
      expect(r.log.at(-1)).toBe(`✖ sudoers: visudo -cf ${p}.tmp-strong\n    ${p}.tmp-strong:8:53: unknown defaults entry`);
      expect(readFileSync(p, "utf8")).toBe(SUDOERS);
      const after = statSync(p);
      expect([after.ino, after.mode, after.mtimeMs]).toEqual([before.ino, before.mode, before.mtimeMs]);
      expect(readdirSync(dirname(p))).toEqual(["choibot-agent-exec"]);
    });
  });
});

describe("homesRefusal and findOldHomes", () => {
  const refuse = (fsx: HomesFs, o: Parameters<typeof homesExec>[0] = {}, oldHomes: string[] = []) => {
    const { exec, calls } = homesExec(o);
    const why = homesRefusal(STRONG_DEFAULTS, APP, WHO, exec, fsx, oldHomes);
    // Each check only reads.
    onlyLookups(calls);
    return why;
  };

  it("a server with both accounts and the set-up's layout: no refusal", () => {
    expect(refuse(homesFs())).toBeNull();
    // The 2750 of a done step too: the step can run again.
    expect(refuse(homesFs({ [H]: { kind: "dir", gid: GID.shared, mode: 0o2750 } }))).toBeNull();
  });

  it("one account for all agents: no second account, or no folder of it", () => {
    expect(refuse(homesFs(), { chief: false })).toBe(ONE);
    expect(refuse(homesFs({ [CHIEF_DIR]: null }))).toBe(ONE);
    // That check comes first.
    expect(refuse(homesFs({ [CHIEF_DIR]: null, [H]: { kind: "link" } }), { group: false })).toBe(ONE);
  });

  it("no shared group", () => {
    expect(refuse(homesFs(), { group: false })).toBe(NO_GROUP);
  });

  it("a homes folder that is a link, missing, of another owner or another group", () => {
    expect(refuse(homesFs({ [H]: { kind: "link" } }))).toBe(HOMES_NOT);
    expect(refuse(homesFs({ [H]: { kind: "dir", uid: 1000, gid: GID.shared, mode: 0o3770 } }))).toBe(HOMES_NOT);
    expect(refuse(homesFs({ [H]: { kind: "dir", gid: GID.chief, mode: 0o3770 } }))).toBe(HOMES_NOT);
    expect(refuse(homesFs({ [H]: { kind: "file", gid: GID.shared } }))).toBe(HOMES_NOT);
  });

  it("a folder above the homes folder that is a link, missing, not root's, or that others or its group can write", () => {
    expect(refuse(homesFs({ "/srv/choibot": { kind: "link" } }))).toBe(ABOVE("/srv/choibot"));
    expect(refuse(homesFs({ "/srv/choibot": { kind: "dir", uid: 1000 } }))).toBe(ABOVE("/srv/choibot"));
    expect(refuse(homesFs({ "/srv": { kind: "dir", mode: 0o775 } }))).toBe(ABOVE("/srv"));
    expect(refuse(homesFs({ "/srv": { kind: "dir", mode: 0o757 } }))).toBe(ABOVE("/srv"));
    expect(refuse(homesFs({ "/": { kind: "dir", mode: 0o1777 } }))).toBe(ABOVE("/"));
    expect(refuse(homesFs({}, { lstat: (x) => { if (x === "/srv") throw err("EACCES", x); return homesFs().lstat(x); } }))).toBe(ABOVE("/srv"));
  });

  it("old homes of the console: the stop of the old layout", () => {
    expect(refuse(homesFs(), {}, [`${H}/leads`])).toBe(
      `The fleet master, a lead or the Coordinator ran on this server as the workers' account (the folder ${H}/leads). ` +
      "The move of these agents to their own account is not built yet, so this set-up stops here. Nothing was changed.",
    );
    // A folder above wins over the old homes.
    expect(refuse(homesFs({ "/srv": { kind: "link" } }), {}, [`${H}/leads`])).toBe(ABOVE("/srv"));
  });

  it("a helper config that is missing, a link, not a file, not root's, or that others or its group can write", () => {
    const c = "/etc/choibot-agent-exec.conf";
    for (const n of [null, { kind: "link" }, { kind: "dir" }, { kind: "file", uid: 1000 }, { kind: "file", mode: 0o664 }, { kind: "file", mode: 0o646 }] as (Node | null)[]) {
      expect(refuse(homesFs({ [c]: n }))).toBe(CONF_NOT);
    }
  });

  it("a sudoers file that is missing, a link, not a file, not root's, or that others or its group can write", () => {
    for (const n of [null, { kind: "link" }, { kind: "dir" }, { kind: "file", uid: 1000 }, { kind: "file", mode: 0o460 }, { kind: "file", mode: 0o442 }] as (Node | null)[]) {
      expect(refuse(homesFs({ [SUDO_FILE]: n }))).toBe(SUDO_NOT);
    }
  });

  it("a sudoers file that cannot be read, or whose bytes are no UTF-8 (the write could not keep them)", () => {
    const text = (f: () => string) => homesFs({}, { readFile: (x) => (x === SUDO_FILE ? f() : CONF) });
    expect(refuse(text(() => { throw err("EIO", SUDO_FILE); }))).toBe(SUDO_BYTES);
    expect(refuse(text(() => Buffer.from([0x23, 0x20, 0xe9, 0x0a]).toString("utf8")))).toBe(SUDO_BYTES);
    expect(refuse(text(() => "# é\n"))).toBeNull();
  });

  it("a sudoers file with a line that visudo refuses: the whole new text is read before any change", () => {
    expect(refuse(homesFs(), { badSudoers: true })).toBe(SUDO_BAD);
    const { exec, calls } = homesExec();
    expect(homesRefusal(STRONG_DEFAULTS, APP, WHO, exec, homesFs(), [])).toBeNull();
    expect(calls.at(-1)).toEqual(["sh", "-c", CORE_KNOWN_SH, "sh", `${SUDOERS}${CORE_LINES}`]);
  });

  it("a sudo that does not know the option: the same command as the full set-up, before the whole file", () => {
    expect(refuse(homesFs(), { oldSudo: true })).toBe(OLD_SUDO);
    expect(refuse(homesFs({ [SUDO_FILE]: null }), { oldSudo: true })).toBe(SUDO_NOT);
    expect(refuse(homesFs({ [`${APP}/tsconfig.json`]: null }), { oldSudo: true })).toBe(TS_NOT);
    const { exec, calls } = homesExec();
    expect(homesRefusal(STRONG_DEFAULTS, APP, WHO, exec, homesFs(), [])).toBeNull();
    expect(calls.slice(-3, -1)).toEqual([NO_SOCKET, CORE_KNOWN]);
  });

  it("a crash setting that is a socket: no limit stops it, so nothing is changed", () => {
    expect(refuse(homesFs(), { socket: true, oldSudo: true })).toBe(SOCKET);
  });

  it("a tsconfig.json that is not at its own real path, missing, or not a file", () => {
    const ts = `${APP}/tsconfig.json`;
    expect(refuse(homesFs({}, { realpath: (x) => (x === ts ? "/opt/other/tsconfig.json" : x) }))).toBe(TS_NOT);
    expect(refuse(homesFs({ [ts]: null }))).toBe(TS_NOT);
    expect(refuse(homesFs({ [ts]: { kind: "dir", uid: 1000 } }))).toBe(TS_NOT);
    expect(refuse(homesFs({ [ts]: { kind: "link", uid: 1000 } }))).toBe(TS_NOT);
  });

  it("findOldHomes: only real folders of the console, by name", () => {
    const w: Record<string, Node> = {
      [`${H}/leads`]: { kind: "dir", uid: 1000 }, [`${H}/coordinator`]: { kind: "link", uid: 1000 }, [`${H}/fleet-master`]: { kind: "dir", uid: 1001 },
      [`${H}/other`]: { kind: "dir", uid: 1000 },
    };
    const lstat = (x: string): Stats => { const n = w[x]; if (!n) throw err("ENOENT", x); return fakeStat(n); };
    expect(findOldHomes(STRONG_DEFAULTS, 1000, lstat)).toEqual([`${H}/leads`]);
    expect(findOldHomes(STRONG_DEFAULTS, 1001, lstat)).toEqual([`${H}/fleet-master`]);
    expect(findOldHomes(STRONG_DEFAULTS, 1000, () => { throw err("ENOENT", "x"); })).toEqual([]);
  });
});

describe("runRootCopy --homes", () => {
  const ARGS = ["--homes", "--user", "choibot", "--app", APP];
  type Seen = { out: string[]; err: string[]; writes: string[]; dirs: string[]; strays: number; layouts: number; calls: string[][] };
  const start = async (args: string[], o: { proc?: Proc; copyFs?: CopyFs; fsx?: HomesFs; exec?: Parameters<typeof homesExec>[0]; oldHomes?: string[] } = {}): Promise<[number, Seen]> => {
    const { exec, calls } = homesExec(o.exec);
    const s: Seen = { out: [], err: [], writes: [], dirs: [], strays: 0, layouts: 0, calls };
    const code = await runRootCopy(args, {
      proc: o.proc ?? PROC, copyFs: o.copyFs ?? copyTree(), exec, homesFs: o.fsx ?? homesFs(), findOldHomes: () => o.oldHomes ?? [],
      out: (x) => s.out.push(x), err: (x) => s.err.push(x),
      writeFile: (f) => { s.writes.push(f); }, dir: (a) => { s.dirs.push(a.dir); return null; },
      strays: () => { s.strays++; return { lines: [], stuck: [], why: null }; }, layout: () => { s.layouts++; return null; },
    });
    return [code, s];
  };

  it("the whole run: the plan of homesPlan, and HOMES_DONE as the last line", async () => {
    const [code, s] = await start(ARGS);
    expect(s.err).toEqual([]);
    expect(code).toBe(0);
    expect(s.out.at(-1)).toBe(HOMES_DONE);
    expect(s.writes).toEqual(["/etc/choibot-agent-exec.conf.tmp-strong", `${SUDO_FILE}.tmp-strong`]);
    expect(s.dirs).toEqual([`${H}/clones`, `${H}/uploads`, `${H}/settings`, `${H}/cron-spool`, `${H}/.headless`, CHIEF_DIR, `${CHIEF_DIR}/.headless`]);
    expect([s.strays, s.layouts]).toEqual([1, 1]);
  });

  it("a refusal: one line, and no change", async () => {
    const [code, s] = await start(ARGS, { oldHomes: [`${H}/coordinator`] });
    expect(code).toBe(1);
    expect(s.err).toEqual([`✖ The fleet master, a lead or the Coordinator ran on this server as the workers' account (the folder ${H}/coordinator). The move of these agents to their own account is not built yet, so this set-up stops here. Nothing was changed.`]);
    expect([s.writes, s.dirs, s.strays, s.layouts]).toEqual([[], [], 0, 0]);
    onlyLookups(s.calls);
  });

  it("a sudoers file that this step cannot keep, or an old sudo: one line, and no write", async () => {
    for (const [o, want] of [
      [{ fsx: homesFs({ [SUDO_FILE]: null }) }, SUDO_NOT], [{ fsx: homesFs({ [SUDO_FILE]: { kind: "link" } }) }, SUDO_NOT],
      [{ fsx: homesFs({ [SUDO_FILE]: { kind: "file", uid: 1000 } }) }, SUDO_NOT], [{ fsx: homesFs({ [SUDO_FILE]: { kind: "file", mode: 0o464 } }) }, SUDO_NOT],
      [{ exec: { socket: true } }, SOCKET], [{ exec: { oldSudo: true } }, OLD_SUDO], [{ exec: { badSudoers: true } }, SUDO_BAD],
    ] as [Parameters<typeof start>[1], string][]) {
      const [code, s] = await start(ARGS, o);
      expect([code, s.err]).toEqual([1, [`✖ ${want}`]]);
      expect([s.out, s.writes, s.dirs, s.strays, s.layouts]).toEqual([[], [], [], 0, 0]);
      onlyLookups(s.calls);
    }
  });

  it("the root copy refusals apply first: the process and the copy, before any command", async () => {
    const cases: [Parameters<typeof start>[1], RegExp][] = [
      [{ proc: { ...PROC, env: { ...PROC.env, NODE_OPTIONS: "x" } } }, /no NODE_OPTIONS/],
      [{ proc: { ...PROC, uid: 1000 } }, /run it as root/],
      [{ proc: { ...PROC, execArgv: ["--import", "x"] } }, /with options/],
      [{ copyFs: copyTree({ [`${COPY}/node/lib/npm.js`]: { kind: "file", uid: 1000 } }) }, /npm\.js is not a file of root that only root can write$/],
    ];
    for (const [o, want] of cases) {
      const [code, s] = await start(ARGS, o);
      expect(code).toBe(1);
      expect(s.err.at(-1)).toMatch(want);
      expect(s.calls).toEqual([]);
    }
    expect((await start(["--homes", "--user", "choibot", "--app", "opt/choibot/app"]))[0]).toBe(2);
  });

  it("the dry run prints the plan and the strays, and changes nothing", async () => {
    const [code, s] = await start([...ARGS, "--dry-run"]);
    expect(code).toBe(0);
    expect(s.out).toEqual([`${planText(homesPlan(STRONG_DEFAULTS, APP, "choibot", COPY, CONF, SUDOERS))}\nStrays: none.`]);
    expect([s.writes, s.dirs, s.strays, s.layouts]).toEqual([[], [], 0, 0]);
    onlyLookups(s.calls);
  });

  // The dry run lists the strays of the real homes folder (findStrays with the real file system,
  // not the homesFs of the deps). Where there is no such folder, the run ends with the raw error.
  it.skipIf(existsSync("/srv/choibot"))("the dry run reads the strays from the real folder; a folder it cannot read is one line, and the plan still prints", async () => {
    const [code, s] = await start([...ARGS, "--dry-run"], { exec: { consoleId: true } });
    expect(code).toBe(0);
    expect(s.out.join("\n")).toMatch(/# helper-config: [\s\S]*\nStrays: \/srv\/choibot\/agent-homes cannot be read \(ENOENT\)\.$/);
  });
});
