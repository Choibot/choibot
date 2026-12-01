#!/usr/bin/env node
// scripts/path-test/onesignin.mjs — the instance proofs of the one Claude sign-in (piece S): real
// console processes (scripts/chief-instance.sh, strong protection with made-up uids), a fake root
// helper and the fake claude. Nothing here runs a real Claude, and no instance reaches the live
// console or its data: each one has its own root /tmp/chief-osi-<a|b>-<tag>, its own port and
// its own data dirs.
//
//   node scripts/path-test/onesignin.mjs [--keep] [--shots <folder>] [--out <folder>]
//
// Instance A: the fake helper WITH the one sign-in verbs (fakes/agent-exec-onesignin).
// Instance B: the fake helper of today (fakes/agent-exec-old), with the switch on.
// The switch (CLAUDE_ONE_SIGN_IN) and the root copy of Claude that the gate reads come from the
// node shim (fakes/node-onesignin + fakes/onesignin-preload.mjs): the instance script writes a
// fixed list of keys. The browser part needs playwright-core (CHOIBOT_TEST_PLAYWRIGHT, as the
// path test). `--shots`: the pictures of the cards. `--keep`: the instances stay up at the end.
// FAKE_ARGV=today (the default) | contract: the argv mode of the fake helper's spawn-claude and
// hspawn-claude (see fakes/agent-exec-onesignin). `today` takes the forms of today's builder;
// `contract` takes only the forms of the piece H contract (run with it after piece H merges).
// Exit code 0: each step passed. 1: a step failed (the output folder stays). 2: no browser, or a
// bad FAKE_ARGV.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Fail, REPO, Steps, findPlaywright, must, run, sleep } from "./lib/harness.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const KEEP = args.includes("--keep");
const SHOTS = opt("--shots");
const TAG = `${Date.now().toString(36)}${process.pid.toString(36)}`;
const OUT = opt("--out") ?? `/tmp/choibot-onesignin-${TAG}`;

const INST = join(REPO, "scripts/chief-instance.sh");
const FAKES = join(REPO, "scripts/path-test/fakes");
// The marks of the run: a made-up token (the fake claude's `setup-token` prints it) and the
// made-up e-mail of the fake helper's `claude-auth --token status`. Built from parts, so no
// file of the repo holds the whole token.
const MARK_TOKEN = `sk-ant-oat01-${"MARKER"}TOKEN${"0".repeat(70)}`;
const MARK_MAIL = "marker-one@example.invalid";
// A distinct part of the token: a text that the console cuts (64, 200 or 300 characters) holds it.
const MARK_PART = ["MARKER", "TOKEN"].join("");
const ARGV_MODE = process.env.FAKE_ARGV ?? "today";
if (!["today", "contract"].includes(ARGV_MODE)) {
  console.error("FAKE_ARGV is today or contract.");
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
const LAUNCH_VERBS = new Set(["spawn", "spawn-claude", "hspawn-claude", "attach", "session-ensure"]);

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
  // The argv mode of the fake helper (the console's env does not hold FAKE_ARGV).
  writeFileSync(join(F, "state/argv"), `${ARGV_MODE}\n`);
  return F;
}

class Inst {
  constructor(name, helper) {
    this.name = name;
    this.R = `/tmp/chief-osi-${name}-${TAG}`;
    this.F = fakesCopy(`fakes-${name}`, helper);
    this.helper = helper;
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
    };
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
    }, 180_000, "200 from /api/agents");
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
steps.logs.set("server A", () => tail(A.log(), 40));
steps.logs.set("helper A", () => tail(A.calls().join("\n"), 40));
steps.logs.set("server B", () => tail(B.log(), 40));
steps.logs.set("helper B", () => tail(B.calls().join("\n"), 40));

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
      for (const I of [A, B]) {
        if (I.isUp) await I.down().catch(() => {});
        if (existsSync(I.R)) rmSync(I.R, { recursive: true, force: true });
      }
      process.exit(130);
    })();
  });
}

try {
  // ------------------------------------------------------------------ the fake helper itself
  // The contract mode of the fake helper (FAKE_ARGV=contract) runs here directly, with no
  // console: the one-word forms pass, the two-word forms and a bare prompt give exit 2. So the
  // mode is ready for the console of piece H, with no change of the product here.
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
    const go = (argv, a, extra = {}) => spawnSync(fake, a, { env: { PATH: process.env.PATH, LANG: "C.UTF-8", FAKE_STATE: st, FAKE_UID: UID_AGENT, FAKE_ARGV: argv, ...extra }, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    const sc = (...a) => ["spawn-claude", "/self.sock", dir, "-", "--", ...a];
    const hs = (...a) => ["hspawn-claude", "self1", dir, "-", "--", ...a];
    const cases = [
      ["contract", 0, "the one-word forms, then -- <prompt>", sc("--model", "opus", "--effort", "high", "--append-system-prompt=Be brief.", "--dangerously-skip-permissions", "--system-prompt-snapshot", "off", "--setting-sources", "user", "--settings", settings, `--resume=${sid}`, "--", "hello there")],
      ["contract", 0, "no prompt", sc("--dangerously-skip-permissions", `--resume=${sid}`)],
      ["contract", 0, "hspawn-claude with the one-word forms", hs("--disallowedTools", "Task,Bash", `--resume=${sid}`, "--append-system-prompt=Be brief.")],
      ["contract", 2, "the two-word --resume", sc("--resume", sid)],
      ["contract", 2, "the two-word --append-system-prompt", sc("--append-system-prompt", "Be brief.")],
      ["contract", 2, "a bare prompt (no -- in front)", sc("--dangerously-skip-permissions", "hello there")],
      ["contract", 2, "a prompt for hspawn-claude", hs("--", "hello there")],
      ["contract", 2, "a prompt of one small word", sc("--", "doctor")],
      ["contract", 2, "a flag two times", sc("--model", "opus", "--model", "opus")],
      ["contract", 2, "--bare", sc("--bare")],
      ["contract", 2, "a key name in the env", sc("--dangerously-skip-permissions"), { ANTHROPIC_API_KEY: "" }],
      ["today", 0, "the forms of today's builder", sc("--append-system-prompt", "Be brief.", "--dangerously-skip-permissions", "--resume", sid, "hello there")],
      ["today", 2, "the one-word --resume", sc(`--resume=${sid}`)],
      ["today", 2, "-- <prompt>", sc("--", "hello there")],
    ];
    const bad = [];
    for (const [argv, want, what, a, extra] of cases) {
      const r = go(argv, a, extra);
      if (r.status !== want) bad.push(`${argv}: ${what}: exit ${r.status}, wanted ${want}`);
    }
    // The token-refused knob (env or state file): with a token, the not-signed-in answer.
    const who = (extra) => go("today", ["claude-auth", "--token", "status"], extra);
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
    const passes = cases.filter((c) => c[1] === 0).length;
    const accepted = lines("accepted.log").length;
    const refused = lines("refusals.log");
    if (accepted !== passes) bad.push(`accepted lines: ${accepted}, wanted ${passes}`);
    if (refused.length !== cases.length - passes) bad.push(`refusal lines: ${refused.length}, wanted ${cases.length - passes}`);
    if (!refused.some((l) => l.endsWith("a key name in the caller's environment: ANTHROPIC_API_KEY"))) bad.push("no refusal line names ANTHROPIC_API_KEY");
    must(bad.length === 0, bad.join("\n"));
    facts.self = { cases: cases.length + 5, accepted, refusals: refused.length };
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
    // The roots of B and its fakes are not of this proof; the pictures hold no text.
    // The reports of the run itself (a failed step's <step>.log, notes.txt) are not scanned.
    const report = (p) => p.startsWith(`${OUT}/`) && /^([a-z]+\d+\.log|notes\.txt)$/.test(p.slice(OUT.length + 1));
    const hits = scan([A.R, dtach, OUT].filter(Boolean), (p) => allowed.has(p) || report(p) || p.startsWith(join(OUT, "fakes-b")) || p.endsWith(".png"));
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
} finally {
  events.stop?.();
  if (browser) await browser.close().catch(() => {});
  if (!KEEP) {
    for (const I of [A, B]) {
      if (I.isUp) await I.down().catch((e) => console.error(`down ${I.R}: ${e.message}`));
      if (existsSync(I.R)) rmSync(I.R, { recursive: true, force: true });
    }
  }
}

// The facts of the run: counts, states and plain words only (no token, no e-mail, no env text).
console.log(`\nfacts (FAKE_ARGV=${ARGV_MODE}): ${JSON.stringify(facts)}`);
console.log(`\n${steps.table()}`);
if (KEEP) console.log(`\nThe instances stay up: ${[A, B].filter((I) => I.isUp).map((I) => `${I.R} (:${I.port})`).join(", ") || "none"}. Stop each with scripts/chief-instance.sh down <root>.`);
if (steps.failed() || KEEP) console.log(`The output folder: ${OUT}`);
else rmSync(OUT, { recursive: true, force: true });
process.exit(steps.failed() ? 1 : 0);
