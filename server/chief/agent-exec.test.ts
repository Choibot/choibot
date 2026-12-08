// server/chief/agent-exec.test.ts — deploy/choibot-agent-exec, the privilege
// helper the console calls through `sudo -u choibot-agent` (spec Appendix B
// step 3, Phase 2c Task 2c-1). No test runs sudo: each runs the helper
// directly as the current user, with a temp conf (CHOIBOT_AGENT_EXEC_CONF) and a
// temp dtach dir. `spawn` and `attach` need a terminal: they run under
// node-pty. Every process a test starts is killed by pid in afterEach.
import * as pty from "node-pty";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { helperEnv, persistCommand, sessionTreePids } from "../agents/terminal.js";
import { ONBOARD_JS, onboardedLaunch } from "../agents/runtimes/claude-trust.js";
import { CLAUDE_COMMANDS } from "../agents/runtimes/claude-commands.js";
import type { HelperLaunch } from "../agents/launch.js";
import { parseRead, setCloneExec, type Run as CloneRun } from "../agents/agentclone.js";
import { spawnAgent } from "../agents/spawn.js";
import { SessionStore } from "../agents/store.js";
import { EventHub } from "../events.js";
import { setAgentHelper } from "./hardened.js";
import { heredocBlock, replaceBlock } from "../../scripts/embed-helper.js";

const HELPER = fileURLToPath(new URL("../../deploy/choibot-agent-exec", import.meta.url));
const DTACH_BIN = existsSync("/home/dev/.local/bin/dtach")
  ? "/home/dev/.local/bin/dtach"
  : execFileSync("/bin/sh", ["-c", "command -v dtach"], { encoding: "utf8" }).trim();
// The helper's own user (from the passwd file, not $HOME).
const ME = userInfo();
const DEFAULT_AGENT_PATH = "/usr/local/bin:/usr/bin:/bin";
// As the second account the helper starts nothing without its temp folder (CHIEF_TMP_DIR: a 0700
// folder of that account), a tsconfig.json that this account cannot change (CHIEF_TSCONFIG) and
// the workers' account on this server (AGENT_UID). The test runs as one uid: a file of root
// stands for the console's tsconfig.json, and the account "nobody" for the workers' account.
const ROOT_FILE = "/etc/passwd";
const NOBODY = Number(execFileSync("id", ["-u", "nobody"], { encoding: "utf8" }).trim());

let root = "";
let dtachDir = "";
let conf = "";
let wt = "";
let ws = "";
let homes = "";
const sockets: string[] = [];
const tracked: { pid: number; start: string }[] = [];
const extraDirs: string[] = [];
// The prefix of the short test folders (dtach sockets): in the temp folder of the run
// (scripts/run-tmp.mjs), so a stopped run leaves none.
const HCT = join(tmpdir(), "hct-");

// Start time (clock ticks since boot) of a live process, "" when gone.
function startOf(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return f[0] === "Z" || f[0] === "X" ? "" : (f[19] ?? "");
  } catch { return ""; }
}
const alive = (pid: number): boolean => startOf(pid) !== "";

// Remember a pid with its start time, so afterEach never kills a reused pid.
function track(pid: number | undefined): void {
  if (pid) tracked.push({ pid, start: startOf(pid) });
}

function writeConf(extra: string[] = [], omit = ""): void {
  const lines = [
    `DTACH_DIR=${dtachDir}`, `DTACH_BIN=${DTACH_BIN}`, `WORKTREE_ROOT=${wt}`,
    `WORKSPACE_DIR=${ws}`, `AGENT_HOME_ROOT=${homes}`,
  ].filter((l) => !omit || !l.startsWith(`${omit}=`));
  writeFileSync(conf, ["# choibot-agent-exec test conf", "", ...lines, ...extra, ""].join("\n"));
}

const baseEnv = (): Record<string, string> => ({ PATH: "/usr/bin:/bin", CHOIBOT_AGENT_EXEC_CONF: conf });

type Run = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; ms: number };

// Run the helper to completion (pipes, no terminal).
function run(args: string[], o: { env?: Record<string, string>; input?: string; helper?: string } = {}): Promise<Run> {
  const t0 = Date.now();
  return new Promise((res) => {
    const child = spawn(o.helper ?? HELPER, args, { env: { ...baseEnv(), ...o.env } as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdin.on("error", () => { /* the helper exited before reading */ });
    child.stdin.end(o.input ?? "");
    child.on("error", (e) => res({ code: -1, signal: null, stdout, stderr: String(e), ms: Date.now() - t0 }));
    child.on("close", (code, signal) => res({ code, signal, stdout, stderr, ms: Date.now() - t0 }));
  });
}

// Run the helper on a terminal (spawn and attach need one).
function ptyRun(args: string[], env: Record<string, string> = {}, helper = HELPER): { p: pty.IPty; out: () => string; exited: Promise<number> } {
  const p = pty.spawn(helper, args, { name: "xterm-256color", cols: 80, rows: 24, cwd: "/", env: { ...baseEnv(), ...env } });
  track(p.pid);
  let out = "";
  p.onData((d) => { out += d; });
  const exited = new Promise<number>((r) => { p.onExit(({ exitCode }) => r(exitCode)); });
  return { p, out: () => out, exited };
}

function waitFor(pred: () => boolean, ms = 4000): Promise<void> {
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

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}

function sock(name: string): string {
  const s = join(dtachDir, name);
  sockets.push(s);
  return s;
}

type DtachProc = { pid: number; argv: string[]; fd0: string };
// The dtach processes whose argv names the socket (test-side /proc scan).
function dtachOn(s: string): DtachProc[] {
  const out: DtachProc[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const argv = readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").slice(0, -1);
      if (!argv[0]?.endsWith("/dtach") || !argv.includes(s)) continue;
      out.push({ pid: Number(d), argv, fd0: readlinkSync(`/proc/${d}/fd/0`) });
    } catch { /* gone */ }
  }
  return out;
}
const masterOf = (s: string): DtachProc | undefined => dtachOn(s).find((p) => !p.fd0.startsWith("/dev/pts/"));
const clientsOf = (s: string): number[] => dtachOn(s).filter((p) => p.fd0.startsWith("/dev/pts/")).map((p) => p.pid).sort();

function childrenOf(pid: number): number[] {
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === pid) out.push(Number(d));
    } catch { /* gone */ }
  }
  return out;
}

function script(name: string, body: string): string {
  const f = join(root, "scripts", name);
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(f, body);
  chmodSync(f, 0o755);
  return f;
}

// NUL-separated /proc/<pid>/environ → object.
function parseEnviron(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const kv of raw.split("\0").filter(Boolean)) {
    const i = kv.indexOf("=");
    env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return env;
}

// Console secrets and other keys the caller env holds; none may pass.
const SECRETS = {
  TELEGRAM_BOT_TOKEN: "tg-bot-token-secret",
  CONSOLE_COOKIE_SECRET: "cookie-secret",
  CHOIBOT_USER_TOKEN: "user-token-secret",
  OTHER_KEY: "other",
  HOME: "/caller/home",
};

// The conf keys of the second account's temp folder (a new one in /tmp), its tsconfig.json and the
// workers' account.
function chiefKeys(): string[] {
  const t = mkdtempSync(HCT);
  extraDirs.push(t);
  return [`CHIEF_TMP_DIR=${t}`, `CHIEF_TSCONFIG=${ROOT_FILE}`, `AGENT_UID=${NOBODY}`];
}
const keyOf = (keys: string[], k: string): string => keys.find((l) => l.startsWith(`${k}=`))!.slice(k.length + 1);

// The env that a session got: its command writes `env` into a file first.
async function spawnedEnv(
  s: string, cwd: string, env: Record<string, string> = {}, helper = HELPER,
): Promise<Record<string, string>> {
  sockets.push(s);
  const out = join(root, `env-${basename(s)}-${Date.now()}.out`);
  const a = ptyRun(["spawn", s, cwd, "--", "/bin/sh", "-c", 'env > "$0.part"; mv "$0.part" "$0"; exec /bin/cat', out], env, helper);
  await waitFor(() => existsSync(out), 6000);
  a.p.kill();
  return Object.fromEntries(readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}

beforeEach(() => {
  dtachDir = mkdtempSync(HCT);
  root = realpathSync(mkdtempSync(join(tmpdir(), "agent-exec-")));
  wt = join(root, "worktrees");
  ws = join(root, "workspace");
  homes = join(root, "homes");
  for (const d of [wt, ws, homes]) mkdirSync(d);
  conf = join(root, "agent-exec.conf");
  writeConf();
});

afterEach(() => {
  // Each session tree by its socket (no cgroup sweep: tests share a scope).
  for (const s of sockets.splice(0)) {
    for (const p of sessionTreePids(s, { cgroupRoot: "/nonexistent" })) {
      try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  for (const t of tracked.splice(0)) {
    if (t.start && startOf(t.pid) === t.start) {
      try { process.kill(t.pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  for (const d of [dtachDir, ...extraDirs.splice(0)]) {
    if (d.startsWith(HCT)) rmSync(d, { recursive: true, force: true });
  }
  if (root.includes("agent-exec-")) rmSync(root, { recursive: true, force: true });
});

describe("choibot-agent-exec: config", () => {
  it("probe prints ok and exits 0", async () => {
    const r = await run(["probe"]);
    expect(r).toMatchObject({ code: 0, stdout: "ok\n", stderr: "" });
  });

  it("a missing required key exits 2 with one reason line", async () => {
    for (const key of ["DTACH_DIR", "DTACH_BIN", "WORKTREE_ROOT", "WORKSPACE_DIR", "AGENT_HOME_ROOT"]) {
      writeConf([], key);
      const r = await run(["probe"]);
      expect(r.code, key).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
      expect(r.stderr).toContain(key);
    }
  });

  it("a conf file that is missing exits 2", async () => {
    const r = await run(["probe"], { env: { CHOIBOT_AGENT_EXEC_CONF: join(root, "nope.conf") } });
    expect(r.code).toBe(2);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
  });

  it("parses the conf as KEY=VALUE lines and never runs it", async () => {
    const m = (n: string) => join(root, `marker-${n}`);
    writeConf([
      `$(touch ${m("1")})`,
      `UNKNOWN_KEY=$(touch ${m("2")})`,
      `\`touch ${m("3")}\``,
      `touch ${m("4")}`,
      `export FOO=bar; touch ${m("5")}`,
    ]);
    const r = await run(["probe"]);
    expect(r).toMatchObject({ code: 0, stdout: "ok\n" });
    for (const n of ["1", "2", "3", "4", "5"]) expect(existsSync(m(n)), n).toBe(false);
  });

  it("refuses a relative path or / as a root, and a bad RUN_TIMEOUT", async () => {
    for (const extra of ["WORKSPACE_DIR=relative/dir", "AGENT_HOME_ROOT=/", "RUN_TIMEOUT=abc", "RUN_TIMEOUT=0", "DTACH_BIN=dtach"]) {
      writeConf([extra]);
      const r = await run(["probe"]);
      expect(r.code, extra).toBe(2);
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
    }
  });

  it("ignores BASH_ENV and exported functions from the caller env (bash -p)", async () => {
    const marker = join(root, "marker-bash-env");
    const rc = join(root, "bash-env.sh");
    writeFileSync(rc, `touch ${marker}\n`);
    const r = await run(["probe"], {
      env: { BASH_ENV: rc, ENV: rc, "BASH_FUNC_printf%%": `() { touch ${marker}; }` },
    });
    expect(r).toMatchObject({ code: 0, stdout: "ok\n" });
    expect(existsSync(marker)).toBe(false);
  });

  it("an unknown verb or no verb exits 2", async () => {
    expect((await run(["sh"])).code).toBe(2);
    expect((await run([])).code).toBe(2);
  });
});

describe("choibot-agent-exec: refusals (Review Focus 2)", () => {
  async function refused(args: string[]): Promise<void> {
    const r = await run(args);
    expect(r.code, args.join(" ")).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    // Nothing was started: no socket in the dtach dir.
    expect(readdirSync(dtachDir).filter((n) => lstatSync(join(dtachDir, n)).isSocket())).toEqual([]);
  }

  it("refuses a socket outside DTACH_DIR, misnamed, a service socket, nested, unnormalized or a symlink", async () => {
    const other = mkdtempSync(HCT);
    extraDirs.push(other);
    mkdirSync(join(dtachDir, "sub"));
    symlinkSync(join(other, "choibot-link.sock"), join(dtachDir, "choibot-link.sock"));
    const bad = [
      "/tmp/x.sock",
      join(other, "choibot-a.sock"),
      "choibot-a.sock",
      join(dtachDir, "other.sock"),
      join(dtachDir, "choibot-a.socket"),
      join(dtachDir, "choibot-svc-web.sock"),
      join(dtachDir, "choibot-svc-web.sock"),
      join(dtachDir, "choibotx-a.sock"),
      join(dtachDir, "choibot-a b.sock"),
      join(dtachDir, "sub", "choibot-a.sock"),
      `${dtachDir}/sub/../choibot-a.sock`,
      `${dtachDir}//choibot-a.sock`,
      `${dtachDir}/./choibot-a.sock`,
      join(dtachDir, "choibot-link.sock"),
    ];
    for (const s of bad) {
      await refused(["spawn", s, ws, "--", "/bin/cat"]);
      for (const verb of ["attach", "kill", "kill-clients", "pids"]) await refused([verb, s]);
    }
  }, 30_000); // 70 runs of the helper, one after the other: 3 to 5 s on a busy machine.

  it("refuses a cwd outside WORKTREE_ROOT, WORKSPACE_DIR and AGENT_HOME_ROOT", async () => {
    const s = join(dtachDir, "choibot-cwd.sock");
    mkdirSync(`${wt}x`);
    mkdirSync(join(root, "elsewhere"));
    symlinkSync("/etc", join(ws, "etc-link"));
    for (const cwd of ["/etc", `${wt}x`, join(root, "elsewhere"), join(ws, "etc-link"), `${ws}/../elsewhere`, "workspace", join(ws, "missing")]) {
      await refused(["spawn", s, cwd, "--", "/bin/cat"]);
      await refused(["run", script("ok.sh", "#!/bin/sh\necho hi\n"), cwd]);
    }
  });

  it("refuses control characters in a cwd, a socket or a run file (a trailing newline must not escape a root)", async () => {
    const s = sock("choibot-nl.sock");
    const ok = script("ok.sh", "#!/bin/sh\necho hi\n");
    // Command substitution drops a trailing newline: "<root>/..\n" must not
    // become "<root>/..", which is inside the root's check but resolves to its parent.
    for (const cwd of [`${ws}/..\n`, `${homes}/..\n`, `${wt}/..\n`]) {
      await refused(["spawn", s, cwd, "--", "/bin/cat"]);
      await refused(["run", ok, cwd]);
    }
    const tabDir = join(ws, "tab\tdir");
    mkdirSync(tabDir);
    await refused(["spawn", s, tabDir, "--", "/bin/cat"]);
    await refused(["run", ok, tabDir]);
    for (const verb of ["attach", "kill", "kill-clients", "pids"]) await refused([verb, `${s}\n`]);
    await refused(["spawn", `${s}\n`, ws, "--", "/bin/cat"]);
    await refused(["spawn", join(dtachDir, "choibot-a\u0001.sock"), ws, "--", "/bin/cat"]);
    // An existing script whose name holds an escape character.
    await refused(["run", script("esc\u001b.sh", "#!/bin/sh\necho hi\n"), ws]);
    await refused(["run", `${ok}\n`, ws]);
  });

  it("refuses an empty or option-looking command and a spawn without --", async () => {
    const s = join(dtachDir, "choibot-cmd.sock");
    await refused(["spawn", s, ws, "--", ""]);
    await refused(["spawn", s, ws, "--", "-c"]);
    await refused(["spawn", s, ws, "--"]);
    await refused(["spawn", s, ws, "/bin/cat"]);
    await refused(["spawn", s, ws]);
  });

  it("refuses run of a relative or missing file and wrong arg counts", async () => {
    await refused(["run", "ok.sh", ws]);
    await refused(["run", join(root, "missing.sh"), ws]);
    await refused(["run", script("ok.sh", "#!/bin/sh\n"), ws, "extra"]);
    await refused(["attach"]);
    await refused(["kill", join(dtachDir, "choibot-a.sock"), "extra"]);
    await refused(["probe", "extra"]);
  });
});

describe("choibot-agent-exec: spawn, attach, pids, kill-clients, kill", () => {
  it("spawn passes on only the env allowlist plus its own PATH and HOME; a cwd under AGENT_HOME_ROOT is accepted", async () => {
    const s = sock("choibot-fleet-master.sock");
    const cwd = join(homes, "fleet-master");
    mkdirSync(cwd);
    const out = join(root, "env.out");
    const keep = {
      CHOIBOT_AGENT_ID: "fleet-master",
      CHOIBOT_AGENT_PASS: "agent-pass-123",
      PORT: "3999",
      CLAUDE_CONFIG_DIR: "/x/claude-config",
      CODEX_HOME: "/x/codex",
      LANG: "C.UTF-8",
      CHOIBOT_WIDGET_DIR: "/x/widgets",
      CHOIBOT_CRON_SPOOL: join(homes, "cron-spool"),
      CRON_DATA_DIR: "/x/cron-data",
    };
    const a = ptyRun(
      ["spawn", s, cwd, "--", "/usr/bin/env", "/bin/sh", "-c",
        'pwd -P > "$0.cwd"; cat /proc/$$/environ > "$0.tmp"; mv "$0.tmp" "$0"', out],
      { ...SECRETS, ...keep },
    );
    await waitFor(() => existsSync(out), 6000);
    const env = parseEnviron(readFileSync(out, "utf8"));
    expect(env).toEqual({ ...keep, TERM: "xterm-256color", HOME: ME.homedir, PATH: DEFAULT_AGENT_PATH });
    expect(env.CHOIBOT_AGENT_PASS).toBe("agent-pass-123");
    expect(env.CHOIBOT_CRON_SPOOL).toBe(join(homes, "cron-spool"));
    expect(env.CRON_DATA_DIR).toBe("/x/cron-data");
    expect(env).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
    expect(env).not.toHaveProperty("CONSOLE_COOKIE_SECRET");
    expect(env).not.toHaveProperty("CHOIBOT_AGENT_EXEC_CONF");
    expect(readFileSync(`${out}.cwd`, "utf8").trim()).toBe(cwd);
    await within(a.exited, 6000);
  }, 20_000);

  it("spawn of /bin/cat: the master argv mirrors persistCommand, pids lists only attached clients, kill ends the session", async () => {
    const s = sock("choibot-cat1.sock");
    const a = ptyRun(["spawn", s, ws, "--", "/bin/cat"]);
    await waitFor(() => existsSync(s) && masterOf(s) !== undefined && clientsOf(s).length === 1, 6000);
    const master = masterOf(s)!;
    // Same dtach argv as today's direct path (server/agents/terminal.ts).
    expect(master.argv).toEqual([DTACH_BIN, ...persistCommand({ dtach: DTACH_BIN, systemdRun: null }, s, "/bin/cat", []).args]);
    const cat = childrenOf(master.pid);
    expect(cat).toHaveLength(1);

    expect(await run(["pids", s])).toMatchObject({ code: 0, stdout: `${a.p.pid}\n` });

    a.p.kill(); // SIGHUP: the spawn client leaves, the master stays
    await within(a.exited, 4000);
    expect(alive(master.pid)).toBe(true);
    expect(await run(["pids", s])).toMatchObject({ code: 0, stdout: "" });

    const r = await run(["kill", s]);
    expect(r.code).toBe(0);
    await waitFor(() => !existsSync(s), 6000);
    await waitFor(() => !alive(master.pid) && !alive(cat[0]), 2000);
  }, 20_000);

  it("attach relays to the session; kill-clients kills every client and never the master", async () => {
    const s = sock("choibot-kc1.sock");
    const a = ptyRun(["spawn", s, ws, "--", "/bin/cat"]);
    await waitFor(() => existsSync(s) && clientsOf(s).length === 1, 6000);
    const b = ptyRun(["attach", s], { TERM: "xterm-256color" });
    await waitFor(() => clientsOf(s).length === 2, 6000);
    const master = masterOf(s)!;
    const attachClient = dtachOn(s).find((p) => p.pid === b.p.pid)!;
    expect(attachClient.argv).toEqual([DTACH_BIN, "-a", s, "-E", "-z", "-r", "winch"]);

    b.p.write("PING_ATTACH\r");
    await waitFor(() => b.out().includes("PING_ATTACH") && a.out().includes("PING_ATTACH"));

    const listed = (await run(["pids", s])).stdout.trim().split("\n").map(Number).sort();
    expect(listed).toEqual([a.p.pid, b.p.pid].sort());

    const r = await run(["kill-clients", s]);
    expect(r).toMatchObject({ code: 0, stdout: "" });
    await within(Promise.all([a.exited, b.exited]), 4000);
    expect(alive(master.pid)).toBe(true);
    expect(existsSync(s)).toBe(true);
    expect(await run(["pids", s])).toMatchObject({ code: 0, stdout: "" });

    // The master still serves a new client.
    const c = ptyRun(["attach", s]);
    await waitFor(() => clientsOf(s).length === 1, 6000);
    c.p.write("PING_AGAIN\r");
    await waitFor(() => c.out().includes("PING_AGAIN"));
    expect((await run(["kill", s])).code).toBe(0);
    await waitFor(() => !existsSync(s), 6000);
  }, 20_000);

  it("kill ends the whole tree, SIGKILLs a TERM-proof process after the grace, and spares processes outside the session", async () => {
    const s = sock("choibot-tree1.sock");
    const pidFile = join(root, "tree.pids");
    const body = "trap '' TERM HUP; sleep 300 & echo $! > \"$0.tmp\"; echo $$ >> \"$0.tmp\"; mv \"$0.tmp\" \"$0\"; while :; do sleep 1; done";
    ptyRun(["spawn", s, ws, "--", "/bin/sh", "-c", body, pidFile]);
    await waitFor(() => existsSync(pidFile), 6000);
    const [bg, sh] = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
    track(bg);
    track(sh);
    const sibling = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
    track(sibling.pid);
    const master = masterOf(s)!;

    const r = await run(["kill", s]);
    expect(r.code).toBe(0);
    // The TERM-proof shell held the helper for the 5 s grace, then got SIGKILL.
    expect(r.ms).toBeGreaterThanOrEqual(4500);
    expect(r.ms).toBeLessThan(9000);
    await waitFor(() => !alive(bg) && !alive(sh) && !alive(master.pid), 2000);
    expect(existsSync(s)).toBe(false);
    expect(alive(sibling.pid!)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  }, 25_000);

  // 3 runs of the helper, each a scan of all of /proc in bash: up to 5 s on a busy machine.
  it("kill, kill-clients and pids of a socket with no session do nothing and exit 0", async () => {
    const s = sock("choibot-none.sock");
    for (const verb of ["kill", "kill-clients", "pids"]) {
      expect(await run([verb, s]), verb).toMatchObject({ code: 0, stdout: "" });
    }
  }, 15_000);

  // The socket name of a new install (server/names.mjs): the same checks, the other prefix.
  it("takes a choibot-<id>.sock socket like a choibot-<id>.sock one", async () => {
    const s = sock("choibot-none.sock");
    for (const verb of ["kill", "kill-clients", "pids"]) {
      expect(await run([verb, s]), verb).toMatchObject({ code: 0, stdout: "" });
    }
  }, 15_000); // the same 3 runs as above
});

// alive (server/agents/terminal.ts: the reattach and hasSession of a session that may have died):
// "dead" only on positive proof, a connect to the socket that is refused; a doubt is "unknown".
describe("choibot-agent-exec: alive", () => {
  const killTree = (s: string): void => {
    for (const p of sessionTreePids(s, { cgroupRoot: "/nonexistent" })) {
      try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ }
    }
  };

  it("a live session: live; the session goes on, and no client of the check stays", async () => {
    const s = sock("choibot-alive1.sock");
    const a = ptyRun(["spawn", s, ws, "--", "/bin/cat"]);
    await waitFor(() => existsSync(s) && masterOf(s) !== undefined && clientsOf(s).length === 1, 6000);
    const master = masterOf(s)!;
    expect(await run(["alive", s])).toMatchObject({ code: 0, stdout: "live\n" });
    a.p.write("PING_ALIVE\r");
    await waitFor(() => a.out().includes("PING_ALIVE"));
    expect(alive(master.pid)).toBe(true);
    expect(clientsOf(s)).toEqual([a.p.pid]);
  }, 20_000);

  it("its master killed with SIGKILL and the socket file left: dead, nothing unlinked; a spawn over it starts a new session", async () => {
    const s = sock("choibot-alive2.sock");
    ptyRun(["spawn", s, ws, "--", "/bin/cat"]);
    await waitFor(() => existsSync(s) && masterOf(s) !== undefined, 6000);
    const old = masterOf(s)!.pid;
    killTree(s);
    await waitFor(() => !alive(old) && masterOf(s) === undefined, 4000);
    expect(existsSync(s)).toBe(true);
    expect(await run(["alive", s])).toMatchObject({ code: 0, stdout: "dead\n" });
    expect(lstatSync(s).isSocket()).toBe(true);
    // The spawn is dtach -A: it removes a socket that refuses a connect and starts there.
    const b = ptyRun(["spawn", s, ws, "--", "/bin/cat"]);
    await waitFor(() => masterOf(s) !== undefined && masterOf(s)!.pid !== old, 6000);
    expect(await run(["alive", s])).toMatchObject({ code: 0, stdout: "live\n" });
    b.p.write("PING_NEW\r");
    await waitFor(() => b.out().includes("PING_NEW"));
  }, 20_000);

  it("unknown, never dead: no file, a file that is not a socket, a socket that refuses this uid (EACCES)", async () => {
    expect(await run(["alive", sock("choibot-none.sock")])).toMatchObject({ code: 0, stdout: "unknown\n" });
    const f = sock("choibot-file.sock");
    writeFileSync(f, "x");
    expect(await run(["alive", f])).toMatchObject({ code: 0, stdout: "unknown\n" });
    const s = sock("choibot-alive3.sock");
    ptyRun(["spawn", s, ws, "--", "/bin/cat"]);
    await waitFor(() => existsSync(s) && masterOf(s) !== undefined, 6000);
    chmodSync(s, 0o000);
    expect(await run(["alive", s])).toMatchObject({ code: 0, stdout: "unknown\n" });
    chmodSync(s, 0o600);
    expect(await run(["alive", s])).toMatchObject({ code: 0, stdout: "live\n" });
  }, 20_000);

  it("the same path checks as the other socket verbs: outside DTACH_DIR, a link, a bad name, no argument", async () => {
    const inside = sock("choibot-target.sock");
    writeFileSync(inside, "x");
    const link = sock("choibot-link.sock");
    symlinkSync(inside, link);
    for (const [args, why] of [
      [["alive", join(root, "choibot-x.sock")], /socket outside DTACH_DIR/],
      [["alive", link], /socket outside DTACH_DIR/],
      [["alive", join(dtachDir, "x.sock")], /socket name refused/],
      [["alive"], /usage: alive <socket>/],
    ] as const) {
      const r = await run([...args]);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).toMatch(why);
      expect(r.stdout).toBe("");
    }
  });

  it("its time limit: a connect that does not end is unknown after about 3 s", async () => {
    const s = sock("choibot-slow.sock");
    const server = createServer();
    await new Promise<void>((r) => server.listen(s, () => r()));
    try {
      writeConf([`DTACH_BIN=${script("dtach-hangs", "#!/bin/sh\nexec /bin/sleep 30\n")}`], "DTACH_BIN");
      const r = await run(["alive", s]);
      expect(r).toMatchObject({ code: 0, stdout: "unknown\n" });
      expect(r.ms).toBeGreaterThan(2500);
      expect(r.ms).toBeLessThan(8000);
    } finally {
      server.close();
    }
  }, 20_000);
});

// The core limit: the helper makes it exactly 1 byte (the kernel then gives the memory of a program
// that crashes to no program and no file) and refuses a launch on the token when it cannot hold.
// The lines of its refusals, and the hard limit of this test run (0 under an older sudo: then the
// helper cannot make it 1 byte, and the tests that need that are skipped).
const CORE_PROGRAM = "a crash of Claude would give its memory to another program of this server (kernel.core_pattern). Run strong-setup again, or its --homes step on a hosted server.";
const CORE_SOCKET = "a crash of Claude would give its memory to a socket of this server (kernel.core_pattern): no limit stops that. Change kernel.core_pattern.";
const CORE_UNKNOWN = "the crash setting of this server cannot be read (kernel.core_pattern)";
const CORE_NO_LIMIT = "the core limit of this process cannot be set";
const CORE_PATTERN = "/proc/sys/kernel/core_pattern";
const coreLine = (limits: string): string => /^Max core file size +(\S+) +(\S+)/m.exec(limits)?.slice(1).join(" ") ?? "";
const HARD_ZERO = coreLine(readFileSync("/proc/self/limits", "utf8")).endsWith(" 0");
const OWN_PATTERN = readFileSync(CORE_PATTERN, "utf8");

// A copy of the helper `from` in `to` with each [old, new] text replaced; an old text must be there once.
function helperCopy(from: string, to: string, edits: [string, string][]): string {
  let text = readFileSync(from, "utf8");
  for (const [a, b] of edits) {
    expect(text.split(a), a).toHaveLength(2);
    text = text.replace(a, () => b);
  }
  writeFileSync(to, text, { mode: 0o755 });
  return to;
}
// The helper started with a hard core limit of 0, as sudo starts it without the setting rlimit_core.
const runHardZero = (helper: string, args: string[], o: { env?: Record<string, string>; input?: string } = {}): Promise<Run> =>
  run(["--core=0:0", helper, ...args], { ...o, helper: "/usr/bin/prlimit" });

// The test machine's own kernel.core_pattern can be a program that keeps a report. So a real crash
// runs only with the helper's own text (the limit of 1 byte); each other case has a stand-in.
describe("choibot-agent-exec: core-check", () => {
  const CRASH = `/bin/sh -c "kill -SEGV \\$\\$"; exit $?`;
  // A copy with its temp folder in the test's folder, `pattern` as the kernel's, and `crash` in place of the crash.
  const copyOf = (pattern: string, crash: string, more: [string, string][] = []): string => {
    writeFileSync(join(root, "pattern"), `${pattern}\n`);
    return helperCopy(HELPER, join(root, "helper-core"), [[CORE_PATTERN, join(root, "pattern")], ["/tmp/choibot-core.", join(root, "choibot-core.")], [CRASH, crash], ...more]);
  };
  const left = (): string[] => readdirSync(root).filter((n) => n.startsWith("choibot-core."));

  it.skipIf(HARD_ZERO || OWN_PATTERN.startsWith("@"))("a real crash on this machine's own pattern: ok in less than 5 s, and no folder stays", async () => {
    const r = await run(["core-check"], { env: SECRETS });
    expect([r.code, r.stdout, r.stderr]).toEqual([0, "ok\n", ""]);
    expect(r.ms).toBeLessThan(5000);
    const copy = helperCopy(HELPER, join(root, "helper-core"), [["/tmp/choibot-core.", join(root, "choibot-core.")]]);
    expect(await run(["core-check"], { helper: copy })).toMatchObject({ code: 0, stdout: "ok\n", stderr: "" });
    expect(left()).toEqual([]);
  }, 15_000);

  it("an argument is refused", async () => {
    expect(await run(["core-check", "x"])).toMatchObject({ code: 2, stdout: "", stderr: "choibot-agent-exec: usage: core-check\n" });
  });

  it("the crash shell runs in the new empty 0700 folder, with a limit of 1 byte, LC_ALL and PATH only, and no input", async () => {
    const at = join(root, "seen");
    const copy = copyOf("core", `cat > ${at}.in; cat /proc/$$/environ > ${at}.env; cat /proc/$$/limits > ${at}.limits; stat -c "%a %n" "$PWD" > ${at}.dir; echo "x Segmentation fault x" >&2; exit 139`);
    const r = await run(["core-check"], { helper: copy, env: { ...SECRETS, CHOIBOT_AGENT_PASS: "made-up-pass-of-a-test" }, input: "input of the call" });
    expect([r.code, r.stdout, r.stderr]).toEqual([0, "ok\n", ""]);
    expect(nulList(`${at}.env`).sort()).toEqual(["LC_ALL=C", "PATH=/usr/bin:/bin"]);
    expect(coreLine(readFileSync(`${at}.limits`, "utf8"))).toBe(HARD_ZERO ? "0 0" : "1 1");
    expect(readFileSync(`${at}.dir`, "utf8")).toMatch(new RegExp(`^700 ${root}/choibot-core\\.\\w+\n$`));
    expect(readFileSync(`${at}.in`, "utf8")).toBe("");
    expect(left()).toEqual([]);
  });

  it("not ok with no crash: a program with a hard limit of 0, a socket, a pattern that cannot be read", async () => {
    const mark = join(root, "crashed");
    const crash = `: > ${mark}; echo "Segmentation fault" >&2; exit 139`;
    const copy = copyOf("|/x %p", crash);
    const ends = async (p: Promise<Run>, line: string): Promise<void> => {
      const r = await p;
      expect([r.code, r.stdout, r.stderr]).toEqual([2, "", `choibot-agent-exec: ${line}\n`]);
      expect([existsSync(mark), left()]).toEqual([false, []]);
    };
    await ends(runHardZero(copy, ["core-check"]), CORE_PROGRAM);
    writeFileSync(join(root, "pattern"), "@/run/x.sock\n");
    await ends(run(["core-check"], { helper: copy }), CORE_SOCKET);
    await ends(runHardZero(copy, ["core-check"]), CORE_SOCKET);
    rmSync(join(root, "pattern"));
    await ends(run(["core-check"], { helper: copy }), CORE_UNKNOWN);
  });

  it("not ok when the kernel gave the memory away, when a file is there, or when the crash did not run; no folder stays", async () => {
    const given = "core-check: a test crash gave its memory to a program or a file of this server (kernel.core_pattern)";
    const cases: [string, string][] = [
      [`echo "x Segmentation fault (core dumped) x" >&2; exit 139`, given],
      [`echo "x Segmentation fault x" >&2; : > core; exit 139`, given],
      [`echo "x Segmentation fault x" >&2; : > .core; exit 139`, given],
      [`echo "x Segmentation fault x" >&2; exit 0`, "core-check: the test crash did not run (exit code 0)"],
      [`echo "x Aborted x" >&2; exit 134`, "core-check: the test crash did not run (exit code 134)"],
      [`exit 139`, "core-check: the test crash did not run (exit code 139)"],
    ];
    for (const [crash, line] of cases) {
      const r = await run(["core-check"], { helper: copyOf("core", crash) });
      expect([crash, r.code, r.stdout, r.stderr]).toEqual([crash, 2, "", `choibot-agent-exec: ${line}\n`]);
      expect(left(), crash).toEqual([]);
    }
  }, 20_000);

  it("a crash shell that does not end is killed at its time limit; a TERM ends the check; no folder and no process stay", async () => {
    const pidOf = (): number => Number(readFileSync(join(root, "pid"), "utf8"));
    const copy = copyOf("core", `echo $$ > ${join(root, "pid")}; exec /bin/sleep 300`, [["/usr/bin/timeout -k 2 10 ", "/usr/bin/timeout -k 2 1 "]]);
    const r = await run(["core-check"], { helper: copy });
    expect([r.code, r.stdout, r.stderr]).toEqual([2, "", "choibot-agent-exec: core-check: the test crash did not run (exit code 124)\n"]);
    expect([alive(pidOf()), left()]).toEqual([false, []]);
    rmSync(join(root, "pid"));
    const child = spawn(copy, ["core-check"], { env: baseEnv() as NodeJS.ProcessEnv, stdio: "ignore" });
    track(child.pid);
    const code = new Promise<number | null>((res) => { child.on("exit", (c) => res(c)); });
    await waitFor(() => existsSync(join(root, "pid")));
    child.kill("SIGTERM");
    expect(await within(code, 6000)).toBe(143);
    expect([alive(pidOf()), left()]).toEqual([false, []]);
  }, 20_000);
});

// env-check: the console's check at its start that the sudoers line keeps the agent keys
// (env_keep), now that it gives sudo no --preserve-env list (sudo logs each of its values).
describe("choibot-agent-exec: env-check", () => {
  it("prints the NAMES of the keys of its list that arrived, one a line, never a value; no other key", async () => {
    const r = await run(["env-check"], { env: { CHOIBOT_AGENT_ID: "env-check", CHOIBOT_AGENT_PASS: "made-up-pass-of-a-test", PORT: "3999", TELEGRAM_BOT_TOKEN: "tg-x", OTHER_KEY: "o" } });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("CHOIBOT_AGENT_ID\nCHOIBOT_AGENT_PASS\nPORT\n");
    expect(r.stdout).not.toContain("made-up-pass");
    expect(r.stdout).not.toContain("env-check");
    expect(r.stderr).toBe("");
  });

  it("with no key of its list: nothing (the console then stops agent exec); an argument is refused", async () => {
    expect(await run(["env-check"], { env: { OTHER_KEY: "o" } })).toMatchObject({ code: 0, stdout: "" });
    const r = await run(["env-check", "x"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/usage: env-check/);
  });
});

describe("choibot-agent-exec: run", () => {
  it("passes stdin through and returns the script's output", async () => {
    const f = script("echo.sh", "#!/bin/sh\ncat\n");
    const r = await run(["run", f, ws], { input: "hello-stdin\n" });
    expect(r).toMatchObject({ code: 0, stdout: "hello-stdin\n" });
  });

  it("runs in the cwd with only PATH, HOME, USER, LANG, TZ, CHOIBOT_WIDGET_DIR, CHOIBOT_AGENT_ID, the pass of the run and PORT", async () => {
    writeConf(["AGENT_PATH=/opt/agent/bin:/usr/bin:/bin"]);
    const cwd = join(wt, "agent-1");
    mkdirSync(cwd);
    const f = script("env.sh", "#!/bin/sh\npwd -P\ncat /proc/$$/environ\n");
    // CHOIBOT_AGENT_PASS holds the pass of this one run (server/widgets/runner.ts scriptEnv), and
    // PORT is where `secret run` asks. The keys that only an agent's start keeps do not go in.
    const keep = { LANG: "C.UTF-8", TZ: "UTC", CHOIBOT_WIDGET_DIR: "/x/widgets/w1", CHOIBOT_AGENT_ID: "agent-1", CHOIBOT_AGENT_PASS: "made-up-pass-of-a-test", PORT: "3999" };
    const r = await run(["run", f, cwd], { env: { ...SECRETS, ...keep, CLAUDE_CONFIG_DIR: "/x/claude", CODEX_HOME: "/x/codex", TERM: "xterm", CHOIBOT_CRON_SPOOL: "/x/spool", CRON_DATA_DIR: "/x/cron" } });
    expect(r.code).toBe(0);
    const nl = r.stdout.indexOf("\n");
    expect(r.stdout.slice(0, nl)).toBe(cwd);
    expect(parseEnviron(r.stdout.slice(nl + 1))).toEqual({
      ...keep, PATH: "/opt/agent/bin:/usr/bin:/bin", HOME: ME.homedir, USER: ME.username,
    });
  });

  it("kills a hanging script and its background jobs at RUN_TIMEOUT", async () => {
    writeConf(["RUN_TIMEOUT=1"]);
    const wdir = join(root, "w");
    mkdirSync(wdir);
    const f = script("hang.sh", "#!/bin/sh\nsleep 60 &\necho $! > \"$CHOIBOT_WIDGET_DIR/bg.pid\"\nsleep 60\n");
    const r = await run(["run", f, ws], { env: { CHOIBOT_WIDGET_DIR: wdir } });
    expect(r.signal).toBe("SIGKILL");
    expect(r.stderr).toBe(""); // no bash job notice in the widget's error text
    expect(r.ms).toBeLessThan(5000);
    const bg = Number(readFileSync(join(wdir, "bg.pid"), "utf8"));
    track(bg);
    await waitFor(() => !alive(bg), 2000);
  }, 15_000);
});

describe("choibot-agent-exec: run leaves nothing behind (fix round 1)", () => {
  const widgetDir = (): string => {
    const d = join(root, "w");
    mkdirSync(d, { recursive: true });
    return d;
  };
  const pidIn = (dir: string): number => {
    const pid = Number(readFileSync(join(dir, "bg.pid"), "utf8"));
    track(pid);
    return pid;
  };

  it("a clean exit: the background job the script started is killed with its group", async () => {
    const wdir = widgetDir();
    const f = script("bg.sh", "#!/bin/sh\nsleep 30 >/dev/null 2>&1 &\necho $! > \"$CHOIBOT_WIDGET_DIR/bg.pid\"\necho done\n");
    const r = await run(["run", f, ws], { env: { CHOIBOT_WIDGET_DIR: wdir } });
    expect(r).toMatchObject({ code: 0, signal: null, stdout: "done\n" });
    const bg = pidIn(wdir);
    await waitFor(() => !alive(bg), 2000);
  });

  it("a background job that keeps stdout open does not hold the run", async () => {
    const wdir = widgetDir();
    const f = script("bg-out.sh", "#!/bin/sh\nsleep 30 &\necho $! > \"$CHOIBOT_WIDGET_DIR/bg.pid\"\necho done\n");
    try {
      const r = await within(run(["run", f, ws], { env: { CHOIBOT_WIDGET_DIR: wdir } }), 5000);
      expect(r).toMatchObject({ code: 0, signal: null, stdout: "done\n" });
      expect(r.ms).toBeLessThan(3000);
    } finally {
      if (existsSync(join(wdir, "bg.pid"))) pidIn(wdir);
    }
    const bg = pidIn(wdir);
    await waitFor(() => !alive(bg), 2000);
  });

  it("exits with the script's code; a signal death is the same signal, not 128+n", async () => {
    expect(await run(["run", script("three.sh", "#!/bin/sh\nexit 3\n"), ws])).toMatchObject({ code: 3, signal: null });
    expect(await run(["run", script("usr1.sh", "#!/bin/sh\nkill -USR1 $$\nsleep 5\n"), ws])).toMatchObject({ code: null, signal: "SIGUSR1" });
  });

  it("SIGTERM to the helper reaches the script and its background job; the helper ends by SIGTERM", async () => {
    const wdir = widgetDir();
    const f = script("hang.sh", "#!/bin/sh\nsleep 30 &\necho $! > \"$CHOIBOT_WIDGET_DIR/bg.pid\"\nsleep 30\n");
    const env: Record<string, string> = { ...baseEnv(), CHOIBOT_WIDGET_DIR: wdir };
    const child = spawn(HELPER, ["run", f, ws], { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "ignore", "pipe"] });
    track(child.pid);
    const ended = new Promise<NodeJS.Signals | null>((res) => child.on("exit", (_c, sig) => res(sig)));
    await waitFor(() => existsSync(join(wdir, "bg.pid")) && readFileSync(join(wdir, "bg.pid"), "utf8").endsWith("\n"));
    const bg = pidIn(wdir);
    const t0 = Date.now();
    child.kill("SIGTERM");
    expect(await within(ended, 5000)).toBe("SIGTERM");
    expect(Date.now() - t0).toBeLessThan(3000);
    await waitFor(() => !alive(bg), 2000);
  });

  it("passes TZ from the env_keep list to the script (ruling 2c-5-a)", async () => {
    const r = await run(["run", script("tz.sh", "#!/bin/sh\nprintf '%s' \"$TZ\"\n"), ws], { env: { TZ: "Europe/Paris" } });
    expect(r).toMatchObject({ code: 0, stdout: "Europe/Paris" });
  });
});

// claude-auth: the Claude login of the agent user (strong protection, one login). The config dir
// must be inside the helper's own home: the test makes a throwaway folder there and removes it.
describe("choibot-agent-exec: claude-auth", () => {
  let home = "";
  let bin = "";
  beforeEach(() => {
    home = mkdtempSync(join(ME.homedir, ".agent-exec-test-"));
    bin = join(root, "agentbin");
    mkdirSync(bin);
    // The fake prints its args, its cwd and its env, then (login) reads one line from stdin.
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho \"args: $*\"\npwd -P\ncat /proc/$$/environ\necho\nif [ \"$2\" = login ]; then IFS= read -r c; echo \"code: $c\"; fi\n");
    chmodSync(join(bin, "claude"), 0o755);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
  });
  afterEach(() => { if (home.includes(".agent-exec-test-")) rmSync(home, { recursive: true, force: true }); });

  it("status: `claude auth status` from AGENT_PATH, in the agent's home, with only HOME, PATH, the config dir, NO_COLOR, TERM, LANG, TZ", async () => {
    const r = await run(["claude-auth", "status"], { env: { ...SECRETS, CLAUDE_CONFIG_DIR: `${home}/./.claude`, LANG: "C.UTF-8", TZ: "UTC", CHOIBOT_AGENT_PASS: "pass", PORT: "3999" } });
    expect(r.code, r.stderr).toBe(0);
    const [args, cwd, ...rest] = r.stdout.split("\n");
    expect(args).toBe("args: auth status");
    expect(cwd).toBe(realpathSync(ME.homedir));
    expect(parseEnviron(rest.join("\n").trim())).toEqual({
      HOME: ME.homedir, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: `${home}/.claude`, NO_COLOR: "1", TERM: "dumb", LANG: "C.UTF-8", TZ: "UTC",
    });
  });

  it("login: stdin reaches the command (the code that the page sends)", async () => {
    const r = await run(["claude-auth", "login"], { env: { CLAUDE_CONFIG_DIR: `${home}/.claude` }, input: "the-code_123\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("args: auth login");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("code: the-code_123");
  });

  it("logout: `claude auth logout` in the agent's home, with the same env, and stdin is /dev/null (Sign out of the page)", async () => {
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho \"args: $*\"\npwd -P\nreadlink /proc/$$/fd/0\necho \"dir: $CLAUDE_CONFIG_DIR\"\n");
    const r = await run(["claude-auth", "logout"], { env: { ...SECRETS, CLAUDE_CONFIG_DIR: `${home}/.claude` }, input: "nothing is read\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual(["args: auth logout", realpathSync(ME.homedir), "/dev/null", `dir: ${home}/.claude`]);
  });

  it("refuses another subcommand, a missing, relative or control-character config dir, and a dir outside the agent's home", async () => {
    const cases: [string[], Record<string, string>, RegExp][] = [
      [["claude-auth", "setup-token"], { CLAUDE_CONFIG_DIR: `${home}/.claude` }, /unknown subcommand/],
      [["claude-auth", "logout", "x"], { CLAUDE_CONFIG_DIR: `${home}/.claude` }, /usage: claude-auth/],
      [["claude-auth", "logout"], { CLAUDE_CONFIG_DIR: join(root, ".claude") }, /outside the agent's home/],
      [["claude-auth"], { CLAUDE_CONFIG_DIR: `${home}/.claude` }, /usage: claude-auth/],
      [["claude-auth", "login", "x"], { CLAUDE_CONFIG_DIR: `${home}/.claude` }, /usage: claude-auth/],
      [["claude-auth", "status"], {}, /CLAUDE_CONFIG_DIR is not set/],
      [["claude-auth", "status"], { CLAUDE_CONFIG_DIR: ".claude" }, /must be an absolute path/],
      [["claude-auth", "status"], { CLAUDE_CONFIG_DIR: `${home}/.claude\n` }, /control character/],
      [["claude-auth", "status"], { CLAUDE_CONFIG_DIR: join(root, ".claude") }, /outside the agent's home/],
      [["claude-auth", "status"], { CLAUDE_CONFIG_DIR: `${home}/../../../etc` }, /outside the agent's home/],
      [["claude-auth", "status"], { CLAUDE_CONFIG_DIR: ME.homedir }, /outside the agent's home/],
    ];
    for (const [args, env, why] of cases) {
      const r = await run(args, { env });
      expect([args, env, r.code]).toEqual([args, env, 2]);
      expect(r.stderr).toMatch(why);
      expect(r.stdout).toBe("");
    }
  });

  it("puts a hard time limit on the command: a login or a status that hangs ends by SIGTERM (a copy of the helper with 1 s)", async () => {
    // As the real Claude Code: it does not end when stdin closes, and it ignores nothing else.
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ntrap 'echo term >> "${home}/limit.log"; exit 143' TERM\nwhile :; do sleep 0.1; done\n`);
    const copy = join(root, "agent-exec-1s");
    writeFileSync(copy, readFileSync(HELPER, "utf8").replace(/^readonly CLAUDE_LOGIN_LIMIT=\d+$/m, "readonly CLAUDE_LOGIN_LIMIT=1").replace(/^readonly CLAUDE_STATUS_LIMIT=\d+$/m, "readonly CLAUDE_STATUS_LIMIT=1"));
    chmodSync(copy, 0o755);
    for (const sub of ["login", "status", "logout"]) {
      const t0 = Date.now();
      const r = await new Promise<{ code: number | null }>((res) => {
        const c = spawn(copy, ["claude-auth", sub], { env: { ...baseEnv(), CLAUDE_CONFIG_DIR: `${home}/.claude` } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "ignore", "ignore"] });
        c.on("close", (code) => res({ code }));
      });
      expect([sub, r.code]).toEqual([sub, 124]);
      expect(Date.now() - t0).toBeLessThan(5_000);
    }
    expect(readFileSync(join(home, "limit.log"), "utf8")).toBe("term\nterm\nterm\n");
  });

  it("the limits: a login lives a little longer than the page's link and its check; a status ends before the console stops waiting", async () => {
    const { CHECK_MS, LINK_MS, STATUS_MS } = await import("../agents/claudelogin.js");
    const text = readFileSync(HELPER, "utf8");
    const login = Number(/^readonly CLAUDE_LOGIN_LIMIT=(\d+)$/m.exec(text)?.[1]) * 1000;
    const status = Number(/^readonly CLAUDE_STATUS_LIMIT=(\d+)$/m.exec(text)?.[1]) * 1000;
    expect(login).toBeGreaterThan(LINK_MS + CHECK_MS);
    expect(login).toBeLessThanOrEqual(LINK_MS + CHECK_MS + 5 * 60_000);
    expect(status).toBeLessThan(STATUS_MS);
    expect(text).toContain('/usr/bin/timeout -s TERM -k 5 "$limit" claude auth "$1"');
    expect(text).toContain('/usr/bin/timeout -s TERM -k 5 "$limit" claude auth logout < /dev/null');
  });

  it("no claude on AGENT_PATH: exit 127 (the page says that the Claude program is not on the server)", async () => {
    writeConf(["AGENT_PATH=/nonexistent"]);
    const r = await run(["claude-auth", "status"], { env: { CLAUDE_CONFIG_DIR: `${home}/.claude` } });
    expect(r.code).toBe(127);
  });
});

// claude-print: one answer of a model with no tool, on the agents' login (the console's own calls).
describe("choibot-agent-exec: claude-print", () => {
  let home = "";
  let bin = "";
  beforeEach(() => {
    home = mkdtempSync(join(ME.homedir, ".agent-exec-test-"));
    bin = join(root, "agentbin");
    mkdirSync(bin);
    // The fake: each arg on its own line between markers, its cwd, its env, then its stdin.
    writeFileSync(join(bin, "claude"), `#!/bin/bash\nfor a in "$@"; do printf '<%s>\\n' "$a"; done\necho "cwd=$(pwd -P)"\necho "$(pwd -P)" > "${home}/cwd"\ncat /proc/$$/environ | tr '\\0' '\\n' | sort | sed 's/^/env:/'\ncat\n`);
    chmodSync(join(bin, "claude"), 0o755);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
  });
  afterEach(() => { if (home.includes(".agent-exec-test-")) rmSync(home, { recursive: true, force: true }); });
  const env = () => ({ CLAUDE_CONFIG_DIR: `${home}/.claude`, LANG: "C.UTF-8" });

  it("runs claude with the fixed no-tool flags, the model and the system prompt as ONE argument; the prompt on stdin; a new folder in /tmp that goes", async () => {
    const system = "-You are the guide.\nLine two: 'quotes' $(not run) ; && |";
    const r = await run(["claude-print", "sonnet", system], { env: { ...SECRETS, ...env(), CHOIBOT_AGENT_PASS: "p" }, input: "the prompt\n" });
    expect(r.code, r.stderr).toBe(0);
    const args = [...r.stdout.matchAll(/^<([\s\S]*?)>$/gm)].map((m) => m[1]);
    expect(args).toEqual(["-p", "--output-format", "json", "--tools", "", "--restricted", "--strict-mcp-config", "--no-session-persistence", "--model", "sonnet", `--system-prompt=${system}`]);
    const cwd = readFileSync(join(home, "cwd"), "utf8").trim();
    expect(cwd).toMatch(/^\/tmp\/choibot-print\.[A-Za-z0-9]{6}$/);
    expect(existsSync(cwd)).toBe(false);
    const envLines = r.stdout.split("\n").filter((l) => l.startsWith("env:")).map((l) => l.slice(4).split("=")[0]).sort();
    expect(envLines).toEqual(["CLAUDE_CONFIG_DIR", "HOME", "LANG", "NO_COLOR", "PATH", "TERM"]);
    expect(r.stdout.trim().endsWith("the prompt")).toBe(true);
  });

  // Second read N6: the joined word must fit in one argument of exec (MAX_ARG_STRLEN 131071).
  it("a system prompt that is too long for one argument with its option: exit 2 with one line, before the exec", async () => {
    const most = 131071 - "--system-prompt=".length;
    const fits = await run(["claude-print", "sonnet", "a".repeat(most)], { env: env(), input: "" });
    expect(fits.code, fits.stderr.slice(0, 300)).toBe(0);
    expect(fits.stdout).toContain(`<--system-prompt=${"a".repeat(most)}>`);
    rmSync(join(home, "cwd"));
    const long = await run(["claude-print", "sonnet", "a".repeat(most + 1)], { env: env(), input: "" });
    expect([long.code, long.stdout]).toEqual([2, ""]);
    expect(long.stderr.trim()).toBe(`choibot-agent-exec: claude-print: the system prompt is too long for one argument (131072 bytes with its option; at most 131071)`);
    expect(existsSync(join(home, "cwd"))).toBe(false);
  });

  it("with no system prompt (the Brain review): the flags and the model only", async () => {
    const r = await run(["claude-print", "haiku"], { env: env(), input: "" });
    expect(r.code, r.stderr).toBe(0);
    expect([...r.stdout.matchAll(/^<([\s\S]*?)>$/gm)].map((m) => m[1]).slice(-2)).toEqual(["--model", "haiku"]);
  });

  // An install of today with the one sign-in off (M4): the old form runs the first claude on
  // AGENT_PATH as before (env's search), also a link or a file that a group can write. Only the
  // launches on the token check it (claude_bin): see the --token forms below.
  it("the old form runs the first claude on AGENT_PATH as before: a link, a dead link (the next one runs), a file that a group can write", async () => {
    const real = join(bin, "claude");
    const other = join(root, "linkbin");
    mkdirSync(other);
    symlinkSync(real, join(other, "claude"));
    const dead = join(root, "deadbin");
    mkdirSync(dead);
    symlinkSync(join(root, "absent"), join(dead, "claude"));
    for (const d of [other, dead]) {
      writeConf([`AGENT_PATH=${d}:${bin}:/usr/bin:/bin`]);
      const r = await run(["claude-print", "sonnet"], { env: env(), input: "" });
      expect([d, r.code, r.stderr]).toEqual([d, 0, ""]);
      expect([...r.stdout.matchAll(/^<([\s\S]*?)>$/gm)].map((m) => m[1]).slice(-2)).toEqual(["--model", "sonnet"]);
    }
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
    chmodSync(real, 0o775);
    expect((await run(["claude-print", "sonnet"], { env: env(), input: "" })).code).toBe(0);
    chmodSync(real, 0o755);
  });

  it("refuses a model name of another shape, a wrong count of arguments, and a config dir outside the agent's home", async () => {
    const cases: [string[], Record<string, string>, RegExp][] = [
      [["claude-print"], env(), /usage: claude-print/],
      [["claude-print", "sonnet", "s", "x"], env(), /usage: claude-print/],
      [["claude-print", "Sonnet"], env(), /model name refused/],
      [["claude-print", "--dangerously-skip-permissions"], env(), /model name refused/],
      [["claude-print", "son net"], env(), /model name refused/],
      [["claude-print", ""], env(), /model name refused/],
      [["claude-print", "sonnet"], { CLAUDE_CONFIG_DIR: join(root, ".claude") }, /outside the agent's home/],
      [["claude-print", "sonnet"], {}, /CLAUDE_CONFIG_DIR is not set/],
    ];
    for (const [args, e, why] of cases) {
      const r = await run(args, { env: e });
      expect([args, r.code]).toEqual([args, 2]);
      expect(r.stderr).toMatch(why);
      expect(r.stdout).toBe("");
    }
  });

  it("a TERM to the helper (sudo relays the console's stop) reaches the command, and the folder goes", async () => {
    writeFileSync(join(bin, "claude"), `#!/bin/bash\npwd -P > "${home}/cwd"\ntrap 'echo term >> "${home}/term.log"; exit 143' TERM\nwhile :; do sleep 0.1; done\n`);
    const child = spawn(HELPER, ["claude-print", "sonnet"], { env: { ...baseEnv(), ...env() } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "ignore", "ignore"] });
    for (let i = 0; i < 100 && !existsSync(join(home, "cwd")); i++) await new Promise((r) => setTimeout(r, 25));
    const done = new Promise<number | null>((res) => child.on("close", (code) => res(code)));
    child.kill("SIGTERM");
    await done;
    expect(readFileSync(join(home, "term.log"), "utf8")).toBe("term\n");
    expect(existsSync(readFileSync(join(home, "cwd"), "utf8").trim())).toBe(false);
  });

  it("a hard time limit (a copy of the helper with 1 s): a call that hangs ends with 124, and the folder goes", async () => {
    writeFileSync(join(bin, "claude"), `#!/bin/bash\npwd -P > "${home}/cwd"\nwhile :; do sleep 0.1; done\n`);
    const copy = join(root, "agent-exec-1s");
    writeFileSync(copy, readFileSync(HELPER, "utf8").replace(/^readonly CLAUDE_PRINT_LIMIT=\d+$/m, "readonly CLAUDE_PRINT_LIMIT=1"));
    chmodSync(copy, 0o755);
    const t0 = Date.now();
    const code = await new Promise<number | null>((res) => {
      const c = spawn(copy, ["claude-print", "sonnet"], { env: { ...baseEnv(), ...env() } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "ignore", "ignore"] });
      c.on("close", (x) => res(x));
    });
    expect(code).toBe(124);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(existsSync(readFileSync(join(home, "cwd"), "utf8").trim())).toBe(false);
  });

  it("the limit is a little longer than the console's longest call (the Brain review)", async () => {
    const { DISTILL_TIMEOUT_MS } = await import("./brain/distill.js");
    const limit = Number(/^readonly CLAUDE_PRINT_LIMIT=(\d+)$/m.exec(readFileSync(HELPER, "utf8"))?.[1]) * 1000;
    expect(limit).toBeGreaterThan(DISTILL_TIMEOUT_MS);
    expect(limit).toBeLessThanOrEqual(DISTILL_TIMEOUT_MS + 2 * 60_000);
  });
});

// claude-task: a Recurring task on the agents' login (bin/cron-runner.mjs in strong protection).
describe("choibot-agent-exec: claude-task", () => {
  let home = "";
  let bin = "";
  beforeEach(() => {
    home = mkdtempSync(join(ME.homedir, ".agent-exec-test-"));
    bin = join(root, "agentbin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/bash\nfor a in "$@"; do printf '<%s>\\n' "$a"; done\necho "cwd=$(pwd -P)"\ncat /proc/$$/environ | tr '\\0' '\\n' | sort | sed 's/^/env:/'\n`);
    chmodSync(join(bin, "claude"), 0o755);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
  });
  afterEach(() => { if (home.includes(".agent-exec-test-")) rmSync(home, { recursive: true, force: true }); });
  const taskEnv = () => ({ CLAUDE_CONFIG_DIR: `${home}/.claude`, CHOIBOT_AGENT_ID: "cron:j1", PORT: "3999", CRON_DATA_DIR: "/x/cron", TZ: "UTC" });
  const argsOf = (out: string) => [...out.matchAll(/^<([\s\S]*?)>$/gm)].map((m) => m[1]);

  it("runs claude in the task's cwd with -p, the runner's flags and the prompt last after \"--\", the env of spawn and the checked config dir", async () => {
    const repo = join(ws, "repo");
    mkdirSync(repo);
    // The text of --append-system-prompt comes in its own word or in the word of the option; claude
    // gets it in the word of the option (a text that starts with "-" is never read as a flag).
    const flags = ["--dangerously-skip-permissions", "--model", "sonnet", "--effort", "high", "--append-system-prompt", "Never merge.\nRules", "--setting-sources", "user", "--strict-mcp-config"];
    const want = ["--dangerously-skip-permissions", "--model", "sonnet", "--effort", "high", "--append-system-prompt=Never merge.\nRules", "--setting-sources", "user", "--strict-mcp-config"];
    const joined = await run(["claude-task", repo, "30", "--", "-p", "x y", ...want], { env: taskEnv() });
    expect(joined.code, joined.stderr).toBe(0);
    // Second read N3: the prompt goes on last, after "--" (the option scans of claude stop there).
    expect(argsOf(joined.stdout)).toEqual(["-p", ...want, "--", "x y"]);
    const dash = await run(["claude-task", repo, "30", "--", "-p", "x y", "--append-system-prompt", "--handle-uri"], { env: taskEnv() });
    expect(argsOf(dash.stdout)).toEqual(["-p", "--append-system-prompt=--handle-uri", "--", "x y"]);
    // Print mode takes one word as a prompt: a one-word task runs.
    const word = await run(["claude-task", repo, "30", "--", "-p", "ok"], { env: taskEnv() });
    expect([word.code, argsOf(word.stdout)]).toEqual([0, ["-p", "--", "ok"]]);
    const r = await run(["claude-task", repo, "30", "--", "-p", "do the task\nwith lines", ...flags], { env: { ...SECRETS, ...taskEnv() } });
    expect(r.code, r.stderr).toBe(0);
    expect(argsOf(r.stdout)).toEqual(["-p", ...want, "--", "do the task\nwith lines"]);
    expect(r.stdout).toContain(`cwd=${repo}`);
    const env = Object.fromEntries(r.stdout.split("\n").filter((l) => l.startsWith("env:")).map((l) => { const kv = l.slice(4); const i = kv.indexOf("="); return [kv.slice(0, i), kv.slice(i + 1)]; }));
    // TERM=dumb: bash sets it when the caller gives none, and it is in the env_keep list (as for spawn).
    expect(env).toEqual({ HOME: ME.homedir, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: `${home}/.claude`, CHOIBOT_AGENT_ID: "cron:j1", PORT: "3999", CRON_DATA_DIR: "/x/cron", TZ: "UTC", TERM: "dumb" });
  });

  it("refuses: a cwd outside the roots, minutes out of range, no -p first, any flag the runner does not use", async () => {
    const repo = join(ws, "repo2");
    mkdirSync(repo);
    const cases: [string[], RegExp][] = [
      [["claude-task", "/etc", "30", "--", "-p", "x"], /cwd outside/],
      [["claude-task", repo, "0", "--", "-p", "x"], /minutes refused/],
      [["claude-task", repo, "1441", "--", "-p", "x"], /minutes refused/],
      [["claude-task", repo, "1e3", "--", "-p", "x"], /minutes refused/],
      [["claude-task", repo, "30", "-p", "x", "y"], /usage: claude-task/],
      [["claude-task", repo, "30", "--", "--model", "sonnet"], /first argument must be -p/],
      [["claude-task", repo, "30", "--", "-p", "x", "--mcp-config", "/tmp/m.json"], /argument refused: --mcp-config/],
      [["claude-task", repo, "30", "--", "-p", "x", "--settings", "{}"], /argument refused: --settings/],
      [["claude-task", repo, "30", "--", "-p", "x", "--add-dir", "/"], /argument refused: --add-dir/],
      [["claude-task", repo, "30", "--", "-p", "x", "--model", "Son net"], /model name refused/],
      [["claude-task", repo, "30", "--", "-p", "x", "--effort", "--x"], /effort refused/],
      [["claude-task", repo, "30", "--", "-p", "x", "--setting-sources", "project"], /setting sources other than user/],
      [["claude-task", repo, "30", "--", "-p", "x", "--append-system-prompt"], /needs a text/],
      // Second read N3: the address rule and the hyphen rule of the prompt (after white space too).
      [["claude-task", repo, "30", "--", "-p", "cc://host/s do it"], /claude-task: the prompt starts with an address \(scheme:\/\/\)/],
      [["claude-task", repo, "30", "--", "-p", " \ncc://x"], /claude-task: the prompt starts with an address/],
      [["claude-task", repo, "30", "--", "-p", "Web+x.y-z://a b"], /claude-task: the prompt starts with an address/],
      [["claude-task", repo, "30", "--", "-p", "--handle-uri"], /claude-task: the prompt starts with a hyphen/],
      [["claude-task", repo, "30", "--", "-p", "  -x y"], /claude-task: the prompt starts with a hyphen/],
      // Second read N6: a joined text that is too long for one argument.
      [["claude-task", repo, "30", "--", "-p", "x", "--append-system-prompt", "a".repeat(131071 - "--append-system-prompt=".length + 1)],
        /^choibot-agent-exec: claude-task: the --append-system-prompt text is too long for one argument \(131072 bytes with its option; at most 131071\)$/m],
    ];
    for (const [args, why] of cases) {
      const r = await run(args, { env: taskEnv() });
      expect([args, r.code]).toEqual([args, 2]);
      expect(r.stderr).toMatch(why);
      expect(r.stdout).toBe("");
    }
    // The longest joined text that fits goes on.
    const most = 131071 - "--append-system-prompt=".length;
    const fits = await run(["claude-task", repo, "30", "--", "-p", "x", "--append-system-prompt", "a".repeat(most)], { env: taskEnv() });
    expect([fits.code, argsOf(fits.stdout)]).toEqual([0, ["-p", `--append-system-prompt=${"a".repeat(most)}`, "--", "x"]]);
    const outside = await run(["claude-task", repo, "30", "--", "-p", "x"], { env: { ...taskEnv(), CLAUDE_CONFIG_DIR: join(root, ".claude") } });
    expect([outside.code, outside.stderr]).toEqual([2, expect.stringMatching(/outside the agent's home/)]);
  });

  it("a hard limit: the task's minutes + a margin; a copy with 1 s ends a hanging task with 124", async () => {
    const text = readFileSync(HELPER, "utf8");
    expect(text).toContain('/usr/bin/timeout -s TERM -k 30 "$(( minutes * 60 + CLAUDE_TASK_MARGIN ))" claude "${args[@]}"');
    expect(Number(/^readonly CLAUDE_TASK_MARGIN=(\d+)$/m.exec(text)?.[1])).toBe(60);
    writeFileSync(join(bin, "claude"), "#!/bin/sh\nwhile :; do sleep 0.1; done\n");
    const copy = join(root, "agent-exec-1s");
    writeFileSync(copy, text.replace('"$(( minutes * 60 + CLAUDE_TASK_MARGIN ))"', "1"));
    chmodSync(copy, 0o755);
    const repo = join(ws, "repo3");
    mkdirSync(repo);
    const t0 = Date.now();
    const code = await new Promise<number | null>((res) => {
      const c = spawn(copy, ["claude-task", repo, "1", "--", "-p", "x"], { env: { ...baseEnv(), ...taskEnv() } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "ignore", "ignore"] });
      c.on("close", (x) => res(x));
    });
    expect(code).toBe(124);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

// git-identity: the commit name of the agent user. A fake git first on AGENT_PATH: the real
// ~/.gitconfig of this user is never touched.
describe("choibot-agent-exec: git-identity", () => {
  let bin = "";
  beforeEach(() => {
    bin = join(root, "agentbin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do printf '<%s>' "$a"; done >> "${root}/git.log"\necho " HOME=$HOME PWD=$(pwd -P)" >> "${root}/git.log"\n`);
    chmodSync(join(bin, "git"), 0o755);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
  });
  const log = () => (existsSync(join(root, "git.log")) ? readFileSync(join(root, "git.log"), "utf8") : "");

  it("sets user.name and user.email with git config --global, as the agent, in its home, with its own HOME", async () => {
    const r = await run(["git-identity", "Ada Lovelace (Ä)", "1+ada@users.noreply.github.com"], { env: { ...SECRETS, HOME: "/caller/home" } });
    expect(r.code, r.stderr).toBe(0);
    const home = realpathSync(ME.homedir);
    expect(log()).toBe(`<config><--global><user.name><Ada Lovelace (Ä)> HOME=${ME.homedir} PWD=${home}\n<config><--global><user.email><1+ada@users.noreply.github.com> HOME=${ME.homedir} PWD=${home}\n`);
  });

  it("refuses a name or an e-mail of another shape, and runs no git", async () => {
    for (const [args, why] of [
      [["git-identity", "Ada"], /usage: git-identity/],
      [["git-identity", "", "a@b.c"], /name refused/],
      [["git-identity", "-c core.sshCommand=x", "a@b.c"], /name refused/],
      [["git-identity", "Ada <evil@x>", "a@b.c"], /name refused/],
      [["git-identity", "Ada\nB", "a@b.c"], /control character/],
      [["git-identity", "x".repeat(401), "a@b.c"], /name refused/],
      [["git-identity", "Ada", "no-at-sign"], /e-mail refused/],
      [["git-identity", "Ada", "a@b c"], /e-mail refused/],
      [["git-identity", "Ada", "-x@b.c"], /e-mail refused/],
    ] as [string[], RegExp][]) {
      const r = await run(args);
      expect([args, r.code]).toEqual([args, 2]);
      expect(r.stderr).toMatch(why);
    }
    expect(log()).toBe("");
  });
});

// Design B: an agent's own clone (repo-clone, repo-remove) and a read as the agent (read-file).
// Real git and Node, as this user; the Claude config dir in a throwaway folder of the home.
describe("choibot-agent-exec: repo-clone, repo-remove, read-file", () => {
  let home = "";
  let repo = "";
  let clones = "";
  let sha = "";
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8" }).trim();
  beforeEach(() => {
    home = mkdtempSync(join(ME.homedir, ".agent-exec-test-"));
    repo = join(ws, "repo");
    mkdirSync(repo);
    g(repo, "init", "-q");
    writeFileSync(join(repo, "README.md"), "hello\n");
    g(repo, "add", "README.md");
    g(repo, "commit", "-qm", "first");
    sha = g(repo, "rev-parse", "HEAD");
    clones = join(homes, "clones");
    mkdirSync(clones);
    writeConf([`AGENT_PATH=${join(process.execPath, "..")}:/usr/bin:/bin`]);
  });
  afterEach(() => { if (home.includes(".agent-exec-test-")) rmSync(home, { recursive: true, force: true }); });
  const env = () => ({ CLAUDE_CONFIG_DIR: `${home}/.claude` });

  it("repo-clone: the agent's own clone, through the transport, with the console's objects as alternates, on its branch, with the excludes and the trust of the clones' folder", async () => {
    mkdirSync(join(home, ".claude"));
    const r = await run(["repo-clone", repo, "a1", "agent/a1", sha], { env: env() });
    expect(r.code, r.stderr).toBe(0);
    const dest = join(clones, "a1");
    expect(r.stdout).toBe(`${dest}\n`);
    expect(g(dest, "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent/a1");
    expect(g(dest, "rev-parse", "HEAD")).toBe(sha);
    expect(g(dest, "remote")).toBe("console");
    expect(readFileSync(join(dest, ".git", "objects", "info", "alternates"), "utf8").trim()).toBe(join(realpathSync(repo), ".git", "objects"));
    expect(readFileSync(join(dest, ".git", "info", "exclude"), "utf8")).toContain(".choibot/\n.choibot-hooks.json\n");
    const trust = JSON.parse(readFileSync(join(home, ".claude", ".claude.json"), "utf8"));
    expect(trust.projects[realpathSync(clones)].hasTrustDialogAccepted).toBe(true);
    // The console's repo is not changed: no new branch, no new ref.
    expect(g(repo, "branch", "--format=%(refname:short)")).toBe("main");
    // The remote console (part 3): its upload-pack names the console's repo as safe on its own
    // command line, and it maps the console's copy of the GitHub branches to console/*.
    expect(g(dest, "config", "--get", "remote.console.uploadpack")).toBe(`git -c safe.directory=${realpathSync(repo)}/.git upload-pack`);
    expect(g(dest, "config", "--get-all", "remote.console.fetch")).toBe("+refs/remotes/origin/*:refs/remotes/console/*");
    // The console fetched its base from GitHub (here: a ref set by hand): the agent gets it.
    writeFileSync(join(repo, "next.txt"), "n\n");
    g(repo, "add", "next.txt");
    g(repo, "commit", "-qm", "next");
    g(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    g(dest, "fetch", "-q", "console");
    expect(g(dest, "rev-parse", "console/main")).toBe(g(repo, "rev-parse", "HEAD"));
  });

  // The console's own call, not an env set by hand: spawnAgent runs cloneForAgent, and the sudo
  // call runs this helper as this user (sudo's env_keep is the env the console gives it). The
  // console has no CLAUDE_CONFIG_DIR of its own, as on a hosted server. Then the helper's spawn
  // verb runs the launch the console gave (claude-trust.ts onboardedLaunch): the agent's Node
  // marks the first-run screens done in the same Claude folder, next to the trust of the clone,
  // and the program (a fake claude) starts on the session's terminal with its args unchanged.
  it("an agent on a repo starts: repo-clone passes with the env the console gives it, the agent's spawn gets the same Claude folder, and the helper's spawn of its launch marks that folder and starts the program", async () => {
    mkdirSync(join(home, ".claude"));
    const seen = join(root, "claude.argv");
    const fakeClaude = script("fake-claude", [
      "#!/bin/sh",
      '[ -t 0 ] && t=tty || t=notty',
      // The config as Claude would read it at its start.
      `cp "$CLAUDE_CONFIG_DIR/.claude.json" '${seen}.config'`,
      `{ printf '%s\\0' "$t" "$CLAUDE_CONFIG_DIR" "$@"; } > '${seen}.tmp' && mv '${seen}.tmp' '${seen}'`,
      "exec sleep 300",
      "",
    ].join("\n"));
    for (const d of ["uploads", "settings"]) mkdirSync(join(homes, d), { mode: 0o750 });
    const sudo: CloneRun = (_bin, args, o, cb) => {
      const [, , , helper, ...rest] = args; // -n -u #uid helper verb ...
      execFile(helper, rest, { env: { ...o.env, ...baseEnv() }, timeout: o.timeout, maxBuffer: o.maxBuffer, encoding: "buffer" }, (err, out, errOut) => cb(err, out, errOut));
    };
    const own = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      vi.stubEnv("AGENT_HOME_ROOT", homes);
      vi.stubEnv("CHIEF_ENABLED", "1");
      vi.stubEnv("CHIEF_USER_AUTH", "log");
      vi.stubEnv("CHIEF_CONSOLE_URL", "https://c.example");
      vi.stubEnv("CHIEF_AGENT_UID", "4242");
      vi.stubEnv("AGENT_CLAUDE_CONFIG_DIR", `${home}/.claude`);
      vi.stubEnv("CLAUDE_CODE_EXECUTABLE", fakeClaude);
      setCloneExec({ sudo: "/usr/bin/sudo", helper: HELPER, uid: 4242 }, sudo);
      setAgentHelper(true);
      type Spawned = { cwd: string; command: string; args: string[]; env?: Record<string, string>; helperLaunch?: HelperLaunch };
      const spawned: Spawned[] = [];
      const d = {
        terminals: { spawn: (o: Spawned) => { spawned.push(o); }, kill: () => {} } as never,
        store: new SessionStore(join(root, "store")), hub: new EventHub(), workspaceDir: ws, worktreeRoot: wt, port: 3100,
      };
      const r = await spawnAgent(d, { repo, prompt: "hi there", runtime: "claude" });
      if (!r.ok) throw new Error(`the spawn failed: ${r.error}`);
      const dest = join(homes, "clones", r.id);
      expect(g(dest, "rev-parse", "HEAD")).toBe(sha);
      expect(g(dest, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`agent/${r.id.slice(0, 8)}`);
      // The trust key went into the agent's Claude folder: the one its spawn gets.
      const trust = JSON.parse(readFileSync(join(home, ".claude", ".claude.json"), "utf8"));
      expect(trust.projects[realpathSync(clones)].hasTrustDialogAccepted).toBe(true);
      expect(spawned.map((o) => [o.cwd, o.env?.CLAUDE_CONFIG_DIR])).toEqual([[dest, `${home}/.claude`]]);
      const [o] = spawned;
      expect(o.command).toBe(fakeClaude);
      expect(o.helperLaunch).toEqual({ verb: "spawn", ...onboardedLaunch(fakeClaude, o.args, dest) });
      const l = o.helperLaunch!;
      if (l.verb !== "spawn") throw new Error("not the plain launcher");

      // The helper's spawn verb, as terminal.ts calls it (helperSpawnCommand, helperEnv).
      const s = sock(`choibot-${r.id}.sock`);
      ptyRun(["spawn", s, dest, "--", l.command, ...l.args], helperEnv(o.env ?? {}));
      await waitFor(() => existsSync(seen), 10_000);
      expect(readFileSync(seen, "utf8").split("\0").slice(0, -1)).toEqual(["tty", `${home}/.claude`, ...o.args]);
      // The Claude folder had no .claude.json before repo-clone. At Claude's start: the first-run
      // mark, the helper's trust of the clones' folder, and the trust of the clone itself (a git
      // repo root: Claude 2.1.332 counts no trusted parent above it).
      const cfg = JSON.parse(readFileSync(`${seen}.config`, "utf8"));
      expect(cfg.hasCompletedOnboarding).toBe(true);
      expect(cfg.projects[realpathSync(clones)].hasTrustDialogAccepted).toBe(true);
      expect(cfg.projects[realpathSync(dest)].hasTrustDialogAccepted).toBe(true);
      expect(Object.keys(cfg.projects)).toEqual([realpathSync(clones), realpathSync(dest)]);
      // No shell stays between dtach and the program: the launch execs it.
      const programs = (): string[] => {
        const m = masterOf(s);
        return m ? childrenOf(m.pid).map((k) => { try { return readFileSync(`/proc/${k}/cmdline`, "utf8").split("\0")[0]; } catch { return "?"; } }) : [];
      };
      await waitFor(() => programs().join() === "sleep", 6000).catch(() => {});
      expect(programs()).toEqual(["sleep"]);
    } finally {
      if (own !== undefined) process.env.CLAUDE_CONFIG_DIR = own;
      setCloneExec(null);
      setAgentHelper(false);
      vi.unstubAllEnvs();
    }
  });

  it("repo-clone refuses a repo whose path has a character that the upload-pack command line cannot hold", async () => {
    mkdirSync(join(home, ".claude"));
    const odd = join(ws, "my repo");
    mkdirSync(odd);
    g(odd, "init", "-q");
    writeFileSync(join(odd, "f"), "x");
    g(odd, "add", "f");
    g(odd, "commit", "-qm", "one");
    const r = await run(["repo-clone", odd, "a1", "agent/a1", g(odd, "rev-parse", "HEAD")], { env: env() });
    expect([r.code, r.stderr]).toEqual([2, expect.stringMatching(/only letters, digits and \. _ - \/ in its path/)]);
    expect(existsSync(join(clones, "a1"))).toBe(false);
  });

  it("upload-pack: git-upload-pack in the agent's clone, as the console's --upload-pack (git appends the path); any other path refused", async () => {
    mkdirSync(join(home, ".claude"));
    expect((await run(["repo-clone", repo, "a1", "agent/a1", sha], { env: env() })).code).toBe(0);
    const dest = join(clones, "a1");
    const lsRemote = (verbArgs: string, path: string) => new Promise<{ code: number | null; out: string; err: string }>((res) => {
      const c = spawn("git", ["ls-remote", `--upload-pack=${HELPER} upload-pack ${verbArgs}`, path], { env: { ...baseEnv(), PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv });
      let out = ""; let err = "";
      c.stdout.on("data", (d) => { out += d; });
      c.stderr.on("data", (d) => { err += d; });
      c.on("close", (code) => res({ code, out, err }));
    });
    const ok = await lsRemote("a1", dest);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain(`${sha}\trefs/heads/agent/a1`);
    // The path that git appends must be the clone of that id itself.
    expect((await lsRemote("a1", repo)).err).toMatch(/the repo is not the clone of a1/);
    mkdirSync(join(clones, "a2"));
    expect((await lsRemote("a2", dest)).err).toMatch(/no clone of a2|the repo is not the clone of a2/);
    expect((await lsRemote("../a1", dest)).err).toMatch(/agent id refused/);
    symlinkSync(dest, join(clones, "a3"));
    expect((await lsRemote("a3", join(clones, "a3"))).err).toMatch(/no clone of a3/);
    expect((await run(["upload-pack", "a1"])).stderr).toMatch(/usage: upload-pack/);
  });

  it("repo-clone refuses: an id, a branch or a sha of another shape, a repo outside the workspace, a clone that exists, a clones' folder that is a link", async () => {
    const cases: [string[], RegExp][] = [
      [["repo-clone", repo, "../a1", "b", sha], /agent id refused/],
      [["repo-clone", repo, "-a", "b", sha], /agent id refused/],
      [["repo-clone", repo, "a1", "-b", sha], /branch name refused/],
      [["repo-clone", repo, "a1", "a..b", sha], /branch name refused/],
      [["repo-clone", repo, "a1", "a b", sha], /branch name refused/],
      [["repo-clone", repo, "a1", "b.lock", sha], /branch name refused/],
      [["repo-clone", repo, "a1", "b", "HEAD"], /start commit refused/],
      [["repo-clone", root, "a1", "b", sha], /repo refused/],
      [["repo-clone", "repo", "a1", "b", sha], /absolute path/],
    ];
    for (const [args, why] of cases) {
      const r = await run(args, { env: env() });
      expect([args, r.code]).toEqual([args, 2]);
      expect(r.stderr).toMatch(why);
    }
    mkdirSync(join(clones, "a2"));
    expect((await run(["repo-clone", repo, "a2", "b", sha], { env: env() })).stderr).toMatch(/a clone of a2 exists/);
    // The clones' folder made by an agent as a link (before strong-setup made it): refused.
    rmSync(clones, { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), clones);
    const r = await run(["repo-clone", repo, "a3", "b", sha], { env: env() });
    expect([r.code, r.stderr]).toEqual([2, expect.stringMatching(/no clones folder/)]);
    expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
  });

  it("repo-remove: the clone of that id only; a link there is removed, never followed", async () => {
    mkdirSync(join(clones, "a1"));
    writeFileSync(join(clones, "a1", "f"), "x");
    expect((await run(["repo-remove", "a1"])).code).toBe(0);
    expect(existsSync(join(clones, "a1"))).toBe(false);
    const target = join(root, "keep");
    mkdirSync(target);
    writeFileSync(join(target, "f"), "x");
    symlinkSync(target, join(clones, "a2"));
    expect((await run(["repo-remove", "a2"])).code).toBe(0);
    expect(existsSync(join(target, "f"))).toBe(true);
    for (const bad of ["../x", "a/b", ""]) expect((await run(["repo-remove", bad])).stderr).toMatch(/agent id refused|usage/);
  });

  it("repo-read: state, changed and diff of the agent's clone against the console's base commit, framed; the clone's own index is not changed", async () => {
    mkdirSync(join(home, ".claude"));
    expect((await run(["repo-clone", repo, "a1", "agent/a1", sha], { env: env() })).code).toBe(0);
    const dest = join(clones, "a1");
    writeFileSync(join(dest, "README.md"), "hello\nagent\n");
    writeFileSync(join(dest, "new.txt"), "n\n");
    const read = async (what: string) => {
      const r = await run(["repo-read", "a1", what, sha]);
      expect(r.code, r.stderr).toBe(0);
      return parseRead(Buffer.from(r.stdout));
    };
    const st = await read("state");
    expect([...st.keys()]).toEqual(["head", "sha", "aheadbehind", "staged", "unstaged", "untracked", "stashes"]);
    expect(st.get("head")).toEqual({ code: 0, out: "agent/a1\n" });
    expect(st.get("unstaged")).toEqual({ code: 0, out: "README.md\n" });
    expect(st.get("untracked")).toEqual({ code: 0, out: "new.txt\n" });
    expect(st.get("aheadbehind")).toEqual({ code: 0, out: "0\t0\n" });
    const ch = await read("changed");
    expect(ch.get("namestatus")).toEqual({ code: 0, out: "M\tREADME.md\n" });
    expect(ch.get("numstat")).toEqual({ code: 0, out: "1\t0\tREADME.md\0" });
    const df = (await read("diff")).get("diff")!;
    expect(df.code).toBe(0);
    expect(df.out).toContain("+agent");
    expect(df.out).toContain("b/new.txt");
    // The intent-to-add was on a copy: the clone's index still does not know new.txt.
    expect(g(dest, "ls-files")).toBe("README.md");
  });

  it("repo-read: a step that fails gives its frame and the read goes on (a detached HEAD, a base commit the clone does not know); an output above its cap gives 98 and no bytes", async () => {
    mkdirSync(join(home, ".claude"));
    expect((await run(["repo-clone", repo, "a1", "agent/a1", sha], { env: env() })).code).toBe(0);
    const dest = join(clones, "a1");
    writeFileSync(join(dest, "README.md"), "hello\nagent\n");
    const steps = ["head", "sha", "aheadbehind", "staged", "unstaged", "untracked", "stashes"];
    // A detached HEAD: symbolic-ref exits 1, as in a worktree; the git bar says "detached".
    g(dest, "checkout", "-q", "--detach");
    let r = await run(["repo-read", "a1", "state", sha]);
    expect(r.code, r.stderr).toBe(0);
    let m = parseRead(Buffer.from(r.stdout));
    expect([...m.keys()]).toEqual(steps);
    expect(m.get("head")).toEqual({ code: 1, out: "" });
    expect(m.get("unstaged")).toEqual({ code: 0, out: "README.md\n" });
    // A base commit that the clone does not know: that step fails, the steps after it still run.
    const unknown = "1".repeat(40);
    r = await run(["repo-read", "a1", "state", unknown]);
    expect(r.code, r.stderr).toBe(0);
    m = parseRead(Buffer.from(r.stdout));
    expect([...m.keys()]).toEqual(steps);
    expect(m.get("aheadbehind")?.code).toBe(128);
    expect(m.get("stashes")).toEqual({ code: 0, out: "" });
    // No fork point for "changed" or "diff": one reason line, exit 2 (not a silent end of the script).
    for (const what of ["changed", "diff"]) {
      r = await run(["repo-read", "a1", what, unknown]);
      expect([r.code, r.stderr]).toEqual([2, expect.stringMatching(/no fork point/)]);
    }
    // A copy of the helper with small caps: a list step of 4 bytes is at its cap, one of 10 is above it.
    const copy = join(root, "agent-exec-small-caps");
    const text = readFileSync(HELPER, "utf8");
    const small = text.replace(/^readonly REPO_READ_LIST_MAX=\d+$/m, "readonly REPO_READ_LIST_MAX=4").replace(/^readonly REPO_READ_DIFF_MAX=\d+$/m, "readonly REPO_READ_DIFF_MAX=10");
    expect(small.match(/^readonly REPO_READ_(LIST|DIFF)_MAX=(4|10)$/gm)).toHaveLength(2);
    writeFileSync(copy, small);
    chmodSync(copy, 0o755);
    r = await run(["repo-read", "a1", "state", sha], { helper: copy });
    expect(r.code, r.stderr).toBe(0);
    m = parseRead(Buffer.from(r.stdout));
    expect([...m.keys()]).toEqual(steps);
    expect(m.get("aheadbehind")).toEqual({ code: 0, out: "0\t0\n" });
    expect(m.get("unstaged")).toEqual({ code: 98, out: "" });
    r = await run(["repo-read", "a1", "diff", sha], { helper: copy });
    expect(r.code, r.stderr).toBe(0);
    expect(parseRead(Buffer.from(r.stdout)).get("diff")).toEqual({ code: 98, out: "" });
  });

  it("repo-read: the diff steps take no external diff, no textconv and no colour from the agent's git config", async () => {
    mkdirSync(join(home, ".claude"));
    expect((await run(["repo-clone", repo, "a1", "agent/a1", sha], { env: env() })).code).toBe(0);
    const dest = join(clones, "a1");
    writeFileSync(join(dest, "README.md"), "hello\nagent\n");
    const ext = join(root, "ext.sh");
    writeFileSync(ext, "#!/bin/sh\necho EXTERNAL\n");
    chmodSync(ext, 0o755);
    g(dest, "config", "diff.external", ext);
    g(dest, "config", "diff.conv.textconv", ext);
    g(dest, "config", "color.ui", "always");
    writeFileSync(join(dest, ".git", "info", "attributes"), "*.md diff=conv\n");
    const read = async (what: string) => parseRead(Buffer.from((await run(["repo-read", "a1", what, sha])).stdout));
    const df = (await read("diff")).get("diff")!;
    expect(df.code).toBe(0);
    expect(df.out).toContain("+agent");
    expect(df.out).not.toContain("EXTERNAL");
    expect(df.out).not.toContain("\x1b[");
    const ch = await read("changed");
    expect(ch.get("numstat")).toEqual({ code: 0, out: "1\t0\tREADME.md\0" });
    expect(ch.get("namestatus")).toEqual({ code: 0, out: "M\tREADME.md\n" });
    expect((await read("state")).get("unstaged")).toEqual({ code: 0, out: "README.md\n" });
  });

  it("repo-read refuses: an id, a read or a sha of another shape, no clone, a clone that is a link", async () => {
    const cases: [string[], RegExp][] = [
      [["repo-read", "../a1", "state", sha], /agent id refused/],
      [["repo-read", "a1", "log", sha], /unknown read/],
      [["repo-read", "a1", "state", "HEAD"], /base commit refused/],
      [["repo-read", "a1", "state", sha], /no clone of a1/],
    ];
    for (const [args, why] of cases) {
      const r = await run(args);
      expect([args, r.code, r.stderr]).toEqual([args, 2, expect.stringMatching(why)]);
    }
    symlinkSync(repo, join(clones, "a2"));
    expect((await run(["repo-read", "a2", "state", sha])).stderr).toMatch(/no clone of a2/);
  });

  it("read-file: the bytes of a regular file inside a root, at most the asked size; else one reason line", async () => {
    const f = join(clones, "a1", "page.html");
    mkdirSync(join(clones, "a1"));
    writeFileSync(f, "<p>hi</p>");
    const r = await run(["read-file", f, "100"]);
    expect([r.code, r.stdout]).toEqual([0, "<p>hi</p>"]);
    expect((await run(["read-file", f, "5"])).stderr).toMatch(/larger than 5 bytes/);
    expect((await run(["read-file", f, "0"])).stderr).toMatch(/max refused/);
    expect((await run(["read-file", f, "999999999"])).stderr).toMatch(/max refused/);
    expect((await run(["read-file", join(clones, "a1"), "100"])).stderr).toMatch(/not a regular file/);
    expect((await run(["read-file", "page.html", "100"])).stderr).toMatch(/must be absolute/);
    // A link in the middle of the path to a folder outside the roots: refused by its real path.
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "s");
    symlinkSync(outside, join(clones, "a1", "mid"));
    const r2 = await run(["read-file", join(clones, "a1", "mid", "secret"), "100"]);
    expect([r2.code, r2.stdout]).toEqual([2, ""]);
    expect(r2.stderr).toMatch(/outside WORKTREE_ROOT, WORKSPACE_DIR and AGENT_HOME_ROOT/);
  });
});

describe("not hardened (flag off)", () => {
  it("TerminalManager's dtach argv stays the direct one: no sudo, no helper", () => {
    const { command, args } = persistCommand({ dtach: DTACH_BIN, systemdRun: null }, "/tmp/hct-x/choibot-a.sock", "claude", ["--x"]);
    expect(command).toBe(DTACH_BIN);
    expect(args).toEqual(["-A", "/tmp/hct-x/choibot-a.sock", "-E", "-z", "-r", "winch", "claude", "--x"]);
    expect([command, ...args].join(" ")).not.toMatch(/sudo|choibot-agent-exec/);
  });
});

// The second account of strong protection (server/chief/chiefaccount.ts): with CHIEF_UID and
// CHIEF_DTACH_DIR in the conf, the helper that runs as CHIEF_UID (here: the test's own uid) takes
// sockets only in CHIEF_DTACH_DIR, a cwd only in AGENT_HOME_ROOT/chief, and ten verbs; the
// helper of another uid never starts in AGENT_HOME_ROOT/chief.
describe("choibot-agent-exec: the persistent agents' account", () => {
  let chiefDtach = "";
  const chiefConf = (uid = ME.uid, keys = chiefKeys()): void => writeConf([`CHIEF_UID=${uid}`, `CHIEF_DTACH_DIR=${chiefDtach}`, ...keys]);
  beforeEach(() => {
    chiefDtach = mkdtempSync(HCT);
    extraDirs.push(chiefDtach);
    mkdirSync(join(homes, "chief", "fleet-master"), { recursive: true });
  });

  it("the conf takes both keys or none, a uid that is not 0, and a folder that is not DTACH_DIR", async () => {
    for (const extra of [[`CHIEF_UID=${ME.uid}`], [`CHIEF_DTACH_DIR=/tmp/x`], ["CHIEF_UID=0", `CHIEF_DTACH_DIR=${chiefDtach}`], [`CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${dtachDir}`], [`CHIEF_UID=${ME.uid}`, "CHIEF_DTACH_DIR=rel/dir"]]) {
      writeConf(extra);
      const r = await run(["probe"]);
      expect(r.code, extra.join(" ")).toBe(2);
      expect(r.stderr, extra.join(" ")).toMatch(/CHIEF_UID|CHIEF_DTACH_DIR/);
    }
  });

  it("probe as that account checks its own dtach folder and its homes", async () => {
    chiefConf();
    expect(await run(["probe"])).toMatchObject({ code: 0, stdout: "ok\n" });
    rmSync(join(homes, "chief"), { recursive: true });
    const r = await run(["probe"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/the persistent agents' homes are not a directory/);
  });

  it("as that account: a socket only in CHIEF_DTACH_DIR, a cwd only in its homes", async () => {
    chiefConf();
    const cwd = join(homes, "chief", "fleet-master");
    // The workers' dtach folder is not its own.
    const inWorkers = await run(["spawn", join(dtachDir, "choibot-fleet-master.sock"), cwd, "--", "/bin/cat"]);
    expect(inWorkers.code).toBe(2);
    expect(inWorkers.stderr).toMatch(/socket outside DTACH_DIR/);
    // A cwd outside its homes (a worker's worktree, the workspace) is refused.
    for (const other of [wt, ws, homes]) {
      const r = await run(["spawn", join(chiefDtach, "choibot-fleet-master.sock"), other, "--", "/bin/cat"]);
      expect(r.code, other).toBe(2);
      expect(r.stderr, other).toMatch(/cwd outside the persistent agents' homes/);
    }
    // Its own folder and home: the session starts.
    const s = join(chiefDtach, "choibot-fleet-master.sock");
    sockets.push(s);
    const out = join(root, "chief-cwd.out");
    const a = ptyRun(["spawn", s, cwd, "--", "/bin/sh", "-c", 'pwd -P > "$0"; exec /bin/cat', out]);
    await waitFor(() => existsSync(out), 6000);
    expect(readFileSync(out, "utf8").trim()).toBe(cwd);
    expect(existsSync(s)).toBe(true);
    a.p.kill();
  }, 20_000);

  it("as that account: alive, on its own dtach folder only", async () => {
    chiefConf();
    expect(await run(["alive", join(chiefDtach, "choibot-fleet-master.sock")])).toMatchObject({ code: 0, stdout: "unknown\n" });
    const r = await run(["alive", join(dtachDir, "choibot-fleet-master.sock")]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/socket outside DTACH_DIR/);
  });

  it("as that account: only probe, env-check, core-check, spawn, attach, kill, kill-clients, pids, alive, claude-auth, read-thread, session-ensure, git-safe and home-remove", async () => {
    chiefConf();
    const f = join(homes, "chief", "fleet-master", "x.txt");
    writeFileSync(f, "x");
    for (const args of [["run", ws, "--", "/bin/true"], ["read-file", f, "10"], ["claude-print", "haiku"], ["git-identity", "a", "b@c.d"], ["repo-remove", "w1"]]) {
      const r = await run(args);
      expect(r.code, args[0]).toBe(2);
      expect(r.stderr, args[0]).toMatch(new RegExp(`verb refused for the persistent agents' account: ${args[0]}`));
    }
  });

  it("as that account: env-check is taken", async () => {
    chiefConf();
    expect(await run(["env-check"], { env: { CHOIBOT_AGENT_ID: "env-check" } })).toMatchObject({ code: 0, stdout: "CHOIBOT_AGENT_ID\n" });
  });

  it("as that account: core-check is taken", async () => {
    chiefConf();
    const pattern = join(root, "pattern");
    writeFileSync(pattern, "@/run/x.sock\n");
    const copy = helperCopy(HELPER, join(root, "helper-core"), [[CORE_PATTERN, pattern]]);
    expect(await run(["core-check"], { helper: copy })).toMatchObject({ code: 2, stdout: "", stderr: `choibot-agent-exec: ${CORE_SOCKET}\n` });
    if (!HARD_ZERO && !OWN_PATTERN.startsWith("@")) expect(await run(["core-check"])).toMatchObject({ code: 0, stdout: "ok\n", stderr: "" });
  });

  it("as that account: claude-auth (its own sign-in), read-thread and session-ensure (its own session files), git-safe and home-remove are taken", async () => {
    chiefConf();
    for (const args of [["claude-auth", "status"], ["read-thread", "/x/projects/a.jsonl", "0", "0"], ["session-ensure", "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e", "-x"], ["git-safe", "/x"], ["home-remove", "app"]]) {
      const r = await run(args);
      expect(r.stderr, args[0]).not.toMatch(/verb refused|unknown verb/);
    }
  });

  it("as that account: read-tasks (its own task files) is taken", async () => {
    chiefConf();
    const cfg = realpathSync(mkdtempSync(join(ME.homedir, ".hct-claude-")));
    try {
      mkdirSync(join(cfg, "tasks", "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e"), { recursive: true });
      writeFileSync(join(cfg, "tasks", "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e", "1.json"), "{}");
      const r = await run(["read-tasks", "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e"], { env: { CLAUDE_CONFIG_DIR: cfg } });
      expect([r.code, r.stdout, r.stderr]).toEqual([0, "tasks 1\n1.json 2\n{}\n", ""]);
    } finally { rmSync(cfg, { recursive: true, force: true }); }
  });

  it("the helper of another uid never starts in the persistent agents' homes", async () => {
    chiefConf(ME.uid + 1);
    const r = await run(["spawn", join(dtachDir, "choibot-w1.sock"), join(homes, "chief", "fleet-master"), "--", "/bin/cat"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/cwd in the persistent agents' homes refused for this account/);
    // Its own sockets stay in DTACH_DIR, as before.
    const inChief = await run(["spawn", join(chiefDtach, "choibot-w1.sock"), ws, "--", "/bin/cat"]);
    expect(inChief.code).toBe(2);
    expect(inChief.stderr).toMatch(/socket outside DTACH_DIR/);
    expect(await run(["probe"])).toMatchObject({ code: 0, stdout: "ok\n" });
  });

  it("as that account: probe stops with one line when CHIEF_TMP_DIR, CHIEF_TSCONFIG or AGENT_UID is missing or not as it must be", async () => {
    const keys = chiefKeys();
    const [tmpKey, tsKey, uidKey] = keys;
    const tmp = keyOf(keys, "CHIEF_TMP_DIR");
    const box = mkdtempSync(HCT);
    extraDirs.push(box);
    const at = (...p: string[]) => join(box, ...p);
    // A 0700 folder in a folder that every account can write; the same in a sticky folder is taken.
    mkdirSync(at("open"));
    chmodSync(at("open"), 0o777);
    mkdirSync(at("open", "t"), { mode: 0o700 });
    mkdirSync(at("sticky"));
    chmodSync(at("sticky"), 0o1777);
    mkdirSync(at("sticky", "t"), { mode: 0o700 });
    mkdirSync(at("wide"));
    chmodSync(at("wide"), 0o750);
    // 0700 with an access list (an entry with no rights keeps the mode bits).
    mkdirSync(at("acl"), { mode: 0o700 });
    execFileSync("setfacl", ["-m", `u:${NOBODY}:---`, at("acl")]);
    expect(statSync(at("acl")).mode & 0o777).toBe(0o700);
    symlinkSync(tmp, at("tmplink"));
    writeFileSync(at("own.json"), "{}");
    chmodSync(at("own.json"), 0o444);
    symlinkSync(ROOT_FILE, at("tslink"));
    const cases: [string[], RegExp][] = [
      [[tsKey, uidKey], /config: CHIEF_TMP_DIR missing in .* \(run strong-setup again, or its --homes step on a hosted server\)$/],
      [[tmpKey, uidKey], /config: CHIEF_TSCONFIG missing in .* \(run strong-setup again, or its --homes step on a hosted server\)$/],
      [[tmpKey, tsKey], /config: AGENT_UID missing in .* \(run strong-setup again, or its --homes step on a hosted server\)$/],
      [[tmpKey, tsKey, "AGENT_UID=3999999999"], /the workers' account \(AGENT_UID 3999999999\) is not on this server$/],
      [["CHIEF_TMP_DIR=rel/tmp", tsKey, uidKey], /must be absolute paths$/],
      [[`CHIEF_TMP_DIR=/tmp/${"x".repeat(60)}`, tsKey, uidKey], /CHIEF_TMP_DIR is longer than 64 bytes$/],
      [[`CHIEF_TMP_DIR=${at("none")}`, tsKey, uidKey], /CHIEF_TMP_DIR is not there, or not its own real path/],
      [[`CHIEF_TMP_DIR=${at("tmplink")}`, tsKey, uidKey], /CHIEF_TMP_DIR is not there, or not its own real path/],
      [[`CHIEF_TMP_DIR=${tmp}/.`, tsKey, uidKey], /CHIEF_TMP_DIR is not there, or not its own real path/],
      [[`CHIEF_TMP_DIR=${at("own.json")}`, tsKey, uidKey], /CHIEF_TMP_DIR is not a folder/],
      [[`CHIEF_TMP_DIR=${at("wide")}`, tsKey, uidKey], /CHIEF_TMP_DIR is not a folder of this account with mode 0700/],
      [["CHIEF_TMP_DIR=/tmp", tsKey, uidKey], /CHIEF_TMP_DIR is not a folder of this account with mode 0700/],
      [[`CHIEF_TMP_DIR=${at("acl")}`, tsKey, uidKey], /CHIEF_TMP_DIR has an access list: \S+\/acl \(run strong-setup again, or its --homes step on a hosted server\)$/],
      [[`CHIEF_TMP_DIR=${at("open", "t")}`, tsKey, uidKey], /CHIEF_TMP_DIR: every account can write .*\/open$/],
      [[`CHIEF_TMP_DIR=${at("sticky", "t")}`, tsKey, `AGENT_UID=${ME.uid}`], /CHIEF_TMP_DIR: .*\/sticky is of the workers' account$/],
      [[tmpKey, `CHIEF_TSCONFIG=${at("none.json")}`, uidKey], /CHIEF_TSCONFIG is not there, or not its own real path \(a link in the path\): \S+\/none\.json \(run strong-setup again, or its --homes step on a hosted server\)$/],
      [[tmpKey, `CHIEF_TSCONFIG=${at("tslink")}`, uidKey], /CHIEF_TSCONFIG is not there, or not its own real path/],
      [[tmpKey, "CHIEF_TSCONFIG=/etc", uidKey], /CHIEF_TSCONFIG is not a file that this account reads: \/etc \(run strong-setup again, or its --homes step on a hosted server\)$/],
      [[tmpKey, `CHIEF_TSCONFIG=${at("own.json")}`, uidKey], /CHIEF_TSCONFIG: .*\/own\.json is of this account$/],
    ];
    for (const [extra, why] of cases) {
      chiefConf(ME.uid, extra);
      const r = await run(["probe"]);
      expect([extra.join(" "), r.code, r.stdout]).toEqual([extra.join(" "), 2, ""]);
      expect(r.stderr.split("\n").filter(Boolean), extra.join(" ")).toHaveLength(1);
      expect(r.stderr.trim(), extra.join(" ")).toMatch(/^choibot-agent-exec: /);
      expect(r.stderr.trim(), extra.join(" ")).toMatch(why);
    }
    // A 0700 folder of this account in a sticky folder is taken.
    chiefConf(ME.uid, [`CHIEF_TMP_DIR=${at("sticky", "t")}`, tsKey, uidKey]);
    expect(await run(["probe"])).toMatchObject({ code: 0, stdout: "ok\n" });
  });

  it("as that account: spawn, attach, claude-auth and git-safe stop too; kill, pids, alive and home-remove still work", async () => {
    chiefConf(ME.uid, chiefKeys().filter((l) => !l.startsWith("CHIEF_TMP_DIR=")));
    const s = join(chiefDtach, "choibot-fleet-master.sock");
    const cwd = join(homes, "chief", "fleet-master");
    mkdirSync(join(cwd, "agent", ".git"), { recursive: true });
    for (const [args, env] of [
      [["spawn", s, cwd, "--", "/bin/cat"], {}],
      [["attach", s], {}],
      [["claude-auth", "status"], { CLAUDE_CONFIG_DIR: join(ME.homedir, ".hct-none") }],
      [["git-safe", join(cwd, "agent")], {}],
    ] as [string[], Record<string, string>][]) {
      const r = await run(args, { env });
      expect([args[0], r.code, r.stdout], args[0]).toEqual([args[0], 2, ""]);
      expect(r.stderr.trim(), args[0]).toMatch(/^choibot-agent-exec: config: CHIEF_TMP_DIR missing in .* \(run strong-setup again, or its --homes step on a hosted server\)$/);
    }
    expect(existsSync(s)).toBe(false);
    expect(await run(["alive", s])).toMatchObject({ code: 0, stdout: "unknown\n" });
    expect((await run(["pids", s])).code).toBe(0);
    expect((await run(["kill", s])).code).toBe(0);
    // home-remove starts nothing: the delete of a removed lead still works.
    mkdirSync(join(homes, "chief", "leads", "app", "agent"), { recursive: true });
    writeFileSync(join(homes, "chief", "leads", "app", "agent", "a"), "x");
    expect(await run(["home-remove", "app"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(readdirSync(join(homes, "chief", "leads", "app", "agent"))).toEqual([]);
  });

  it("as that account: its sessions and its sign-in get the fixed TMPDIR and TSX_TSCONFIG_PATH, never the caller's; a worker gets neither", async () => {
    const keys = chiefKeys();
    const caller = { TMPDIR: "/caller/tmp", TSX_TSCONFIG_PATH: "/caller/tsconfig.json" };
    mkdirSync(join(root, "fakebin"));
    writeFileSync(join(root, "fakebin", "claude"), "#!/bin/sh\nenv\n", { mode: 0o755 });
    const fake = `AGENT_PATH=${join(root, "fakebin")}:/usr/bin:/bin`;
    const authEnv = { ...caller, CLAUDE_CONFIG_DIR: join(ME.homedir, ".hct-none") };
    const linesOf = (out: string) => out.split("\n").filter((l) => /^(TMPDIR|TSX_TSCONFIG_PATH)=/.test(l)).sort();
    chiefConf(ME.uid, [...keys, fake]);
    const chief = await spawnedEnv(join(chiefDtach, "choibot-fleet-master.sock"), join(homes, "chief", "fleet-master"), caller);
    expect([chief.TMPDIR, chief.TSX_TSCONFIG_PATH]).toEqual([keyOf(keys, "CHIEF_TMP_DIR"), ROOT_FILE]);
    const auth = await run(["claude-auth", "status"], { env: authEnv });
    expect(auth.code).toBe(0);
    expect(linesOf(auth.stdout)).toEqual([`TMPDIR=${keyOf(keys, "CHIEF_TMP_DIR")}`, `TSX_TSCONFIG_PATH=${ROOT_FILE}`]);
    // The workers' helper (another uid is the second account): the same keys in its conf change nothing.
    chiefConf(ME.uid + 1, [...keys, fake]);
    const worker = await spawnedEnv(join(dtachDir, "choibot-w1.sock"), ws, caller);
    expect([worker.TMPDIR, worker.TSX_TSCONFIG_PATH]).toEqual([undefined, undefined]);
    const wAuth = await run(["claude-auth", "status"], { env: authEnv });
    expect(wAuth.code).toBe(0);
    expect(linesOf(wAuth.stdout)).toEqual([]);
  }, 20_000);
});

// The helper before CHIEF_TMP_DIR and CHIEF_TSCONFIG (its last change on main before them). A
// console that updated its app but not its root parts runs it: the chiefs must still start. And the
// workers' branch of the new helper must answer as the old one. From git: where the commit is not
// there (the public copy has one commit), these tests do not run.
const OLD_HELPER_COMMIT = "d956d887d30185afcdffc1812679b0931b6579ba";
const OLD_HELPER = ((): string | null => {
  try {
    return execFileSync("git", ["show", `${OLD_HELPER_COMMIT}:deploy/choibot-agent-exec`], {
      cwd: dirname(HELPER), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
  } catch { return null; }
})();
describe.skipIf(OLD_HELPER === null)("choibot-agent-exec: the old helper and the new one", () => {
  let old = "";
  let chiefDtach = "";
  beforeEach(() => {
    mkdirSync(join(root, "old"));
    old = join(root, "old", "choibot-agent-exec");
    writeFileSync(old, OLD_HELPER!, { mode: 0o755 });
    chiefDtach = mkdtempSync(HCT);
    extraDirs.push(chiefDtach);
    mkdirSync(join(homes, "chief", "fleet-master"), { recursive: true });
  });
  const chiefLines = (uid = ME.uid) => [`CHIEF_UID=${uid}`, `CHIEF_DTACH_DIR=${chiefDtach}`];

  it("an app newer than its root parts: the old helper with its old conf starts the chiefs as before; the new helper with that conf refuses with one line", async () => {
    writeConf([...chiefLines(), `AGENT_UID=${NOBODY}`]);
    expect(await run(["probe"], { helper: old })).toMatchObject({ code: 0, stdout: "ok\n" });
    const cwd = join(homes, "chief", "fleet-master");
    const env = await spawnedEnv(join(chiefDtach, "choibot-fleet-master.sock"), cwd, { TMPDIR: "/caller/tmp" }, old);
    expect([env.HOME, env.TMPDIR, env.TSX_TSCONFIG_PATH]).toEqual([ME.homedir, undefined, undefined]);
    // The old helper ignores the new keys.
    writeConf([...chiefLines(), ...chiefKeys()]);
    expect(await run(["probe"], { helper: old })).toMatchObject({ code: 0, stdout: "ok\n" });
    // The new helper with the old conf: the console's probe gets one line, and the chiefs are refused.
    writeConf([...chiefLines(), `AGENT_UID=${NOBODY}`]);
    const r = await run(["probe"]);
    expect([r.code, r.stdout, r.stderr]).toEqual([2, "", `choibot-agent-exec: config: CHIEF_TMP_DIR missing in ${conf} (run strong-setup again, or its --homes step on a hosted server)\n`]);
  }, 20_000);

  it("the workers' branch: the old and the new helper answer the same, with the new keys in the conf", async () => {
    writeConf([...chiefLines(ME.uid + 1), ...chiefKeys()]);
    const f = script("env.sh", "#!/bin/sh\npwd -P\nenv | sort\n");
    const env = { ...SECRETS, TMPDIR: "/caller/tmp", TSX_TSCONFIG_PATH: "/caller/tsconfig.json", LANG: "C.UTF-8", CHOIBOT_AGENT_ID: "w1" };
    for (const args of [
      ["probe"], ["env-check"], ["run", f, ws], ["alive", join(dtachDir, "choibot-w1.sock")], ["pids", join(dtachDir, "choibot-w1.sock")],
      ["spawn", join(dtachDir, "choibot-w1.sock"), join(homes, "chief", "fleet-master"), "--", "/bin/cat"],
      ["git-safe", join(homes, "chief", "fleet-master")],
    ]) {
      const [a, b] = [await run(args, { env, helper: old }), await run(args, { env })];
      expect({ code: b.code, stdout: b.stdout, stderr: b.stderr }, args[0]).toEqual({ code: a.code, stdout: a.stdout, stderr: a.stderr });
    }
    const [a, b] = [
      await spawnedEnv(join(dtachDir, "choibot-w2.sock"), ws, env, old),
      await spawnedEnv(join(dtachDir, "choibot-w3.sock"), ws, env),
    ];
    expect(b).toEqual(a);
  }, 30_000);
});

// read-thread (strong protection): the console cannot open an agent's session files (its home is
// 0700; Claude makes the files 0600), so the thread view, the stop reason and the subagent list
// read them through the helper, AS the agent: one line of facts, then one byte range. Only a
// regular file whose real path is in the projects folder of this account's own Claude folder;
// the last part is never a link.
describe("read-thread", () => {
  let cfg = "";
  let file = "";
  beforeEach(() => {
    // The Claude folder must be inside this account's home (the helper's rule for CLAUDE_CONFIG_DIR).
    cfg = realpathSync(mkdtempSync(join(ME.homedir, ".hct-claude-")));
    mkdirSync(join(cfg, "projects", "p"), { recursive: true, mode: 0o700 });
    file = join(cfg, "projects", "p", "s.jsonl");
    writeFileSync(file, "line one\nline two\n", { mode: 0o600 });
  });
  afterEach(() => { rmSync(cfg, { recursive: true, force: true }); });
  const rt = (args: string[], env: Record<string, string> = {}) => run(["read-thread", ...args], { env: { CLAUDE_CONFIG_DIR: cfg, ...env } });
  const factsOf = (p: string) => {
    const st = lstatSync(p, { bigint: true });
    return `${st.size} ${(Number(st.mtimeNs / 1000000n) / 1000).toFixed(3)} ${st.dev} ${st.ino}`;
  };

  it("the facts line (size, mtime with ms, device, inode), then the bytes from the offset; fewer at the end; none past it", async () => {
    const r = await rt([file, "9", "100"]);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toBe(`${factsOf(file)}\nline two\n`);
    expect((await rt([file, "0", "4"])).stdout).toBe(`${factsOf(file)}\nline`);
    expect((await rt([file, "18", "100"])).stdout).toBe(`${factsOf(file)}\n`);
    expect((await rt([file, "500", "100"])).stdout).toBe(`${factsOf(file)}\n`);
    // max 0: the probe alone.
    expect((await rt([file, "0", "0"])).stdout).toBe(`${factsOf(file)}\n`);
  });

  it("a file that is not there: \"absent\", not an error", async () => {
    for (const p of [join(cfg, "projects", "p", "none.jsonl"), join(cfg, "projects", "nodir", "s.jsonl")]) {
      const r = await rt([p, "0", "10"]);
      expect([p, r.code, r.stdout]).toEqual([p, 0, "absent\n"]);
    }
  });

  it("refuses a folder, a fifo, a device, a link as the last part, a link out of its projects folder, and every path outside it", async () => {
    const proj = join(cfg, "projects");
    symlinkSync(file, join(proj, "p", "link.jsonl"));
    symlinkSync(cfg, join(proj, "out"));
    writeFileSync(join(cfg, ".credentials.json"), "not a real login", { mode: 0o600 });
    symlinkSync(join(proj, "p", "gone.jsonl"), join(proj, "p", "dangling.jsonl"));
    execFileSync("mkfifo", [join(proj, "p", "fifo.jsonl")]);
    const other = mkdtempSync(`${HCT}other-`);
    extraDirs.push(other);
    mkdirSync(join(other, "projects", "p"), { recursive: true });
    writeFileSync(join(other, "projects", "p", "s.jsonl"), "x\n");
    const cases: [string, RegExp][] = [
      [join(proj, "p"), /not a regular file/],
      [join(proj, "p", "fifo.jsonl"), /not a regular file/],
      [join(proj, "p", "link.jsonl"), /read-thread: a link$/m],
      // A folder link out of projects/: to the account's own Claude folder (its login is there),
      // to a file there and to one that is not there (no answer says which).
      [join(proj, "out", ".credentials.json"), /its real path is outside the projects folder/],
      [join(proj, "out", "settings.json"), /its real path is outside the projects folder/],
      [join(proj, "p", "dangling.jsonl"), /read-thread: a link$/m],
      ["/dev/null", /outside the projects folder/],
      [join(cfg, "settings.json"), /outside the projects folder/],
      [join(other, "projects", "p", "s.jsonl"), /outside the projects folder/],
      [`${proj}/p/../p/s.jsonl`, /not normalized/],
      [`${proj}//p/s.jsonl`, /not normalized/],
      ["projects/p/s.jsonl", /must be absolute/],
    ];
    for (const [p, why] of cases) {
      const r = await rt([p, "0", "10"]);
      expect([p, r.code, r.stdout]).toEqual([p, 2, ""]);
      expect(r.stderr).toMatch(why);
    }
    // The device by a path in its projects folder: a character device is not a regular file.
    symlinkSync("/dev/zero", join(proj, "p", "zero.jsonl"));
    const zero = await rt([join(proj, "p", "zero.jsonl"), "0", "10"]);
    expect([zero.code, zero.stdout]).toEqual([2, ""]);
    expect(zero.stderr).toMatch(/its real path is outside the projects folder/);
  });

  it("a folder link inside its projects folder is followed (the side folder of a linked session): the real path is read", async () => {
    mkdirSync(join(cfg, "projects", "p", "s", "subagents"), { recursive: true });
    const sub = join(cfg, "projects", "p", "s", "subagents", "agent-a.jsonl");
    writeFileSync(sub, "sub line\n");
    mkdirSync(join(cfg, "projects", "q"));
    symlinkSync(join(cfg, "projects", "p", "s"), join(cfg, "projects", "q", "s"));
    const r = await rt([join(cfg, "projects", "q", "s", "subagents", "agent-a.jsonl"), "0", "100"]);
    expect([r.code, r.stdout]).toEqual([0, `${factsOf(sub)}\nsub line\n`]);
  });

  it("numbers only, and at most 4 MiB per call", async () => {
    for (const [off, max] of [["-1", "10"], ["1e3", "10"], [" 1", "10"], ["01", "10"], ["0", "4194305"], ["0", "x"], ["0", "-1"], ["0", "1.5"]]) {
      const r = await rt([file, off, max]);
      expect([off, max, r.code]).toEqual([off, max, 2]);
      expect(r.stderr).toMatch(/offset refused|max refused/);
    }
    expect((await rt([file, "0", "4194304"])).code).toBe(0);
    expect((await rt([file, "0"])).stderr).toMatch(/usage: read-thread/);
  });

  it("the Claude folder must be inside this account's home: another account's folder is refused", async () => {
    const r = await rt([file, "0", "10"], { CLAUDE_CONFIG_DIR: "/tmp" });
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/CLAUDE_CONFIG_DIR is outside the agent's home/);
  });
});

// session-ensure (strong protection): the session file of a resume in the cwd's project folder, as
// the agent. "present"; "linked <from>" (a hard link of the file from another project folder of its
// own, and a link of its side folder); "absent". Nothing outside its projects folder changes.
describe("session-ensure", () => {
  const SID = "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e";
  let cfg = "";
  let proj = "";
  beforeEach(() => {
    cfg = realpathSync(mkdtempSync(join(ME.homedir, ".hct-claude-")));
    proj = join(cfg, "projects");
    mkdirSync(join(proj, "-old"), { recursive: true, mode: 0o700 });
    writeFileSync(join(cfg, "settings.json"), "{}");
  });
  afterEach(() => { rmSync(cfg, { recursive: true, force: true }); });
  const se = (args: string[], env: Record<string, string> = {}) => run(["session-ensure", ...args], { env: { CLAUDE_CONFIG_DIR: cfg, ...env } });
  const tree = (d: string): string[] => readdirSync(d, { recursive: true, withFileTypes: true }).map((e) => `${join(e.parentPath, e.name).slice(d.length)}${e.isSymbolicLink() ? " -> " + readlinkSync(join(e.parentPath, e.name)) : ""}`).sort();

  it("present: the file is there; nothing changes", async () => {
    mkdirSync(join(proj, "-new"));
    writeFileSync(join(proj, "-new", `${SID}.jsonl`), "x\n");
    const before = tree(cfg);
    expect((await se([SID, "-new"])).stdout).toBe("present\n");
    expect(tree(cfg)).toEqual(before);
  });

  it("linked: a hard link of the file from the other project folder, its side folder linked, the new folder 0700; a second call says present", async () => {
    writeFileSync(join(proj, "-old", `${SID}.jsonl`), "line\n");
    mkdirSync(join(proj, "-old", SID, "subagents"), { recursive: true });
    writeFileSync(join(proj, "-old", SID, "subagents", "agent-a.jsonl"), "sub\n");
    const outside = tree(cfg).filter((p) => !p.startsWith("/projects"));
    const r = await se([SID, "-new"]);
    expect([r.code, r.stdout, r.stderr]).toEqual([0, "linked -old\n", ""]);
    const made = join(proj, "-new", `${SID}.jsonl`);
    expect(lstatSync(made).ino).toBe(lstatSync(join(proj, "-old", `${SID}.jsonl`)).ino);
    expect(lstatSync(join(proj, "-new")).mode & 0o7777).toBe(0o700);
    expect(readlinkSync(join(proj, "-new", SID))).toBe(join(proj, "-old", SID));
    expect((await se([SID, "-new"])).stdout).toBe("present\n");
    // Nothing outside its projects folder changed.
    expect(tree(cfg).filter((p) => !p.startsWith("/projects"))).toEqual(outside);
  });

  it("absent: no such session anywhere; nothing is made", async () => {
    const before = tree(cfg);
    expect((await se([SID, "-new"])).stdout).toBe("absent\n");
    expect(tree(cfg)).toEqual(before);
    rmSync(proj, { recursive: true });
    expect((await se([SID, "-new"])).stdout).toBe("absent\n");
  });

  it("never replaces an entry that is there, never goes through a link, skips a session in a linked or odd place", async () => {
    writeFileSync(join(proj, "-old", `${SID}.jsonl`), "line\n");
    // The target is a link, a dangling link or a folder: refused, left as it is.
    mkdirSync(join(proj, "-a"));
    symlinkSync(join(cfg, "settings.json"), join(proj, "-a", `${SID}.jsonl`));
    mkdirSync(join(proj, "-b"));
    symlinkSync(join(cfg, "gone"), join(proj, "-b", `${SID}.jsonl`));
    mkdirSync(join(proj, "-c", `${SID}.jsonl`), { recursive: true });
    for (const p of ["-a", "-b", "-c"]) {
      const r = await se([SID, p]);
      expect([p, r.code, r.stdout]).toEqual([p, 2, ""]);
      expect(r.stderr).toMatch(/the entry there is not a session file of this account/);
    }
    expect(readlinkSync(join(proj, "-a", `${SID}.jsonl`))).toBe(join(cfg, "settings.json"));
    // The project folder is a link (to the Claude folder itself): refused, nothing made through it.
    symlinkSync(cfg, join(proj, "-l"));
    const r = await se([SID, "-l"]);
    expect([r.code, r.stderr.trim()]).toEqual([2, expect.stringMatching(/the project folder is a link/)]);
    expect(existsSync(join(cfg, `${SID}.jsonl`))).toBe(false);
    // A session file only in a linked project folder, or one that is a fifo: not taken.
    rmSync(join(proj, "-old", `${SID}.jsonl`));
    const elsewhere = realpathSync(mkdtempSync(`${HCT}sess-`));
    extraDirs.push(elsewhere);
    writeFileSync(join(elsewhere, `${SID}.jsonl`), "x\n");
    symlinkSync(elsewhere, join(proj, "-linked"));
    execFileSync("mkfifo", [join(proj, "-old", `${SID}.jsonl`)]);
    expect((await se([SID, "-new"])).stdout).toBe("absent\n");
    expect(existsSync(join(proj, "-new"))).toBe(false);
  });

  it("a session id and a project of one plain shape only; the Claude folder in its home", async () => {
    for (const [args, why] of [
      [["../etc/passwd", "-new"], /session id refused/], [["0B9C5A4E-7F1D-4C2A-9E3B-1D2C3B4A5F6E", "-new"], /session id refused/], [[`${SID}x`, "-new"], /session id refused/],
      [[SID, ".."], /project refused/], [[SID, "."], /project refused/], [[SID, "a/b"], /project refused/], [[SID, "a b"], /project refused/], [[SID, ""], /project refused/],
      [[SID], /usage: session-ensure/],
    ] as const) {
      const r = await se([...args]);
      expect([args, r.code]).toEqual([args, 2]);
      expect(r.stderr).toMatch(why);
    }
    const r = await se([SID, "-new"], { CLAUDE_CONFIG_DIR: "/tmp" });
    expect(r.stderr).toMatch(/CLAUDE_CONFIG_DIR is outside the agent's home/);
  });
});

// read-tasks (strong protection): the Plan rail. Claude Code keeps one JSON file per task in
// <its Claude folder>/tasks/<session id>/ (0600 in the agent's 0700 home), so the console reads
// them through the helper, AS the agent: "tasks <n>", then one frame per task file ("<name>
// <bytes>", the bytes, a newline); "absent" when the folder is not there. Over a cap, or a link
// anywhere: refused, nothing printed. Its temp folder (in /tmp) never stays.
// The helpers of live agents make /tmp/choibot-read-tasks.* folders too, at any time: these tests run
// a copy of the helper whose one change is the folder of its temp folders (`tmp`, of this test
// only). A read of /tmp can take most of a second on a busy machine: longer than the life of a
// temp folder at the time limit.
describe("read-tasks", () => {
  const SID = "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e";
  const TEMPLATE = "/tmp/choibot-read-tasks.XXXXXXXX";
  let cfg = "";
  let dir = "";
  let tmp = "";
  let copy = "";
  beforeEach(() => {
    const text = readFileSync(HELPER, "utf8");
    expect(text.split(TEMPLATE).length - 1).toBe(1);
    tmp = join(root, "read-tasks-tmp");
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    copy = join(root, "agent-exec-mark");
    writeFileSync(copy, text.replace(TEMPLATE, `${tmp}/choibot-read-tasks.XXXXXXXX`));
    chmodSync(copy, 0o755);
    cfg = realpathSync(mkdtempSync(join(ME.homedir, ".hct-claude-")));
    dir = join(cfg, "tasks", SID);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cfg, ".credentials.json"), "not a real login", { mode: 0o600 });
  });
  afterEach(() => { rmSync(cfg, { recursive: true, force: true }); });
  const rk = (args: string[], env: Record<string, string> = {}) => run(["read-tasks", ...args], { env: { CLAUDE_CONFIG_DIR: cfg, ...env }, helper: copy });
  // The helper's temp folders (of this test only): none may stay after a call (a pass, a refusal,
  // the time limit).
  const temps = () => readdirSync(tmp).sort();
  const fresh = () => { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { mode: 0o700 }); };
  const many = (n: number, body: string) => { for (let i = 1; i <= n; i++) writeFileSync(join(dir, `${i}.json`), body); };

  it("the task files in frames (name, length, the bytes); .lock, .highwatermark and other names are skipped", async () => {
    const one = JSON.stringify({ id: "1", subject: "First", status: "completed" }, null, 2);
    const two = '{"id":"2","subject":"Zweite — ü","status":"in_progress"}\n';
    writeFileSync(join(dir, "1.json"), one, { mode: 0o600 });
    writeFileSync(join(dir, "2.json"), two, { mode: 0o600 });
    // What Claude keeps there too (its lock, its id counter), and names Claude never makes.
    writeFileSync(join(dir, ".lock"), "");
    mkdirSync(join(dir, ".lock.lock"));
    writeFileSync(join(dir, ".highwatermark"), "2");
    for (const n of ["0.json", "a.json", "01.json", "notes.txt"]) writeFileSync(join(dir, n), "{}");
    const before = temps();
    const r = await rk([SID]);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toBe(`tasks 2\n1.json ${Buffer.byteLength(one)}\n${one}\n2.json ${Buffer.byteLength(two)}\n${two}\n`);
    expect(temps()).toEqual(before);
  });

  it("absent: no tasks folder, or no folder of this session; an empty folder is \"tasks 0\"", async () => {
    expect(await rk([SID])).toMatchObject({ code: 0, stdout: "tasks 0\n" });
    rmSync(dir, { recursive: true });
    expect(await rk([SID])).toMatchObject({ code: 0, stdout: "absent\n" });
    rmSync(join(cfg, "tasks"), { recursive: true });
    expect(await rk([SID])).toMatchObject({ code: 0, stdout: "absent\n" });
  });

  it("refuses a session id of another shape", async () => {
    for (const id of ["../etc/passwd", SID.toUpperCase(), `${SID}x`, `${SID}/..`, "1", ""]) {
      const r = await rk([id]);
      expect([id, r.code, r.stdout]).toEqual([id, 2, ""]);
      expect(r.stderr).toMatch(/read-tasks: session id refused/);
    }
    expect((await rk([])).stderr).toMatch(/usage: read-tasks/);
    expect((await rk([SID, "x"])).stderr).toMatch(/usage: read-tasks/);
  });

  it("refuses a folder that is a link: the tasks folder, the session folder (a live link or a dead one)", async () => {
    const other = join(cfg, "elsewhere");
    mkdirSync(join(other, SID), { recursive: true });
    writeFileSync(join(other, SID, "1.json"), '{"id":"1","subject":"x"}');
    rmSync(dir, { recursive: true });
    symlinkSync(join(other, SID), dir);
    let r = await rk([SID]);
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: the session folder is a link/);
    rmSync(dir);
    symlinkSync(join(cfg, "gone"), dir);
    r = await rk([SID]);
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: the session folder is a link/);
    rmSync(join(cfg, "tasks"), { recursive: true });
    symlinkSync(other, join(cfg, "tasks"));
    r = await rk([SID]);
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: the tasks folder is a link/);
    rmSync(join(cfg, "tasks"));
    symlinkSync(join(cfg, "gone"), join(cfg, "tasks"));
    r = await rk([SID]);
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: the tasks folder is a link/);
  });

  it("refuses a task file that is a link (to its login, to a task file, a dead one), a folder, a fifo, or a file with a second name", async () => {
    const cases: [string, () => void, RegExp][] = [
      ["a link to its login", () => symlinkSync(join(cfg, ".credentials.json"), join(dir, "1.json")), /read-tasks: a link: 1\.json/],
      ["a link to a task file", () => { writeFileSync(join(dir, "2.json"), "{}"); symlinkSync(join(dir, "2.json"), join(dir, "1.json")); }, /read-tasks: a link: 1\.json/],
      ["a dead link", () => symlinkSync(join(cfg, "gone.json"), join(dir, "1.json")), /read-tasks: a link: 1\.json/],
      ["a folder", () => mkdirSync(join(dir, "1.json")), /read-tasks: not a regular file of this account: 1\.json/],
      ["a fifo", () => execFileSync("mkfifo", [join(dir, "1.json")]), /read-tasks: not a regular file of this account: 1\.json/],
      ["a hard link of its login", () => linkSync(join(cfg, ".credentials.json"), join(dir, "1.json")), /read-tasks: a file with more than one name: 1\.json/],
    ];
    const before = temps();
    for (const [what, make, why] of cases) {
      fresh();
      make();
      const r = await rk([SID]);
      expect([what, r.code, r.stdout]).toEqual([what, 2, ""]);
      expect(r.stderr, what).toMatch(why);
    }
    expect(temps()).toEqual(before);
  });

  it("the Claude folder must be inside this account's home: another account's folder is refused", async () => {
    const r = await rk([SID], { CLAUDE_CONFIG_DIR: "/tmp" });
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: CLAUDE_CONFIG_DIR is outside the agent's home/);
  });

  it("caps: 256 KiB a file, 1000 files, 4 MiB in all; over a cap nothing is printed and no temp folder stays", async () => {
    const before = temps();
    writeFileSync(join(dir, "1.json"), "x".repeat(256 * 1024));
    expect((await rk([SID])).code).toBe(0);
    writeFileSync(join(dir, "1.json"), "x".repeat(256 * 1024 + 1));
    let r = await rk([SID]);
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: 1\.json is larger than 262144 bytes/);
    fresh();
    many(1001, "{}");
    r = await rk([SID]);
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: more than 1000 task files/);
    fresh();
    many(17, "x".repeat(256 * 1024));
    r = await rk([SID]);
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: more than 4194304 bytes in all/);
    expect(temps()).toEqual(before);
  }, 30_000);

  it("ends at its time limit (READ_TASKS_LIMIT of the conf): refused, nothing printed, no temp folder stays", async () => {
    writeConf(["READ_TASKS_LIMIT=1"]);
    many(1000, '{"id":"1","subject":"x"}');
    const before = temps();
    // Its temp folder is there while it runs (0700, this account's), and gone after the limit.
    const seen = new Map<string, number>();
    let done = false;
    const call = rk([SID]).finally(() => { done = true; });
    while (!done) {
      for (const n of temps()) {
        if (before.includes(n) || seen.has(n)) continue;
        try { const st = lstatSync(join(tmp, n)); if (st.uid === ME.uid) seen.set(n, st.mode & 0o7777); } catch { /* gone meanwhile */ }
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const r = await call;
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toMatch(/read-tasks: time limit \(1 s\)/);
    expect(r.ms).toBeLessThan(8000);
    expect([...seen.values()]).toEqual([0o700]);
    expect(temps()).toEqual(before);
    // A limit of another shape stops every verb, as RUN_TIMEOUT does.
    for (const bad of ["0", "61", "x", "1.5"]) {
      writeConf([`READ_TASKS_LIMIT=${bad}`]);
      expect((await run(["probe"])).stderr, bad).toMatch(/READ_TASKS_LIMIT/);
    }
  }, 30_000);
});

// git-safe (the second account only): its own git config names one agent folder of its homes as
// safe, by its exact path (git refuses a repository of another account; git 2.43 takes no
// pattern). A fake git first on AGENT_PATH keeps the entries in a file: the real one would write
// this test user's own ~/.gitconfig.
describe("git-safe", () => {
  let chiefDtach = "";
  let store = "";
  let log = "";
  const agent = () => join(homes, "chief", "fleet-master", "agent");
  // The second account's temp folder and tsconfig (chiefKeys); AGENT_UID: the workers' account
  // (nobody, an account of this server), or as the test sets it.
  const conf = (o: { chief?: number; agentUid?: number | null } = {}) => writeConf([
    `CHIEF_UID=${o.chief ?? ME.uid}`, `CHIEF_DTACH_DIR=${chiefDtach}`, `AGENT_PATH=${join(root, "gitbin")}:/usr/bin:/bin`,
    ...chiefKeys().filter((l) => !l.startsWith("AGENT_UID=")),
    ...(o.agentUid === null ? [] : [`AGENT_UID=${o.agentUid ?? NOBODY}`]),
  ]);
  beforeEach(() => {
    chiefDtach = mkdtempSync(HCT);
    extraDirs.push(chiefDtach);
    store = join(root, "gitsafe.store");
    log = join(root, "gitsafe.log");
    mkdirSync(join(root, "gitbin"));
    writeFileSync(join(root, "gitbin", "git"), [
      "#!/bin/sh",
      `echo "HOME=$HOME PWD=$(pwd -P) $*" >> '${log}'`,
      `if [ "$1 $2 $3 $4" = "config --global --get-all safe.directory" ]; then [ -f '${store}' ] && cat '${store}'; exit 0; fi`,
      `if [ "$1 $2 $3 $4" = "config --global --add safe.directory" ] && [ $# -eq 5 ]; then printf '%s\\n' "$5" >> '${store}'; exit 0; fi`,
      "exit 9", "",
    ].join("\n"), { mode: 0o755 });
    mkdirSync(join(agent(), ".git"), { recursive: true });
  });
  const entries = () => (existsSync(store) ? readFileSync(store, "utf8").split("\n").filter(Boolean) : []);

  it("adds the exact path once, with the one fixed command, in a fresh env with this account's HOME; a second call adds nothing", async () => {
    conf();
    const r = await run(["git-safe", agent()], { env: { HOME: "/caller/home", GIT_CONFIG_GLOBAL: "/tmp/x" } });
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(entries()).toEqual([agent()]);
    expect((await run(["git-safe", agent()])).code).toBe(0);
    expect(entries()).toEqual([agent()]);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines.every((l) => l.startsWith(`HOME=${ME.homedir} PWD=/ config --global `))).toBe(true);
    expect(lines.filter((l) => l.includes("--add"))).toEqual([`HOME=${ME.homedir} PWD=/ config --global --add safe.directory ${agent()}`]);
    // The leads and the Coordinator: their own exact paths.
    for (const p of [join(homes, "chief", "coordinator", "agent"), join(homes, "chief", "leads", "app-shop", "agent")]) {
      mkdirSync(join(p, ".git"), { recursive: true });
      expect((await run(["git-safe", p])).code, p).toBe(0);
    }
    expect(entries()).toHaveLength(3);
  });

  it("only as the second account: the workers' helper and a helper with no second account refuse it", async () => {
    for (const c of [() => conf({ chief: ME.uid + 7 }), () => writeConf([`AGENT_PATH=${join(root, "gitbin")}:/usr/bin:/bin`])]) {
      c();
      const r = await run(["git-safe", agent()]);
      expect([r.code, r.stdout]).toEqual([2, ""]);
      expect(r.stderr).toMatch(/git-safe: only for the persistent agents' account/);
    }
    expect(entries()).toEqual([]);
  });

  it("refuses every other path: a link in it, not normal, outside the homes, another shape, not a folder, no real .git, a folder of the workers' account, and no AGENT_UID", async () => {
    conf();
    const elsewhere = mkdtempSync(`${HCT}gs-`);
    extraDirs.push(elsewhere);
    mkdirSync(join(elsewhere, "agent", ".git"), { recursive: true });
    mkdirSync(join(homes, "chief", "leads"), { recursive: true });
    symlinkSync(elsewhere, join(homes, "chief", "leads", "linked"));
    mkdirSync(join(homes, "clones", "w1", ".git"), { recursive: true });
    mkdirSync(join(homes, "chief", "leads", "nogit", "agent"), { recursive: true });
    mkdirSync(join(homes, "chief", "leads", "gitlink", "agent"), { recursive: true });
    symlinkSync(join(elsewhere, "agent", ".git"), join(homes, "chief", "leads", "gitlink", "agent", ".git"));
    mkdirSync(join(homes, "chief", "leads", "file"), { recursive: true });
    writeFileSync(join(homes, "chief", "leads", "file", "agent"), "x");
    const cases: [string, RegExp][] = [
      [join(homes, "chief", "leads", "linked", "agent"), /not its own real path/],
      [`${agent()}/../agent`, /not its own real path/],
      [join(homes, "clones", "w1"), /outside the persistent homes|not the agent folder/],
      [join(elsewhere, "agent"), /outside the persistent homes/],
      [join(homes, "chief", "fleet-master"), /not the agent folder of a persistent home/],
      [join(agent(), ".git"), /not the agent folder of a persistent home/],
      [join(homes, "chief", "leads", "file", "agent"), /not a folder/],
      [join(homes, "chief", "leads", "nogit", "agent"), /no \.git folder/],
      [join(homes, "chief", "leads", "gitlink", "agent"), /no \.git folder/],
      [join(homes, "chief", "leads", "none", "agent"), /not found/],
      ["relative/agent", /must be absolute/],
    ];
    for (const [p, why] of cases) {
      const r = await run(["git-safe", p]);
      expect([p, r.code, r.stdout]).toEqual([p, 2, ""]);
      expect(r.stderr, p).toMatch(why);
    }
    // A lead's area of another shape than the console's (AREA_RE).
    mkdirSync(join(homes, "chief", "leads", "Bad_Area", "agent", ".git"), { recursive: true });
    expect((await run(["git-safe", join(homes, "chief", "leads", "Bad_Area", "agent")])).stderr).toMatch(/not the agent folder of a persistent home/);
    // The folder of the workers' account (here AGENT_UID is this test's own uid).
    conf({ agentUid: ME.uid });
    expect((await run(["git-safe", agent()])).stderr).toMatch(/git-safe: a folder of the workers' account/);
    conf({ agentUid: null });
    expect((await run(["git-safe", agent()])).stderr).toMatch(/git-safe: AGENT_UID is not in/);
    expect(entries()).toEqual([]);
  });
});

// home-remove (the delete of a removed lead, chief/leads/purge.ts): the files of a lead home that
// this account made, in AGENT_HOME_ROOT/leads/<area>/{agent,memory} (as the second account: in
// AGENT_HOME_ROOT/chief/leads). All leads share one account, so a lead can put a link in its own
// home that points into the home of another lead: a link at each level is refused, and the delete
// never follows a link.
describe("home-remove", () => {
  let outside = "";
  const lead = (area: string, ...p: string[]) => join(homes, "leads", area, ...p);
  const put = (f: string): string => {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "x");
    return f;
  };
  const refused = async (area: string, why: RegExp): Promise<void> => {
    const r = await run(["home-remove", area]);
    expect([JSON.stringify(area), r.code, r.stdout]).toEqual([JSON.stringify(area), 2, ""]);
    expect(r.stderr.split("\n").filter(Boolean), JSON.stringify(area)).toHaveLength(1);
    expect(r.stderr.trim(), JSON.stringify(area)).toMatch(/^choibot-agent-exec: /);
    expect(r.stderr, JSON.stringify(area)).toMatch(why);
  };
  beforeEach(() => {
    outside = mkdtempSync(HCT);
    extraDirs.push(outside);
  });

  it("removes the files of a lead home", async () => {
    put(lead("app", "agent", "a"));
    put(lead("app", "agent", ".git", "objects", "ab", "cd"));
    put(lead("app", "memory", "m", "x"));
    chmodSync(lead("app", "agent", ".git", "objects", "ab", "cd"), 0o444);
    const web = put(lead("web", "agent", "a"));
    const r = await run(["home-remove", "app"]);
    expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
    // The agent and memory folders stay: the console deletes them.
    expect(readdirSync(lead("app"), { recursive: true }).sort()).toEqual(["agent", "memory"]);
    expect(existsSync(web)).toBe(true);
  });

  it("a missing agent/ or memory/ is fine", async () => {
    put(lead("app", "agent", "a"));
    expect(await run(["home-remove", "app"])).toMatchObject({ code: 0, stderr: "" });
    expect(readdirSync(lead("app"), { recursive: true })).toEqual(["agent"]);
    mkdirSync(lead("api"));
    expect(await run(["home-remove", "api"])).toMatchObject({ code: 0, stderr: "" });
  });

  it("refuses an area that is a link", async () => {
    const web = put(lead("web", "agent", "a"));
    const mem = put(lead("web", "memory", "m"));
    symlinkSync(lead("web"), lead("app"));
    await refused("app", /home-remove: the lead home is a link: app/);
    expect([existsSync(web), existsSync(mem)]).toEqual([true, true]);
  });

  it("refuses agent/ as a link to another lead's memory", async () => {
    const mem = put(lead("web", "memory", "m"));
    const own = put(lead("app", "memory", "x"));
    symlinkSync(lead("web", "memory"), lead("app", "agent"));
    await refused("app", /home-remove: agent is a link: app/);
    // Nothing is deleted on a refusal.
    expect([existsSync(mem), existsSync(own)]).toEqual([true, true]);
  });

  it("refuses memory/ as a link", async () => {
    const web = put(lead("web", "agent", "a"));
    const own = put(lead("app", "agent", "a"));
    symlinkSync(lead("web", "agent"), lead("app", "memory"));
    await refused("app", /home-remove: memory is a link: app/);
    expect([existsSync(web), existsSync(own)]).toEqual([true, true]);
  });

  it("refuses leads/ as a link", async () => {
    const f = put(join(outside, "leads", "app", "agent", "a"));
    symlinkSync(join(outside, "leads"), join(homes, "leads"));
    await refused("app", /home-remove: the leads folder is a link/);
    expect(existsSync(f)).toBe(true);
  });

  it("a link inside agent/ that points outside: only the link goes", async () => {
    const f = put(join(outside, "outside", "f"));
    const d = put(join(outside, "dir", "g"));
    const web = put(lead("web", "memory", "m"));
    put(lead("app", "agent", "a"));
    symlinkSync(f, lead("app", "agent", "l"));
    symlinkSync(join(outside, "dir"), lead("app", "agent", "d"));
    mkdirSync(lead("app", "memory", "sub"), { recursive: true });
    symlinkSync(lead("web", "memory"), lead("app", "memory", "sub", "web"));
    expect(await run(["home-remove", "app"])).toMatchObject({ code: 0, stderr: "" });
    expect(readdirSync(lead("app"), { recursive: true }).sort()).toEqual(["agent", "memory"]);
    expect([existsSync(f), existsSync(d), existsSync(web)]).toEqual([true, true, true]);
  });

  it("refuses a home whose real path is another path (a link above leads/)", async () => {
    const f = put(join(outside, "leads", "app", "agent", "a"));
    writeConf([`CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${outside}`, ...chiefKeys()]);
    symlinkSync(outside, join(homes, "chief"));
    await refused("app", /home-remove: the lead home is not its own real path: app/);
    expect(existsSync(f)).toBe(true);
  });

  it("refuses a name with a slash, \"..\", \".\", an empty name and every other shape", async () => {
    const web = put(lead("web", "agent", "a"));
    const top = put(join(homes, "x"));
    for (const area of ["app/agent", "../leads/web", "web/", "..", ".", "", "App", "-x", "a_b", "a.b", "a".repeat(33)]) {
      await refused(area, /home-remove: area refused/);
    }
    await refused("app\n", /area holds a control character/);
    expect([existsSync(web), existsSync(top)]).toEqual([true, true]);
  });

  it("refuses a home that is not there or not a folder", async () => {
    await refused("app", /home-remove: no lead home: app/);
    put(lead("api"));
    await refused("api", /home-remove: no lead home: api/);
  });

  it("refuses a call without exactly one area", async () => {
    for (const args of [[], ["app", "web"]]) {
      const r = await run(["home-remove", ...args]);
      expect([r.code, r.stdout]).toEqual([2, ""]);
      expect(r.stderr).toMatch(/usage: home-remove <area>/);
    }
  });

  it("runs for the second account under CHIEF_HOMES_REAL", async () => {
    writeConf([`CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${outside}`, ...chiefKeys()]);
    const chief = (...p: string[]) => join(homes, "chief", "leads", "app", ...p);
    put(chief("agent", "a"));
    put(chief("memory", "m", "x"));
    const workers = put(lead("app", "agent", "a"));
    expect(await run(["home-remove", "app"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(readdirSync(chief(), { recursive: true }).sort()).toEqual(["agent", "memory"]);
    expect(existsSync(workers)).toBe(true);
  });

  it("the workers' helper (another uid is the second account) stays in AGENT_HOME_ROOT/leads", async () => {
    writeConf([`CHIEF_UID=${ME.uid + 1}`, `CHIEF_DTACH_DIR=${outside}`, ...chiefKeys()]);
    const chief = put(join(homes, "chief", "leads", "app", "agent", "a"));
    put(lead("app", "agent", "a"));
    expect(await run(["home-remove", "app"])).toMatchObject({ code: 0, stderr: "" });
    expect(readdirSync(lead("app"), { recursive: true })).toEqual(["agent"]);
    expect(existsSync(chief)).toBe(true);
  });
});

// ---- one sign-in (piece H, W1): claude-token, spawn-claude and the --token forms ----------------
// The key names that no new verb and no --token form takes from the caller (the helper's KEY_NAMES).
const KEY_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "XAI_API_KEY", "CLAUDE_CODE_SIMPLE"];

// A test home for the token, and a copy of the helper whose agent home is that folder (the
// tests never touch the real ~/.config). `mark`: a made-up token that each sweep looks for.
// `pattern`: the copy's stand-in for the kernel's core_pattern ("core", a file), so that a launch
// does not depend on the test machine.
type TokenHome = { h: string; helper: string; cfg: string; dir: string; tok: string; mark: string; pattern: string };
function tokenHome(name = "home"): TokenHome {
  const h = join(root, name);
  mkdirSync(h, { mode: 0o700 });
  const line = '  IFS=: read -r AGENT_USER _ _ _ _ AGENT_HOME _ <<<"$ent"\n';
  const pattern = join(root, `core-pattern-${name}`);
  writeFileSync(pattern, "core\n");
  const helper = helperCopy(HELPER, join(root, `helper-${name}`), [[line, `${line}  AGENT_HOME=${h}\n`], [CORE_PATTERN, pattern]]);
  const cfg = join(h, ".config");
  const dir = join(cfg, "choibot");
  return { h, helper, cfg, dir, tok: join(dir, "claude-token"), mark: `tok-${randomBytes(12).toString("hex")}`, pattern };
}

// The token file as the test writes it (0700 folders, a 0600 file), with `data` as given.
function putToken(t: TokenHome, data: string): void {
  for (const d of [t.cfg, t.dir]) {
    mkdirSync(d, { recursive: true });
    chmodSync(d, 0o700);
  }
  writeFileSync(t.tok, data);
  chmodSync(t.tok, 0o600);
}
// A copy of the token home's helper where only the launch shell itself checks the core limit.
const shellOnly = (t: TokenHome): string => helperCopy(t.helper, `${t.helper}-shell-only`, [["core_ready() {\n", "core_ready() {\n  return 0\n"]]);
const modeOf = (f: string): number => lstatSync(f).mode & 0o777;
const asideOf = (dir: string, name: string): string[] => readdirSync(dir).filter((e) => e.startsWith(`${name}.bad-`));
const nulList = (f: string): string[] => readFileSync(f, "utf8").split("\0").slice(0, -1);

describe("choibot-agent-exec: claude-token (one sign-in)", () => {
  let t: TokenHome;
  beforeEach(() => { t = tokenHome(); });
  const tok = (args: string[], input = "", env: Record<string, string> = {}): Promise<Run> => run(["claude-token", ...args], { helper: t.helper, input, env });

  it("set writes one line to a 0600 file in 0700 folders, also under umask 000; status shows its time; clear removes it and the temp files", async () => {
    expect(await run(["probe"], { helper: t.helper })).toMatchObject({ code: 0, stdout: "ok\n" });
    expect(await tok(["status"])).toMatchObject({ code: 0, stdout: "none\n", stderr: "" });
    const r = await run(["-c", 'umask 000; exec "$0" claude-token set', t.helper], { helper: "/bin/sh", input: `${t.mark}\n` });
    expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
    expect(readFileSync(t.tok, "utf8")).toBe(`${t.mark}\n`);
    expect([modeOf(t.cfg), modeOf(t.dir), modeOf(t.tok)]).toEqual([0o700, 0o700, 0o600]);
    expect(readdirSync(t.dir)).toEqual(["claude-token"]);
    const st = await tok(["status"]);
    expect(st).toMatchObject({ code: 0, stdout: `set ${Math.floor(statSync(t.tok).mtimeMs / 1000)}\n`, stderr: "" });
    // A new value with no final LF replaces the old one.
    expect(await tok(["set"], "tok-2")).toMatchObject({ code: 0, stderr: "" });
    expect(readFileSync(t.tok, "utf8")).toBe("tok-2\n");
    // clear: the file and the temp files of a write (a file or a link, never followed) go; the folders stay.
    writeFileSync(join(t.dir, ".claude-token.Ab12Cd"), "x");
    const keep = join(root, "keep");
    writeFileSync(keep, "keep");
    symlinkSync(keep, join(t.dir, ".claude-token.Lnk123"));
    expect(await tok(["clear"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(readdirSync(t.dir)).toEqual([]);
    expect(readFileSync(keep, "utf8")).toBe("keep");
    expect(await tok(["clear"])).toMatchObject({ code: 0, stderr: "" });
    expect(await tok(["status"])).toMatchObject({ code: 0, stdout: "none\n" });
    // With no .config at all: exit 0, and nothing is made.
    rmSync(t.cfg, { recursive: true });
    expect(await tok(["clear"])).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(t.cfg)).toBe(false);
  });

  it("the core limit: set stores nothing when a crash of the helper could give the token away (exit 2, one line); status and clear go on", async () => {
    for (const [pattern, line, go] of [
      ["|/x %p", CORE_PROGRAM, (a: string[]) => runHardZero(t.helper, a, { input: `${t.mark}\n` })],
      ["@/run/x.sock", CORE_SOCKET, (a: string[]) => run(a, { helper: t.helper, input: `${t.mark}\n` })],
    ] as const) {
      writeFileSync(t.pattern, `${pattern}\n`);
      expect(await go(["claude-token", "set"])).toMatchObject({ code: 2, stdout: "", stderr: `choibot-agent-exec: ${line}\n` });
      expect(existsSync(t.tok)).toBe(false);
      expect(await go(["claude-token", "status"])).toMatchObject({ code: 0, stdout: "none\n", stderr: "" });
      expect(await go(["claude-token", "clear"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    }
    // A file pattern: a limit of 0 is enough.
    writeFileSync(t.pattern, "core\n");
    expect(await runHardZero(t.helper, ["claude-token", "set"], { input: `${t.mark}\n` })).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(t.tok, "utf8")).toBe(`${t.mark}\n`);
  });

  it("set refuses an empty token, more than 512 bytes, a space, a control character, a second line, a NUL and a byte that is not ASCII; 512 bytes are taken", async () => {
    const cases: [string, RegExp][] = [
      ["", /\(empty\)/], ["\n", /\(empty\)/], ["a".repeat(513), /more than 512 bytes/], [`${"a".repeat(513)}\n`, /more than 512 bytes/],
      ["a".repeat(5000), /too long, or a NUL/], ["a\0b\n", /too long, or a NUL/],
      ["a b\n", /a space, a control character/], ["a\tb\n", /a space/], ["a\x01b\n", /a space/], ["ab\r\n", /a space/], ["aé\n", /not ASCII/],
      ["a\nb\n", /more than one line/], ["a\n\n", /more than one line/], ["a\nb", /more than one line/],
    ];
    for (const [input, re] of cases) {
      const r = await tok(["set"], input);
      expect(r.code, JSON.stringify(input)).toBe(2);
      expect(r.stderr, JSON.stringify(input)).toMatch(re);
      expect(existsSync(t.cfg), JSON.stringify(input)).toBe(false);
    }
    // The refusal never shows the token.
    const shown = await tok(["set"], `${t.mark} x\n`);
    expect(shown.code).toBe(2);
    expect(shown.stderr).not.toContain(t.mark);
    expect(await tok(["set"], `${"a".repeat(512)}\n`)).toMatchObject({ code: 0, stderr: "" });
    expect(readFileSync(t.tok, "utf8")).toBe(`${"a".repeat(512)}\n`);
  });

  it("set: a link or a file at .config or choibot goes aside; a folder that others can write (choibot: not 0700) goes aside with its token removed first; a folder at claude-token goes aside", async () => {
    const other = join(root, "other");
    mkdirSync(join(other, "choibot"), { recursive: true });
    writeFileSync(join(other, "choibot", "claude-token"), "old\n");
    const cases: [string, (t: TokenHome) => void, (t: TokenHome) => void][] = [
      ["config-link", (x) => symlinkSync(other, x.cfg), (x) => {
        const [a] = asideOf(x.h, ".config");
        expect(lstatSync(join(x.h, a)).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(other, "choibot", "claude-token"), "utf8")).toBe("old\n");
      }],
      ["config-file", (x) => writeFileSync(x.cfg, "x"), (x) => expect(lstatSync(join(x.h, asideOf(x.h, ".config")[0])).isFile()).toBe(true)],
      ["config-open", (x) => { putToken(x, "old\n"); writeFileSync(join(x.dir, ".claude-token.Zz9999"), "old"); chmodSync(x.cfg, 0o777); }, (x) => {
        const [a] = asideOf(x.h, ".config");
        expect(readdirSync(join(x.h, a, "choibot"))).toEqual([]);
      }],
      ["choibot-link", (x) => { mkdirSync(x.cfg, { mode: 0o755 }); chmodSync(x.cfg, 0o755); symlinkSync(join(other, "choibot"), x.dir); }, (x) => {
        expect(lstatSync(join(x.cfg, asideOf(x.cfg, "choibot")[0])).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(other, "choibot", "claude-token"), "utf8")).toBe("old\n");
        // .config with mode 0755 is not moved: no group or other write.
        expect([asideOf(x.h, ".config"), modeOf(x.cfg)]).toEqual([[], 0o755]);
      }],
      ["choibot-0750", (x) => { putToken(x, "old\n"); writeFileSync(join(x.dir, ".claude-token.Zz9999"), "old"); chmodSync(x.dir, 0o750); }, (x) => {
        expect(readdirSync(join(x.cfg, asideOf(x.cfg, "choibot")[0]))).toEqual([]);
      }],
      ["token-dir", (x) => { putToken(x, "x"); rmSync(x.tok); mkdirSync(x.tok); }, (x) => {
        expect(lstatSync(join(x.dir, asideOf(x.dir, "claude-token")[0])).isDirectory()).toBe(true);
      }],
    ];
    for (const [name, setup, check] of cases) {
      const x = tokenHome(name);
      setup(x);
      const r = await run(["claude-token", "set"], { helper: x.helper, input: `${x.mark}\n` });
      expect([r.code, r.stderr], name).toEqual([0, ""]);
      expect(readFileSync(x.tok, "utf8"), name).toBe(`${x.mark}\n`);
      expect([lstatSync(x.cfg).isDirectory(), modeOf(x.dir), modeOf(x.tok)], name).toEqual([true, 0o700, 0o600]);
      check(x);
    }
  });

  it("clear: a token folder that is not 0700 goes aside with its token removed first; a folder at claude-token goes aside", async () => {
    putToken(t, "old\n");
    chmodSync(t.dir, 0o750);
    expect(await tok(["clear"])).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(t.dir)).toBe(false);
    expect(readdirSync(join(t.cfg, asideOf(t.cfg, "choibot")[0]))).toEqual([]);
    putToken(t, "x");
    rmSync(t.tok);
    mkdirSync(t.tok);
    expect(await tok(["clear"])).toMatchObject({ code: 0, stderr: "" });
    expect([existsSync(t.tok), asideOf(t.dir, "claude-token")]).toEqual([false, [expect.stringMatching(/^claude-token\.bad-\d+$/)]]);
  });

  it("status: none when the file is a link or empty, or a folder of its path is a link, not 0700 (choibot) or open to others (.config); it never reads the file", async () => {
    const real = join(root, "real-token");
    writeFileSync(real, "x\n");
    const cases: [string, (x: TokenHome) => void][] = [
      ["link", (x) => { putToken(x, "x"); rmSync(x.tok); symlinkSync(real, x.tok); }],
      ["empty", (x) => putToken(x, "")],
      ["choibot-0750", (x) => { putToken(x, "x"); chmodSync(x.dir, 0o750); }],
      ["choibot-0710", (x) => { putToken(x, "x"); chmodSync(x.dir, 0o710); }],
      ["config-0777", (x) => { putToken(x, "x"); chmodSync(x.cfg, 0o777); }],
      ["config-0720", (x) => { putToken(x, "x"); chmodSync(x.cfg, 0o720); }],
      ["config-link", (x) => { putToken(x, "x"); const o = join(root, `o-${basename(x.h)}`); execFileSync("/bin/mv", [x.cfg, o]); symlinkSync(o, x.cfg); }],
    ];
    for (const [name, setup] of cases) {
      const x = tokenHome(name);
      setup(x);
      expect(await run(["claude-token", "status"], { helper: x.helper }), name).toMatchObject({ code: 0, stdout: "none\n", stderr: "" });
    }
    // A file that this account cannot read: none.
    putToken(t, "x");
    chmodSync(t.tok, 0o200);
    expect(await tok(["status"])).toMatchObject({ code: 0, stdout: "none\n" });
  });

  it("usage: one of set, clear, status", async () => {
    for (const args of [[], ["get"], ["set", "x"], ["status", "--token"]]) {
      const r = await tok(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).toBe("choibot-agent-exec: usage: claude-token set|clear|status\n");
    }
  });
});

describe("choibot-agent-exec: the key rule of the new verbs and the --token forms", () => {
  it("the list of the test is the helper's KEY_NAMES", () => {
    const m = readFileSync(HELPER, "utf8").match(/^readonly KEY_NAMES=\(([^)]*)\)$/m);
    expect(m?.[1].split(" ")).toEqual(KEY_NAMES);
  });

  it("claude-token, spawn-claude, claude-print --token, claude-task --token and claude-auth --token refuse each key in the env of the call, also an empty one", async () => {
    const t = tokenHome();
    putToken(t, `${t.mark}\n`);
    const calls = [
      ["claude-token", "status"], ["spawn-claude", sock("choibot-k.sock"), ws, "-", "--", "hi"], ["claude-print", "--token", "haiku"],
      ["claude-task", "--token", ws, "1", "--", "-p", "x"], ["claude-auth", "--token", "status"],
    ];
    for (const args of calls) {
      for (const k of KEY_NAMES) {
        for (const v of ["x", ""]) {
          const r = await run(args, { helper: t.helper, env: { [k]: v, CLAUDE_CONFIG_DIR: `${t.h}/.claude` } });
          expect([r.code, r.stdout, r.stderr], `${args[0]} ${k}=${v}`).toEqual([2, "", `choibot-agent-exec: ${args[0]}: the key ${k} in the environment of the call is refused\n`]);
        }
      }
    }
  }, 30_000);
});

describe("choibot-agent-exec: spawn-claude", () => {
  let t: TokenHome;
  let bin = "";
  let clone = "";
  beforeEach(() => {
    t = tokenHome();
    bin = join(root, "agentbin");
    mkdirSync(bin);
    // The fake claude: its args, its env and its pid into the home, then a cat on the terminal.
    writeFileSync(join(bin, "claude"), `#!/bin/bash\nprintf '%s\\0' "$@" > "${t.h}/claude.args"\ncat /proc/$$/environ > "${t.h}/claude.env"\necho $$ > "${t.h}/claude.pid.part"; mv "${t.h}/claude.pid.part" "${t.h}/claude.pid"\nexec /bin/cat\n`);
    // The fake node of the onboard step: its args into the home.
    writeFileSync(join(bin, "node"), `#!/bin/sh\nprintf '%s\\0' "$@" > "${t.h}/node.args"\n`);
    chmodSync(join(bin, "claude"), 0o755);
    chmodSync(join(bin, "node"), 0o755);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
    clone = join(homes, "clones", "w1");
    mkdirSync(clone, { recursive: true });
  });
  const env = (): Record<string, string> => ({ ...SECRETS, CLAUDE_CONFIG_DIR: `${t.h}/./.claude`, CHOIBOT_AGENT_ID: "w1", LANG: "C.UTF-8" });
  const refused = (args: string[]): Promise<Run> => run(["spawn-claude", sock("choibot-w1.sock"), ws, "-", "--", ...args], { helper: t.helper, env: env() });

  // Starts a session and waits for the fake claude; returns its pid.
  async function started(s: string, cwd: string, cl: string, args: string[], e = env()): Promise<{ pid: number; a: ReturnType<typeof ptyRun> }> {
    const a = ptyRun(["spawn-claude", s, cwd, cl, "--", ...args], e, t.helper);
    await waitFor(() => existsSync(join(t.h, "claude.pid")), 6000);
    return { pid: Number(readFileSync(join(t.h, "claude.pid"), "utf8")), a };
  }

  it("starts dtach -A with the onboard step and claude on the token: the argv of the master, the env of claude, the token only in claude's env", async () => {
    expect(await run(["claude-token", "set"], { helper: t.helper, input: `${t.mark}\n` })).toMatchObject({ code: 0 });
    const settings = join(root, "settings.json");
    writeFileSync(settings, "{}");
    const args = [
      "--dangerously-skip-permissions", "--model", "opus", "--effort", "high", "--resume=0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e",
      "--settings", settings, "--append-system-prompt=Rules.\nLine two\twith a tab; $(not run) 'q'", "--system-prompt-snapshot", "off",
      "--setting-sources", "user", "--", "do the task\nnow",
    ];
    const s = sock("choibot-w1.sock");
    const { pid, a } = await started(s, clone, clone, args);
    const master = masterOf(s)!;
    const i = master.argv.indexOf("/bin/sh");
    expect(master.argv.slice(0, i)).toEqual([DTACH_BIN, "-A", s, "-E", "-z", "-r", "winch"]);
    expect(master.argv[i + 1]).toBe("-c");
    expect(master.argv[i + 2]).toMatch(/^node -e "\$0" -- "\$1" "\$2" <\/dev\/null >\/dev\/null 2>&1; shift 2\n/);
    expect(master.argv[i + 2]).toMatch(/\nexec "\$@"$/);
    expect(master.argv.slice(i + 3)).toEqual([ONBOARD_JS, clone, "", join(bin, "claude"), ...args]);
    expect(nulList(join(t.h, "node.args"))).toEqual(["-e", ONBOARD_JS, "--", clone, ""]);
    expect(nulList(join(t.h, "claude.args"))).toEqual(args);
    expect(parseEnviron(readFileSync(join(t.h, "claude.env"), "utf8"))).toEqual({
      HOME: t.h, PATH: `${bin}:/usr/bin:/bin`, CHOIBOT_AGENT_ID: "w1", LANG: "C.UTF-8", TERM: "xterm-256color", CLAUDE_CONFIG_DIR: `${t.h}/.claude`, PWD: clone,
      XDG_RUNTIME_DIR: `${t.h}/.r`, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", CLAUDE_CODE_OAUTH_TOKEN: t.mark,
    });
    // No argv on the host holds the token; of the session's processes, only claude's env holds it.
    for (const d of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
      let cmd = "";
      try { cmd = readFileSync(`/proc/${d}/cmdline`, "latin1"); } catch { continue; }
      expect(cmd.includes(t.mark), `cmdline of ${d}`).toBe(false);
    }
    const tree = sessionTreePids(s, { cgroupRoot: "/nonexistent" }).map((p) => p.pid);
    expect(tree).toContain(pid);
    for (const p of [...tree, a.p.pid]) {
      let e = "";
      try { e = readFileSync(`/proc/${p}/environ`, "latin1"); } catch { continue; }
      expect(e.includes(t.mark), `environ of ${p}`).toBe(p === pid);
    }
    expect(modeOf(join(t.h, ".r"))).toBe(0o700);
    a.p.kill();
  }, 20_000);

  it("the runtime folder: a link, a file or a folder that is not 0700 goes aside, then a new 0700 one", async () => {
    putToken(t, `${t.mark}\n`);
    const r = join(t.h, ".r");
    for (const setup of [() => symlinkSync(root, r), () => writeFileSync(r, "x"), () => { mkdirSync(r); chmodSync(r, 0o755); }]) {
      for (const e of readdirSync(t.h)) if (e === ".r" || e.startsWith(".r.bad-") || e.startsWith("claude.")) rmSync(join(t.h, e), { recursive: true, force: true });
      setup();
      const s = sock("choibot-w1.sock");
      const { a } = await started(s, ws, "-", ["--", "hi there"]);
      expect([lstatSync(r).isDirectory(), modeOf(r), asideOf(t.h, ".r").length]).toEqual([true, 0o700, 1]);
      a.p.kill();
      await within(a.exited, 4000).catch(() => undefined);
      for (const p of sessionTreePids(s, { cgroupRoot: "/nonexistent" })) {
        try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ }
      }
      await waitFor(() => !existsSync(s) || masterOf(s) === undefined, 4000);
      rmSync(s, { force: true });
    }
  }, 30_000);

  it("moment (a): with no sign-in (no file, a link, a folder that is not 0700) exit 78 before any start: no socket, no runtime folder, no onboard step", async () => {
    const s = sock("choibot-w1.sock");
    const other = join(root, "other-token");
    writeFileSync(other, "x\n");
    const setups = [
      () => undefined,
      () => { putToken(t, "x\n"); rmSync(t.tok); symlinkSync(other, t.tok); },
      () => { putToken(t, "x\n"); chmodSync(t.dir, 0o750); },
    ];
    for (const setup of setups) {
      rmSync(t.cfg, { recursive: true, force: true });
      setup();
      const r = await run(["spawn-claude", s, ws, "-", "--", "--model", "opus", "--", "hi there"], { helper: t.helper, env: env() });
      expect([r.code, r.stdout, r.stderr]).toEqual([78, "", "choibot-agent-exec: no Claude sign-in for this account\n"]);
      expect([existsSync(s), existsSync(join(t.h, ".r")), existsSync(join(t.h, "node.args"))]).toEqual([false, false, false]);
    }
  });

  it("moment (b): the file goes after the check: the terminal shows the line and claude never runs", async () => {
    putToken(t, `${t.mark}\n`);
    writeFileSync(join(bin, "node"), `#!/bin/sh\nsleep 0.5\nrm -f "${t.tok}"\n`);
    const s = sock("choibot-w1.sock");
    const a = ptyRun(["spawn-claude", s, ws, "-", "--", "--", "hi there"], env(), t.helper);
    await waitFor(() => a.out().includes("no Claude sign-in for this account"), 6000);
    await within(a.exited, 6000);
    expect(existsSync(join(t.h, "claude.pid"))).toBe(false);
    expect(a.out()).not.toContain(t.mark);
  }, 20_000);

  it("the core limit: claude has 1 byte; a launch that cannot have it is refused before any start (exit 2, one line, no socket, no runtime folder)", async () => {
    putToken(t, `${t.mark}\n`);
    const s = sock("choibot-w1.sock");
    const args = ["spawn-claude", s, ws, "-", "--", "--", "hi there"];
    writeFileSync(t.pattern, "|/x %p\n");
    expect(await runHardZero(t.helper, args, { env: env() })).toMatchObject({ code: 2, stdout: "", stderr: `choibot-agent-exec: ${CORE_PROGRAM}\n` });
    writeFileSync(t.pattern, "@/run/x.sock\n");
    expect(await run(args, { helper: t.helper, env: env() })).toMatchObject({ code: 2, stdout: "", stderr: `choibot-agent-exec: ${CORE_SOCKET}\n` });
    expect([existsSync(s), existsSync(join(t.h, ".r")), existsSync(join(t.h, "node.args"))]).toEqual([false, false, false]);
    writeFileSync(t.pattern, HARD_ZERO ? "core\n" : "|/x %p\n");
    const { pid, a } = await started(s, ws, "-", ["--", "hi there"]);
    expect(coreLine(readFileSync(`/proc/${pid}/limits`, "utf8"))).toBe(HARD_ZERO ? "0 0" : "1 1");
    a.p.kill();
  }, 20_000);

  it("the core limit in the launch shell: the terminal shows the line and claude never runs", async () => {
    putToken(t, `${t.mark}\n`);
    writeFileSync(t.pattern, "|/x %p\n");
    const s = sock("choibot-w1.sock");
    const a = ptyRun(["--core=0:0", shellOnly(t), "spawn-claude", s, ws, "-", "--", "--", "hi there"], env(), "/usr/bin/prlimit");
    await waitFor(() => a.out().replace(/\r?\n/g, "").includes(CORE_PROGRAM), 6000);
    await within(a.exited, 6000);
    expect(existsSync(join(t.h, "claude.pid"))).toBe(false);
    expect(a.out()).not.toContain(t.mark);
  }, 20_000);

  it("the clone: '-' or a real folder <AGENT_HOME_ROOT>/clones/<agent id>; another path, a link, a missing folder or a bad id is refused", async () => {
    symlinkSync(clone, join(homes, "clones", "lnk"));
    const cases: [string, RegExp][] = [
      [ws, /clone outside the clones folder/], [join(homes, "clones"), /clone outside the clones folder/], ["clones/w1", /clone outside/],
      [`${homes}/clones/../clones/w1`, /agent id refused/], [`${clone}/`, /agent id refused/], [join(clone, "x"), /agent id refused/],
      [join(homes, "clones", "-x"), /agent id refused/], [join(homes, "clones", "lnk"), /the clone is not a folder/],
      [join(homes, "clones", "gone"), /the clone is not a folder/], [`${clone}\n`, /control character/],
    ];
    for (const [c, re] of cases) {
      const r = await run(["spawn-claude", sock("choibot-w1.sock"), ws, c, "--", "--", "hi there"], { helper: t.helper, env: env() });
      expect(r.code, c).toBe(2);
      expect(r.stderr, c).toMatch(re);
    }
  });

  it("usage: the socket, the cwd, the clone, then --", async () => {
    for (const args of [[], ["/x.sock"], [sock("choibot-w1.sock"), ws, "-"], [sock("choibot-w1.sock"), ws, "-", "hi"], [sock("choibot-w1.sock"), ws, "--", "hi"]]) {
      const r = await run(["spawn-claude", ...args], { helper: t.helper, env: env() });
      expect([r.code, r.stderr], args.join(" ")).toEqual([2, "choibot-agent-exec: usage: spawn-claude <socket> <cwd> <clone|-> -- <claude args...>\n"]);
    }
  });

  it("the flag list: another flag, a flag twice, a bad value, --settings that is not a small regular file, a text with a control character, --disallowedTools, an empty prompt", async () => {
    const settings = join(root, "settings.json");
    writeFileSync(settings, "{}");
    const big = join(root, "big.json");
    writeFileSync(big, "x".repeat(1024 * 1024 + 1));
    const lnk = join(root, "lnk.json");
    symlinkSync(settings, lnk);
    const cases: [string[], RegExp][] = [
      [["--bare"], /argument refused: --bare$/m], [["-p", "hi"], /argument refused: -p$/m], [["--print"], /argument refused: --print$/m],
      [["--mcp-config", "/x"], /argument refused: --mcp-config$/m], [["--add-dir", "/"], /argument refused: --add-dir$/m],
      [["--model", "opus", "--model", "haiku"], /--model given twice/], [["--dangerously-skip-permissions", "--dangerously-skip-permissions"], /given twice/],
      [["--model", "Opus"], /model name refused/], [["--model"], /model name refused/], [["--model", "-x"], /model name refused/],
      [["--effort", "x1"], /effort refused/], [["--resume=abc"], /session id refused/], [["--resume=0b9c5a4e;rm-x"], /session id refused/],
      [["--settings", "rel.json"], /--settings must be an absolute path/], [["--settings", lnk], /not a regular file/],
      [["--settings", root], /not a regular file/], [["--settings", join(root, "none.json")], /not a regular file/],
      [["--settings", big], /larger than 1048576 bytes/], [["--settings"], /--settings needs a file/],
      [["--append-system-prompt=a\x01b"], /control character other than LF and TAB/], [["--append-system-prompt=a\rb"], /control character/],
      [["--system-prompt-snapshot", "on"], /other than off refused/], [["--setting-sources", "user,project"], /other than user refused/],
      [["--setting-sources", "user", "--setting-sources", "user"], /--setting-sources given twice/],
      [["--disallowedTools", "Bash"], /argument refused: --disallowedTools/], [["--model", "opus", "--", ""], /the prompt is empty/],
      [["--model", "opus", "-x"], /argument refused: -x$/m], [["hi", "there"], /argument refused: hi$/m], [["--", "a\x1bb x"], /prompt holds a control character/],
      [[`--x${"y".repeat(100)}`], new RegExp(`argument refused: --x${"y".repeat(61)}$`, "m")], [["--x\x01y"], /argument refused: --x\?y$/m],
    ];
    for (const [args, re] of cases) {
      const r = await refused(args);
      expect(r.code, JSON.stringify(args)).toBe(2);
      expect(r.stderr, JSON.stringify(args)).toMatch(re);
    }
  });

  it("one argument of 131071 bytes (the most one argument can hold) passes the check, as --append-system-prompt=<text> and as the prompt; then 78 with no sign-in", async () => {
    const text = `${"a\n".repeat(65535)}a`;
    expect(Buffer.byteLength(text)).toBe(131071);
    const sys = `--append-system-prompt=${"a\n".repeat(65524)}`;
    expect(Buffer.byteLength(sys)).toBe(131071);
    const r = await refused([sys, "--", text]);
    expect([r.code, r.stderr]).toEqual([78, "choibot-agent-exec: no Claude sign-in for this account\n"]);
  });

  // The joined word goes to claude as one argument: its text passes text_ok (131049 bytes) but the
  // word is 131072 bytes, one more than one argument of exec holds. Such a word cannot reach the
  // helper through exec (E2BIG), so claude_args runs here in one shell (the helper without its last
  // line, `main "$@"`), where a function takes a word of any size: exit 2 with the flag name only.
  it("--append-system-prompt=<text> of 131072 bytes in all is refused by one_arg, with the flag name only; 131071 bytes in all goes on", async () => {
    const most = 131071 - "--append-system-prompt=".length;
    expect(most).toBe(131048);
    const inShell = (n: number): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((res) => {
      const script = 'source <(sed "\\$d" "$1"); IS_CHIEF=0; w="--append-system-prompt=$(head -c "$2" /dev/zero | tr "\\0" a)"; '
        + 'claude_args spawn-claude "$w" -- "two words"; printf "%s\\n" "${#CLAUDE_ARGS[@]} ${#CLAUDE_ARGS[0]}"';
      execFile("bash", ["-p", "-c", script, "_", HELPER, String(n)], { env: { PATH: "/usr/bin:/bin" } as Record<string, string> as NodeJS.ProcessEnv, encoding: "utf8" }, (e, stdout, stderr) =>
        res({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, stdout, stderr }));
    });
    const over = await inShell(most + 1);
    expect([over.code, over.stdout, over.stderr]).toEqual([2, "",
      "choibot-agent-exec: spawn-claude: --append-system-prompt is too long for one argument (131072 bytes with its option; at most 131071)\n"]);
    const fits = await inShell(most);
    expect([fits.code, fits.stdout, fits.stderr]).toEqual([0, "3 131071\n", ""]);
    // Through exec, the 131072-byte word does not reach the helper; the 131071-byte word does (78).
    await expect(refused([`--append-system-prompt=${"a".repeat(most + 1)}`])).rejects.toMatchObject({ code: "E2BIG" });
    const exec = await refused([`--append-system-prompt=${"a".repeat(most)}`, "--", "two words"]);
    expect([exec.code, exec.stderr]).toEqual([78, "choibot-agent-exec: no Claude sign-in for this account\n"]);
  });

  it("a prompt whose trimmed text is one plain word is refused (the name message for a listed name, the form message for any other); a prompt with more words goes on (78 with no sign-in)", async () => {
    const forms = CLAUDE_COMMANDS.flatMap((c) => [c, ` ${c}`, `\t${c}\n`, `\n${c} \t`]);
    const rs = await Promise.all(forms.map((p) => refused(["--model", "opus", "--", p])));
    rs.forEach((r, i) => expect([JSON.stringify(forms[i]), r.code, r.stdout, r.stderr]).toEqual([
      JSON.stringify(forms[i]), 2, "", "choibot-agent-exec: spawn-claude: the prompt is the name of a Claude command\n",
    ]));
    // The dispatch words of claude 2.1.332 that the list does not hold, and words of no command.
    const words = ["attach", "logs", "stop", "respawn", "rm", "daemon", "remote", "sync", "bridge", "self-hosted-runner", "self-hosted-agent-proxy", "doctors", "hi", " x-1\n"];
    for (const p of words) {
      const r = await refused(["--model", "opus", "--", p]);
      expect([p, r.code, r.stderr]).toEqual([p, 2, "choibot-agent-exec: spawn-claude: the prompt is one word of the form of a Claude command\n"]);
    }
    for (const p of ["doctor please", "Doctor", "Hi", "mcp add"]) {
      const r = await refused(["--model", "opus", "--", p]);
      expect([p, r.code, r.stderr]).toEqual([p, 78, "choibot-agent-exec: no Claude sign-in for this account\n"]);
    }
  }, 30_000);

  it("a prompt that starts with an address of the form scheme:// or with a hyphen, after white space, is refused; one that only holds it later goes on (78 with no sign-in)", async () => {
    for (const p of ["cc://", "cc://host", " cc://x more words", "\t\ncc+unix:///run/x.sock", "cc+unix:// ", "CC://h", "http://x", "a://"]) {
      const r = await refused(["--model", "opus", "--", p]);
      expect([JSON.stringify(p), r.code, r.stdout, r.stderr]).toEqual([JSON.stringify(p), 2, "", "choibot-agent-exec: spawn-claude: the prompt starts with an address (scheme://)\n"]);
    }
    for (const p of ["-", "--handle-uri", " --ignore-persisted-trust", "-p two words"]) {
      const r = await refused(["--model", "opus", "--", p]);
      expect([JSON.stringify(p), r.code, r.stdout, r.stderr]).toEqual([JSON.stringify(p), 2, "", "choibot-agent-exec: spawn-claude: the prompt starts with a hyphen\n"]);
    }
    for (const p of ["open cc://h", "1://h", "cc:/h", "cc+unix:/h", "fix --handle-uri"]) {
      const r = await refused(["--model", "opus", "--", p]);
      expect([p, r.code, r.stderr]).toEqual([p, 78, "choibot-agent-exec: no Claude sign-in for this account\n"]);
    }
  }, 30_000);

  it("the prompt comes only after \"--\", as the last argument; a word with no flag before it is refused", async () => {
    const cases: [string[], RegExp][] = [
      [["--model", "opus", "a prompt with words"], /argument refused: a prompt with words/],
      [["--model", "opus", "--"], /"--" must come just before the prompt, the last argument/],
      [["--", "two words", "--model", "opus"], /"--" must come just before the prompt, the last argument/],
      [["--", ""], /the prompt is empty/],
      [["--", "two words", "--"], /"--" must come just before the prompt/],
    ];
    for (const [args, re] of cases) {
      const r = await refused(args);
      expect([JSON.stringify(args), r.code]).toEqual([JSON.stringify(args), 2]);
      expect(r.stderr, JSON.stringify(args)).toMatch(re);
    }
  });

  it("--resume and --append-system-prompt take their value only in the word of the option; --resume only a UUID", async () => {
    const id = "0b5f3c2e-1a2b-4c3d-8e9f-001122334455";
    const cases: [string[], RegExp][] = [
      [["--resume", id], /argument refused: --resume/],
      [["--resume=-cd000000"], /session id refused/],
      [["--resume=0b5f3c2e1a2b4c3d8e9f001122334455"], /session id refused/],
      [[`--resume=${id.toUpperCase()}`], /session id refused/],
      [[`--resume=${id}`, `--resume=${id}`], /--resume given twice/],
      [["--append-system-prompt", "text"], /argument refused: --append-system-prompt/],
      [["--append-system-prompt=a", "--append-system-prompt=b"], /--append-system-prompt given twice/],
    ];
    for (const [args, re] of cases) {
      const r = await refused(args);
      expect([JSON.stringify(args), r.code]).toEqual([JSON.stringify(args), 2]);
      expect(r.stderr, JSON.stringify(args)).toMatch(re);
    }
    for (const args of [[`--resume=${id}`], ["--append-system-prompt=--handle-uri", "--", "two words"]]) {
      const r = await refused(args);
      expect([JSON.stringify(args), r.code, r.stderr]).toEqual([JSON.stringify(args), 78, "choibot-agent-exec: no Claude sign-in for this account\n"]);
    }
  });

  it("the workers' account gets no home mark: none in a folder of the form of a home, and the homes of the second account are refused for it", async () => {
    putToken(t, `${t.mark}\n`);
    const cwd = join(homes, "leads", "console", "agent");
    mkdirSync(cwd, { recursive: true });
    const { a } = await started(sock("choibot-w1.sock"), cwd, "-", ["--", "go on"]);
    expect(nulList(join(t.h, "node.args"))).toEqual(["-e", ONBOARD_JS, "--", "", ""]);
    a.p.kill();
    rmSync(join(t.h, "node.args"));
    const cdt = mkdtempSync(HCT);
    extraDirs.push(cdt);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `CHIEF_UID=${ME.uid + 1}`, `CHIEF_DTACH_DIR=${cdt}`, ...chiefKeys()]);
    const home = join(homes, "chief", "leads", "console", "agent");
    mkdirSync(home, { recursive: true });
    const r = await run(["spawn-claude", sock("choibot-w2.sock"), home, "-", "--", "--", "go on"], { helper: t.helper, env: env() });
    expect([r.code, r.stderr]).toEqual([2, `choibot-agent-exec: cwd in the persistent agents' homes refused for this account: ${home}\n`]);
    expect(existsSync(join(t.h, "node.args"))).toBe(false);
  });

  describe("as the persistent agents' account", () => {
    let chiefDtach = "";
    let keys: string[] = [];
    beforeEach(() => {
      chiefDtach = mkdtempSync(HCT);
      extraDirs.push(chiefDtach);
      mkdirSync(join(homes, "chief", "fleet-master"), { recursive: true });
      keys = chiefKeys();
      writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${chiefDtach}`, ...keys]);
    });
    const chiefSock = (): string => {
      const s = join(chiefDtach, "choibot-fleet-master.sock");
      sockets.push(s);
      return s;
    };

    it("a clone is refused; `--setting-sources user` is added when it is absent (before the prompt), never twice; claude gets the account's TMPDIR and tsconfig", async () => {
      putToken(t, `${t.mark}\n`);
      const cwd = join(homes, "chief", "fleet-master");
      const r = await run(["spawn-claude", chiefSock(), cwd, clone, "--", "hi"], { helper: t.helper, env: env() });
      expect([r.code, r.stderr]).toEqual([2, "choibot-agent-exec: spawn-claude: a clone is refused for this account\n"]);
      const s = chiefSock();
      const { a } = await started(s, cwd, "-", ["--model", "opus", "--", "the prompt"]);
      expect(nulList(join(t.h, "claude.args"))).toEqual(["--model", "opus", "--setting-sources", "user", "--", "the prompt"]);
      const e = parseEnviron(readFileSync(join(t.h, "claude.env"), "utf8"));
      expect([e.TMPDIR, e.TSX_TSCONFIG_PATH, e.CLAUDE_CODE_OAUTH_TOKEN]).toEqual([keyOf(keys, "CHIEF_TMP_DIR"), ROOT_FILE, t.mark]);
      a.p.kill();
      await within(a.exited, 4000).catch(() => undefined);
      for (const p of sessionTreePids(s, { cgroupRoot: "/nonexistent" })) {
        try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ }
      }
      await waitFor(() => masterOf(s) === undefined, 4000);
      rmSync(s, { force: true });
      rmSync(join(t.h, "claude.pid"));
      const b = await started(s, cwd, "-", ["--setting-sources", "user", "--model", "opus"]);
      expect(nulList(join(t.h, "claude.args"))).toEqual(["--setting-sources", "user", "--model", "opus"]);
      b.a.p.kill();
    }, 30_000);

    it("the home mark: the helper names the agent folder of a home of this account (fleet master, Coordinator, a lead) from its own settings, never another folder", async () => {
      putToken(t, `${t.mark}\n`);
      const ch = join(homes, "chief");
      mkdirSync(join(ch, "leads", "web"), { recursive: true });
      symlinkSync(join(ch, "leads", "console", "agent"), join(ch, "leads", "web", "agent"));
      mkdirSync(join(ch, "leads", "evil"), { recursive: true });
      mkdirSync(join(ch, "fleet-master", "memory"), { recursive: true });
      symlinkSync(join(ch, "fleet-master", "memory"), join(ch, "leads", "evil", "agent"));
      const a32 = join(ch, "leads", "a".repeat(32), "agent");
      const cases: [string, string][] = [
        [join(ch, "fleet-master", "agent"), join(ch, "fleet-master", "agent")],
        [join(ch, "coordinator", "agent"), join(ch, "coordinator", "agent")],
        [join(ch, "leads", "console", "agent"), join(ch, "leads", "console", "agent")],
        [join(ch, "leads", "a.b-c_1", "agent"), ""],
        // A link to a home: its real path (ONBOARD_JS marks only Claude's real cwd).
        [join(ch, "leads", "web", "agent"), join(ch, "leads", "console", "agent")],
        // The limits of the lead rule (areas.ts AREA_RE): at most 32 bytes of a-z, 0-9 and "-", no first "-".
        [a32, a32], [join(ch, "leads", "1-a", "agent"), join(ch, "leads", "1-a", "agent")],
        [join(ch, "leads", "a".repeat(33), "agent"), ""], [join(ch, "leads", "a".repeat(64), "agent"), ""],
        [join(ch, "leads", "-x", "agent"), ""], [join(ch, "leads", "App", "agent"), ""], [join(ch, "leads", "a_b", "agent"), ""],
        [join(ch, "leads", "a.b", "agent"), ""], [join(ch, "leads", "\u00e9", "agent"), ""],
        // A link of the form of a home to a folder that is not one: its real path is not a home.
        [join(ch, "leads", "evil", "agent"), ""],
        [ch, ""], [join(ch, "fleet-master"), ""], [join(ch, "fleet-master", "memory"), ""], [join(ch, "fleet-master", "inbox"), ""],
        [join(ch, "leads", "console"), ""], [join(ch, "leads", "console", "memory"), ""], [join(ch, "leads", "console", "agent", "sub"), ""],
        [join(ch, "leads", "x", "y", "agent"), ""], [join(ch, "leads", ".x", "agent"), ""], [join(ch, "cron-master", "agent"), ""], [join(ch, "other", "agent"), ""],
      ];
      let n = 0;
      for (const [cwd, home] of cases) {
        mkdirSync(cwd, { recursive: true });
        const s = join(chiefDtach, `choibot-h${n++}.sock`);
        sockets.push(s);
        const { a } = await started(s, cwd, "-", ["--", "go on"]);
        expect([cwd, nulList(join(t.h, "node.args"))]).toEqual([cwd, ["-e", ONBOARD_JS, "--", "", home && realpathSync(home)]]);
        a.p.kill();
        rmSync(join(t.h, "claude.pid"));
        rmSync(join(t.h, "node.args"));
      }
    }, 150_000);

    it("--settings of a lead: each entry up to / is checked (not of the workers' account, no access list, not writable by every account); a good file goes on to the next flag", async () => {
      putToken(t, `${t.mark}\n`);
      const cwd = join(homes, "chief", "fleet-master");
      const box = mkdtempSync(HCT);
      extraDirs.push(box);
      const at = (...p: string[]) => join(box, ...p);
      writeFileSync(at("s.json"), "{}");
      writeFileSync(at("w.json"), "{}");
      chmodSync(at("w.json"), 0o666);
      mkdirSync(at("open"));
      chmodSync(at("open"), 0o777);
      writeFileSync(at("open", "s.json"), "{}");
      mkdirSync(at("acl"), { mode: 0o700 });
      writeFileSync(at("acl", "s.json"), "{}");
      execFileSync("setfacl", ["-m", `u:${NOBODY}:---`, at("acl")]);
      const base = [`AGENT_PATH=${bin}:/usr/bin:/bin`, `CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${chiefDtach}`];
      const asWorker = [...keys.filter((l) => !l.startsWith("AGENT_UID=")), `AGENT_UID=${ME.uid}`];
      const cases: [string[], string, string][] = [
        [keys, at("w.json"), `every account can write ${at("w.json")}`],
        [keys, at("open", "s.json"), `every account can write ${at("open")}`],
        [keys, at("acl", "s.json"), `${at("acl")} has an access list`],
        // The workers' account owns the file (here: the test account is set as AGENT_UID).
        [asWorker, at("s.json"), `${at("s.json")} is of the workers' account`],
      ];
      for (const [k, f, why] of cases) {
        writeConf([...base, ...k]);
        const r = await run(["spawn-claude", chiefSock(), cwd, "-", "--", "--settings", f, "--", "go on"], { helper: t.helper, env: env() });
        expect([f, r.code, r.stderr]).toEqual([f, 2, `choibot-agent-exec: spawn-claude: --settings: ${why}\n`]);
      }
      writeConf([...base, ...keys]);
      const r = await run(["spawn-claude", chiefSock(), cwd, "-", "--", "--settings", at("s.json"), "--effort", "X", "--", "go on"], { helper: t.helper, env: env() });
      expect([r.code, r.stderr]).toEqual([2, "choibot-agent-exec: spawn-claude: effort refused\n"]);
    });

    it("claude-token and claude-auth --token status are taken; claude-print --token and claude-task --token are refused", async () => {
      writeFileSync(join(bin, "claude"), "#!/bin/sh\necho \"args: $*\"\n");
      expect(await run(["claude-token", "set"], { helper: t.helper, input: `${t.mark}\n` })).toMatchObject({ code: 0, stderr: "" });
      expect((await run(["claude-token", "status"], { helper: t.helper })).stdout).toMatch(/^set \d+\n$/);
      expect(await run(["claude-auth", "--token", "status"], { helper: t.helper, env: env() })).toMatchObject({ code: 0, stdout: "args: auth status\n" });
      for (const args of [["claude-print", "--token", "haiku"], ["claude-task", "--token", ws, "1", "--", "-p", "x"]]) {
        const r = await run(args, { helper: t.helper, env: env() });
        expect([r.code, r.stderr], args[0]).toEqual([2, `choibot-agent-exec: verb refused for the persistent agents' account: ${args[0]}\n`]);
      }
      expect(await run(["claude-token", "clear"], { helper: t.helper })).toMatchObject({ code: 0, stderr: "" });
      expect(existsSync(t.tok)).toBe(false);
    });
  });
});

describe("choibot-agent-exec: the --token forms of claude-auth, claude-print and claude-task", () => {
  let t: TokenHome;
  let bin = "";
  beforeEach(() => {
    t = tokenHome();
    bin = join(root, "agentbin");
    mkdirSync(bin);
    // The fake: each arg between markers, its cwd, its env, then its stdin.
    writeFileSync(join(bin, "claude"), `#!/bin/bash\nfor a in "$@"; do printf '<%s>\\n' "$a"; done\necho "cwd=$(pwd -P)"\ncat /proc/$$/environ | tr '\\0' '\\n' | sort | sed 's/^/env:/'\ncat\n`);
    chmodSync(join(bin, "claude"), 0o755);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
  });
  const argsOf = (out: string): string[] => [...out.matchAll(/^<([\s\S]*?)>$/gm)].map((m) => m[1]);
  const envOf = (out: string): Record<string, string> => Object.fromEntries(out.split("\n").filter((l) => l.startsWith("env:")).map((l) => {
    const kv = l.slice(4);
    const i = kv.indexOf("=");
    return [kv.slice(0, i), kv.slice(i + 1)];
  }));
  const base = (): Record<string, string> => ({ CLAUDE_CONFIG_DIR: `${t.h}/.claude`, LANG: "C.UTF-8" });
  const tokenKeys = (token = t.mark): Record<string, string> => ({
    XDG_RUNTIME_DIR: `${t.h}/.r`, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_OAUTH_TOKEN: token,
  });
  const calls = (): string[][] => [
    ["claude-auth", "--token", "status"], ["claude-print", "--token", "sonnet", "sys"], ["claude-task", "--token", ws, "5", "--", "-p", "the task", "--model", "sonnet"],
  ];

  it("claude-auth --token status: `claude auth status` in the home, today's env plus the token keys (and PWD: the launch shell sets it)", async () => {
    putToken(t, `${t.mark}\n`);
    const r = await run(["claude-auth", "--token", "status"], { helper: t.helper, env: { ...SECRETS, ...base(), TZ: "UTC" } });
    expect(r.code, r.stderr).toBe(0);
    expect(argsOf(r.stdout)).toEqual(["auth", "status"]);
    expect(r.stdout).toContain(`cwd=${t.h}\n`);
    expect(envOf(r.stdout)).toEqual({ HOME: t.h, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: `${t.h}/.claude`, NO_COLOR: "1", TERM: "dumb", LANG: "C.UTF-8", TZ: "UTC", PWD: t.h, ...tokenKeys() });
    expect(modeOf(join(t.h, ".r"))).toBe(0o700);
  });

  it("claude-auth --token status: the claude of claude_bin only; a link first on AGENT_PATH is refused with exit 2, and nothing runs", async () => {
    putToken(t, `${t.mark}\n`);
    const other = join(t.h, "..", "tokenlinkbin");
    mkdirSync(other, { recursive: true });
    symlinkSync(join(bin, "claude"), join(other, "claude"));
    writeConf([`AGENT_PATH=${other}:${bin}:/usr/bin:/bin`]);
    const r = await run(["claude-auth", "--token", "status"], { helper: t.helper, env: base() });
    expect([r.code, r.stderr, r.stdout]).toEqual([2, `choibot-agent-exec: ${other}/claude is a link, not a regular file (run strong-setup again)\n`, ""]);
  });

  // M4: an install of today with the one sign-in off. A global npm install puts a link first on
  // AGENT_PATH (<prefix>/bin/claude -> ../lib/node_modules/@anthropic-ai/claude-code/cli.js): the
  // old forms of claude-print and claude-task run it as before; the --token forms refuse it.
  it("a global npm install (a link): the old forms of claude-print and claude-task run it as before; each --token form refuses it with exit 2", async () => {
    putToken(t, `${t.mark}\n`);
    const npm = join(root, "npm");
    const pkg = join(npm, "lib", "node_modules", "@anthropic-ai", "claude-code");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(npm, "bin"));
    writeFileSync(join(pkg, "cli.js"), readFileSync(join(bin, "claude")), { mode: 0o755 });
    symlinkSync("../lib/node_modules/@anthropic-ai/claude-code/cli.js", join(npm, "bin", "claude"));
    writeConf([`AGENT_PATH=${join(npm, "bin")}:/usr/bin:/bin`]);
    for (const args of [["claude-print", "sonnet", "sys"], ["claude-task", ws, "5", "--", "-p", "the task", "--model", "sonnet"]]) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect([args[0], r.code, r.stderr]).toEqual([args[0], 0, ""]);
      expect(argsOf(r.stdout), args[0]).toContain("sonnet");
      expect(envOf(r.stdout).CLAUDE_CODE_OAUTH_TOKEN, args[0]).toBeUndefined();
    }
    for (const args of calls()) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect([args[0], r.code, r.stderr, r.stdout]).toEqual([args[0], 2, `choibot-agent-exec: ${join(npm, "bin")}/claude is a link, not a regular file (run strong-setup again)\n`, ""]);
    }
  });

  it("each --token form: a dead link, a claude that a group or every account can write, or a claude of another owner than the config file is refused with exit 2, and nothing runs", async () => {
    putToken(t, `${t.mark}\n`);
    const real = join(bin, "claude");
    const dead = join(root, "deadbin");
    mkdirSync(dead);
    symlinkSync(join(root, "absent"), join(dead, "claude"));
    writeConf([`AGENT_PATH=${dead}:${bin}:/usr/bin:/bin`]);
    for (const args of calls()) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect([args[0], r.code, r.stderr, r.stdout]).toEqual([args[0], 2, `choibot-agent-exec: ${dead}/claude is a link, not a regular file (run strong-setup again)\n`, ""]);
    }
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
    for (const m of [0o775, 0o757]) {
      chmodSync(real, m);
      for (const args of calls()) {
        const r = await run(args, { helper: t.helper, env: base() });
        expect([m, args[0], r.code, r.stderr, r.stdout]).toEqual([m, args[0], 2, `choibot-agent-exec: ${real} is writable by a group or by every account (run strong-setup again)\n`, ""]);
      }
    }
    chmodSync(real, 0o755);
    // The owner rule: a copy of the helper that reads another owner for the config file (its uid + 1).
    const copy = join(root, "helper-owner");
    const line = 'owner=$(stat -c %u -- "$CONF") || die "config: $CONF cannot be read"';
    const text = readFileSync(t.helper, "utf8");
    expect(text.split(line)).toHaveLength(2);
    writeFileSync(copy, text.replace(line, 'owner=$(( $(stat -c %u -- "$CONF") + 1 )) || die "config: $CONF cannot be read"'), { mode: 0o755 });
    for (const args of calls()) {
      const r = await run(args, { helper: copy, env: base() });
      expect([args[0], r.code, r.stdout]).toEqual([args[0], 2, ""]);
      expect(r.stderr).toMatch(new RegExp(`^choibot-agent-exec: ${real} is not of the owner of \\S+ \\(run strong-setup again\\)\n$`));
    }
    // The old forms (the one sign-in off) run the same claude as before.
    for (const args of [["claude-print", "sonnet"], ["claude-task", ws, "5", "--", "-p", "x"]]) {
      expect((await run(args, { helper: copy, env: base() })).code, args[0]).toBe(0);
    }
  });

  describe("the core limit", () => {
    const ran = (): boolean => existsSync(join(t.h, "ran"));
    beforeEach(() => {
      putToken(t, `${t.mark}\n`);
      writeFileSync(join(bin, "claude"), `#!/bin/sh\n: > "${t.h}/ran"\ncat /proc/self/limits\n`);
    });
    // Exit 2, the one line, no claude, no runtime folder (the refusal comes before it), no token.
    const refuses = async (how: string, go: (args: string[]) => Promise<Run>, line: string): Promise<void> => {
      for (const args of calls()) {
        const r = await go(args);
        expect([how, args[0], r.code, r.stdout, r.stderr]).toEqual([how, args[0], 2, "", line]);
        expect([how, args[0], ran(), existsSync(join(t.h, ".r"))]).toEqual([how, args[0], false, false]);
      }
    };
    const goesOn = async (how: string, go: (args: string[]) => Promise<Run>, limit: string): Promise<void> => {
      for (const args of calls()) {
        const r = await go(args);
        expect([how, args[0], r.code, r.stderr, coreLine(r.stdout), ran()]).toEqual([how, args[0], 0, "", limit, true]);
        rmSync(join(t.h, "ran"));
      }
    };
    const direct = (args: string[]): Promise<Run> => run(args, { helper: t.helper, env: base(), input: "the prompt" });
    const hardZero = (args: string[]): Promise<Run> => runHardZero(t.helper, args, { env: base(), input: "the prompt" });

    it.skipIf(HARD_ZERO)("1 byte, soft and hard: each launch starts claude with it, also when a program gets the crashes; a socket and a pattern that cannot be read refuse", async () => {
      await goesOn("core", direct, "1 1");
      writeFileSync(t.pattern, "|/x %p\n");
      await goesOn("|", direct, "1 1");
      rmSync(join(t.h, ".r"), { recursive: true });
      writeFileSync(t.pattern, "@/run/x.sock\n");
      await refuses("@", direct, `choibot-agent-exec: ${CORE_SOCKET}\n`);
      rmSync(t.pattern);
      await refuses("absent", direct, `choibot-agent-exec: ${CORE_UNKNOWN}\n`);
    }, 20_000);

    it("a hard limit of 0: a program and a socket refuse, a file goes on with 0", async () => {
      writeFileSync(t.pattern, "|/x %p\n");
      await refuses("|", hardZero, `choibot-agent-exec: ${CORE_PROGRAM}\n`);
      writeFileSync(t.pattern, "@/run/x.sock\n");
      await refuses("@", hardZero, `choibot-agent-exec: ${CORE_SOCKET}\n`);
      writeFileSync(t.pattern, "core\n");
      await goesOn("core", hardZero, "0 0");
    }, 20_000);

    it("a limit that cannot be set refuses", async () => {
      // A copy whose shell asks for a limit that the kernel refuses (over the hard limit 0).
      const copy = helperCopy(t.helper, join(root, "helper-core"), [["ulimit -c 0 2>/dev/null ||", "ulimit -c 1 2>/dev/null ||"]]);
      await refuses("no limit", (args) => runHardZero(copy, args, { env: base() }), `choibot-agent-exec: ${CORE_NO_LIMIT}\n`);
    }, 20_000);

    it("the launch shell refuses on its own, before it reads the token (a copy where the helper's own check does nothing)", async () => {
      const copy = shellOnly(t);
      writeFileSync(t.pattern, "|/x %p\n");
      for (const args of calls()) {
        const r = await runHardZero(copy, args, { env: base() });
        expect([args[0], r.code, r.stdout, r.stderr, ran()]).toEqual([args[0], 2, "", `${CORE_PROGRAM}\n`, false]);
      }
    });
  });

  it("claude-task, both forms: a link in place of the folder after its check is refused with exit 2, and nothing runs", async () => {
    putToken(t, `${t.mark}\n`);
    const other = join(root, "other-folder");
    mkdirSync(other);
    // A copy that puts the link there between the check of the folder and the cd.
    const copy = join(root, "helper-cwd");
    const line = "  if (( token )); then claude_bin; fi\n  cd -P ";
    const text = readFileSync(t.helper, "utf8");
    expect(text.split(line)).toHaveLength(2);
    writeFileSync(copy, text.replace(line, `  mv -- "$CWD_REAL" "$CWD_REAL.old"; ln -s -- '${other}' "$CWD_REAL"\n${line}`), { mode: 0o755 });
    for (const form of [[], ["--token"]]) {
      const cwd = join(ws, `swap${form.length}`);
      mkdirSync(cwd);
      const r = await run(["claude-task", ...form, cwd, "5", "--", "-p", "the task"], { helper: copy, env: base() });
      expect([form, r.code, r.stderr, r.stdout]).toEqual([form, 2, `choibot-agent-exec: cwd changed: ${cwd}\n`, ""]);
    }
  });

  it("claude-print --token: the fixed flags, the prompt on stdin, today's env plus API_TIMEOUT_MS, PWD and the token keys", async () => {
    putToken(t, `${t.mark}\n`);
    const r = await run(["claude-print", "--token", "sonnet", "sys\nline"], { helper: t.helper, env: { ...SECRETS, ...base() }, input: "the prompt\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(argsOf(r.stdout)).toEqual(["-p", "--output-format", "json", "--tools", "", "--restricted", "--strict-mcp-config", "--no-session-persistence", "--model", "sonnet", "--system-prompt=sys\nline"]);
    const cwd = r.stdout.match(/^cwd=(\/tmp\/choibot-print\.[A-Za-z0-9]{6})$/m)?.[1];
    expect(cwd).toBeTruthy();
    expect(envOf(r.stdout)).toEqual({ HOME: t.h, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: `${t.h}/.claude`, NO_COLOR: "1", TERM: "dumb", LANG: "C.UTF-8", API_TIMEOUT_MS: "120000", PWD: cwd, ...tokenKeys() });
    expect(r.stdout.trim().endsWith("the prompt")).toBe(true);
  });

  it("claude-task --token: in the task's cwd, today's env plus the token keys (and PWD: the launch shell sets it)", async () => {
    putToken(t, `${t.mark}\n`);
    const env = { ...SECRETS, CLAUDE_CONFIG_DIR: `${t.h}/.claude`, CHOIBOT_AGENT_ID: "cron:j1", TZ: "UTC" };
    const r = await run(["claude-task", "--token", ws, "5", "--", "-p", "the task\nline", "--model", "sonnet"], { helper: t.helper, env });
    expect(r.code, r.stderr).toBe(0);
    expect(argsOf(r.stdout)).toEqual(["-p", "--model", "sonnet", "--", "the task\nline"]);
    expect(r.stdout).toContain(`cwd=${ws}\n`);
    expect(envOf(r.stdout)).toEqual({ HOME: t.h, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: `${t.h}/.claude`, CHOIBOT_AGENT_ID: "cron:j1", TZ: "UTC", TERM: "dumb", PWD: ws, ...tokenKeys() });
  });

  it("with no sign-in each exits 78 before claude runs; a file of one LF: 78 (cannot be read); a file with no final LF: the token as is", async () => {
    for (const args of calls()) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect([r.code, r.stdout, r.stderr], args[0]).toEqual([78, "", "choibot-agent-exec: no Claude sign-in for this account\n"]);
    }
    expect(existsSync(join(t.h, ".r"))).toBe(false);
    putToken(t, "\n");
    for (const args of calls()) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect([r.code, r.stdout, r.stderr], args[0]).toEqual([78, "", "the Claude sign-in of this account cannot be read\n"]);
    }
    putToken(t, t.mark);
    for (const args of calls()) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect(r.code, `${args[0]} ${r.stderr}`).toBe(0);
      expect(envOf(r.stdout).CLAUDE_CODE_OAUTH_TOKEN, args[0]).toBe(t.mark);
    }
  });

  it("the texts: a control character other than LF and TAB in the system prompt, the task prompt or --append-system-prompt is refused", async () => {
    putToken(t, `${t.mark}\n`);
    const cases: [string[], RegExp][] = [
      [["claude-print", "--token", "sonnet", "a\x01b"], /claude-print: the system prompt holds a control character/],
      [["claude-task", "--token", ws, "5", "--", "-p", "a\x1bb"], /claude-task: .*control character/],
      [["claude-task", "--token", ws, "5", "--", "-p", "x", "--append-system-prompt", "a\rb"], /claude-task: .*control character/],
    ];
    for (const [args, re] of cases) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).toMatch(re);
    }
  });

  it("usage: claude-auth --token takes status only; the old forms still drop each key of KEY_NAMES", async () => {
    for (const args of [["claude-auth", "--token"], ["claude-auth", "--token", "login"], ["claude-auth", "--token", "logout"], ["claude-auth", "--token", "status", "x"]]) {
      const r = await run(args, { helper: t.helper, env: base() });
      expect([r.code, r.stderr], args.join(" ")).toEqual([2, "choibot-agent-exec: usage: claude-auth --token status\n"]);
    }
    const keys = Object.fromEntries(KEY_NAMES.map((k) => [k, "a-key"]));
    for (const args of [["claude-auth", "status"], ["claude-print", "sonnet"], ["claude-task", ws, "5", "--", "-p", "x"]]) {
      const r = await run(args, { helper: t.helper, env: { ...keys, ...base() } });
      expect(r.code, `${args[0]} ${r.stderr}`).toBe(0);
      expect(Object.keys(envOf(r.stdout)).filter((k) => KEY_NAMES.includes(k)), args[0]).toEqual([]);
    }
  });
});

// ---- headless sessions (piece H, group B): caps and the h-verbs ----------------------------------
const HOLDER_SRC = fileURLToPath(new URL("../agents/headless/holder.sh", import.meta.url));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BOOT_ID = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
// A frame as host.ts writes it (the JSON is ASCII: chars = bytes).
const frameOf = (id: string, json: string): string => `\n${json.length} ${id} ${json}\n`;
const userJson = (text: string): string => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const fieldsOf = (pid: number): string[] => {
  const s = readFileSync(`/proc/${pid}/stat`, "utf8");
  return s.slice(s.lastIndexOf(") ") + 2).split(" ");
};
const gone = (pid: number, start: string): boolean => startOf(pid) !== start;
// The fake tool (in its cwd): its env, args and pid into files, then each input line back as
// "got:<line>" on stdout. $1 picks a way: exit=N, term (TERM to itself), noint (ignores INT),
// stubborn (ignores TERM and reads nothing), kid (a child in its session), away (a child in a new session).
const FAKE_TOOL = `#!/bin/bash
cat /proc/$$/environ > tool.env
printf '%s\\0' "$@" > tool.args
case \${1-} in
  exit=*) echo "tool: bye" >&2; exit "\${1#exit=}" ;;
  term) kill -TERM $$ ;;
  noint) trap '' INT ;;
  kid) sleep 300 & echo $! > kid.pid.part; mv kid.pid.part kid.pid ;;
  away) /usr/bin/setsid -f /bin/sh -c 'echo $$ > kid.pid.part; mv kid.pid.part kid.pid; exec /bin/sleep 300'
    while [ ! -e kid.pid ]; do sleep 0.02; done ;;
esac
echo $$ > tool.pid.part; mv tool.pid.part tool.pid
if [ "\${1-}" = stubborn ]; then trap '' TERM; exec /bin/sleep 300; fi
while IFS= read -r l; do printf 'got:%s\\n' "$l"; done
echo "tool: end" >&2
`;

describe("choibot-agent-exec: headless sessions (caps and the h-verbs)", () => {
  let hd = "";
  let bin = "";
  beforeEach(() => {
    hd = join(homes, ".headless");
    mkdirSync(hd, { mode: 0o700 });
    chmodSync(hd, 0o700);
    bin = join(root, "hbin");
    mkdirSync(bin);
    writeFileSync(join(bin, "faketool"), FAKE_TOOL, { mode: 0o755 });
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `HEADLESS_DIR=${hd}`]);
  });
  const sd = (id: string, f = ""): string => join(hd, id, f);
  const cwdOf = (id: string): string => {
    const d = join(ws, id);
    mkdirSync(d, { recursive: true });
    return d;
  };
  type Started = { holder: number; hstart: string; tool: number; tstart: string; cwd: string; gen: string };
  // Starts the fake tool as session `id` and waits for its own pid file.
  async function spawned(id: string, args: string[] = [], o: { env?: Record<string, string>; helper?: string; cwd?: string } = {}): Promise<Started> {
    const cwd = o.cwd ?? cwdOf(id);
    const r = await run(["hspawn", id, cwd, "stream", "--", "faketool", ...args], { env: o.env, helper: o.helper });
    expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
    const [hp, hs] = readFileSync(sd(id, "holder"), "utf8").split(" ");
    const [tp, ts] = readFileSync(sd(id, "pid"), "utf8").split(" ");
    track(Number(hp));
    track(Number(tp));
    await waitFor(() => existsSync(join(cwd, "tool.pid")), 4000);
    return { holder: Number(hp), hstart: hs!, tool: Number(tp), tstart: ts!, cwd, gen: readFileSync(sd(id, "gen"), "utf8").trim() };
  }
  const alive = async (id: string): Promise<{ holder: boolean; tool: boolean; gen: string | null; exit: null | { code: number; signal: string | null; at: number } }> => {
    const r = await run(["halive", id]);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    return JSON.parse(r.stdout);
  };
  const send = (id: string, data: string): Promise<Run> => run(["hsend", id], { input: data });
  // hstream until `until` holds for its stdout (then the reader closes), or to its own end.
  function stream(args: string[], until?: (out: string) => boolean): Promise<{ out: string; code: number | null; ended: boolean }> {
    return new Promise((res, rej) => {
      const c = spawn(HELPER, ["hstream", ...args], { env: baseEnv() as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
      track(c.pid);
      let out = "";
      let done = false;
      const timer = setTimeout(() => { c.kill("SIGKILL"); rej(new Error(`hstream timeout: ${JSON.stringify(out.slice(0, 300))}`)); }, 8000);
      c.stdout.on("data", (d) => {
        out += d;
        if (!done && until?.(out)) { done = true; c.kill("SIGTERM"); }
      });
      c.on("close", (code) => { clearTimeout(timer); res({ out, code, ended: !done }); });
    });
  }
  const header = (out: string): { gen: string | null; size: number; from: number } => JSON.parse(out.slice(0, out.indexOf("\n")));
  const body = (out: string): string => out.slice(out.indexOf("\n") + 1);

  it("caps: hverbs=1 with the headless folder of the conf, the tools on AGENT_PATH; 0 with no folder or a bad one", async () => {
    expect(await run(["caps"])).toMatchObject({ code: 0, stdout: "hverbs=1 tools=\n", stderr: "" });
    for (const t of ["grok", "claude", "codex"]) writeFileSync(join(bin, t), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(join(bin, "codex"), 0o644); // not executable: not a tool
    expect((await run(["caps"])).stdout).toBe("hverbs=1 tools=claude,grok\n");
    chmodSync(hd, 0o755);
    expect((await run(["caps"])).stdout).toBe("hverbs=0 tools=claude,grok\n");
    chmodSync(hd, 0o700);
    const link = join(homes, ".hlink");
    symlinkSync(hd, link);
    for (const v of [link, "relative/dir", join(homes, "absent"), `${hd}/`]) {
      writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `HEADLESS_DIR=${v}`]);
      expect((await run(["caps"])).stdout, v).toBe("hverbs=0 tools=claude,grok\n");
    }
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
    expect((await run(["caps"])).stdout).toBe("hverbs=0 tools=claude,grok\n");
    // Second read N4: the claude of caps passes the check of the launch (claude_bin), or caps does
    // not name it: a link, a file that a group or every account can write, another owner.
    const real = join(bin, "claude");
    chmodSync(real, 0o775);
    expect((await run(["caps"])).stdout).toBe("hverbs=0 tools=grok\n");
    chmodSync(real, 0o755);
    const lbin = join(root, "caps-linkbin");
    mkdirSync(lbin);
    symlinkSync(real, join(lbin, "claude"));
    writeConf([`AGENT_PATH=${lbin}:${bin}:/usr/bin:/bin`]);
    expect((await run(["caps"])).stdout).toBe("hverbs=0 tools=grok\n");
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
    const copy = join(root, "agent-exec-caps-owner");
    const line = 'owner=$(stat -c %u -- "$CONF") || die "config: $CONF cannot be read"';
    writeFileSync(copy, readFileSync(HELPER, "utf8").replace(line, 'owner=$(( $(stat -c %u -- "$CONF") + 1 )) || die "config: $CONF cannot be read"'), { mode: 0o755 });
    expect(await run(["caps"], { helper: copy })).toMatchObject({ code: 0, stdout: "hverbs=0 tools=grok\n", stderr: "" });
    expect((await run(["caps"])).stdout).toBe("hverbs=0 tools=claude,grok\n");
    expect(await run(["caps", "x"])).toMatchObject({ code: 2, stderr: "choibot-agent-exec: usage: caps\n" });
    expect(await run(["caps"], { env: { OPENAI_API_KEY: "k" } })).toMatchObject({ code: 2, stderr: "choibot-agent-exec: caps: the key OPENAI_API_KEY in the environment of the call is refused\n" });
  });

  it("an access list on the headless folder or on a session folder (the mode bits stay 0700): caps says hverbs=0 and each h-verb refuses it", async () => {
    execFileSync("setfacl", ["-m", `u:${NOBODY}:---`, hd]);
    expect(statSync(hd).mode & 0o777).toBe(0o700);
    expect((await run(["caps"])).stdout).toBe("hverbs=0 tools=\n");
    const r = await run(["hspawn", "w1", cwdOf("w1"), "stream", "--", "faketool"]);
    expect([r.code, r.stderr]).toEqual([2, `choibot-agent-exec: hspawn: HEADLESS_DIR is not a 0700 folder of this account: ${hd}\n`]);
    expect(await run(["halive", "w1"])).toMatchObject({ code: 2, stderr: `choibot-agent-exec: halive: HEADLESS_DIR is not a 0700 folder of this account: ${hd}\n` });
    execFileSync("setfacl", ["-b", hd]);
    expect((await run(["caps"])).stdout).toBe("hverbs=1 tools=\n");
    mkdirSync(sd("w2"), { mode: 0o700 });
    execFileSync("setfacl", ["-m", `u:${NOBODY}:---`, sd("w2")]);
    expect(statSync(sd("w2")).mode & 0o777).toBe(0o700);
    for (const args of [["hspawn", "w2", cwdOf("w2"), "stream", "--", "faketool"], ["halive", "w2"], ["hkill", "w2"]]) {
      const x = await run(args);
      expect([args[0], x.code, x.stderr]).toEqual([args[0], 2, `choibot-agent-exec: ${args[0]}: the session folder is not a 0700 folder of this account: w2\n`]);
    }
    expect(existsSync(sd("w2", "holder"))).toBe(false);
  });

  it("a file of a session that turns into a link between the check and the open (a copy of the helper with a hook there): refused, the other file is not read", async () => {
    const gen = "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e";
    mkdirSync(sd("w1"), { mode: 0o700 });
    writeFileSync(sd("w1", "gen"), `${gen}\n`);
    expect(await alive("w1")).toEqual({ holder: false, tool: false, gen, exit: null });
    const open = '  exec {HFD}< "$f" || die "$VERB: cannot open $f"\n';
    const src = readFileSync(HELPER, "utf8");
    expect(src.split(open).length).toBe(2);
    const copy = join(root, "helper-swap");
    writeFileSync(copy, src.replace(open, `  if [[ $f == gen ]]; then ln -sfn -- ${ROOT_FILE} gen; fi\n${open}`), { mode: 0o755 });
    const r = await run(["halive", "w1"], { helper: copy });
    expect([r.code, r.stdout, r.stderr]).toEqual([2, "", "choibot-agent-exec: halive: gen changed while it was opened\n"]);
    expect(readlinkSync(sd("w1", "gen"))).toBe(ROOT_FILE);
  });

  it("hspawn starts the holder in a new session: the files and their modes, the holder file, the tool's env (TODO key fixed to 1), argv and cwd; no env file left", async () => {
    const s = await spawned("w1", ["a b", "--model", "x\ty"], { env: { ...SECRETS, CHOIBOT_AGENT_ID: "w1", LANG: "C.UTF-8", CLAUDE_CODE_ENABLE_TODO_TOOLS: "0" } });
    expect(readdirSync(sd("w1")).sort()).toEqual(["err.log", "gen", "holder", "in.fifo", "out.jsonl", "passed", "pid"]);
    expect(modeOf(sd("w1"))).toBe(0o700);
    for (const f of ["err.log", "gen", "holder", "out.jsonl", "passed", "pid", "in.fifo"]) expect(modeOf(sd("w1", f)), f).toBe(0o600);
    expect(lstatSync(sd("w1", "in.fifo")).isFIFO()).toBe(true);
    expect(s.gen).toMatch(UUID);
    const hf = readFileSync(sd("w1", "holder"), "utf8").trim().split(" ");
    expect(hf).toHaveLength(4);
    expect([hf[1], hf[2]]).toEqual([startOf(s.holder), BOOT_ID]);
    expect(hf[3]).toBe(readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"))!.slice(3));
    // The holder leads its own session; the tool is in it.
    expect([fieldsOf(s.holder)[2], fieldsOf(s.holder)[3]]).toEqual([String(s.holder), String(s.holder)]);
    expect(fieldsOf(s.tool)[3]).toBe(String(s.holder));
    expect(readFileSync(sd("w1", "pid"), "utf8")).toBe(`${s.tool} ${startOf(s.tool)} ${BOOT_ID}\n`);
    expect(parseEnviron(readFileSync(join(s.cwd, "tool.env"), "utf8"))).toEqual({
      HOME: ME.homedir, PATH: `${bin}:/usr/bin:/bin`, CHOIBOT_AGENT_ID: "w1", LANG: "C.UTF-8", TERM: "dumb", CLAUDE_CODE_ENABLE_TODO_TOOLS: "1",
    });
    expect(nulList(join(s.cwd, "tool.args"))).toEqual(["a b", "--model", "x\ty"]);
    expect(readlinkSync(`/proc/${s.tool}/cwd`)).toBe(s.cwd);
    expect(await alive("w1")).toEqual({ holder: true, tool: true, gen: s.gen, exit: null });
    // A second start on a live id: exit 4, and the files stay as they are.
    await send("w1", frameOf("m1", userJson("one")));
    await waitFor(() => readFileSync(sd("w1", "out.jsonl"), "utf8").includes("one"));
    const before = readFileSync(sd("w1", "out.jsonl"), "utf8");
    const r4 = await run(["hspawn", "w1", s.cwd, "stream", "--", "faketool"]);
    expect([r4.code, r4.stdout, r4.stderr]).toEqual([4, "", "choibot-agent-exec: hspawn: a holder runs for this id: w1\n"]);
    expect([readFileSync(sd("w1", "out.jsonl"), "utf8"), readFileSync(sd("w1", "gen"), "utf8").trim(), existsSync(sd("w1", "out.1.jsonl"))]).toEqual([before, s.gen, false]);
    expect(await alive("w1")).toEqual({ holder: true, tool: true, gen: s.gen, exit: null });
    // An absolute command path in an AGENT_PATH folder; a fake codex by its name.
    writeFileSync(join(bin, "codex"), FAKE_TOOL, { mode: 0o755 });
    const cwd = cwdOf("w2");
    expect(await run(["hspawn", "w2", cwd, "stream", "--", "codex", "exec", "--json"])).toMatchObject({ code: 0, stderr: "" });
    track(Number(readFileSync(sd("w2", "holder"), "utf8").split(" ")[0]));
    await waitFor(() => existsSync(join(cwd, "tool.pid")));
    track(Number(readFileSync(join(cwd, "tool.pid"), "utf8")));
    expect(nulList(join(cwd, "tool.args"))).toEqual(["exec", "--json"]);
    expect(readlinkSync(`/proc/${readFileSync(join(cwd, "tool.pid"), "utf8").trim()}/exe`)).toBe("/usr/bin/bash");
    const c3 = cwdOf("w3");
    expect(await run(["hspawn", "w3", c3, "stream", "--", join(bin, "faketool"), "x"])).toMatchObject({ code: 0, stderr: "" });
    track(Number(readFileSync(sd("w3", "holder"), "utf8").split(" ")[0]));
    await waitFor(() => existsSync(join(c3, "tool.pid")));
    track(Number(readFileSync(join(c3, "tool.pid"), "utf8")));
    for (const id of ["w1", "w2", "w3"]) expect(await run(["hkill", id])).toMatchObject({ code: 0, stdout: "", stderr: "" });
  }, 20_000);

  it("hspawn refusals: id, cwd, mode, --, the command, --bare, a control character, a key, the folder; none makes a session folder", async () => {
    const cwd = cwdOf("w1");
    const cases: Array<[string[], string, Record<string, string>?]> = [
      [["hspawn", "../x", cwd, "stream", "--", "faketool"], "agent id refused: ../x"],
      [["hspawn", "-x", cwd, "stream", "--", "faketool"], "agent id refused: -x"],
      [["hspawn", "w1", "/etc", "stream", "--", "faketool"], "cwd outside WORKTREE_ROOT, WORKSPACE_DIR and AGENT_HOME_ROOT: /etc"],
      [["hspawn", "w1", "rel", "stream", "--", "faketool"], "cwd must be an absolute path: rel"],
      [["hspawn", "w1", cwd, "pty", "--", "faketool"], "hspawn: mode refused: pty"],
      [["hspawn", "w1", cwd, "stream", "-x", "faketool"], "usage: hspawn <id> <cwd> stream -- <command> [args...]"],
      [["hspawn", "w1", cwd, "stream", "--"], "usage: hspawn <id> <cwd> stream -- <command> [args...]"],
      [["hspawn", "w1", cwd, "stream", "--", "sh"], "hspawn: the command is not on AGENT_PATH: sh"].map((x, i) => (i === 1 ? x : x)) as [string[], string],
      [["hspawn", "w1", cwd, "stream", "--", "-c"], "hspawn: the command starts with -: -c"],
      [["hspawn", "w1", cwd, "stream", "--", "hbin/faketool"], "hspawn: a command path must be absolute: hbin/faketool"],
      [["hspawn", "w1", cwd, "stream", "--", "/usr/sbin/nologin"], "hspawn: the command is not on AGENT_PATH: /usr/sbin/nologin"],
      [["hspawn", "w1", cwd, "stream", "--", `${bin}/../hbin/faketool`], `hspawn: the command is not on AGENT_PATH: ${bin}/../hbin/faketool`],
      [["hspawn", "w1", cwd, "stream", "--", "absent"], "hspawn: the command is not on AGENT_PATH: absent"],
      [["hspawn", "w1", cwd, "stream", "--", "faketool", "--bare"], "hspawn: argument refused: --bare"],
      [["hspawn", "w1", cwd, "stream", "--", "faketool", "a\u0007b"], "hspawn: argument holds a control character other than LF and TAB"],
      [["hspawn", "w1", cwd, "stream", "--", "faketool"], "hspawn: the key CLAUDE_CODE_OAUTH_TOKEN in the environment of the call is refused", { CLAUDE_CODE_OAUTH_TOKEN: "t" }],
    ];
    // "sh" is in /usr/bin (on AGENT_PATH): the case above wants a name that is not.
    cases[7] = [["hspawn", "w1", cwd, "stream", "--", "nosuchtool"], "hspawn: the command is not on AGENT_PATH: nosuchtool"];
    for (const [args, why, env] of cases) {
      const r = await run(args, { env });
      expect([r.code, r.stdout, r.stderr], args.join(" ")).toEqual([2, "", `choibot-agent-exec: ${why}\n`]);
    }
    expect(readdirSync(hd)).toEqual([]);
    // The folder: missing in the conf, not 0700, a link; the session folder: a link, a file.
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`]);
    expect((await run(["hspawn", "w1", cwd, "stream", "--", "faketool"])).stderr).toBe(`choibot-agent-exec: hspawn: config: HEADLESS_DIR missing in ${conf}\n`);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `HEADLESS_DIR=${hd}`]);
    chmodSync(hd, 0o750);
    expect((await run(["hspawn", "w1", cwd, "stream", "--", "faketool"])).stderr).toBe(`choibot-agent-exec: hspawn: HEADLESS_DIR is not a 0700 folder of this account: ${hd}\n`);
    chmodSync(hd, 0o700);
    const away = join(root, "away");
    mkdirSync(away, { mode: 0o700 });
    symlinkSync(away, sd("w1"));
    expect(await run(["hspawn", "w1", cwd, "stream", "--", "faketool"])).toMatchObject({ code: 2, stderr: "choibot-agent-exec: hspawn: the session folder is a link: w1\n" });
    for (const v of ["hstream w1 - 0", "halive w1", "hread w1 err", "hkill w1 purge"]) {
      expect(await run(v.split(" ")), v).toMatchObject({ code: 2, stderr: `choibot-agent-exec: ${v.split(" ")[0]}: the session folder is a link: w1\n` });
    }
    expect(await send("w1", frameOf("m1", userJson("x")))).toMatchObject({ code: 2, stderr: "choibot-agent-exec: hsend: the session folder is a link: w1\n" });
    expect([readdirSync(away), lstatSync(sd("w1")).isSymbolicLink()]).toEqual([[], true]);
    rmSync(sd("w1"));
    writeFileSync(sd("w1"), "");
    expect((await run(["hspawn", "w1", cwd, "stream", "--", "faketool"])).stderr).toBe("choibot-agent-exec: hspawn: the session folder is not a 0700 folder of this account: w1\n");
  });

  it("hsend: a frame reaches the tool (escaped accent and emoji pass); a raw byte, a NUL, a cut or second frame, a bad length or id are refused; no holder: exit 3", async () => {
    expect(await send("w1", frameOf("m0", userJson("x")))).toMatchObject({ code: 3, stderr: "choibot-agent-exec: hsend: no holder for this id: w1\n" });
    const s = await spawned("w1");
    const esc = '{"type":"user","message":{"role":"user","content":"caf\\u00e9 \\ud83d\\ude00"}}';
    expect(await send("w1", frameOf("m1", esc))).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(await send("w1", frameOf("m2", userJson("two")))).toMatchObject({ code: 0, stderr: "" });
    await waitFor(() => readFileSync(sd("w1", "out.jsonl"), "utf8").includes("two"));
    expect(readFileSync(sd("w1", "out.jsonl"), "utf8")).toBe(`\ngot:${esc}\ngot:${userJson("two")}\n`);
    expect(await run(["hread", "w1", "passed"])).toMatchObject({ code: 0, stdout: "m1\nm2\n", stderr: "" });
    const bad: Array<[string, string]> = [
      [frameOf("m3", '{"type":"user","c":"café"}'), "the frame holds a byte that is not printable ASCII or LF"],
      [`\n${11} m3 {"a":"\u0000"}\n`, "the frame holds a byte that is not printable ASCII or LF"],
      [frameOf("m3", '{"a":"\tb"}'), "the frame holds a byte that is not printable ASCII or LF"],
      [frameOf("m3", "{}").slice(1), "not a frame"],
      [frameOf("m3", "{}").slice(0, -1), "not a frame"],
      [frameOf("m3", "{}") + frameOf("m4", "{}").slice(1), "more than one frame"],
      ["\n3 m3 {}\n", "not a frame"],
      ["\n02 m3 {}\n", "not a frame"],
      ["\n2 m_3 {}\n", "not a frame"],
      [`\n2 ${"a".repeat(65)} {}\n`, "not a frame"],
      ["\n2 {}\n", "not a frame"],
      ["", "not a frame"],
      [`\n1048577 m3 ${"a".repeat(1048704)}\n`, "the frame is larger than 1048704 bytes"],
      [`\n1048577 m3 ${"a".repeat(1048577)}\n`, "not a frame"], // JSON longer than 1 MiB
    ];
    for (const [data, why] of bad) {
      const r = await send("w1", data);
      expect([r.code, r.stderr], JSON.stringify(data.slice(0, 40))).toEqual([2, `choibot-agent-exec: hsend: ${why}\n`]);
    }
    // The largest frame passes (1 MiB of JSON).
    const big = `{"type":"user","x":"${"b".repeat(1048576 - 22)}"}`;
    expect(big.length).toBe(1048576);
    const r = await send("w1", frameOf("m9", big));
    expect([r.code, r.stderr]).toEqual([0, ""]);
    await waitFor(() => statSync(sd("w1", "out.jsonl")).size > 1048576, 6000);
    expect(await run(["hsend", "w1", "x"])).toMatchObject({ code: 2, stderr: "choibot-agent-exec: usage: hsend <id>\n" });
    expect(await run(["hkill", "w1"])).toMatchObject({ code: 0 });
    expect(gone(s.tool, s.tstart) && gone(s.holder, s.hstart)).toBe(true);
    expect(await send("w1", frameOf("m5", userJson("late")))).toMatchObject({ code: 3, stderr: "choibot-agent-exec: hsend: no holder for this id: w1\n" });
  }, 30_000);

  it("hstream: the header, then the bytes from the offset; it follows while the tool lives and ends with it; gen.1 gives out.1.jsonl; a new start moves the files", async () => {
    expect(await run(["hstream", "w1", "-", "0"])).toMatchObject({ code: 0, stdout: '{"gen":null,"size":0,"from":0}\n', stderr: "" });
    const s = await spawned("w1");
    await send("w1", frameOf("m1", userJson("one")));
    const one = `\ngot:${userJson("one")}\n`;
    await waitFor(() => readFileSync(sd("w1", "out.jsonl"), "utf8") === one);
    // Live: it follows; a frame sent now comes out on the same stream.
    const live = stream(["w1", s.gen, "0"], (o) => o.includes("two"));
    await waitFor(() => existsSync(sd("w1", "out.jsonl")));
    await new Promise((r) => setTimeout(r, 300));
    await send("w1", frameOf("m2", userJson("two")));
    const a = await live;
    expect(header(a.out)).toEqual({ gen: s.gen, size: one.length, from: 0 });
    expect(body(a.out)).toBe(`${one}got:${userJson("two")}\n`);
    const size = statSync(sd("w1", "out.jsonl")).size;
    // From an offset with the current gen; "-", an unknown gen or an offset above the size: from 0.
    const at = (await stream(["w1", s.gen, String(one.length)], (o) => o.endsWith("two\"}}\n"))).out;
    expect([header(at), body(at)]).toEqual([{ gen: s.gen, size, from: one.length }, `got:${userJson("two")}\n`]);
    for (const [g, off] of [["-", "5"], ["00000000-0000-4000-8000-000000000000", "5"], [s.gen, String(size + 1)]]) {
      const o = (await stream(["w1", g!, off!], (x) => x.endsWith("two\"}}\n"))).out;
      expect(header(o), `${g} ${off}`).toEqual({ gen: s.gen, size, from: 0 });
    }
    // The tool ends: a stream ends by itself after the last byte.
    const end = stream(["w1", s.gen, "0"]);
    await new Promise((r) => setTimeout(r, 300));
    expect(await run(["hkill", "w1"])).toMatchObject({ code: 0 });
    const e = await end;
    expect([e.ended, e.code, body(e.out)]).toEqual([true, 0, readFileSync(sd("w1", "out.jsonl"), "utf8")]);
    // Ended: no follow.
    expect(await run(["hstream", "w1", s.gen, "1"])).toMatchObject({ code: 0, stdout: `{"gen":"${s.gen}","size":${size},"from":1}\n${readFileSync(sd("w1", "out.jsonl"), "utf8").slice(1)}` });
    // A new start: out.jsonl to out.1.jsonl, gen to gen.1, passed and exit go.
    writeFileSync(sd("w1", "exit"), "143\n");
    const old = readFileSync(sd("w1", "out.jsonl"), "utf8");
    const s2 = await spawned("w1");
    expect(s2.gen).not.toBe(s.gen);
    expect([readFileSync(sd("w1", "gen.1"), "utf8"), readFileSync(sd("w1", "out.1.jsonl"), "utf8")]).toEqual([`${s.gen}\n`, old]);
    expect([existsSync(sd("w1", "exit")), readFileSync(sd("w1", "passed"), "utf8")]).toEqual([false, ""]);
    const o1 = await run(["hstream", "w1", s.gen, "1"]);
    expect(o1).toMatchObject({ code: 0, stdout: `{"gen":"${s.gen}","size":${old.length},"from":1}\n${old.slice(1)}`, stderr: "" });
    for (const [g, off, why] of [["x", "0", "gen refused: x"], [s.gen.toUpperCase(), "0", `gen refused: ${s.gen.toUpperCase()}`], ["-", "-1", "offset refused: -1"], ["-", "01", "offset refused: 01"], ["-", "1e3", "offset refused: 1e3"]]) {
      expect(await run(["hstream", "w1", g!, off!]), `${g} ${off}`).toMatchObject({ code: 2, stdout: "", stderr: `choibot-agent-exec: hstream: ${why}\n` });
    }
    expect(await run(["hkill", "w1"])).toMatchObject({ code: 0 });
  }, 40_000);

  it("hstream frees the disk blocks below the offset in 64 MiB steps and keeps the LF before the offset", async () => {
    const s = await spawned("w1");
    expect(await run(["hkill", "w1"])).toMatchObject({ code: 0 });
    const f = sd("w1", "out.jsonl");
    const MiB = 1024 * 1024;
    const line = `${"x".repeat(1023)}\n`;
    const probe = join(root, "probe");
    writeFileSync(probe, Buffer.alloc(65536, 1));
    let punch = true;
    try { execFileSync("/usr/bin/fallocate", ["--punch-hole", "--offset", "0", "--length", "32768", probe], { stdio: "ignore" }); } catch { punch = false; }
    // An offset of exactly 64 MiB: the LF at 64 MiB - 1 stays, so nothing is freed.
    writeFileSync(f, line.repeat(65 * 1024 + 1)); // 65 MiB + 1 KiB of whole lines
    const size = statSync(f).size;
    const r0 = await run(["hstream", "w1", s.gen, String(64 * MiB)]);
    expect([r0.code, r0.stderr, header(r0.stdout), body(r0.stdout).length]).toEqual([0, "", { gen: s.gen, size, from: 64 * MiB }, MiB + 1024]);
    expect(readFileSync(f).equals(Buffer.from(line.repeat(65 * 1024 + 1)))).toBe(true);
    // One line further: the first 64 MiB are freed (read back as zero bytes), the size stays.
    const off = 64 * MiB + 1024;
    const r = await run(["hstream", "w1", s.gen, String(off)]);
    expect([r.code, r.stderr, header(r.stdout), body(r.stdout)]).toEqual([0, "", { gen: s.gen, size, from: off }, line.repeat(1024)]);
    const buf = readFileSync(f);
    expect([buf.length, buf[off - 1], buf[64 * MiB]]).toEqual([size, 10, 120]);
    if (punch) expect([buf[0], buf[64 * MiB - 1], buf.subarray(0, 64 * MiB).every((x) => x === 0)]).toEqual([0, 0, true]);
  }, 30_000);

  it("hkill: TERM to the holder's session (a child of the tool too), KILL after 5 s for one that ignores TERM; nothing runs: exit 0; int: SIGINT first", async () => {
    expect(await run(["hkill", "w0"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    const s = await spawned("w1", ["kid"]);
    const kid = Number(readFileSync(join(s.cwd, "kid.pid"), "utf8"));
    const kstart = startOf(kid);
    track(kid);
    expect(fieldsOf(kid)[3]).toBe(String(s.holder));
    const k = await run(["hkill", "w1"]);
    expect([k.code, k.stdout, k.stderr]).toEqual([0, "", ""]);
    expect([gone(s.tool, s.tstart), gone(s.holder, s.hstart), gone(kid, kstart)]).toEqual([true, true, true]);
    expect(k.ms).toBeLessThan(4000);
    // The sweep sends TERM in no fixed order: when the tool ends first, the holder writes its
    // TERM exit before its own TERM comes (the console reads it with its own "killed" mark).
    const a1 = await alive("w1");
    expect([a1.holder, a1.tool, a1.gen]).toEqual([false, false, s.gen]);
    expect([null, "143 TERM"]).toContain(a1.exit === null ? null : `${a1.exit.code} ${a1.exit.signal}`);
    const st = await spawned("w2", ["stubborn"]);
    const k2 = await run(["hkill", "w2"]);
    expect([k2.code, gone(st.tool, st.tstart), gone(st.holder, st.hstart)]).toEqual([0, true, true]);
    expect(k2.ms).toBeGreaterThanOrEqual(4900);
    // int: a tool that takes SIGINT ends with 130; the holder writes it.
    writeFileSync(join(bin, "nodetool"), `#!${process.execPath}\nprocess.on("SIGINT", () => process.exit(130));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const c = cwdOf("w3");
    expect(await run(["hspawn", "w3", c, "stream", "--", "nodetool"])).toMatchObject({ code: 0, stderr: "" });
    const [hp, hs] = readFileSync(sd("w3", "holder"), "utf8").split(" ");
    const [tp, ts] = readFileSync(sd("w3", "pid"), "utf8").split(" ");
    track(Number(hp));
    track(Number(tp));
    await new Promise((r) => setTimeout(r, 500));
    const t0 = Date.now();
    const k3 = await run(["hkill", "w3", "int"]);
    expect([k3.code, k3.stderr, gone(Number(tp), ts!), gone(Number(hp), hs!)]).toEqual([0, "", true, true]);
    const a = await alive("w3");
    expect([a.holder, a.tool, a.exit?.code, a.exit?.signal]).toEqual([false, false, 130, "INT"]);
    expect(a.exit!.at).toBeGreaterThanOrEqual(t0 - 1000);
    expect(a.exit!.at).toBeLessThanOrEqual(Date.now() + 1000);
    expect(await run(["hread", "w3", "exit"])).toMatchObject({ code: 0, stdout: "130\n" });
    // A tool that ignores SIGINT: after 10 s, hkill goes on as with no word.
    const sb = await spawned("w4", ["noint"]);
    const k4 = await run(["hkill", "w4", "int"]);
    expect([k4.code, gone(sb.tool, sb.tstart), gone(sb.holder, sb.hstart)]).toEqual([0, true, true]);
    expect(k4.ms).toBeGreaterThanOrEqual(9900);
    expect(await run(["hkill", "w4", "now"])).toMatchObject({ code: 2, stderr: "choibot-agent-exec: usage: hkill <id> [int|purge]\n" });
  }, 40_000);

  it("hkill sweeps the scope of the id (a process in a new session), never a cgroup of another name", async () => {
    const id = `hk${randomBytes(4).toString("hex")}`;
    const cwd = cwdOf(id);
    const r = await new Promise<number | null>((res) => {
      const c = spawn("/usr/bin/systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=agent-headless-${id}`, "--",
        HELPER, "hspawn", id, cwd, "stream", "--", "faketool", "away"], { env: { ...process.env, ...baseEnv() } as NodeJS.ProcessEnv, stdio: "ignore" });
      c.on("close", (code) => res(code));
    });
    expect(r).toBe(0);
    const hf = readFileSync(sd(id, "holder"), "utf8").trim().split(" ");
    track(Number(hf[0]));
    expect(hf[3]).toMatch(new RegExp(`/agent-headless-${id}\\.scope$`));
    await waitFor(() => existsSync(join(cwd, "kid.pid")));
    const kid = Number(readFileSync(join(cwd, "kid.pid"), "utf8"));
    const kstart = startOf(kid);
    track(kid);
    expect(fieldsOf(kid)[3]).not.toBe(hf[0]);
    expect(await run(["hkill", id])).toMatchObject({ code: 0, stderr: "" });
    expect(gone(kid, kstart)).toBe(true);
    // In the test's own cgroup (not a scope of this id): the process in a new session stays.
    const s = await spawned("w2", ["away"]);
    const kid2 = Number(readFileSync(join(s.cwd, "kid.pid"), "utf8"));
    const k2start = startOf(kid2);
    track(kid2);
    expect(await run(["hkill", "w2"])).toMatchObject({ code: 0, stderr: "" });
    expect([gone(s.tool, s.tstart), gone(kid2, k2start)]).toEqual([true, false]);
  }, 30_000);

  it("hkill purge: the session folder goes (links in it go, never their targets); a missing folder: exit 0", async () => {
    const s = await spawned("w1");
    const keep = join(root, "keep");
    mkdirSync(join(keep, "in"), { recursive: true });
    writeFileSync(join(keep, "in", "f"), "x");
    symlinkSync(keep, sd("w1", "lnk"));
    mkdirSync(join(sd("w1"), "sub", "deep"), { recursive: true });
    writeFileSync(join(sd("w1"), "sub", "deep", "f"), "x");
    expect(await run(["hkill", "w1", "purge"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect([existsSync(sd("w1")), readFileSync(join(keep, "in", "f"), "utf8"), gone(s.tool, s.tstart)]).toEqual([false, "x", true]);
    expect(await run(["hkill", "w1", "purge"])).toMatchObject({ code: 0, stderr: "" });
  }, 20_000);

  it("halive and hread: the exit code with its signal and time; a pid or holder file of another start, boot or form is not live; hread's windows", async () => {
    const s = await spawned("w1", ["exit=3"]).catch(() => undefined);
    void s;
    await waitFor(() => existsSync(sd("w1", "exit")));
    const a = await alive("w1");
    expect([a.holder, a.tool, a.exit?.code, a.exit?.signal]).toEqual([false, false, 3, null]);
    expect(a.exit!.at).toBe(Math.floor(statSync(sd("w1", "exit")).mtimeMs));
    expect(await run(["hread", "w1", "err"])).toMatchObject({ code: 0, stdout: "tool: bye\n", stderr: "" });
    expect(await run(["hread", "w1", "exit"])).toMatchObject({ code: 0, stdout: "3\n" });
    const cwd = cwdOf("w2");
    expect(await run(["hspawn", "w2", cwd, "stream", "--", "faketool", "term"])).toMatchObject({ code: 0 });
    await waitFor(() => existsSync(sd("w2", "exit")));
    expect((await alive("w2")).exit).toMatchObject({ code: 143, signal: "TERM" });
    // Live checks: another start time, another boot, a pid of another account, a bad form.
    const t = await spawned("w3");
    const pidLine = readFileSync(sd("w3", "pid"), "utf8");
    for (const bad of [`${t.tool} 1 ${BOOT_ID}\n`, `${t.tool} ${t.tstart} 00000000-0000-0000-0000-000000000000\n`, `1 ${startOf(1) || "1"} ${BOOT_ID}\n`, `${t.tool}\n`, "x y z\n", ""]) {
      writeFileSync(sd("w3", "pid"), bad);
      expect((await alive("w3")).tool, bad).toBe(false);
    }
    writeFileSync(sd("w3", "pid"), pidLine);
    expect(await alive("w3")).toMatchObject({ holder: true, tool: true });
    for (const bad of ["x\n", "999 1 2 3\n", "1.5\n", "-1\n", "1000\n"]) {
      writeFileSync(sd("w3", "exit"), bad);
      expect((await alive("w3")).exit, bad).toBe(null);
    }
    rmSync(sd("w3", "exit"));
    writeFileSync(sd("w3", "gen"), "not-a-uuid\n");
    expect((await alive("w3")).gen).toBe(null);
    expect(await alive("w9")).toEqual({ holder: false, tool: false, gen: null, exit: null });
    // hread: passed whole up to 1 MiB, else the last 1 MiB from a line start; err the last 64 KiB.
    const ids = Array.from({ length: 20000 }, (_, i) => `id-${String(i).padStart(60, "0")}\n`).join(""); // 1.28 MB
    writeFileSync(sd("w3", "passed"), ids);
    const p = (await run(["hread", "w3", "passed"])).stdout;
    expect(p.length).toBeLessThanOrEqual(1048576);
    expect(ids.endsWith(p) && ids[ids.length - p.length - 1] === "\n" && p.length > 1048576 - 64).toBe(true);
    writeFileSync(sd("w3", "passed"), "a\nb\n");
    expect((await run(["hread", "w3", "passed"])).stdout).toBe("a\nb\n");
    writeFileSync(sd("w3", "err.log"), `${"e".repeat(70000)}END`);
    const e = (await run(["hread", "w3", "err"])).stdout;
    expect([e.length, e.endsWith("END")]).toEqual([65536, true]);
    writeFileSync(sd("w3", "exit"), `${"9".repeat(100)}\n2\n`);
    expect((await run(["hread", "w3", "exit"])).stdout).toBe("9".repeat(64));
    rmSync(sd("w3", "exit"));
    expect(await run(["hread", "w3", "exit"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(await run(["hread", "w9", "err"])).toMatchObject({ code: 0, stdout: "", stderr: "" });
    symlinkSync(join(root, "agent-exec.conf"), sd("w3", "exit"));
    expect(await run(["hread", "w3", "exit"])).toMatchObject({ code: 2, stdout: "", stderr: "choibot-agent-exec: hread: exit is a link\n" });
    expect(await run(["hread", "w3", "pid"])).toMatchObject({ code: 2, stderr: "choibot-agent-exec: hread: name refused: pid\n" });
    expect(await run(["hkill", "w3"])).toMatchObject({ code: 0 });
  }, 30_000);

  it("hspawn: a holder that writes no pid file in 10 s: exit 5 with the end of err.log, the holder group killed; one that ends at once: exit 5 at once", async () => {
    const mk = (name: string, body: string): string => {
      const f = join(root, name);
      writeFileSync(f, replaceBlock(readFileSync(HELPER, "utf8"), "HOLDER_SH", heredocBlock("HOLDER_SH", body)), { mode: 0o755 });
      return f;
    };
    const quick = mk("helper-quick", "echo 'holder: broke' >&2\nexit 70\n");
    const cwd = cwdOf("w1");
    const r = await run(["hspawn", "w1", cwd, "stream", "--", "faketool"], { helper: quick });
    expect([r.code, r.stderr]).toEqual([5, "choibot-agent-exec: hspawn: the holder wrote no pid file in 10 s: w1\nholder: broke\n"]);
    expect(r.ms).toBeLessThan(3000);
    expect(existsSync(sd("w1", "env"))).toBe(false);
    const slow = mk("helper-slow", `echo $$ > ${join(root, "slow.pid")}\nexec /bin/sleep 300\n`);
    const r2 = await run(["hspawn", "w2", cwdOf("w2"), "stream", "--", "faketool"], { helper: slow });
    expect([r2.code, r2.stderr]).toEqual([5, "choibot-agent-exec: hspawn: the holder wrote no pid file in 10 s: w2\n"]);
    expect(r2.ms).toBeGreaterThanOrEqual(9900);
    const sp = Number(readFileSync(join(root, "slow.pid"), "utf8"));
    await waitFor(() => startOf(sp) === "", 2000);
    expect(existsSync(sd("w2", "env"))).toBe(false);
  }, 30_000);

  // Second read N5: also a C1 control in its UTF-8 form (C2 80 to C2 9F; C2 9B is CSI), and a pair
  // that a drop joins (C2 C2 9B 9B). Other UTF-8 text (NBSP C2 A0, é, € with its byte 82) stays.
  it("hspawn: the end of err.log on stderr keeps text, tab and line end, and drops each other control byte (an escape sequence does not reach a log or a terminal)", async () => {
    const f = join(root, "helper-esc");
    const body = "printf 'holder: \\033[31mred\\033[0m\\ta\\033]0;title\\007b\\rc\\001\\177d\\302\\2330m\\302\\302\\233\\233e\\302\\200f\\302\\240g\\303\\251h\\342\\202\\254i\\n' >&2\nexit 70\n";
    writeFileSync(f, replaceBlock(readFileSync(HELPER, "utf8"), "HOLDER_SH", heredocBlock("HOLDER_SH", body)), { mode: 0o755 });
    const r = await run(["hspawn", "w1", cwdOf("w1"), "stream", "--", "faketool"], { helper: f });
    expect(readFileSync(sd("w1", "err.log"), "latin1")).toBe("holder: \x1b[31mred\x1b[0m\ta\x1b]0;title\x07b\rc\x01\x7fd\xc2\x9b0m\xc2\xc2\x9b\x9be\xc2\x80f\xc2\xa0g\xc3\xa9h\xe2\x82\xaci\n");
    expect([r.code, r.stderr]).toEqual([5, "choibot-agent-exec: hspawn: the holder wrote no pid file in 10 s: w1\nholder: [31mred[0m\ta]0;titlebcd0mef\u00a0g\u00e9h\u20aci\n"]);
  });

  it("hsend with a 1 s limit (a copy of the helper): a lock or a write that does not end gives exit 5 while the holder lives, exit 3 when the holder ended during the wait", async () => {
    const copy = join(root, "agent-exec-hsend-1s");
    writeFileSync(copy, readFileSync(HELPER, "utf8").replace(/^readonly HSEND_LIMIT=\d+$/m, "readonly HSEND_LIMIT=1"));
    chmodSync(copy, 0o755);
    // A session folder with a live holder of this account and a FIFO that nobody reads: the
    // open of dd blocks (as when the holder ends between the check and the open).
    const dir = sd("w9");
    mkdirSync(dir, { mode: 0o700 });
    execFileSync("mkfifo", ["-m", "600", join(dir, "in.fifo")]);
    const holder = (): number => {
      const c = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
      track(c.pid);
      writeFileSync(join(dir, "holder"), `${c.pid} ${startOf(c.pid!)} ${BOOT_ID} x\n`, { mode: 0o600 });
      return c.pid!;
    };
    // True when a process in the session folder runs a command line that starts with `head`.
    const runs = (head: string): boolean => readdirSync("/proc").some((n) => {
      if (!/^\d+$/.test(n)) return false;
      try { return readlinkSync(`/proc/${n}/cwd`) === dir && readFileSync(`/proc/${n}/cmdline`, "latin1").startsWith(head); } catch { return false; }
    });
    const ends = async (pid: number, head: string, p: Promise<Run>): Promise<Run> => {
      await waitFor(() => runs(head), 4000);
      process.kill(pid, "SIGKILL");
      await waitFor(() => startOf(pid) === "", 2000);
      return p;
    };
    const frame = frameOf("m1", userJson("x"));
    const late = "choibot-agent-exec: hsend: the write did not end in 1 s: w9\n";
    const gone3 = "choibot-agent-exec: hsend: no holder for this id: w9\n";
    let h = holder();
    expect(await run(["hsend", "w9"], { helper: copy, input: frame })).toMatchObject({ code: 5, stderr: late });
    expect(await ends(h, "dd\0", run(["hsend", "w9"], { helper: copy, input: frame }))).toMatchObject({ code: 3, stderr: gone3 });
    // The lock of the folder held by another call.
    h = holder();
    const lock = spawn("flock", ["-x", dir, "/bin/sleep", "30"], { stdio: "ignore" });
    track(lock.pid);
    await waitFor(() => { try { execFileSync("flock", ["-n", dir, "true"]); return false; } catch { return true; } }, 4000);
    expect(await run(["hsend", "w9"], { helper: copy, input: frame })).toMatchObject({ code: 5, stderr: "choibot-agent-exec: hsend: another write of this id did not end in 1 s: w9\n" });
    expect(await ends(h, "flock\0-w\0", run(["hsend", "w9"], { helper: copy, input: frame }))).toMatchObject({ code: 3, stderr: gone3 });
    lock.kill("SIGKILL");
  }, 30_000);

  it("a key in the env of the call is refused by each h-verb", async () => {
    for (const v of [["hspawn", "w1", ws, "stream", "--", "faketool"], ["hspawn-claude", "w1", ws, "-", "--"], ["hsend", "w1"], ["hstream", "w1", "-", "0"], ["hkill", "w1"], ["halive", "w1"], ["hread", "w1", "err"]]) {
      for (const k of KEY_NAMES) {
        const r = await run(v, { env: { [k]: "x" } });
        expect([r.code, r.stderr], `${v[0]} ${k}`).toEqual([2, `choibot-agent-exec: ${v[0]}: the key ${k} in the environment of the call is refused\n`]);
      }
    }
  }, 30_000);

  describe("hspawn-claude", () => {
    let t: TokenHome;
    let clone = "";
    beforeEach(() => {
      t = tokenHome();
      writeFileSync(join(bin, "claude"), `#!/bin/bash\nprintf '%s\\0' "$@" > "${t.h}/claude.args"\ncat /proc/$$/environ > "${t.h}/claude.env"\necho $$ > "${t.h}/claude.pid.part"; mv "${t.h}/claude.pid.part" "${t.h}/claude.pid"\nexec /bin/cat\n`, { mode: 0o755 });
      writeFileSync(join(bin, "node"), `#!/bin/sh\nprintf '%s\\0' "$@" > "${t.h}/node.args"\n`, { mode: 0o755 });
      clone = join(homes, "clones", "w1");
      mkdirSync(clone, { recursive: true });
    });
    const env = (): Record<string, string> => ({ ...SECRETS, CLAUDE_CONFIG_DIR: `${t.h}/.claude`, CHOIBOT_AGENT_ID: "w1", CLAUDE_CODE_ENABLE_TODO_TOOLS: "0" });
    const hc = (id: string, cwd: string, cl: string, args: string[], e = env()): Promise<Run> => run(["hspawn-claude", id, cwd, cl, "--", ...args], { helper: t.helper, env: e });

    it("starts claude with the stream flags on the token: argv, env (token only in claude's env, TODO key 1), the onboard step; a frame reaches it", async () => {
      putToken(t, `${t.mark}\n`);
      const args = ["--dangerously-skip-permissions", "--model", "opus", "--disallowedTools", "Bash,Edit", "--setting-sources", "user"];
      expect(await hc("w1", clone, clone, args)).toMatchObject({ code: 0, stdout: "", stderr: "" });
      await waitFor(() => existsSync(join(t.h, "claude.pid")));
      const pid = Number(readFileSync(join(t.h, "claude.pid"), "utf8"));
      const [hp] = readFileSync(sd("w1", "holder"), "utf8").split(" ");
      track(Number(hp));
      track(pid);
      expect(nulList(join(t.h, "claude.args"))).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages", ...args]);
      expect(nulList(join(t.h, "node.args"))).toEqual(["-e", ONBOARD_JS, "--", clone, ""]);
      expect(parseEnviron(readFileSync(join(t.h, "claude.env"), "utf8"))).toEqual({
        HOME: t.h, PATH: `${bin}:/usr/bin:/bin`, CHOIBOT_AGENT_ID: "w1", TERM: "dumb", CLAUDE_CONFIG_DIR: `${t.h}/.claude`, PWD: clone,
        XDG_RUNTIME_DIR: `${t.h}/.r`, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", CLAUDE_CODE_ENABLE_TODO_TOOLS: "1", CLAUDE_CODE_OAUTH_TOKEN: t.mark,
      });
      for (const d of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
        let cmd = "";
        let e = "";
        try { cmd = readFileSync(`/proc/${d}/cmdline`, "latin1"); e = readFileSync(`/proc/${d}/environ`, "latin1"); } catch { continue; }
        expect(cmd.includes(t.mark), `cmdline of ${d}`).toBe(false);
        expect(e.includes(t.mark), `environ of ${d}`).toBe(Number(d) === pid);
      }
      for (const f of readdirSync(sd("w1"))) {
        if (f !== "in.fifo") expect(readFileSync(sd("w1", f), "latin1").includes(t.mark), f).toBe(false);
      }
      expect(await send("w1", frameOf("m1", userJson("hi")))).toMatchObject({ code: 0 });
      await waitFor(() => readFileSync(sd("w1", "out.jsonl"), "utf8").includes('"hi"'));
      expect(await hc("w1", clone, clone, args)).toMatchObject({ code: 4, stdout: "", stderr: "choibot-agent-exec: hspawn-claude: a holder runs for this id: w1\n" });
      expect(await run(["hkill", "w1"], { helper: t.helper })).toMatchObject({ code: 0 });
    }, 20_000);

    it("refusals: --bare, a prompt, another --setting-sources, a clone outside; no sign-in: exit 78 and no folder change (78 a); a token line that cannot be read: hread exit 78 (78 b)", async () => {
      putToken(t, `${t.mark}\n`);
      const cases: Array<[string[], string]> = [
        [["--bare"], "hspawn-claude: argument refused: --bare"],
        [["the prompt"], "hspawn-claude: argument refused: the prompt"],
        [["--setting-sources", "project"], "hspawn-claude: setting sources other than user refused"],
        [["--input-format", "text"], "hspawn-claude: argument refused: --input-format"],
        [["-p"], "hspawn-claude: argument refused: -p"],
      ];
      for (const [args, why] of cases) {
        const r = await hc("w1", ws, "-", args);
        expect([r.code, r.stderr], args.join(" ")).toEqual([2, `choibot-agent-exec: ${why}\n`]);
      }
      expect(await run(["hspawn-claude", "w1", ws, "-", "x"], { helper: t.helper, env: env() })).toMatchObject({ code: 2, stderr: "choibot-agent-exec: usage: hspawn-claude <id> <cwd> <clone|-> -- <claude args...>\n" });
      expect(readdirSync(hd)).toEqual([]);
      // 78 (a): an earlier session's files stay as they are.
      mkdirSync(sd("w1"), { mode: 0o700 });
      writeFileSync(sd("w1", "out.jsonl"), "old\n");
      writeFileSync(sd("w1", "gen"), "11111111-1111-4111-8111-111111111111\n");
      rmSync(t.tok);
      const r = await hc("w1", ws, "-", []);
      expect([r.code, r.stderr]).toEqual([78, "choibot-agent-exec: no Claude sign-in for this account\n"]);
      expect(readdirSync(sd("w1")).sort()).toEqual(["gen", "out.jsonl"]);
      expect(readFileSync(sd("w1", "out.jsonl"), "utf8")).toBe("old\n");
      // 78 (b): the file is there (not empty) but holds no token line.
      putToken(t, "\n");
      expect(await hc("w1", ws, "-", [])).toMatchObject({ code: 0, stderr: "" });
      track(Number(readFileSync(sd("w1", "holder"), "utf8").split(" ")[0]));
      await waitFor(() => existsSync(sd("w1", "exit")));
      expect(await run(["hread", "w1", "exit"], { helper: t.helper })).toMatchObject({ code: 0, stdout: "78\n" });
      expect((await run(["halive", "w1"], { helper: t.helper })).stdout).toMatch(/^\{"holder":false,"tool":false,"gen":"[0-9a-f-]{36}","exit":\{"code":78,"signal":null,"at":\d+\}\}\n$/);
      expect((await run(["hread", "w1", "err"], { helper: t.helper })).stdout).toBe("the Claude sign-in of this account cannot be read\n");
      expect(existsSync(join(t.h, "claude.pid"))).toBe(false);
    }, 20_000);

    it("the core limit: claude has 1 byte; a launch that cannot have it is refused with no folder change; the launch shell's own refusal is in the error output", async () => {
      putToken(t, `${t.mark}\n`);
      writeFileSync(t.pattern, "|/x %p\n");
      const args = ["hspawn-claude", "w1", ws, "-", "--"];
      expect(await runHardZero(t.helper, args, { env: env() })).toMatchObject({ code: 2, stdout: "", stderr: `choibot-agent-exec: ${CORE_PROGRAM}\n` });
      expect([readdirSync(hd), existsSync(join(t.h, ".r"))]).toEqual([[], false]);
      expect(await runHardZero(shellOnly(t), args, { env: env() })).toMatchObject({ code: 0, stderr: "" });
      track(Number(readFileSync(sd("w1", "holder"), "utf8").split(" ")[0]));
      await waitFor(() => existsSync(sd("w1", "exit")));
      expect((await run(["hread", "w1", "exit"], { helper: t.helper })).stdout).toBe("2\n");
      expect((await run(["hread", "w1", "err"], { helper: t.helper })).stdout).toBe(`${CORE_PROGRAM}\n`);
      expect(existsSync(join(t.h, "claude.pid"))).toBe(false);
      if (HARD_ZERO) writeFileSync(t.pattern, "core\n");
      expect(await hc("w1", ws, "-", [])).toMatchObject({ code: 0, stderr: "" });
      await waitFor(() => existsSync(join(t.h, "claude.pid")));
      const pid = Number(readFileSync(join(t.h, "claude.pid"), "utf8"));
      track(Number(readFileSync(sd("w1", "holder"), "utf8").split(" ")[0]));
      track(pid);
      expect(coreLine(readFileSync(`/proc/${pid}/limits`, "utf8"))).toBe(HARD_ZERO ? "0 0" : "1 1");
      expect(await run(["hkill", "w1"], { helper: t.helper })).toMatchObject({ code: 0 });
    }, 20_000);

    it("as the persistent agents' account: CHIEF_HEADLESS_DIR; --setting-sources user added; hspawn refused", async () => {
      putToken(t, `${t.mark}\n`);
      const chd = join(homes, "chief", ".headless");
      const cwd = join(homes, "chief", "fleet-master", "agent");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(chd, { mode: 0o700 });
      const cdt = mkdtempSync(HCT);
      extraDirs.push(cdt);
      writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `HEADLESS_DIR=${hd}`, `CHIEF_HEADLESS_DIR=${chd}`, `CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${cdt}`, ...chiefKeys()]);
      expect(await run(["caps"], { helper: t.helper })).toMatchObject({ code: 0, stdout: "hverbs=1 tools=claude\n", stderr: "" });
      const r = await run(["hspawn", "w1", cwd, "stream", "--", "faketool"], { helper: t.helper });
      expect([r.code, r.stderr]).toEqual([2, "choibot-agent-exec: verb refused for the persistent agents' account: hspawn\n"]);
      expect(await hc("fleet-master", cwd, "-", ["--model", "opus"])).toMatchObject({ code: 0, stderr: "" });
      await waitFor(() => existsSync(join(t.h, "claude.pid")));
      track(Number(readFileSync(join(chd, "fleet-master", "holder"), "utf8").split(" ")[0]));
      track(Number(readFileSync(join(t.h, "claude.pid"), "utf8")));
      expect(nulList(join(t.h, "claude.args")).slice(7)).toEqual(["--model", "opus", "--setting-sources", "user"]);
      // No home word from hspawn-claude, also in the agent folder of a home (claude -p asks no folder question).
      expect(nulList(join(t.h, "node.args"))).toEqual(["-e", ONBOARD_JS, "--", "", ""]);
      expect(readdirSync(hd)).toEqual([]);
      expect(await run(["halive", "fleet-master"], { helper: t.helper })).toMatchObject({ code: 0, stdout: expect.stringMatching(/^\{"holder":true,"tool":true,/) });
      expect(await run(["hkill", "fleet-master", "purge"], { helper: t.helper })).toMatchObject({ code: 0, stderr: "" });
      expect(readdirSync(chd)).toEqual([]);
      // Without CHIEF_HEADLESS_DIR: hverbs=0 (HEADLESS_DIR is the workers' folder).
      writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `HEADLESS_DIR=${hd}`, `CHIEF_UID=${ME.uid}`, `CHIEF_DTACH_DIR=${cdt}`, ...chiefKeys()]);
      expect((await run(["caps"], { helper: t.helper })).stdout).toBe("hverbs=0 tools=claude\n");
    }, 20_000);
  });
});

describe("deploy/choibot-agent-exec: the embedded copies (scripts/embed-helper.ts)", () => {
  it("ONBOARD_JS between its marks is the text of claude-trust.ts (after a change there, run the embed script)", () => {
    const src = readFileSync(HELPER, "utf8");
    expect(replaceBlock(src, "ONBOARD_JS", heredocBlock("ONBOARD_JS", ONBOARD_JS))).toBe(src);
    const block = src.slice(src.indexOf("# BEGIN ONBOARD_JS\n"), src.indexOf("# END ONBOARD_JS\n"));
    const out = execFileSync("/bin/bash", ["-c", `${block}\nprintf '%s' "$ONBOARD_JS"`], { encoding: "utf8" });
    expect(out).toBe(ONBOARD_JS);
  });

  it("HOLDER_SH between its marks is the text of server/agents/headless/holder.sh (after a change there, run the embed script)", () => {
    const src = readFileSync(HELPER, "utf8");
    const holder = readFileSync(HOLDER_SRC, "utf8");
    expect(replaceBlock(src, "HOLDER_SH", heredocBlock("HOLDER_SH", holder))).toBe(src);
    const block = src.slice(src.indexOf("# BEGIN HOLDER_SH\n"), src.indexOf("# END HOLDER_SH\n"));
    const out = execFileSync("/bin/bash", ["-c", `${block}\nprintf '%s' "$HOLDER_SH"`], { encoding: "utf8" });
    expect(out).toBe(holder);
  });

  it("each copy loads only in the functions that use it, before the use (a load at the top cost each call of the helper about 8 ms)", () => {
    const src = readFileSync(HELPER, "utf8");
    expect(src).toMatch(/^load_onboard_js\(\) \{\n# BEGIN ONBOARD_JS\n/m);
    expect(src).toMatch(/\n# END ONBOARD_JS\n {2}readonly ONBOARD_JS\n\}\n/);
    expect(src).toMatch(/^load_holder_sh\(\) \{\n# BEGIN HOLDER_SH\n/m);
    expect(src).toMatch(/\n# END HOLDER_SH\n {2}readonly HOLDER_SH\n\}\n/);
    const body = (fn: string): string => {
      const i = src.indexOf(`\n${fn}() {\n`);
      expect(i, fn).toBeGreaterThan(0);
      return src.slice(i, src.indexOf("\n}\n", i));
    };
    for (const [fn, load, use] of [
      ["cmd_spawn_claude", "load_onboard_js", '"$ONBOARD_JS"'],
      ["cmd_hspawn_claude", "load_onboard_js", '"$ONBOARD_JS"'],
      ["h_launch", "load_holder_sh", '"$HOLDER_SH"'],
    ]) {
      const b = body(fn);
      expect(b.indexOf(`\n  ${load}\n`), fn).toBeGreaterThan(0);
      expect(b.indexOf(`\n  ${load}\n`), fn).toBeLessThan(b.indexOf(use));
    }
    // No other use of the two texts.
    expect(src.split("\n").filter((l) => !l.trimStart().startsWith("#") && /"\$(ONBOARD_JS|HOLDER_SH)"/.test(l))).toHaveLength(3);
  });

  it("heredocBlock refuses a text with no final LF, a NUL or its own end line; replaceBlock wants exactly one begin mark and an end mark", () => {
    expect(() => heredocBlock("X", "a")).toThrow(/newline/);
    expect(() => heredocBlock("X", "a\0\n")).toThrow(/NUL/);
    expect(() => heredocBlock("X", "a\nX_END\nb\n")).toThrow(/X_END/);
    expect(heredocBlock("X", "a\n")).toBe("IFS= read -r -d '' X <<'X_END' || :\na\nX_END\n");
    expect(() => replaceBlock("x", "X", "")).toThrow(/begin mark/);
    expect(() => replaceBlock("# BEGIN X\n# BEGIN X\n# END X\n", "X", "")).toThrow(/begin mark/);
    expect(() => replaceBlock("# BEGIN X\n", "X", "")).toThrow(/end mark/);
    expect(replaceBlock("a\n# BEGIN X\nold\n# END X\nb\n", "X", "new\n")).toBe("a\n# BEGIN X\nnew\n# END X\nb\n");
  });
});

// w139: each account can read /proc/<pid>/cmdline, so a start with a pass key or TOKEN_ENV in its
// list gives the env through the environment only (env_exec; the holder for hspawn).
const PASS_LISTS = /\b(AGENT_ENV|LAUNCH_ENV|RUN_ENV_KEEP|ENV_KEEP|TOKEN_ENV|H_ENV|agent_env|claude_launch_env|token_env|h_env)\b/;
// The functions with such a list, and their lines with an array after `env -i`.
function passStarts(text: string): { fns: string[]; bad: string[] } {
  const fns: string[] = [];
  const bad: string[] = [];
  for (const [, name, body] of text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\(\) \{\n([\s\S]*?)^\}$/gm)) {
    if (!PASS_LISTS.test(body!)) continue;
    fns.push(name!);
    for (const line of body!.split("\n")) {
      if (line.trim().startsWith("#")) continue;
      if (/\benv -i\b/.test(line) && /\$\{[A-Za-z_][A-Za-z0-9_]*\[@\]\}/.test(line)) bad.push(`${name}: ${line.trim()}`);
    }
  }
  return { fns, bad };
}
const holderBlock = (text: string): string => text.slice(text.indexOf("# BEGIN HOLDER_SH\n"), text.indexOf("# END HOLDER_SH\n"));
// The holder start now, and before (the env file on env's argv).
const HOLDER_NOW = ((): string => {
  const h = readFileSync(HOLDER_SRC, "utf8");
  const a = h.indexOf('(umask "$um" || exit\n');
  const end = 'exec env -- "${words[@]}" "$@")';
  return h.slice(a, h.indexOf(end, a) + end.length);
})();
const HOLDER_OLD = '(umask "$um" && exec env -i -- "${envs[@]}" "$@")';
// A helper copy with the starts as before w139.
function oldStarts(from: string): string {
  if (existsSync(`${from}-old`)) return `${from}-old`;
  return helperCopy(from, `${from}-old`, [
    ["env_exec() {\n", 'env_exec() {\n  local -a w=()\n  while [[ $1 != -- ]]; do w+=("$1"); shift; done\n  shift\n  exec /usr/bin/env -i -- "${w[@]}" "$@"\n}\nenv_exec_now() {\n'],
    [HOLDER_NOW, HOLDER_OLD],
  ]);
}
// A helper copy whose env, timeout and sh keep each argv in a file: env's argv lives only until
// env execs, so a read of /proc after the start cannot see it.
function recording(from: string): { helper: string; argvs: () => string[][] } {
  const dir = `${from}-rec.d`;
  mkdirSync(dir);
  for (const [name, real] of [["env", "/usr/bin/env"], ["timeout", "/usr/bin/timeout"], ["sh", "/bin/sh"]]) {
    writeFileSync(join(dir, name), `#!/bin/bash\nprintf '%s\\0' "$0" "$@" > "${dir}/argv.$$.$RANDOM"\nexec ${real} "$@"\n`, { mode: 0o755 });
  }
  const text = readFileSync(from, "utf8")
    .replaceAll("/usr/bin/env ", `${dir}/env `).replaceAll("/usr/bin/timeout ", `${dir}/timeout `)
    .replaceAll("/bin/sh -c ", `${dir}/sh -c `).replaceAll("exec env -", `exec ${dir}/env -`)
    .replaceAll(`${dir}/env -0`, "/usr/bin/env -0").replaceAll(`_=${dir}/env `, "_=/usr/bin/env "); // the env checks
  writeFileSync(`${from}-rec`, text, { mode: 0o755 });
  return {
    helper: `${from}-rec`,
    argvs: () => readdirSync(dir).filter((f) => f.startsWith("argv.")).map((f) => readFileSync(join(dir, f), "latin1").split("\0").slice(0, -1)),
  };
}
// The made-up program: its environ to <out>/env, the cmdlines up to pid 1 to <out>/up, then cat.
const PROBE = (out: string): string => `#!/bin/sh
o='${out}'
cat /proc/$$/environ > "$o/env.part"
p=$$
: > "$o/up.part"
while [ "$p" -gt 1 ]; do
  cat /proc/$p/cmdline >> "$o/up.part" 2>/dev/null
  printf '\\n' >> "$o/up.part"
  p=$(sed -n 's/^.*) [A-Za-z] \\([0-9][0-9]*\\) .*$/\\1/p' /proc/$p/stat 2>/dev/null)
  [ -n "$p" ] || break
done
mv "$o/up.part" "$o/up"
mv "$o/env.part" "$o/env"
exec cat
`;
// The cmdlines from pid up to pid 1.
function chainUp(pid: number): string[] {
  const out: string[] = [];
  for (let p = pid; p > 1;) {
    try { out.push(readFileSync(`/proc/${p}/cmdline`, "latin1")); } catch { break; }
    p = Number(fieldsOf(p)[1]);
  }
  return out;
}
const allArgvs = (): string[] => readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map((d) => {
  try { return readFileSync(`/proc/${d}/cmdline`, "latin1"); } catch { return ""; }
});

describe("choibot-agent-exec: no pass and no token on an argv (w139)", () => {
  const PASS = `pass-${randomBytes(12).toString("hex")}`;
  let t: TokenHome;
  let bin = "";
  let hd = "";
  let n = 0;
  beforeEach(() => {
    t = tokenHome();
    putToken(t, `${t.mark}\n`);
    bin = join(root, "pbin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), "#!/bin/sh\n", { mode: 0o755 });
    hd = join(homes, ".headless");
    mkdirSync(hd, { mode: 0o700 });
    chmodSync(hd, 0o700);
    writeConf([`AGENT_PATH=${bin}:/usr/bin:/bin`, `HEADLESS_DIR=${hd}`]);
  });
  const caller = (more: Record<string, string> = {}): Record<string, string> => ({
    ...SECRETS, CHOIBOT_AGENT_ID: "w1", CHOIBOT_AGENT_PASS: PASS, CHOIBOT_AGENT_PASS: `${PASS}-c`, PORT: "3999", LANG: "C.UTF-8", ...more,
  });
  const probe = (file: string): string => {
    const out = mkdtempSync(join(root, "probe-"));
    writeFileSync(file, PROBE(out), { mode: 0o755 });
    return out;
  };
  const ready = async (out: string): Promise<{ env: Record<string, string>; up: string[] }> => {
    await waitFor(() => existsSync(join(out, "env")), 8000);
    return { env: parseEnviron(readFileSync(join(out, "env"), "latin1")), up: readFileSync(join(out, "up"), "latin1").split("\n").filter(Boolean) };
  };
  // Each changed start with a given helper. The flag: its list keeps the pass keys.
  type Got = { env: Record<string, string>; up: string[]; end: () => Promise<void> };
  const claudeRun = (args: string[], input = ""): ((helper: string) => Promise<Got>) => async (helper) => {
    const out = probe(join(bin, "claude"));
    await run(args, { env: caller({ CLAUDE_CONFIG_DIR: `${t.h}/.claude` }), helper, input });
    const got = await ready(out);
    // claude-print's folder is new each time (mktemp).
    if (got.env.PWD?.startsWith("/tmp/choibot-print.")) got.env.PWD = got.env.PWD.replace(/\.[A-Za-z0-9]{6}$/, ".XXXXXX");
    return { ...got, end: async () => {} };
  };
  const STARTS: [string, boolean, (helper: string) => Promise<Got>][] = [
    ["spawn", true, async (helper) => {
      const out = probe(join(bin, "probe"));
      const a = ptyRun(["spawn", sock(`choibot-p${++n}.sock`), ws, "--", join(bin, "probe")], caller(), helper);
      return { ...await ready(out), end: async () => { a.p.kill(); } };
    }],
    ["attach", true, async (helper) => {
      const s = sock(`choibot-p${++n}.sock`);
      const a = ptyRun(["spawn", s, ws, "--", "/bin/cat"]);
      await waitFor(() => existsSync(s) && clientsOf(s).length === 1, 6000);
      const b = ptyRun(["attach", s], caller({ TERM: "xterm-256color" }), helper);
      await waitFor(() => clientsOf(s).length === 2, 6000);
      const env = parseEnviron(readFileSync(`/proc/${b.p.pid}/environ`, "latin1"));
      return { env, up: chainUp(b.p.pid), end: async () => { b.p.kill(); a.p.kill(); } };
    }],
    ["run", true, async (helper) => {
      const f = join(root, "scripts", `p${++n}.sh`);
      mkdirSync(join(root, "scripts"), { recursive: true });
      const out = probe(f);
      const r = await run(["run", f, ws], { env: caller(), helper });
      expect([r.code, r.stderr]).toEqual([0, ""]);
      return { ...await ready(out), end: async () => {} };
    }],
    ["claude-task", true, async (helper) => {
      const out = probe(join(bin, "claude"));
      const r = await run(["claude-task", ws, "5", "--", "-p", "x"], { env: caller({ CLAUDE_CONFIG_DIR: `${t.h}/.claude` }), helper });
      expect([r.code, r.stderr]).toEqual([0, ""]);
      return { ...await ready(out), end: async () => {} };
    }],
    ["claude-task --token", true, async (helper) => {
      const out = probe(join(bin, "claude"));
      const r = await run(["claude-task", "--token", ws, "5", "--", "-p", "x"], { env: caller({ CLAUDE_CONFIG_DIR: `${t.h}/.claude` }), helper });
      expect([r.code, r.stderr]).toEqual([0, ""]);
      return { ...await ready(out), end: async () => {} };
    }],
    ["spawn-claude", true, async (helper) => {
      const out = probe(join(bin, "claude"));
      const a = ptyRun(["spawn-claude", sock(`choibot-p${++n}.sock`), ws, "-", "--", "--", "hi there"], caller({ CLAUDE_CONFIG_DIR: `${t.h}/.claude` }), helper);
      return { ...await ready(out), end: async () => { a.p.kill(); } };
    }],
    ["hspawn", true, async (helper) => {
      const id = `p${++n}`;
      const out = probe(join(bin, "probe"));
      const r = await run(["hspawn", id, ws, "stream", "--", "probe"], { env: caller(), helper });
      expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
      track(Number(readFileSync(join(hd, id, "holder"), "utf8").split(" ")[0]));
      return { ...await ready(out), end: async () => { await run(["hkill", id]); } };
    }],
    ["hspawn-claude", true, async (helper) => {
      const id = `p${++n}`;
      const out = probe(join(bin, "claude"));
      const r = await run(["hspawn-claude", id, ws, "-", "--"], { env: caller({ CLAUDE_CONFIG_DIR: `${t.h}/.claude` }), helper });
      expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
      track(Number(readFileSync(join(hd, id, "holder"), "utf8").split(" ")[0]));
      return { ...await ready(out), end: async () => { await run(["hkill", id]); } };
    }],
    ["claude-auth --token status", false, claudeRun(["claude-auth", "--token", "status"])],
    ["claude-auth status", false, claudeRun(["claude-auth", "status"])],
    ["claude-auth logout", false, claudeRun(["claude-auth", "logout"])],
    ["claude-print --token", false, claudeRun(["claude-print", "--token", "haiku"], "the prompt\n")],
    ["claude-print", false, claudeRun(["claude-print", "haiku"], "the prompt\n")],
  ];

  it("the text: no start in a function with a pass list or TOKEN_ENV puts an array after `env -i`, and the holder has no `env -i` (the rule finds each old start)", () => {
    const now = passStarts(readFileSync(HELPER, "utf8"));
    expect(now.bad).toEqual([]);
    for (const fn of ["cmd_spawn", "cmd_attach", "cmd_run", "cmd_claude_auth", "cmd_claude_print", "cmd_claude_task", "cmd_spawn_claude", "cmd_hspawn", "cmd_hspawn_claude"]) {
      expect(now.fns, fn).toContain(fn);
    }
    expect(holderBlock(readFileSync(HELPER, "utf8"))).not.toMatch(/\benv -i\b/);
    expect(readFileSync(HOLDER_SRC, "utf8")).not.toMatch(/\benv -i\b/);
    // The rule finds each old start.
    const text = readFileSync(HELPER, "utf8");
    expect(text.split(HOLDER_NOW)).toHaveLength(2);
    const old = text.replaceAll('env_exec "${', '/usr/bin/env -i -- "${').replace(HOLDER_NOW, () => HOLDER_OLD);
    expect(passStarts(old).bad).toHaveLength(11);
    expect(holderBlock(old)).toMatch(/\benv -i\b/);
  });

  it.each(STARTS)("%s: the program gets the env of the old start, and no argv holds the pass or the token: not in its chain, not in env, timeout or sh, not in any process", async (_name, keeps, go) => {
    const old = await go(oldStarts(t.helper));
    await old.end();
    const now = await go(t.helper);
    expect(now.env).toEqual(old.env);
    expect(now.env.CHOIBOT_AGENT_PASS).toBe(keeps ? PASS : undefined);
    expect(now.env.CHOIBOT_AGENT_PASS).toBe(keeps ? `${PASS}-c` : undefined);
    expect(now.up.length).toBeGreaterThan(1);
    for (const c of now.up) expect(c.includes(PASS), c.replaceAll("\0", " ")).toBe(false);
    for (const c of allArgvs()) expect(c.includes(PASS) || c.includes(t.mark), c.replaceAll("\0", " ")).toBe(false);
    await now.end();
    const rec = recording(t.helper);
    const r = await go(rec.helper);
    await r.end();
    const argvs = rec.argvs();
    expect(argvs.some((a) => a[0]!.endsWith("/env")), JSON.stringify(argvs)).toBe(true);
    for (const a of argvs) expect(a.some((w) => w.includes(PASS) || w.includes(t.mark)), a.join(" ")).toBe(false);
    for (const c of r.up) expect(c.includes(PASS)).toBe(false);
    if (!keeps) return;
    const recOld = recording(oldStarts(t.helper));
    await (await go(recOld.helper)).end();
    expect(recOld.argvs().some((a) => a.some((w) => w.includes(PASS)))).toBe(true);
  }, 60_000);
});
