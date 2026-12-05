#!/usr/bin/env node
// scripts/path-test/onesignin.mjs — the instance proofs of the one Claude sign-in (piece S): real
// console processes (scripts/chief-instance.sh, strong protection with made-up uids), a fake root
// helper and the fake claude. Nothing here runs a real Claude, and no instance reaches the live
// console or its data: each one has its own root /tmp/chief-osi-<a|b>-<tag>, its own port and
// its own data dirs.
//
//   node scripts/path-test/onesignin.mjs [--keep] [--shots <folder>] [--out <folder>] [--only n]
//
// Instance A: the fake helper WITH the one sign-in verbs (fakes/agent-exec-onesignin).
// Instance B: the fake helper of today (fakes/agent-exec-old), with the switch on.
// Instance N (the steps n0 and up; `--only n` runs only these): the one sign-in WITH agents that
// have no terminal (AGENT_HEADLESS=1, AGENT_HEADLESS_LEADS=1, AGENT_HEADLESS_CHIEF=1; A and B have 0). The fake helper of instance A gets
// its knob (headless.conf): its h-verbs go to the fake helper of the unit tests
// (server/agents/testdata/headless/fake-helper.mjs), which starts the real holder.sh with the
// fake `claude -p` (fake-stream-claude.mjs). As in the product, each holder runs in a transient
// scope of the systemd user manager (agent-headless-<id>.scope, a real `systemd-run --user`): the
// run stops the scopes of its own ids at its end and checks that no holder and no fake Claude
// is left.
// The switch (CLAUDE_ONE_SIGN_IN) and the root copy of Claude that the gate reads come from the
// node shim (fakes/node-onesignin + fakes/onesignin-preload.mjs): the instance script writes a
// fixed list of keys. The browser part needs playwright-core (CHOIBOT_TEST_PLAYWRIGHT, as the
// path test). `--shots`: the pictures of the cards. `--keep`: the instances stay up at the end.
// FAKE_ARGV: unset or `contract` (the default), the one argv mode of the fake helper's
// spawn-claude and hspawn-claude (see fakes/agent-exec-onesignin): only the forms of the piece H
// contract (`--resume=<uuid>`, `--append-system-prompt=<text>`, `-- <prompt>`). Any other value
// (also the old `today`): exit 2.
// Exit code 0: each step passed. 1: a step failed (the output folder stays). 2: no browser, or a
// bad FAKE_ARGV.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Fail, REPO, Steps, findPlaywright, must, run, sleep } from "./lib/harness.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const KEEP = args.includes("--keep");
const SHOTS = opt("--shots");
const TAG = `${Date.now().toString(36)}${process.pid.toString(36)}`;
const OUT = opt("--out") ?? `/tmp/choibot-onesignin-${TAG}`;
const ONLY = opt("--only");
if (ONLY !== undefined && ONLY !== "n") {
  console.error("--only takes n (the steps of instance N).");
  process.exit(2);
}

const INST = join(REPO, "scripts/chief-instance.sh");
const FAKES = join(REPO, "scripts/path-test/fakes");
// The marks of the run: a made-up token (the fake claude's `setup-token` prints it) and the
// made-up e-mail of the fake helper's `claude-auth --token status`. Built from parts, so no
// file of the repo holds the whole token.
const MARK_TOKEN = `sk-ant-oat01-${"MARKER"}TOKEN${"0".repeat(70)}`;
const MARK_MAIL = "marker-one@example.invalid";
// A distinct part of the token: a text that the console cuts (64, 200 or 300 characters) holds it.
const MARK_PART = ["MARKER", "TOKEN"].join("");
const ARGV_MODE = process.env.FAKE_ARGV || "contract";
if (ARGV_MODE !== "contract") {
  console.error("FAKE_ARGV must be unset or contract (the contract forms are the only argv mode).");
  process.exit(2);
}
// The line of a mint in the console log, after the token is read (claudemint.ts).
const MINT_READ_LINE = "[accounts] Claude one sign-in the token is read";
const NOT_IN_TEXT = "Claude is not logged in on your server.";
const CODE = "fake-code-abcdef12#state";
const ONE_TOP = "One sign-in for your lead and your helpers.";
const ONE_LABEL = "Your lead and your helpers";
const NOT_MINE = "Not my account";
const UID_AGENT = "4242", UID_CHIEF = "4243";
const SWEEP_RE = /^\[sign-in\] removed \d+ old sign-in folder\(s\)$/;
const OLD_HELPER_LINE = "[sign-in] one Claude sign-in not available: helper has no claude-token; two sign-ins as today";
const LAUNCH_VERBS = new Set(["spawn", "spawn-claude", "hspawn", "hspawn-claude", "attach", "session-ensure"]);
// Instance N: the fake helper and the fake `claude -p` of the unit tests, the real holder, and the
// product's name rule of a holder's scope (DEFAULT_UNIT_PREFIX + the id + ".scope").
const HEADLESS_FAKES = join(REPO, "server/agents/testdata/headless");
const HOLDER = join(REPO, "server/agents/headless/holder.sh");
const UNIT_PREFIX = /^export const DEFAULT_UNIT_PREFIX = "([A-Za-z0-9_-]+)";$/m.exec(readFileSync(join(REPO, "server/agents/headless/local.ts"), "utf8"))?.[1];
if (!UNIT_PREFIX) {
  console.error("No DEFAULT_UNIT_PREFIX in server/agents/headless/local.ts.");
  process.exit(2);
}
// The area of the lead of instance N: its id (and so its scope) is of this run only.
const N_AREA = `osin${TAG}`.slice(0, 32);
// A turn that still runs when the console is up again (n3, n4: this time at least, and more on a
// slow machine, from the time of the restart of n0), and one that ends while it is down (n5).
const TURN_MS = 30_000, SHORT_TURN_MS = 20_000;

// An answer of the routes that took the call (200, or 202 for a start or a stop).
const ok = (r) => r.status >= 200 && r.status < 300;
const tail = (t, n = 30) => String(t ?? "").split("\n").slice(-n).join("\n");
const signInLines = (log) => log.split("\n").filter((l) => l.startsWith("[sign-in]"));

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

// The pids of the processes of this user whose env holds `needle` (a data dir of one instance).
function pidsWithEnv(needle) {
  const out = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try { if (readFileSync(`/proc/${d}/environ`).includes(needle)) out.push(Number(d)); } catch { /* gone, or not ours */ }
  }
  return out;
}

// A copy of the fakes for one instance: its own state folder (FAKE_STATE = <copy>/state).
function fakesCopy(name, helper) {
  const F = join(OUT, name);
  mkdirSync(join(F, "state"), { recursive: true, mode: 0o700 });
  for (const f of ["agent-sudo", helper, "node-onesignin", "onesignin-preload.mjs", "root-claude"]) {
    copyFileSync(join(FAKES, f), join(F, f));
    chmodSync(join(F, f), f.endsWith(".mjs") ? 0o644 : 0o755);
  }
  return F;
}

// The start time of a living process (field 22 of its stat line): null when it is gone or a zombie.
function startOf(pid) {
  try {
    const t = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = t.slice(t.lastIndexOf(") ") + 2).split(" ");
    return f[0] === "Z" ? null : f[19];
  } catch { return null; }
}
// A process file of a session folder of the fake helper (`holder` or `pid`): its pid and its start
// time, or null.
function procIn(dir, name) {
  let t;
  try { t = readFileSync(join(dir, name), "utf8"); } catch { return null; }
  const [pid, start] = t.trim().split(" ");
  const n = Number(pid);
  return Number.isInteger(n) && n > 1 && start ? { pid: n, start } : null;
}
// The same process still (a pid that another process took has another start time).
const lives = (p) => p !== null && startOf(p.pid) === p.start;

class Inst {
  // `o.headless`: agents with no terminal (instance N).
  constructor(name, helper, o = {}) {
    this.name = name;
    this.R = `/tmp/chief-osi-${name}-${TAG}`;
    this.F = fakesCopy(`fakes-${name}`, helper);
    this.helper = helper;
    this.headless = o.headless === true;
    if (this.headless) this.headlessConf();
    this.port = 0;
    this.user = null;
    this.isUp = false;
    this.boots = {};
  }

  env() {
    const R = this.R;
    return {
      PATH: process.env.PATH, LANG: "C.UTF-8", HOME: process.env.HOME,
      CHIEF_AGENT_UID: UID_AGENT, CHIEF_PERSISTENT_UID: UID_CHIEF,
      AGENT_SUDO_BIN: join(this.F, "agent-sudo"), AGENT_EXEC_HELPER: join(this.F, this.helper),
      AGENT_CLAUDE_CONFIG_DIR: `${R}/claude-agent`, AGENT_CHIEF_CLAUDE_CONFIG_DIR: `${R}/claude-chief`,
      AGENT_CHIEF_DTACH_DIR: `${R}/dtach-chief`, AGENT_HOME_ROOT: `${R}/homes`,
      // The instance script writes this key (the switch of headless leads goes through the shim).
      ...(this.headless ? { AGENT_HEADLESS: "1" } : {}),
    };
  }

  // The knob of the fake helper for each account (fakes/agent-exec-onesignin, headless.conf): the
  // conf of the unit tests' fake helper. Each account has its own folder of sessions (0700); the
  // `claude` of AGENT_PATH is the fake `claude -p`, which also writes its session file.
  headlessConf() {
    const tools = join(this.F, "tools");
    mkdirSync(tools, { recursive: true });
    mkdirSync(join(this.F, "fakelog"), { recursive: true });
    writeFileSync(join(tools, "claude"), `#!/bin/sh\nFAKE_TRANSCRIPT=1 exec '${process.execPath}' '${join(HEADLESS_FAKES, "fake-stream-claude.mjs")}' "$@"\n`);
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
  // The session folder of a headless agent at the fake helper (a lead runs as the second account).
  sessionDir(id) { return join(this.F, `headless-${id.startsWith("lead-") ? UID_CHIEF : UID_AGENT}`, id); }
  // The ids that the fake helper has a session folder of.
  sessionIds() {
    const ids = [];
    for (const uid of [UID_AGENT, UID_CHIEF]) {
      try { ids.push(...readdirSync(join(this.F, `headless-${uid}`)).filter((n) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(n))); } catch { /* no folder */ }
    }
    return ids;
  }
  // The holders and the fake Claude processes of this instance that live.
  headlessProcs() {
    const out = [];
    for (const id of this.sessionIds()) {
      for (const name of ["holder", "pid"]) {
        const p = procIn(this.sessionDir(id), name);
        if (lives(p)) out.push({ id, name, pid: p.pid });
      }
    }
    return out;
  }
  // The scopes of this instance's ids that the user manager still has as active.
  async scopesLive() {
    const live = [];
    for (const id of this.sessionIds()) {
      const unit = `${UNIT_PREFIX}${id}.scope`;
      if ((await run("systemctl", ["--user", "is-active", unit])).out.trim() === "active") live.push(unit);
    }
    return live;
  }
  // The end of the headless agents of this instance (a holder outlives the console): the scopes
  // of its own ids stop, then each process that still lives is killed by its pid from the session
  // folders (a holder with its process group). Counts only.
  async endHeadless() {
    if (!this.headless) return { ids: 0, killed: 0, left: 0 };
    const ids = this.sessionIds();
    for (const id of ids) await run("systemctl", ["--user", "stop", `${UNIT_PREFIX}${id}.scope`], { timeoutMs: 30_000 });
    let killed = 0;
    for (const p of this.headlessProcs()) {
      try { process.kill(p.name === "holder" ? -p.pid : p.pid, "SIGKILL"); killed += 1; } catch { /* gone */ }
    }
    await until(() => this.headlessProcs().length === 0, 15_000, "end of the holders").catch(() => {});
    return { ids: ids.length, killed, left: this.headlessProcs().length };
  }

  async script(verb) {
    const r = await run(INST, [verb, this.R], { env: this.env(), cwd: REPO, timeoutMs: 300_000 });
    must(r.code === 0, `chief-instance.sh ${verb}: exit ${r.code}\n${tail(r.out)}`);
    return r.out;
  }

  envGet(key) {
    const line = readFileSync(`${this.R}/instance.env`, "utf8").split("\n").find((l) => l.startsWith(`${key}=`));
    return line ? line.slice(key.length + 1) : "";
  }

  async up() {
    must(!existsSync(this.R), `${this.R} exists`);
    const out = await this.script("up");
    this.isUp = true;
    // The port is the one line of stdout that is only a number (run() puts stderr after it).
    this.port = Number(out.split("\n").filter((l) => /^\d+$/.test(l.trim())).pop());
    must(this.port > 0, `up: no port in its output\n${tail(out)}`);
    must(this.port !== 3100, "up gave port 3100 (the live console)");
  }

  log() { try { return readFileSync(`${this.R}/log/server.log`, "utf8"); } catch { return ""; } }
  // The log of a boot is kept: the next start empties server.log.
  saveBoot(name) { const t = this.log(); this.boots[name] = t; writeFileSync(join(OUT, `${this.name}-${name}.log`), t, { mode: 0o600 }); return t; }
  stateLines(f) { try { return readFileSync(join(this.F, "state", f), "utf8").split("\n").filter(Boolean); } catch { return []; } }
  calls() { return this.stateLines("calls.log"); }
  exits() { return this.stateLines("exits.log"); }
  // The Claude launches that passed every check of the fake helper, and its refusals (names only).
  accepted() { return this.stateLines("accepted.log"); }
  refusals() { return this.stateLines("refusals.log"); }
  probes() { return this.calls().filter((l) => / probe$/.test(l)).length; }
  tokenFile(uid) { return join(this.F, "state", uid, "token"); }
  // The `off` word of the mint record (R33): undefined = no field, null = no record. Only the word.
  recordOff() {
    try { const r = JSON.parse(readFileSync(`${this.R}/data/choibot/claude-token.json`, "utf8")); return Object.prototype.hasOwnProperty.call(r, "off") ? String(r.off) : undefined; } catch { return null; }
  }
  mintDirs() { try { return readdirSync(`${this.R}/data/choibot`).filter((n) => /^mint-[0-9a-f]{16}$/.test(n)); } catch { return []; } }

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

  // The switch and the stand-in of the root copy of Claude, through the node shim.
  shim(on) {
    copyFileSync(join(this.F, "node-onesignin"), `${this.R}/bin/node`);
    chmodSync(`${this.R}/bin/node`, 0o755);
    const lines = [
      ...(on ? ["CLAUDE_ONE_SIGN_IN=1"] : []),
      // No value would mean on: instances A and B keep their terminals with 0 (instance N: 1; its
      // AGENT_HEADLESS=1 comes from env()).
      ...(this.headless ? ["AGENT_HEADLESS_LEADS=1", "AGENT_HEADLESS_CHIEF=1"] : ["AGENT_HEADLESS=0", "AGENT_HEADLESS_LEADS=0", "AGENT_HEADLESS_CHIEF=0"]),
      `NODE_OPTIONS=--import=${join(this.F, "onesignin-preload.mjs")}`,
      "ONESIGNIN_ROOT_CLAUDE_FROM=/usr/local/lib/choibot/bin/claude",
      `ONESIGNIN_ROOT_CLAUDE=${join(this.F, "root-claude")}`,
    ];
    writeFileSync(`${this.R}/onesignin.env`, `${lines.join("\n")}\n`, { mode: 0o600 });
  }

  // The instance script writes fake-claude.env again on each up/restart: the token of the mint
  // is added after each one (that file holds it, and the scan of proof 1 leaves it out).
  mintToken() { appendFileSync(`${this.R}/fake-claude.env`, `CHIEF_FAKE_MINT_TOKEN=${MARK_TOKEN}\n`); }

  // The chief homes folder that the root step of strong protection makes (strong-setup): the
  // leads and the Coordinator need it. Mode 3770, a group of this user that is not the group of
  // the homes folder.
  chiefHomes() {
    const homes = `${this.R}/homes`;
    const g = process.getgroups().find((x) => x !== statSync(homes).gid);
    must(g !== undefined, "this user has no second group for the chief homes folder");
    mkdirSync(`${homes}/chief`, { recursive: true });
    return run("sh", ["-c", `chgrp ${g} "$1" && chmod 3770 "$1"`, "sh", `${homes}/chief`]).then((r) => must(r.code === 0, `chief homes: ${r.out}`));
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
    const pids = [...new Set([...r.out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])))];
    return pids;
  }

  async portFree() { return (await run("ss", ["-ltnH", `sport = :${this.port}`])).out.trim() === ""; }

  // A start as the instance script's start_server does it (the same env -i of instance.env, the
  // same argv): after the pairing, /api/agents with no header is 401, so `restart` cannot see
  // the start. This one waits for 200 as the user.
  async startByHand() {
    must(await this.portFree(), `port ${this.port} is in use`);
    const envv = readFileSync(`${this.R}/instance.env`, "utf8").split("\n").filter((l) => l.length > 0);
    const fd = openSync(`${this.R}/log/server.log`, "w");
    const child = spawn("setsid", ["-w", "env", "-i", ...envv, "./node_modules/.bin/tsx", "server/index.ts"], { cwd: REPO, stdio: ["ignore", fd, fd], detached: true });
    closeSync(fd);
    child.unref();
    let exited = false;
    child.on("exit", () => { exited = true; });
    await until(async () => {
      if (exited) throw new Fail(`the server exited during boot\n${tail(this.log())}`);
      return ok(await this.api("GET", "/api/agents"));
    }, 180_000, "200 from /api/agents").catch((e) => {
      // The child is detached: its process group is only its own (setsid). None of it stays.
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
      throw e;
    });
    const pids = await this.listener();
    must(pids.length === 1, `listeners on :${this.port}: ${pids.join(" ")}`);
    writeFileSync(`${this.R}/server.pid`, `${pids[0]}\n`);
    this.isUp = true;
  }

  serverPid() {
    const pid = Number(readFileSync(`${this.R}/server.pid`, "utf8").trim());
    // The pid is this root's server: its env holds this root's data dir.
    must(pid > 1 && readFileSync(`/proc/${pid}/environ`).includes(`AGENT_DATA_DIR=${this.R}/agents`), `server.pid ${pid} is not this instance's server`);
    return pid;
  }

  // `name`: the whole log of the boot that ends here is kept under that name (the next start
  // empties server.log).
  async stop(signal, name) {
    process.kill(this.serverPid(), signal);
    await until(() => this.portFree(), 60_000, `free port ${this.port}`);
    // A kill -9 leaves the agents' processes to end by themselves (their terminal is gone).
    await until(() => pidsWithEnv(`AGENT_DATA_DIR=${this.R}/agents`).length === 0, 30_000, "end of the processes of the instance");
    if (name) this.saveBoot(name);
  }

  async down() {
    if (!this.isUp) return;
    await this.script("down");
    this.isUp = false;
  }
}

// --------------------------------------------------------------------------------- the run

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
const A = new Inst("a", "agent-exec-onesignin");
const B = new Inst("b", "agent-exec-old");
const N = new Inst("n", "agent-exec-onesignin", { headless: true });
// `--only n`: the steps of instance N only (n0, n1, …).
if (ONLY === "n") {
  const step = steps.step.bind(steps);
  steps.step = (id, ...rest) => (/^n\d+$/.test(id) ? step(id, ...rest) : Promise.resolve());
}
steps.logs.set("server A", () => tail(A.log(), 40));
steps.logs.set("helper A", () => tail(A.calls().join("\n"), 40));
steps.logs.set("server B", () => tail(B.log(), 40));
steps.logs.set("helper B", () => tail(B.calls().join("\n"), 40));
steps.logs.set("server N", () => tail(N.log(), 40));
steps.logs.set("helper N", () => tail(N.calls().join("\n"), 40));

let browser = null;
const events = { text: "", stop: null };
// What an agent pass reads: no answer may hold the token or the e-mail (proof 1).
const agentLeaks = [];
const facts = {};

// The SSE stream of the user, kept in memory and in a file of the run (proof 1 scans it).
function readEvents(I) {
  const ac = new AbortController();
  events.stop = () => ac.abort();
  void (async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${I.port}/api/events`, { headers: { "x-choibot-user": I.user }, signal: ac.signal });
      const dec = new TextDecoder();
      for await (const chunk of r.body) {
        const t = dec.decode(chunk, { stream: true });
        events.text += t;
        appendFileSync(join(OUT, "events-a.txt"), t, { mode: 0o600 });
      }
    } catch { /* aborted, or the server stopped */ }
  })();
}

function recordOf(I, file) { return JSON.parse(readFileSync(join(I.R, "agents", file), "utf8")); }

// The pass of an agent (its hook token), read here and never printed.
function passOf(I, id) { const rec = recordOf(I, `${id}.json`); return { agent: id, token: rec.hookToken }; }

// What an agent pass reads (proof 1). First the positive control: the pass works (each agent
// reads its own record; a lead also reads the list of agents, a route of its level only; the
// list leaves out the persistent agents). Then each read, also a refused one (403): no answer
// may hold a mark.
const PASS_PATHS = ["/api/agents", "/api/accounts", "/api/accounts/login", "/api/setup/steps", "/api/queue", "/api/reminders", "/api/cron/jobs"];
async function agentReads(I, id, when) {
  const who = passOf(I, id);
  const own = await I.api("GET", `/api/agents/${id}`, undefined, who);
  must(own.status === 200 && own.json?.id === id, `${when}: GET /api/agents/${id} with its own pass: HTTP ${own.status}${own.json?.id === id ? "" : ", not its record"}`);
  if (id.startsWith("lead-")) {
    const list = await I.api("GET", "/api/agents", undefined, who);
    must(list.status === 200 && Array.isArray(list.json?.sessions), `${when}: GET /api/agents with the pass of ${id}: HTTP ${list.status}`);
  }
  const answers = {};
  for (const path of [`/api/agents/${id}`, ...PASS_PATHS]) {
    const r = await I.api("GET", path, undefined, who);
    answers[r.status] = (answers[r.status] ?? 0) + 1;
    if (r.text.includes(MARK_MAIL)) agentLeaks.push(`${when}: GET ${path} with the pass of ${id} (HTTP ${r.status}) has the e-mail`);
    if (r.text.includes(MARK_PART)) agentLeaks.push(`${when}: GET ${path} with the pass of ${id} (HTTP ${r.status}) has a part of the token`);
  }
  (facts.passReads ??= {})[`${when}, ${id.startsWith("lead-") ? id : "worker"}`] = answers;
}

// The env of each process of an instance (its server, the fake helper's processes and what they
// start): no mark. Only counts go out, never a text of an env.
const envLeaks = [];
function envScan(I, when) {
  const server = pidsWithEnv(`AGENT_DATA_DIR=${I.R}/agents`);
  const helper = pidsWithEnv(`FAKE_STATE=${I.F}/state`);
  const pids = [...new Set([...server, ...helper])];
  let hits = 0;
  for (const p of pids) {
    try { const e = readFileSync(`/proc/${p}/environ`); if (e.includes(MARK_PART) || e.includes(MARK_MAIL)) hits++; } catch { /* gone */ }
  }
  if (hits) envLeaks.push(`${when}: ${hits} of ${pids.length} processes have a mark in their env`);
  return { pids: pids.length, helper: helper.length, hits };
}

// The accepted launches of one uid and verb whose target holds `needle`.
const acceptedOf = (lines, uid, verb, needle) => lines.filter((l) => l.startsWith(`uid=${uid} accepted ${verb} `) && l.includes(needle));
// The refusals of the fake helper (names only), for a message.
const refusalNote = (I) => { const r = I.refusals(); return r.length ? `; refusals of the fake helper:\n${r.slice(-10).join("\n")}` : ""; };
const withRefusals = (I) => (e) => { throw new Fail(`${e.message}${refusalNote(I)}`); };

async function mintByApi(I) {
  const a = await I.api("POST", "/api/accounts/default/login", {});
  must(ok(a) && a.json?.state === "waiting" && a.json?.one === true, `POST /api/accounts/default/login: HTTP ${a.status} ${a.text.slice(0, 300)}`);
  must(I.mintDirs().length === 1, `mint folders while it waits: ${I.mintDirs().length}`);
  const b = await I.api("POST", "/api/accounts/login/code", { code: CODE });
  must(ok(b), `POST /api/accounts/login/code: HTTP ${b.status} ${b.text.slice(0, 300)}`);
  return until(async () => {
    const s = await I.api("GET", "/api/accounts/login");
    if (s.json?.state === "failed") throw new Fail(`the mint failed: ${s.text.slice(0, 300)}`);
    return s.json?.state === "done" ? s.json : null;
  }, 60_000, "done state of the mint");
}

// The helper lines after a mark (a count of lines).
const callsAfter = (I, mark) => I.calls().slice(mark);
const launchesOf = (lines, needle) => lines.filter((l) => LAUNCH_VERBS.has(l.split(" ")[1]) && l.includes(needle));

// ---- instance N: agents with no terminal ----
const AVAILABLE_LINE = "[sign-in] one Claude sign-in for your lead and your helpers: available";
// The launch calls of one id at the fake helper (`uid=<uid> <verb> <id> …`).
const launchesOfId = (lines, id) => lines.filter((l) => { const f = l.split(" "); return LAUNCH_VERBS.has(f[1]) && f[2] === id; });
// The holder and the fake Claude of a headless agent, each as "<pid> <start time>" (from its
// session folder; a process that does not live is "none").
function procsOf(I, id) {
  const one = (name) => { const p = procIn(I.sessionDir(id), name); return lives(p) ? `${p.pid} ${p.start}` : "none"; };
  return { holder: one("holder"), tool: one("pid") };
}
const sameProcs = (a, b) => a.holder !== "none" && a.tool !== "none" && a.holder === b.holder && a.tool === b.tool;
// The messages that the fake Claude of an id read (FAKE_LOG: one JSON line per input line).
function fakeRead(I, id, text) {
  let t = "";
  try { t = readFileSync(join(I.F, "fakelog", `${id}.fake.log`), "utf8"); } catch { /* none yet */ }
  return t.split("\n").filter((l) => l.includes(JSON.stringify(text).slice(1, -1))).length;
}
// The thread of an agent as its page reads it (the session file through the helper's read verb).
async function threadOf(I, id) {
  const r = await I.api("GET", `/api/agents/${id}/thread`);
  must(ok(r), `GET /api/agents/${id}/thread: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return r.json?.ok === true ? { items: r.json.items ?? [], status: r.json.status } : { items: [], status: r.json?.status, reason: r.json?.reason };
}
const inThread = (t, kind, text) => t.items.filter((i) => i.kind === kind && i.text === text).length;
const replyOf = (text) => `echo: ${text.slice(0, 40)}`;
// A message to an agent, as the composer sends it. The fake Claude posts no hook: the hook of a
// taken message (the record then says "running", as with Claude) is posted here. No Stop hook is
// posted: the console sees the end of the turn in the stream. ONE msgId for all tries of one
// message, as the page's outbox sends it: a try that the console took but did not answer in time
// is then not a second message (`fakeRead` and `oneTime` count the deliveries).
async function sendTo(I, id, text, msgId = randomUUID()) {
  const r = await until(async () => {
    const a = await I.api("POST", `/api/agents/${id}/input`, { msgId, text });
    if (a.status === 409) return null;
    return a;
  }, 30_000, `a message to ${id} is taken`);
  must(ok(r) && r.json?.delivered === true, `POST /api/agents/${id}/input: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  const h = await I.api("POST", `/api/agents/${id}/hook?token=${encodeURIComponent(recordOf(I, `${id}.json`).hookToken)}`, { hook_event_name: "UserPromptSubmit" }, null);
  must(ok(h), `the hook of the taken message: HTTP ${h.status}`);
}
// The ends of the turn of a message in the holder's output file (the result line of the fake Claude).
function resultsOf(I, id, text) {
  let t = "";
  try { t = readFileSync(join(I.sessionDir(id), "out.jsonl"), "utf8"); } catch { /* none yet */ }
  return t.split("\n").filter((l) => l.includes('"type":"result"') && l.includes(JSON.stringify(replyOf(text)).slice(1, -1))).length;
}
// The turn of a message ended: the status is idle (the console's answer) and the result line is in
// the holder's stream file. The reply in the thread is a positive control only: the fake Claude
// writes it to the session file at the START of the turn. The test posts `UserPromptSubmit` itself
// (sendTo) and no Stop hook: idle comes from the console's read of the stream.
async function turnDone(I, id, text, ms) {
  let last = null;
  await until(async () => {
    const rec = await I.api("GET", `/api/agents/${id}`);
    last = await threadOf(I, id);
    return rec.json?.status === "idle" && resultsOf(I, id, text) > 0 && inThread(last, "assistant", replyOf(text)) > 0;
  }, ms, `end of the turn of ${id}`).catch((e) => { throw new Fail(`${e.message}; the thread: status=${last?.status} reason=${last?.reason ?? "-"} items=${last?.items.length}`); });
  // A second copy of the reply would come late: one more look after a short time.
  await sleep(1500);
  return threadOf(I, id);
}
// One message, one turn: the fake read it one time, and the thread has the message and its reply
// one time.
function oneTime(I, id, text, t, what) {
  const read = fakeRead(I, id, text), ends = resultsOf(I, id, text), user = inThread(t, "user", text), reply = inThread(t, "assistant", replyOf(text));
  must(read === 1 && ends === 1 && user === 1 && reply === 1, `${what}: the fake Claude read the message ${read} time(s) and ended its turn ${ends} time(s); the thread has the message ${user} time(s) and the reply ${reply} time(s)`);
}
// The time of a turn that is longer than a stop with a boot (two times the restart of n0, and a
// reserve), from 30 s to 2 min.
const longTurnMs = () => Math.min(120_000, Math.max(TURN_MS, 2 * (facts.nRestartMs ?? 0) + 15_000));
// n3, n4, n5: the console stops in a turn of the worker and starts again. `ms` is the time of the
// turn; `endsDown`: the turn ends while the console is down.
async function restartInTurn(signal, name, ms, endsDown) {
  const id = facts.nWorker, lead = `lead-${N_AREA}`;
  const text = `[fake sleep=${ms}] ${name} ${TAG}`;
  const before = procsOf(N, id), leadBefore = procsOf(N, lead);
  must(before.holder !== "none" && before.tool !== "none", `before the turn: holder=${before.holder} fake Claude=${before.tool}`);
  const mark = N.calls().length;
  await sendTo(N, id, text);
  await until(() => fakeRead(N, id, text) === 1, 60_000, "the fake Claude read the message");
  await until(async () => (await N.api("GET", `/api/agents/${id}`)).json?.status === "running", 60_000, "the worker is in its turn");
  const sent = Date.now();
  await N.stop(signal, `boot-${name}`);
  const stopMs = Date.now() - sent;
  const down = procsOf(N, id);
  must(sameProcs(before, down), `with the console down: holder ${before.holder} → ${down.holder}, fake Claude ${before.tool} → ${down.tool}`);
  if (endsDown) {
    // The turn still runs at the moment the console is down, and the record still says "running":
    // so idle after the boot is a change that the console makes.
    must(resultsOf(N, id, text) === 0, "the turn ended before the console was down: this run does not prove n5");
    const kept = recordOf(N, `${id}.json`).status;
    must(kept === "running", `the worker's record with the console down: status ${kept}`);
    // The end of the turn is in the holder's output file, and the console is still down.
    await until(() => resultsOf(N, id, text) === 1, ms + 20_000, "end of the turn in the holder's output while the console is down");
    must(await N.portFree(), "the console is up before the end of the turn");
  }
  await N.startByHand();
  const bootMs = Date.now() - sent;
  if (!endsDown) {
    // The turn still runs with the console up again: no end yet, and the worker is not idle.
    const rec = await N.api("GET", `/api/agents/${id}`);
    must(resultsOf(N, id, text) === 0, `the turn (${ms} ms) ended before the console was up again (${bootMs} ms after the stop): this run does not prove a restart in a turn`);
    must(rec.json?.status === "running", `the worker's status right after the boot in a turn: ${rec.json?.status}`);
  }
  const t = await turnDone(N, id, text, ms + 60_000);
  oneTime(N, id, text, t, `the turn of the restart (${name})`);
  const after = procsOf(N, id), leadAfter = procsOf(N, lead);
  must(sameProcs(before, after), `after the boot: holder ${before.holder} → ${after.holder}, fake Claude ${before.tool} → ${after.tool}`);
  must(sameProcs(leadBefore, leadAfter), `the lead after the boot: holder ${leadBefore.holder} → ${leadAfter.holder}, fake Claude ${leadBefore.tool} → ${leadAfter.tool}`);
  // The next message goes one time.
  const next = `[fake sleep=4000] next ${name} ${TAG}`;
  await sendTo(N, id, next);
  oneTime(N, id, next, await turnDone(N, id, next, 60_000), `the next message (${name})`);
  // No second launch: the console found the holders again. Each of the two messages went to the
  // helper one time.
  const calls = callsAfter(N, mark);
  const again = [...launchesOfId(calls, id), ...launchesOfId(calls, lead)];
  must(again.length === 0, `launch calls after the restart:\n${again.join("\n").slice(0, 600)}`);
  const sends = calls.filter((l) => l === `uid=${UID_AGENT} hsend ${id}`).length;
  must(sends === 2, `hsend calls for the two messages: ${sends}`);
  const boot = N.log();
  const rec = boot.split("\n").filter((l) => l.startsWith("[reconcile] "));
  must(rec.length === 1 && /\bresumed=0 cold=0 alive=2 failed=0\b/.test(rec[0]), `the [reconcile] line of the boot: ${rec.join(" | ") || "none"}`);
  must(boot.includes(AVAILABLE_LINE) && !boot.includes(OLD_HELPER_LINE), `the [sign-in] lines of the boot:\n${signInLines(boot).join("\n")}`);
  // With the one sign-in the fleet master and the Coordinator also start with no terminal.
  must(boot.includes("[headless] on: new workers and leads, the fleet master and the Coordinator start headless (both accounts)"), `the [headless] lines of the boot:\n${boot.split("\n").filter((l) => l.startsWith("[headless]")).join("\n")}`);
  // Times only: the stop, and the stop with the boot (the time of the turn is `ms`).
  return { stopMs, bootMs };
}

// ---- instance N: recurring runs, the sign-out and the new sign-in (n6 to n11) ----
// The recurring task of this run. The test writes its spec by hand and runs the runner by hand,
// as the unit does. It makes NO task through the page or the routes of the instance: those write
// unit files under the real HOME and call the real `systemctl --user` (bin/lib/cron.ts).
const JOB = `osi-${TAG}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
const UUID_FORM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Each call of the fake helper that starts something (an agent in each form, also the plain
// verbs; a recurring run; a one-shot read): the launch verbs with no `attach` and no
// `session-ensure` (they start nothing), and the two verbs of a run.
const START_VERBS = new Set([...[...LAUNCH_VERBS].filter((v) => v !== "attach" && v !== "session-ensure"), "claude-task", "claude-print"]);
const startCalls = (lines) => lines.filter((l) => START_VERBS.has(l.split(" ")[1]));
const taskCalls = (lines) => lines.filter((l) => l.split(" ")[1] === "claude-task");
// The starts of one agent with no terminal.
const hspawnOf = (lines, id) => lines.filter((l) => { const f = l.split(" "); return f[1] === "hspawn-claude" && f[2] === id; });
// The names in the unit folder of the real user, and one level below (names only, no content).
function unitNames() {
  const root = join(process.env.HOME ?? "/nonexistent", ".config/systemd/user");
  const out = [];
  let top = [];
  try { top = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of top) {
    out.push(d.name);
    if (!d.isDirectory()) continue;
    try { for (const n of readdirSync(join(root, d.name))) out.push(`${d.name}/${n}`); } catch { /* not readable */ }
  }
  return out.sort();
}
const unitsBefore = unitNames();
const cronFile = (...parts) => join(N.R, "cron", ...parts);
const jsonOf = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const lastRun = () => jsonOf(cronFile("runs", JOB, "last.json"));
const runMark = () => jsonOf(cronFile("runs", JOB, "running.json"));
// The runner as its unit starts it (deploy/cron-job.service): a clean env with the settings of
// the instance only. The node of the instance carries the switch of the one sign-in.
const runnerArgv = () => ["-i", ...readFileSync(`${N.R}/instance.env`, "utf8").split("\n").filter((l) => l.length > 0), `${N.R}/bin/node`, "bin/cron-runner.mjs", JOB];
const runJob = () => run("env", runnerArgv(), { cwd: REPO, timeoutMs: 240_000 });
// The runner processes of instance N (its data folder is in their env).
function runnerProcs() {
  return pidsWithEnv(`CRON_DATA_DIR=${N.R}/cron`).filter((p) => { try { return readFileSync(`/proc/${p}/cmdline`, "utf8").includes("cron-runner.mjs"); } catch { return false; } });
}
// The hand run touches nothing of the real user: each path that the runner uses is of the run.
function runnerIsOfTheRun() {
  must(N.envGet("CHIEF_ENABLED") === "1", `CHIEF_ENABLED of instance N: ${N.envGet("CHIEF_ENABLED")}`);
  for (const k of ["AGENT_SUDO_BIN", "AGENT_EXEC_HELPER"]) must(String(N.envGet(k) ?? "").startsWith(`${N.F}/`), `${k} of instance N is not a fake of this run`);
  for (const k of ["CLAUDE_CODE_EXECUTABLE", "HOME", "CRON_DATA_DIR", "XDG_DATA_HOME", "WORKSPACE_DIR"]) must(String(N.envGet(k) ?? "").startsWith(`${N.R}/`), `${k} of instance N is not under its root`);
  must(existsSync(`${N.R}/bin/node`), "no node of the instance with the switch of the one sign-in");
  // The runner calls the console on PORT (its notice): only the port of this instance.
  const port = String(N.envGet("PORT") ?? "");
  must(N.port > 0 && N.port !== 3100 && port === String(N.port), `PORT of instance N is not the port of this instance: ${port || "none"}`);
}
// One hand run with no hold: one `claude-task --token` call and no start of an agent. Returns
// the record of the run.
async function oneRun(what, before) {
  const mark = N.calls().length;
  const r = await runJob();
  // The runner ends with exit 0 for each result of a run: exit 0 says only that the runner did
  // its work to the end. The record of the run carries the result (the callers read it).
  must(r.code === 0, `the runner did not come to its end (${what}): exit ${r.code} (0 for each result; the record carries the result)\n${tail(r.out, 8)}`);
  const calls = callsAfter(N, mark), tasks = taskCalls(calls);
  must(tasks.length === 1 && tasks[0].startsWith(`uid=${UID_AGENT} claude-task --token `), `the claude-task calls of the run (${what}): ${tasks.length}\n${tasks.map((l) => l.slice(0, 120)).join("\n")}`);
  const last = lastRun();
  must(last && typeof last.startedAt === "number" && last.startedAt !== before, `the record of the run (${what}): ${JSON.stringify(last).slice(0, 300)}`);
  must(runMark() === null, `the mark of a run in progress is still there (${what})`);
  must(runnerProcs().length === 0, `a runner process is left (${what})`);
  return { last, calls };
}
// The run in the answer of the route that the page reads, and its row on the page.
async function runShown(page, startedAt, what) {
  const api = await until(async () => {
    const r = await N.api("GET", `/api/cron/jobs/${JOB}/runs`);
    return r.json?.runs?.find((u) => u.startedAt === startedAt) ?? null;
  }, 30_000, `the run in GET /api/cron/jobs/${JOB}/runs (${what})`);
  await openTask(page);
  const row = await visible(page.locator(`[data-task-page="${JOB}"] [data-run="${startedAt}"]`), `the row of the run on the Recurring page (${what})`, 60_000);
  return { api, row, state: await row.getAttribute("data-state") };
}
// One page of instance N for the steps n6 to n10.
let nPage = null;
async function pageN() { nPage ??= await newPage(N, "n", false); return nPage; }
// The page of the task: the route of a link to a task (`#recurring=<name>`). No press.
async function openTask(page) {
  const there = page.locator(`[data-task-page="${JOB}"]`);
  if (await firstShown(there)) return there;
  await page.evaluate((h) => { location.hash = h; }, `recurring=${JOB}`);
  await visible(there, "the page of the recurring task", 60_000);
  return there;
}
// The two agents of instance N, with the session id of each before the sign-out.
const nSid = {};
const nAgents = () => [[facts.nWorker, UID_AGENT, "the worker"], [`lead-${N_AREA}`, UID_CHIEF, "the lead"]];
const nStatus = async (id) => (await N.api("GET", `/api/agents/${id}`)).json?.status;
// The message of n8 (refused while the worker waits for the sign-in) with its one id.
const nKept = { id: randomUUID(), text: `after the sign-out ${TAG}` };

// Each regular file under the folders, with the parts of the marks it holds.
function scan(dirs, skip) {
  const hits = [];
  const walk = (p) => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) { let names = []; try { names = readdirSync(p); } catch { hits.push(`${p}: not readable`); return; } for (const n of names) walk(join(p, n)); return; }
    if (!st.isFile() || skip(p)) return;
    let buf;
    try { buf = readFileSync(p); } catch { hits.push(`${p}: not readable`); return; }
    if (buf.includes(MARK_PART)) hits.push(`${p}: ${buf.includes(MARK_TOKEN) ? "the token" : "a part of the token"}`);
    if (buf.includes(MARK_MAIL)) hits.push(`${p}: the e-mail`);
  };
  for (const d of dirs) walk(d);
  return hits;
}

async function newPage(I, name, phone) {
  browser ??= await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
    : { viewport: { width: 1280, height: 860 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("choibot.userToken", t); } catch { /* none */ } }, I.user);
  const page = await ctx.newPage();
  // The errors of the page go to OUT/console-<name>.txt (the report names them).
  const note = (line) => { try { appendFileSync(join(OUT, `console-${name}.txt`), `${line}\n`); } catch { /* none */ } };
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") note(`${m.type()}: ${m.text()}`); });
  page.on("pageerror", (e) => note(`pageerror: ${e.message}`));
  steps.pages.set(name, page);
  await page.goto(`http://127.0.0.1:${I.port}/`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  // The dev server's own badge (Next.js) is not part of the page: the pictures leave it out.
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  return page;
}

// The first visible element of a locator.
async function visible(loc, what, ms = 60_000) {
  return until(async () => {
    const n = await loc.count();
    for (let i = 0; i < n; i++) if (await loc.nth(i).isVisible()) return loc.nth(i);
    return null;
  }, ms, what);
}

async function firstShown(loc) {
  const n = await loc.count().catch(() => 0);
  for (let i = 0; i < n; i++) if (await loc.nth(i).isVisible().catch(() => false)) return loc.nth(i);
  return null;
}

// The list of Settings, then the row `label`. On the phone the home turns into the Set-up screen
// once the console says that set-up is the home (a fetch after the first render), so a press can
// miss: each round presses what shows now (Settings, else Back) until the list shows.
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

async function claudeRow(page) {
  const row = await visible(page.locator('[data-step="claude"]'), "the Log in to Claude row of Set-up");
  const head = row.locator("button[aria-expanded]").first();
  if ((await head.count()) && (await head.getAttribute("aria-expanded")) === "false") await head.click();
  return row;
}

// Ctrl-C or a stop: the instances go down and their roots go away.
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      events.stop?.();
      if (browser) await browser.close().catch(() => {});
      for (const I of [A, B, N]) {
        if (I.isUp) await I.down().catch(() => {});
        await I.endHeadless().catch(() => {});
        if (existsSync(I.R)) rmSync(I.R, { recursive: true, force: true });
      }
      process.exit(130);
    })();
  });
}

try {
  // ------------------------------------------------------------------ the fake helper itself
  // The contract mode of the fake helper runs here directly, with no console, once with FAKE_ARGV
  // unset and once with FAKE_ARGV=contract: the one-word forms and `-- <prompt>` pass; today's
  // two-word forms and a bare last prompt give exit 2; any other FAKE_ARGV (also `today`) gives
  // exit 2 before any check.
  await steps.step("f0", "the fake helper: its contract argv mode and its refusals (self check)", async () => {
    const dir = join(OUT, "self");
    const st = join(dir, "state");
    mkdirSync(join(st, UID_AGENT), { recursive: true, mode: 0o700 });
    const settings = join(dir, "settings.json");
    writeFileSync(settings, "{}\n");
    const tok = join(st, UID_AGENT, "token");
    writeFileSync(tok, "self-check\n", { mode: 0o600 });
    const sid = "0b1c2d3e-1111-4222-8333-123456789abc";
    const fake = join(FAKES, "agent-exec-onesignin");
    // argv undefined: no FAKE_ARGV in the env.
    const go = (argv, a, extra = {}) => spawnSync(fake, a, { env: { PATH: process.env.PATH, LANG: "C.UTF-8", FAKE_STATE: st, FAKE_UID: UID_AGENT, ...(argv === undefined ? {} : { FAKE_ARGV: argv }), ...extra }, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    const sc = (...a) => ["spawn-claude", "/self.sock", dir, "-", "--", ...a];
    const hs = (...a) => ["hspawn-claude", "self1", dir, "-", "--", ...a];
    const cases = [
      [0, "the one-word forms, then -- <prompt>", sc("--model", "opus", "--effort", "high", "--append-system-prompt=Be brief.", "--dangerously-skip-permissions", "--system-prompt-snapshot", "off", "--setting-sources", "user", "--settings", settings, `--resume=${sid}`, "--", "hello there")],
      [0, "no prompt", sc("--dangerously-skip-permissions", `--resume=${sid}`)],
      [0, "hspawn-claude with the one-word forms", hs("--disallowedTools", "Task,Bash", `--resume=${sid}`, "--append-system-prompt=Be brief.")],
      [2, "the two-word --resume", sc("--resume", sid)],
      [2, "the two-word --append-system-prompt", sc("--append-system-prompt", "Be brief.")],
      [2, "a bare last prompt (no -- in front)", sc("--dangerously-skip-permissions", "hello there")],
      [2, "today's builder argv (two-word forms, a bare last prompt)", sc("--append-system-prompt", "Be brief.", "--dangerously-skip-permissions", "--resume", sid, "hello there")],
      [2, "a session id in capital letters", sc(`--resume=${sid.toUpperCase()}`)],
      [2, "-- that is not the second-last word", sc("--", "hello there", "--model", "opus")],
      [2, "a prompt for hspawn-claude", hs("--", "hello there")],
      [2, "a prompt of one small word", sc("--", "doctor")],
      [2, "a flag two times", sc("--model", "opus", "--model", "opus")],
      [2, "--bare", sc("--bare")],
      [2, "a key name in the env", sc("--dangerously-skip-permissions"), { ANTHROPIC_API_KEY: "" }],
      // As the real helper (LC_ALL=C): a C1 character (U+0085, the bytes C2 85) is no control
      // character, and a prompt of white space only passes (the console never sends one).
      [0, "U+0085 in the system text and in the prompt", sc("--append-system-prompt=Be\u0085brief.", "--", "hello\u0085there")],
      [0, "a prompt of white space only", sc("--dangerously-skip-permissions", "--", " \t\n ")],
      [2, "a control character (ESC) in the prompt", sc("--", "hello\x1bthere you")],
      [2, "a word with a leading - that is no flag name (its refusal line says <prompt>)", sc("-x secret words")],
    ];
    const MODES = [undefined, "contract"];
    const bad = [];
    for (const argv of MODES) {
      for (const [want, what, a, extra] of cases) {
        const r = go(argv, a, extra);
        if (r.status !== want) bad.push(`FAKE_ARGV=${argv ?? "(unset)"}: ${what}: exit ${r.status}, wanted ${want}`);
      }
    }
    // Any other mode: exit 2 with its line, before any check (no accepted line, no refusal line).
    for (const argv of ["today", "other"]) {
      for (const a of [sc("--dangerously-skip-permissions"), sc("--append-system-prompt", "Be brief.", "--resume", sid, "hello there")]) {
        const r = go(argv, a);
        if (r.status !== 2 || !r.stderr.toString().includes("FAKE_ARGV must be unset or contract")) bad.push(`FAKE_ARGV=${argv}: exit ${r.status}, wanted 2 and the FAKE_ARGV line`);
      }
    }
    // The token-refused knob (env or state file): with a token, the not-signed-in answer.
    const who = (extra) => go(undefined, ["claude-auth", "--token", "status"], extra);
    const okWho = who();
    if (okWho.status !== 0 || JSON.parse(okWho.stdout.toString() || "{}").loggedIn !== true) bad.push(`token: claude-auth --token status exit ${okWho.status}, wanted 0 and loggedIn true`);
    for (const [what, extra] of [["FAKE_TOKEN_REFUSED=1", { FAKE_TOKEN_REFUSED: "1" }], ["the state file token-refused", null]]) {
      if (!extra) writeFileSync(join(st, "token-refused"), "");
      const r = who(extra ?? {});
      if (r.status !== 1 || r.stdout.toString().trim() !== '{"loggedIn":false}') bad.push(`${what}: claude-auth --token status exit ${r.status}, wanted 1 and {"loggedIn":false}`);
      if (!extra) rmSync(join(st, "token-refused"));
    }
    rmSync(tok);
    const r78 = go("contract", sc("--dangerously-skip-permissions"));
    if (r78.status !== 78) bad.push(`no token: spawn-claude exit ${r78.status}, wanted 78`);
    const a78 = go("contract", ["claude-auth", "--token", "status"]);
    if (a78.status !== 78 || a78.stdout.length !== 0) bad.push(`no token: claude-auth --token status exit ${a78.status} with ${a78.stdout.length} bytes on stdout, wanted 78 and none`);
    const lines = (f) => { try { return readFileSync(join(st, f), "utf8").split("\n").filter(Boolean); } catch { return []; } };
    const passes = cases.filter((c) => c[0] === 0).length * MODES.length;
    const accepted = lines("accepted.log").length;
    const refused = lines("refusals.log");
    if (accepted !== passes) bad.push(`accepted lines: ${accepted}, wanted ${passes}`);
    if (refused.length !== cases.length * MODES.length - passes) bad.push(`refusal lines: ${refused.length}, wanted ${cases.length * MODES.length - passes}`);
    if (!refused.some((l) => l.endsWith("a key name in the caller's environment: ANTHROPIC_API_KEY"))) bad.push("no refusal line names ANTHROPIC_API_KEY");
    // A refusal line holds a flag name or a fixed word, never a value or a prompt text.
    if (refused.some((l) => l.includes("secret"))) bad.push("a refusal line holds a word of a refused value");
    // <prompt>: the bare last prompt, the one small word, the ESC prompt and the "-x secret words" word.
    const asPrompt = refused.filter((l) => l.endsWith("not a flag of the Claude verbs: <prompt>")).length;
    if (asPrompt !== 4 * MODES.length) bad.push(`refusal lines that say <prompt>: ${asPrompt}, wanted ${4 * MODES.length}`);
    must(bad.length === 0, bad.join("\n"));
    facts.self = { cases: cases.length * MODES.length + 4 + 5, accepted, refusals: refused.length };
    rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------------ instance A
  await steps.step("s1", "instance A: up with the switch off (today's boot)", async () => {
    await A.up();
    await sleep(5000);
    facts.probes1 = A.probes();
    A.saveBoot("boot1");
    await A.chiefHomes();
  });

  await steps.step("s2", "instance A: restart with the switch on", async () => {
    // The calls of boot 1 (switch off) end here (proof 7).
    facts.calls1 = A.calls().length;
    A.shim(true);
    const before = A.probes();
    await A.script("restart");
    A.mintToken();
    const line = "[sign-in] one Claude sign-in for your lead and your helpers: available";
    await until(() => A.log().includes(line), 20_000, `line "${line}" in boot 2`).catch((e) => { throw new Fail(`${e.message}; the [sign-in] lines:\n${signInLines(A.log()).join("\n")}`); });
    A.saveBoot("boot2");
    facts.probes2 = A.probes() - before;
  }, { needs: ["s1"] });

  await steps.step("s3", "instance A: pair a device as the user", () => A.pair(), { needs: ["s2"] });

  await steps.step("p2", "instance: kill -9 during a mint, then restart → no mint folder", async () => {
    const a = await A.api("POST", "/api/accounts/default/login", {});
    must(ok(a) && a.json?.state === "waiting" && a.json?.one === true, `POST /api/accounts/default/login: HTTP ${a.status} ${a.text.slice(0, 300)}`);
    must(A.mintDirs().length === 1, `mint folders while it waits: ${A.mintDirs().length}`);
    await A.stop("SIGKILL", "boot2-full");
    must(A.mintDirs().length === 1, "the mint folder went away with the kill (the proof needs it to stay)");
    // A folder of another name shape is not a mint's: the sweep keeps it (M5).
    mkdirSync(`${A.R}/data/choibot/mint-notes`, { recursive: true });
    writeFileSync(`${A.R}/data/choibot/mint-notes/keep`, "x\n");
    const before = A.probes();
    await A.startByHand();
    await until(() => signInLines(A.log()).some((l) => SWEEP_RE.test(l)), 20_000, "sweep line in boot 3").catch((e) => { throw new Fail(`${e.message}; the [sign-in] lines:\n${signInLines(A.log()).join("\n")}`); });
    A.saveBoot("boot3");
    facts.probes3 = A.probes() - before;
    must(A.mintDirs().length === 0, `mint folders after the restart: ${A.mintDirs().join(" ")}`);
    must(existsSync(`${A.R}/data/choibot/mint-notes/keep`), "the sweep removed the folder mint-notes");
    const s = await A.api("GET", "/api/accounts/login");
    must(s.json?.state !== "waiting" && s.json?.state !== "checking", `the login state after the restart: ${s.text.slice(0, 200)}`);
  }, { needs: ["s3"] });

  await steps.step("s4", "instance A: two leads, then one of them removed; the event stream is read", async () => {
    for (const area of ["osikeep", "osigone"]) {
      const r = await A.api("POST", "/api/leads", { area, repos: [] });
      must(ok(r), `POST /api/leads ${area}: HTTP ${r.status} ${r.text.slice(0, 300)}`);
    }
    const rm = await A.api("POST", "/api/leads/osigone/remove", {});
    must(ok(rm) && rm.json?.ok === true, `remove osigone: HTTP ${rm.status} ${rm.text.slice(0, 200)}`);
    must(typeof recordOf(A, "lead-osigone.json").removedAt === "number", "the record of osigone has no removedAt");
    must(launchesOf(A.calls(), "osigone").length === 0, "a launch of osigone before the mint");
    readEvents(A);
    await sleep(500);
  }, { needs: ["p2"] });

  await steps.step("s5", "instance A: the one sign-in through the routes (mint 1)", async () => {
    facts.mint1 = A.calls().length;
    facts.acc1 = A.accepted().length;
    const done = await mintByApi(A);
    must(done.one === true && done.email === MARK_MAIL, `the done state: one=${done.one} email=${done.email === MARK_MAIL ? "the marker" : done.email}`);
    must(A.mintDirs().length === 0, `mint folders after the mint: ${A.mintDirs().join(" ")}`);
    for (const uid of [UID_AGENT, UID_CHIEF]) must(existsSync(A.tokenFile(uid)), `no token of uid ${uid} at the fake helper`);
    const acc = await A.api("GET", "/api/accounts");
    const rows = acc.json?.accounts ?? [];
    must(rows.length === 1 && rows[0].one === true && rows[0].loggedIn === true && acc.json?.oneSignIn?.active === true, `GET /api/accounts after the mint: ${acc.text.slice(0, 400)}`);
  }, { needs: ["s4"] });

  await steps.step("p6", "instance: a lead with removedAt is never started by a mint", async () => {
    const after = () => callsAfter(A, facts.mint1);
    await until(() => launchesOf(after(), "choibot-lead-osikeep.sock").some((l) => l.startsWith(`uid=${UID_CHIEF} spawn-claude `)), 60_000, "spawn-claude of the lead osikeep (uid 4243)");
    // A call is not a start: the fake helper writes "accepted" only after each check passed.
    await until(() => acceptedOf(A.accepted().slice(facts.acc1), UID_CHIEF, "spawn-claude", "choibot-lead-osikeep.sock").length > 0, 30_000, "accepted spawn-claude of the lead osikeep").catch(withRefusals(A));
    await sleep(3000);
    const gone = launchesOf(A.calls(), "osigone");
    must(gone.length === 0, `launches of the removed lead:\n${gone.join("\n").slice(0, 600)}`);
    must(A.accepted().filter((l) => l.includes("osigone")).length === 0, "an accepted launch of the removed lead");
    facts.acceptedP6 = acceptedOf(A.accepted(), UID_CHIEF, "spawn-claude", "choibot-lead-osikeep.sock").length;
  }, { needs: ["s5"] });

  await steps.step("p5", "instance: after the mint, a new Claude launch uses the token verb", async () => {
    const mark = A.calls().length;
    const w = await A.api("POST", "/api/agents", { prompt: "hello there" });
    must(ok(w) && typeof w.json?.id === "string", `POST /api/agents: HTTP ${w.status} ${w.text.slice(0, 300)}`);
    const id = w.json.id;
    facts.worker = id;
    const sock = `choibot-${id}.sock`;
    await until(() => launchesOf(callsAfter(A, mark), sock).some((l) => l.startsWith(`uid=${UID_AGENT} spawn-claude `)), 60_000, `spawn-claude of ${id}`);
    const plain = launchesOf(callsAfter(A, mark), sock).filter((l) => l.startsWith(`uid=${UID_AGENT} spawn `));
    must(plain.length === 0, `a plain spawn of the new agent:\n${plain.join("\n").slice(0, 400)}`);
    await until(() => acceptedOf(A.accepted(), UID_AGENT, "spawn-claude", sock).length > 0, 30_000, `accepted spawn-claude of ${id}`).catch(withRefusals(A));
    facts.acceptedWorker = acceptedOf(A.accepted(), UID_AGENT, "spawn-claude", sock).length;
    await agentReads(A, id, "after mint 1");
    await agentReads(A, "lead-osikeep", "after mint 1");
    facts.env1 = envScan(A, "after mint 1");
    must(facts.env1.helper >= 1, `no process of the fake helper to scan after mint 1 (${JSON.stringify(facts.env1)})`);
    // The sign-out signs out only when no agent works: each started agent stops its turn (the
    // Stop hook of a fake Claude), and the worker is stopped.
    for (const f of readdirSync(join(A.R, "agents")).filter((n) => n.endsWith(".json"))) {
      const rec = recordOf(A, f);
      if (typeof rec.hookToken !== "string" || typeof rec.id !== "string") continue;
      await A.api("POST", `/api/agents/${rec.id}/hook?token=${encodeURIComponent(rec.hookToken)}`, { hook_event_name: "Stop" }, null);
    }
    const st = await A.api("POST", `/api/agents/${id}/stop`, {});
    must(ok(st), `stop ${id}: HTTP ${st.status} ${st.text.slice(0, 200)}`);
    const out = A.calls().length;
    const so = await until(async () => {
      const r = await A.api("POST", "/api/accounts/default/logout", {});
      return r.json?.signedOut === true ? r : (r.json?.why === "busy" ? null : (() => { throw new Fail(`sign-out: HTTP ${r.status} ${r.text.slice(0, 300)}`); })());
    }, 20_000, "sign-out (it stays busy)");
    must(ok(so), `sign-out: HTTP ${so.status}`);
    const clears = callsAfter(A, out).filter((l) => / claude-token clear$/.test(l)).map((l) => l.split(" ")[0]).sort();
    must(clears.join(",") === `uid=${UID_AGENT},uid=${UID_CHIEF}`, `claude-token clear calls: ${clears.join(",") || "none"}`);
    for (const uid of [UID_AGENT, UID_CHIEF]) must(!existsSync(A.tokenFile(uid)), `the token of uid ${uid} is still at the fake helper`);
    // What the user reads after the sign-out: the one row says signed out, and the Set-up step
    // asks for a sign-in (not "Could not check": the token status of the helper decides it).
    const acc = await A.api("GET", "/api/accounts");
    const rows = acc.json?.accounts ?? [];
    facts.outAccounts = { status: acc.status, active: acc.json?.oneSignIn?.active, rows: rows.map((r) => ({ id: r.id, one: r.one, loggedIn: r.loggedIn, email: r.email === null ? null : "a value" })) };
    must(ok(acc) && rows.length === 1 && rows[0].one === true && rows[0].loggedIn === false && rows[0].email === null && acc.json?.oneSignIn?.active === true, `GET /api/accounts after the sign-out: ${JSON.stringify(facts.outAccounts)}`);
    let lastStep = null;
    await until(async () => {
      const r = await A.api("GET", "/api/setup/steps");
      const c = (r.json?.steps ?? []).find((x) => x.id === "claude");
      lastStep = { status: r.status, state: c?.state, text: c?.text };
      return ok(r) && c?.state === "todo" && c?.text === NOT_IN_TEXT;
    }, 20_000, "the Set-up step claude: todo, not logged in").catch((e) => { throw new Fail(`${e.message}; the last answer: ${JSON.stringify(lastStep)}`); });
    facts.outSetup = lastStep;
    const accMark = acceptedOf(A.accepted(), UID_AGENT, "spawn-claude", sock).length;
    const exitMark = A.exits().length;
    const launchMark = A.calls().length;
    const rs = await A.api("POST", `/api/agents/${id}/resume`, {});
    must(ok(rs), `resume ${id}: HTTP ${rs.status} ${rs.text.slice(0, 200)}`);
    await until(() => launchesOf(callsAfter(A, launchMark), sock).some((l) => l.startsWith(`uid=${UID_AGENT} spawn-claude `)), 30_000, `the next spawn-claude of ${id}`);
    await until(() => A.exits().slice(exitMark).includes(`uid=${UID_AGENT} spawn-claude 78`), 30_000, "exit 78 of the next launch").catch(withRefusals(A));
    must(acceptedOf(A.accepted(), UID_AGENT, "spawn-claude", sock).length === accMark, `an accepted launch of ${id} with no token`);
    const s = await until(async () => {
      const r = await A.api("GET", "/api/agents");
      const me = (r.json?.sessions ?? []).find((x) => x.id === id);
      return me?.waitsLogin?.one === true ? me : null;
    }, 30_000, `waitsLogin with one: true on ${id} in GET /api/agents`);
    facts.waits = JSON.stringify(s.waitsLogin);
  }, { needs: ["s5"] });

  await steps.step("s6", "instance A: a new lead waits for the one sign-in", async () => {
    const r = await A.api("POST", "/api/leads", { area: "osiwait", repos: [] });
    must(ok(r), `POST /api/leads osiwait: HTTP ${r.status} ${r.text.slice(0, 300)}`);
    await until(() => A.log().includes("lead-osiwait waits for the second sign-in"), 30_000, "the wait line of the lead osiwait");
  }, { needs: ["p5"] });

  await steps.step("v4", "picture 4: Settings › Leads, a lead that waits for the one sign-in", async () => {
    const page = await newPage(A, "desktop", false);
    await openSection(page, "Leads");
    const word = await visible(page.getByText("Waits for your Claude sign-in"), "the word Waits for your Claude sign-in", 120_000);
    await word.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot("one-sign-in-4.png") });
  }, { needs: ["s6"] });

  await steps.step("v1", "pictures 1-3 and mint 2 in the browser: the set-up card, the done card, Claude accounts", async () => {
    const mark = A.calls().length;
    const accMark = A.accepted().length;
    const page = steps.pages.get("desktop") ?? await newPage(A, "desktop", false);
    await openSection(page, "Set-up");
    const row = await claudeRow(page);
    await (await visible(row.getByRole("button", { name: "Log in to Claude", exact: true }), "the Log in to Claude button")).click();
    await visible(row.getByText(ONE_TOP, { exact: true }), "the top line of the one sign-in", 60_000);
    const card = row.locator('[data-part="claude-login"]').first();
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot("one-sign-in-1.png") });
    // The phone: a second page takes the waiting sign-in.
    const phone = await newPage(A, "phone", true);
    await openSection(phone, "Set-up");
    const prow = await claudeRow(phone);
    await visible(prow.getByText(ONE_TOP, { exact: true }), "the top line on the phone", 60_000);
    await prow.locator('[data-part="claude-login"]').first().scrollIntoViewIfNeeded();
    await phone.screenshot({ path: shot("one-sign-in-1-390.png") });
    await phone.context().close();
    steps.pages.delete("phone");
    // The code, then the done card. A step that is done folds closed in Set-up (SetupList), so
    // the code goes in through the card of Claude accounts: its card takes the same waiting
    // sign-in on mount (ClaudeLogin), and its done card stays until the user presses Done.
    await openSection(page, "Claude accounts");
    await (await visible(page.getByRole("button", { name: "Log in", exact: true }), "the Log in button of the one row")).click();
    await visible(page.getByText(ONE_TOP, { exact: true }), "the top line in Claude accounts", 60_000);
    await (await visible(page.getByLabel("Code of the Claude page"), "the code field in Claude accounts")).fill(CODE);
    await (await visible(page.getByRole("button", { name: "Finish", exact: true }), "the Finish button")).click();
    await visible(page.getByText(/^Signed in as /), "the done line Signed in as", 60_000);
    await visible(page.getByRole("button", { name: NOT_MINE, exact: true }), `the ${NOT_MINE} button`, 10_000);
    await sleep(800);
    const doneCard = await visible(page.locator('[data-part="claude-login"]'), "the done card");
    await doneCard.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot("one-sign-in-2.png") });
    await page.context().close();
    steps.pages.delete("desktop");
    // Claude accounts on a new page: the one row alone, with no card under it.
    const acc = await newPage(A, "accounts", false);
    await openSection(acc, "Claude accounts");
    await visible(acc.getByText(ONE_LABEL, { exact: true }), `the row ${ONE_LABEL}`, 60_000);
    await sleep(800);
    await acc.screenshot({ path: shot("one-sign-in-3.png") });
    await acc.context().close();
    steps.pages.delete("accounts");
    for (const uid of [UID_AGENT, UID_CHIEF]) must(existsSync(A.tokenFile(uid)), `no token of uid ${uid} after mint 2`);
    // After the second mint: the waiting lead starts, the removed one does not.
    await until(() => launchesOf(callsAfter(A, mark), "choibot-lead-osiwait.sock").some((l) => l.startsWith(`uid=${UID_CHIEF} spawn-claude `)), 60_000, "spawn-claude of the lead osiwait after mint 2");
    await until(() => acceptedOf(A.accepted().slice(accMark), UID_CHIEF, "spawn-claude", "choibot-lead-osiwait.sock").length > 0, 30_000, "accepted spawn-claude of the lead osiwait").catch(withRefusals(A));
    facts.acceptedV1 = acceptedOf(A.accepted(), UID_CHIEF, "spawn-claude", "choibot-lead-osiwait.sock").length;
    await sleep(3000);
    const gone = launchesOf(A.calls(), "osigone");
    must(gone.length === 0, `launches of the removed lead after mint 2:\n${gone.join("\n").slice(0, 600)}`);
    must(A.accepted().filter((l) => l.includes("osigone")).length === 0, "an accepted launch of the removed lead after mint 2");
    facts.env2 = envScan(A, "after mint 2");
    must(facts.env2.helper >= 1, `no process of the fake helper to scan after mint 2 (${JSON.stringify(facts.env2)})`);
    if (facts.worker) await agentReads(A, facts.worker, "after mint 2");
    await agentReads(A, "lead-osiwait", "after mint 2");
  }, { needs: ["s6"] });

  await steps.step("p8", "instance: Claude says the new token is not signed in (mint 3) → failed, both cleared, no record write, no logout", async () => {
    const recFile = `${A.R}/data/choibot/claude-token.json`;
    const before = readFileSync(recFile);
    const mark = A.calls().length;
    const knob = join(A.F, "state", "token-refused");
    writeFileSync(knob, "");
    try {
      const a = await A.api("POST", "/api/accounts/default/login", {});
      must(ok(a) && a.json?.state === "waiting" && a.json?.one === true, `POST /api/accounts/default/login: HTTP ${a.status} ${a.text.slice(0, 300)}`);
      const b = await A.api("POST", "/api/accounts/login/code", { code: CODE });
      must(ok(b), `POST /api/accounts/login/code: HTTP ${b.status} ${b.text.slice(0, 300)}`);
      facts.mint3 = true;
      const end = await until(async () => {
        const s = await A.api("GET", "/api/accounts/login");
        return s.json?.state === "failed" || s.json?.state === "done" ? s.json : null;
      }, 60_000, "the end of mint 3");
      must(end.state === "failed" && end.reason === "not-read" && end.one === true, `the end of mint 3: state=${end.state} reason=${end.reason}`);
    } finally { rmSync(knob, { force: true }); }
    const after = callsAfter(A, mark);
    const clears = after.filter((l) => / claude-token clear$/.test(l)).map((l) => l.split(" ")[0]).sort();
    must(clears.join(",") === `uid=${UID_AGENT},uid=${UID_CHIEF}`, `claude-token clear calls: ${clears.join(",") || "none"}`);
    const outs = after.filter((l) => / claude-auth logout$/.test(l));
    must(outs.length === 0, `claude-auth logout calls after a refused token: ${outs.length}`);
    for (const uid of [UID_AGENT, UID_CHIEF]) must(!existsSync(A.tokenFile(uid)), `the token of uid ${uid} is still at the fake helper`);
    must(readFileSync(recFile).equals(before), "the record changed after a refused token");
    must(A.mintDirs().length === 0, `mint folders after mint 3: ${A.mintDirs().join(" ")}`);
    const acc = await A.api("GET", "/api/accounts");
    const rows = acc.json?.accounts ?? [];
    must(ok(acc) && rows.length === 1 && rows[0].one === true && rows[0].loggedIn === false && rows[0].email === null, `GET /api/accounts after mint 3: HTTP ${acc.status}, ${rows.length} rows, loggedIn ${rows[0]?.loggedIn}`);
    facts.p8 = { clears: clears.length, logouts: outs.length };
  }, { needs: ["v1"] });

  await steps.step("s7", "instance A: restart with the switch off", async () => {
    A.shim(false);
    await A.stop("SIGTERM", "boot3-full");
    facts.boot4 = A.calls().length;
    const before = A.probes();
    await A.startByHand();
    await sleep(5000);
    A.saveBoot("boot4");
    facts.probes4 = A.probes() - before;
  }, { needs: ["s3"] });

  await steps.step("p4", "instance: probe output stays ok", async () => {
    const counts = [facts.probes1, facts.probes2, facts.probes3, facts.probes4];
    must(counts.every((n) => n === counts[0] && n > 0), `probe calls per boot (off, on, on after kill -9, off): ${counts.join(", ")}`);
    for (const [name, log] of Object.entries(A.boots)) must(!/exec unavailable/.test(log), `${name}: a line "exec unavailable"`);
    must(!/helper probe failed/.test(Object.values(A.boots).join("\n")), "a boot says that the helper probe failed");
  }, { needs: ["s7"] });

  await steps.step("p7", "instance: switch off → today's boot", async () => {
    const boot1 = A.calls().slice(0, facts.calls1);
    must(!boot1.some((l) => / claude-token /.test(l)), "boot 1 (switch off) called claude-token");
    const boot4 = A.calls().slice(facts.boot4);
    must(!boot4.some((l) => / claude-token /.test(l)), `boot 4 (switch off) called claude-token:\n${boot4.filter((l) => / claude-token /.test(l)).join("\n")}`);
    // R33: the mode is in the record (of mint 1), so the Recurring runner takes today's login too.
    if (steps.ok("s5")) {
      facts.offBoot4 = A.recordOff();
      must(facts.offBoot4 === "switch", `the off word of the record after boot 4: ${facts.offBoot4}`);
    }
    for (const name of ["boot1", "boot4"]) {
      const extra = signInLines(A.boots[name] ?? "").filter((l) => !SWEEP_RE.test(l));
      must(extra.length === 0, `${name}: [sign-in] lines with the switch off:\n${extra.join("\n")}`);
    }
  }, { needs: ["s7"] });

  await steps.step("p1", "instance: the marker token and the marker e-mail are in no log, event, scrollback or data file", async () => {
    events.stop?.();
    await sleep(1000);
    must(events.text.includes("data:"), "the event stream of the user gave no event");
    const dtach = A.envGet("AGENT_DTACH_DIR");
    const allowed = new Set([`${A.R}/fake-claude.env`, A.tokenFile(UID_AGENT), A.tokenFile(UID_CHIEF), join(A.F, "agent-exec-onesignin")]);
    // The roots of B and N and their fakes are not of this proof; the pictures hold no text.
    // The reports of the run itself (a failed step's <step>.log, notes.txt) are not scanned.
    const report = (p) => p.startsWith(`${OUT}/`) && /^([a-z]+\d+\.log|notes\.txt)$/.test(p.slice(OUT.length + 1));
    const hits = scan([A.R, dtach, OUT].filter(Boolean), (p) => allowed.has(p) || report(p) || p.startsWith(join(OUT, "fakes-b")) || p.startsWith(join(OUT, "fakes-n")) || p.endsWith(".png"));
    must(hits.length === 0, `the marks are in:\n${hits.join("\n")}`);
    must(agentLeaks.length === 0, agentLeaks.join("\n"));
    must(envLeaks.length === 0, envLeaks.join("\n"));
    must(facts.worker, "no agent pass was read (proof 5 did not run)");
    // The logs of every boot (each one whole: boot 2 and boot 3 are kept at their stop, boot 3
    // holds mints 1, 2 and 3) and the log of the boot that runs now.
    const logs = { ...A.boots, now: A.log() };
    const reads = (A.boots["boot3-full"] ?? "").split("\n").filter((l) => l.includes(MINT_READ_LINE)).length;
    const mints = facts.mint3 ? 3 : 2;
    must(reads === mints, `the whole log of boot 3 has ${reads} lines "${MINT_READ_LINE}" (one per mint), wanted ${mints}`);
    const marked = Object.entries(logs).filter(([, t]) => t.includes(MARK_MAIL) || t.includes(MARK_PART)).map(([n]) => n);
    must(marked.length === 0, `a mark is in the log of: ${marked.join(", ")}`);
    must(!events.text.includes(MARK_MAIL) && !events.text.includes(MARK_PART), "a mark is in an event");
    // No key name of the contract reached a new verb of the fake helper, and no word was refused.
    const refused = A.refusals();
    must(refused.length === 0, `refusals of the fake helper:\n${refused.slice(-10).join("\n")}`);
    facts.p1 = { logs: Object.keys(logs).join(","), mintReads: reads, refusals: refused.length, accepted: A.accepted().length };
  }, { needs: ["s5", "s7"] });

  await steps.step("s8", "instance A: down", async () => {
    events.stop?.();
    if (!KEEP) { await A.down(); rmSync(A.R, { recursive: true, force: true }); }
  }, { needs: ["s1"] });

  // ------------------------------------------------------------------ instance B
  await steps.step("s9", "instance B (helper of today): up, then restart with the switch on", async () => {
    await B.up();
    await B.chiefHomes();
    // A record of an earlier mint (R33): the old helper is a DEFINITE no, so `off` goes into it.
    writeFileSync(`${B.R}/data/choibot/claude-token.json`, JSON.stringify({ mintedAt: Date.now(), setOn: { chief: true, agent: true } }), { mode: 0o600 });
    B.shim(true);
    await B.script("restart");
    await until(() => B.log().includes(OLD_HELPER_LINE), 20_000, "the line of the old helper").catch((e) => { throw new Fail(`${e.message}; the [sign-in] lines:\n${signInLines(B.log()).join("\n")}`); });
    await sleep(3000);
    B.saveBoot("boot2");
  });

  await steps.step("s10", "instance B: pair a device as the user", () => B.pair(), { needs: ["s9"] });

  await steps.step("p3", "instance: an old helper with the new console keeps two sign-ins", async () => {
    const lines = signInLines(B.boots.boot2);
    must(lines.filter((l) => l === OLD_HELPER_LINE).length === 1 && lines.filter((l) => !SWEEP_RE.test(l)).length === 1, `the [sign-in] lines of the boot:\n${lines.join("\n")}`);
    const acc = await B.api("GET", "/api/accounts");
    const rows = acc.json?.accounts ?? [];
    must(ok(acc) && rows.length >= 2 && !rows.some((r) => r.one === true) && acc.json?.oneSignIn?.active !== true, `GET /api/accounts: ${acc.text.slice(0, 400)}`);
    must(rows.some((r) => r.id === "default") && rows.some((r) => r.id === "persistent"), `the rows: ${rows.map((r) => r.id).join(", ")}`);
    const mark = B.calls().length;
    const a = await B.api("POST", "/api/accounts/default/login", {});
    must(ok(a) && a.json?.one !== true && ["waiting", "starting"].includes(a.json?.state), `POST /api/accounts/default/login: HTTP ${a.status} ${a.text.slice(0, 300)}`);
    await until(() => callsAfter(B, mark).some((l) => / claude-auth login$/.test(l)), 30_000, "the claude-auth login call of today's flow");
    must(B.mintDirs().length === 0, "a mint folder with the helper of today");
    facts.offB = B.recordOff();
    must(facts.offB === "old-helper", `the off word of the record with the helper of today: ${facts.offB}`);
    const c = await B.api("POST", "/api/accounts/login/cancel", {});
    must(ok(c), `cancel: HTTP ${c.status} ${c.text.slice(0, 200)}`);
  }, { needs: ["s10"] });

  await steps.step("s11", "instance B: down", async () => {
    if (!KEEP) { await B.down(); rmSync(B.R, { recursive: true, force: true }); }
  }, { needs: ["s9"] });

  // ---- instance N: the one sign-in with agents that have no terminal ----
  await steps.step("n0", "instance N: up, restart with the switches on, pair a device", async () => {
    // The scope of the lead of this run is of this run only.
    const unit = `${UNIT_PREFIX}lead-${N_AREA}.scope`;
    const there = await run("systemctl", ["--user", "list-units", "--all", "--plain", "--no-legend", "--no-pager", unit]);
    must(there.code === 0, `systemctl --user list-units: exit ${there.code} (the headless agents need the systemd user manager)\n${tail(there.out, 5)}`);
    must(there.out.trim() === "", `the unit ${unit} is there already`);
    await N.up();
    await N.chiefHomes();
    N.shim(true);
    const t0 = Date.now();
    await N.script("restart");
    facts.nRestartMs = Date.now() - t0;
    N.mintToken();
    await until(() => N.log().includes(AVAILABLE_LINE), 20_000, `line "${AVAILABLE_LINE}" in the boot`).catch((e) => { throw new Fail(`${e.message}; the [sign-in] lines:\n${signInLines(N.log()).join("\n")}`); });
    await until(() => N.log().includes("[headless] on: "), 20_000, "the [headless] line of the boot");
    N.saveBoot("boot1");
    await N.pair();
  });

  await steps.step("n1", "instance N boot: the sign-in is available, no old-helper warning, workers and leads have a transport with no terminal", async () => {
    const boot = N.boots.boot1;
    const head = boot.split("\n").filter((l) => l.startsWith("[headless]"));
    const show = `the [headless] lines:\n${head.join("\n")}`;
    must(!boot.includes(OLD_HELPER_LINE), "the boot has the line of an old helper");
    // No account falls back to a terminal: each helper answered the h-verbs.
    must(!head.some((l) => /start in a terminal\.?$/.test(l) || l.includes("has no helper")), `an account falls back to a terminal; ${show}`);
    // Both accounts have a transport. Before the one sign-in, a lead of the second account waits for it.
    must(head.includes("[headless] on: new workers start headless (both accounts)"), `no line of both accounts; ${show}`);
    must(head.some((l) => l.startsWith("[headless] new leads start in a terminal: ") && l.includes("until you sign in to Claude once")), `no line of the leads that wait for the one sign-in; ${show}`);
    for (const uid of [UID_AGENT, UID_CHIEF]) must(N.calls().includes(`uid=${uid} caps`), `no caps call of uid ${uid}`);
    const h = await N.api("GET", "/api/server/health");
    must(ok(h) && Array.isArray(h.json?.warnings), `GET /api/server/health: HTTP ${h.status} ${h.text.slice(0, 200)}`);
    must(!h.json.warnings.some((w) => w.id === "headless-helper-old"), "the Server page has the warning of an old helper");
    const acc = await N.api("GET", "/api/accounts");
    must(acc.json?.oneSignIn?.available === true && acc.json?.oneSignIn?.active !== true, `GET /api/accounts before the mint: oneSignIn=${JSON.stringify(acc.json?.oneSignIn)}`);
  }, { needs: ["n0"] });

  await steps.step("n2", "instance N after the mint: a worker and a lead start through the helper's stream verb, each as its account, with no terminal", async () => {
    const mark = N.calls().length, acc = N.accepted().length;
    const done = await mintByApi(N);
    must(done.one === true, `the done state: one=${done.one}`);
    for (const uid of [UID_AGENT, UID_CHIEF]) must(existsSync(N.tokenFile(uid)), `no token of uid ${uid} at the fake helper`);
    const first = `hello ${TAG}`;
    const w = await N.api("POST", "/api/agents", { prompt: first });
    must(ok(w) && typeof w.json?.id === "string", `POST /api/agents: HTTP ${w.status} ${w.text.slice(0, 300)}`);
    const id = w.json.id;
    facts.nWorker = id;
    const l = await N.api("POST", "/api/leads", { area: N_AREA, repos: [] });
    must(ok(l), `POST /api/leads: HTTP ${l.status} ${l.text.slice(0, 300)}`);
    const lead = `lead-${N_AREA}`;
    for (const [who, uid] of [[id, UID_AGENT], [lead, UID_CHIEF]]) {
      await until(() => launchesOfId(callsAfter(N, mark), who).some((c) => c.startsWith(`uid=${uid} hspawn-claude ${who} `)), 60_000, `hspawn-claude of ${who} as uid ${uid}`).catch(withRefusals(N));
      await until(() => N.accepted().slice(acc).includes(`uid=${uid} accepted hspawn-claude ${who}`), 30_000, `accepted hspawn-claude of ${who}`).catch(withRefusals(N));
      await until(() => { const p = procsOf(N, who); return p.holder !== "none" && p.tool !== "none"; }, 30_000, `the holder and the fake Claude of ${who}`);
      await until(async () => (await N.api("GET", `/api/agents/${who}`)).json?.host === "headless", 20_000, `host "headless" in the record of ${who}`);
      const unit = `${UNIT_PREFIX}${who}.scope`;
      must((await run("systemctl", ["--user", "is-active", unit])).out.trim() === "active", `the scope ${unit} is not active`);
    }
    // The first message of the worker: one turn, one reply in its thread.
    oneTime(N, id, first, await turnDone(N, id, first, 60_000), "the first message of the worker");
    await sleep(2000);
    // No terminal: no other launch verb for these ids, each launch one time, and no socket.
    const calls = callsAfter(N, mark);
    for (const [who, uid] of [[id, UID_AGENT], [lead, UID_CHIEF]]) {
      const mine = launchesOfId(calls, who);
      must(mine.length === 1 && mine[0].startsWith(`uid=${uid} hspawn-claude ${who} `), `the launch calls of ${who}:\n${mine.join("\n").slice(0, 600)}`);
    }
    const term = calls.filter((c) => ["spawn", "spawn-claude", "attach", "session-ensure"].includes(c.split(" ")[1]) && (c.includes(id) || c.includes(lead)));
    must(term.length === 0, `terminal verbs for the agents with no terminal:\n${term.join("\n").slice(0, 600)}`);
    const socks = [N.envGet("AGENT_DTACH_DIR"), `${N.R}/dtach-chief`].flatMap((d) => { try { return readdirSync(d).filter((n) => n.includes(id) || n.includes(lead)); } catch { return []; } });
    must(socks.length === 0, `terminal sockets of the agents with no terminal: ${socks.join(" ")}`);
    facts.nProcs = N.headlessProcs().length;
  }, { needs: ["n1"] });

  await steps.step("n3", "instance N: the console stops (SIGTERM) in a turn and starts again: same holder, same Claude, one reply", async () => {
    facts.n3 = await restartInTurn("SIGTERM", "n3", longTurnMs(), false);
  }, { needs: ["n2"] });

  await steps.step("n4", "instance N: the console is killed (SIGKILL) in a turn and starts again: same holder, same Claude, one reply", async () => {
    facts.n4 = await restartInTurn("SIGKILL", "n4", longTurnMs(), false);
  }, { needs: ["n2"] });

  await steps.step("n5", "instance N: the turn ends while the console is down: after the boot the worker is idle, one reply", async () => {
    // The turn is longer than a stop: 20 s and the longest stop time that this run measured.
    const ms = SHORT_TURN_MS + Math.max(facts.n3?.stopMs ?? 0, facts.n4?.stopMs ?? 0);
    facts.n5 = { ...(await restartInTurn("SIGTERM", "n5", ms, true)), turnMs: ms };
  }, { needs: ["n2"] });

  await steps.step("n6", "instance N: a recurring run by hand, as its unit runs it: one claude-task call with the token, the run is ok, the Recurring page shows it", async () => {
    runnerIsOfTheRun();
    must(N.recordOff() === undefined, `the mint record before the run: off=${N.recordOff()}`);
    mkdirSync(cronFile("jobs"), { recursive: true });
    writeFileSync(cronFile("jobs", `${JOB}.json`), `${JSON.stringify({ name: JOB, schedule: "*-*-* 03:00:00", prompt: `Say the word ready for the run ${TAG}.`, timeoutMinutes: 5, notify: "on-failure", enabled: true, createdAt: Date.now() }, null, 2)}\n`);
    const jobOf = async () => (await N.api("GET", "/api/cron/jobs")).json?.jobs?.find((j) => j.name === JOB) ?? null;
    await until(jobOf, 30_000, "the task in GET /api/cron/jobs");
    const page = await pageN();
    await openTask(page);
    // Run 1 is held at the fake helper, so that the marks of a run in progress can be read. The
    // hold ends when its file goes (right after the checks), or after 240 s at the latest: a slow
    // machine never ends it before the checks. The runner is the leader of a process group of its
    // own, so that a run with no end goes as a whole.
    const hold = join(N.F, "state", "task-hold");
    writeFileSync(hold, "240\n");
    const mark = N.calls().length;
    const child = spawn("env", runnerArgv(), { cwd: REPO, stdio: "ignore", detached: true });
    const done = new Promise((res) => { child.on("exit", (code) => res(code)); child.on("error", () => res(-1)); });
    let code;
    try {
      const m = await until(() => { const x = runMark(); return x?.login ? x : null; }, 60_000, "the mark of the run with its login");
      must(m.login === "one", `the login of the run in its mark: ${m.login}`);
      await until(async () => (await jobOf())?.running === true, 30_000, "running: true of the task");
      facts.n6RunsNow = !!(await visible(page.locator(`[data-task-page="${JOB}"]`).getByText("Runs now", { exact: true }), "the words Runs now", 15_000).catch(() => null));
      rmSync(hold, { force: true });
      code = await Promise.race([done, sleep(120_000).then(() => "no end")]);
    } finally {
      rmSync(hold, { force: true });
      if (code === undefined || code === "no end") {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
        for (const p of runnerProcs()) { try { process.kill(Number(p), "SIGKILL"); } catch { /* gone */ } }
      }
    }
    // Exit 0 says only that the runner did its work to the end: the record carries the result.
    must(code === 0, `the runner did not come to its end: exit ${code} (0 for each result; the record carries the result)`);
    const calls = callsAfter(N, mark), tasks = taskCalls(calls);
    must(tasks.length === 1 && tasks[0].startsWith(`uid=${UID_AGENT} claude-task --token `), `the claude-task calls of the run: ${tasks.length}\n${tasks.map((l) => l.slice(0, 120)).join("\n")}`);
    const starts = startCalls(calls);
    must(starts.length === 1, `the calls that start Claude in the run: ${starts.length}\n${starts.map((l) => l.slice(0, 120)).join("\n")}`);
    const last = lastRun();
    must(last?.ok === true && last.exitCode === 0 && last.why === undefined, `the record of the run: ${JSON.stringify(last).slice(0, 300)}`);
    must(runMark() === null, "the mark of a run in progress is still there");
    must(runnerProcs().length === 0, "a runner process is left");
    const shown = await runShown(page, last.startedAt, "run 1");
    must(shown.api.ok === true && shown.state !== "failed", `the run as the page reads it: ok=${shown.api.ok} state=${shown.state}`);
    facts.n6 = { login: "one", exit: last.exitCode, ok: last.ok, state: shown.state, runsNowOnThePage: facts.n6RunsNow };
    facts.n6Run = last.startedAt;
    await page.screenshot({ path: shot("n6-recurring-run.png") });
  }, { needs: ["n2"] });

  await steps.step("n7", "instance N: the sign-out by a press on the page: claude-token clear for both accounts, the row is signed out", async () => {
    const lead = `lead-${N_AREA}`;
    // The lead has a session after its first turn. Its end: the result line and the status idle.
    const hi = `first turn of the lead ${TAG}`;
    await sendTo(N, lead, hi);
    await until(async () => resultsOf(N, lead, hi) === 1 && (await nStatus(lead)) === "idle", 120_000, "the end of the first turn of the lead");
    for (const [id, , who] of nAgents()) {
      await until(() => UUID_FORM.test(recordOf(N, `${id}.json`).sessionId ?? ""), 60_000, `a session id in the record of ${who}`);
      nSid[id] = recordOf(N, `${id}.json`).sessionId;
      const p = procsOf(N, id);
      must(p.holder !== "none" && p.tool !== "none", `${who} before the sign-out: holder=${p.holder} fake Claude=${p.tool}`);
    }
    // The route refuses a sign-out while an agent works (input in the last 5 s, output in the last 10 s).
    await until(async () => (await nStatus(facts.nWorker)) === "idle" && (await nStatus(lead)) === "idle", 60_000, "both agents idle");
    await sleep(12_000);
    const page = await pageN();
    await openSection(page, "Claude accounts");
    const mark = N.calls().length;
    const clears = () => callsAfter(N, mark).filter((l) => / claude-token clear$/.test(l)).map((l) => l.split(" ")[0]).sort();
    const form = page.locator('[data-part="sign-out-form"]');
    let presses = 0;
    for (let round = 0; round < 3 && clears().length < 2; round++) {
      if (!(await firstShown(form))) {
        const open = await visible(page.locator('[data-part="sign-out"]'), "the Sign out control of the one row", round === 0 ? 60_000 : 10_000).catch((e) => { if (round === 0) throw e; return null; });
        if (!open) break;
        await open.click();
      }
      const go = await visible(form.getByRole("button", { name: /sign out$/i }), "the button that confirms the sign-out", 20_000).catch((e) => { if (round === 0) throw e; return null; });
      if (!go) break;
      if (round === 0) { facts.n7Word = (await go.innerText()).trim(); await page.screenshot({ path: shot("n7-sign-out-confirm.png") }); }
      await go.click();
      presses++;
      await until(() => clears().length >= 2, 60_000, "the two claude-token clear calls").catch(() => {});
    }
    await until(() => clears().length >= 2, 30_000, `the two claude-token clear calls after ${presses} press(es)`).catch(() => {});
    must(clears().join(",") === `uid=${UID_AGENT},uid=${UID_CHIEF}`, `the claude-token clear calls after ${presses} press(es): ${clears().join(",") || "none"}`);
    for (const uid of [UID_AGENT, UID_CHIEF]) must(!existsSync(N.tokenFile(uid)), `the token of uid ${uid} is still at the fake helper`);
    // The page: the one row offers Log in again.
    await visible(page.getByRole("button", { name: "Log in", exact: true }), "the Log in button of the one row after the sign-out", 60_000);
    must(!(await firstShown(page.getByText(/^Signed in as /))), "the page still says Signed in as");
    await page.screenshot({ path: shot("n7-signed-out.png") });
    const acc = await N.api("GET", "/api/accounts");
    const rows = acc.json?.accounts ?? [];
    must(ok(acc) && rows.length === 1 && rows[0].one === true && rows[0].loggedIn === false && rows[0].email === null, `GET /api/accounts after the sign-out: HTTP ${acc.status}, ${rows.length} row(s), loggedIn ${rows[0]?.loggedIn}`);
    // The sign-out ends both agents: no holder and no fake Claude stays, and no start follows.
    for (const [id, , who] of nAgents()) {
      await until(() => { const p = procsOf(N, id); return p.holder === "none" && p.tool === "none"; }, 60_000, `the end of the holder and the fake Claude of ${who}`);
    }
    const off = N.recordOff();
    facts.n7 = { word: facts.n7Word, presses, mintRecord: off === null ? "gone" : off === undefined ? "stays, with no off" : `off: ${off}`, modeActive: acc.json?.oneSignIn?.active, status: Object.fromEntries(nAgents().map(([id, , who]) => [who, recordOf(N, `${id}.json`).status])) };
  }, { needs: ["n6"] });

  await steps.step("n8", "instance N after the sign-out: the worker and the lead wait for the sign-in, no start in 90 s, a message is refused and starts nothing", async () => {
    const worker = facts.nWorker, lead = `lead-${N_AREA}`;
    const mark = N.calls().length, exitMark = N.exits().length;
    // The next start of the worker: exit 78, and the console marks it as waiting for the sign-in.
    const r = await N.api("POST", `/api/agents/${worker}/resume`);
    must(ok(r), `POST /api/agents/${worker}/resume: HTTP ${r.status} ${r.text.slice(0, 200)}`);
    await until(() => N.exits().slice(exitMark).includes(`uid=${UID_AGENT} hspawn-claude 78`), 60_000, "exit 78 of the start of the worker").catch(withRefusals(N));
    const rowOf = async () => (await N.api("GET", "/api/agents")).json?.sessions?.find((x) => x.id === worker);
    const row = await until(async () => { const x = await rowOf(); return x?.waitsLogin ? x : null; }, 30_000, "waitsLogin in the row of the worker");
    must(row.waitsLogin.one === true, `the wait of the worker: ${JSON.stringify({ one: row.waitsLogin.one, signin: row.waitsLogin.signin })}`);
    // The next start of the lead.
    // The lead: the hold of the sign-in stops its start before the helper (recovery.ts: the wait
    // of the second account). So it gets no launch and no exit 78: the answer is 202 "waits".
    const lr = await N.api("POST", `/api/agents/${lead}/resume`);
    must(lr.status === 202 && lr.json?.outcome === "waits", `POST /api/agents/${lead}/resume: HTTP ${lr.status} ${lr.text.slice(0, 200)}`);
    const leadRow = async () => { const j = (await N.api("GET", "/api/leads")).json; return (Array.isArray(j) ? j : j?.leads ?? []).find((x) => x.area === N_AREA); };
    const lw = await until(async () => { const x = await leadRow(); return x?.waits === true ? x : null; }, 30_000, "waits in the row of the lead");
    // `waits` is the mark of a lead that waits for the one sign-in (the page then offers the
    // sign-in). `waitsLogin` is the mark of a login of its own that is signed out: a fact only.
    const startsOf = (id) => startCalls(callsAfter(N, mark)).filter((l) => l.split(" ")[2] === id).length;
    // exits.log has no id in a line: the lead is the one agent with no terminal of its account.
    const leadExits = () => N.exits().slice(exitMark).filter((l) => l.startsWith(`uid=${UID_CHIEF} hspawn`)).length;
    await until(() => startsOf(worker) === 1 && startsOf(lead) === 0, 60_000, "one start of the worker and no start of the lead in the call log").catch(() => {});
    const wStarts = startsOf(worker), lStarts = startsOf(lead), l78 = leadExits();
    must(wStarts === 1, `the starts of the worker after the sign-out: ${wStarts}`);
    must(lStarts === 0 && l78 === 0, `the starts of the lead after the sign-out: ${lStarts}, its exit lines: ${l78}`);
    // 90 s with no start of Claude at all: 65 s (more than the console's check of each minute),
    // then one message to the worker, then 25 s.
    const count = () => startCalls(callsAfter(N, mark)).length;
    const base = count();
    await sleep(65_000);
    const quiet = count() - base;
    must(quiet === 0, `${quiet} call(s) that start Claude in 65 s after the sign-out:\n${startCalls(callsAfter(N, mark)).slice(base).map((l) => l.slice(0, 100)).join("\n")}`);
    const m = await N.api("POST", `/api/agents/${worker}/input`, { msgId: nKept.id, text: nKept.text });
    must(m.status === 409 && m.json?.reason === "not-live" && m.json?.delivered !== true, `a message to the worker that waits for the sign-in: HTTP ${m.status} ${m.text.slice(0, 200)}`);
    await sleep(25_000);
    const more = count() - base;
    must(more === 0, `${more} call(s) that start Claude after the message:\n${startCalls(callsAfter(N, mark)).slice(base).map((l) => l.slice(0, 100)).join("\n")}`);
    must(startsOf(worker) === 1 && startsOf(lead) === 0 && leadExits() === 0, `the starts at the end of the 90 s: the worker ${startsOf(worker)}, the lead ${startsOf(lead)}, exit lines of the lead ${leadExits()}`);
    must(fakeRead(N, worker, nKept.text) === 0, "the message went to a Claude with no sign-in");
    const still = await rowOf();
    must(still?.waitsLogin?.one === true, "the worker does not wait for the sign-in at the end of the 90 s");
    for (const [id, , who] of nAgents()) { const p = procsOf(N, id); must(p.holder === "none" && p.tool === "none", `${who} has a process with no sign-in: holder=${p.holder} fake Claude=${p.tool}`); }
    facts.n8 = { workerStarts: wStarts, workerExit: 78, workerWait: { one: row.waitsLogin.one === true, signin: row.waitsLogin.signin === true }, leadResume: `HTTP ${lr.status} ${lr.json?.outcome ?? ""}`.trim(), leadStarts: lStarts, leadRow: { waits: lw.waits === true, waitsLogin: lw.waitsLogin === true }, startsIn65s: quiet, startsAfterTheMessage: more, message: `HTTP ${m.status} ${m.json?.reason ?? m.json?.error ?? ""}`.trim() };
  }, { needs: ["n7"] });

  await steps.step("n9", "instance N: a recurring run after the sign-out: one claude-task call, exit 78, the console starts no Claude for the failed run, the Recurring page says that the sign-in is missing", async () => {
    const mark = N.calls().length;
    const { last } = await oneRun("after the sign-out", facts.n6Run);
    must(last.ok === false && last.exitCode === 78 && last.why === "login", `the record of the run: ${JSON.stringify({ ok: last.ok, exitCode: last.exitCode, why: last.why })}`);
    const page = await pageN();
    const shown = await runShown(page, last.startedAt, "the run after the sign-out");
    must(shown.api.ok === false && shown.api.state === "failed" && shown.state === "failed", `the run as the page reads it: ok=${shown.api.ok} state=${shown.api.state}, the row: ${shown.state}`);
    const SIGNED_OUT = "Its Claude login is signed out.";
    must(shown.api.sentence === SIGNED_OUT, `the sentence of the run: ${String(shown.api.sentence).slice(0, 120)}`);
    await visible(shown.row.getByText(SIGNED_OUT, { exact: false }), `the words "${SIGNED_OUT}" in the row of the run`, 30_000);
    await page.screenshot({ path: shot("n9-recurring-signed-out.png") });
    // The console starts no Claude for the failed run: 20 s later the one call of the run is the
    // only call that starts something. (The runner itself has no second try, and this hand run
    // has no unit: the step says nothing about a second try of a run.)
    await sleep(20_000);
    const starts = startCalls(callsAfter(N, mark));
    must(starts.length === 1, `the calls that start something with the failed run and 20 s after it: ${starts.length}\n${starts.map((l) => l.slice(0, 100)).join("\n")}`);
    facts.n9 = { exit: last.exitCode, why: last.why, state: shown.state, sentence: shown.api.sentence };
    facts.n9Run = last.startedAt;
  }, { needs: ["n8"] });

  await steps.step("n10", "instance N: a new sign-in by a press: each agent starts one time on its old session, the message of n8 goes one time, a recurring run is ok again", async () => {
    const worker = facts.nWorker;
    const mark = N.calls().length, acc = N.accepted().length;
    const page = await pageN();
    await openSection(page, "Claude accounts");
    await (await visible(page.getByRole("button", { name: "Log in", exact: true }), "the Log in button of the one row")).click();
    await visible(page.getByText(ONE_TOP, { exact: true }), "the top line of the one sign-in", 60_000);
    await page.getByLabel("Code of the Claude page").fill(CODE);
    await (await visible(page.getByRole("button", { name: "Finish", exact: true }), "the Finish button")).click();
    await visible(page.getByText(/^Signed in as /), "the row of the one sign-in", 60_000);
    const t0 = Date.now();
    for (const uid of [UID_AGENT, UID_CHIEF]) await until(() => existsSync(N.tokenFile(uid)), 30_000, `the token of uid ${uid} at the fake helper`);
    // Each agent starts by itself (the lead: the hold ends; the worker: the check of the waits).
    for (const [id, uid, who] of nAgents()) {
      await until(() => N.accepted().slice(acc).includes(`uid=${uid} accepted hspawn-claude ${id}`), 150_000, `the start of ${who} after the sign-in`).catch(withRefusals(N));
      await until(() => { const p = procsOf(N, id); return p.holder !== "none" && p.tool !== "none"; }, 30_000, `the holder and the fake Claude of ${who}`);
    }
    await until(async () => !(await N.api("GET", "/api/agents")).json?.sessions?.find((x) => x.id === worker)?.waitsLogin, 30_000, "no waitsLogin in the row of the worker");
    // The message of n8, with its one id, as the page's outbox sends it again: one turn.
    await until(async () => (await nStatus(worker)) === "idle", 30_000, "the worker idle after its start").catch(() => {});
    await sendTo(N, worker, nKept.text, nKept.id);
    oneTime(N, worker, nKept.text, await turnDone(N, worker, nKept.text, 90_000), "the message of n8 after the sign-in");
    must(fakeRead(N, worker, `hello ${TAG}`) === 1, `the first message of the worker was read ${fakeRead(N, worker, `hello ${TAG}`)} time(s)`);
    // A recurring run is ok again.
    const { last } = await oneRun("after the new sign-in", facts.n9Run);
    must(last.ok === true && last.exitCode === 0 && last.why === undefined, `the record of the run: ${JSON.stringify({ ok: last.ok, exitCode: last.exitCode, why: last.why })}`);
    const shown = await runShown(page, last.startedAt, "the run after the new sign-in");
    must(shown.api.ok === true && shown.state !== "failed", `the run as the page reads it: ok=${shown.api.ok} state=${shown.state}`);
    await page.screenshot({ path: shot("n10-recurring-ok-again.png") });
    // One start each, on the old session: counted after more than one check of each minute.
    await sleep(Math.max(0, 70_000 - (Date.now() - t0)));
    const calls = callsAfter(N, mark);
    const out = {};
    for (const [id, uid, who] of nAgents()) {
      const mine = hspawnOf(calls, id);
      must(mine.length === 1 && mine[0].startsWith(`uid=${uid} hspawn-claude ${id} `), `the starts of ${who} after the sign-in: ${mine.length}`);
      const resumed = mine[0].split(" ").includes(`--resume=${nSid[id]}`);
      must(resumed, `${who} did not start on its old session (a --resume word in the call: ${mine[0].split(" ").some((x) => x.startsWith("--resume"))})`);
      must(recordOf(N, `${id}.json`).sessionId === nSid[id], `the session id in the record of ${who} changed`);
      const p = procsOf(N, id);
      must(p.holder !== "none" && p.tool !== "none", `${who} at the end: holder=${p.holder} fake Claude=${p.tool}`);
      out[who] = { starts: mine.length, resumed };
    }
    // No terminal for the two agents. The other agent that the sign-out held (the Coordinator,
    // which starts in a terminal today) also starts one time at most.
    const terms = calls.filter((c) => ["spawn", "spawn-claude", "attach"].includes(c.split(" ")[1]));
    const mineTerms = terms.filter((c) => nAgents().some(([id]) => c.includes(id)));
    must(mineTerms.length === 0, `terminal verbs for the agents with no terminal after the sign-in: ${mineTerms.length}`);
    const others = terms.filter((c) => c.split(" ")[1] === "spawn-claude").length;
    must(others <= 1 && terms.length === others, `the other starts after the sign-in: ${others} spawn-claude of ${terms.length} terminal call(s)`);
    facts.n10 = { ...out, otherStartsInATerminal: others, tasks: taskCalls(calls).length, run: { ok: last.ok, exit: last.exitCode, state: shown.state } };
  }, { needs: ["n9"] });

  // n11 is this clean end (the last step of instance N).
  await steps.step("n99", "instance N: down, and no holder, no fake Claude, no scope, no runner and no file of the run is left", async () => {
    if (KEEP) return;
    // What lives right before the end (facts only): the processes of the two agents and the scopes.
    const ofId = (id) => (id ? procsOf(N, id) : null);
    const runners = runnerProcs();
    facts.nBeforeEnd = { worker: ofId(facts.nWorker), lead: ofId(`lead-${N_AREA}`), scopes: (await N.scopesLive().catch(() => [])).length, runners: runners.length };
    await N.down();
    const end = await N.endHeadless();
    facts.nEnd = end;
    must(end.ids >= 2 && end.left === 0, `the end of the headless agents: ${JSON.stringify(end)}`);
    const live = await N.scopesLive();
    must(live.length === 0, `scopes of the run that are still active: ${live.join(" ")}`);
    // The fake's reader of a stream sees the end of its agent at its next look: a short wait.
    const strays = () => pidsWithEnv(`FAKE_STATE=${N.F}/state`);
    const cmd = (p) => { try { return readFileSync(`/proc/${p}/cmdline`, "utf8").replaceAll("\0", " ").slice(0, 200); } catch { return "gone"; } };
    for (let i = 0; i < 50 && strays().length > 0; i++) await sleep(200);
    const stray = strays();
    must(stray.length === 0, `${stray.length} process(es) of the fake helper of instance N are left:\n${stray.map(cmd).join("\n")}`);
    must(runners.length === 0, `${runners.length} runner process(es) of instance N were left at the end`);
    rmSync(N.R, { recursive: true, force: true });
    must(!existsSync(N.R), `the root of instance N is still there: ${N.R}`);
    // The unit folder of the real user: no name of this run, before and after (names only).
    const after = unitNames();
    const mine = [...unitsBefore, ...after].filter((n) => n.includes(TAG) || n.includes(JOB) || n.includes(N_AREA));
    facts.nUnits = { before: unitsBefore.length, after: after.length, added: after.filter((n) => !unitsBefore.includes(n)).length, removed: unitsBefore.filter((n) => !after.includes(n)).length };
    must(mine.length === 0, `names of this run in the unit folder of the user: ${mine.join(" ")}`);
  }, { needs: ["n0"] });
} finally {
  events.stop?.();
  if (browser) await browser.close().catch(() => {});
  if (!KEEP) {
    // A runner of this run (its data folder in its env, its file in its command line) does not stay.
    for (const p of runnerProcs()) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
    for (const I of [A, B, N]) {
      if (I.isUp) await I.down().catch((e) => console.error(`down ${I.R}: ${e.message}`));
      // A holder outlives the console: none of this run stays, also after a failed step.
      const end = await I.endHeadless().catch((e) => ({ left: -1, why: e.message }));
      if (end.left !== 0) console.error(`headless agents of ${I.R}: ${JSON.stringify(end)}`);
      if (existsSync(I.R)) rmSync(I.R, { recursive: true, force: true });
    }
  }
}

// The facts of the run: counts, states and plain words only (no token, no e-mail, no env text).
console.log(`\nfacts (FAKE_ARGV=${process.env.FAKE_ARGV ?? "(unset)"}): ${JSON.stringify(facts)}`);
console.log(`\n${steps.table()}`);
if (KEEP) console.log(`\nThe instances stay up: ${[A, B, N].filter((I) => I.isUp).map((I) => `${I.R} (:${I.port})`).join(", ") || "none"}. Stop each with scripts/chief-instance.sh down <root>.`);
if (steps.failed() || KEEP) console.log(`The output folder: ${OUT}`);
else rmSync(OUT, { recursive: true, force: true });
process.exit(steps.failed() ? 1 : 0);
