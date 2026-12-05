#!/usr/bin/env node
// scripts/path-test/terminal-end.mjs — the instance proofs of the fleet master, the Coordinator and
// the leads with no terminal: real console processes (scripts/chief-instance.sh), the fake claude,
// the fake helper and the fake Bot API of the repo. Nothing here runs a real Claude, and no instance
// reaches the live console or its data: each one has its own root /tmp/chief-te-<n|u>-<tag>, its
// own port and its own data dirs.
//
//   node scripts/path-test/terminal-end.mjs [--keep] [--shots <folder>] [--out <folder>] [--only <scene>]
//
// Instance N: strong protection with the one sign-in (the hosted product), made-up uids, the fake
// helper with its knob (fakes/agent-exec-onesignin + headless.conf, as onesignin.mjs instance N).
//   scene 1: the fleet master with no terminal (page, Telegram, a digest that waits for the end of
//            a turn, a ticket answer, a console restart, the usage-limit stop);
//   scene 4: the dead chat (the fake claude of the master ends with an error at once, two times).
// Instance U: basic protection (the local transport, a systemd user scope per agent) in a transient
// user unit choibot-scratch-<tag>.service (a dev server: the Settings press restarts this unit).
//   scene 2: the update (the 0 lines of an older release go; the agents move to no terminal);
//   scene 1, part "Continue": the limit ticket's Continue starts the master again (strong
//            protection has no buttons on that ticket);
//   scene 3: the way back (Settings, "Use terminals", the restart at an idle moment, "Turn on").
// `--only <1|2|3|4>`: the steps of one scene (and the set-up that it needs). `--shots`: the pictures
// (<screen>-desktop.png, <screen>-phone.png). `--keep`: the instances stay up at the end.
// Exit code 0: each step passed. 1: a step failed (the output folder stays). 2: no browser.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { Fail, REPO, Steps, findPlaywright, must, run, sleep } from "./lib/harness.mjs";
import { fakeTelegram } from "./lib/net.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const KEEP = args.includes("--keep");
const SHOTS = opt("--shots");
const ONLY = opt("--only");
if (ONLY !== undefined && !/^[1-4]$/.test(ONLY)) { console.error("--only takes 1, 2, 3 or 4"); process.exit(2); }
const want = (n) => ONLY === undefined || ONLY === String(n);
// The tag names the roots, the areas and the systemd units of this run (CHIEF_TEST_UNIT_TAG:
// [a-z0-9]{1,16}, never 8 hex only).
const TAG = `te${Date.now().toString(36)}${process.pid.toString(36)}`;
if (!/^[a-z0-9]{1,16}$/.test(TAG)) { console.error(`bad tag ${TAG}`); process.exit(2); }
const OUT = opt("--out") ?? `/tmp/choibot-terminal-end-${TAG}`;

const INST = join(REPO, "scripts/chief-instance.sh");
const FAKES = join(REPO, "scripts/path-test/fakes");
const HEADLESS_FAKES = join(REPO, "server/agents/testdata/headless");
const HOLDER = join(REPO, "server/agents/headless/holder.sh");
const STREAM_FAKE = join(HEADLESS_FAKES, "fake-stream-claude.mjs");
const UNIT_PREFIX = /^export const DEFAULT_UNIT_PREFIX = "([A-Za-z0-9_-]+)";$/m.exec(readFileSync(join(REPO, "server/agents/headless/local.ts"), "utf8"))?.[1];
if (!UNIT_PREFIX) { console.error("no DEFAULT_UNIT_PREFIX in server/agents/headless/local.ts"); process.exit(2); }
// The made-up token of the one sign-in (the fake helper keeps it; no file of the run prints it).
const MARK_TOKEN = `sk-ant-oat01-${"MARKER"}TOKEN${"0".repeat(70)}`;
const CODE = "fake-code-abcdef12#state";
const UID_AGENT = "4242", UID_CHIEF = "4243";
const LAUNCH_VERBS = new Set(["spawn", "spawn-claude", "hspawn", "hspawn-claude", "attach", "session-ensure"]);
const TERMINAL_VERBS = new Set(["spawn", "spawn-claude", "attach", "session-ensure"]);
const AVAILABLE_LINE = "[sign-in] one Claude sign-in for your lead and your helpers: available";
const ALL_ON_LINE = "[headless] on: new workers and leads, the fleet master and the Coordinator start headless";
const MASTER = "fleet-master", COORD = "coordinator";
// The fixed scope names of the persistent agents at the fake helper of strong protection.
const FIXED_SCOPES = [`${UNIT_PREFIX}${MASTER}.scope`, `${UNIT_PREFIX}${COORD}.scope`];
const TG_CHAT = "-1001234567890", TG_THREAD = "77", TG_USER_ID = "700700700";
const N_AREA = `ten${TAG}`.slice(0, 32), UA = `tua${TAG}`.slice(0, 32), UB = `tub${TAG}`.slice(0, 32);
const UNIT = `choibot-scratch-${TAG}.service`;
const RESTART_UNIT = `choibot-scratch-${TAG}-settings-restart`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ok = (r) => r.status >= 200 && r.status < 300;
const tail = (t, n = 30) => String(t ?? "").split("\n").slice(-n).join("\n");
const lead = (area) => `lead-${area}`;

// Wait for fn() to give a value that is not false/null/undefined. A Fail inside stops the wait.
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v !== false && v !== null && v !== undefined) return v;
    } catch (e) {
      if (e instanceof Fail) throw e;
      last = e;
    }
    if (Date.now() > end) throw new Fail(`no ${what} within ${Math.round(ms / 1000)} s${last ? ` (last error: ${last.message ?? last})` : ""}`);
    await sleep(250);
  }
}
// fn() stays true for the whole time (a check that nothing happens yet).
async function holds(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    must(await fn(), what);
    await sleep(500);
  }
}

// This process and its callers: never a target of a kill of the cleanup.
const ANCESTORS = (() => {
  const s = new Set();
  let p = process.pid;
  for (let i = 0; i < 64 && p > 1; i++) {
    s.add(p);
    try { const t = readFileSync(`/proc/${p}/stat`, "utf8"); p = Number(t.slice(t.lastIndexOf(") ") + 2).split(" ")[1]); } catch { break; }
  }
  return s;
})();
// The pids of the processes of this user whose env or argv holds `needle` (a root of this run).
function pidsWith(needle) {
  const out = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || ANCESTORS.has(Number(d))) continue;
    try {
      if (readFileSync(`/proc/${d}/environ`).includes(needle) || readFileSync(`/proc/${d}/cmdline`).includes(needle)) out.push(Number(d));
    } catch { /* gone, or not ours */ }
  }
  return out;
}
const pidsWithEnv = (needle) => pidsWith(needle);

function startOf(pid) {
  try {
    const t = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = t.slice(t.lastIndexOf(") ") + 2).split(" ");
    return f[0] === "Z" ? null : f[19];
  } catch { return null; }
}
function procIn(dir, name) {
  let t;
  try { t = readFileSync(join(dir, name), "utf8"); } catch { return null; }
  const [pid, start] = t.trim().split(" ");
  const n = Number(pid);
  return Number.isInteger(n) && n > 1 && start ? { pid: n, start } : null;
}
const lives = (p) => p !== null && startOf(p.pid) === p.start;
const read = (f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
const isActive = async (unit) => (await run("systemctl", ["--user", "is-active", unit])).out.trim().split("\n")[0] === "active";
// A scope whose processes are all of this run (their argv or env hold one of `needles`). An empty or
// unknown scope is not of this run.
async function scopeOfRun(unit, needles) {
  const cg = (await run("systemctl", ["--user", "show", "-p", "ControlGroup", "--value", unit])).out.trim().split("\n")[0];
  if (!cg.startsWith("/")) return false;
  const procs = read(`/sys/fs/cgroup${cg}/cgroup.procs`).split("\n").filter(Boolean);
  return procs.length > 0 && procs.every((p) => {
    const t = read(`/proc/${p}/cmdline`) + read(`/proc/${p}/environ`);
    return t === "" || needles.some((n) => t.includes(n));
  });
}

// A copy of the fakes for instance N: its own state folder (FAKE_STATE = <copy>/state).
function fakesCopy(name, helper) {
  const F = join(OUT, name);
  mkdirSync(join(F, "state"), { recursive: true, mode: 0o700 });
  for (const f of ["agent-sudo", helper, "node-onesignin", "onesignin-preload.mjs", "root-claude"]) {
    copyFileSync(join(FAKES, f), join(F, f));
    chmodSync(join(F, f), f.endsWith(".mjs") ? 0o644 : 0o755);
  }
  return F;
}

// What the usage read of a login answers (server/usage.ts): 10 % of the session used.
function fakeUsage() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ limits: [{ kind: "session", percent: 10, severity: "normal", resets_at: new Date(Date.now() + 3 * 3600_000).toISOString() }] }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ api: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) })));
}

// ---------------------------------------------------------------------------- the instances

class Inst {
  constructor(name) {
    this.name = name;
    this.R = `/tmp/chief-te-${name}-${TAG}`;
    this.port = 0;
    this.user = null;
    this.isUp = false;
    this.mark = 0;
  }
  async script(verb) {
    const r = await run(INST, [verb, this.R], { env: this.env(), cwd: REPO, timeoutMs: 300_000 });
    must(r.code === 0, `chief-instance.sh ${verb}: exit ${r.code}\n${tail(r.out)}`);
    return r.out;
  }
  envGet(key) {
    const line = read(`${this.R}/instance.env`).split("\n").find((l) => l.startsWith(`${key}=`));
    return line ? line.slice(key.length + 1) : "";
  }
  async up() {
    must(!existsSync(this.R), `${this.R} exists`);
    const out = await this.script("up");
    this.isUp = true;
    this.port = Number(out.split("\n").filter((l) => /^\d+$/.test(l.trim())).pop());
    must(this.port > 0, `up: no port in its output\n${tail(out)}`);
    must(this.port !== 3100, "up gave port 3100 (the live console)");
  }
  log() { return read(`${this.R}/log/server.log`); }
  // The log since the last mark (a unit appends to its log file at each start).
  logSince() { return this.log().slice(this.mark); }
  markLog() { this.mark = this.log().length; }
  async api(method, path, body, who = "user") {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (who === "user") { must(this.user, "no paired device"); headers["x-choibot-user"] = this.user; }
    else if (who && who.agent) { headers["x-choibot-agent"] = who.agent; headers["x-choibot-agent-token"] = who.token; }
    const r = await fetch(`http://127.0.0.1:${this.port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, json };
  }
  async pair() {
    const cmd = 'env $(grep -E "^(CHIEF_ENABLED|CHIEF_USER_AUTH|CHIEF_CONSOLE_URL|CHIEF_DATA_DIR)=" $R/instance.env) $H pair';
    const r = await run(INST, ["run", this.R, "--human", "--", cmd], { env: this.env(), cwd: REPO, timeoutMs: 60_000 });
    const codes = r.out.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g);
    must(codes, `pair: no code in its output (exit ${r.code})`);
    const p = await this.api("POST", "/api/chief/pair/first", { code: codes.at(-1) }, null);
    must(ok(p) && typeof p.json?.token === "string", `pair/first: HTTP ${p.status}`);
    this.user = p.json.token;
  }
  async listener() {
    const r = await run("ss", ["-ltnpH", `sport = :${this.port}`]);
    return [...new Set([...r.out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])))];
  }
  async portFree() { return (await run("ss", ["-ltnH", `sport = :${this.port}`])).out.trim() === ""; }
  // The listener is this root's server (its env holds this root's data dir): its pid.
  async ownListener() {
    const pids = await this.listener();
    must(pids.length === 1, `listeners on :${this.port}: ${pids.join(" ")}`);
    must(read(`/proc/${pids[0]}/environ`).includes(`AGENT_DATA_DIR=${this.R}/agents`), `the listener ${pids[0]} is not this instance's server`);
    writeFileSync(`${this.R}/server.pid`, `${pids[0]}\n`);
    return pids[0];
  }
  async waitUp(ms = 180_000, isOver = () => false) {
    await until(async () => {
      if (isOver()) throw new Fail(`the server exited during boot\n${tail(this.log())}`);
      return ok(await this.api("GET", "/api/agents"));
    }, ms, "200 from /api/agents");
    await this.ownListener();
    this.isUp = true;
  }
  recordOf(id) { try { return JSON.parse(readFileSync(join(this.R, "agents", `${id}.json`), "utf8")); } catch { return null; } }
  passOf(id) { const rec = this.recordOf(id); must(rec?.hookToken, `no record of ${id}`); return { agent: id, token: rec.hookToken }; }
  async hook(id, body) {
    const h = await this.api("POST", `/api/agents/${id}/hook?token=${encodeURIComponent(this.recordOf(id).hookToken)}`, body, null);
    must(ok(h), `the ${body.hook_event_name} hook of ${id}: HTTP ${h.status} ${h.text.slice(0, 200)}`);
  }
  async agent(id) { return (await this.api("GET", `/api/agents/${id}`)).json; }
  // A new install opens on the set-up tour with its rooms closed: "Open all rooms" (the press of
  // the page), so that the page has its agent list.
  async openAll() {
    const r = await this.api("POST", "/api/setup/tour/open-all", {});
    must(ok(r) && r.json?.allOpen === true, `POST /api/setup/tour/open-all: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  }
}

// Instance N: strong protection with the one sign-in, the fake helper and its knob.
class StrongInst extends Inst {
  constructor() {
    super("n");
    this.helper = "agent-exec-onesignin";
    this.F = fakesCopy("fakes-n", this.helper);
    this.headlessConf();
  }
  env() {
    const R = this.R;
    return {
      PATH: process.env.PATH, LANG: "C.UTF-8", HOME: process.env.HOME,
      CHIEF_AGENT_UID: UID_AGENT, CHIEF_PERSISTENT_UID: UID_CHIEF,
      AGENT_SUDO_BIN: join(this.F, "agent-sudo"), AGENT_EXEC_HELPER: join(this.F, this.helper),
      AGENT_CLAUDE_CONFIG_DIR: `${R}/claude-agent`, AGENT_CHIEF_CLAUDE_CONFIG_DIR: `${R}/claude-chief`,
      AGENT_CHIEF_DTACH_DIR: `${R}/dtach-chief`, AGENT_HOME_ROOT: `${R}/homes`,
      AGENT_HEADLESS: "1", CHIEF_TEST_UNIT_TAG: TAG,
      CHIEF_TEST_BOT_TOKEN: tgN.token, CHIEF_TEST_USER_ID: TG_USER_ID, CHIEF_TEST_MASTER_CHAT_ID: TG_CHAT,
      CHIEF_TEST_MASTER_THREAD_ID: TG_THREAD, CHIEF_TEST_TELEGRAM_API: tgN.api,
    };
  }
  // The knob of the fake helper for each account (headless.conf), as onesignin.mjs. The `claude` of
  // AGENT_PATH is the fake `claude -p`; the fleet master's ends with an error at once while the
  // flag file F/dead-master is there (scene 4).
  headlessConf() {
    const tools = join(this.F, "tools");
    mkdirSync(tools, { recursive: true });
    mkdirSync(join(this.F, "fakelog"), { recursive: true });
    writeFileSync(join(tools, "claude"), [
      "#!/bin/sh",
      `case "$FAKE_LOG" in */${MASTER}.fake.log) [ -e '${join(this.F, "dead-master")}' ] && export FAKE_EXIT=1 ;; esac`,
      `FAKE_TRANSCRIPT=1 exec '${process.execPath}' '${STREAM_FAKE}' "$@"`, "",
    ].join("\n"));
    chmodSync(join(tools, "claude"), 0o755);
    for (const uid of [UID_AGENT, UID_CHIEF]) {
      const dir = join(this.F, `headless-${uid}`);
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o700);
      mkdirSync(join(this.F, `home-${uid}`), { recursive: true });
      mkdirSync(join(this.F, "state", uid), { recursive: true, mode: 0o700 });
      const conf = [
        `HEADLESS_DIR=${dir}`, `AGENT_PATH=${tools}`, `AGENT_HOME=${join(this.F, `home-${uid}`)}`, `HOLDER=${HOLDER}`,
        `FAKE_LOG_DIR=${join(this.F, "fakelog")}`, `FAKE_NODE=${process.execPath}`, `FAKE_HELPER=${join(HEADLESS_FAKES, "fake-helper.mjs")}`,
      ];
      writeFileSync(join(this.F, "state", uid, "headless.conf"), `${conf.join("\n")}\n`, { mode: 0o600 });
    }
  }
  sessionDir(id) {
    for (const uid of [UID_CHIEF, UID_AGENT]) { const d = join(this.F, `headless-${uid}`, id); if (existsSync(d)) return d; }
    return join(this.F, `headless-${UID_CHIEF}`, id);
  }
  sessionIds() {
    const ids = [];
    for (const uid of [UID_AGENT, UID_CHIEF]) {
      try { ids.push(...readdirSync(join(this.F, `headless-${uid}`)).filter((n) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(n))); } catch { /* none */ }
    }
    return ids;
  }
  procs(id) {
    const one = (name) => { const p = procIn(this.sessionDir(id), name); return lives(p) ? `${p.pid} ${p.start}` : "none"; };
    return { holder: one("holder"), tool: one("pid") };
  }
  headlessProcs() {
    const out = [];
    for (const id of this.sessionIds()) for (const name of ["holder", "pid"]) { const p = procIn(this.sessionDir(id), name); if (lives(p)) out.push({ id, name, pid: p.pid }); }
    return out;
  }
  // The fake helper's scopes have no tag (agent-headless-<id>.scope): a scope is stopped only when
  // every process in it is of this run.
  async endHeadless() {
    let stopped = 0, skipped = 0;
    for (const id of this.sessionIds()) {
      const unit = `${UNIT_PREFIX}${id}.scope`;
      if (!(await isActive(unit))) continue;
      if (await scopeOfRun(unit, [this.F, this.R])) { await run("systemctl", ["--user", "stop", unit], { timeoutMs: 30_000 }); stopped += 1; } else skipped += 1;
    }
    let killed = 0;
    for (const p of this.headlessProcs()) { try { process.kill(p.name === "holder" ? -p.pid : p.pid, "SIGKILL"); killed += 1; } catch { /* gone */ } }
    await until(() => this.headlessProcs().length === 0, 15_000, "end of the holders").catch(() => {});
    return { stopped, skipped, killed, left: this.headlessProcs().length };
  }
  shim() {
    copyFileSync(join(this.F, "node-onesignin"), `${this.R}/bin/node`);
    chmodSync(`${this.R}/bin/node`, 0o755);
    const lines = [
      "CLAUDE_ONE_SIGN_IN=1", "AGENT_HEADLESS_LEADS=1", "AGENT_HEADLESS_CHIEF=1",
      `NODE_OPTIONS=--import=${join(this.F, "onesignin-preload.mjs")}`,
      "ONESIGNIN_ROOT_CLAUDE_FROM=/usr/local/lib/choibot/bin/claude",
      `ONESIGNIN_ROOT_CLAUDE=${join(this.F, "root-claude")}`,
    ];
    writeFileSync(`${this.R}/onesignin.env`, `${lines.join("\n")}\n`, { mode: 0o600 });
  }
  mintToken() { appendFileSync(`${this.R}/fake-claude.env`, `CHIEF_FAKE_MINT_TOKEN=${MARK_TOKEN}\n`); }
  chiefHomes() {
    const homes = `${this.R}/homes`;
    const g = process.getgroups().find((x) => x !== statSync(homes).gid);
    must(g !== undefined, "this user has no second group for the chief homes folder");
    mkdirSync(`${homes}/chief`, { recursive: true });
    return run("sh", ["-c", `chgrp ${g} "$1" && chmod 3770 "$1"`, "sh", `${homes}/chief`]).then((r) => must(r.code === 0, `chief homes: ${r.out}`));
  }
  stateLines(f) { return read(join(this.F, "state", f)).split("\n").filter(Boolean); }
  calls() { return this.stateLines("calls.log"); }
  accepted() { return this.stateLines("accepted.log"); }
  refusals() { return this.stateLines("refusals.log"); }
  mintDirs() { try { return readdirSync(`${this.R}/data/choibot`).filter((n) => /^mint-[0-9a-f]{16}$/.test(n)); } catch { return []; } }
  fakeLog(id) { return read(join(this.F, "fakelog", `${id}.fake.log`)); }
  outOf(id) { return read(join(this.sessionDir(id), "out.1.jsonl")) + read(join(this.sessionDir(id), "out.jsonl")); }
  // A start as the instance script's start_server does it (env -i of instance.env): after the
  // pairing, /api/agents with no header is 401, so `restart` cannot see the start.
  async startByHand() {
    must(await this.portFree(), `port ${this.port} is in use`);
    const envv = read(`${this.R}/instance.env`).split("\n").filter((l) => l.length > 0);
    const fd = openSync(`${this.R}/log/server.log`, "w");
    const child = spawn("setsid", ["-w", "env", "-i", ...envv, "./node_modules/.bin/tsx", "server/index.ts"], { cwd: REPO, stdio: ["ignore", fd, fd], detached: true });
    closeSync(fd);
    child.unref();
    let exited = false;
    child.on("exit", () => { exited = true; });
    this.mark = 0;
    await this.waitUp(180_000, () => exited).catch((e) => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } throw e; });
  }
  serverPid() {
    const pid = Number(read(`${this.R}/server.pid`).trim());
    must(pid > 1 && read(`/proc/${pid}/environ`).includes(`AGENT_DATA_DIR=${this.R}/agents`), `server.pid ${pid} is not this instance's server`);
    return pid;
  }
  async stop(signal) {
    process.kill(this.serverPid(), signal);
    await until(() => this.portFree(), 60_000, `free port ${this.port}`);
    await until(() => pidsWithEnv(`AGENT_DATA_DIR=${this.R}/agents`).length === 0, 30_000, "end of the processes of the instance");
  }
  async down() { if (this.isUp) { await this.script("down"); this.isUp = false; } }
}

// Instance U: basic protection; the server in a transient user unit, the fake claude of the
// instance (a terminal) and the stream fake (no terminal) behind one `claude`.
class BasicInst extends Inst {
  constructor() { super("u"); }
  env() {
    return {
      PATH: process.env.PATH, LANG: "C.UTF-8", HOME: process.env.HOME, CHIEF_TEST_UNIT_TAG: TAG,
      CHIEF_TEST_ENV_FILE: `${this.R}/settings.env`, CHIEF_TEST_USAGE_API: usage.api,
      CHIEF_TEST_BOT_TOKEN: tgU.token, CHIEF_TEST_USER_ID: TG_USER_ID, CHIEF_TEST_MASTER_CHAT_ID: TG_CHAT,
      CHIEF_TEST_MASTER_THREAD_ID: TG_THREAD, CHIEF_TEST_TELEGRAM_API: tgU.api,
    };
  }
  get fakelog() { return `${this.R}/log/fakelog`; }
  // The settings file: the Telegram keys of the test (the server drops a key that is not in it)
  // and the switch lines that the test gives.
  settings(extra) {
    const lines = [`TELEGRAM_BOT_TOKEN=${tgU.token}`, `TELEGRAM_ISSUES_USER_ID=${TG_USER_ID}`, `TELEGRAM_MASTER_CHAT_ID=${TG_CHAT}`, `TELEGRAM_MASTER_THREAD_ID=${TG_THREAD}`, ...extra];
    writeFileSync(`${this.R}/settings.env`, `${lines.join("\n")}\n`, { mode: 0o600 });
  }
  settingsKeys() { return Object.fromEntries(read(`${this.R}/settings.env`).split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])); }
  // `claude`: with --input-format (the stream path), the stream fake (its argv and its reads in
  // log/fakelog/<id>.*); else the instance's fake TUI, with a UUID as its new session id.
  fakes() {
    mkdirSync(this.fakelog, { recursive: true });
    const tui = read(join(REPO, "scripts/chief-fake-claude.sh"));
    const from = "sid=${sid:-fake-$$}";
    must(tui.includes(from), "the fake TUI has no session id line");
    writeFileSync(`${this.R}/bin/claude-tui`, tui.replace(from, "sid=${sid:-$(cat /proc/sys/kernel/random/uuid)}"));
    chmodSync(`${this.R}/bin/claude-tui`, 0o755);
    writeFileSync(`${this.R}/bin/claude`, [
      "#!/bin/sh",
      'case " $* " in',
      '  *" --input-format "*|*" --input-format="*)',
      '    who=${CHOIBOT_AGENT_ID:-${CHOIBOT_AGENT_ID:-pid$$}} r=none p=',
      '    for a in "$@"; do case "$a" in --resume=*) r=${a#--resume=} ;; esac; [ "$p" = --resume ] && r=$a; p=$a; done',
      `    printf 'start resume=%s\\n' "$r" >>'${this.fakelog}'/"$who.stream-argv"`,
      `    FAKE_TRANSCRIPT=1 FAKE_LOG='${this.fakelog}'/"$who.fake.log" exec '${process.execPath}' '${STREAM_FAKE}' "$@" ;;`,
      "esac",
      `exec '${this.R}/bin/claude-tui' "$@"`, "",
    ].join("\n"));
    chmodSync(`${this.R}/bin/claude`, 0o755);
    // The login of the default account (made up): the usage read sends it to the fake.
    mkdirSync(`${this.R}/home/.claude`, { recursive: true });
    writeFileSync(`${this.R}/home/.claude/.credentials.json`, JSON.stringify({ claudeAiOauth: { accessToken: `fake-access-${TAG}` } }), { mode: 0o600 });
  }
  // The server in the unit: the same env -i of instance.env on each `systemctl --user restart`.
  unitEnv() {
    const keep = read(`${this.R}/instance.env`).split("\n").filter((l) => l && !/^(AGENT_SCOPE|CHIEF_DEPLOY_UNIT|CHIEF_INSTANCE_UNIT|XDG_RUNTIME_DIR|NODE_ENV)=/.test(l));
    const rt = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
    writeFileSync(`${this.R}/instance.env`, `${[...keep, "AGENT_SCOPE=1", `CHIEF_DEPLOY_UNIT=${UNIT}`, `CHIEF_INSTANCE_UNIT=${UNIT}`, `XDG_RUNTIME_DIR=${rt}`].join("\n")}\n`, { mode: 0o600 });
  }
  async startUnit() {
    must(await this.portFree(), `port ${this.port} is in use`);
    must(!(await isActive(UNIT)), `${UNIT} is active already`);
    const envv = read(`${this.R}/instance.env`).split("\n").filter((l) => l.length > 0);
    this.markLog();
    const r = await run("systemd-run", ["--user", "--quiet", "--collect", `--unit=${UNIT}`, "--description=terminal-end test instance", `--working-directory=${REPO}`,
      "-p", `StandardOutput=append:${this.R}/log/server.log`, "-p", "StandardError=inherit", "-p", "TimeoutStopSec=15",
      "--", "/usr/bin/env", "-i", ...envv, `${REPO}/node_modules/.bin/tsx`, "server/index.ts"], { timeoutMs: 30_000 });
    must(r.code === 0, `systemd-run: exit ${r.code} ${tail(r.out, 5)}`);
    let over = false;
    await this.waitUp(180_000, () => over).catch(async (e) => { over = true; throw e; });
  }
  async stopUnit() {
    await run("systemctl", ["--user", "stop", UNIT], { timeoutMs: 60_000 });
    await until(() => this.portFree(), 60_000, `free port ${this.port}`);
  }
  async mainPid() { return Number((await run("systemctl", ["--user", "show", "-p", "MainPID", "--value", UNIT])).out.trim().split("\n")[0]); }
  runDir(id) { return `${this.R}/data/choibot/headless/run/${id}`; }
  runIds() { try { return readdirSync(`${this.R}/data/choibot/headless/run`); } catch { return []; } }
  scope(id) { return `${UNIT_PREFIX}${TAG}-${id}.scope`; }
  fakeLog(id) { return read(join(this.fakelog, `${id}.fake.log`)); }
  streamArgv(id) { return read(join(this.fakelog, `${id}.stream-argv`)).split("\n").filter(Boolean); }
  outOf(id) { return read(join(this.runDir(id), "out.1.jsonl")) + read(join(this.runDir(id), "out.jsonl")); }
  // The argv files of the fake TUI of an id (log/<id>.argv.<n>, NUL-separated).
  tuiArgv(id) {
    let names = [];
    try { names = readdirSync(`${this.R}/log`).filter((n) => n.startsWith(`${id}.argv.`)); } catch { /* none */ }
    return names.sort((a, b) => Number(a.split(".").pop()) - Number(b.split(".").pop())).map((n) => read(`${this.R}/log/${n}`).split("\0").filter(Boolean));
  }
  tuiInput(id) { return read(`${this.R}/log/${id}.input`); }
  dtachSocks(id) { try { return readdirSync(this.envGet("AGENT_DTACH_DIR")).filter((n) => n.includes(id) && n.endsWith(".sock")); } catch { return []; } }
  async endAll() {
    const out = { units: 0, scopes: 0, killed: 0 };
    for (const u of [`${RESTART_UNIT}.timer`, `${RESTART_UNIT}.service`, UNIT]) {
      if (await isActive(u)) { await run("systemctl", ["--user", "stop", u], { timeoutMs: 60_000 }); out.units += 1; }
    }
    for (const id of this.runIds()) {
      const s = this.scope(id);
      if (await isActive(s)) { await run("systemctl", ["--user", "stop", s], { timeoutMs: 30_000 }); out.scopes += 1; }
    }
    if (existsSync(`${this.R}/instance.env`)) await run(INST, ["down", this.R], { env: this.env(), cwd: REPO, timeoutMs: 120_000 });
    this.isUp = false;
    for (const pid of pidsWith(`${this.R}/`)) { try { process.kill(pid, "SIGKILL"); out.killed += 1; } catch { /* gone */ } }
    return out;
  }
}

// ---------------------------------------------------------------------------------- the run

const chromium = await findPlaywright();
if (!chromium) {
  console.error("No playwright-core: give its folder in CHOIBOT_TEST_PLAYWRIGHT (see scripts/path-test/README.md).");
  process.exit(2);
}
mkdirSync(OUT, { recursive: true, mode: 0o700 });
chmodSync(OUT, 0o700);
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = (name) => (SHOTS ? join(SHOTS, name) : join(OUT, name));
const steps = new Steps(OUT);
const tgN = await fakeTelegram();
const tgU = await fakeTelegram();
const usage = await fakeUsage();
const N = new StrongInst();
const U = new BasicInst();
steps.logs.set("server N", () => tail(N.log(), 40));
steps.logs.set("helper N", () => tail(N.calls().join("\n"), 30));
steps.logs.set("server U", () => tail(U.logSince(), 40));
let browser = null;
const facts = {};

const replyOf = (text) => `echo: ${text.slice(0, 40)}`;
const esc = (text) => JSON.stringify(text).slice(1, -1);
// The input lines of the fake claude of an id that hold `text`.
const reads = (I, id, text) => I.fakeLog(id).split("\n").filter((l) => l.includes(esc(text))).length;
const results = (I, id, text) => I.outOf(id).split("\n").filter((l) => l.includes('"type":"result"') && l.includes(esc(text))).length;
async function threadOf(I, id) {
  const r = await I.api("GET", `/api/agents/${id}/thread`);
  must(ok(r), `GET /api/agents/${id}/thread: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return r.json?.ok === true ? { items: r.json.items ?? [], status: r.json.status } : { items: [], status: r.json?.status, reason: r.json?.reason };
}
const inThread = (t, kind, text) => t.items.filter((i) => i.kind === kind && i.text === text).length;
// A message as the composer sends it (one msgId for all tries), then the hook of a taken message
// (the fake claude posts no hook).
async function sendTo(I, id, text, msgId = randomUUID()) {
  const r = await until(async () => {
    const a = await I.api("POST", `/api/agents/${id}/input`, { msgId, text });
    return a.status === 409 ? null : a;
  }, 60_000, `a message to ${id} is taken`);
  must(ok(r) && r.json?.delivered === true, `POST /api/agents/${id}/input: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  await I.hook(id, { hook_event_name: "UserPromptSubmit" });
  return msgId;
}
// The turn of a message ended: idle, its result line in the stream file, its reply in the thread.
async function turnDone(I, id, text, ms = 60_000) {
  await until(async () => (await I.agent(id))?.status === "idle" && results(I, id, replyOf(text)) > 0 && inThread(await threadOf(I, id), "assistant", replyOf(text)) > 0, ms, `end of the turn of ${id}`);
  await sleep(1500);
  return threadOf(I, id);
}
function oneTime(I, id, text, t, what) {
  const r = reads(I, id, text), e = results(I, id, replyOf(text)), u = inThread(t, "user", text), a = inThread(t, "assistant", replyOf(text));
  must(r === 1 && e === 1 && u === 1 && a === 1, `${what}: the fake claude read it ${r} time(s), ended ${e} turn(s) with its reply; the thread has it ${u} time(s), the reply ${a} time(s)`);
}
// A line that the console itself writes (the inbox of the master: Telegram, a ticket answer): real
// Claude posts UserPromptSubmit when it reads it and Stop after its reply; the fake posts no hook,
// so the test posts the two (without the Stop the inbox holds the master busy for 3 min).
async function claudeHooks(I, id, text, ms = 120_000, what = `the line in the stream of ${id}`) {
  await until(() => reads(I, id, text) >= 1, ms, what);
  await I.hook(id, { hook_event_name: "UserPromptSubmit" });
  await until(() => results(I, id, replyOf(text)) > 0, 60_000, `the reply of ${id} to the line`);
  await I.hook(id, { hook_event_name: "Stop", last_assistant_message: replyOf(text) });
}
const times = (s, t) => s.split(t).length - 1;
const idle = (I, id, ms = 90_000) => until(async () => (await I.agent(id))?.status === "idle", ms, `idle state of ${id}`);
const host = async (I, id) => (await I.agent(id))?.host;
const hspawnOf = (lines, id) => lines.filter((l) => { const f = l.split(" "); return f[1] === "hspawn-claude" && f[2] === id; });
const launchesOfId = (lines, id) => lines.filter((l) => { const f = l.split(" "); return LAUNCH_VERBS.has(f[1]) && f[2] === id; });
// A start on the session `sid`: an argv (the fake TUI) or a start line of the stream fake.
const hasResume = (argv, sid) => (typeof argv === "string" ? argv === `start resume=${sid}` : argv.includes(`--resume=${sid}`) || argv.some((a, i) => a === "--resume" && argv[i + 1] === sid));
// The first turn of an agent with no terminal: the console's mark of the end of the turn carries
// the session id of the stream into the record (the fake posts no SessionStart hook).
async function firstTurn(I, id) {
  const text = `hello ${id} ${TAG}`;
  await sendTo(I, id, text);
  await turnDone(I, id, text, 90_000);
  return until(() => { const sid = I.recordOf(id)?.sessionId; return UUID_RE.test(sid ?? "") ? sid : null; }, 30_000, `the session id of ${id} in its record`);
}

// ---- the pages
async function newPage(I, name, phone) {
  browser ??= await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
    : { viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("choibot.userToken", t); } catch { /* none */ } }, I.user);
  const page = await ctx.newPage();
  const note = (line) => { try { appendFileSync(join(OUT, `console-${name}.txt`), `${line}\n`); } catch { /* none */ } };
  page.on("console", (m) => { if (m.type() === "error") note(`${m.type()}: ${m.text()}`); });
  page.on("pageerror", (e) => note(`pageerror: ${e.message}`));
  page.on("response", (r) => { if (r.status() >= 400) note(`HTTP ${r.status()} ${r.request().method()} ${r.url().replace(/^https?:\/\/[^/]+/, "")}`); });
  page.on("requestfailed", (r) => note(`failed: ${r.method()} ${r.url().replace(/^https?:\/\/[^/]+/, "")} ${r.failure()?.errorText ?? ""}`));
  page.on("framenavigated", (f) => { if (f === page.mainFrame()) note(`navigated: ${f.url().replace(/^https?:\/\/[^/]+/, "")}`); });
  steps.pages.set(name, page);
  return page;
}
async function go(page, I) {
  await page.goto(`http://127.0.0.1:${I.port}/`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
}
async function closePage(name) {
  const p = steps.pages.get(name);
  steps.pages.delete(name);
  await p?.context().close().catch(() => {});
}
async function firstShown(loc) {
  const n = await loc.count().catch(() => 0);
  for (let i = 0; i < n; i++) if (await loc.nth(i).isVisible().catch(() => false)) return loc.nth(i);
  return null;
}
const visible = (loc, what, ms = 60_000) => until(() => firstShown(loc), ms, what);
// A row of the agent list: press it (on the phone, Back first when the list is not there) until
// `shows()` is true after a press of the row.
async function openRow(page, row, shows, what) {
  const end = Date.now() + 180_000;
  let pressed = false;
  while (!(pressed && (await shows()))) {
    if (Date.now() > end) throw new Fail(`${what} did not open (waited 180 s)`);
    const r = await firstShown(row);
    if (r) { if (await r.click({ timeout: 3000 }).then(() => true, () => false)) pressed = true; }
    else await (await firstShown(page.getByRole("button", { name: "Back", exact: true })))?.click({ timeout: 3000 }).catch(() => {});
    await sleep(900);
  }
}
async function openSection(page, label) {
  const nav = page.locator('nav[aria-label="Settings sections"]');
  const end = Date.now() + 180_000;
  while (!(await nav.first().isVisible().catch(() => false))) {
    if (Date.now() > end) throw new Fail(`the list of Settings did not show (waited 180 s), for the row ${label}`);
    const press = (await firstShown(page.getByRole("button", { name: "Settings", exact: true }))) ?? (await firstShown(page.getByRole("button", { name: "Back", exact: true })));
    if (press) await press.click({ timeout: 3000 }).catch(() => {});
    await sleep(700);
  }
  await (await visible(nav.locator("button", { hasText: label }), `the ${label} row of Settings`)).click();
}
const composer = (page) => page.locator("[data-composer] textarea");
const masterRow = (page) => page.locator('button[title="Runs every agent and recurring task"]');
const leadRow = (page, area) => page.locator(`button[title^="Lead · ${area}"]`);
const openMaster = (page) => openRow(page, masterRow(page), async () => Boolean((await firstShown(composer(page))) ?? (await firstShown(page.locator('[data-part="stopped-line"]')))), "the Master tab");
const openLead = (page, area) => openRow(page, leadRow(page, area), async () => Boolean(await firstShown(composer(page))) && Boolean(await firstShown(page.getByRole("button", { name: "More", exact: true }))), `the lead ${area}`);
// The picture of one screen at the desktop size and the phone size: open(page, phone) makes the
// screen and makes its checks.
async function pictures(I, screen, open) {
  for (const phone of [false, true]) {
    const name = `${screen}-${phone ? "phone" : "desktop"}`;
    const page = await newPage(I, name, phone);
    await open(page, phone);
    await sleep(800);
    await page.screenshot({ path: shot(`${name}.png`) });
    (facts.pictures ??= []).push(`${name}.png`);
    await closePage(name);
  }
}
const noTerminalSwitch = async (page, what) => {
  must((await page.getByRole("group", { name: "Agent view" }).count()) === 0, `${what}: the page has the Thread/Terminal switch`);
  must(!(await firstShown(page.getByRole("button", { name: "Terminal", exact: true }))), `${what}: the page has a Terminal button`);
};

// ---- the cleanup
let ended = false;
async function endAll() {
  if (ended) return;
  ended = true;
  await browser?.close().catch(() => {});
  await tgN.close().catch(() => {});
  await tgU.close().catch(() => {});
  await usage.close().catch(() => {});
  if (KEEP) return;
  facts.endN = await N.down().then(() => N.endHeadless()).catch((e) => `error: ${e.message}`);
  facts.endU = await U.endAll().catch((e) => `error: ${e.message}`);
  for (const r of [N.R, U.R]) rmSync(r, { recursive: true, force: true });
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { void endAll().finally(() => process.exit(1)); });

const nSid = {};
const uSid = {};
const nWanted = want(1) || want(4);
const uWanted = want(1) || want(2) || want(3);

try {
  // ======================================================================= instance N
  if (nWanted) {
    await steps.step("n0", "N: up with strong protection, the one sign-in and every switch of no terminal on; pair; mint", async () => {
      for (const unit of FIXED_SCOPES) {
        const there = await run("systemctl", ["--user", "list-units", "--all", "--plain", "--no-legend", "--no-pager", unit]);
        must(there.code === 0, `systemctl --user list-units: exit ${there.code}`);
        must(there.out.trim() === "", `the unit ${unit} is there already (another console runs a ${unit.includes(MASTER) ? "fleet master" : "Coordinator"} with no terminal)`);
      }
      await N.up();
      await N.chiefHomes();
      N.shim();
      await N.script("restart");
      N.mintToken();
      await until(() => N.log().includes(AVAILABLE_LINE), 20_000, `line "${AVAILABLE_LINE}"`);
      await until(() => N.log().includes("[headless] on: "), 20_000, "the [headless] line of the boot");
      await N.pair();
      const a = await N.api("POST", "/api/accounts/default/login", {});
      must(ok(a) && a.json?.one === true, `POST /api/accounts/default/login: HTTP ${a.status} ${a.text.slice(0, 200)}`);
      must(ok(await N.api("POST", "/api/accounts/login/code", { code: CODE })), "POST /api/accounts/login/code");
      await until(async () => (await N.api("GET", "/api/accounts/login")).json?.state === "done", 60_000, "done state of the mint");
      await N.openAll();
      // Before the sign-in the boot keeps the master and the leads in a terminal; after it, their
      // next start is with no terminal (no restart).
      must(N.log().includes("[headless] the fleet master and the Coordinator start in a terminal: "), "no boot line of the master before the sign-in");
    });

    await steps.step("n1", "N scene 1: the fleet master and the Coordinator start with no terminal (host headless, the stream verb, no terminal verb, no socket)", async () => {
      const mark = N.calls().length, acc = N.accepted().length;
      const m = await N.api("POST", "/api/master");
      must(ok(m), `POST /api/master: HTTP ${m.status} ${m.text.slice(0, 200)}`);
      for (const id of [MASTER, COORD]) {
        await until(() => hspawnOf(N.calls().slice(mark), id).some((c) => c.startsWith(`uid=${UID_CHIEF} hspawn-claude ${id} `)), 60_000, `hspawn-claude of ${id} as uid ${UID_CHIEF}`)
          .catch((e) => { throw new Fail(`${e.message}; refusals: ${N.refusals().slice(-5).join(" | ")}`); });
        await until(() => N.accepted().slice(acc).includes(`uid=${UID_CHIEF} accepted hspawn-claude ${id}`), 30_000, `accepted hspawn-claude of ${id}`);
        await until(() => { const p = N.procs(id); return p.holder !== "none" && p.tool !== "none"; }, 30_000, `the holder and the fake claude of ${id}`);
        await until(async () => (await host(N, id)) === "headless", 30_000, `host "headless" of ${id}`);
        must(await isActive(`${UNIT_PREFIX}${id}.scope`), `the scope of ${id} is not active`);
      }
      const rec = N.recordOf(MASTER);
      must(rec.host === "headless" && rec.terminal !== true, `the master's record: host=${rec.host} terminal=${rec.terminal}`);
      await idle(N, MASTER);
      nSid.master = await firstTurn(N, MASTER);
      const calls = N.calls().slice(mark);
      const term = calls.filter((c) => TERMINAL_VERBS.has(c.split(" ")[1]) && [MASTER, COORD].includes(c.split(" ")[2]));
      must(term.length === 0, `terminal verbs:\n${term.join("\n").slice(0, 400)}`);
      const socks = [N.envGet("AGENT_DTACH_DIR"), `${N.R}/dtach-chief`].flatMap((d) => { try { return readdirSync(d).filter((n) => n.includes(MASTER) || n.includes(COORD)); } catch { return []; } });
      must(socks.length === 0, `terminal sockets: ${socks.join(" ")}`);
      const st = (await N.api("GET", "/api/master/status")).json;
      must(st?.host === "headless" && (st.stopped ?? null) === null, `GET /api/master/status: ${JSON.stringify(st).slice(0, 200)}`);
    }, { needs: ["n0"] });
  }

  if (want(1)) {
    await steps.step("n2", "N scene 1: a message from the page reaches the master's stream one time; its reply is in the thread; pictures of the Master tab", async () => {
      const text = `page hello ${TAG}`;
      await sendTo(N, MASTER, text);
      oneTime(N, MASTER, text, await turnDone(N, MASTER, text), "the page message");
      facts.nPageText = text;
      await pictures(N, "master", async (page) => {
        await go(page, N);
        await openMaster(page);
        await visible(page.getByText(replyOf(text), { exact: false }), "the reply in the Master tab");
        await noTerminalSwitch(page, "the Master tab");
      });
    }, { needs: ["n1"] });

    await steps.step("n3", "N scene 1: a Telegram message reaches the master through the same path (one time) and its answer goes back to the topic", async () => {
      const text = `telegram hello ${TAG}`;
      const sent0 = tgN.sent.length;
      tgN.topic(TG_CHAT, TG_THREAD, text);
      await until(() => reads(N, MASTER, text) === 1, 90_000, "the Telegram line in the master's stream");
      await until(async () => (await N.agent(MASTER))?.status === "idle" && results(N, MASTER, "echo: ") > 0, 60_000, "the end of the master's turn");
      // The fake posts no Stop hook (Claude does): the test posts it with the reply.
      const reply = `answer ${TAG}`;
      await N.hook(MASTER, { hook_event_name: "Stop", last_assistant_message: reply });
      await until(() => tgN.sent.slice(sent0).some((s) => s.method === "sendMessage" && String(s.chat_id) === TG_CHAT && String(s.message_thread_id) === TG_THREAD && s.text === reply), 30_000, "the answer in the master's topic");
      await sleep(3000);
      must(reads(N, MASTER, text) === 1, `the Telegram line went ${reads(N, MASTER, text)} times`);
    }, { needs: ["n1"] });

    await steps.step("n4", "N scene 1: a Telegram line that comes while the master is in a turn waits; it goes after the turn ended, one time", async () => {
      const busy = `[fake sleep=20000] busy ${TAG}`;
      await sendTo(N, MASTER, busy);
      await until(async () => (await N.agent(MASTER))?.status === "running", 20_000, "the master in its turn");
      const text = `telegram while busy ${TAG}`;
      tgN.topic(TG_CHAT, TG_THREAD, text);
      await holds(async () => reads(N, MASTER, text) === 0 || (await N.agent(MASTER))?.status !== "running", 10_000, "the line went during the turn");
      must(reads(N, MASTER, text) === 0, "the line went during the turn");
      await claudeHooks(N, MASTER, text, 120_000, "the waiting line after the turn");
      const ends = results(N, MASTER, "busy ");
      must(ends >= 1, "the turn of the busy message has no result line");
      await idle(N, MASTER);
      await sleep(5000);
      must(reads(N, MASTER, text) === 1, `the waiting line went ${reads(N, MASTER, text)} times`);
    }, { needs: ["n1"] });

    await steps.step("n5", "N scene 1: the answer of the master's ticket reaches it one time", async () => {
      const q = await N.api("POST", "/api/queue", { kind: "question", title: `Question ${TAG}`, body: "Which one?" }, N.passOf(MASTER));
      must(ok(q) && typeof q.json?.id === "string", `POST /api/queue: HTTP ${q.status} ${q.text.slice(0, 200)}`);
      const id = q.json.id;
      const answer = `take the first ${TAG}`;
      const a = await N.api("POST", `/api/queue/${id}/answer`, { value: "reply", text: answer });
      must(ok(a), `POST /api/queue/${id}/answer: HTTP ${a.status} ${a.text.slice(0, 200)}`);
      await claudeHooks(N, MASTER, `[queue ${id}]`, 120_000, "the answer line in the master's stream");
      await idle(N, MASTER);
      await sleep(5000);
      must(reads(N, MASTER, `[queue ${id}]`) === 1, `the answer went ${reads(N, MASTER, `[queue ${id}]`)} times`);
      must(reads(N, MASTER, answer) === 1, "the answer text is not in the line");
    }, { needs: ["n1"] });

    await steps.step("n6", "N scene 1: an event digest for the Coordinator waits while it is in a turn and goes after the turn, one time; pictures of its pane and of a lead's menu", async () => {
      const mark = N.calls().length;
      const l = await N.api("POST", "/api/leads", { area: N_AREA, repos: [] });
      must(ok(l), `POST /api/leads: HTTP ${l.status} ${l.text.slice(0, 200)}`);
      const id = lead(N_AREA);
      await until(() => hspawnOf(N.calls().slice(mark), id).length > 0, 60_000, `hspawn-claude of ${id}`);
      await until(async () => (await host(N, id)) === "headless", 30_000, `host "headless" of ${id}`);
      await idle(N, id);
      await idle(N, COORD);
      const busy = `[fake sleep=20000] coordinator busy ${TAG}`;
      await sendTo(N, COORD, busy);
      await until(async () => (await N.agent(COORD))?.status === "running", 20_000, "the Coordinator in its turn");
      const r = await N.api("POST", "/api/leads/report", { text: `blocked on a test ${TAG}`, needs: "problem" }, N.passOf(id));
      must(ok(r), `POST /api/leads/report: HTTP ${r.status} ${r.text.slice(0, 200)}`);
      const digest = () => N.fakeLog(COORD).split("\n").filter((x) => x.includes("lead-report") && x.includes(N_AREA)).length;
      await holds(async () => digest() === 0 || (await N.agent(COORD))?.status !== "running", 8000, "the digest went during the turn");
      must(digest() === 0, "the digest went during the turn");
      await until(() => digest() === 1, 150_000, "the digest after the turn");
      await idle(N, COORD);
      await sleep(5000);
      must(digest() === 1, `the digest went ${digest()} times`);
      await pictures(N, "coordinator", async (page) => {
        await go(page, N);
        await openSection(page, "Leads");
        await (await visible(page.getByRole("button", { name: "Open its thread" }), "Open its thread")).click();
        await visible(composer(page), "the Coordinator's message box");
        await noTerminalSwitch(page, "the Coordinator pane");
      });
      await pictures(N, "lead-menu", async (page) => {
        await go(page, N);
        await openLead(page, N_AREA);
        await noTerminalSwitch(page, "the lead pane");
        const more = page.getByRole("button", { name: "More", exact: true });
        const menu = page.getByRole("menu", { name: "Agent actions" });
        await until(async () => { if (await firstShown(menu)) return true; await (await firstShown(more))?.click({ timeout: 3000 }).catch(() => {}); await sleep(500); return Boolean(await firstShown(menu)); }, 30_000, "the lead's menu");
        const items = (await menu.getByRole("menuitem").allTextContents()).concat(await menu.getByRole("menuitemradio").allTextContents()).map((t) => t.trim());
        facts.leadMenu = items;
        must(items.some((t) => t.includes("Show its log")), `the lead's menu: ${items.join(" | ")}`);
        must(!items.some((t) => t === "Terminal" || t === "Thread"), `the lead's menu has a view item: ${items.join(" | ")}`);
      });
    }, { needs: ["n1"] });

    await steps.step("n7", "N scene 1: a console restart keeps the master (same holder, same session); with its holder gone, the boot starts it with --resume on the same session", async () => {
      const before = N.procs(MASTER);
      await N.stop("SIGTERM");
      const mark = N.calls().length;
      await N.startByHand();
      await sleep(5000);
      const after = N.procs(MASTER);
      must(before.holder !== "none" && before.holder === after.holder && before.tool === after.tool, `the master's processes: ${JSON.stringify(before)} then ${JSON.stringify(after)}`);
      must(hspawnOf(N.calls().slice(mark), MASTER).length === 0, "a new start of the master after a restart with its holder alive");
      must(N.recordOf(MASTER).sessionId === nSid.master, "another session id after the restart");
      // The holder ends while the console is down: the boot starts the master on its session.
      await N.stop("SIGTERM");
      const h = procIn(N.sessionDir(MASTER), "holder");
      must(lives(h), "no holder of the master");
      process.kill(-h.pid, "SIGKILL");
      await until(() => !lives(h), 15_000, "the end of the master's holder");
      const mark2 = N.calls().length;
      await N.startByHand();
      const line = await until(() => hspawnOf(N.calls().slice(mark2), MASTER).find((c) => c.includes(`--resume=${nSid.master}`)), 90_000, "the start of the master with --resume on its session")
        .catch((e) => { throw new Fail(`${e.message}; the starts: ${hspawnOf(N.calls().slice(mark2), MASTER).join(" | ").slice(0, 400)}`); });
      must(line.startsWith(`uid=${UID_CHIEF} `), `the start is not of the second account: ${line.slice(0, 80)}`);
      await idle(N, MASTER);
      must(N.recordOf(MASTER).sessionId === nSid.master, "another session id after the start");
      const text = `after the restart ${TAG}`;
      await sendTo(N, MASTER, text);
      oneTime(N, MASTER, text, await turnDone(N, MASTER, text), "the message after the restart");
    }, { needs: ["n1"] });

    await steps.step("n8", "N scene 1: the usage-limit stop puts the master in the rows of the limit ticket; its start goes on with the same session", async () => {
      await sendTo(N, MASTER, `[fake limit] at the limit ${TAG}`);
      await until(async () => { const a = await N.agent(MASTER); return a?.status !== "running" && a?.status !== "idle" ? a : null; }, 60_000, "the master's stop at the limit");
      const ticket = await until(async () => {
        const q = await N.api("GET", "/api/queue");
        return (q.json?.items ?? []).find((i) => i.kind === "limit" && (i.limit?.rows ?? []).some((r) => r.agentId === MASTER));
      }, 60_000, "the master in a row of the limit ticket");
      facts.nLimitTitle = ticket.title;
      // Strong protection: the rows have no buttons (logins() is null); the page's Start again.
      const mark = N.calls().length;
      const r = await N.api("POST", `/api/agents/${MASTER}/resume`);
      must(ok(r), `POST /api/agents/${MASTER}/resume: HTTP ${r.status} ${r.text.slice(0, 200)}`);
      await until(() => hspawnOf(N.calls().slice(mark), MASTER).some((c) => c.includes(`--resume=${nSid.master}`)), 60_000, "the start with --resume on the same session");
      await idle(N, MASTER);
      const text = `after the limit ${TAG}`;
      await sendTo(N, MASTER, text);
      await turnDone(N, MASTER, text);
      await N.hook(MASTER, { hook_event_name: "Stop", last_assistant_message: "(quiet) ok" });
      await until(() => !(N.recordOf(MASTER).quickEnds > 0), 10_000, "no quick end in the record");
      must(N.recordOf(MASTER).sessionId === nSid.master, "another session id after the limit");
    }, { needs: ["n1"] });
  }

  if (want(4)) {
    await steps.step("n9", "N scene 4: the master's claude ends with an error at once, two times: stopped, then stopped {twice:true}; the line and its buttons; Open Settings; Start again", async () => {
      await idle(N, MASTER);
      writeFileSync(join(N.F, "dead-master"), "1\n");
      // The master cannot be stopped from the API: its claude (the fake of this run) ends with a
      // kill, an error end after a long run (no quick end). Each later start ends at once.
      const status = async () => (await N.api("GET", "/api/master/status")).json?.stopped ?? null;
      const tool = procIn(N.sessionDir(MASTER), "pid");
      // An end in the first minute is a quick end (wiring.ts QUICK_END_MS): the kill waits for it.
      const age = Date.now() - statSync(join(N.sessionDir(MASTER), "pid")).mtimeMs;
      if (age < 65_000) await sleep(65_000 - age);
      must(lives(tool) && read(`/proc/${tool.pid}/environ`).includes(join(N.F, "fakelog")), "no claude of the master (of this run)");
      process.kill(tool.pid, "SIGKILL");
      await until(() => N.procs(MASTER).tool === "none", 30_000, "the end of the master's claude");
      await until(async () => (await status()) !== null, 60_000, "stopped after the kill");
      must(!(N.recordOf(MASTER).quickEnds > 0), `a quick end after a long run: ${N.recordOf(MASTER).quickEnds}`);
      const start = async () => { const r = await N.api("POST", `/api/agents/${MASTER}/resume`); must(ok(r) || r.status === 409, `resume: HTTP ${r.status} ${r.text.slice(0, 200)}`); };
      await start();
      await until(() => N.recordOf(MASTER).quickEnds === 1, 60_000, "one quick end");
      await until(async () => (await status())?.twice === false, 60_000, "stopped {twice:false}");
      // The Master tab starts the master when it opens (POST /api/master): the pictures of the
      // first stop keep that start away, so the page shows the state of one quick end.
      const hold = (page) => page.route("**/api/master", (route) => (route.request().method() === "POST" ? route.fulfill({ json: { id: MASTER } }) : route.continue()));
      await pictures(N, "stopped-once", async (page) => {
        await hold(page);
        await go(page, N);
        await openMaster(page);
        const line = await visible(page.locator('[data-part="stopped-line"]'), "the stopped line");
        must(await firstShown(line.getByRole("button", { name: "Start again" })), "no Start again");
        must(!(await firstShown(line.getByRole("button", { name: "Open Settings" }))), "Open Settings after one end");
      });
      await start();
      await until(async () => (await status())?.twice === true, 60_000, "stopped {twice:true}");
      must(JSON.stringify(await status()) === JSON.stringify({ twice: true }), `the status: ${JSON.stringify(await status())}`);
      await pictures(N, "stopped-twice", async (page) => {
        await hold(page);
        await go(page, N);
        await openMaster(page);
        const line = await visible(page.locator('[data-part="stopped-line"]'), "the stopped line");
        must(await firstShown(line.getByRole("button", { name: "Start again" })), "no Start again");
        must(await firstShown(line.getByRole("button", { name: "Open Settings" })), "no Open Settings");
      });
      // Open Settings opens the section of no terminal.
      const page = await newPage(N, "n9", false);
      await hold(page);
      await go(page, N);
      await openMaster(page);
      const line = await visible(page.locator('[data-part="stopped-line"]'), "the stopped line");
      appendFileSync(join(OUT, "console-n9.txt"), "mark: the press of Open Settings\n");
      await line.getByRole("button", { name: "Open Settings" }).click();
      await visible(page.locator('nav[aria-label="Settings sections"]'), "the Settings list");
      await visible(page.getByRole("button", { name: /^(Use terminals|Turn on)$/ }), "the no-terminal section");
      // The fake is fixed: Start again starts the master on its session and the line goes.
      rmSync(join(N.F, "dead-master"), { force: true });
      appendFileSync(join(OUT, "console-n9.txt"), "mark: the page again\n");
      await go(page, N);
      await openMaster(page);
      const mark = N.calls().length;
      const polls = [];
      page.on("response", (r) => { if (r.url().includes("/api/master/status")) void r.text().then((t) => polls.push(t.slice(-60))).catch(() => polls.push(`HTTP ${r.status()}`)); });
      await (await visible(page.locator('[data-part="stopped-line"]').getByRole("button", { name: "Start again" }), "Start again")).click();
      await until(() => hspawnOf(N.calls().slice(mark), MASTER).some((c) => c.includes(`--resume=${nSid.master}`)), 60_000, "the start with --resume on the same session");
      await until(async () => (await page.locator('[data-part="stopped-line"]').count()) === 0, 60_000, "the end of the stopped line")
        .catch(async (e) => {
          const r = N.recordOf(MASTER);
          throw new Fail(`${e.message}; the status: ${JSON.stringify((await N.api("GET", "/api/master/status")).json)}; the record: ${JSON.stringify({ status: r.status, quickEnds: r.quickEnds, host: r.host })}; the agent: ${JSON.stringify((await N.agent(MASTER))?.status)}; the page: ${JSON.stringify(await Promise.race([page.evaluate(() => ({ vis: document.visibilityState, line: document.querySelector('[data-part="stopped-line"]')?.textContent })), sleep(5000).then(() => "no answer in 5 s")]))}; its polls (${polls.length}): ${polls.slice(-3).join(" | ")}`);
        });
      await idle(N, MASTER);
      await closePage("n9");
    }, { needs: ["n1"] });
  }

  if (nWanted) {
    await steps.step("n99", "N: down; no holder, no fake claude and no scope of the run is left", async () => {
      if (KEEP) return "--keep: the instance stays up";
      await N.down();
      const r = await N.endHeadless();
      facts.nEnd = r;
      must(r.left === 0 && r.skipped === 0, `the end of the agents: ${JSON.stringify(r)}`);
      for (const u of FIXED_SCOPES) must(!(await isActive(u)), `${u} is active`);
      const left = pidsWith(`${N.R}/`).concat(pidsWith(`${N.F}/`));
      must(left.length === 0, `processes of the run: ${left.join(" ")}`);
    }, { needs: ["n0"] });
  }

  // ======================================================================= instance U
  if (uWanted) {
    await steps.step("u0", "U: up with basic protection; the server in its own user unit; the fake TUI and the stream fake behind one claude", async () => {
      await U.up();
      await U.pair();
      await U.script("down");
      U.isUp = false;
      // Scene 2: the 0 lines of an older release; else no value (on).
      U.settings(want(2) ? ["AGENT_HEADLESS_CHIEF=0", "AGENT_HEADLESS_LEADS=0"] : []);
      U.fakes();
      U.unitEnv();
      await U.startUnit();
      await U.openAll();
      await until(() => /\[headless\] /.test(U.logSince()), 30_000, "a [headless] line of the boot");
    }, { needs: [] });
  }

  if (want(2)) {
    await steps.step("u1", "U scene 2: with the two 0 lines, the master and two leads run in terminals (fake TUI); lead B is in a turn", async () => {
      // The two 0 lines: the boot names the workers only (the leads, the master and the Coordinator
      // keep their terminals, with no reason line).
      const boot = U.logSince().split("\n").filter((l) => l.startsWith("[headless]"));
      must(boot.includes("[headless] on: new workers start headless") && !boot.some((l) => /leads|fleet master/.test(l)), `the boot lines with the two 0 lines: ${boot.join(" | ")}`);
      must(ok(await U.api("POST", "/api/master")), "POST /api/master");
      for (const area of [UA, UB]) must(ok(await U.api("POST", "/api/leads", { area, repos: [] })), `POST /api/leads ${area}`);
      for (const id of [MASTER, lead(UA), lead(UB)]) {
        await until(() => UUID_RE.test(U.recordOf(id)?.sessionId ?? "") || null, 60_000, `the session id of ${id} (SessionStart of the fake TUI)`);
        must(U.tuiArgv(id).length === 1, `TUI starts of ${id}: ${U.tuiArgv(id).length}`);
        must(U.streamArgv(id).length === 0, `${id} started with no terminal`);
        must((await host(U, id)) !== "headless", `host of ${id}: headless`);
        must(U.dtachSocks(id).length === 1, `the terminal sockets of ${id}: ${U.dtachSocks(id).join(" ")}`);
        uSid[id] = U.recordOf(id).sessionId;
      }
      for (const id of [MASTER, lead(UA)]) {
        if ((await U.agent(id))?.status !== "idle") await U.hook(id, { hook_event_name: "Stop", last_assistant_message: "(quiet) ready" });
        await idle(U, id, 30_000);
      }
      await U.hook(lead(UB), { hook_event_name: "UserPromptSubmit" });
      await until(async () => (await U.agent(lead(UB)))?.status === "running", 15_000, "lead B in its turn");
    }, { needs: ["u0"] });

    await steps.step("u2", "U scene 2: the update: the 0 lines go, a page message and a Telegram line wait, restart; the master and lead A move with the same sessions; each waiting message one time; lead B moves when its turn ends", async () => {
      const pageMsg = { [MASTER]: { text: `waiting for the master ${TAG}`, msgId: randomUUID() }, [lead(UA)]: { text: `waiting for lead A ${TAG}`, msgId: randomUUID() } };
      await U.stopUnit();
      // The page's outbox: the try while the console is down fails, the message stays.
      for (const [id, m] of Object.entries(pageMsg)) {
        const t = await U.api("POST", `/api/agents/${id}/input`, { msgId: m.msgId, text: m.text }).then(() => "answered", () => "no answer");
        must(t === "no answer", `a message to ${id} while the console is down was answered`);
      }
      const tgText = `telegram during the update ${TAG}`;
      tgU.topic(TG_CHAT, TG_THREAD, tgText);
      U.settings([]);
      must(!/AGENT_HEADLESS/.test(read(`${U.R}/settings.env`)), "the 0 lines are still in the file");
      await U.startUnit();
      await until(() => U.logSince().includes(ALL_ON_LINE), 30_000, `line "${ALL_ON_LINE}"`);
      for (const id of [MASTER, lead(UA)]) {
        await until(() => U.streamArgv(id).some((a) => hasResume(a, uSid[id])), 90_000, `the start of ${id} with no terminal on its session`)
          .catch((e) => { throw new Fail(`${e.message}; its stream starts: ${U.streamArgv(id).join(" | ").slice(0, 300)}`); });
        await until(async () => (await host(U, id)) === "headless", 30_000, `host "headless" of ${id}`);
        must(U.recordOf(id).sessionId === uSid[id], `another session id of ${id}`);
        must(await isActive(U.scope(id)), `the scope of ${id} is not active`);
        await until(() => U.dtachSocks(id).length === 0, 30_000, `the end of the terminal of ${id}`);
      }
      // Lead B was in a turn at the restart: it keeps its terminal.
      must((await host(U, lead(UB))) !== "headless" && U.streamArgv(lead(UB)).length === 0, "lead B moved in its turn");
      must(U.dtachSocks(lead(UB)).length === 1, "lead B has no terminal");
      // The outbox sends again with the same msgId (two tries): one delivery each.
      for (const [id, m] of Object.entries(pageMsg)) {
        await idle(U, id);
        await sendTo(U, id, m.text, m.msgId);
        const again = await U.api("POST", `/api/agents/${id}/input`, { msgId: m.msgId, text: m.text });
        must(again.status < 500, `the second try to ${id}: HTTP ${again.status}`);
        await turnDone(U, id, m.text, 90_000);
      }
      // The Telegram line comes at the boot. A master in a terminal moves only after its screen is
      // quiet for 10 s (the redraw of a reattached terminal is output), so the line goes to its
      // terminal before the move or to its stream after it: one time in all.
      const tgTimes = () => reads(U, MASTER, tgText) + times(U.tuiInput(MASTER), tgText);
      await until(() => tgTimes() >= 1, 120_000, "the Telegram line in the master's terminal or stream");
      facts.uTelegramWent = reads(U, MASTER, tgText) ? "stream" : "terminal";
      if (facts.uTelegramWent === "stream") await claudeHooks(U, MASTER, tgText, 10_000, "the Telegram line in the master's stream");
      await idle(U, MASTER);
      await sleep(5000);
      for (const [id, m] of Object.entries(pageMsg)) {
        must(reads(U, id, m.text) === 1, `the waiting message of ${id} went ${reads(U, id, m.text)} times`);
        must(!U.tuiInput(id).includes(m.text), `the waiting message of ${id} went to its terminal`);
      }
      must(tgTimes() === 1, `the Telegram line: ${reads(U, MASTER, tgText)} time(s) in the stream, ${times(U.tuiInput(MASTER), tgText)} in the terminal`);
      // The Thread | Terminal switch stays: in the header on the desktop, in the "more" menu on the
      // phone (AgentPane onBack).
      await pictures(U, "terminal-still", async (page, phone) => {
        await go(page, U);
        await openLead(page, UB);
        if (!phone) {
          await visible(page.getByRole("group", { name: "Agent view" }), "the Thread/Terminal switch of lead B");
          await visible(page.getByRole("group", { name: "Agent view" }).getByRole("button", { name: "Terminal" }), "the Terminal button of lead B");
          return;
        }
        const more = page.getByRole("button", { name: "More", exact: true });
        const menu = page.getByRole("menu", { name: "Agent actions" });
        await until(async () => { if (await firstShown(menu)) return true; await (await firstShown(more))?.click({ timeout: 3000 }).catch(() => {}); await sleep(500); return Boolean(await firstShown(menu)); }, 30_000, "the menu of lead B");
        const items = (await menu.getByRole("menuitemradio").allTextContents()).map((t) => t.trim());
        must(items.includes("Thread") && items.includes("Terminal"), `the phone menu of lead B: ${items.join(" | ")}`);
      });
      await pictures(U, "settings-on", async (page) => {
        await go(page, U);
        await openSection(page, "Agents with no terminal");
        await visible(page.getByRole("button", { name: "Use terminals" }), "Use terminals");
      });
      // Lead B ends its turn: the check of the boot move (each 5 s) moves it once it is idle and its
      // screen is quiet, with no console restart and no press.
      const pidB = await U.mainPid();
      await U.hook(lead(UB), { hook_event_name: "Stop", last_assistant_message: "(quiet) done" });
      await idle(U, lead(UB), 20_000);
      await until(() => U.streamArgv(lead(UB)).some((a) => hasResume(a, uSid[lead(UB)])), 90_000, "the start of lead B with no terminal on its session after its turn");
      await until(async () => (await host(U, lead(UB))) === "headless", 30_000, `host "headless" of lead B`);
      must(U.recordOf(lead(UB)).sessionId === uSid[lead(UB)], "another session id of lead B");
      must((await U.mainPid()) === pidB, "the console restarted for the move of lead B");
      await until(() => U.dtachSocks(lead(UB)).length === 0, 30_000, "the end of the terminal of lead B");
    }, { needs: ["u1"] });
  }

  if (uWanted && (want(1) || want(3))) {
    await steps.step("u3", "U: the master, the Coordinator and a lead run with no terminal", async () => {
      if (!U.recordOf(MASTER)) must(ok(await U.api("POST", "/api/master")), "POST /api/master");
      if (!U.recordOf(lead(UA))) must(ok(await U.api("POST", "/api/leads", { area: UA, repos: [] })), `POST /api/leads ${UA}`);
      for (const id of [MASTER, lead(UA)]) {
        await until(async () => (await host(U, id)) === "headless", 90_000, `host "headless" of ${id}`);
        await idle(U, id);
        uSid[id] = UUID_RE.test(U.recordOf(id)?.sessionId ?? "") ? U.recordOf(id).sessionId : await firstTurn(U, id);
      }
    }, { needs: ["u0"] });
  }

  if (want(1)) {
    await steps.step("u4", "U scene 1: the usage-limit stop puts the master in the limit ticket's rows; Continue starts it again on the same session", async () => {
      await sendTo(U, MASTER, `[fake limit] at the limit ${TAG}`);
      const ticket = await until(async () => {
        const q = await U.api("GET", "/api/queue");
        return (q.json?.items ?? []).find((i) => i.kind === "limit" && (i.limit?.rows ?? []).some((r) => r.agentId === MASTER && r.room === true));
      }, 90_000, "the master in a row of the limit ticket, with room").catch(async (e) => {
        const q = await U.api("GET", "/api/queue");
        throw new Fail(`${e.message}; limit items: ${JSON.stringify((q.json?.items ?? []).filter((i) => i.kind === "limit").map((i) => i.limit)).slice(0, 400)}`);
      });
      facts.uLimitTitle = ticket.title;
      const row = ticket.limit.rows.find((r) => r.agentId === MASTER);
      const before = U.streamArgv(MASTER).length;
      const p = await U.api("POST", `/api/queue/${ticket.id}/limit`, { row: row.tag, act: "continue" });
      must(ok(p), `POST /api/queue/${ticket.id}/limit continue: HTTP ${p.status} ${p.text.slice(0, 200)}`);
      await until(() => U.streamArgv(MASTER).slice(before).some((a) => hasResume(a, uSid[MASTER])), 60_000, "the start with --resume on the same session");
      await idle(U, MASTER);
      must(U.recordOf(MASTER).sessionId === uSid[MASTER], "another session id after Continue");
      const text = `after Continue ${TAG}`;
      await sendTo(U, MASTER, text);
      await turnDone(U, MASTER, text, 90_000);
      await U.hook(MASTER, { hook_event_name: "Stop", last_assistant_message: "(quiet) ok" });
    }, { needs: ["u3"] });
  }

  if (want(3)) {
    await steps.step("u5", "U scene 3: Use terminals: the file gets the three 0; the restart waits for the end of the master's turn; the agents go back to terminals on their sessions", async () => {
      await idle(U, MASTER);
      const busy = `[fake sleep=40000] long turn ${TAG}`;
      await sendTo(U, MASTER, busy);
      await until(async () => (await U.agent(MASTER))?.status === "running", 20_000, "the master in its turn");
      const pid0 = await U.mainPid();
      const page = await newPage(U, "u5", false);
      await go(page, U);
      await openSection(page, "Agents with no terminal");
      const answer = page.waitForResponse((r) => r.url().endsWith("/api/settings/no-terminal") && r.request().method() === "POST", { timeout: 60_000 });
      await (await visible(page.getByRole("button", { name: "Use terminals" }), "Use terminals")).click();
      const res = await (await answer).json();
      facts.uOffAnswer = res;
      must(res.ok === true && res.waits === true, `the answer of Use terminals: ${JSON.stringify(res)}`);
      const keys = U.settingsKeys();
      must(keys.AGENT_HEADLESS === "0" && keys.AGENT_HEADLESS_LEADS === "0" && keys.AGENT_HEADLESS_CHIEF === "0", `the file: ${JSON.stringify(keys)}`);
      U.markLog();
      await closePage("u5");
      // In the turn: no restart.
      await holds(async () => (await U.agent(MASTER))?.status !== "running" || (await U.mainPid()) === pid0, 15_000, "the console restarted in the turn");
      must((await U.agent(MASTER))?.status === "running", "the turn ended too soon for the check");
      must((await U.mainPid()) === pid0, "the console restarted in the turn");
      await until(async () => (await U.mainPid()) !== pid0 && (await U.mainPid()) > 0, 120_000, "the restart after the turn");
      await U.waitUp();
      for (const id of [MASTER, lead(UA)]) {
        await until(() => U.tuiArgv(id).some((a) => hasResume(a, uSid[id])), 90_000, `the start of ${id} in a terminal on its session`)
          .catch((e) => { throw new Fail(`${e.message}; its TUI starts: ${U.tuiArgv(id).map((a) => a.join(" ")).join(" | ").slice(0, 300)}`); });
        await until(async () => (await host(U, id)) !== "headless", 30_000, `the terminal host of ${id}`);
        must(U.recordOf(id).sessionId === uSid[id], `another session id of ${id}`);
        await until(async () => !(await isActive(U.scope(id))), 30_000, `the end of the scope of ${id}`);
      }
      await pictures(U, "settings-off", async (p) => {
        await go(p, U);
        await openSection(p, "Agents with no terminal");
        await visible(p.getByRole("button", { name: "Turn on" }), "Turn on");
      });
    }, { needs: ["u3"] });

    await steps.step("u6", "U scene 3: Turn on: the console restarts; the master and the lead run with no terminal again on their sessions", async () => {
      for (const id of [MASTER, lead(UA)]) {
        if ((await U.agent(id))?.status !== "idle") await U.hook(id, { hook_event_name: "Stop", last_assistant_message: "(quiet) ready" });
        await idle(U, id, 30_000);
      }
      const pid0 = await U.mainPid();
      const before = Object.fromEntries([MASTER, lead(UA)].map((id) => [id, U.streamArgv(id).length]));
      const page = await newPage(U, "u6", false);
      await go(page, U);
      await openSection(page, "Agents with no terminal");
      const answer = page.waitForResponse((r) => r.url().endsWith("/api/settings/no-terminal") && r.request().method() === "POST", { timeout: 60_000 });
      await (await visible(page.getByRole("button", { name: "Turn on" }), "Turn on")).click();
      const res = await (await answer).json();
      must(res.ok === true, `the answer of Turn on: ${JSON.stringify(res)}`);
      await closePage("u6");
      U.markLog();
      await until(async () => (await U.mainPid()) !== pid0 && (await U.mainPid()) > 0, 120_000, "the restart");
      await U.waitUp();
      for (const id of [MASTER, lead(UA)]) {
        await until(() => U.streamArgv(id).slice(before[id]).some((a) => hasResume(a, uSid[id])), 90_000, `the start of ${id} with no terminal on its session`);
        await until(async () => (await host(U, id)) === "headless", 30_000, `host "headless" of ${id}`);
        must(U.recordOf(id).sessionId === uSid[id], `another session id of ${id}`);
      }
    }, { needs: ["u5"] });
  }

  if (uWanted) {
    await steps.step("u99", "U: the unit, the scopes and the terminals of the run stop; no process of the run is left", async () => {
      if (KEEP) return "--keep: the instance stays up";
      const r = await U.endAll();
      facts.uEnd = r;
      for (const u of [UNIT, `${RESTART_UNIT}.timer`, `${RESTART_UNIT}.service`, ...U.runIds().map((id) => U.scope(id))]) must(!(await isActive(u)), `${u} is active`);
      await sleep(1000);
      const left = pidsWith(`${U.R}/`);
      must(left.length === 0, `processes of the run: ${left.join(" ")}`);
    }, { needs: ["u0"] });
  }
} finally {
  await endAll();
}

console.log(JSON.stringify(facts, null, 1).slice(0, 3000));
console.log(steps.table());
if (KEEP) console.log(`--keep: N ${N.R} (port ${N.port}), U ${U.R} (port ${U.port}, unit ${UNIT})`);
if (!steps.failed() && !KEEP) rmSync(OUT, { recursive: true, force: true });
else console.log(`output: ${OUT}`);
process.exit(steps.failed() ? 1 : 0);
