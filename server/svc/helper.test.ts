// server/svc/helper.test.ts — the svc verbs of deploy/choibot-agent-exec: svc-pack (the stream of
// an agent's folder), svc-run (the start of an approved program) and svc-stop (the end of the
// processes of a unit). No test runs sudo or systemd: each runs the helper directly as the
// current user, with a temp conf (CHOIBOT_AGENT_EXEC_CONF) and, for the places a unit gives
// (the cgroup line, the cgroup tree, the home of the account), a temp folder
// (CHOIBOT_AGENT_EXEC_TEST). Every process a test starts is ended by pid in afterEach.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync, chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NEW_NAMES, OLD_NAMES } from "../names.mjs";
import {
  cgroupFor, checkArgv, COPY_MAX_BYTES, COPY_MAX_ENTRIES, MAX_ARG_BYTES, MAX_ARGS, MAX_SETTING_BYTES, MAX_SETTINGS, REFUSED_ENV_KEYS,
  REFUSED_ENV_PREFIXES, RESERVED_NAMES, RUN_FILE_MAX_BYTES, runFile, SVC_RUN_VERSION,
} from "./rules.mjs";

// One start of a service runs many small checks (each a process): a slow server needs the time.
vi.setConfig({ testTimeout: 30_000 });

const HELPER = fileURLToPath(new URL("../../deploy/choibot-agent-exec", import.meta.url));
const DEPLOY = dirname(HELPER);
const HELPER_TEXT = readFileSync(HELPER, "utf8");
const ME = userInfo();
const NOBODY = Number(execFileSync("id", ["-u", "nobody"], { encoding: "utf8" }).trim());
const AGENT_PATH = "/usr/local/bin:/usr/bin:/bin";
const HAS_PYTHON = existsSync("/usr/bin/python3") || existsSync("/usr/local/bin/python3");

// svc-run takes nothing of the program from the account it runs as (in strong protection: the
// agents' account). Here one account makes the files and runs the helper, so that rule stops
// every start: the tests of that rule use the helper as it is, and the tests of the steps after
// it use a copy with that one argument changed (STARTS).
const OWNER_RULE = 'safe_chain "$1" "$2" 0';
// The wait of svc-stop before its KILL, in 0.1 s steps: a copy with a short wait (1 s) and a
// copy with a long wait (60 s). A time that a test compares is far from both.
const STOP_STEPS = /^readonly SVC_STOP_STEPS=\d+$/m;
// The two owner lines of the helper's rule for a path. All files of a test are of one account,
// so one of these lines stops a start before the group lines that come after them. The copy
// GROUP_RULES has the two lines off and nothing else changed: the group lines then run on
// every server, with the groups that `id` gives.
const OWNER_LINES = [
  '[[ $u != "$cf_agent_uid" ]] || die "$what: $p is of the workers\' account"',
  '(( self_ok )) || [[ $u != "$(id -u)" ]] || die "$what: $p is of this account"',
];
let copies = "";
let STARTS = "";
let STOPS_SOON = "";
let STOPS_LATE = "";
let GROUP_RULES = "";

// Another account of this server that is in one of this account's groups, if there is one: it
// stands for a workers' account that shares a group with the owner of the files.
const SHARED: { uid: number; gid: number } | null = (() => {
  const mine = new Set(process.getgroups?.() ?? []);
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const uid = Number(line.split(":")[2]);
    if (!line || !Number.isInteger(uid) || uid === ME.uid || uid === 0) continue;
    try {
      const gids = execFileSync("id", ["-G", String(uid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\s+/).map(Number);
      const gid = gids.find((g) => mine.has(g));
      if (gid !== undefined) return { uid, gid };
    } catch { /* no such account */ }
  }
  return null;
})();

let root = "";
let conf = "";
let ws = "";
let homes = "";
let services = "";
let hook = "";
const tracked: { pid: number; start: string }[] = [];

// Start time (clock ticks since boot) of a live process, "" when gone.
function startOf(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return f[0] === "Z" || f[0] === "X" ? "" : (f[19] ?? "");
  } catch { return ""; }
}
const alive = (pid: number): boolean => startOf(pid) !== "";

// A process of the test (it stays until the test ends it), remembered with its start time.
function start(cmd: string, args: string[]): number {
  const child = spawn(cmd, args, { stdio: "ignore" });
  const pid = child.pid!;
  tracked.push({ pid, start: startOf(pid) });
  return pid;
}

function waitFor(pred: () => boolean, ms = 20_000): Promise<void> {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const tick = (): void => {
      if (pred()) return res();
      if (Date.now() - t0 > ms) return rej(new Error("waitFor timeout"));
      setTimeout(tick, 25);
    };
    tick();
  });
}

function writeConf(extra: string[] = [], omit: string[] = []): void {
  const lines = [
    `DTACH_DIR=${join(root, "dtach")}`, "DTACH_BIN=/usr/bin/dtach", `WORKTREE_ROOT=${join(root, "worktrees")}`,
    `WORKSPACE_DIR=${ws}`, `AGENT_HOME_ROOT=${homes}`, `SERVICES_DIR=${services}`, `AGENT_UID=${NOBODY}`,
  ].filter((l) => !omit.some((k) => l.startsWith(`${k}=`)));
  writeFileSync(conf, ["# test conf", ...lines, ...extra, ""].join("\n"));
}

type Run = { code: number | null; signal: NodeJS.Signals | null; stdout: Buffer; out: string; stderr: string; ms: number };
type RunOpts = { env?: Record<string, string>; helper?: string; hook?: boolean; detached?: boolean };

// Run the helper to completion. With the hook (the default): the test folder and the uid that
// sudo names as the caller's.
function run(args: string[], o: RunOpts = {}): Promise<Run> {
  const t0 = Date.now();
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", CHOIBOT_AGENT_EXEC_CONF: conf };
  if (o.hook !== false) Object.assign(env, { CHOIBOT_AGENT_EXEC_TEST: hook, SUDO_UID: String(ME.uid) });
  return new Promise((res) => {
    const child = spawn(o.helper ?? HELPER, args, { env: { ...env, ...o.env } as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], detached: o.detached === true });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { chunks.push(d); });
    child.stderr.on("data", (d) => { stderr += d; });
    const done = (code: number | null, signal: NodeJS.Signals | null): void => {
      const stdout = Buffer.concat(chunks);
      res({ code, signal, stdout, out: stdout.toString("utf8"), stderr, ms: Date.now() - t0 });
    };
    child.on("error", (e) => { stderr += String(e); done(-1, null); });
    child.on("close", done);
  });
}

// A refusal: exit 2, nothing on stdout, one line on stderr that starts with the helper's name.
function refused(r: Run, why: RegExp, label = ""): void {
  expect([label, r.code, r.out], label).toEqual([label, 2, ""]);
  expect(r.stderr.split("\n").filter(Boolean), `${label}: ${r.stderr}`).toHaveLength(1);
  expect(r.stderr, label).toMatch(/^choibot-agent-exec: /);
  expect(r.stderr.trim(), label).toMatch(why);
}

// The cgroup line that the helper reads, as the unit of the service `name` gives it.
function inUnit(name: string, n: typeof NEW_NAMES = NEW_NAMES): string {
  const cg = cgroupFor(ME.uid, name, n);
  writeFileSync(join(hook, "cgroup"), `0::${cg}\n`);
  return cg;
}

const raw = (fields: string[]): Buffer => Buffer.from(fields.map((f) => `${f}\0`).join(""), "utf8");

// The folder of an approved service, as the console makes it: <root>/<name> (02750) with
// service.run (0440) and files/ (02750; files 0440, the program 0550).
function service(name: string, run: Buffer, files: Record<string, { text: string; mode?: number }> = {}): string {
  const dir = join(services, name);
  mkdirSync(join(dir, "files"), { recursive: true });
  for (const [rel, f] of Object.entries(files)) {
    const p = join(dir, "files", rel);
    mkdirSync(dirname(p), { recursive: true });
    rmSync(p, { force: true });
    writeFileSync(p, f.text);
    chmodSync(p, f.mode ?? 0o440);
    if (dirname(p) !== join(dir, "files")) chmodSync(dirname(p), 0o2750);
  }
  rmSync(join(dir, "service.run"), { force: true });
  writeFileSync(join(dir, "service.run"), run);
  chmodSync(join(dir, "service.run"), 0o440);
  chmodSync(join(dir, "files"), 0o2750);
  chmodSync(dir, 0o2750);
  return dir;
}

// One approved service "demo" in its unit, started with the copy STARTS.
function demo(argv: string[], settings: Record<string, string> = {}, files: Record<string, { text: string; mode?: number }> = {}): string {
  inUnit("demo");
  return service("demo", runFile({ argv, settings }), files);
}
const startDemo = (o: RunOpts = {}): Promise<Run> => run(["svc-run", "demo"], { helper: STARTS, ...o });

const envOf = (out: string): [string, string][] => out.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]);

beforeAll(() => {
  copies = mkdtempSync("/tmp/svc-helper-copies-");
  STARTS = join(copies, "choibot-agent-exec");
  expect(HELPER_TEXT.split(OWNER_RULE)).toHaveLength(2);
  writeFileSync(STARTS, HELPER_TEXT.replace(OWNER_RULE, 'safe_chain "$1" "$2" 1'), { mode: 0o755 });
  mkdirSync(join(copies, "soon"));
  STOPS_SOON = join(copies, "soon", "choibot-agent-exec");
  expect(HELPER_TEXT).toMatch(STOP_STEPS);
  writeFileSync(STOPS_SOON, HELPER_TEXT.replace(STOP_STEPS, "readonly SVC_STOP_STEPS=10"), { mode: 0o755 });
  mkdirSync(join(copies, "late"));
  STOPS_LATE = join(copies, "late", "choibot-agent-exec");
  writeFileSync(STOPS_LATE, HELPER_TEXT.replace(STOP_STEPS, "readonly SVC_STOP_STEPS=600"), { mode: 0o755 });
  mkdirSync(join(copies, "groups"));
  GROUP_RULES = join(copies, "groups", "choibot-agent-exec");
  let text = HELPER_TEXT;
  for (const l of OWNER_LINES) {
    expect(text.split(l), l).toHaveLength(2);
    text = text.replace(l, ":");
  }
  writeFileSync(GROUP_RULES, text, { mode: 0o755 });
});

afterAll(() => {
  if (copies.startsWith("/tmp/svc-helper-copies-")) rmSync(copies, { recursive: true, force: true });
});

beforeEach(() => {
  // In /tmp: every folder above the test's own is of root (the owner and mode rules read them).
  root = realpathSync(mkdtempSync("/tmp/svc-helper-"));
  ws = join(root, "workspace");
  homes = join(root, "homes");
  services = join(root, "services");
  hook = join(root, "hook");
  for (const d of [ws, homes, join(root, "worktrees"), join(root, "dtach"), services, join(services, ".home"), hook, join(hook, "home"), join(hook, "sys")]) mkdirSync(d);
  chmodSync(join(services, ".home"), 0o555);
  chmodSync(services, 0o2750);
  chmodSync(hook, 0o700);
  conf = join(root, "agent-exec.conf");
  writeConf();
});

afterEach(() => {
  for (const t of tracked.splice(0)) {
    if (t.start && startOf(t.pid) === t.start) {
      try { process.kill(t.pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  if (root.startsWith("/tmp/svc-helper-")) {
    // A test may leave a folder that this account cannot enter.
    try { execFileSync("chmod", ["-R", "u+rwX", root], { stdio: "ignore" }); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
  }
});

describe("svc verbs: the config and the account", () => {
  it("svc-run --version prints the contract version", async () => {
    const r = await run(["svc-run", "--version"], { hook: false });
    expect([r.code, r.out, r.stderr]).toEqual([0, `svc-run ${SVC_RUN_VERSION}\n`, ""]);
    expect(r.out).toBe("svc-run 1\n");
  });

  it("each verb refuses when the config has no SERVICES_DIR", async () => {
    writeConf([], ["SERVICES_DIR"]);
    inUnit("demo");
    mkdirSync(join(ws, "app"));
    for (const args of [["svc-run", "--version"], ["svc-run", "demo"], ["svc-stop"], ["svc-pack", join(ws, "app")]]) {
      refused(await run(args), /config: SERVICES_DIR missing \(run strong-setup again\)$/, args.join(" "));
    }
    writeConf(["SERVICES_DIR=services"], ["SERVICES_DIR"]);
    refused(await run(["svc-run", "--version"]), /config: SERVICES_DIR must be an absolute path$/);
  });

  it("each verb refuses for the second account", async () => {
    writeConf([`CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${join(root, "dtach-chief")}`]);
    inUnit("demo");
    service("demo", runFile({ argv: ["env"], settings: {} }));
    mkdirSync(join(homes, "chief", "app"), { recursive: true });
    for (const args of [["svc-pack", join(homes, "chief", "app")], ["svc-pack", ws], ["svc-run", "--version"], ["svc-run", "demo"], ["svc-stop"]]) {
      refused(await run(args, { helper: STARTS }), /verb refused for the persistent agents' account: svc-(pack|run|stop)$/, args.join(" "));
    }
  });

  it("refuses a call with the wrong number of arguments", async () => {
    inUnit("demo");
    for (const args of [["svc-run"], ["svc-run", "demo", "x"], ["svc-stop", "demo"], ["svc-pack"], ["svc-pack", ws, ws]]) {
      refused(await run(args), /usage: svc-(run <name>|stop|pack <folder>)$/, args.join(" "));
    }
  });

  it("the env_keep list of the sudoers example holds no key of the helper's own (test hooks)", () => {
    const text = readFileSync(join(DEPLOY, "choibot-agent-exec.sudoers.example"), "utf8");
    const keep = text.split("\n").filter((l) => l.includes("env_keep"));
    expect(keep.length).toBeGreaterThan(0);
    for (const l of keep) expect(l).not.toMatch(/AGENT_EXEC/);
    // And the helper's own list of the keys that sudo keeps.
    expect(HELPER_TEXT.match(/^readonly ENV_KEEP=\((.*)\)$/m)![1]).not.toMatch(/AGENT_EXEC|SUDO_UID/);
  });

  it("the config example names SERVICES_DIR, not as its last line", () => {
    const lines = readFileSync(join(DEPLOY, "choibot-agent-exec.conf.example"), "utf8").trimEnd().split("\n");
    const at = lines.findIndex((l) => /^#?SERVICES_DIR=\//.test(l));
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(lines.length - 1);
  });
});

describe("svc verbs: the same rules as the console (server/svc/rules.mjs)", () => {
  const list = (name: string): string[] => {
    const m = HELPER_TEXT.match(new RegExp(`^readonly ${name}=\\(([^)]*)\\)$`, "m"));
    expect(m, name).not.toBeNull();
    return m![1].split(/\s+/).filter(Boolean);
  };
  const value = (name: string): string => HELPER_TEXT.match(new RegExp(`^readonly ${name}=(.*)$`, "m"))![1];

  it("holds the refused setting keys and prefixes, the reserved names and the trees", () => {
    expect(list("SVC_REFUSED_KEYS")).toEqual([...REFUSED_ENV_KEYS]);
    expect(list("SVC_REFUSED_PREFIXES")).toEqual([...REFUSED_ENV_PREFIXES]);
    expect(list("SVC_RESERVED_NAMES")).toEqual([...RESERVED_NAMES]);
    expect([...new Set(list("SVC_TREES"))].sort()).toEqual([...new Set([NEW_NAMES.svcSlice, OLD_NAMES.svcSlice].map((s) => s.split("-")[0]))].sort());
  });

  it("holds the contract version, the limits of a start and the limits of a copy", () => {
    expect(value("SVC_RUN_VERSION")).toBe(String(SVC_RUN_VERSION));
    expect(value("SVC_MAX_ARGS")).toBe(String(MAX_ARGS));
    expect(value("SVC_MAX_ARG_BYTES")).toBe(String(MAX_ARG_BYTES));
    expect(value("SVC_MAX_SETTINGS")).toBe(String(MAX_SETTINGS));
    expect(value("SVC_MAX_SETTING_BYTES")).toBe(String(MAX_SETTING_BYTES));
    expect(value("SVC_RUN_FILE_MAX")).toBe(String(RUN_FILE_MAX_BYTES));
    expect(value("SVC_PACK_MAX_ENTRIES")).toBe(String(COPY_MAX_ENTRIES));
    expect(value("SVC_PACK_MAX_BYTES")).toBe(String(COPY_MAX_BYTES));
  });

  it("holds the same shapes of a name, a setting key and a program name", () => {
    const rules = readFileSync(fileURLToPath(new URL("./rules.mjs", import.meta.url)), "utf8");
    const js = (name: string): string => rules.match(new RegExp(`^const ${name} = /(.*)/;$`, "m"))![1];
    const sh = (name: string): string => value(name).replace(/^'|'$/g, "");
    expect(sh("SVC_NAME_RE")).toBe(js("NAME_RE"));
    expect(sh("SVC_KEY_RE")).toBe(js("SETTING_KEY_RE"));
    expect(sh("SVC_BARE_RE")).toBe(js("BARE_RE"));
  });
});

describe("svc verbs: the test folder gives no way around a check", () => {
  it("refuses a test folder that another account can write, that is not of this account, or that is a link", async () => {
    inUnit("demo");
    symlinkSync(hook, join(root, "hook-link"));
    mkdirSync(join(root, "wide"), { mode: 0o700 });
    chmodSync(join(root, "wide"), 0o777);
    mkdirSync(join(root, "group"), { mode: 0o700 });
    chmodSync(join(root, "group"), 0o770);
    for (const dir of [join(root, "wide"), join(root, "group"), "/usr", join(root, "hook-link"), join(root, "none"), conf, "hook", ""]) {
      for (const args of [["svc-run", "demo"], ["svc-stop"], ["svc-pack", ws]]) {
        refused(await run(args, { env: { CHOIBOT_AGENT_EXEC_TEST: dir } }), /CHOIBOT_AGENT_EXEC_TEST: not a folder of this account alone$/, `${dir} ${args[0]}`);
      }
    }
  });

  it("with the test folder, a cgroup line of another unit is still refused", async () => {
    service("demo", runFile({ argv: ["env"], settings: {} }));
    const pid = start("sleep", ["30"]);
    const u = ME.uid;
    const good = cgroupFor(u, "demo", NEW_NAMES);
    mkdirSync(join(hook, "sys", good), { recursive: true });
    writeFileSync(join(hook, "sys", good, "cgroup.procs"), `${pid}\n`);
    const lines = [
      `0::/user.slice/user-${u}.slice/user@${u}.service/app.slice/choibot.service`,
      `0::/user.slice/user-${u}.slice/user@${u}.service/app.slice/choibot-svc-demo.service`,
      `0::/user.slice/user-${u}.slice/user@${u}.service/choibot.slice/choibot-services.slice/choibot-svc-other.service`,
      `0::/user.slice/user-${u}.slice/user@${u}.service/choibot.slice/choibot-services.slice/x-svc-demo.service`,
      `0::/user.slice/user-${u}.slice/user@${u}.service/choibot.slice/x-services.slice/choibot-svc-demo.service`,
      `0::/user.slice/user-${u}.slice/user@${u}.service/x.slice/x-services.slice/x-svc-demo.service`,
      `0::/user.slice/user-${u}.slice/user@${u}.service/choibot.slice/choibot-services.slice/choibot-svc-demo.service/sub`,
      `0::/user.slice/user-${u}.slice/user@${u}.service/choibot.slice/choibot-services.slice/choibot-svc-demo.scope`,
      `0::/user.slice/user-${u + 1}.slice/user@${u + 1}.service/choibot.slice/choibot-services.slice/choibot-svc-demo.service`,
      `0::/system.slice/choibot.slice/choibot-services.slice/choibot-svc-demo.service`,
      `1:name=systemd:${good}`,
      `0::${good} `,
      "",
    ];
    for (const line of lines) {
      writeFileSync(join(hook, "cgroup"), `${line}\n`);
      refused(await run(["svc-run", "demo"], { helper: STARTS }), /svc-run: not in its own unit$/, line);
      // svc-stop takes the unit of any service, so "other" is a unit for it (with no process file).
      const stop = await run(["svc-stop"]);
      if (line.endsWith("choibot-svc-other.service")) {
        expect([stop.code, stop.out, stop.stderr], line).toEqual([0, "", "choibot-agent-exec: svc-stop: the processes of the unit cannot be read (nothing to end)\n"]);
      } else refused(stop, /svc-stop: not in its own unit$/, line);
    }
    // No cgroup file at all, and a caller uid that is no number.
    rmSync(join(hook, "cgroup"));
    refused(await run(["svc-run", "demo"], { helper: STARTS }), /svc-run: not in its own unit$/);
    refused(await run(["svc-stop"]), /svc-stop: not in its own unit$/);
    inUnit("demo");
    for (const uid of ["", "x", `${u} `, `${u}/..`]) {
      refused(await run(["svc-run", "demo"], { helper: STARTS, env: { SUDO_UID: uid } }), /svc-run: not in its own unit$/, `uid '${uid}'`);
      refused(await run(["svc-stop"], { env: { SUDO_UID: uid } }), /svc-stop: not in its own unit$/, `uid '${uid}'`);
    }
    expect(alive(pid)).toBe(true);
  });
});

describe("svc-run and svc-stop: only in the unit of a service (R14)", () => {
  it("with no test folder, both refuse outside a service unit, and svc-stop ends no process", async () => {
    service("demo", runFile({ argv: ["env"], settings: {} }));
    const pid = start("sleep", ["30"]);
    for (const env of [{ SUDO_UID: String(ME.uid) }, {}] as Record<string, string>[]) {
      refused(await run(["svc-run", "demo"], { hook: false, env }), /svc-run: not in its own unit$/);
      refused(await run(["svc-run", "demo"], { hook: false, env, helper: STARTS }), /svc-run: not in its own unit$/);
      refused(await run(["svc-stop"], { hook: false, env }), /svc-stop: not in its own unit$/);
    }
    expect(alive(pid)).toBe(true);
  });
});

describe("svc-run: a clean start (R4, R5)", () => {
  it("the program gets exactly PATH, HOME, LANG, TZ, SERVICE_NAME, SERVICE_DATA and its settings", async () => {
    demo(["env"], { FOO: "bar baz", A_2: "x=y" });
    const r = await startDemo({ env: { LANG: "C.UTF-8", TZ: "Europe/Paris", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: "p", OTHER_KEY: "other", HOME: "/caller/home", PORT: "1" } });
    expect([r.code, r.stderr]).toEqual([0, ""]);
    const data = join(hook, "home", "services", "demo");
    expect(envOf(r.out)).toEqual([
      ["PATH", AGENT_PATH], ["HOME", join(services, ".home")], ["LANG", "C.UTF-8"], ["TZ", "Europe/Paris"],
      ["SERVICE_NAME", "demo"], ["SERVICE_DATA", data], ["A_2", "x=y"], ["FOO", "bar baz"],
    ]);
    // The data folder is new, of this account, and private; so is the folder that holds it.
    for (const d of [data, dirname(data)]) expect([statSync(d).isDirectory(), statSync(d).mode & 0o7777, statSync(d).uid]).toEqual([true, 0o700, ME.uid]);
  });

  it("gives PATH from the config, and LANG and TZ only when they are set and plain", async () => {
    writeConf(["AGENT_PATH=/usr/bin:/bin"]);
    demo(["env"]);
    let r = await startDemo();
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(envOf(r.out).map(([k]) => k)).toEqual(["PATH", "HOME", "SERVICE_NAME", "SERVICE_DATA"]);
    expect(envOf(r.out)[0]).toEqual(["PATH", "/usr/bin:/bin"]);
    r = await startDemo({ env: { LANG: "C\u0001", TZ: "UTC\u001b[31m" } });
    expect(envOf(r.out).map(([k]) => k)).toEqual(["PATH", "HOME", "SERVICE_NAME", "SERVICE_DATA"]);
    r = await startDemo({ env: { LANG: "", TZ: "UTC" } });
    expect(envOf(r.out).map(([k]) => k)).toEqual(["PATH", "HOME", "TZ", "SERVICE_NAME", "SERVICE_DATA"]);
  });

  it("starts in files/, with the empty read-only HOME, with no new privileges, and keeps an old data folder", async () => {
    const data = join(hook, "home", "services", "demo");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    writeFileSync(join(data, "state"), "kept");
    demo(["sh", "-c", 'pwd; echo "$HOME"; stat -c %a "$HOME"; ls -A "$HOME" | wc -l; grep NoNewPrivs /proc/self/status; cat "$SERVICE_DATA/state"']);
    const r = await startDemo();
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(r.out.split("\n")).toEqual([join(services, "demo", "files"), join(services, ".home"), "555", "0", "NoNewPrivs:\t1", "kept"]);
  });

  it("sets a data folder that has another mode to 0700, and the folder that holds it", async () => {
    const parent = join(hook, "home", "services");
    const data = join(parent, "demo");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "state"), "kept");
    const modes = (): string[] => [parent, data].map((d) => (statSync(d).mode & 0o7777).toString(8));
    demo(["sh", "-c", 'stat -c %a "$SERVICE_DATA" "$SERVICE_DATA/.."; cat "$SERVICE_DATA/state"']);
    for (const [p, d] of [[0o755, 0o755], [0o700, 0o777], [0o2775, 0o750], [0o500, 0o000]]) {
      chmodSync(parent, 0o700);
      chmodSync(data, d);
      chmodSync(parent, p);
      const r = await startDemo();
      expect([r.code, r.stderr, r.out], `${p.toString(8)} ${d.toString(8)}`).toEqual([0, "", "700\n700\nkept"]);
      expect(modes()).toEqual(["700", "700"]);
    }
  });

  // Only where python3 is: no other program can stand for Python's own load path. That HOME is
  // the empty folder nobody can write, and that no PYTHON* setting passes, have tests of their
  // own that run on every server.
  it.skipIf(!HAS_PYTHON)("a Python program has no user site folder on its load path", async () => {
    demo(["python3", "-c", "import os, site, sys; print(site.getusersitepackages() in sys.path); print(site.getusersitepackages().startswith(os.environ['HOME'] + '/')); print('' in sys.path or os.getcwd() in sys.path)"]);
    const r = await startDemo();
    expect([r.code, r.stderr]).toEqual([0, ""]);
    // Not on the path; it would be inside HOME (which nobody can write); "-c" puts the cwd (files/) there.
    expect(r.out.split("\n").slice(0, 3)).toEqual(["False", "True", "True"]);
  });

  it("runs a program of the copy by its relative path, with its arguments as they are", async () => {
    const dir = demo(["./run.sh", "a b", "", "--x=data.txt", "é"], {}, {
      "run.sh": { text: '#!/bin/sh\nprintf "%s|" "$0" "$@"; cat data.txt\n', mode: 0o550 }, "data.txt": { text: "data\n" },
    });
    let r = await startDemo();
    expect([r.code, r.stderr, r.out]).toEqual([0, "", `${dir}/files/run.sh|a b||--x=data.txt|é|data\n`]);
    service("demo", runFile({ argv: ["bin/tool", `${dir}/files/data.txt`, `${dir}/files`], settings: {} }), {
      "bin/tool": { text: '#!/bin/sh\ncat "$1"; echo "$2"\n', mode: 0o550 }, "data.txt": { text: "data\n" },
    });
    r = await startDemo();
    expect([r.code, r.stderr, r.out]).toEqual([0, "", `data\n${dir}/files\n`]);
  });

  it("takes a unit of the tree with the old names too", async () => {
    service("demo", runFile({ argv: ["echo", "ok"], settings: {} }));
    inUnit("demo", OLD_NAMES);
    expect(await startDemo()).toMatchObject({ code: 0, out: "ok\n", stderr: "" });
  });

  it("counts a value in bytes: 1024 bytes pass, more are refused", async () => {
    demo(["env"], { V: "é".repeat(512) });
    const r = await startDemo();
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(envOf(r.out).at(-1)).toEqual(["V", "é".repeat(512)]);
    service("demo", raw(["1", "1", "env", "1", `V=${"é".repeat(512)}x`]));
    refused(await startDemo(), /svc-run: a setting is refused: V$/);
  });
});

describe("svc-run: what it refuses (R2, R4)", () => {
  const one = (fields: string[]): Promise<Run> => {
    inUnit("demo");
    service("demo", raw(fields));
    return startDemo();
  };

  it("refuses each key of the list, each prefix, and a setting of another form", async () => {
    for (const k of REFUSED_ENV_KEYS) refused(await one(["1", "1", "env", "1", `${k}=x`]), /svc-run: a setting is refused(: [A-Z0-9_]+)?$/, k);
    for (const p of REFUSED_ENV_PREFIXES) {
      for (const k of [p, `${p}X`]) refused(await one(["1", "1", "env", "1", `${k}=x`]), /svc-run: a setting is refused: [A-Z0-9_]+$/, k);
    }
    refused(await one(["1", "1", "env", "1", "LD_PRELOAD=x"]), /svc-run: a setting is refused: LD_PRELOAD$/);
    refused(await one(["1", "1", "env", "2", "FOO=1", "PYTHONPATH=x"]), /svc-run: a setting is refused: PYTHONPATH$/);
    const bad = ["foo=1", "1A=1", "A-B=1", "A B=1", "=1", "FOO", "", `${"A".repeat(65)}=1`, "A=a\u0001b", "A=a\tb", "A=a\nb", "A=\u007f", "A\n=1"];
    for (const kv of bad) refused(await one(["1", "1", "env", "1", kv]), /svc-run: a setting is refused(: [A-Z0-9_]+)?$/, JSON.stringify(kv));
    refused(await one(["1", "1", "env", "2", "A=1", "A=2"]), /svc-run: a setting is refused: A$/);
    refused(await one(["1", "1", "env", "33", ...Array.from({ length: 33 }, (_, i) => `K${i}=1`)]), /svc-run: service\.run is not in the known form$/);
    // The largest count passes.
    const r = await one(["1", "1", "env", "32", ...Array.from({ length: 32 }, (_, i) => `K${i}=1`)]);
    expect([r.code, envOf(r.out).length]).toEqual([0, 4 + 32]);
  }, 120_000);

  it("refuses a version of service.run that it does not know, and a file that is not whole", async () => {
    const form = /svc-run: service\.run is not in the known form$/;
    refused(await one(["2", "1", "env", "0"]), /svc-run: service\.run has a version that this helper does not know$/);
    for (const v of ["", "01", "1 ", "x", "10"]) refused(await one([v, "1", "env", "0"]), /svc-run: service\.run has a version that this helper does not know$/, `version '${v}'`);
    for (const fields of [["1"], ["1", "1"], ["1", "1", "env"], ["1", "2", "env", "0"], ["1", "0", "0"], ["1", "65", ...Array(65).fill("env"), "0"], ["1", "x", "env", "0"], ["1", "1", "env", "x"], ["1", "1", "env", "1"], ["1", "1", "env", "0", "more"], ["1", "1", "env", "0", ""]]) {
      refused(await one(fields), form, JSON.stringify(fields).slice(0, 60));
    }
    // No NUL after the last field, no byte at all, and bytes after the last field.
    const good = raw(["1", "1", "env", "0"]);
    for (const [label, bytes] of [["cut", good.subarray(0, good.length - 1)], ["empty", Buffer.alloc(0)], ["tail", Buffer.concat([good, Buffer.from("x")])]] as [string, Buffer][]) {
      inUnit("demo");
      service("demo", bytes);
      refused(await startDemo(), label === "empty" ? /svc-run: service\.run has a version that this helper does not know$/ : form, label);
    }
    // 64 arguments pass.
    const r = await one(["1", "64", "echo", ...Array(63).fill("a"), "0"]);
    expect([r.code, r.out.trim().split(" ").length]).toEqual([0, 63]);
  }, 120_000);

  it("refuses a program that is not a plain name on the agents' PATH or a file of the copy", async () => {
    const prog = /svc-run: the program is refused$/;
    refused(await one(["1", "2", "cat", "/etc/hostname", "0"]), /svc-run: an argument names a path outside the copy$/);
    for (const a of [`${services}/demo/files/../service.run`, `${services}/demo/files/`, `${services}/demo/files//x`, `${services}/demo/files/./x`, `${services}/demo`, `${services}/demo/filesx`, "/"]) {
      refused(await one(["1", "2", "cat", a, "0"]), /svc-run: an argument names a path outside the copy$/, a);
    }
    for (const p of ["/bin/cat", "/usr/bin/env", "-n", "--help", ".", "..", "", "a b", "é", "x".repeat(65), "../x", "a/../../x", "./", "bin/", "/", "a//b", "./../service.run"]) {
      refused(await one(["1", "1", p, "0"]), prog, `'${p}'`);
    }
    refused(await one(["1", "1", "no-such-program-here", "0"]), /svc-run: the program is not on the agents' PATH$/);
    for (const a of ["a\u0001b", "a\nb", "\u001b[2J", "x".repeat(4097)]) refused(await one(["1", "2", "echo", a, "0"]), /svc-run: an argument is refused$/, JSON.stringify(a).slice(0, 20));
  }, 120_000);

  it("has the console's rule for an argument: no path outside the copy, as the argument or as the value after its first =", async () => {
    const copy = join(services, "demo", "files");
    const OUTSIDE = "an absolute path outside the program's folder";
    const DOTS = 'a path with a ".." part';
    const cases: [string, string | null][] = [
      ["../x", DOTS], ["a/../../x", DOTS], ["--config=../x", DOTS], ["-o=a/../../x", DOTS], ["..", DOTS], ["a/..", DOTS], ["x=..", DOTS],
      ["../../../../home/agent/x.py", DOTS], ["--a=b/../c", DOTS], [`--config=${copy}/../service.run`, DOTS],
      ["--config=/abs/outside", OUTSIDE], ["--config=/etc/hostname", OUTSIDE], ["-o=/", OUTSIDE], ["=/etc/hostname", OUTSIDE],
      [`--config=${copy}x`, OUTSIDE], [`--config=${copy}//x`, OUTSIDE], [`--config=${copy}/`, OUTSIDE], [`${copy}/../service.run`, OUTSIDE],
      ["--config=files-relative.toml", null], ["--level=..ok", null], ["..x", null], ["x..", null], ["a/..b/c", null], ["--range=1..5", null],
      ["...", null], ["a=b=c", null], ["=", null], [`--config=${copy}/data.txt`, null], [`--dir=${copy}`, null], [copy, null],
    ];
    const lines: Record<string, RegExp> = { [OUTSIDE]: /svc-run: an argument names a path outside the copy$/, [DOTS]: /svc-run: an argument names a path with a "\.\." part$/ };
    for (const [a, why] of cases) {
      expect(checkArgv(["echo", a], copy, new Set()), a).toBe(why === null ? null : `argument 1: ${why}`);
      if (why !== null) refused(await one(["1", "2", "echo", a, "0"]), lines[why], a);
    }
    // What the rule takes reaches the program as it is.
    const taken = cases.filter(([, why]) => why === null).map(([a]) => a);
    demo(["./args.sh", ...taken], {}, { "args.sh": { text: '#!/bin/sh\nprintf "%s\\n" "$@"\n', mode: 0o550 } });
    const r = await startDemo();
    expect([r.code, r.stderr, r.out]).toEqual([0, "", taken.map((a) => `${a}\n`).join("")]);
  }, 120_000);

  it("has the console's rule for a space in an argument: the plain one only", async () => {
    const copy = join(services, "demo", "files");
    const span = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    for (const c of [0x85, 0xa0, 0x1680, ...span(0x2000, 0x200a), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]) {
      const a = `a${String.fromCodePoint(c)}b`;
      const label = `U+${c.toString(16)}`;
      expect(checkArgv(["echo", a], copy, new Set()), label).not.toBeNull();
      refused(await one(["1", "2", "echo", a, "0"]), /svc-run: an argument is refused$/, label);
    }
    // Both take the characters whose bytes are next to these ones, and the program gets them as they are.
    const taken = ["a b", " ", "a  b", "é", "à", "\u00a1", "\u1681", "\u2010", "\u2027", "\u2030", "\u205e", "\u3001", "\u4e80", "\u{1f680}"];
    for (const a of taken) expect(checkArgv(["echo", a], copy, new Set()), a).toBeNull();
    demo(["./args.sh", ...taken], {}, { "args.sh": { text: '#!/bin/sh\nprintf "%s\\n" "$@"\n', mode: 0o550 } });
    const r = await startDemo();
    expect([r.code, r.stderr, r.out]).toEqual([0, "", taken.map((a) => `${a}\n`).join("")]);
  }, 120_000);

  it("refuses a program of the copy that is not a plain file this account can run", async () => {
    inUnit("demo");
    const files = { "run.sh": { text: "#!/bin/sh\necho ran\n", mode: 0o550 }, "data.txt": { text: "x" }, "sub/x": { text: "x" } };
    const dir = service("demo", runFile({ argv: ["./data.txt"], settings: {} }), files);
    refused(await startDemo(), /svc-run: the program is not a file that this account can run$/, "no x bit");
    service("demo", runFile({ argv: ["./sub"], settings: {} }), files);
    refused(await startDemo(), /svc-run: the program is not a file that this account can run$/, "a folder");
    service("demo", runFile({ argv: ["./none"], settings: {} }), files);
    refused(await startDemo(), /svc-run: the program is not a file that this account can run$/, "missing");
    symlinkSync("run.sh", join(dir, "files", "link"));
    service("demo", runFile({ argv: ["./link"], settings: {} }), files);
    refused(await startDemo(), /svc-run: the program is not a file that this account can run$/, "a link");
    rmSync(join(dir, "files", "link"));
    symlinkSync("/usr/bin", join(dir, "files", "out"));
    service("demo", runFile({ argv: ["out/env"], settings: {} }), files);
    refused(await startDemo(), /svc-run: the program is not a file that this account can run$/, "through a link");
    rmSync(join(dir, "files", "out"));
    chmodSync(join(dir, "files", "run.sh"), 0o570);
    service("demo", runFile({ argv: ["./run.sh"], settings: {} }));
    refused(await startDemo(), /svc-run: the program: its group or every account can write \S+\/files\/run\.sh$/, "group write");
  });

  it("refuses a name that the rules refuse", async () => {
    const u = ME.uid;
    for (const name of ["agents", "choibot", "services", "a", "Demo", "9lives", "a_b", "a.b", "x".repeat(32), "-a", "demo/../demo", "demo\n", "", "--version2", "*"]) {
      mkdirSync(join(hook, "sys"), { recursive: true });
      writeFileSync(join(hook, "cgroup"), `0::/user.slice/user-${u}.slice/user@${u}.service/choibot.slice/choibot-services.slice/choibot-svc-${name}.service\n`);
      refused(await run(["svc-run", name], { helper: STARTS }), /svc-run: (the name is refused|not in its own unit)$/, JSON.stringify(name));
    }
    // A reserved name passes the unit rule (the line is its unit's), then the name rule stops it.
    writeFileSync(join(hook, "cgroup"), `0::/user.slice/user-${u}.slice/user@${u}.service/choibot.slice/choibot-services.slice/choibot-svc-agents.service\n`);
    refused(await run(["svc-run", "agents"], { helper: STARTS }), /svc-run: the name is refused$/);
    refused(await run(["svc-stop"]), /svc-stop: not in its own unit$/);
  });

  it("refuses a service with no folder, no service.run or no files/", async () => {
    inUnit("demo");
    refused(await startDemo(), /svc-run: \S+\/services\/demo\/service\.run cannot be read$/);
    const dir = service("demo", runFile({ argv: ["env"], settings: {} }));
    rmSync(join(dir, "service.run"));
    refused(await startDemo(), /svc-run: \S+\/service\.run cannot be read$/);
    mkdirSync(join(dir, "service.run"));
    refused(await startDemo(), /svc-run: service\.run is not a plain file$/);
    rmSync(join(dir, "service.run"), { recursive: true });
    service("demo", runFile({ argv: ["env"], settings: {} }));
    rmSync(join(dir, "files"), { recursive: true });
    refused(await startDemo(), /svc-run: \S+\/files cannot be read$/);
    writeFileSync(join(dir, "files"), "", { mode: 0o440 });
    refused(await startDemo(), /svc-run: files is not a folder$/);
  });

  it("refuses a link in the place of service.run, files/, HOME or the folder of the service, with a line that says so", async () => {
    const dir = demo(["env"]);
    expect((await startDemo()).code).toBe(0);
    const swap = async (path: string, why: RegExp): Promise<void> => {
      const kept = `${path}.kept`;
      execFileSync("mv", [path, kept]);
      for (const to of [kept, join(root, "nowhere")]) {
        symlinkSync(to, path);
        refused(await startDemo(), why, `${path} -> ${to}`);
        rmSync(path);
      }
      execFileSync("mv", [kept, path]);
    };
    await swap(join(dir, "service.run"), /svc-run: service\.run is a link$/);
    await swap(join(dir, "files"), /svc-run: files is a link$/);
    await swap(join(services, ".home"), /svc-run: HOME is a link$/);
    await swap(dir, /svc-run: the folder of the service is a link$/);
    expect((await startDemo()).code).toBe(0);
  });
});

describe("svc-run: only the console writes what starts (R2, R5)", () => {
  it("as it is, the helper refuses a service.run that its own account owns", async () => {
    demo(["env"]);
    // The helper's account stands for the agents' account: it owns the file.
    refused(await run(["svc-run", "demo"]), /svc-run: \S+\/services\/demo\/service\.run is of this account$/);
  });

  it("refuses a service.run of the workers' account of the config", async () => {
    writeConf([`AGENT_UID=${ME.uid}`], ["AGENT_UID"]);
    demo(["env"]);
    refused(await startDemo(), /svc-run: \S+\/services\/demo\/service\.run is of the workers' account$/);
    refused(await run(["svc-run", "demo"]), /svc-run: \S+\/services\/demo\/service\.run is of the workers' account$/);
  });

  it("refuses a service.run, a copy folder, a service folder, a root or a HOME that its group or every account can write", async () => {
    const dir = demo(["env"]);
    const cases: [string, number, number, RegExp][] = [
      [join(dir, "service.run"), 0o446, 0o440, /svc-run: every account can write \S+\/service\.run$/],
      [join(dir, "service.run"), 0o460, 0o440, /svc-run: its group or every account can write \S+\/service\.run$/],
      [join(dir, "files"), 0o2770, 0o2750, /svc-run: its group or every account can write \S+\/files$/],
      [join(dir, "files"), 0o2757, 0o2750, /svc-run: every account can write \S+\/files$/],
      [dir, 0o2770, 0o2750, /svc-run: its group or every account can write \S+\/services\/demo$/],
      [dir, 0o2752, 0o2750, /svc-run: every account can write \S+\/services\/demo$/],
      [services, 0o2770, 0o2750, /svc-run: its group or every account can write \S+\/services$/],
      [services, 0o2752, 0o2750, /svc-run: every account can write \S+\/services$/],
      [join(services, ".home"), 0o575, 0o555, /svc-run: its group or every account can write \S+\/\.home$/],
      [join(services, ".home"), 0o557, 0o555, /svc-run: every account can write \S+\/\.home$/],
    ];
    for (const [path, mode, back, why] of cases) {
      chmodSync(path, mode);
      refused(await startDemo(), why, `${path} ${mode.toString(8)}`);
      chmodSync(path, back);
    }
    expect((await startDemo()).code).toBe(0);
  });

  it("refuses a service.run and a copy folder that the workers' account, or its own account, can write through a group", async () => {
    const dir = demo(["env"]);
    const paths: [string, number, number][] = [[join(dir, "service.run"), 0o460, 0o440], [join(dir, "files"), 0o2770, 0o2750]];
    const groupCase = async (gid: number, helper: string, why: RegExp): Promise<void> => {
      for (const [path, mode, back] of paths) {
        chownSync(path, ME.uid, gid);
        chmodSync(path, mode);
        refused(await run(["svc-run", "demo"], { helper }), why, path);
        chmodSync(path, back);
      }
      expect((await run(["svc-run", "demo"], { helper })).code).toBe(0);
    };
    // The group of the files is a group of the workers' account of the config: here that
    // account is this one, and the copy has the owner lines off.
    writeConf([`AGENT_UID=${ME.uid}`], ["AGENT_UID"]);
    await groupCase(ME.gid, GROUP_RULES, /svc-run: the workers' account can write \S+ \(its group\)$/);
    // The group of the files is a group of the helper's own account, not of the workers' account.
    writeConf();
    await groupCase(ME.gid, GROUP_RULES, /svc-run: this account can write \S+ \(its group\)$/);
    // One more proof where this server has another account in a group of this account: that
    // account as the workers' account, with the owner line for it in place.
    if (SHARED) {
      writeConf([`AGENT_UID=${SHARED.uid}`], ["AGENT_UID"]);
      await groupCase(SHARED.gid, STARTS, /svc-run: the workers' account can write \S+ \(its group\)$/);
    }
  }, 120_000);

  it("refuses a HOME that is not an empty folder", async () => {
    demo(["env"]);
    const home = join(services, ".home");
    chmodSync(home, 0o755);
    writeFileSync(join(home, ".profile"), "");
    chmodSync(home, 0o555);
    refused(await startDemo(), /svc-run: HOME is not an empty folder$/);
    chmodSync(home, 0o755);
    rmSync(home, { recursive: true });
    refused(await startDemo(), /svc-run: \S+\/\.home cannot be read$/);
    writeFileSync(home, "", { mode: 0o444 });
    refused(await startDemo(), /svc-run: HOME is not an empty folder$/);
  });

  it("refuses a PATH folder that another account than root can change", async () => {
    demo(["env"]);
    mkdirSync(join(root, "tools"), { mode: 0o755 });
    writeConf([`AGENT_PATH=${join(root, "tools")}:/usr/bin:/bin`]);
    // With the copy (this account may own a folder): a folder that every account can write.
    chmodSync(join(root, "tools"), 0o777);
    refused(await startDemo(), /svc-run: AGENT_PATH: every account can write \S+\/tools$/);
    chmodSync(join(root, "tools"), 0o755);
    expect((await startDemo()).code).toBe(0);
    // A folder that is not there yet: the folder above it is the one that counts.
    writeConf([`AGENT_PATH=/usr/bin:${join(root, "wide", "bin")}`]);
    mkdirSync(join(root, "wide"));
    chmodSync(join(root, "wide"), 0o777);
    refused(await startDemo(), /svc-run: AGENT_PATH: every account can write \S+\/wide$/);
    for (const p of ["bin:/usr/bin", "/usr/bin::/bin", ":/usr/bin", "/usr/bin:", "/usr/bin:./x"]) {
      writeConf([`AGENT_PATH=${p}`]);
      refused(await startDemo(), /svc-run: AGENT_PATH holds an entry that is not an absolute path$/, p);
    }
  });

  it("runs the real file of a program that a PATH folder holds as a link, and checks the folders of that file", async () => {
    const tools = join(root, "tools");
    const other = join(root, "other");
    mkdirSync(tools, { mode: 0o755 });
    mkdirSync(other, { mode: 0o755 });
    writeFileSync(join(other, "real-tool"), '#!/bin/sh\necho "$0"\n', { mode: 0o755 });
    symlinkSync(join(other, "real-tool"), join(tools, "tool"));
    writeConf([`AGENT_PATH=${tools}:/usr/bin:/bin`]);
    demo(["tool"]);
    // The file that the checks read is the file that runs: not the link.
    const r = await startDemo();
    expect([r.code, r.stderr, r.out]).toEqual([0, "", `${join(other, "real-tool")}\n`]);
    // The folder of the real file is outside AGENT_PATH: the owner and mode rules read it too.
    chmodSync(other, 0o777);
    refused(await startDemo(), /svc-run: the program: every account can write \S+\/other$/);
    chmodSync(other, 0o755);
    chmodSync(join(other, "real-tool"), 0o757);
    refused(await startDemo(), /svc-run: the program: every account can write \S+\/other\/real-tool$/);
    chmodSync(join(other, "real-tool"), 0o755);
    // A link to a link: the last file counts.
    rmSync(join(tools, "tool"));
    symlinkSync(join(other, "hop"), join(tools, "tool"));
    symlinkSync("real-tool", join(other, "hop"));
    expect((await startDemo()).out).toBe(`${join(other, "real-tool")}\n`);
    rmSync(join(other, "real-tool"));
    refused(await startDemo(), /svc-run: the program is not on the agents' PATH$/, "a link to nothing");
  });

  it("refuses a data folder that is a link, not a folder, or inside a folder that is a link", async () => {
    demo(["env"]);
    const parent = join(hook, "home", "services");
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), parent);
    refused(await startDemo(), /svc-run: the data folder is not a folder of this account$/, "parent link");
    rmSync(parent);
    mkdirSync(parent, { mode: 0o700 });
    symlinkSync(join(root, "elsewhere"), join(parent, "demo"));
    refused(await startDemo(), /svc-run: the data folder is not a folder of this account$/, "link");
    rmSync(join(parent, "demo"));
    writeFileSync(join(parent, "demo"), "");
    refused(await startDemo(), /svc-run: the data folder is not a folder of this account$/, "file");
    rmSync(join(parent, "demo"));
    expect((await startDemo()).code).toBe(0);
    // A home that is not there: nothing is made.
    rmSync(join(hook, "home"), { recursive: true });
    refused(await startDemo(), /svc-run: the data folder is not a folder of this account$/, "no home");
  });
});

describe("svc-stop: the processes of its unit (R9)", () => {
  // The process file of the unit's cgroup, in the test folder.
  function procs(pids: (number | string)[], name = "demo"): string {
    const cg = inUnit(name);
    mkdirSync(join(hook, "sys", cg), { recursive: true });
    const file = join(hook, "sys", cg, "cgroup.procs");
    writeFileSync(file, pids.map((p) => `${p}\n`).join(""));
    return file;
  }

  it("ends the processes of this account in the list, skips a process of another account, and exits 0", async () => {
    const a = start("sleep", ["30"]);
    const b = start("sleep", ["30"]);
    const other = start("sleep", ["30"]);
    procs([a, 1, b]);
    // The copy that waits 60 s for a process that does not end: pid 1 does not end.
    const r = await run(["svc-stop"], { helper: STOPS_LATE });
    expect([r.code, r.out, r.stderr]).toEqual([0, "", ""]);
    await waitFor(() => !alive(a) && !alive(b));
    // Half of that wait, at most: pid 1 was no target.
    expect(r.ms).toBeLessThan(30_000);
    expect(alive(other)).toBe(true);
    expect(alive(1)).toBe(true);
  }, 120_000);

  it("with only a process of another account, or none, it exits 0 at once", async () => {
    // A process of another account that is not above the test (a signal of this account never
    // reaches it): were it in the list of processes to end, svc-stop would wait its full time.
    const above = new Set<number>();
    for (let p = process.pid; p > 0;) {
      above.add(p);
      const stat = readFileSync(`/proc/${p}/stat`, "utf8");
      p = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    }
    const foreign = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number).find((p) => {
      if (above.has(p)) return false;
      try { return Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/status`, "utf8"))![1]) !== ME.uid; } catch { return false; }
    });
    expect(foreign, "a process of another account on this server").toBeDefined();
    for (const list of [[1], [foreign!], [1, foreign!], []]) {
      procs(list);
      // The copy that waits 60 s for a process that does not end.
      const r = await run(["svc-stop"], { helper: STOPS_LATE });
      expect([r.code, r.out, r.stderr]).toEqual([0, "", ""]);
      expect(r.ms).toBeLessThan(30_000);
    }
  }, 180_000);

  it("never signals itself or a process above it", async () => {
    const a = start("sleep", ["30"]);
    const file = procs([a]);
    // The shell adds its own pid to the list and then becomes the helper: the helper is in its own list.
    const self = await new Promise<{ code: number | null; signal: string | null }>((res) => {
      const c = spawn("/bin/sh", ["-c", 'echo $$ >> "$1"; exec "$0" svc-stop', HELPER, file], {
        env: { PATH: "/usr/bin:/bin", CHOIBOT_AGENT_EXEC_CONF: conf, CHOIBOT_AGENT_EXEC_TEST: hook, SUDO_UID: String(ME.uid) } as unknown as NodeJS.ProcessEnv, stdio: "ignore",
      });
      tracked.push({ pid: c.pid!, start: startOf(c.pid!) });
      c.on("close", (code, signal) => res({ code, signal }));
    });
    expect(self).toEqual({ code: 0, signal: null });
    await waitFor(() => !alive(a));
    // The shell adds its own pid and waits for the helper: the shell is above the helper.
    const b = start("sleep", ["30"]);
    procs([b]);
    const above = await new Promise<{ code: number | null; signal: string | null; out: string }>((res) => {
      const c = spawn("/bin/sh", ["-c", 'echo $$ >> "$1"; "$0" svc-stop; echo "rc=$?"', HELPER, file], {
        env: { PATH: "/usr/bin:/bin", CHOIBOT_AGENT_EXEC_CONF: conf, CHOIBOT_AGENT_EXEC_TEST: hook, SUDO_UID: String(ME.uid) } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "ignore"],
      });
      tracked.push({ pid: c.pid!, start: startOf(c.pid!) });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.on("close", (code, signal) => res({ code, signal, out }));
    });
    expect(above).toEqual({ code: 0, signal: null, out: "rc=0\n" });
    await waitFor(() => !alive(b));
  });

  it("ends a process that does not end on TERM, after the wait", async () => {
    const stubborn = start("/bin/sh", ["-c", 'trap "" TERM; exec sleep 30']);
    const a = start("sleep", ["30"]);
    procs([stubborn, a]);
    // Let the shell set its trap and become sleep.
    await waitFor(() => { try { return readFileSync(`/proc/${stubborn}/cmdline`, "utf8").startsWith("sleep\0"); } catch { return false; } });
    const r = await run(["svc-stop"], { helper: STOPS_SOON });
    expect([r.code, r.out, r.stderr]).toEqual([0, "", ""]);
    await waitFor(() => !alive(stubborn) && !alive(a));
    // The copy waits 1 s (10 steps) before its KILL. A load on the server only adds time.
    expect(r.ms).toBeGreaterThanOrEqual(500);
  });

  it("takes only whole process numbers above 1 from the list", async () => {
    const a = start("sleep", ["30"]);
    const keep = start("sleep", ["30"]);
    procs(["0", "x", `${keep}x`, ` ${a}`, "", `0${keep}`, a]);
    // In its own process group: a wrong signal to "0" could reach only the helper itself.
    const r = await run(["svc-stop"], { detached: true });
    expect([r.code, r.signal, r.out, r.stderr]).toEqual([0, null, "", ""]);
    await waitFor(() => !alive(a));
    expect(alive(keep)).toBe(true);
  });

  it("exits 0 with one line when the process file of its unit cannot be read: there is nothing to end", async () => {
    const line = "choibot-agent-exec: svc-stop: the processes of the unit cannot be read (nothing to end)\n";
    const cg = inUnit("demo");
    let r = await run(["svc-stop"]);
    expect([r.code, r.signal, r.out, r.stderr]).toEqual([0, null, "", line]);
    // A file that this account cannot read, with a live process of the test in it.
    const a = start("sleep", ["30"]);
    mkdirSync(join(hook, "sys", cg), { recursive: true });
    writeFileSync(join(hook, "sys", cg, "cgroup.procs"), `${a}\n`);
    chmodSync(join(hook, "sys", cg, "cgroup.procs"), 0o000);
    r = await run(["svc-stop"]);
    expect([r.code, r.signal, r.out, r.stderr]).toEqual([0, null, "", line]);
    expect(alive(a)).toBe(true);
  });

  it("takes the unit of the tree with the old names", async () => {
    const a = start("sleep", ["30"]);
    const cg = inUnit("demo", OLD_NAMES);
    mkdirSync(join(hook, "sys", cg), { recursive: true });
    writeFileSync(join(hook, "sys", cg, "cgroup.procs"), `${a}\n`);
    expect(await run(["svc-stop"])).toMatchObject({ code: 0, stderr: "" });
    await waitFor(() => !alive(a));
  });
});

describe("svc-pack: the stream of a folder (R8)", () => {
  type Entry = { type: "d"; path: string } | { type: "f"; path: string; bytes: Buffer };
  // Read a stream back: "svcpack 1", then "d <path>" or "f <size> <path>" + size bytes, then "end <entries> <bytes>".
  function parse(buf: Buffer): { entries: Entry[]; end: [number, number] } {
    let at = 0;
    const line = (): string => {
      const nl = buf.indexOf(0x0a, at);
      if (nl < 0) throw new Error(`no line end at ${at}`);
      const s = buf.subarray(at, nl).toString("utf8");
      at = nl + 1;
      return s;
    };
    if (line() !== "svcpack 1") throw new Error("bad header");
    const entries: Entry[] = [];
    for (;;) {
      const l = line();
      const end = /^end (\d+) (\d+)$/.exec(l);
      if (end) {
        if (at !== buf.length) throw new Error("bytes after the end line");
        return { entries, end: [Number(end[1]), Number(end[2])] };
      }
      const f = /^f (\d+) (.+)$/.exec(l);
      if (f) {
        const size = Number(f[1]);
        if (at + size > buf.length) throw new Error("short file");
        entries.push({ type: "f", path: f[2], bytes: buf.subarray(at, at + size) });
        at += size;
        continue;
      }
      const d = /^d (.+)$/.exec(l);
      if (!d) throw new Error(`bad line: ${l.slice(0, 40)}`);
      entries.push({ type: "d", path: d[1] });
    }
  }
  const pack = (dir: string, o: RunOpts = {}): Promise<Run> => run(["svc-pack", dir], { hook: false, ...o });

  it("gives a stream that reads back byte for byte", async () => {
    const dir = join(ws, "app");
    const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const big = Buffer.alloc(300_000, "end\nf 1 x\nsvcpack 1\n");
    const want: Record<string, Buffer | null> = {
      "run.sh": Buffer.from("#!/bin/sh\necho hi\n"), "empty": Buffer.alloc(0), "all.bin": all, "big.txt": big,
      "sub": null, "sub/deep": null, "sub/deep/a b é.txt": Buffer.from("no line end"), "sub/-n": Buffer.from("x\n"), "empty-dir": null,
      "end 1 2": Buffer.from("a name like a line\n"), ".hidden": Buffer.from("h"),
    };
    mkdirSync(dir);
    for (const [p, b] of Object.entries(want)) {
      if (b === null) mkdirSync(join(dir, p));
      else writeFileSync(join(dir, p), b);
    }
    // The modes of the folder do not go into the stream.
    chmodSync(join(dir, "run.sh"), 0o4755);
    chmodSync(join(dir, "sub"), 0o2777);
    const r = await pack(dir);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(r.stdout.subarray(0, 10).toString()).toBe("svcpack 1\n");
    const got = parse(r.stdout);
    expect(Object.fromEntries(got.entries.map((e) => [e.path, e.type === "f" ? e.bytes.toString("base64") : null])))
      .toEqual(Object.fromEntries(Object.entries(want).map(([p, b]) => [p, b === null ? null : b.toString("base64")])));
    expect(got.entries).toHaveLength(Object.keys(want).length);
    expect(got.end).toEqual([Object.keys(want).length, Object.values(want).reduce((n, b) => n + (b?.length ?? 0), 0)]);
    // A folder comes before what is in it.
    const order = got.entries.map((e) => e.path);
    for (const p of order) if (p.includes("/")) expect(order.indexOf(dirname(p))).toBeLessThan(order.indexOf(p));
    // The same folder through a link to it, and an empty folder.
    symlinkSync(dir, join(ws, "app-link"));
    expect(parse((await pack(join(ws, "app-link"))).stdout).end).toEqual(got.end);
    mkdirSync(join(homes, "none"));
    const e = await pack(join(homes, "none"));
    expect([e.code, e.out, e.stderr]).toEqual([0, "svcpack 1\nend 0 0\n", ""]);
  });

  it("refuses a folder outside the agents' folders, and what is not a folder", async () => {
    writeFileSync(join(ws, "file"), "x");
    mkdirSync(join(root, "outside"));
    symlinkSync(join(root, "outside"), join(ws, "out-link"));
    for (const d of ["/etc", "/", root, services, join(root, "outside"), join(ws, "out-link"), `${ws}/../outside`]) {
      refused(await pack(d), /cwd outside WORKTREE_ROOT, WORKSPACE_DIR and AGENT_HOME_ROOT: /, d);
    }
    refused(await pack(join(ws, "file")), /cwd is not a directory: /);
    refused(await pack(join(ws, "none")), /cwd is not a directory: /);
    refused(await pack("workspace"), /cwd must be an absolute path: workspace$/);
    refused(await pack(`${ws}/a\nb`), /cwd holds a control character$/);
  });

  it("refuses a link and a special file, and gives no part of a stream", async () => {
    const dir = join(ws, "app");
    const fresh = (): void => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "a.txt"), "a");
    };
    fresh();
    symlinkSync("a.txt", join(dir, "sub", "link"));
    refused(await pack(dir), /svc-pack: a link or special file: sub\/link$/, "link to a file");
    fresh();
    symlinkSync("/etc", join(dir, "etc"));
    refused(await pack(dir), /svc-pack: a link or special file: etc$/, "link to a folder");
    fresh();
    symlinkSync("nowhere", join(dir, "dangling"));
    refused(await pack(dir), /svc-pack: a link or special file: dangling$/, "link to nothing");
    fresh();
    execFileSync("mkfifo", [join(dir, "sub", "pipe")]);
    refused(await pack(dir), /svc-pack: a link or special file: sub\/pipe$/, "fifo");
    fresh();
    writeFileSync(join(dir, "sub", "a\nb"), "x");
    refused(await pack(dir), /svc-pack: a path holds a control character$/, "line end in a name");
    fresh();
    mkdirSync(join(dir, "sub", "\u001b[2J"));
    refused(await pack(dir), /svc-pack: a path holds a control character$/, "escape in a name");
    fresh();
    mkdirSync(join(dir, "closed"));
    writeFileSync(join(dir, "closed", "x"), "x");
    chmodSync(join(dir, "closed"), 0o000);
    refused(await pack(dir), /svc-pack: the folder cannot be read$/, "closed folder");
    chmodSync(join(dir, "closed"), 0o700);
    fresh();
    writeFileSync(join(dir, "secret"), "x");
    chmodSync(join(dir, "secret"), 0o000);
    const r = await pack(dir);
    expect([r.code, r.stderr.trim()]).toEqual([2, "choibot-agent-exec: svc-pack: a file cannot be read: secret"]);
    expect(() => parse(r.stdout)).toThrow();
  });

  it("stops the stream at a file that changed after the list was made", async () => {
    const SIZE = 8 * 1024 * 1024;
    const dir = join(ws, "app");
    const fresh = (): void => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      for (const f of ["one", "two"]) {
        writeFileSync(join(dir, f), "hello");
        truncateSync(join(dir, f), SIZE);
      }
    };
    // The stream, with a change to the folder at its first bytes. Each file is much larger than
    // what the pipe between the helper and the test holds, and the test takes no more bytes
    // before the change is made: the list is done, and the helper is still at its first file.
    const packWith = (change: () => void): Promise<Run> => new Promise((res) => {
      const t0 = Date.now();
      const child = spawn(HELPER, ["svc-pack", dir], { env: { PATH: "/usr/bin:/bin", CHOIBOT_AGENT_EXEC_CONF: conf } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => {
        if (chunks.length === 0) change();
        chunks.push(d);
      });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("close", (code, signal) => {
        const stdout = Buffer.concat(chunks);
        res({ code, signal, stdout, out: "", stderr, ms: Date.now() - t0 });
      });
    });
    fresh();
    // The order of the two files in the stream is the order of the folder.
    const whole = await pack(dir);
    expect([whole.code, whole.stderr]).toEqual([0, ""]);
    const [first, second] = parse(whole.stdout).entries.map((e) => e.path);
    expect([first, second].sort()).toEqual(["one", "two"]);
    const head = `svcpack 1\nf ${SIZE} ${first}\n`.length + SIZE;
    const line = `f ${SIZE} ${second}\n`;
    const changedFile = `choibot-agent-exec: svc-pack: a file changed during the read: ${second}\n`;
    const cases: [string, () => void, string, number][] = [
      // Fewer bytes than the line of the file says: the bytes that are there go out, then the stream stops.
      ["shorter", () => truncateSync(join(dir, second), 2), changedFile, head + line.length + 2],
      ["empty", () => truncateSync(join(dir, second), 0), changedFile, head + line.length],
      // Not a plain file any more: no line for it.
      ["a pipe", () => { rmSync(join(dir, second)); execFileSync("mkfifo", [join(dir, second)]); }, changedFile, head],
      ["a link", () => { rmSync(join(dir, second)); symlinkSync(first, join(dir, second)); }, changedFile, head],
      ["gone", () => rmSync(join(dir, second)), changedFile, head],
      // More bytes: the bytes of the list go out, and the second list stops the stream before its end line.
      ["longer", () => appendFileSync(join(dir, second), "more"), "choibot-agent-exec: svc-pack: the folder changed during the read\n", head + line.length + SIZE],
      ["one more file", () => writeFileSync(join(dir, "three"), ""), "choibot-agent-exec: svc-pack: the folder changed during the read\n", head + line.length + SIZE],
    ];
    for (const [label, change, stderr, bytes] of cases) {
      fresh();
      const r = await packWith(change);
      expect([label, r.code, r.signal, r.stderr, r.stdout.length], label).toEqual([label, 2, null, stderr, bytes]);
      expect(() => parse(r.stdout), label).toThrow();
      if (label === "shorter") expect(r.stdout.subarray(head).toString(), label).toBe(`${line}he`);
    }
  }, 120_000);

  it("refuses more than 2000 entries and more than 104857600 bytes", async () => {
    const dir = join(ws, "many");
    mkdirSync(dir);
    for (let i = 0; i < 2000; i++) writeFileSync(join(dir, `f${i}`), "");
    const ok = await pack(dir);
    expect([ok.code, ok.stderr]).toEqual([0, ""]);
    expect(parse(ok.stdout).end).toEqual([2000, 0]);
    mkdirSync(join(dir, "one-more"));
    refused(await pack(dir), /svc-pack: more than 2000 entries$/);

    const big = join(ws, "big");
    mkdirSync(big);
    writeFileSync(join(big, "sparse"), "");
    truncateSync(join(big, "sparse"), 101 * 1024 * 1024);
    refused(await pack(big), /svc-pack: more than 104857600 bytes$/);
    truncateSync(join(big, "sparse"), 60 * 1024 * 1024);
    writeFileSync(join(big, "sparse2"), "");
    truncateSync(join(big, "sparse2"), 60 * 1024 * 1024);
    refused(await pack(big), /svc-pack: more than 104857600 bytes$/);
  }, 60_000);
});
