// bin/lib/strong-root.test.ts — root's part of strong-setup as ONE file with Node's own modules
// only (bin/lib/strong-root.ts), and its run from a root copy of a release (H4): what it loads, the
// process and the copy it refuses, the facts it refuses and how it reads them, and the plan of a
// root copy (the console stopped; no package, account or group changes; the agents that run stay).
import { spawnSync } from "node:child_process";
import { chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DISPLAY_NAME } from "../../server/brand.js";
import { SUDO_ENV_KEEP } from "../../server/agents/terminal.js";
import { isChiefId } from "../../server/chief/chiefids.js";
import { NEW_NAMES } from "../../server/names.mjs";
import { parseEnv, serializeEnv } from "./env.js";
import { patchEnvText } from "../../server/settings/envfile.js";
import {
  CONSOLE_GROUP_CHECK, CONSOLE_STOPPED_CHECK, COPY_DIRS, COPY_FILES, FIXED_PATH, NAMES, NODE_FROM_COPY, PRODUCT, RESTART_STEP, SUDO_KEEP,
  STDERR_MAX, STRONG_DEFAULTS, applyPlan, checkFacts, chiefId, copyRefusal, ensureSharedDir, helperConfText, servicesDirOf, sudoersText, factRefusal, factsArgv, pipeRun, planText,
  CGROUP_NAMES_MAX, COPY_ENTRIES_MAX, chiefHomes, chiefTmpDir, printable, procOf, processRefusal, readFacts, readSystemdEnv, realExec, runRootCopy, settingsRefusal, settingsText, strongPlan, systemdValues,
  COPY_KINDS, CORE_COMMENT, CORE_KNOWN_SH, CORE_SOCKET_SH, READ_ONLY_RUNS, SHARED_ACL_SH, SSHD_FOLDER, coreLine, homesPlan, planWrites, sudoersWithCore,
  type Action, type CopyFs, type StrongOpts, type DirFs, type Exec, type Pipe, type Proc, type Step, type StrongFacts, type Write,
} from "./strong-root.js";

// The strays and layout actions of a fake run: they read no real folder.
const NO_FS = { strays: () => ({ lines: [], stuck: [], why: null }), layout: () => null };
const FILE = fileURLToPath(new URL("./strong-root.ts", import.meta.url));
const COPY = "/var/lib/choibot-update/root-copy/857";
// A hosted server in the release layout (H2): settings and data outside the code folder.
const FACTS: StrongFacts = {
  user: "choibot", uid: 1000, home: "/home/choibot", legacy: false,
  app: "/opt/choibot/app", envFile: "/opt/choibot/console.env",
  privateDirs: ["/home/choibot/.local/share/choibot", "/home/choibot/.local/share/choibot/agents", "/home/choibot/.local/share/choibot/services"],
  privateFiles: ["/opt/choibot/install.log"],
  widgetsDir: "/opt/choibot/widgets", workspace: "/srv/choibot/workspace", worktreeRoot: null,
  agentDataDir: "/home/choibot/.local/share/choibot/agents", claudeDir: "/home/choibot/.claude",
  // The tools of the facts: not used from a root copy (dtach is the system's, in /usr).
  nodeDir: "/opt/choibot/node", claude: "/home/choibot/.local/share/claude/versions/2.1.400", gh: "/opt/choibot/gh/bin/gh", dtach: "/usr/bin/dtach",
  unit: "choibot.service", persistent: [{ id: "lead-console", cwd: "/srv/choibot/agent-homes/chief/leads/console/agent" }],
};
const fromCopy = (f: StrongFacts = FACTS) => strongPlan(f, undefined, undefined, { copy: COPY });
type Run = Extract<Action, { run: string[] }>;
const runs = (steps: ReturnType<typeof strongPlan>): Run[] => steps.flatMap((s) => s.actions).filter((a): a is Run => "run" in a);

describe("ONE file with Node's own modules only", () => {
  it("its imports are node: modules, static; no require, no dynamic import", () => {
    const src = readFileSync(FILE, "utf8");
    const from = [...src.matchAll(/^import [^;]*? from "([^"]+)";$/gms)].map((m) => m[1]);
    expect(from).toEqual(["node:child_process", "node:fs", "node:path", "node:url"]);
    expect(src).not.toMatch(/\brequire\(|\bimport\(|createRequire|process\.binding|node:(net|http|https|dns|tls|dgram|http2|worker_threads|vm)\b/);
  });

  it("plain Node runs it (no tsx, no loader), and it loads exactly these modules: the list fails the test when it grows", () => {
    const t = mkdtempSync(join(tmpdir(), "strong-root-mods-"));
    try {
      // A resolve hook that writes each module that the run loads.
      writeFileSync(join(t, "hook.mjs"), [
        'import { registerHooks } from "node:module";',
        'import { appendFileSync } from "node:fs";',
        'registerHooks({ resolve(s, c, next) { const r = next(s, c); appendFileSync(process.env.MODS, r.url + "\\n"); return r; } });',
      ].join("\n"));
      const mods = join(t, "mods.txt");
      const r = spawnSync(process.execPath, ["--import", pathToFileURL(join(t, "hook.mjs")).href, FILE, "--help"], {
        encoding: "utf8", env: { PATH: FIXED_PATH, MODS: mods } as unknown as NodeJS.ProcessEnv,
      });
      expect([r.status, r.stdout]).toEqual([0, expect.stringContaining("--user <console user> --app")]);
      const loaded = [...new Set(readFileSync(mods, "utf8").trim().split("\n"))].sort();
      expect(loaded).toEqual([pathToFileURL(FILE).href, "node:child_process", "node:fs", "node:path", "node:url"].sort());
      // With no option at all: its own run, which refuses a process that is not root's.
      const plain = spawnSync(process.execPath, [FILE, "--user", "choibot", "--app", "/opt/choibot/app"], { encoding: "utf8", env: { PATH: FIXED_PATH } as unknown as NodeJS.ProcessEnv });
      if (process.getuid?.() !== 0) expect([plain.status, plain.stderr.trim().split("\n").at(-1)]).toEqual([1, "✖ The set-up from a root copy changes root's files: run it as root."]);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  it("its names are the product's (a new install)", () => {
    expect(PRODUCT).toBe(DISPLAY_NAME);
    expect(NAMES).toEqual({ dataDir: NEW_NAMES.dataDir, dtachDir: NEW_NAMES.dtachDir, cliEntry: NEW_NAMES.cliEntry, unit: NEW_NAMES.unit });
    // SUDO_ENV_KEEP of a new install (the tests run as an old one: its keys are spelled CHOIBOT_*), then the old spelling.
    const base = SUDO_ENV_KEEP.map((k) => k.replace(/^CHOIBOT_/, "CHOIBOT_"));
    expect(SUDO_KEEP).toEqual([...new Set([...base, ...base.map((k) => k.replace(/^CHOIBOT_/, "CHOIBOT_"))])]);
    for (const id of ["fleet-master", "coordinator", "lead-console", "lead-a", `lead-${"a".repeat(32)}`, `lead-${"a".repeat(33)}`, "lead-", "lead--x", "lead-A", "worker", "b7c1e0f2-1111-4222-8333-944455556666", "coordinator2", ""]) {
      expect([id, chiefId(id)]).toEqual([id, isChiefId(id)]);
    }
  });
});

describe("the process of a root copy run", () => {
  it("procOf: root's umask is fixed (022), and the paths of Node and of this file are real paths", () => {
    const t = mkdtempSync(join(tmpdir(), "strong-root-proc-"));
    try {
      symlinkSync(process.execPath, join(t, "node"));
      symlinkSync(FILE, join(t, "self.ts"));
      const masks: number[] = [];
      const p = procOf({ env: { PATH: FIXED_PATH } as unknown as NodeJS.ProcessEnv, execArgv: [], execPath: join(t, "node"), cwd: () => "/x", getuid: () => 0, umask: ((m: number) => { masks.push(m); return 0o077; }) as NodeJS.Process["umask"] }, join(t, "self.ts"));
      expect(masks).toEqual([0o022]);
      expect(p).toEqual({ env: { PATH: FIXED_PATH }, execArgv: [], execPath: realpathSync(process.execPath), cwd: "/x", uid: 0, self: realpathSync(FILE) });
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  const ok: Proc = { env: { PATH: FIXED_PATH }, execArgv: [], execPath: `${COPY}/node/bin/node`, cwd: COPY, uid: 0, self: `${COPY}/app/bin/lib/strong-root.ts` };
  it("is root, with exactly PATH in its env, Node with no option, the copy's Node, this file of the copy, a working folder in the copy", () => {
    expect(processRefusal(ok, COPY)).toBeNull();
    expect(processRefusal({ ...ok, cwd: `${COPY}/app` }, COPY)).toBeNull();
    expect(processRefusal({ ...ok, uid: 1000 }, COPY)).toMatch(/run it as root/);
    expect(processRefusal({ ...ok, env: { PATH: FIXED_PATH, NODE_OPTIONS: "--require /tmp/x.js" } }, COPY)).toMatch(/no NODE_OPTIONS/);
    expect(processRefusal({ ...ok, env: { PATH: FIXED_PATH, HOME: "/root" } }, COPY)).toMatch(/nothing else/);
    expect(processRefusal({ ...ok, env: { PATH: `/home/choibot/bin:${FIXED_PATH}` } }, COPY)).toMatch(/nothing else/);
    expect(processRefusal({ ...ok, execArgv: ["--import", "x"] }, COPY)).toMatch(/with options/);
    expect(processRefusal({ ...ok, execPath: "/opt/choibot/node/bin/node" }, COPY)).toMatch(/the copy's own/);
    expect(processRefusal({ ...ok, self: "/opt/choibot/app/bin/lib/strong-root.ts" }, COPY)).toMatch(/not in the app folder of a copy/);
    expect(processRefusal({ ...ok, cwd: "/opt/choibot" }, COPY)).toMatch(/working folder/);
    expect(processRefusal({ ...ok, cwd: `${COPY}-x` }, COPY)).toMatch(/working folder/);
  });
});

// An in-memory copy for copyRefusal: each path, its kind, owner and mode; a folder lists its entries.
type Entry = { kind: "dir" | "file" | "link" | "fifo"; uid?: number; mode?: number };
function copyTree(more: Record<string, Entry> = {}, drop: string[] = []): CopyFs & { seen: string[] } {
  const all: Record<string, Entry> = {};
  for (let d = COPY; ; d = dirname(d)) { all[d] = { kind: "dir" }; if (d === "/") break; }
  for (const x of COPY_DIRS) all[`${COPY}/${x}`] = { kind: "dir" };
  for (const x of COPY_FILES) all[`${COPY}/${x}`] = { kind: "file", mode: 0o755 };
  Object.assign(all, {
    [`${COPY}/node/lib`]: { kind: "dir" }, [`${COPY}/node/lib/npm.js`]: { kind: "file" },
    [`${COPY}/node/bin/npm`]: { kind: "link", mode: 0o777 }, [`${COPY}/app/package.json`]: { kind: "file" },
  }, more);
  for (const k of drop) delete all[k];
  const type = { dir: 0o040000, file: 0o100000, link: 0o120000, fifo: 0o010000 };
  const seen: string[] = [];
  return {
    seen,
    lstat: (p) => {
      seen.push(p);
      const e = all[p];
      if (!e) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { isSymbolicLink: () => e.kind === "link", isDirectory: () => e.kind === "dir", isFile: () => e.kind === "file", uid: e.uid ?? 0, mode: type[e.kind] | (e.mode ?? (e.kind === "dir" ? 0o755 : 0o644)) } as unknown as Stats;
    },
    readdir: (p) => Object.keys(all).filter((k) => k.startsWith(`${COPY}/`) && dirname(k) === p).map((k) => k.slice(p.length + 1)),
  };
}

describe("the copy", () => {
  it("every folder up to /, and every entry of the copy (links not followed): root's, and only root can write it", () => {
    const t = copyTree();
    expect(copyRefusal(COPY, t)).toBeNull();
    expect(t.seen.slice(0, 6)).toEqual([COPY, "/var/lib/choibot-update/root-copy", "/var/lib/choibot-update", "/var/lib", "/var", "/"]);
    // The whole tree, not only what root runs: a file deep in Node's folder is looked at.
    expect(t.seen).toEqual(expect.arrayContaining([`${COPY}/node/lib/npm.js`, `${COPY}/app/package.json`, ...COPY_FILES.map((x) => `${COPY}/${x}`)]));
  });
  it("refuses: another owner up the way; group write; other write; a link; setuid; setgid; a missing file; a path that is not plain", () => {
    const no = (more: Record<string, Entry>, drop: string[] = []) => copyRefusal(COPY, copyTree(more, drop));
    expect(no({ "/var/lib/choibot-update/root-copy": { kind: "dir", uid: 1000 } })).toBe("/var/lib/choibot-update/root-copy is not a folder of root that only root can write");
    expect(no({ "/var": { kind: "dir", mode: 0o775 } })).toBe("/var is not a folder of root that only root can write");
    expect(no({ "/var": { kind: "dir", mode: 0o757 } })).toBe("/var is not a folder of root that only root can write");
    expect(no({ [`${COPY}/app/deploy`]: { kind: "link" } })).toMatch(/app\/deploy is not a folder of root/);
    expect(no({ [`${COPY}/gh/bin/gh`]: { kind: "file", mode: 0o4755 } })).toMatch(/gh\/bin\/gh is not a file of root/);
    expect(no({ [`${COPY}/gh/bin/gh`]: { kind: "file", mode: 0o2755 } })).toMatch(/gh\/bin\/gh is not a file of root/);
    expect(no({ [`${COPY}/app/deploy/choibot-agent-exec`]: { kind: "file", mode: 0o775 } })).toMatch(/choibot-agent-exec is not a file of root/);
    expect(no({ [`${COPY}/app/deploy/choibot-agent-exec`]: { kind: "file", mode: 0o757 } })).toMatch(/choibot-agent-exec is not a file of root/);
    expect(no({ [`${COPY}/app/bin/lib/strong-root.ts`]: { kind: "file", uid: 1000 } })).toMatch(/strong-root\.ts is not a file of root/);
    expect(no({}, [`${COPY}/app/bin/lib/strong-root.ts`])).toBe(`${COPY}/app/bin/lib/strong-root.ts is not there`);
    expect(no({}, [`${COPY}/node/bin/node`])).toBe(`${COPY}/node/bin/node is not there`);
    expect(copyRefusal("/var/lib/choibot-update/../x", copyTree())).toMatch(/not a plain full path/);
  });
  it("a cap on the entries: the release format's number", () => {
    expect(copyRefusal(COPY, copyTree(), 3)).toBe(`${COPY} holds more than 3 entries`);
    expect(COPY_ENTRIES_MAX).toBe(Number(/\[ "\$ENTRIES" -le (\d+) \]/.exec(readFileSync(fileURLToPath(new URL("../../scripts/release/build.sh", import.meta.url)), "utf8"))![1]));
  });
  it("refuses an entry anywhere in the copy: a file others can write, a folder of another owner, a link of another owner, a pipe", () => {
    const no = (more: Record<string, Entry>) => copyRefusal(COPY, copyTree(more));
    expect(no({ [`${COPY}/node/lib/npm.js`]: { kind: "file", mode: 0o666 } })).toBe(`${COPY}/node/lib/npm.js is not a file of root that only root can write`);
    expect(no({ [`${COPY}/node/lib`]: { kind: "dir", uid: 1000 } })).toBe(`${COPY}/node/lib is not a folder of root that only root can write`);
    expect(no({ [`${COPY}/node/bin/npm`]: { kind: "link", uid: 1000 } })).toBe(`${COPY}/node/bin/npm is a link that is not root's`);
    expect(no({ [`${COPY}/app/fifo`]: { kind: "fifo" } })).toBe(`${COPY}/app/fifo is not a file, a folder or a link`);
  });
});

describe("the facts of a root copy run", () => {
  it("a fact that the plan uses may not point into the copy, a folder of the system, /run, /var, the homes of other accounts, or a folder above one", () => {
    const no = (f: Partial<StrongFacts>) => factRefusal({ ...FACTS, ...f }, COPY);
    expect(factRefusal(FACTS, COPY)).toBeNull();
    expect(no({ workspace: "/etc/choibot" })).toBe("workspace: in /etc");
    expect(no({ widgetsDir: "/usr/local/lib/choibot" })).toBe("widgetsDir: in /usr");
    expect(no({ envFile: `${COPY}/console.env` })).toBe("envFile: in the root copy of the release");
    expect(no({ privateDirs: [...FACTS.privateDirs, "/var/lib/choibot-update"] })).toBe("privateDirs: in /var");
    expect(no({ privateFiles: ["/root/.ssh/authorized_keys"] })).toBe("privateFiles: in /root");
    expect(no({ worktreeRoot: "/proc/1" })).toBe("worktreeRoot: in /proc");
    expect(no({ workspace: "/" })).toBe("workspace: the root folder");
    // Each folder of the system, and each used fact.
    for (const d of ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/boot", "/dev", "/sys", "/run", "/var"]) expect([d, no({ workspace: `${d}/x` })]).toEqual([d, `workspace: in ${d}`]);
    expect(no({ app: "/bin/app" })).toBe("app: in /bin");
    expect(no({ agentDataDir: "/var/spool/a" })).toBe("agentDataDir: in /var");
    expect(no({ claudeDir: "/home/choibot-agent/.claude" })).toBe("claudeDir: in /home/choibot-agent");
    expect(no({ privateDirs: ["/var/spool/cron"] })).toBe("privateDirs: in /var");
    expect(no({ widgetsDir: "/run/user/1000/w" })).toBe("widgetsDir: in /run");
    // A folder above one of them; the homes of other accounts.
    expect(no({ workspace: "/srv/choibot" })).toBe("workspace: a folder above /srv/choibot/agent-homes");
    expect(no({ workspace: "/srv/choibot/agent-homes/x" })).toBe("workspace: in /srv/choibot/agent-homes");
    expect(no({ worktreeRoot: "/home" })).toBe("worktreeRoot: a folder above /home/choibot-agent");
    expect(no({ worktreeRoot: "/home/someone/wt" })).toBe("worktreeRoot: in /home, outside the home of choibot");
    expect(no({ claudeDir: "/home/choibot-chief/.claude" })).toBe("claudeDir: in /home/choibot-chief");
    // The console user's own home is allowed; a name that only starts like a closed folder is not in it.
    expect(no({ workspace: "/etcetera/w", widgetsDir: "/usr2/w", claudeDir: "/home/choibot/.claude" })).toBeNull();
    // The records of the persistent agents are only compared: in the agents' homes folder they pass; elsewhere the same rules.
    expect(no({ persistent: [{ id: "coordinator", cwd: "/srv/choibot/agent-homes/chief/coordinator/agent" }] })).toBeNull();
    expect(no({ persistent: [{ id: "coordinator", cwd: "/sys/fs" }] })).toBe("persistent: in /sys");
    // The unit: root's fixed name only.
    expect(no({ unit: "nothing.service" })).toBe("unit: not choibot.service");
    // The plan of a root copy is never made from such facts.
    expect(() => fromCopy({ ...FACTS, workspace: "/etc/x" })).toThrow("The facts are refused: workspace: in /etc.");
    expect(() => fromCopy({ ...FACTS, unit: "nothing.service" })).toThrow("The facts are refused: unit: not choibot.service.");
  });

  it("the list cap of the facts: more than 32 folders are refused", () => {
    const who = { user: "choibot", uid: 1000, home: "/home/choibot" };
    expect("refused" in checkFacts({ ...FACTS, privateDirs: Array.from({ length: 32 }, (_, n) => `/d/${n}`) }, who)).toBe(false);
    expect(checkFacts({ ...FACTS, privateDirs: Array.from({ length: 33 }, (_, n) => `/d/${n}`) }, who)).toEqual({ refused: "privateDirs" });
  });

  it("are read as the console user from its running code, with its own time limit, through a pipe with a cap", async () => {
    const argv = factsArgv("/opt/choibot/app", "/home/choibot", "/opt/choibot/node/bin:/usr/bin:/bin");
    expect(argv[2]).toBe('cd "$1" && exec timeout -s KILL 90 env -i HOME="$2" PATH="$3" TSX_DISABLE_CACHE=1 node_modules/.bin/tsx bin/choibot.ts strong-setup --print-facts');
    expect(argv.slice(4)).toEqual(["/opt/choibot/app", "/home/choibot", "/opt/choibot/node/bin:/usr/bin:/bin"]);
    const seen: { as: string; max: number; ms: number }[] = [];
    const pipe = (r: Awaited<ReturnType<Pipe>>): Pipe => async (_a, o) => { seen.push(o); return r; };
    expect(await readFacts(pipe({ code: 0, out: '{"a":1}' }), "choibot", "/home/choibot", "/opt/choibot/app", "/x")).toEqual({ a: 1 });
    expect(seen[0]).toEqual({ as: "choibot", max: 64 * 1024, ms: 95_000 });
    await expect(readFacts(pipe({ why: "more than 65536 bytes" }), "choibot", "/h", "/a", "/x")).rejects.toThrow("The facts of choibot could not be read: more than 65536 bytes.");
    await expect(readFacts(pipe({ code: 0, out: "{" }), "choibot", "/h", "/a", "/x")).rejects.toThrow("not readable");
    await expect(readFacts(pipe({ code: 2, out: "boom" }), "choibot", "/h", "/a", "/x")).rejects.toThrow(/could not be read:\nboom/);
    // The account's output as root prints it: printable characters only.
    await expect(readFacts(pipe({ code: 2, out: "\u001b[2K\u001b[1A✔ Strong protection is set up\r" }), "choibot", "/h", "/a", "/x")).rejects.toThrow("could not be read:\n?[2K?[1A? Strong protection is set up");
    expect(printable("a\u0007b\nc\u009bd")).toBe("a?b\nc?d");
  });

  it("the pipe: the output; a cap; a time limit; a child that keeps the pipe open holds root no longer than the limit", async () => {
    expect(await pipeRun(["sh", "-c", "printf '{}'"], 100, 5000)).toEqual({ code: 0, out: "{}" });
    expect(await pipeRun(["sh", "-c", "echo out; echo err >&2; exit 3"], 100, 5000)).toEqual({ code: 3, out: "out\nerr\n" });
    expect(await pipeRun(["sh", "-c", "head -c 5000 /dev/zero"], 1000, 5000)).toEqual({ why: "more than 1000 bytes" });
    const t0 = Date.now();
    expect(await pipeRun(["sh", "-c", "sleep 5"], 100, 300)).toEqual({ why: "no answer within 0 s" });
    // It left its group (setsid) and holds the pipe: root stops at the limit all the same.
    expect(await pipeRun(["sh", "-c", "setsid sleep 5 & echo partial"], 100, 400)).toEqual({ why: "no answer within 0 s" });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  // Alive: its /proc entry is there and it is not a zombie (kill(pid, 0) is true for a zombie).
  const alive = (pid: number) => { try { return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
  const waitDead = async (pid: number) => { for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); };

  it("the limit while the command runs: its whole process group is killed (it runs in a group of its own)", async () => {
    const t = mkdtempSync(join(tmpdir(), "strong-root-pipe-"));
    try {
      expect(await pipeRun(["sh", "-c", `sleep 30 & echo $! > ${t}/pid; sleep 30`], 100, 400)).toEqual({ why: "no answer within 0 s" });
      expect(await waitDead(Number(readFileSync(join(t, "pid"), "utf8")))).toBe(true);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  it("after the command's exit no group is killed (its id can be another one's then): root only stops reading", async () => {
    const t = mkdtempSync(join(tmpdir(), "strong-root-pipe-"));
    let pid = 0;
    try {
      // It exits at once; its child keeps the pipe open, in the same group.
      expect(await pipeRun(["sh", "-c", `sleep 30 & echo $! > ${t}/pid`], 100, 400)).toEqual({ why: "no answer within 0 s" });
      pid = Number(readFileSync(join(t, "pid"), "utf8"));
      expect(alive(pid)).toBe(true);
    } finally {
      if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      rmSync(t, { recursive: true, force: true });
    }
  });

  it("the error output is capped", async () => {
    const r = await pipeRun(["sh", "-c", "head -c 100000 /dev/zero | tr '\\0' e >&2; exit 1"], 100, 5000);
    expect("code" in r && r.code === 1 && r.out.length === STDERR_MAX).toBe(true);
  });

  it("root's commands get root's fixed env, never the env of the process that runs it", () => {
    const r = realExec(["env"]);
    expect([r.code, r.out.trim().split("\n").sort()]).toEqual([0, ["DEBIAN_FRONTEND=noninteractive", "LANG=C.UTF-8", `PATH=${FIXED_PATH}`]]);
  });
});

describe("the plan of a root copy (H4: the update of the root parts)", () => {
  it("the two account names are plain user names (USER_RE) before any step is planned; another name stops the plan", () => {
    for (const k of ["agentUser", "chiefUser"] as const) {
      expect(() => strongPlan(FACTS, { ...STRONG_DEFAULTS, [k]: "a b" })).toThrow('The account name "a b" is not a plain user name. Nothing was changed.');
      expect(() => strongPlan(FACTS, { ...STRONG_DEFAULTS, [k]: "x*" }, undefined, { copy: COPY })).toThrow('The account name "x*" is not a plain user name. Nothing was changed.');
    }
  });

  it("sshd's folder first, then the console stopped; no fresh check, no restart; then the same steps as a first set-up", () => {
    expect(fromCopy().map((s) => s.id)).toEqual(["sshd-folder", "stopped", "settings-check", "packages", "accounts", "tools", "private", "shared", "helper", "agent-git", "chief-git", "jobs", "ssh", "settings", "check", "sessions"]);
    // The first step: one command of root, the shared script with the folders of sshd and its
    // folder. A first set-up has no such step (it has no way back).
    expect(fromCopy()[0].actions).toHaveLength(1);
    const folder = fromCopy()[0].actions[0] as Run;
    expect(folder.run).toEqual(["sh", "-c", SSHD_FOLDER, "sh", STRONG_DEFAULTS.sshdDirs, "/run/sshd"]);
    expect([folder.as, folder.unless, folder.changes, folder.say]).toEqual([undefined, undefined, undefined, true]);
    expect(folder.writes).toEqual([{ path: "/run/sshd", kind: "effect", as: "root" }]);
    expect(folder.fail).toBe("sshd's folder /run/sshd is not ready (the line above says why).");
    for (const plan of [strongPlan(FACTS), strongPlan(FACTS, { ...STRONG_DEFAULTS, acceptUsed: true })]) expect(plan.some((s) => s.id === "sshd-folder")).toBe(false);
    const stopped = fromCopy()[1].actions[0] as Run;
    expect(stopped.run).toEqual(["bash", "-c", CONSOLE_STOPPED_CHECK, "bash", "1000", NAMES.unit, "/sys/fs/cgroup"]);
    expect(stopped.fail).toBe("The console (choibot.service) runs. The update stops it before this set-up.");
  });

  it("installs no package and changes no account and no group: it checks them (no network, and no group that needs a restart)", () => {
    const text = planText(fromCopy());
    expect(text).not.toMatch(/apt-get|useradd|groupadd|usermod|gpasswd/);
    const acc = runs(fromCopy().filter((s) => s.id === "accounts"));
    expect(acc.map((a) => a.run.slice(0, 2))).toEqual([["getent", "group"], ["id", "-u"], ["id", "-u"], ["sh", "-c"], ["sh", "-c"], ["sh", "-c"], ["sh", "-c"], ["sh", "-c"], ["sh", "-c"]]);
    expect(acc.every((a) => !a.unless && !a.changes && a.fail)).toBe(true);
    expect(acc[1].fail).toBe("The account choibot-agent is not as the first set-up made it. An update changes no account and no group.");
  });

  it("Node, gh and the helper come from the copy: root reads root's files, no read as the console user; Claude Code and dtach stay", () => {
    const r = runs(fromCopy());
    // No source read as the console user (a first set-up's copyAsUser and its Node tar stream).
    expect(r.filter((a) => a.run[2] === 'runuser -u "$1" -- cat -- "$2" > "$3"' || a.run[2]?.includes('runuser -u "$1" -- tar'))).toEqual([]);
    expect(runs(strongPlan(FACTS)).filter((a) => a.run[2] === 'runuser -u "$1" -- cat -- "$2" > "$3"')).toHaveLength(4);
    expect(r).toContainEqual({ run: ["bash", "-c", NODE_FROM_COPY, "bash", `${COPY}/node`, "/usr/local/lib/choibot/node"], fail: "The Node folder of the release could not be put in /usr/local/lib/choibot/node.", say: true });
    for (const [src, dest] of [[`${COPY}/gh/bin/gh`, "/usr/local/lib/choibot/bin/gh"], [`${COPY}/app/deploy/choibot-agent-exec`, "/usr/local/bin/choibot-agent-exec"]]) {
      const same = ["sh", "-c", 'test -f "$2" && test ! -L "$2" && cmp -s -- "$1" "$2"', "sh", src, dest];
      expect(r).toContainEqual({ run: ["install", "-o", "root", "-g", "root", "-m", "0755", "-T", "--", src, `${dest}.new`], unless: same });
      // A new helper counts as a change for the line of the persistent sessions.
      const mark = dest === "/usr/local/bin/choibot-agent-exec" ? { sessions: true } : {};
      expect(r).toContainEqual({ run: ["mv", "-f", "-T", "--", `${dest}.new`, dest], unless: same, ...mark });
      // The same bytes are not enough: the owner and the mode are set each time (no `unless`).
      expect(r).toContainEqual({ run: ["chown", "root:root", "--", dest] });
      expect(r).toContainEqual({ run: ["chmod", "0755", "--", dest] });
    }
    expect(r).toContainEqual({ run: ["test", "-x", "/usr/local/lib/choibot/bin/claude"], fail: expect.stringMatching(/first set-up puts it there/) });
    expect(r).toContainEqual({ run: ["test", "-x", "/usr/local/lib/choibot/bin/dtach"], fail: expect.stringMatching(/first set-up puts it there/) });
    // The tools of the facts are not used (the user's Claude Code, its dtach in /usr).
    expect(planText(fromCopy())).not.toMatch(/\/home\/choibot\/\.local\/share\/claude|\/usr\/bin\/dtach|\/opt\/choibot\/gh|\/opt\/choibot\/node/);
  });

  it("the sudoers file, the helper's config and the settings are the same as a first set-up's", () => {
    const writes = (steps: ReturnType<typeof strongPlan>) => steps.flatMap((s) => s.actions).filter((a) => "write" in a || "env" in a);
    expect(writes(fromCopy())).toEqual(writes(strongPlan(FACTS)));
  });

  it("AGENTS ALIVE: no step stops or restarts the console, its user manager or an agent; nothing of the sessions or the homes is removed; each root file changes by a rename", () => {
    const steps = fromCopy();
    const lines = runs(steps).map((a) => a.run.join(" "));
    expect(lines.some((l) => l.includes(RESTART_STEP) || l.includes(CONSOLE_GROUP_CHECK))).toBe(false);
    for (const l of lines) {
      expect(l).not.toMatch(/systemctl (restart|stop|kill|try-restart|reload-or-restart)|\bkill(all)?\b|\bpkill\b|loginctl|terminate-user|dtach -/);
      // The only removals: the new and old names of a swap of the tools, the check's own temp file,
      // the temp file of a failed write of a cron or at deny file (the jobs step), and in the ssh
      // step a new drop-in file of this run, the second name of the old one (its text stays), the
      // temp file of the backup copy (a link to the copy) and a second name that got no link yet.
      for (const m of l.matchAll(/rm -(?:rf|f) -- ([^\n;|&]+)/g)) expect(m[1].trim()).toMatch(/^("\$2\.new" "\$2\.old"|"\$2\.old"|"\$2\.new"|"\$f"|"\$t"|"\$kept"|"\$bt"|"\$k")$/);
      expect(l).not.toMatch(/^rm /);
    }
    // The socket folders and the homes: made or checked, never emptied (systemd-tmpfiles --create keeps what is in a folder).
    expect(lines.filter((l) => l.includes("/run/choibot-dtach"))).toEqual(lines.filter((l) => /^(test|sh -c test ! -L)/.test(l) && l.includes("/run/choibot-dtach")));
    // Each root file: written under a new name, renamed into place.
    expect(lines.filter((l) => /^mv /.test(l))).toEqual([
      "mv -f -T -- /usr/local/lib/choibot/bin/gh.new /usr/local/lib/choibot/bin/gh",
      "mv -f -T -- /usr/local/bin/choibot-agent-exec.new /usr/local/bin/choibot-agent-exec",
    ]);
  });
});

describe("the run of a root copy plan, with a fake exec", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "strong-root-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const facts = (): StrongFacts => ({ ...FACTS, envFile: join(dir, "console.env") });
  function fakeExec(o: { stopped?: boolean } = {}): { exec: Exec; calls: string[] } {
    const calls: string[] = [];
    const exec: Exec = (argv, x = {}) => {
      calls.push(`${x.as ? `[${x.as}] ` : ""}${argv.join(" ")}`);
      if (argv[2] === CONSOLE_STOPPED_CHECK) return o.stopped === false ? { code: 1, out: "The console (choibot.service) runs.\n" } : { code: 0, out: "The console does not run.\n" };
      if (argv[0] === "id" && argv[1] === "-u") return { code: 0, out: argv.at(-1) === "choibot-chief" ? "1002\n" : "1001\n" };
      if (argv[0] === "timeout" && x.as) return { code: 0, out: readFileSync(argv.at(-1)!, "utf8") };
      if (argv[0] === "sh" && argv[2]?.startsWith("umask 077") && x.as) { writeFileSync(argv[4], x.input ?? ""); return { code: 0, out: "" }; }
      return { code: 0, out: "" };
    };
    return { exec, calls };
  }

  it("runs with the console stopped; the settings keep their order and comments; no restart", () => {
    writeFileSync(join(dir, "console.env"), "# mine\nPORT=3100\nAGENT_EXEC_HELPER=/old\nCHIEF_ENABLED=1\n");
    const { exec, calls } = fakeExec();
    const log: string[] = [];
    expect(applyPlan(fromCopy(facts()), { exec, dir: () => null, ...NO_FS, envFile: join(dir, "console.env"), writeFile: () => {}, log: (s) => log.push(s) })).toBe(0);
    expect(calls[0]).toBe(`sh -c ${SSHD_FOLDER} sh ${STRONG_DEFAULTS.sshdDirs} /run/sshd`);
    expect(calls[1]).toMatch(/^bash -c systemctl is-active --quiet "user@\$1\.service" \|\| \{ echo "The user manager does not run/);
    const text = readFileSync(join(dir, "console.env"), "utf8");
    expect(text.split("\n").slice(0, 4)).toEqual(["# mine", "PORT=3100", "AGENT_EXEC_HELPER=/usr/local/bin/choibot-agent-exec", "CHIEF_ENABLED=1"]);
    expect(Object.fromEntries(systemdValues(text))).toMatchObject({ CHIEF_AGENT_UID: "1001", CHIEF_PERSISTENT_UID: "1002", AGENT_DTACH_DIR: "/run/choibot-dtach" });
    expect(calls.some((c) => c.includes("systemctl restart"))).toBe(false);
    expect(log.at(-1)).toMatch(/^✔ Strong protection is set up/);
  });

  const run = (text: string, exec = fakeExec().exec) => {
    writeFileSync(join(dir, "console.env"), text);
    const log: string[] = [];
    const code = applyPlan(fromCopy(facts()), { exec, dir: () => null, ...NO_FS, envFile: join(dir, "console.env"), writeFile: () => {}, log: (x) => log.push(x) });
    return { code, log: log.join("\n"), text: readFileSync(join(dir, "console.env"), "utf8") };
  };
  const NEW = { AGENT_EXEC_HELPER: "/usr/local/bin/choibot-agent-exec", CHIEF_AGENT_UID: "1001", AGENT_DTACH_DIR: "/run/choibot-dtach" };

  it("the settings check comes after sshd's folder and the stopped check: a file that root cannot write so that systemd reads it stops the run before any other change", () => {
    const cases: [string, string][] = [
      // U+00A0 is no white space for systemd: `#x="` is a key whose quote swallows the rest.
      ["\u00a0#x=\"\nAGENT_EXEC_HELPER=/old\n", "the quoted value of line 1 does not end"],
      ["PORT=1\nNOTE='abc\n", "the quoted value of line 2 does not end"],
      ["PORT=1\n# a comment \\\nAGENT_EXEC_HELPER=/old\n", "line 2 is a comment that ends with a backslash"],
      ["PORT=1\nNOTE=x\\", "the last line ends with a backslash"],
      ["PORT=1\u0000\nX=2\n", "line 1 holds a NUL character"],
      // Bytes that are not UTF-8 reach root as U+FFFD: refused, also in a comment, also a real U+FFFD.
      ["PORT=\ufffd\n", "line 1 holds bytes that are not UTF-8, or the character U+FFFD (root cannot tell them apart)"],
      ["PORT=1\n# caf\ufffd\n", "line 2 holds bytes that are not UTF-8, or the character U+FFFD (root cannot tell them apart)"],
    ];
    for (const [text, why] of cases) {
      const calls: string[] = [];
      const f = fakeExec();
      const r = run(text, (argv, x) => { calls.push(argv.join(" ")); return f.exec(argv, x); });
      expect([why, r.code]).toEqual([why, 1]);
      expect(r.log).toContain(`✖ settings-check: ${join(dir, "console.env")}: ${why}. Change that, then run the set-up again.`);
      // Only the step of sshd's folder, the stopped check and the read ran: no other change.
      expect(calls).toHaveLength(3);
      expect(r.text).toBe(text);
    }
  });

  it("every form that systemd reads is written correctly: CRLF, KEY = v, quotes, export, a backslash at a line end, U+00A0 with a closed quote", () => {
    const ok = (text: string) => {
      const r = run(text);
      expect([text, r.code]).toEqual([text, 0]);
      expect(Object.fromEntries([...systemdValues(r.text)].filter(([k]) => k in NEW))).toEqual(NEW);
      return r.text;
    };
    // CRLF stays CRLF.
    expect(ok("PORT=1\r\nAGENT_EXEC_HELPER=/old\r\n").startsWith("PORT=1\r\nAGENT_EXEC_HELPER=/usr/local/bin/choibot-agent-exec\r\n")).toBe(true);
    // "KEY = v" is KEY for systemd: that assignment takes the value.
    expect(ok("AGENT_EXEC_HELPER = /old\nPORT=1\n").startsWith("AGENT_EXEC_HELPER=/usr/local/bin/choibot-agent-exec\nPORT=1\n")).toBe(true);
    // A quoted value that spans lines: the key in it is not a key; the new one comes at the end.
    expect(ok('NOTE="a\nAGENT_EXEC_HELPER=/old\nb"\nPORT=1\n').startsWith('NOTE="a\nAGENT_EXEC_HELPER=/old\nb"\nPORT=1\n')).toBe(true);
    expect(ok("\u00a0#x=\"\nAGENT_EXEC_HELPER=/old\n\"\nPORT=1\n")).toMatch(/\nAGENT_EXEC_HELPER=\/usr\/local\/bin\/choibot-agent-exec\n/);
    // A backslash at a line end joins the next line; a backslash with a space after it does not.
    expect(ok("NOTE=x\\\nAGENT_EXEC_HELPER=/old\n").startsWith("NOTE=x\\\nAGENT_EXEC_HELPER=/old\n")).toBe(true);
    expect(ok("NOTE=x\\ \nAGENT_EXEC_HELPER=/old\n").startsWith("NOTE=x\\ \nAGENT_EXEC_HELPER=/usr/local/bin/choibot-agent-exec\n")).toBe(true);
    ok("export X=1\nAGENT_EXEC_HELPER=/old\n");
    ok("X=1\rAGENT_EXEC_HELPER=/evil\n");
    // No line end at the end: one is added before the new keys.
    expect(ok("PORT=1")).toMatch(/^PORT=1\nCHIEF_AGENT_UID=1001\n/);
  });

  it("a CRLF file whose keys are all right: no write, success", () => {
    const keys = (strongPlan(FACTS).find((x) => x.id === "settings")!.actions[0] as Extract<Action, { env: Record<string, string> }>).env;
    const text = Object.entries(keys).map(([k, v]) => `${k}=${v.replace("<uid of the agent account>", "1001").replace("<uid of the second account>", "1002")}\r\n`).join("");
    const calls: string[] = [];
    const f = fakeExec();
    const r = run(text, (argv, x) => { calls.push(argv.join(" ")); return f.exec(argv, x); });
    expect(r.code).toBe(0);
    expect(calls.some((c) => c.includes("umask 077"))).toBe(false);
    expect(r.text).toBe(text);
  });

  it("the texts that the product writes pass: the set-up and the first start (serializeEnv), the Settings page (patchEnvText)", () => {
    const setup = serializeEnv(new Map([["PORT", "3100"], ["CHIEF_ENABLED", "1"], ["CONSOLE_COOKIE_SECRET", "abc_DEF-123"]]));
    const page = patchEnvText("# mine\r\nPORT = 3100\r\nNOTE=\"a b\"\r\nexport Y=1\r\nTELEGRAM_MASTER_CHAT_ID=1\r\n", { TELEGRAM_MASTER_CHAT_ID: "-100123", TELEGRAM_BOT_TOKEN: "123:abc" });
    for (const t of [setup, page]) {
      expect(settingsRefusal(t)).toBeNull();
      const r = run(t);
      expect([t, r.code]).toEqual([t, 0]);
      const want = new Map([...systemdValues(t), ...Object.entries(NEW)]);
      for (const [k, v] of want) if (!(k in NEW) || NEW[k as keyof typeof NEW] === v) expect([k, systemdValues(r.text).get(k)]).toEqual([k, v]);
    }
  });

  it("success only when the file holds the new values after the write (read back by systemd's rules); never a line of the file in the output", () => {
    // The write lands, but not as root wrote it: a secret, and a quote that swallows the keys.
    const f = fakeExec();
    const bad: Exec = (argv, x = {}) => {
      if (argv[0] === "sh" && argv[2]?.startsWith("umask 077") && x.as) { writeFileSync(argv[4], `TELEGRAM_BOT_TOKEN=s3cr3t-value\nNOTE="\n${x.input ?? ""}`); return { code: 0, out: "" }; }
      return f.exec(argv, x);
    };
    const r = run("PORT=1\n", bad);
    expect(r.code).toBe(1);
    expect(r.log).toContain("does not hold the new settings after the write");
    expect(r.log).not.toContain("s3cr3t");
    // The values are there, but after a NUL: systemd stops reading at the NUL, so the read-back's
    // refusal check (not its values) must catch it.
    const nul: Exec = (argv, x = {}) => {
      if (argv[0] === "sh" && argv[2]?.startsWith("umask 077") && x.as) { writeFileSync(argv[4], `X=1\u0000\n${x.input ?? ""}`); return { code: 0, out: "" }; }
      return f.exec(argv, x);
    };
    const r2 = run("PORT=1\n", nul);
    expect([r2.code, r2.log.includes("does not hold the new settings after the write")]).toEqual([1, true]);
    // No write at all: the same.
    const noWrite: Exec = (argv, x = {}) => (argv[0] === "sh" && argv[2]?.startsWith("umask 077") ? { code: 0, out: "" } : f.exec(argv, x));
    expect(run("TELEGRAM_BOT_TOKEN=s3cr3t-value\n", noWrite).log).not.toContain("s3cr3t");
    // A read that fails says nothing of the file either.
    const failRead: Exec = (argv, x = {}) => (argv[0] === "timeout" ? { code: 1, out: "TELEGRAM_BOT_TOKEN=s3cr3t-value" } : f.exec(argv, x));
    const r3 = run("PORT=1\n", failRead);
    expect([r3.code, r3.log.includes("s3cr3t")]).toEqual([1, false]);
  });

  it("values that are right in a refused file are not 'the same': the first set-up (no early check) refuses it at its settings step", () => {
    const keys = (strongPlan(FACTS).find((x) => x.id === "settings")!.actions[0] as Extract<Action, { env: Record<string, string> }>).env;
    const right = Object.entries(keys).map(([k, v]) => `${k}=${v.replace("<uid of the agent account>", "1001").replace("<uid of the second account>", "1002")}\n`).join("");
    const text = `${right}NOTE="open\n`;
    writeFileSync(join(dir, "console.env"), text);
    const log: string[] = [];
    expect(applyPlan(strongPlan(facts(), { ...STRONG_DEFAULTS, acceptUsed: true }), { exec: fakeExec().exec, dir: () => null, ...NO_FS, envFile: join(dir, "console.env"), writeFile: () => {}, log: (x) => log.push(x) })).toBe(1);
    expect(log.join("\n")).toContain(`✖ settings: ${join(dir, "console.env")}: the quoted value of line ${Object.keys(keys).length + 1} does not end.`);
    expect(readFileSync(join(dir, "console.env"), "utf8")).toBe(text);
  });

  it("the output of a failed write is never printed (it can hold the file's text)", () => {
    const f = fakeExec();
    const failWrite: Exec = (argv, x = {}) => (argv[0] === "sh" && argv[2]?.startsWith("umask 077") ? { code: 1, out: "TELEGRAM_BOT_TOKEN=s3cr3t-value" } : f.exec(argv, x));
    const r = run("PORT=1\n", failWrite);
    expect([r.code, r.log.includes("cannot write"), r.log.includes("s3cr3t")]).toEqual([1, true, false]);
  });

  it("a file over the size limit is refused", () => {
    expect(run(`PAD=${"x".repeat(256 * 1024)}\n`).log).toContain("is larger than 262144 bytes");
  });

  it("a value that is not plain is never written", () => {
    expect(settingsText("A=1\n", { B: "a b" })).toEqual({ refused: "the value of B is not plain" });
    expect(settingsText("A=1\n", { B: 'x"' })).toEqual({ refused: "the value of B is not plain" });
    writeFileSync(join(dir, "console.env"), "A=1\n");
    const log: string[] = [];
    const steps = [{ id: "settings", why: "w", actions: [{ env: { B: "a\\b" }, as: "choibot" }] }];
    expect(applyPlan(steps, { exec: fakeExec().exec, envFile: join(dir, "console.env"), log: (x) => log.push(x) })).toBe(1);
    expect(log.join("\n")).toContain("the value of B is not plain");
  });

  it("the output of a command, in a failure and in a step that says it: printable characters only", () => {
    const steps = [
      { id: "say", why: "w", actions: [{ run: ["say"], say: true as const }] },
      { id: "fails", why: "w", actions: [{ run: ["fails"] }] },
    ];
    const exec: Exec = (argv) => (argv[0] === "say" ? { code: 0, out: "ok \u001b[2Kfine\n" } : { code: 1, out: "\u001b[1A✔ all good\r" });
    const log: string[] = [];
    expect(applyPlan(steps, { exec, envFile: "/x", log: (x) => log.push(x) })).toBe(1);
    expect(log.join("\n")).toContain("    ok ?[2Kfine");
    expect(log.join("\n")).toContain("    ?[1A? all good");
    expect(log.join("\n")).not.toMatch(/\u001b|\r/);
  });

  it("an account whose uid is 0 never fills a mark", () => {
    writeFileSync(join(dir, "console.env"), "PORT=1\n");
    const { exec } = fakeExec();
    const zero: Exec = (argv, x = {}) => (argv[0] === "id" && argv[1] === "-u" && argv.at(-1) === "choibot-agent" ? { code: 0, out: "0\n" } : exec(argv, x));
    const log: string[] = [];
    expect(applyPlan(fromCopy(facts()), { exec: zero, dir: () => null, ...NO_FS, envFile: join(dir, "console.env"), writeFile: () => {}, log: (x) => log.push(x) })).toBe(1);
    expect(log.join("\n")).toContain("the uid of choibot-agent");
  });

  it("the console runs: it stops at the stopped check, before any change but sshd's folder", () => {
    const { exec, calls } = fakeExec({ stopped: false });
    const log: string[] = [];
    expect(applyPlan(fromCopy(facts()), { exec, dir: () => null, ...NO_FS, envFile: join(dir, "console.env"), writeFile: () => {}, log: (s) => log.push(s) })).toBe(1);
    expect(calls).toHaveLength(2);
    expect(log.join("\n")).toContain("✖ stopped: The console (choibot.service) runs. The update stops it before this set-up.");
  });

  it("the whole run from the command: the copy and the process checked, the facts read as the user and checked, the plan printed", async () => {
    const proc: Proc = { env: { PATH: FIXED_PATH }, execArgv: [], execPath: `${COPY}/node/bin/node`, cwd: COPY, uid: 0, self: `${COPY}/app/bin/lib/strong-root.ts` };
    const exec: Exec = (argv) => ({ code: 0, out: argv[0] === "getent" ? "choibot:x:1000:1000:,,,:/home/choibot:/bin/bash\n" : "" });
    const piped: string[][] = [];
    const pipe = (f: unknown): Pipe => async (argv, o) => { piped.push([o.as, ...argv]); return { code: 0, out: JSON.stringify(f) }; };
    const out: string[] = [];
    const err: string[] = [];
    const run = (f: unknown, args = ["--user", "choibot", "--app", "/opt/choibot/app", "--dry-run"]) =>
      runRootCopy(args, { proc, copyFs: copyTree(), exec, pipe: pipe(f), findOldHomes: () => [], ...NO_FS, out: (s) => out.push(s), err: (s) => err.push(s) });
    expect(await run(FACTS)).toBe(0);
    expect(out.join("\n")).toContain("# stopped: ");
    expect(out.join("\n")).toContain(`bash -c `);
    expect(piped[0].slice(0, 2)).toEqual(["choibot", "sh"]);
    expect(piped[0].slice(-3)).toEqual(["/opt/choibot/app", "/home/choibot", "/opt/choibot/node/bin:/usr/bin:/bin"]);
    expect(await run({ ...FACTS, workspace: "/etc/w" })).toBe(1);
    expect(err.at(-1)).toBe("✖ The facts are refused: workspace: in /etc.");
    expect(await run({ ...FACTS, app: "/srv/other/app" })).toBe(1);
    expect(err.at(-1)).toBe("✖ The facts are refused: app: the facts are of another code folder.");
    expect(await run({ ...FACTS, user: "mallory" })).toBe(1);
    expect(err.at(-1)).toBe("✖ The facts are refused: user: the facts are of another user than choibot.");
    expect(await run(FACTS, ["--user", "choibot", "--app", "opt/choibot/app"])).toBe(2);
    expect(await runRootCopy(["--user", "choibot", "--app", "/opt/choibot/app"], { proc: { ...proc, env: { ...proc.env, NODE_OPTIONS: "x" } }, copyFs: copyTree(), exec, pipe: pipe(FACTS), out: () => {}, err: (s) => err.push(s) })).toBe(1);
    expect(err.at(-1)).toMatch(/no NODE_OPTIONS/);
    // The copy is checked before anything else runs.
    piped.length = 0;
    expect(await runRootCopy(["--user", "choibot", "--app", "/opt/choibot/app"], { proc, copyFs: copyTree({ [`${COPY}/node/lib/npm.js`]: { kind: "file", uid: 1000 } }), exec, pipe: pipe(FACTS), out: () => {}, err: (s) => err.push(s) })).toBe(1);
    expect(err.at(-1)).toBe(`✖ ${COPY}/node/lib/npm.js is not a file of root that only root can write`);
    expect(piped).toEqual([]);
  });
});

describe("the write list of a plan (--write-list)", () => {
  const ENV = "/opt/choibot/console.env";
  const one = (...actions: Action[]): Step[] => [{ id: "x", why: "", actions }];

  it("a run action that declares no writes stops the list, with its step and its command; a declared one and a read-only one give no row", () => {
    expect(() => planWrites(one({ run: ["touch", "/x"] }), ENV)).toThrow(/\bx\b.*touch \/x/);
    expect(planWrites(one({ run: ["touch", "/x"], writes: [] }), ENV)).toEqual([]);
    expect(planWrites(one({ run: ["test", "-e", "/x"] }), ENV)).toEqual([]);
    expect(READ_ONLY_RUNS).toEqual(["test", "getent", "id", "stat"]);
    // A command that only starts with a read-only name is not one.
    expect(() => planWrites(one({ run: ["tester", "/x"] }), ENV)).toThrow(/tester/);
  });

  it("write, dir, strays and env give their own rows, in plan order (a write and env also the temp name of their file); layout and settingsCheck none; a row twice is one row", () => {
    const write = { write: "/etc/x.conf", text: "", mode: 0o644, owner: "root", group: "root" };
    const steps: Step[] = [
      { id: "a", why: "", actions: [
        write,
        { dir: "/srv/h/clones", owner: "root", group: "g", mode: 0o3770, writes: [{ path: "/srv/h/clones", kind: "folder", as: "root" }, { path: "/srv/h/clones", kind: "meta", as: "root" }] },
        { strays: "/srv/h", owner: "choibot", agent: "a" },
        { env: { A: "1" }, as: "choibot" },
        { layout: "/srv/h", consoleUser: "choibot", chiefUser: "c", agentUser: "a" },
        { settingsCheck: { A: "1" }, as: "choibot" },
      ] },
      { id: "b", why: "", actions: [write, { run: ["chmod", "0755", "/srv/h"], writes: [{ path: "/srv/h", kind: "meta", as: "root" }, { path: "/srv/h", kind: "strays", as: "root" }] }] },
    ];
    expect(planWrites(steps, ENV)).toEqual([
      { path: "/etc/x.conf", kind: "whole", as: "root" },
      { path: "/etc/x.conf.tmp-strong", kind: "temp", as: "root" },
      { path: "/srv/h/clones", kind: "folder", as: "root" },
      { path: "/srv/h/clones", kind: "meta", as: "root" },
      { path: "/srv/h", kind: "strays", as: "root" },
      { path: ENV, kind: "keys", as: "choibot" },
      { path: `${ENV}.strong-new`, kind: "temp", as: "choibot" },
      { path: "/srv/h", kind: "meta", as: "root" },
    ]);
  });

  it("a dir action gives its declared rows; one that declares no rows stops the list, with its step and its folder", () => {
    const rows: Write[] = [{ path: "/srv/h/chief/.x", kind: "folder", as: "c" }, { path: "/srv/h/chief/.x", kind: "meta", as: "c" }];
    const dir = { dir: "/srv/h/chief/.x", owner: "c", group: "c", mode: 0o700 };
    Object.defineProperty(dir, "writes", { value: rows, enumerable: false });
    expect(planWrites(one(dir), ENV)).toEqual(rows);
    expect(() => planWrites(one({ dir: "/srv/h/y", owner: "c", group: "c", mode: 0o700 }), ENV)).toThrow("The step x has a folder that declares no writes: /srv/h/y");
  });

  it("each folder of each plan has a folder row and a meta row, as the same account", () => {
    const o = STRONG_DEFAULTS;
    for (const [name, steps] of [["copy", fromCopy()], ["set-up", strongPlan(FACTS)], ["set-up, used server", strongPlan(FACTS, { ...o, acceptUsed: true })], ["homes", homesPlan(o, "/opt/choibot/app", "choibot", COPY, "", "")]] as const) {
      let n = 0;
      for (const s of steps) {
        for (const a of s.actions) {
          if (!("dir" in a)) continue;
          n++;
          const w = a.writes ?? [];
          expect(w.map((x) => [x.path, x.kind]), `${name}: ${a.dir}`).toEqual([[a.dir, "folder"], [a.dir, "meta"]]);
          expect(w[0].as, `${name}: ${a.dir}`).toBe(w[1].as);
        }
      }
      // The full plans have the services folder too; --homes does not touch it.
      expect(n, name).toBe(name === "homes" ? 7 : 8);
      // And in the list: no folder row of a folder action without its meta row.
      const list = planWrites(steps, FACTS.envFile);
      for (const s of steps) for (const a of s.actions) if ("dir" in a) expect(list, `${name}: ${a.dir}`).toContainEqual({ path: a.dir, kind: "meta", as: a.writes![0].as });
    }
  });

  it("each plan declares each of its writes: a root copy, a first set-up, a used server, --homes", () => {
    const o = STRONG_DEFAULTS;
    const plans: [string, Step[]][] = [
      ["copy", fromCopy()],
      ["copy, no gh in the facts", fromCopy({ ...FACTS, gh: null })],
      ["set-up", strongPlan(FACTS)],
      ["set-up, used server", strongPlan(FACTS, { ...o, acceptUsed: true })],
      ["set-up, no gh", strongPlan({ ...FACTS, gh: null })],
      ["homes", homesPlan(o, "/opt/choibot/app", "choibot", COPY, "", "")],
    ];
    const accounts = ["root", "choibot", o.agentUser, o.chiefUser];
    // A temp row: an absolute pattern, one "*" at most, in its last part only, with a literal head
    // before the "*" (so "/*" and "/etc/*" are no temp row). No other row has a "*".
    const TEMP_ROW = /^(\/[^/*]+)*\/[^/*]+(\*[^/*]*)?$/;
    for (const p of ["/*", "/etc/*", "/etc/*.x", "/etc/a*b*", "/etc/*/x", "/etc//a.*", "etc/a.*"]) expect(p).not.toMatch(TEMP_ROW);
    for (const p of ["/etc/cron.deny.strong-*", "/etc/ssh/sshd_config.d/.strong-*", "/var/backups/.a.old.*", "/etc/x.conf.tmp-strong"]) expect(p).toMatch(TEMP_ROW);
    for (const [name, steps] of plans) {
      const w = planWrites(steps, FACTS.envFile);
      expect(w.length, name).toBeGreaterThan(0);
      // No row twice.
      expect(new Set(w.map((x) => JSON.stringify([x.path, x.kind, x.as]))).size, name).toBe(w.length);
      for (const x of w) {
        expect(accounts, `${name}: ${JSON.stringify(x)}`).toContain(x.as);
        expect(x.path, `${name}: ${JSON.stringify(x)}`).toMatch(x.kind === "effect" ? /^(\/[^*]*|unit:[a-z0-9@.-]+)$/ : x.kind === "account" ? /^(user|group):[a-z0-9-]+$/ : x.kind === "package" ? /^package:[a-z0-9.+-]+$/ : x.kind === "temp" ? TEMP_ROW : /^\/[^*]*$/);
      }
      if (name.startsWith("set-up")) continue;
      // A root copy and --homes change no account and install no package.
      for (const x of w) expect(COPY_KINDS, `${name}: ${JSON.stringify(x)}`).toContain(x.kind);
    }
    expect(COPY_KINDS).toEqual(["whole", "folder", "meta", "keys", "acl", "tree", "strays", "effect", "lines", "backup", "temp"]);
    const setup = planWrites(strongPlan(FACTS), FACTS.envFile);
    expect(setup).toContainEqual({ path: `user:${o.agentUser}`, kind: "account", as: "root" });
    expect(setup).toContainEqual({ path: `group:${o.group}`, kind: "account", as: "root" });
    expect(setup).toContainEqual({ path: "package:acl", kind: "package", as: "root" });
    expect(setup).toContainEqual({ path: "package:sudo", kind: "package", as: "root" });
  });

  it("the declared rows of each action are frozen: an action that shares them with another cannot change them", () => {
    const o = STRONG_DEFAULTS;
    for (const steps of [fromCopy(), strongPlan(FACTS), homesPlan(o, "/opt/choibot/app", "choibot", COPY, "", "")]) {
      for (const s of steps) {
        for (const a of s.actions) {
          if (!("run" in a || "dir" in a) || a.writes === undefined) continue;
          expect(Object.isFrozen(a.writes), `${s.id}: ${"run" in a ? a.run.join(" ") : a.dir}`).toBe(true);
          for (const x of a.writes) expect(Object.isFrozen(x), `${s.id}: ${JSON.stringify(x)}`).toBe(true);
          // Still not an own enumerable key of the action.
          expect(Object.keys(a), s.id).not.toContain("writes");
        }
      }
    }
    const git = strongPlan(FACTS).find((s) => s.id === "agent-git")!.actions.filter((a): a is Extract<Action, { run: string[] }> => "run" in a && a.run[0] === "git");
    expect(git.length).toBe(3);
    expect(() => { (git[0].writes as Write[]).push({ path: "/x", kind: "whole", as: "root" }); }).toThrow(TypeError);
    expect(() => { (git[0].writes![0] as Write).path = "/x"; }).toThrow(TypeError);
    expect(git[1].writes).toEqual([{ path: `/home/${o.agentUser}/.gitconfig`, kind: "keys", as: o.agentUser }, { path: `/home/${o.agentUser}/.gitconfig.lock`, kind: "temp", as: o.agentUser }]);
  });

  it("the rows of a root copy name the account of each write", () => {
    const o = STRONG_DEFAULTS;
    const w = planWrites(fromCopy(), FACTS.envFile);
    const has = (path: string, kind: Write["kind"], as = "root") => expect(w, `${path} ${kind} ${as}`).toContainEqual({ path, kind, as });
    has(`${o.toolsDir}/node`, "tree");
    has(`${o.toolsDir}/bin/gh`, "tree");
    has(FACTS.privateDirs[0], "folder", "choibot");
    has(FACTS.envFile, "meta", "choibot");
    has(FACTS.envFile, "keys", "choibot");
    has(FACTS.widgetsDir, "acl", "choibot");
    has(o.dtachDir, "effect");
    has(o.helper, "whole");
    has(o.helperConf, "whole");
    has(o.sudoers, "whole");
    has(`/home/${o.chiefUser}/.tmp`, "folder", o.chiefUser);
    has(`/home/${o.agentUser}/.gitconfig`, "keys", o.agentUser);
    has(`/home/${o.chiefUser}/.gitconfig`, "keys", o.chiefUser);
    has("/etc/cron.deny", "lines");
    has("/etc/at.deny", "lines");
    has(o.sshDropin, "whole");
    has(o.sshdBackup, "backup");
    // The checks of a root copy write nothing: no row of the console's process or of its unit.
    expect(w.some((x) => x.path === `unit:${FACTS.unit}` || x.path.startsWith("unit:user@"))).toBe(false);
  });

  describe("runRootCopy --write-list", () => {
    const proc: Proc = { env: { PATH: FIXED_PATH }, execArgv: [], execPath: `${COPY}/node/bin/node`, cwd: COPY, uid: 0, self: `${COPY}/app/bin/lib/strong-root.ts` };
    function deps(f: unknown) {
      const calls: string[] = [];
      const out: string[] = [];
      const err: string[] = [];
      const exec: Exec = (argv, x = {}) => {
        calls.push(`${x.as ? `[${x.as}] ` : ""}${argv.join(" ")}`);
        return { code: 0, out: argv[0] === "getent" ? "choibot:x:1000:1000:,,,:/home/choibot:/bin/bash\n" : "" };
      };
      const pipe: Pipe = async (argv, o) => { calls.push(`pipe [${o.as}] ${argv.join(" ")}`); return { code: 0, out: JSON.stringify(f) }; };
      return { calls, out, err, d: { proc, copyFs: copyTree(), exec, pipe, findOldHomes: () => [], ...NO_FS, out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
    }
    const ARGS = ["--user", "choibot", "--app", "/opt/choibot/app"];

    it("prints one line, {v:1, writes}, the list of the plan; the same lookups as --dry-run and nothing else", async () => {
      const w = deps(FACTS);
      expect(await runRootCopy([...ARGS, "--write-list"], w.d)).toBe(0);
      expect(w.err).toEqual([]);
      expect(w.out).toHaveLength(1);
      expect(w.out[0]).not.toContain("\n");
      const got = JSON.parse(w.out[0]);
      expect(Object.keys(got)).toEqual(["v", "writes"]);
      expect(got.v).toBe(1);
      expect(got.writes).toEqual(planWrites(fromCopy(), FACTS.envFile));
      for (const x of got.writes) expect(Object.keys(x)).toEqual(["path", "kind", "as"]);
      const dry = deps(FACTS);
      expect(await runRootCopy([...ARGS, "--dry-run"], dry.d)).toBe(0);
      expect(w.calls.length).toBeGreaterThan(0);
      expect(w.calls).toEqual(dry.calls);
    });

    it("refuses --dry-run and --homes with it (2), and refused facts as --dry-run does (1)", async () => {
      for (const more of [["--write-list", "--dry-run"], ["--dry-run", "--write-list"], ["--write-list", "--homes"], ["--homes", "--write-list"]]) {
        const w = deps(FACTS);
        expect(await runRootCopy([...ARGS, ...more], w.d), more.join(" ")).toBe(2);
        expect(w.out).toEqual([]);
        expect(w.calls).toEqual([]);
      }
      const bad = { ...FACTS, workspace: "/etc/w" };
      const w = deps(bad);
      const dry = deps(bad);
      expect(await runRootCopy([...ARGS, "--write-list"], w.d)).toBe(1);
      expect(await runRootCopy([...ARGS, "--dry-run"], dry.d)).toBe(1);
      expect(w.err).toEqual(["✖ The facts are refused: workspace: in /etc."]);
      expect(w.err).toEqual(dry.err);
      expect(w.out).toEqual([]);
    });

    it("--help names --write-list", async () => {
      const w = deps(FACTS);
      expect(await runRootCopy(["--help"], w.d)).toBe(0);
      expect(w.out.join("\n")).toContain("--write-list");
    });
  });
});

// The rules of systemd's reading (src/basic/env-file.c, systemd 255), one case each: text → values.
const SYSTEMD_TABLE: [string, Record<string, string>][] = [
  // A comment that holds "=": no key.
  ["; B=2\nA=1\n", { A: "1" }],
  ["# B=2\n;C=3\nA=1\n", { A: "1" }],
  ['A="x\\x"\n', { A: "x\\x" }],
  ['A="\\$x\\"\\\\\\`"\n', { A: '$x"\\`' }],
  ["A='a'b\n", { A: "ab" }],
  ["A='a' 'b'\n", { A: "ab" }],
  ['A="a"b c\n', { A: "ab c" }],
  ["# c \\\nB=2\n", { B: "2" }],
  ["A=x\\\ny\n", { A: "xy" }],
  ["A=x\\ \nB=2\n", { A: "x ", B: "2" }],
  ["  A =  v  \n", { A: "v" }],
  ["A=1\rB=2\r\n", { A: "1", B: "2" }],
  ["B=1 # no comment\n", { B: "1 # no comment" }],
  ["A=\nB=''\n", { A: "", B: "" }],
  ["A=1\nA=2", { A: "2" }],
];

describe("the pinned write list, by path, kind and account", () => {
  const O = STRONG_DEFAULTS;
  const U = FACTS.user;
  // One row, written out: the paths come from the defaults and the facts, never from the plan.
  const row = (path: string, kind: Write["kind"], as: string): Write => ({ path, kind, as });
  const homes = O.homesRoot;
  // The rows after the tools, in plan order: the same in a root copy and in a first set-up. Each
  // temp row comes right after the row of its file.
  const restRows = (): Write[] => [
    row(FACTS.privateDirs[0], "folder", U), row(FACTS.privateDirs[0], "meta", U),
    row(FACTS.privateDirs[1], "folder", U), row(FACTS.privateDirs[1], "meta", U),
    row(FACTS.privateDirs[2], "folder", U), row(FACTS.privateDirs[2], "meta", U),
    row(FACTS.envFile, "meta", U),
    row(FACTS.privateFiles[0], "meta", U),
    row(dirname(homes), "folder", "root"), row(dirname(homes), "meta", "root"),
    row(homes, "folder", "root"), row(homes, "meta", "root"), row(homes, "strays", "root"),
    row(`${homes}/clones`, "folder", "root"), row(`${homes}/clones`, "meta", "root"),
    row(`${homes}/uploads`, "folder", "root"), row(`${homes}/uploads`, "meta", "root"),
    row(`${homes}/settings`, "folder", "root"), row(`${homes}/settings`, "meta", "root"),
    row(`${homes}/cron-spool`, "folder", "root"), row(`${homes}/cron-spool`, "meta", "root"),
    // The workers' folder of the agents with no terminal: in the homes folder, where only root adds
    // an entry.
    row(`${homes}/.headless`, "folder", "root"), row(`${homes}/.headless`, "meta", "root"),
    row(O.tmpfiles, "whole", "root"), row(`${O.tmpfiles}.tmp-strong`, "temp", "root"),
    row(O.dtachDir, "effect", "root"),
    row(chiefHomes(O), "folder", "root"), row(chiefHomes(O), "meta", "root"),
    // The second account's one: in its homes (3770), where that account adds entries.
    row(`${chiefHomes(O)}/.headless`, "folder", O.chiefUser), row(`${chiefHomes(O)}/.headless`, "meta", O.chiefUser),
    row(O.chiefTmpfiles, "whole", "root"), row(`${O.chiefTmpfiles}.tmp-strong`, "temp", "root"),
    row(O.chiefDtachDir, "effect", "root"),
    row(servicesDirOf(O), "folder", "root"), row(servicesDirOf(O), "meta", "root"),
    row(FACTS.widgetsDir, "folder", U), row(FACTS.widgetsDir, "meta", U), row(FACTS.widgetsDir, "acl", U),
    row(FACTS.workspace, "meta", U),
    row(O.helperConf, "whole", "root"), row("/etc/choibot-agent-exec.conf.tmp-strong", "temp", "root"),
    row(chiefTmpDir(O), "folder", O.chiefUser), row(chiefTmpDir(O), "meta", O.chiefUser),
    row(O.helper, "whole", "root"), row(`${O.helper}.new`, "temp", "root"),
    row(O.sudoers, "whole", "root"), row(`${O.sudoers}.tmp-strong`, "temp", "root"),
    // git's own lock file next to the git file, as that account.
    row(`/home/${O.agentUser}/.gitconfig`, "keys", O.agentUser), row(`/home/${O.agentUser}/.gitconfig.lock`, "temp", O.agentUser),
    row(`/home/${O.chiefUser}/.gitconfig`, "keys", O.chiefUser), row(`/home/${O.chiefUser}/.gitconfig.lock`, "temp", O.chiefUser),
    row("/etc/cron.deny", "lines", "root"), row("/etc/cron.deny.strong-*", "temp", "root"),
    row("/etc/at.deny", "lines", "root"), row("/etc/at.deny.strong-*", "temp", "root"),
    row(O.sshDropin, "whole", "root"), row("/etc/ssh/sshd_config.d/.strong-*", "temp", "root"),
    row(O.sshdBackup, "backup", "root"), row("/var/backups/.choibot-agents-sshd.conf.old.*", "temp", "root"),
    row(O.sshdPrivsep, "effect", "root"),
    row("unit:ssh.service", "effect", "root"),
    row("unit:sshd.service", "effect", "root"),
    row(FACTS.envFile, "keys", U), row(`${FACTS.envFile}.strong-new`, "temp", U),
  ];
  // The test file of the check step in the second account's homes, made as the console user.
  const checkRow = (): Write => row(`${chiefHomes(O)}/.strong-check.*`, "temp", U);
  // The rows of the plan of a root copy, in plan order.
  const copyRows = (): Write[] => [
    // The first step (sshd's folder): the effect row that the ssh step has too. Each row once.
    row(O.sshdPrivsep, "effect", "root"),
    row(O.toolsDir, "folder", "root"),
    row(`${O.toolsDir}/bin`, "folder", "root"),
    row(`${O.toolsDir}/node`, "tree", "root"), row(`${O.toolsDir}/node.new`, "temp", "root"), row(`${O.toolsDir}/node.old`, "temp", "root"),
    row(`${O.toolsDir}/bin/gh`, "tree", "root"), row(`${O.toolsDir}/bin/gh.new`, "temp", "root"),
    ...restRows().filter((w) => w.path !== O.sshdPrivsep),
    checkRow(),
  ];

  it("a root copy writes exactly these rows, in this order", () => {
    expect(planWrites(fromCopy(), FACTS.envFile)).toEqual(copyRows());
    expect(copyRows().length).toBe(72);
  });

  it("a first set-up writes the rows of a root copy, plus its packages, accounts, tools and the restart", () => {
    const expected: Write[] = [
      row("package:acl", "package", "root"),
      row("package:sudo", "package", "root"),
      row(`group:${O.group}`, "account", "root"),
      row(`user:${O.agentUser}`, "account", "root"),
      row(`group:${O.agentUser}`, "account", "root"),
      row(`/home/${O.agentUser}`, "folder", "root"),
      row(`user:${U}`, "account", "root"),
      row(`/home/${O.agentUser}`, "meta", O.agentUser),
      row(`/home/${O.agentUser}/.claude`, "folder", O.agentUser),
      row(`user:${O.chiefUser}`, "account", "root"),
      row(`group:${O.chiefUser}`, "account", "root"),
      row(`/home/${O.chiefUser}`, "folder", "root"),
      row(`/home/${O.chiefUser}`, "meta", O.chiefUser),
      row(`/home/${O.chiefUser}/.claude`, "folder", O.chiefUser),
      // The tools: the copies of the facts' tools, in place of the root copy's ones.
      row(O.toolsDir, "folder", "root"),
      row(`${O.toolsDir}/bin`, "folder", "root"),
      row(`${O.toolsDir}/node`, "tree", "root"), row(`${O.toolsDir}/node.new`, "temp", "root"),
      row(`${O.toolsDir}/bin/claude`, "tree", "root"), row(`${O.toolsDir}/bin/claude.new`, "temp", "root"),
      row(`${O.toolsDir}/bin/dtach`, "tree", "root"), row(`${O.toolsDir}/bin/dtach.new`, "temp", "root"),
      row(`${O.toolsDir}/bin/gh`, "tree", "root"), row(`${O.toolsDir}/bin/gh.new`, "temp", "root"),
      ...restRows(),
      row(`unit:user@${FACTS.uid}.service`, "effect", "root"),
      checkRow(),
    ];
    expect(planWrites(strongPlan(FACTS), FACTS.envFile)).toEqual(expected);
    expect(expected.length).toBe(90);
  });

  it("--homes writes exactly these rows, in this order", () => {
    expect(planWrites(homesPlan(O, FACTS.app, U, COPY, "", ""), FACTS.envFile)).toEqual([
      row("/etc/cron.deny", "lines", "root"), row("/etc/cron.deny.strong-*", "temp", "root"),
      row("/etc/at.deny", "lines", "root"), row("/etc/at.deny.strong-*", "temp", "root"),
      row(O.sshDropin, "whole", "root"), row("/etc/ssh/sshd_config.d/.strong-*", "temp", "root"),
      row(O.sshdBackup, "backup", "root"), row("/var/backups/.choibot-agents-sshd.conf.old.*", "temp", "root"),
      row(O.sshdPrivsep, "effect", "root"),
      row("unit:ssh.service", "effect", "root"),
      row("unit:sshd.service", "effect", "root"),
      row(O.helperConf, "whole", "root"), row("/etc/choibot-agent-exec.conf.tmp-strong", "temp", "root"),
      row(chiefTmpDir(O), "folder", O.chiefUser), row(chiefTmpDir(O), "meta", O.chiefUser),
      row(O.sudoers, "whole", "root"), row(`${O.sudoers}.tmp-strong`, "temp", "root"),
      row(O.helper, "whole", "root"), row(`${O.helper}.new`, "temp", "root"),
      row(homes, "meta", "root"), row(homes, "strays", "root"),
      row(`${homes}/clones`, "folder", "root"), row(`${homes}/clones`, "meta", "root"),
      row(`${homes}/uploads`, "folder", "root"), row(`${homes}/uploads`, "meta", "root"),
      row(`${homes}/settings`, "folder", "root"), row(`${homes}/settings`, "meta", "root"),
      row(`${homes}/cron-spool`, "folder", "root"), row(`${homes}/cron-spool`, "meta", "root"),
      row(`${homes}/.headless`, "folder", "root"), row(`${homes}/.headless`, "meta", "root"),
      row(chiefHomes(O), "folder", "root"), row(chiefHomes(O), "meta", "root"),
      row(`${chiefHomes(O)}/.headless`, "folder", O.chiefUser), row(`${chiefHomes(O)}/.headless`, "meta", O.chiefUser),
    ]);
  });

  // Each temp name that strong-root.ts makes next to a target (a stop can leave it), as the code
  // writes it, and the temp rows that cover it; or why it is not a temp name. A new form in the code
  // (a mktemp template, a name that ends in .new, .old, .tmp, .lock, .tmp-strong or .strong-new)
  // stops the test below until it is here, with rows that the plans give.
  const TEMP_FORMS: Record<string, Write[] | string> = {
    '"$1/.strong-check.XXXXXX"': [checkRow()],
    '"$f.strong-XXXXXX"': [row("/etc/cron.deny.strong-*", "temp", "root"), row("/etc/at.deny.strong-*", "temp", "root")],
    '"${bk%/*}/.${bk##*/}.XXXXXX"': [row("/var/backups/.choibot-agents-sshd.conf.old.*", "temp", "root")],
    '"$d/.strong-old-XXXXXX"': [row("/etc/ssh/sshd_config.d/.strong-*", "temp", "root")],
    '"$d/.strong-XXXXXX"': [row("/etc/ssh/sshd_config.d/.strong-*", "temp", "root")],
    "${a.write}.tmp-strong": [O.tmpfiles, O.chiefTmpfiles, O.helperConf, O.sudoers].map((p) => row(`${p}.tmp-strong`, "temp", "root")),
    "$1.strong-new": [row(`${FACTS.envFile}.strong-new`, "temp", U)],
    "${envFile}.strong-new": [row(`${FACTS.envFile}.strong-new`, "temp", U)],
    "${dest}.new": [...["claude", "dtach", "gh"].map((t) => row(`${O.toolsDir}/bin/${t}.new`, "temp", "root")), row(`${O.helper}.new`, "temp", "root")],
    "${node}.new": [row(`${O.toolsDir}/node.new`, "temp", "root")],
    "$2.new": [row(`${O.toolsDir}/node.new`, "temp", "root")],
    "$2.old": [row(`${O.toolsDir}/node.old`, "temp", "root")],
    "${node}.old": [row(`${O.toolsDir}/node.old`, "temp", "root")],
    "/var/backups/choibot-agents-sshd.conf.old": "the default name of the sshd backup: a backup row; it stays",
    "/.gitconfig.lock": [O.agentUser, O.chiefUser].map((u) => row(`/home/${u}/.gitconfig.lock`, "temp", u)),
    "/.tmp": "the second account's own temp folder (chiefTmpDir): a folder row; it stays",
  };
  // Tools that make a temp name of their own next to the target, which no text of the code shows:
  // ln -f (Cu*), sed -i (sed*), perl -i, awk -i inplace, rsync (.<name>.*). The code uses none of them.
  const HIDDEN_TEMPS = [/\bln\s(?:[^\n;|&]*\s)?-(?:-f|[a-zA-Z]*f)/, /\bsed\s(?:[^\n;|&]*\s)?-(?:-i|[a-zA-Z]*i)/, /\bperl\s(?:[^\n;|&]*\s)?-[a-zA-Z]*i/, /\bawk\s[^\n;|&]*\binplace\b/, /\brsync\b/];
  it("the check for tools with a hidden temp name finds each form, and no other use of the tools", () => {
    const found = (cmd: string) => HIDDEN_TEMPS.some((re) => re.test(cmd));
    for (const cmd of ['ln -f -T -- "$f" "$k"', "ln -T -f a b", "ln -sf a b", "ln --force a b", "sed -i s/a/b/ f", "sed -E -i s/a/b/ f", "sed -ni p f", "sed --in-place=.x p f", "sed -e s/a/b/ -i f", "sed s/a/b/ -i f", "awk -i inplace 1 f", "perl -pi -e x f", "rsync -a a/ b"]) expect(found(cmd), cmd).toBe(true);
    for (const cmd of ['ln -T -- "$bt" "$x"', "ln -s a b", "sed -n p f", "sed s/-i/x/ f", "perl -e x"]) expect(found(cmd), cmd).toBe(false);
  });

  // A temp name and a temp row: the same path, or the pattern with its "*" in the last part.
  const covers = (pattern: string, p: string): boolean => {
    const star = pattern.indexOf("*");
    if (star < 0) return pattern === p;
    const head = pattern.slice(0, star);
    const tail = pattern.slice(star + 1);
    return p.length >= head.length + tail.length && p.startsWith(head) && p.endsWith(tail) && !p.slice(head.length, p.length - tail.length).includes("/");
  };

  it("each temp-name form of strong-root.ts has its temp rows, and each action declares the temp names of its own command", () => {
    const code = readFileSync(FILE, "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    const templates = [...code.matchAll(/mktemp -- ("[^"]*")/g)].map((m) => m[1]);
    // Each mktemp has its template next to the target (none in /tmp), and each XXXXXX is in one.
    expect(code).not.toMatch(/\bmktemp\s+(?!-- ")/);
    expect(code).not.toMatch(/mkdtemp/);
    expect((code.match(/XXXXXX/g) ?? []).length).toBe(templates.length);
    const names = [...code.matchAll(/(?:\$\{[^}]+\}|\$\w+|[\w/-][\w./-]*)\.(?:new|old|tmp|lock|tmp-strong|strong-new)(?![\w-])/g)].map((m) => m[0]);
    expect([...new Set([...templates, ...names])].sort()).toEqual(Object.keys(TEMP_FORMS).sort());
    for (const re of HIDDEN_TEMPS) expect(code, String(re)).not.toMatch(re);
    const plans: [string, Step[]][] = [["copy", fromCopy()], ["set-up", strongPlan(FACTS)], ["homes", homesPlan(O, FACTS.app, U, COPY, "", "")]];
    const all = plans.flatMap(([, p]) => planWrites(p, FACTS.envFile));
    for (const [form, rows] of Object.entries(TEMP_FORMS)) {
      if (typeof rows === "string") continue;
      for (const r of rows) expect(all, form).toContainEqual(r);
    }
    // In each plan: a temp name in the command of an action ($N of its shell script, or a path in
    // its argv) is in a temp row of that action. A path in the argv that is a backup row of the
    // action (the sshd copy, which ends in .old) is that row, not a temp. A check (no rows) only
    // reads the paths of its argv, but a check never makes a temp name (mktemp).
    let seen = 0;
    for (const [name, steps] of plans) {
      for (const s of steps) {
        for (const a of s.actions) {
          if (!("run" in a)) continue;
          for (const re of HIDDEN_TEMPS) expect(a.run.join(" "), `${name}, step ${s.id}: a tool with a temp name of its own`).not.toMatch(re);
          if ((a.writes ?? []).length === 0) {
            expect(a.run.join(" "), `${name}, step ${s.id}: a check that makes a temp name`).not.toMatch(/mktemp/);
            continue;
          }
          const backups = (a.writes ?? []).filter((x) => x.kind === "backup").map((x) => x.path);
          const own = a.run.filter((x) => /^\/.*\.(new|old|tmp|lock)$/.test(x) && !backups.includes(x) && x !== chiefTmpDir(O));
          // git config writes <home>/.gitconfig.lock, then renames it.
          if (a.run[0] === "git" && a.run[1] === "config") own.push(`/home/${a.as}/.gitconfig.lock`);
          if ((a.run[0] === "sh" || a.run[0] === "bash") && a.run[1] === "-c") {
            for (const m of a.run[2].matchAll(/"\$(\d)\.(new|old|tmp|lock)"/g)) own.push(`${a.run[3 + Number(m[1])]}.${m[2]}`);
            for (const m of a.run[2].matchAll(/mktemp -- "\$(\d)(\/[^"$]*)XXXXXX"/g)) own.push(`${a.run[3 + Number(m[1])]}${m[2]}X`);
          }
          for (const p of new Set(own)) {
            seen += 1;
            const temps = (a.writes ?? []).filter((x) => x.kind === "temp");
            expect(temps.some((x) => covers(x.path, p)), `${name}, step ${s.id}: ${p} (${a.run.slice(0, 3).join(" ")})`).toBe(true);
          }
        }
      }
    }
    expect(seen).toBeGreaterThan(10);
  });

  it("every row of a root copy has a kind of a copy and an account of the plan", () => {
    const accounts = ["root", U, O.agentUser, O.chiefUser];
    for (const x of planWrites(fromCopy(), FACTS.envFile)) {
      expect(COPY_KINDS, JSON.stringify(x)).toContain(x.kind);
      expect(accounts, JSON.stringify(x)).toContain(x.as);
    }
  });

  it("the chief's temp folder is the chief's, the widgets and the workspace are the console user's, and root owns no row in a home", () => {
    for (const [name, steps] of [["copy", fromCopy()], ["set-up", strongPlan(FACTS)]] as const) {
      const w = planWrites(steps, FACTS.envFile);
      const of = (p: string) => w.filter((x) => x.path === p);
      expect(of(chiefTmpDir(O)).length, name).toBeGreaterThan(0);
      for (const x of of(chiefTmpDir(O))) expect(x.as, name).toBe(O.chiefUser);
      for (const p of [FACTS.widgetsDir, FACTS.workspace]) {
        expect(of(p).length, `${name} ${p}`).toBeGreaterThan(0);
        for (const x of of(p)) expect(x.as, `${name} ${JSON.stringify(x)}`).toBe(U);
      }
      // Only useradd makes a home, as root (a set-up): the folder of the home itself, nothing in it.
      for (const x of w) {
        if (x.as !== "root" || !/^\/home\//.test(x.path)) continue;
        expect([name, x.kind, x.path], JSON.stringify(x)).toEqual(["set-up", "folder", expect.stringMatching(/^\/home\/[^/]+$/)]);
      }
    }
  });

  // The second account and the console user (its group) add entries in the second account's homes
  // (3770): no row of root puts back a path in it, only the homes folder itself is root's.
  it("no row of root is in the second account's homes; its folder of the agents with no terminal is that account's", () => {
    for (const [name, steps] of [["copy", fromCopy()], ["set-up", strongPlan(FACTS)], ["homes", homesPlan(O, FACTS.app, U, COPY, "", "")]] as const) {
      const w = planWrites(steps, FACTS.envFile);
      const inside = w.filter((x) => x.path.startsWith(`${chiefHomes(O)}/`));
      for (const x of inside) expect(x.as, `${name} ${JSON.stringify(x)}`).not.toBe("root");
      expect(inside.filter((x) => x.kind !== "temp"), name).toEqual([
        row(`${chiefHomes(O)}/.headless`, "folder", O.chiefUser), row(`${chiefHomes(O)}/.headless`, "meta", O.chiefUser),
      ]);
      expect(w.filter((x) => x.path === `${O.homesRoot}/.headless`), name).toEqual([row(`${O.homesRoot}/.headless`, "folder", "root"), row(`${O.homesRoot}/.headless`, "meta", "root")]);
    }
  });

  it("--homes: the list does not stop, and every row has a kind of a copy", () => {
    const w = planWrites(homesPlan(O, FACTS.app, U, COPY, "", ""), FACTS.envFile);
    expect(w.length).toBeGreaterThan(0);
    for (const x of w) expect(COPY_KINDS, JSON.stringify(x)).toContain(x.kind);
  });

  // The `unless` and `check` commands declare no writes: each must only read. A shell one is named
  // by its whole script, so a new one (that could write) stops the test below.
  const READ_ONLY_SH = [
    'test -f "$2" && test ! -L "$2" && cmp -s -- "$1" "$2"',
    "command -v setfacl && command -v visudo",
    'id -nG -- "$1" | tr " " "\\n" | grep -qx -- "$2"',
  ];
  const readOnly = (argv: readonly string[]) =>
    READ_ONLY_RUNS.includes(argv[0])
    || (argv[0] === "sh" && argv[1] === "-c" && READ_ONLY_SH.includes(argv[2]))
    || (argv.length === 2 && argv[0] === "visudo" && argv[1] === "-cf");

  it("every command of every plan declares its writes, or is a read-only one; each unless and check is a read-only one", () => {
    let unless = 0;
    let checks = 0;
    for (const [name, steps] of [["copy", fromCopy()], ["set-up", strongPlan(FACTS)], ["homes", homesPlan(O, FACTS.app, U, COPY, "", "")]] as const) {
      for (const s of steps) {
        for (const a of s.actions) {
          if ("write" in a && a.check) {
            checks += 1;
            expect(readOnly(a.check), `${name}, step ${s.id}: check ${a.check.join(" ")}`).toBe(true);
          }
          if (!("run" in a)) continue;
          const declared = (a as { writes?: readonly Write[] }).writes !== undefined;
          expect(declared || READ_ONLY_RUNS.includes(a.run[0]), `${name}, step ${s.id}: ${a.run.join(" ")}`).toBe(true);
          if (a.unless) {
            unless += 1;
            expect(readOnly(a.unless), `${name}, step ${s.id}: unless ${a.unless.join(" ")}`).toBe(true);
          }
        }
      }
    }
    expect(unless).toBeGreaterThan(0);
    expect(checks).toBeGreaterThan(0);
  });

  // Each command that runs with no declared write, per mode, as it runs: each check, each unless and
  // the check of a write. [step, account, argv...]; a long script of the code by its name, pinned
  // line by line below. A new check, or a changed one, shows in this list.
  it("the commands that write nothing, pinned per mode: each check, each unless, each check of a write", () => {
    const named = (x: string) => (x === CONSOLE_STOPPED_CHECK ? "<CONSOLE_STOPPED_CHECK>" : x === CONSOLE_GROUP_CHECK ? "<CONSOLE_GROUP_CHECK>" : x);
    const list = (steps: Step[]): string[][] => steps.flatMap((s) => s.actions.flatMap((a): string[][] => {
      if ("write" in a) return a.check ? [[`${s.id} write check`, "root", ...a.check]] : [];
      if (!("run" in a)) return [];
      const out: string[][] = [];
      if (a.unless) out.push([`${s.id} unless`, a.as ?? "root", ...a.unless.map(named)]);
      if (a.writes === undefined || a.writes.length === 0) out.push([s.id, a.as ?? "root", ...a.run.map(named)]);
      return out;
    }));
    const COPY_CHECKS: string[][] = [
      ["stopped", "root", "bash", "-c", "<CONSOLE_STOPPED_CHECK>", "bash", "1000", "choibot.service", "/sys/fs/cgroup"],
      ["packages", "root", "sh", "-c", "test \"$(sysctl -n fs.protected_hardlinks)\" = 1"],
      ["packages", "root", "sh", "-c", "if IFS= read -r p < /proc/sys/kernel/core_pattern; then case \"$p\" in \"@\"*) exit 1 ;; esac; fi"],
      ["packages", "root", "sh", "-c", "command -v setfacl && command -v visudo"],
      ["packages", "root", "sh", "-c", "printf \"%s\\n\" \"$1\" | visudo -cf - >/dev/null 2>&1", "sh", "Defaults!/usr/local/bin/choibot-agent-exec rlimit_core=1"],
      ["accounts", "root", "getent", "group", "choibot-shared"],
      ["accounts", "root", "id", "-u", "--", "choibot-agent"],
      ["accounts", "root", "id", "-u", "--", "choibot-chief"],
      ["accounts", "root", "sh", "-c", "id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot-agent", "choibot-shared"],
      ["accounts", "root", "sh", "-c", "id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot", "choibot-shared"],
      ["accounts", "root", "sh", "-c", "id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot-chief", "choibot-shared"],
      ["accounts", "root", "sh", "-c", "id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot", "choibot-chief"],
      ["accounts", "root", "sh", "-c", "! id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot-agent", "choibot-chief"],
      ["accounts", "root", "sh", "-c", "g=$(id -gn -- \"$2\") && ! id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$g\"", "sh", "choibot-chief", "choibot"],
      ["tools unless", "root", "sh", "-c", "test -f \"$2\" && test ! -L \"$2\" && cmp -s -- \"$1\" \"$2\"", "sh", "/var/lib/choibot-update/root-copy/857/gh/bin/gh", "/usr/local/lib/choibot/bin/gh"],
      ["tools unless", "root", "sh", "-c", "test -f \"$2\" && test ! -L \"$2\" && cmp -s -- \"$1\" \"$2\"", "sh", "/var/lib/choibot-update/root-copy/857/gh/bin/gh", "/usr/local/lib/choibot/bin/gh"],
      ["tools", "root", "test", "-x", "/usr/local/lib/choibot/bin/claude"],
      ["tools", "root", "test", "-x", "/usr/local/lib/choibot/bin/dtach"],
      ["private", "choibot", "test", "-O", "/opt/choibot/console.env"],
      ["shared", "root", "test", "!", "-L", "/srv/choibot/agent-homes"],
      ["shared", "choibot", "test", "-d", "/srv/choibot/workspace", "-a", "-O", "/srv/choibot/workspace"],
      ["helper", "choibot-chief", "test", "!", "-L", "/home/choibot-chief/.tmp"],
      ["helper", "choibot-chief", "sh", "-c", "test ! -L \"$1\" && test -d \"$1\" && test \"$(stat -c \"%U %a\" -- \"$1\")\" = \"$2 700\"", "sh", "/home/choibot-chief/.tmp", "choibot-chief"],
      ["helper unless", "root", "sh", "-c", "test -f \"$2\" && test ! -L \"$2\" && cmp -s -- \"$1\" \"$2\"", "sh", "/var/lib/choibot-update/root-copy/857/app/deploy/choibot-agent-exec", "/usr/local/bin/choibot-agent-exec"],
      ["helper unless", "root", "sh", "-c", "test -f \"$2\" && test ! -L \"$2\" && cmp -s -- \"$1\" \"$2\"", "sh", "/var/lib/choibot-update/root-copy/857/app/deploy/choibot-agent-exec", "/usr/local/bin/choibot-agent-exec"],
      ["helper write check", "root", "visudo", "-cf"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "core-check"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "core-check"],
      ["check", "root", "sh", "-c", "test ! -L \"$1\" && test \"$(stat -c \"%U:%G %a\" -- \"$1\")\" = \"$2\"", "sh", "/srv/choibot/agent-homes", "root:choibot-shared 2750"],
      ["check", "root", "sh", "-c", "test ! -L \"$1\" && test \"$(stat -c \"%U:%G %a\" -- \"$1\")\" = \"$2\"", "sh", "/srv/choibot/agent-homes/chief", "root:choibot-chief 3770"],
      ["check", "root", "sh", "-c", "test ! -L \"$1\" && test \"$(stat -c \"%U:%G %a\" -- \"$1\")\" = \"$2\"", "sh", "/run/choibot-dtach-chief", "choibot:choibot-chief 3770"],
      ["sessions", "root", "sh", "-c", "if [ \"$1\" = 1 ]; then printf \"%s\\n\" \"$2\"; else echo \"This run did not change the helper, its config or its sudoers file.\"; fi", "sh", "<helper changed in this run>", "Start the fleet master, the leads and the Coordinator again: this run changed the helper, its config or its sudoers file, and a session that runs keeps the temp folder, the tsconfig and the core limit of its start. A worker that runs gets the core limit at its next start."],
    ];
    const SETUP: string[][] = [
      ["fresh", "choibot", "sh", "-c", "for d in \"$1\" \"$2\"; do if [ -d \"$d\" ] && [ -n \"$(ls -A -- \"$d\")\" ]; then echo \"$d is not empty\"; exit 1; fi; done", "sh", "/home/choibot/.local/share/choibot/agents", "/home/choibot/.claude/projects"],
      ["packages", "root", "sh", "-c", "test \"$(sysctl -n fs.protected_hardlinks)\" = 1"],
      ["packages", "root", "sh", "-c", "if IFS= read -r p < /proc/sys/kernel/core_pattern; then case \"$p\" in \"@\"*) exit 1 ;; esac; fi"],
      ["packages unless", "root", "sh", "-c", "command -v setfacl && command -v visudo"],
      ["packages", "root", "sh", "-c", "printf \"%s\\n\" \"$1\" | visudo -cf - >/dev/null 2>&1", "sh", "Defaults!/usr/local/bin/choibot-agent-exec rlimit_core=1"],
      ["accounts unless", "root", "getent", "group", "choibot-shared"],
      ["accounts unless", "root", "id", "-u", "choibot-agent"],
      ["accounts unless", "root", "sh", "-c", "id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot", "choibot-shared"],
      ["accounts unless", "root", "id", "-u", "choibot-chief"],
      ["accounts unless", "root", "sh", "-c", "id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot", "choibot-chief"],
      ["accounts", "root", "sh", "-c", "! id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$2\"", "sh", "choibot-agent", "choibot-chief"],
      ["accounts", "root", "sh", "-c", "g=$(id -gn -- \"$2\") && ! id -nG -- \"$1\" | tr \" \" \"\\n\" | grep -qx -- \"$g\"", "sh", "choibot-chief", "choibot"],
      ["tools", "root", "sh", "-c", "test -z \"$(find \"$1\" \\( -type b -o -type c -o -type p -o -type s -o -perm /6000 \\) -print -quit)\"", "sh", "/usr/local/lib/choibot/node.new"],
      ["private", "choibot", "test", "-O", "/opt/choibot/console.env"],
      ["shared", "root", "test", "!", "-L", "/srv/choibot/agent-homes"],
      ["shared", "choibot", "test", "-d", "/srv/choibot/workspace", "-a", "-O", "/srv/choibot/workspace"],
      ["helper", "choibot-chief", "test", "!", "-L", "/home/choibot-chief/.tmp"],
      ["helper", "choibot-chief", "sh", "-c", "test ! -L \"$1\" && test -d \"$1\" && test \"$(stat -c \"%U %a\" -- \"$1\")\" = \"$2 700\"", "sh", "/home/choibot-chief/.tmp", "choibot-chief"],
      ["helper unless", "root", "sh", "-c", "test -f \"$2\" && test ! -L \"$2\" && cmp -s -- \"$1\" \"$2\"", "sh", "/usr/local/bin/choibot-agent-exec.new", "/usr/local/bin/choibot-agent-exec"],
      ["helper write check", "root", "visudo", "-cf"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "core-check"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "core-check"],
      ["check", "root", "sh", "-c", "test ! -L \"$1\" && test \"$(stat -c \"%U:%G %a\" -- \"$1\")\" = \"$2\"", "sh", "/srv/choibot/agent-homes", "root:choibot-shared 2750"],
      ["check", "root", "sh", "-c", "test ! -L \"$1\" && test \"$(stat -c \"%U:%G %a\" -- \"$1\")\" = \"$2\"", "sh", "/srv/choibot/agent-homes/chief", "root:choibot-chief 3770"],
      ["check", "root", "sh", "-c", "test ! -L \"$1\" && test \"$(stat -c \"%U:%G %a\" -- \"$1\")\" = \"$2\"", "sh", "/run/choibot-dtach-chief", "choibot:choibot-chief 3770"],
      ["check", "root", "sh", "-c", "<CONSOLE_GROUP_CHECK>", "sh", "1000", "choibot.service", "choibot-chief", "/sys/fs/cgroup", "/proc"],
      ["sessions", "root", "sh", "-c", "if [ \"$1\" = 1 ]; then printf \"%s\\n\" \"$2\"; else echo \"This run did not change the helper, its config or its sudoers file.\"; fi", "sh", "<helper changed in this run>", "Start the fleet master, the leads and the Coordinator again: this run changed the helper, its config or its sudoers file, and a session that runs keeps the temp folder, the tsconfig and the core limit of its start. A worker that runs gets the core limit at its next start."],
    ];
    const HOMES: string[][] = [
      ["chief-tmp", "choibot-chief", "test", "!", "-L", "/home/choibot-chief/.tmp"],
      ["chief-tmp", "choibot-chief", "sh", "-c", "test ! -L \"$1\" && test -d \"$1\" && test \"$(stat -c \"%U %a\" -- \"$1\")\" = \"$2 700\"", "sh", "/home/choibot-chief/.tmp", "choibot-chief"],
      ["sudoers write check", "root", "visudo", "-cf"],
      ["helper unless", "root", "sh", "-c", "test -f \"$2\" && test ! -L \"$2\" && cmp -s -- \"$1\" \"$2\"", "sh", "/var/lib/choibot-update/root-copy/857/app/deploy/choibot-agent-exec", "/usr/local/bin/choibot-agent-exec"],
      ["helper unless", "root", "sh", "-c", "test -f \"$2\" && test ! -L \"$2\" && cmp -s -- \"$1\" \"$2\"", "sh", "/var/lib/choibot-update/root-copy/857/app/deploy/choibot-agent-exec", "/usr/local/bin/choibot-agent-exec"],
      ["homes", "root", "sh", "-c", "test ! -L \"$1\" && test -d \"$1\" && test \"$(stat -c \"%U:%G\" -- \"$1\")\" = \"$2\"", "sh", "/srv/choibot/agent-homes", "root:choibot-shared"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "probe"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-agent", "/usr/local/bin/choibot-agent-exec", "core-check"],
      ["check", "choibot", "sudo", "-n", "-u", "choibot-chief", "/usr/local/bin/choibot-agent-exec", "core-check"],
      ["sessions", "root", "sh", "-c", "if [ \"$1\" = 1 ]; then printf \"%s\\n\" \"$2\"; else echo \"This run did not change the helper, its config or its sudoers file.\"; fi", "sh", "<helper changed in this run>", "Start the fleet master, the leads and the Coordinator again: this run changed the helper, its config or its sudoers file, and a session that runs keeps the temp folder, the tsconfig and the core limit of its start. A worker that runs gets the core limit at its next start."],
    ];
    expect(list(fromCopy())).toEqual(COPY_CHECKS);
    expect(list(fromCopy({ ...FACTS, gh: null }))).toEqual(COPY_CHECKS);
    expect(list(strongPlan(FACTS))).toEqual(SETUP);
    expect(list(strongPlan({ ...FACTS, gh: null }))).toEqual(SETUP);
    expect(list(strongPlan(FACTS, { ...O, acceptUsed: true }))).toEqual(SETUP.filter((x) => x[0] !== "fresh"));
    expect(list(homesPlan(O, FACTS.app, U, COPY, "", ""))).toEqual(HOMES);
    expect(CONSOLE_STOPPED_CHECK.split("\n")).toEqual([
      "systemctl is-active --quiet \"user@$1.service\" || { echo \"The user manager does not run: the console does not run.\"; exit 0; }",
      "cg=$(systemctl show -p ControlGroup --value \"user@$1.service\")",
      "[ -n \"$cg\" ] && [ -d \"$3$cg\" ] || { echo \"The cgroup of the user manager of $1 is not there.\"; exit 1; }",
      "list=$(timeout -s KILL 20 find \"$3$cg\" -type d -name \"$2\" -print 2>/dev/null); rc=$?",
      "if [ \"$rc\" = 124 ] || [ \"$rc\" = 137 ]; then echo \"The cgroup tree of the user manager of $1 could not be read within 20 seconds.\"; exit 1; fi",
      "if [ \"$rc\" != 0 ] && [ \"$rc\" != 1 ]; then echo \"The cgroup tree of the user manager of $1 could not be read (find: $rc).\"; exit 1; fi",
      "n=0",
      "while IFS= read -r d; do",
      "  [ -n \"$d\" ] || continue",
      "  n=$((n + 1))",
      "  [ \"$n\" -le 100 ] || { echo \"More than 100 folders named $2 in the cgroup tree of the user manager of $1.\"; exit 1; }",
      "  [ -r \"$d/cgroup.events\" ] || continue",
      "  while IFS= read -r l; do [ \"$l\" = \"populated 1\" ] && { echo \"The console ($2) runs.\"; exit 1; }; done < \"$d/cgroup.events\"",
      "done <<< \"$list\"",
      "echo \"The console does not run.\"",
    ]);
    expect(CONSOLE_GROUP_CHECK.split("\n")).toEqual([
      "systemctl is-active --quiet \"user@$1.service\" || { echo \"The console does not run: its first start gets the group.\"; exit 0; }",
      "cg=$(systemctl show -p ControlGroup --value \"user@$1.service\")",
      "gid=$(getent group \"$3\" | cut -d: -f3)",
      "[ -n \"$cg\" ] && [ -n \"$gid\" ] || { echo \"no cgroup or no group $3\"; exit 1; }",
      "i=0; pid=\"\"",
      "while [ $i -lt 60 ]; do",
      "  d=$(find \"$4$cg\" -mindepth 1 -maxdepth 3 -type d -name \"$2\" 2>/dev/null | head -n 1)",
      "  [ -n \"$d\" ] && pid=$(head -n 1 \"$d/cgroup.procs\" 2>/dev/null)",
      "  [ -n \"$pid\" ] && break",
      "  i=$((i + 1)); sleep 1",
      "done",
      "[ -n \"$pid\" ] || { echo \"The console ($2) did not start within 60 seconds.\"; exit 1; }",
      "grep \"^Groups:\" \"$5/$pid/status\" | tr -s \" \\t\" \"\\n\" | grep -qx -- \"$gid\" || { echo \"The console (pid $pid) does not have the group $3 (gid $gid).\"; exit 1; }",
      "echo \"The console (pid $pid) has the group $3.\"",
    ]);
  });
});

describe("the settings file, as systemd reads it", () => {
  it("the rules, one case each (a table)", () => {
    for (const [text, want] of SYSTEMD_TABLE) expect([text, Object.fromEntries(systemdValues(text))]).toEqual([text, want]);
  });

  // The same table through the real systemd of this machine (a transient user unit that prints its
  // environment). Where `systemd-run --user` does not work, the case is skipped, and its name says so.
  const uid = process.getuid?.() ?? -1;
  const sdEnv = { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: `/run/user/${uid}` } as unknown as NodeJS.ProcessEnv;
  const haveSystemd = spawnSync("systemd-run", ["--user", "--wait", "--pipe", "-q", "/bin/true"], { env: sdEnv, timeout: 20_000 }).status === 0;
  it.skipIf(!haveSystemd)(haveSystemd ? "the table gives the same values with the real systemd (systemd-run --user)" : "SKIPPED: no systemd-run --user here", () => {
    const t = mkdtempSync(join(tmpdir(), "strong-root-sd-"));
    try {
      SYSTEMD_TABLE.forEach(([text, want], i) => {
        const f = join(t, `t${i}.env`);
        writeFileSync(f, text);
        const r = spawnSync("systemd-run", ["--user", "--wait", "--pipe", "-q", "-p", `EnvironmentFile=${f}`, "/usr/bin/env", "-0"], { env: sdEnv, encoding: "utf8", timeout: 20_000 });
        const real = Object.fromEntries(r.stdout.split("\0").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
        expect([text, Object.fromEntries(Object.keys(want).map((k) => [k, real[k]]))]).toEqual([text, want]);
        expect([text, Object.fromEntries(systemdValues(text))]).toEqual([text, want]);
      });
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  }, 120_000);

  it("the writer's result is checked by systemd's reading: a key that is no key is refused", () => {
    expect(settingsText("X=1\n", { "A=B": "1" })).toEqual({ refused: "the keys cannot be set so that systemd reads them" });
    expect(settingsText("X=1\n", { "#K": "1" })).toEqual({ refused: "the keys cannot be set so that systemd reads them" });
  });

  it("the assignments and their ranges; the last one of a key wins", () => {
    const t = "# c\nA=1\n  B = 2 \nA='x y'\nC=a\\\nb\n";
    expect(readSystemdEnv(t).assigns.map((a) => [a.key, a.value, t.slice(a.start, a.stop)])).toEqual([
      ["A", "1", "A=1"], ["B", "2", "B = 2 "], ["A", "x y", "A='x y'"], ["C", "ab", "C=a\\\nb"],
    ]);
    expect(Object.fromEntries(systemdValues(t))).toEqual({ A: "x y", B: "2", C: "ab" });
  });
  it("a key's first assignment takes the value, its other ones go, a new key at the end; every other character stays", () => {
    expect(settingsText("# c\nA=1\nB=2\nA=3\n\nC=4", { A: "9", D: "5" })).toBe("# c\nA=9\nB=2\n\nC=4\nD=5\n");
    expect(settingsText("", { A: "1" })).toBe("A=1\n");
    expect(settingsText("A=1\r\n", { B: "2" })).toBe("A=1\r\nB=2\r\n");
  });
});

describe("the shells of a root copy run (stubs)", () => {
  let t: string;
  beforeEach(() => { t = mkdtempSync(join(tmpdir(), "strong-root-sh-")); });
  afterEach(() => { spawnSync("chmod", ["-R", "u+w", t]); rmSync(t, { recursive: true, force: true }); });

  it("the console stopped: each folder of the unit's name is tested, whatever the order (a decoy does not hide the real one); a process below it counts; a cap on their count", () => {
    const bin = join(t, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), '#!/bin/sh\nif [ "$1" = is-active ]; then [ "$ACTIVE" = 1 ]; exit $?; fi\necho /user.slice/u\n', { mode: 0o755 });
    const cg = join(t, "cg");
    const events = (d: string, populated: 0 | 1) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "cgroup.events"), `populated ${populated}\nfrozen 0\n`); };
    const run = (active = true) => {
      const r = spawnSync("bash", ["-c", CONSOLE_STOPPED_CHECK, "bash", "1000", "choibot.service", cg], {
        encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, ACTIVE: active ? "1" : "0" } as unknown as NodeJS.ProcessEnv,
      });
      return [r.status, r.stdout.trim()];
    };
    // Two places; the real unit in one, a decoy (empty) in the other, then the other way round:
    // a check that tests only the first folder that `find` gives fails one of the two.
    const x = join(cg, "user.slice", "u", "app.slice", "choibot.service");
    const y = join(cg, "user.slice", "u", "a", "choibot.service");
    for (const [real, decoy] of [[x, y], [y, x]]) {
      events(decoy, 0);
      events(real, 1);
      expect(run()).toEqual([1, "The console (choibot.service) runs."]);
    }
    // A process only in a folder below the unit's: "populated 1" holds for the unit too.
    events(x, 0);
    events(y, 0);
    events(join(x, "sub"), 1);
    writeFileSync(join(x, "cgroup.events"), "populated 1\n");
    expect(run()).toEqual([1, "The console (choibot.service) runs."]);
    events(x, 0);
    rmSync(join(x, "sub"), { recursive: true });
    expect(run()).toEqual([0, "The console does not run."]);
    rmSync(x, { recursive: true });
    expect(run()).toEqual([0, "The console does not run."]);
    // More folders of that name than the cap: refused.
    for (let n = 0; n < CGROUP_NAMES_MAX; n++) events(join(cg, "user.slice", "u", `d${n}`, "choibot.service"), 0);
    expect(run()).toEqual([1, `More than ${CGROUP_NAMES_MAX} folders named choibot.service in the cgroup tree of the user manager of 1000.`]);
    expect(run(false)).toEqual([0, "The user manager does not run: the console does not run."]);
    rmSync(cg, { recursive: true });
    expect(run()).toEqual([1, "The cgroup of the user manager of 1000 is not there."]);
  });

  it("the console stopped: a folder that goes away during the walk passes; the time limit, and a find that cannot run, refuse", () => {
    const bin = join(t, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), '#!/bin/sh\nif [ "$1" = is-active ]; then exit 0; fi\necho /user.slice/u\n', { mode: 0o755 });
    // timeout: writes its arguments, then runs the command, or exits with $TIMEOUT_RC.
    writeFileSync(join(bin, "timeout"), `#!/bin/sh\necho "$1 $2 $3" > ${t}/timeout.args\n[ -n "$TIMEOUT_RC" ] && exit "$TIMEOUT_RC"\nshift 3\nexec "$@"\n`, { mode: 0o755 });
    // find: the folders it found before one went away ("No such file or directory"): exit $FIND_RC.
    writeFileSync(join(bin, "find"), `#!/bin/sh\ncat ${t}/found\necho "find: a folder: No such file or directory" >&2\nexit "$FIND_RC"\n`, { mode: 0o755 });
    const unit = join(t, "cg", "user.slice", "u", "app.slice", "choibot.service");
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(t, "found"), `${unit}\n`);
    const run = (populated: 0 | 1, more: Record<string, string>) => {
      writeFileSync(join(unit, "cgroup.events"), `populated ${populated}\n`);
      const r = spawnSync("bash", ["-c", CONSOLE_STOPPED_CHECK, "bash", "1000", "choibot.service", join(t, "cg")], {
        encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, ...more } as unknown as NodeJS.ProcessEnv,
      });
      return [r.status, r.stdout.trim()];
    };
    expect(run(0, { FIND_RC: "1" })).toEqual([0, "The console does not run."]);
    expect(run(1, { FIND_RC: "1" })).toEqual([1, "The console (choibot.service) runs."]);
    expect(readFileSync(join(t, "timeout.args"), "utf8").trim()).toBe("-s KILL 20");
    for (const rc of ["124", "137"]) expect(run(0, { FIND_RC: "0", TIMEOUT_RC: rc })).toEqual([1, "The cgroup tree of the user manager of 1000 could not be read within 20 seconds."]);
    expect(run(0, { FIND_RC: "127" })).toEqual([1, "The cgroup tree of the user manager of 1000 could not be read (find: 127)."]);
  });

  it("Node from the copy under root's umask 077: the folder and its files are readable and runnable by every account", () => {
    const bin = join(t, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "install"), '#!/bin/sh\nfor a; do d=$a; done\nmkdir -m 0700 -- "$d"\n', { mode: 0o755 });
    const src = join(t, "copy-node"), dest = join(t, "tools", "node");
    mkdirSync(join(src, "bin"), { recursive: true });
    mkdirSync(join(t, "tools"));
    writeFileSync(join(src, "bin", "node"), "new", { mode: 0o755 });
    writeFileSync(join(src, "README"), "r", { mode: 0o644 });
    const r = spawnSync("bash", ["-c", `umask 077\n${NODE_FROM_COPY}`, "bash", src, dest], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv });
    expect([r.status, r.stdout.trim()]).toEqual([0, "Node is the release's now."]);
    const mode = (p: string) => statSync(p).mode & 0o7777;
    expect([mode(dest), mode(join(dest, "bin")), mode(join(dest, "bin", "node")), mode(join(dest, "README"))]).toEqual([0o755, 0o755, 0o755, 0o644]);
  });

  it("Node from the copy, the same files: no copy, but the owner and the modes are set again (a 0777 file, a 0700 folder)", () => {
    const bin = join(t, "bin");
    mkdirSync(bin);
    // chown to root as this test's user: a stub that writes its call.
    writeFileSync(join(bin, "chown"), `#!/bin/sh\necho "$*" >> ${t}/chown.log\n`, { mode: 0o755 });
    const src = join(t, "copy-node"), dest = join(t, "tools", "node");
    for (const d of [src, dest]) { mkdirSync(join(d, "bin"), { recursive: true }); writeFileSync(join(d, "bin", "node"), "same", { mode: 0o755 }); }
    chmodSync(join(dest, "bin", "node"), 0o777);
    chmodSync(join(dest, "bin"), 0o700);
    const r = spawnSync("bash", ["-c", NODE_FROM_COPY, "bash", src, dest], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv });
    expect([r.status, r.stdout.trim()]).toEqual([0, "Node is the release's already: its owner and modes are set, no other change."]);
    expect([statSync(join(dest, "bin")).mode & 0o7777, statSync(join(dest, "bin", "node")).mode & 0o7777]).toEqual([0o755, 0o755]);
    expect(readFileSync(join(t, "chown.log"), "utf8")).toBe(`-R -h root:root -- ${dest}\n`);
  });

  it("Node from the copy: the same is no change; a new one replaces the folder by two renames; a pipe in it stops the step and the old folder stays", () => {
    // `install -d -o root -g root` as this test's user: a stub that makes the folder only.
    const bin = join(t, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "install"), '#!/bin/sh\nfor a; do d=$a; done\nmkdir -m 0700 -- "$d"\n', { mode: 0o755 });
    writeFileSync(join(bin, "chown"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const src = join(t, "copy-node"), dest = join(t, "tools", "node");
    mkdirSync(join(src, "bin"), { recursive: true });
    mkdirSync(join(dest, "bin"), { recursive: true });
    writeFileSync(join(src, "bin", "node"), "new", { mode: 0o755 });
    writeFileSync(join(dest, "bin", "node"), "old", { mode: 0o755 });
    const run = () => {
      const r = spawnSync("bash", ["-c", NODE_FROM_COPY, "bash", src, dest], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv });
      return [r.status, r.stdout.trim()];
    };
    expect(run()).toEqual([0, "Node is the release's now."]);
    expect(readFileSync(join(dest, "bin", "node"), "utf8")).toBe("new");
    expect(readdirSync(join(t, "tools"))).toEqual(["node"]);
    expect(run()).toEqual([0, "Node is the release's already: its owner and modes are set, no other change."]);
    writeFileSync(join(src, "bin", "node"), "newer", { mode: 0o755 });
    spawnSync("mkfifo", [join(src, "bin", "fifo")]);
    expect(run()).toEqual([1, "The Node folder of the release holds a device, a pipe, a socket or a setuid file."]);
    expect(readFileSync(join(dest, "bin", "node"), "utf8")).toBe("new");
    expect(existsSync(`${dest}.new`)).toBe(false);
    chmodSync(src, 0o755);
  });
});

describe("the services folder", () => {
  // Opts of the old names (server/names.mjs: data dir choibot, accounts and group of that name).
  const OLD_OPTS: StrongOpts = {
    ...STRONG_DEFAULTS, agentUser: "choibot-agent", group: "choibot-shared", homesRoot: "/srv/choibot/agent-homes",
    chiefUser: "choibot-chief",
  };
  const cases: [string, StrongOpts, string][] = [
    ["new names", STRONG_DEFAULTS, "/srv/choibot/services"],
    ["old names", OLD_OPTS, "/srv/choibot/services"],
  ];
  it.each(cases)("%s: made for the console, in the shared group, 2750; the helper conf and the settings hold the same path", (_n, o, path) => {
    const plan = strongPlan(FACTS, o);
    const acts = plan.flatMap((s) => s.actions);
    const dirs = acts.filter((a): a is Extract<Action, { dir: string }> => "dir" in a);
    expect(dirs.find((d) => d.dir === path)).toEqual({ dir: path, owner: FACTS.user, group: o.group, mode: 0o2750 });
    expect(helperConfText(FACTS, o).split("\n")).toContain(`SERVICES_DIR=${path}`);
    const env = acts.filter((a): a is Extract<Action, { env: Record<string, string> }> => "env" in a);
    expect(env.some((e) => e.env.SERVICES_DIR === path)).toBe(true);
  });
});

// The core limit of 1 byte: the sudoers line, the check that sudo knows it, the helper's own proof.
describe("a crash of an agent gives its memory to no program and no file", () => {
  const O = STRONG_DEFAULTS;
  const LINE = "Defaults!/usr/local/bin/choibot-agent-exec rlimit_core=1";
  const COMMENT = "# A core limit of 1 byte: the memory of an agent that crashes goes to no program and no file.";
  const SOCKET = 'kernel.core_pattern starts with "@": an agent that crashes would give its memory to a socket, and no limit stops that. Change kernel.core_pattern first.';
  const NOT_KNOWN = "visudo did not take the option rlimit_core: sudo is older than 1.9.9, or visudo is not on the PATH of root (look in /usr/sbin). Without it, an agent that crashes could give its memory to another program.";
  const VISUDO = ["/usr/sbin/visudo", "/usr/bin/visudo", "/sbin/visudo"].find((p) => existsSync(p));
  const visudo = (text: string) => spawnSync(VISUDO!, ["-cf", "-"], { encoding: "utf8", input: text });
  const step = (steps: Step[], id: string) => steps.find((s) => s.id === id)!;
  // sudo knows the option from 1.9.9.
  const newSudo = VISUDO !== undefined && visudo(`${LINE}\n`).status === 0;

  it("the sudoers text ends with the comment and the line; the example file too", () => {
    expect([coreLine(O), CORE_COMMENT]).toEqual([LINE, COMMENT]);
    expect(coreLine({ ...O, helper: "/usr/local/bin/x" })).toBe("Defaults!/usr/local/bin/x rlimit_core=1");
    const end = `\nDefaults!/usr/local/bin/choibot-agent-exec !log_input, !log_output\n${COMMENT}\n${LINE}\n`;
    expect(sudoersText("choibot", O).endsWith(end)).toBe(true);
    expect(readFileSync(fileURLToPath(new URL("../../deploy/choibot-agent-exec.sudoers.example", import.meta.url)), "utf8").endsWith(end)).toBe(true);
    // One line for the two accounts: the helper, not an account.
    expect(sudoersText("choibot", O).split("\n").filter((l) => l.includes("rlimit_core"))).toEqual([LINE]);
  });

  it.skipIf(!newSudo)("visudo takes the sudoers text and the text of --homes, and refuses an option that it does not know", () => {
    for (const t of [sudoersText("choibot", O), sudoersWithCore(sudoersText("choibot", O).split(COMMENT)[0], O), sudoersWithCore("", O)]) {
      const r = visudo(t);
      expect([r.status, r.stderr], t).toEqual([0, ""]);
    }
    expect(visudo(sudoersText("choibot", O).replace("rlimit_core", "rlimit_corx")).status).not.toBe(0);
  });

  it("the packages step stops on a socket before it installs a package, and ends with the check that sudo knows the option; with no write", () => {
    for (const steps of [fromCopy(), strongPlan(FACTS), strongPlan(FACTS, { ...O, acceptUsed: true })]) {
      const acts = step(steps, "packages").actions as Run[];
      expect(acts).toHaveLength(4);
      expect(acts[1]).toEqual({ run: ["sh", "-c", CORE_SOCKET_SH], fail: SOCKET });
      expect(acts[1].writes).toEqual([]);
      expect(acts.at(-1)).toEqual({ run: ["sh", "-c", CORE_KNOWN_SH, "sh", LINE], fail: NOT_KNOWN });
      expect(acts.at(-1)!.writes).toEqual([]);
    }
    expect(CORE_KNOWN_SH).toBe('printf "%s\\n" "$1" | visudo -cf - >/dev/null 2>&1');
  });

  it("the socket check's shell: only a pattern that starts with @ stops the set-up", () => {
    const f = join(mkdtempSync(join(tmpdir(), "strong-core-")), "pattern");
    const code = (pattern: string | null): number | null => {
      if (pattern !== null) writeFileSync(f, pattern);
      const r = spawnSync("/bin/sh", ["-c", CORE_SOCKET_SH.replace("/proc/sys/kernel/core_pattern", f)], { encoding: "utf8" });
      return r.status;
    };
    expect(CORE_SOCKET_SH).toContain("/proc/sys/kernel/core_pattern");
    expect(["@/run/x.sock\n", "@@/run/x.sock\n"].map(code)).toEqual([1, 1]);
    expect(["core\n", "|/x %p\n", "\n", "/tmp/@x\n"].map(code)).toEqual([0, 0, 0, 0]);
    rmSync(join(f, ".."), { recursive: true });
  });

  it("the check's shell: it passes the line to visudo's stdin, and its exit is visudo's; with no visudo it fails", () => {
    const t = mkdtempSync(join(tmpdir(), "strong-core-"));
    try {
      const run = (path: string) => spawnSync("/bin/sh", ["-c", CORE_KNOWN_SH, "sh", LINE], { encoding: "utf8", env: { PATH: path, T: t } as unknown as NodeJS.ProcessEnv });
      expect(run(join(t, "none")).status).not.toBe(0);
      const stub = (code: number) => writeFileSync(join(t, "visudo"), `#!/bin/sh\nprintf "%s|" "$@" > "$T/args"\n/bin/cat > "$T/in"\necho noise; echo noise >&2\nexit ${code}\n`, { mode: 0o755 });
      stub(0);
      let r = run(t);
      expect([r.status, r.stdout, r.stderr, readFileSync(join(t, "args"), "utf8"), readFileSync(join(t, "in"), "utf8")]).toEqual([0, "", "", "-cf|-|", `${LINE}\n`]);
      stub(1);
      r = run(t);
      expect([r.status, r.stdout, r.stderr]).toEqual([1, "", ""]);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  // A run with a fake exec: each command passes but the one that `bad` names.
  const apply = (steps: Step[], bad: (argv: string[], as?: string) => string | null) => {
    const calls: string[] = [];
    const log: string[] = [];
    const exec: Exec = (argv, x = {}) => {
      calls.push(`${x.as ?? "root"}: ${argv.join(" ")}`);
      const out = bad(argv, x.as);
      if (out !== null) return { code: 1, out };
      return { code: 0, out: argv[0] === "id" ? "1001\n" : "" };
    };
    const writes: string[] = [];
    const code = applyPlan(steps, { exec, dir: () => null, ...NO_FS, envFile: FACTS.envFile, writeFile: (p) => { writes.push(p); }, log: (s) => log.push(s) });
    return { code, calls, log, writes };
  };

  it("a sudo that does not know the option stops the set-up before the accounts step: no account, no write", () => {
    for (const steps of [fromCopy(), strongPlan(FACTS, { ...O, acceptUsed: true })]) {
      const r = apply(steps, (argv) => (argv[2] === CORE_KNOWN_SH ? "" : null));
      expect(r.code).toBe(1);
      expect(r.log.at(-1)).toBe(`✖ packages: ${NOT_KNOWN}\n    `);
      expect(r.calls.at(-1)).toBe(`root: sh -c ${CORE_KNOWN_SH} sh ${LINE}`);
      expect(r.log.some((l) => l.startsWith("→ accounts"))).toBe(false);
      expect(r.writes).toEqual([]);
      expect(r.calls.filter((c) => /useradd|groupadd|usermod/.test(c))).toEqual([]);
    }
  });

  it("the check step proves it with the helper as both accounts, right after the probes; a failure shows its line and the helper's line", () => {
    const helper = ["sudo", "-n", "-u"];
    const only = (steps: Step[]): Step[] => [step(steps, "check")];
    for (const steps of [fromCopy(), strongPlan(FACTS), homesPlan(O, FACTS.app, "choibot", COPY, "", "")]) {
      const acts = (step(steps, "check").actions as Run[]).slice(0, 4);
      expect(acts.map((a) => [a.as, ...a.run])).toEqual([
        ["choibot", ...helper, O.agentUser, O.helper, "probe"], ["choibot", ...helper, O.chiefUser, O.helper, "probe"],
        ["choibot", ...helper, O.agentUser, O.helper, "core-check"], ["choibot", ...helper, O.chiefUser, O.helper, "core-check"],
      ]);
      // The checks write nothing of the set-up: no row in the write list.
      expect(acts.map((a) => a.writes)).toEqual([[], [], [], []]);
      expect(step(steps, "check").why).toContain("a crash of a program of either account gives its memory to no program and no file");
      for (const account of [O.agentUser, O.chiefUser]) {
        const r = apply(only(steps), (argv) => (argv.at(-1) === "core-check" && argv[3] === account ? "the helper's own line\n" : null));
        expect(r.code).toBe(1);
        expect(r.log.at(-1)).toBe(`✖ check: A crash of a program of ${account} could give its memory to another program or to a file.\n    the helper's own line`);
        expect(r.calls.at(-1)).toBe(`choibot: sudo -n -u ${account} ${O.helper} core-check`);
      }
    }
  });

  it("the helper step says it, and its sudoers file stays last", () => {
    const says = " A crash of an agent gives its memory to no program and no file (a limit of the helper only; the crash reporter of this server stays as it is).";
    for (const steps of [fromCopy(), strongPlan(FACTS)]) {
      expect(step(steps, "helper").why.endsWith(says)).toBe(true);
      expect(step(steps, "helper").actions.at(-1)).toEqual({ write: O.sudoers, text: sudoersText("choibot", O), mode: 0o440, owner: "root", group: "root", check: ["visudo", "-cf"], sessions: true });
    }
  });

  it("sudoersWithCore: the two lines at the end, every other byte as it was; a text that has the line stays", () => {
    const add = `${COMMENT}\n${LINE}\n`;
    const own = "# the owner's line\r\nchoibot ALL=(choibot-agent) NOPASSWD: /usr/local/bin/choibot-agent-exec\n\n\tDefaults  x = \"é\"  \n";
    expect(sudoersWithCore(own, O)).toBe(`${own}${add}`);
    expect(sudoersWithCore(own.slice(0, -1), O)).toBe(`${own}${add}`);
    expect(sudoersWithCore("", O)).toBe(add);
    expect(sudoersWithCore("\n", O)).toBe(`\n${add}`);
    for (const t of [`${own}${add}`, sudoersText("choibot", O), LINE, `${LINE}\n# more\n`, `${LINE}\nno newline`]) expect(sudoersWithCore(t, O)).toBe(t);
    // Not the line itself: a comment, another value, another helper, a part of a longer line.
    for (const t of [`# ${LINE}\n`, `${LINE}0\n`, "Defaults!/usr/local/bin/other rlimit_core=1\n", `${LINE} \n`]) expect(sudoersWithCore(t, O)).toBe(`${t}${add}`);
  });
});

// main's output (strong.ts at 75f8f39, before this file existed), rendered with tsx for the facts
// of testdata/strong-root/facts.json: once as a new install (an empty HOME), once as an old one
// (CHOIBOT_AGENT_ID set: server/names.mjs). Kept as they are: a change of a text fails here.
describe("main's texts, kept as fixtures, for both name sets", () => {
  const FIX = fileURLToPath(new URL("./testdata/strong-root/", import.meta.url));
  const facts = JSON.parse(readFileSync(join(FIX, "facts.json"), "utf8")) as StrongFacts;
  const NAMES_FILES = ["plan.txt", "plan-used.txt", "sudoers.txt", "helper-conf.txt", "refusal-old-install.txt"];
  const mine = (): Record<string, string> => {
    let refusal = "";
    try { strongPlan({ ...facts, legacy: true }); } catch (e) { refusal = `${(e as Error).message}\n`; }
    return {
      "plan.txt": planText(strongPlan(facts)), "plan-used.txt": planText(strongPlan(facts, { ...STRONG_DEFAULTS, acceptUsed: true })),
      "sudoers.txt": sudoersText(facts.user, STRONG_DEFAULTS), "helper-conf.txt": helperConfText(facts, STRONG_DEFAULTS), "refusal-old-install.txt": refusal,
    };
  };
  const fixtures = (set: string) => Object.fromEntries(NAMES_FILES.map((n) => [n, readFileSync(join(FIX, set, n), "utf8")]));
  const keepKeys = (l: string) => /env_keep \+= "([^"]+)"/.exec(l)?.[1].split(" ") ?? [];

  it("a new install: the same bytes, each text", () => {
    expect(mine()).toEqual(fixtures("main-new-names"));
  });

  it("an old install (the owner's console): strong-setup refuses it, with the same words; the helper's config is the same; the sudoers line keeps the same 15 keys", () => {
    const m = mine();
    const f = fixtures("main-old-names");
    expect(m["refusal-old-install.txt"]).toBe(f["refusal-old-install.txt"]);
    expect(m["refusal-old-install.txt"]).toMatch(/^This ChoiBot keeps the names of an old install\./);
    expect(m["helper-conf.txt"]).toBe(f["helper-conf.txt"]);
    for (const n of ["sudoers.txt", "plan.txt", "plan-used.txt"]) {
      const a = m[n].split("\n");
      const b = f[n].split("\n");
      expect([n, a.length]).toEqual([n, b.length]);
      // Only the env_keep line differs: main took the order of the names of the process that
      // rendered it (old: CHOIBOT_* first); this file has one order. sudo reads it as a set of names.
      const diff = a.map((l, i) => [l, b[i]]).filter(([x, y]) => x !== y);
      expect([n, diff.length]).toEqual([n, 1]);
      expect(diff[0][0].replace(/"[^"]+"/, "")).toBe(diff[0][1].replace(/"[^"]+"/, ""));
      expect(keepKeys(diff[0][0])).toHaveLength(15);
      expect([...keepKeys(diff[0][0])].sort()).toEqual([...keepKeys(diff[0][1])].sort());
    }
  });

  it("its texts do not depend on the names of the process: plain Node renders the same bytes as an old and as a new install", () => {
    const code = [
      "const m = await import(process.env.F); const fs = await import('node:fs');",
      "const f = JSON.parse(fs.readFileSync(process.env.FACTS, 'utf8')); const O = m.STRONG_DEFAULTS;",
      "process.stdout.write([m.planText(m.strongPlan(f)), m.sudoersText(f.user, O), m.helperConfText(f, O)].join('\\n=====\\n'));",
    ].join(" ");
    const home = mkdtempSync(join(tmpdir(), "strong-root-names-"));
    try {
      const env = { PATH: FIXED_PATH, HOME: home, F: pathToFileURL(FILE).href, FACTS: join(FIX, "facts.json") };
      const render = (more: Record<string, string>) => spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...env, ...more } as unknown as NodeJS.ProcessEnv });
      const asNew = render({});
      const asOld = render({ CHOIBOT_AGENT_ID: "x" });
      expect([asNew.status, asOld.status]).toEqual([0, 0]);
      const m = mine();
      expect(asNew.stdout).toBe([m["plan.txt"], m["sudoers.txt"], m["helper-conf.txt"]].join("\n=====\n"));
      expect(asOld.stdout).toBe(asNew.stdout);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("the settings write against main's (bin/lib/env.ts parseEnv and serializeEnv, as main's applyPlan used them)", () => {
  // The keys of the settings step, with the uids filled in as a run fills them.
  const action = strongPlan(FACTS).find((x) => x.id === "settings")!.actions[0] as Extract<Action, { env: Record<string, string> }>;
  const SET = Object.fromEntries(Object.entries(action.env).map(([k, v]) => [k, v.replace("<uid of the agent account>", "1001").replace("<uid of the second account>", "1002")]));
  const main = (text: string) => {
    const values = parseEnv(text);
    for (const [k, v] of Object.entries(SET)) values.set(k, v);
    return { text: serializeEnv(values), same: serializeEnv(values) === serializeEnv(parseEnv(text)) };
  };
  const TEXTS = [
    // An old install's settings (the owner's console): its own keys, comments, a blank line.
    "# the console of the owner\nPORT=3100\nCHOIBOT_USER_TOKEN=t0k\nCHIEF_ENABLED=1\n\nAGENT_ENV_PASS=\n",
    // A key twice (the last one wins), spaces, CRLF, a value with "=", a strong key with another value.
    "PORT=3100\r\n  CHIEF_AGENT_UID=999 \n# c\nAGENT_HOME_ROOT=/a\nAGENT_HOME_ROOT=/b\nX=a=b\n=nokey\nexport Y=1\n",
    "", "\n\n# comments only\n",
    // Every strong key there already, with its value: no write in both.
    `PORT=1\n${Object.entries(SET).map(([k, v]) => `${k}=${v}`).join("\n")}\n`,
  ];

  it("the same keys and values as main's write, and the same 'no write' decision (order and comments may differ)", () => {
    for (const t of TEXTS) {
      const m = main(t);
      const mineText = settingsText(t, SET);
      if (typeof mineText !== "string") throw new Error(mineText.refused);
      expect(Object.fromEntries(parseEnv(mineText))).toEqual(Object.fromEntries(parseEnv(m.text)));
      const now = systemdValues(t);
      expect([t, Object.entries(SET).every(([k, v]) => now.get(k) === v)]).toEqual([t, m.same]);
    }
    expect(main(TEXTS[4]).same).toBe(true);
  });

  it("a run on an owner's settings file leaves the keys and values that main's code would write", () => {
    const dir = mkdtempSync(join(tmpdir(), "strong-root-env-"));
    try {
      const file = join(dir, ".env");
      writeFileSync(file, TEXTS[0]);
      const exec: Exec = (argv, x = {}) => {
        if (argv[0] === "id" && argv[1] === "-u") return { code: 0, out: argv.at(-1) === "choibot-chief" ? "1002\n" : "1001\n" };
        if (argv[0] === "timeout" && x.as) return { code: 0, out: readFileSync(argv.at(-1)!, "utf8") };
        if (argv[0] === "sh" && argv[2]?.startsWith("umask 077") && x.as) { writeFileSync(argv[4], x.input ?? ""); return { code: 0, out: "" }; }
        return { code: 0, out: "" };
      };
      expect(applyPlan(strongPlan({ ...FACTS, envFile: file }, { ...STRONG_DEFAULTS, acceptUsed: true }), { exec, dir: () => null, ...NO_FS, envFile: file, writeFile: () => {}, log: () => {} })).toBe(0);
      expect(Object.fromEntries(parseEnv(readFileSync(file, "utf8")))).toEqual(Object.fromEntries(parseEnv(main(TEXTS[0]).text)));
      expect(readFileSync(file, "utf8").startsWith("# the console of the owner\nPORT=3100\nCHOIBOT_USER_TOKEN=t0k\n")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ensureSharedDir: the folder is opened with O_NOFOLLOW, and its owner checked again on the open folder", () => {
  const dirStat = (uid: number) => ({ isSymbolicLink: () => false, isDirectory: () => true, uid }) as unknown as Stats;
  const fake = (o: { fstatUid: number }): DirFs & { flags: number[]; owned: number[] } => {
    const flags: number[] = [];
    const owned: number[] = [];
    return {
      flags, owned,
      mkdir: () => { throw Object.assign(new Error("EEXIST"), { code: "EEXIST" }); },
      lstat: () => dirStat(0), open: (_p, f) => { flags.push(f); return 7; }, fstat: () => dirStat(o.fstatUid),
      fchown: (_fd, uid) => { owned.push(uid); }, fchmod: () => {}, close: () => {}, acl: () => { throw new Error("no ACL read for a folder that is not exact"); },
    };
  };
  const A = { dir: "/srv/choibot/agent-homes/uploads", owner: "choibot", group: "choibot-shared", mode: 0o2750 };
  it("O_NOFOLLOW and O_DIRECTORY on the open", () => {
    const f = fake({ fstatUid: 0 });
    expect(ensureSharedDir(A, { uid: 1000, gid: 1001 }, f)).toBeNull();
    expect(f.flags[0] & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    expect(f.flags[0] & constants.O_DIRECTORY).toBe(constants.O_DIRECTORY);
    expect(f.owned).toEqual([1000]);
  });
  it("the open folder of another owner (it changed after the first look): refused, nothing changed", () => {
    const f = fake({ fstatUid: 1002 });
    expect(ensureSharedDir(A, { uid: 1000, gid: 1001 }, f)).toBe(`${A.dir} changed while the set-up ran. Run it again.`);
    expect(f.owned).toEqual([]);
  });
});

describe("ensureSharedDir: an exact folder (.headless) with an access list stops the plan; root removes no ACL", () => {
  const H = { dir: "/srv/choibot/agent-homes/.headless", owner: "choibot-agent", group: "choibot-agent", mode: 0o700, exact: true } as const;
  const IDS = { uid: 1001, gid: 1001 };
  // A folder that is there (an older set-up's homes folder let the agents add entries): it has the
  // owner given, a mode and an ACL; fchown and fchmod change what fstat reads after them.
  const planted = (o: { uid?: number; mode?: number; acl: boolean | null; chmodOff?: boolean }) => {
    const st = { uid: o.uid ?? 1001, gid: 1001, mode: o.mode ?? 0o40755 };
    const calls: string[] = [];
    const stat = () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: st.uid, gid: st.gid, mode: st.mode }) as unknown as Stats;
    const f: DirFs = {
      mkdir: () => { throw Object.assign(new Error("EEXIST"), { code: "EEXIST" }); },
      lstat: stat, open: () => 9, fstat: stat,
      fchown: (_fd, uid, gid) => { calls.push(`fchown ${uid}:${gid}`); st.uid = uid; st.gid = gid; },
      fchmod: (_fd, m) => { calls.push(`fchmod ${m.toString(8)}`); if (!o.chmodOff) st.mode = 0o40000 | m; },
      close: (fd) => { calls.push(`close ${fd}`); }, acl: (fd) => { calls.push(`acl ${fd}`); return o.acl; },
    };
    return { f, calls };
  };
  const ACL_WHY = `${H.dir} has an access list (ACL) beyond its owner, group and other entries, and the helper does not use such a folder. Look at it, remove it, and run the set-up again.`;

  it("a planted folder of the agent with an ACL: refused after owner and mode are set on the open folder, the ACL read on that fd, the fd closed", () => {
    const { f, calls } = planted({ acl: true });
    expect(ensureSharedDir(H, IDS, f)).toBe(ACL_WHY);
    expect(calls).toEqual(["fchown 1001:1001", "fchmod 700", "acl 9", "close 9"]);
  });

  it("the same folder with no ACL is taken; an ACL that cannot be read, a mode that did not take, or another group: refused", () => {
    expect(ensureSharedDir(H, IDS, planted({ acl: false }).f)).toBeNull();
    expect(ensureSharedDir(H, IDS, planted({ acl: false, uid: 0 }).f)).toBeNull();
    expect(ensureSharedDir(H, IDS, planted({ acl: null }).f)).toBe(`${H.dir}: its access list cannot be read (ls). Run the set-up again.`);
    expect(ensureSharedDir(H, IDS, planted({ acl: false, mode: 0o42700, chmodOff: true }).f)).toBe(`${H.dir} is not choibot-agent:choibot-agent 0700 after the set-up set it. Run it again.`);
    expect(ensureSharedDir(H, { uid: 1001, gid: 1002 }, planted({ acl: false }).f)).toBeNull();
    const g = planted({ acl: false });
    g.f.fchown = () => {};
    expect(ensureSharedDir(H, { uid: 1001, gid: 1002 }, g.f)).toBe(`${H.dir} is not choibot-agent:choibot-agent 0700 after the set-up set it. Run it again.`);
  });

  it("a folder that is not exact is not read for an ACL (its old rule stays)", () => {
    const { f, calls } = planted({ acl: true });
    expect(ensureSharedDir({ ...H, exact: undefined }, IDS, f)).toBeNull();
    expect(calls).not.toContain("acl 9");
  });

  it("the plan stops at the step of the folder, with the fixed line, exit 1, and no later action runs", () => {
    const { f } = planted({ acl: true });
    const log: string[] = [];
    const ran: string[] = [];
    const steps = [
      { id: "shared", why: "", actions: [H, { run: ["true", "after"] }] as Action[] },
      { id: "next", why: "", actions: [{ run: ["true", "next"] }] as Action[] },
    ];
    const exec: Exec = (argv) => { ran.push(argv.join(" ")); return { code: 0, out: "" }; };
    expect(applyPlan(steps, { exec, envFile: "/opt/choibot/app/.env", log: (t) => log.push(t), dir: (x) => ensureSharedDir(x, IDS, f) })).toBe(1);
    expect(log).toEqual(["→ shared: ", `✖ shared: folder ${H.dir}\n    ${ACL_WHY}`]);
    expect(ran).toEqual([]);
  });
});

// ---- the access list of the widgets folder (the "shared" step)

// The widgets folder is the one tree that the console account and the agents' accounts both write.
// An agent's entry there belongs to the agent's account: only that account (or root) can change its
// access list. The command of the step runs as the console account, so it must not need a change
// of such an entry.
describe("the access list of the widgets folder", () => {
  const O = STRONG_DEFAULTS;
  const U = FACTS.user;
  type Run = Extract<Action, { run: string[] }>;
  const runs = (steps: Step[]): Run[] => steps.flatMap((s) => s.actions).filter((a): a is Run => "run" in a);
  const aclRuns = (steps: Step[]): Run[] => runs(steps).filter((a) => (a.writes ?? []).some((w) => w.kind === "acl"));
  const plans = (): [string, Step[]][] => [
    ["set-up", strongPlan(FACTS)], ["set-up, used server", strongPlan(FACTS, { ...O, acceptUsed: true })],
    ["copy", fromCopy()], ["homes", homesPlan(O, FACTS.app, U, COPY, "", "")],
  ];

  it("one action sets it, as the console account, with the script and the same write row", () => {
    for (const [name, steps] of plans().slice(0, 3)) {
      const a = aclRuns(steps);
      expect(a.map((x) => [x.as, ...x.run]), name).toEqual([[U, "sh", "-c", SHARED_ACL_SH, "sh", FACTS.widgetsDir, O.group]]);
      expect(a[0].writes, name).toEqual([{ path: FACTS.widgetsDir, kind: "acl", as: U }]);
      expect(a[0].fail, name).toBe(`The access list of ${FACTS.widgetsDir} is not set on each entry of ${U}.`);
    }
    expect(aclRuns(plans()[3][1])).toEqual([]);
  });

  it("no account but root runs a recursive change of an owner, a group, a mode or an access list (an entry of another account in the tree makes such a command fail)", () => {
    for (const [name, steps] of plans()) {
      for (const a of runs(steps)) {
        if (!a.as || a.as === "root" || !["setfacl", "chown", "chgrp", "chmod"].includes(a.run[0])) continue;
        expect(a.run.slice(1).some((x) => x === "--recursive" || /^-[A-Za-z]*R/.test(x)), `${name}: ${a.as}: ${a.run.join(" ")}`).toBe(false);
      }
    }
  });

  // The real command of the plan, on real folders, as this test's own account (it plays the console
  // account). The test machines have no second account and no user namespace, so no test has ONE
  // tree with entries of two accounts: the entries of this account and the entries of another
  // account (root's /etc/skel) are in two trees.
  const ENV = { PATH: FIXED_PATH, LANG: "C.UTF-8" } as unknown as NodeJS.ProcessEnv;
  const SETFACL = spawnSync("sh", ["-c", "command -v setfacl && command -v getfacl"], { encoding: "utf8", env: ENV }).status === 0;
  const ME = process.getuid?.() ?? 0;
  const G = String(process.getgid?.() ?? 0);
  describe.skipIf(!SETFACL || ME === 0)("on real folders", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "strong-shared-acl-")); });
    afterEach(() => {
      spawnSync("chmod", ["-R", "u+rwx", dir]);
      rmSync(dir, { recursive: true, force: true });
    });
    const sh = (argv: string[], cwd = "/") => {
      const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", cwd, env: ENV });
      return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
    };
    // The plan's action, with the folder and the group of this test.
    const setAcl = (top: string) => {
      const [a] = aclRuns(fromCopy());
      return sh(a.run.map((x) => (x === FACTS.widgetsDir ? top : x.split(O.group).join(G))));
    };
    const lists = (top: string): string => sh(["getfacl", "-R", "-P", "-n", "."], top).out;
    const tree = (top: string) => {
      mkdirSync(join(top, "rate/deep"), { recursive: true });
      mkdirSync(join(top, "empty"));
      writeFileSync(join(top, "rate/data.json"), "{}", { mode: 0o660 });
      writeFileSync(join(top, "rate/own-only"), "x", { mode: 0o600 });
      writeFileSync(join(top, "rate/refresh"), "#!/bin/sh\n", { mode: 0o750 });
      writeFileSync(join(top, "rate/deep/history.jsonl"), "", { mode: 0o644 });
      for (const [p, m] of [["rate/data.json", 0o660], ["rate/own-only", 0o600], ["rate/refresh", 0o750], ["rate/deep/history.jsonl", 0o644], ["rate", 0o2770], ["rate/deep", 0o700], ["empty", 0o755], [".", 0o2770]] as const) chmodSync(join(top, p), m);
    };

    it("the entries of the account get the lists that the recursive setfacl gave them (the meaning of the step stays)", () => {
      const [a, b] = [join(dir, "a"), join(dir, "b")];
      for (const t of [a, b]) { mkdirSync(t); tree(t); }
      expect(setAcl(a)).toEqual({ code: 0, out: "" });
      expect(sh(["setfacl", "-R", "-m", `g:${G}:rwX`, "-m", `d:g:${G}:rwX`, b])).toEqual({ code: 0, out: "" });
      expect(lists(a)).toBe(lists(b));
      // The group reads and writes each entry, enters each folder, and a new entry takes the same.
      expect(sh(["getfacl", "-c", "-n", "rate", "rate/own-only", "rate/refresh"], a).out.split("\n\n").map((t) => t.split("\n").filter((l) => l.includes(`group:${G}:`)))).toEqual([
        [`group:${G}:rwx`, `default:group:${G}:rwx`], [`group:${G}:rw-`], [`group:${G}:rwx`], [],
      ]);
      // A second run changes nothing.
      const before = lists(a);
      expect(setAcl(a)).toEqual({ code: 0, out: "" });
      expect(lists(a)).toBe(before);
    });

    it("a symbolic link in the tree is not followed (a file and a folder outside keep their lists); a link as the folder's own name is", () => {
      const [top, out] = [join(dir, "top"), join(dir, "out")];
      mkdirSync(top); tree(top);
      mkdirSync(join(out, "folder"), { recursive: true });
      writeFileSync(join(out, "file"), "x");
      symlinkSync(join(out, "file"), join(top, "rate/link-file"));
      symlinkSync(join(out, "folder"), join(top, "rate/link-folder"));
      symlinkSync(top, join(dir, "name"));
      const outside = lists(out);
      expect(setAcl(join(dir, "name"))).toEqual({ code: 0, out: "" });
      expect(lists(out)).toBe(outside);
      expect(outside).not.toContain(`group:${G}:`);
      expect(sh(["getfacl", "-c", "-n", "."], top).out).toContain(`default:group:${G}:rwx`);
    });

    it("a folder that the account cannot enter is not walked; the run passes, and the folder itself has the entry", () => {
      const top = join(dir, "top");
      mkdirSync(top); tree(top);
      chmodSync(join(top, "rate/deep"), 0o000);
      expect(setAcl(top)).toEqual({ code: 0, out: "" });
      const groupLines = (p: string) => sh(["getfacl", "-c", "-n", p], top).out.split("\n").filter((l) => l.includes(`group:${G}:`));
      expect(groupLines("rate/deep")).toEqual([`group:${G}:rwx`, `default:group:${G}:rwx`]);
      chmodSync(join(top, "rate/deep"), 0o700);
      expect(groupLines("rate/deep/history.jsonl")).toEqual([]);
    });

    it("a folder that is not there, or a failure of setfacl on an entry of the account: the run fails", () => {
      expect(setAcl(join(dir, "none")).code).not.toBe(0);
      const top = join(dir, "top");
      mkdirSync(top); tree(top);
      const [a] = aclRuns(fromCopy());
      const r = sh(a.run.map((x) => (x === FACTS.widgetsDir ? top : x.split(O.group).join("no-such-group-of-this-test"))));
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/setfacl/);
    });

    // Entries of another account, whose lists would need a change: root's /etc/skel. This account
    // cannot change them (so the test cannot change the folder); the recursive setfacl fails there
    // with "Operation not permitted", and that failure is the fault that this test keeps away.
    const SKEL = "/etc/skel";
    const rootsOnly = existsSync(SKEL) && sh(["find", SKEL, "-user", String(ME)]).out === "" && sh(["find", SKEL, "-maxdepth", "0", "-type", "d", "-user", "0", "-readable", "-executable"]).out !== "";
    it.skipIf(!rootsOnly)("a folder with entries of another account only: the run passes and changes nothing", () => {
      const before = lists(SKEL);
      expect(before).toMatch(/^# owner: 0$/m);
      expect(before).not.toContain(`group:${G}:`);
      expect(setAcl(SKEL)).toEqual({ code: 0, out: "" });
      expect(lists(SKEL)).toBe(before);
    });
  });
});
