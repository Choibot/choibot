#!/usr/bin/env node
// server/agents/testdata/headless/fake-helper.mjs — a stand-in for the h-verbs of choibot-agent-exec
// in the tests of the helper transport (the contract: .choibot/specs/piece-h-root-helper.md, sections
// 1 and 2). It runs as the test's own user (fake-sudo.sh never changes uid) and starts the real
// holder.sh. Verbs: caps, hspawn, hspawn-claude, hsend, hstream, hkill, halive, hread.
// The conf (the file that CHOIBOT_AGENT_EXEC_CONF names, KEY=VALUE lines):
//   HEADLESS_DIR         the session folders <dir>/<id> (0700)
//   AGENT_PATH           where a command is looked up; the tool's PATH
//   AGENT_HOME           the tool's HOME
//   HOLDER               holder.sh
//   FAKE_LOG_DIR         the tool gets FAKE_LOG=<dir>/<id>.fake.log (the fake claude's log)
//   CALL_LOG             one JSON line per call: the verb, its args, its cgroup, its env key names
//   FAULTS               a folder: each call of <verb> takes the first line of FAULTS/<verb>:
//                        caps "sleep" (no answer) or "bad" (exit 0, a line in another form);
//                        hspawn "4" or "5"; hstream "bad" (a bad header);
//                        halive "bad" (a line that is not JSON) or "sleep" (no answer);
//                        hkill "fail" (exit 1, no kill);
//                        hread "fail" (exit 1, no bytes)
//   FAKE_HELPER_OLD=1    a helper with no h-verbs: each one exits 2 "unknown verb: <verb>"
//   FAKE_HELPER_NO_TOKEN=1  hspawn-claude exits 78 before a start
//   HSEND_LIMIT_MS       the 30 s limit of hsend; PID_WAIT_MS the 10 s wait of hspawn for the pid
// Not here: the free of the read part of out.jsonl (hstream), the cd -P checks, the cgroup sweep
// of other users, check_cwd. The start lock is a flock on the session folder (hsend takes it too).
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { constants as osc, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const ME = "choibot-agent-exec";
const C = fs.constants;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "XAI_API_KEY", "CLAUDE_CODE_SIMPLE"];
const H_VERBS = new Set(["caps", "hspawn", "hspawn-claude", "hsend", "hstream", "hkill", "halive", "hread"]);
const MAX_FRAME = (1 << 20) + 128;
const UID = process.getuid();
const BOOT = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const tick = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => { Atomics.wait(tick, 0, 0, ms); };

function die(msg, code = 2, more = "") {
  fs.writeSync(2, `${ME}: ${msg.replace(/\n/g, " ")}\n${more}`);
  process.exit(code);
}

const confFile = process.env.CHOIBOT_AGENT_EXEC_CONF ?? "";
const conf = {};
try {
  for (const line of fs.readFileSync(confFile, "utf8").split("\n")) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) conf[m[1]] = m[2].trim();
  }
} catch { die(`config not readable: ${confFile}`); }

const [verb, ...args] = process.argv.slice(2);
const ownCgroup = () => {
  try { return fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"))?.slice(3) ?? ""; } catch { return ""; }
};
if (conf.CALL_LOG) {
  fs.appendFileSync(conf.CALL_LOG, `${JSON.stringify({ verb, args, cgroup: ownCgroup(), keys: Object.keys(process.env).sort() })}\n`);
}
if (!H_VERBS.has(verb) || conf.FAKE_HELPER_OLD === "1") die(`unknown verb: ${verb}`);
for (const k of FORBIDDEN) if (k in process.env) die(`a key that the helper refuses is in the environment: ${k}`);

function takeFault(name) {
  if (!conf.FAULTS) return "";
  const f = join(conf.FAULTS, name);
  let lines;
  try { lines = fs.readFileSync(f, "utf8").split("\n"); } catch { return ""; }
  const first = lines.shift() ?? "";
  fs.writeFileSync(f, lines.join("\n"));
  return first.trim();
}

function count(n, m = n) {
  if (args.length < n || args.length > m) die(`wrong argument count for ${verb}`);
}
function checkId(id) {
  if (!ID.test(id)) die(`bad id: ${JSON.stringify(id)}`);
}
// A folder of this account, 0700, not a link. false: it is not there.
function okDir(d, what) {
  let st;
  try { st = fs.lstatSync(d); } catch (e) { if (e.code === "ENOENT") return false; throw e; }
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== UID || (st.mode & 0o777) !== 0o700) die(`bad folder: ${what}`);
  return true;
}
function baseDir() {
  const d = conf.HEADLESS_DIR;
  if (!d || !isAbsolute(d)) die("no HEADLESS_DIR in the config");
  if (!okDir(d, "HEADLESS_DIR")) die("no HEADLESS_DIR folder");
  return d;
}
function sessionDir(id) {
  const sd = join(baseDir(), id);
  return okDir(sd, id) ? sd : null;
}

// The files of a session folder: a link at a name is refused, never followed.
function openIn(sd, name, flags = C.O_RDONLY, mode = 0o600) {
  try { return fs.openSync(join(sd, name), flags | C.O_NOFOLLOW, mode); } catch (e) {
    if (e.code === "ENOENT") return null;
    if (e.code === "ELOOP") die(`a link in the session folder: ${name}`);
    throw e;
  }
}
function readIn(sd, name) {
  const fd = openIn(sd, name);
  if (fd === null) return null;
  try { return fs.readFileSync(fd, "utf8"); } finally { fs.closeSync(fd); }
}
function rmIn(sd, name) { fs.rmSync(join(sd, name), { force: true }); }
function moveIn(sd, from, to) {
  try { fs.renameSync(join(sd, from), join(sd, to)); } catch (e) { if (e.code !== "ENOENT") throw e; rmIn(sd, to); }
}
function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(fd, buf, off, buf.length - off); } catch (e) {
      if (e.code === "EPIPE") process.exit(0);
      if (e.code !== "EAGAIN") throw e;
      sleepSync(5);
    }
  }
}
const out = (s) => writeAll(1, Buffer.from(s));

function startOf(pid) {
  try {
    if (fs.statSync(`/proc/${pid}`).uid !== UID) return null;
    const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = s.slice(s.lastIndexOf(") ") + 2).split(" ");
    return f[0] === "Z" ? null : f[19];
  } catch { return null; }
}
const lives = (p) => !!p && p.boot === BOOT && startOf(p.pid) === p.start;
function procOf(sd, name) {
  const t = readIn(sd, name);
  if (!t) return null;
  const [pid, start, boot, cgroup] = t.trim().split(" ");
  const n = Number(pid);
  return Number.isInteger(n) && n > 0 && start ? { pid: n, start, boot: boot ?? "", cgroup: cgroup ?? "" } : null;
}
const genOf = (sd, name = "gen") => (readIn(sd, name) ?? "").trim() || null;

function onPath(name) {
  for (const d of (conf.AGENT_PATH ?? "").split(":").filter(Boolean)) {
    const f = join(d, name);
    try { if (fs.statSync(f).isFile()) { fs.accessSync(f, C.X_OK); return f; } } catch { /* not here */ }
  }
  return null;
}
function commandOf(command) {
  if (!command || command.startsWith("-")) die("an empty command or one that starts with -");
  if (command.includes("/")) {
    const entries = (conf.AGENT_PATH ?? "").split(":").filter(Boolean);
    if (!isAbsolute(command) || !entries.includes(dirname(command))) die(`a command that is not on AGENT_PATH: ${command}`);
    try { fs.accessSync(command, C.X_OK); } catch { die(`a command that is not on AGENT_PATH: ${command}`); }
    return command;
  }
  return onPath(command) ?? die(`a command that is not on AGENT_PATH: ${command}`);
}

function caps() {
  count(0);
  const fault = takeFault("caps");
  if (fault === "sleep") sleepSync(60_000);
  if (fault === "bad") { out("hverbs=1 tools=claude more=1\n"); process.exit(0); }
  let ok = false;
  try {
    const d = conf.HEADLESS_DIR;
    const st = fs.lstatSync(d);
    ok = isAbsolute(d) && !st.isSymbolicLink() && st.isDirectory() && st.uid === UID && (st.mode & 0o777) === 0o700;
  } catch { ok = false; }
  out(`hverbs=${ok ? 1 : 0} tools=${["claude", "codex", "grok"].filter((t) => onPath(t)).join(",")}\n`);
}

// The start of a holder (hspawn and hspawn-claude, after their checks).
function start(id, cwd, exe, rest) {
  for (const a of rest) {
    if (a === "--bare" || Buffer.byteLength(a) > 131071 || /[\x00-\x08\x0b-\x1f\x7f]/.test(a)) die("an argument fails the text check");
  }
  try { if (!isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) die(`bad cwd: ${cwd}`); } catch { die(`bad cwd: ${cwd}`); }
  const base = baseDir();
  const sd = join(base, id);
  if (!okDir(sd, id)) fs.mkdirSync(sd, { mode: 0o700 });
  const dfd = fs.openSync(sd, "r");
  const lock = spawnSync("/usr/bin/flock", ["-x", "-w", "10", "3"], { stdio: ["ignore", "ignore", "ignore", dfd] });
  if (lock.status !== 0) die(`another start of this id runs: ${id}`, 4);
  const fault = takeFault("hspawn");
  if (fault === "4" || lives(procOf(sd, "holder")) || lives(procOf(sd, "pid"))) die(`a holder runs for this id: ${id}`, 4);

  rmIn(sd, "in.fifo");
  const mk = spawnSync("/usr/bin/mkfifo", ["-m", "600", join(sd, "in.fifo")]);
  if (mk.status !== 0) die("mkfifo failed");
  moveIn(sd, "out.jsonl", "out.1.jsonl");
  moveIn(sd, "gen", "gen.1");
  for (const n of ["pid", "exit", "passed", "env", "holder"]) rmIn(sd, n);
  fs.writeFileSync(join(sd, "gen.tmp"), `${randomUUID()}\n`, { mode: 0o600 });
  fs.renameSync(join(sd, "gen.tmp"), join(sd, "gen"));

  // The tool's env: the keep list that sudo let through, HOME, PATH and the fixed keys.
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (k !== "CHOIBOT_AGENT_EXEC_CONF") env[k] = v;
  env.HOME = conf.AGENT_HOME || userInfo().homedir;
  env.PATH = conf.AGENT_PATH;
  if (!env.TERM) env.TERM = "dumb";
  env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "1";
  if (conf.FAKE_LOG_DIR) env.FAKE_LOG = join(conf.FAKE_LOG_DIR, `${id}.fake.log`);
  const efd = openIn(sd, "env", C.O_WRONLY | C.O_CREAT | C.O_EXCL);
  fs.writeSync(efd, Object.entries(env).map(([k, v]) => `${k}=${v}\0`).join(""));
  fs.closeSync(efd);

  const errFd = openIn(sd, "err.log", C.O_WRONLY | C.O_APPEND | C.O_CREAT);
  // Not detached: setsid then makes the session without a fork, so child.pid is the holder.
  const child = spawn("/usr/bin/setsid", ["/bin/bash", "-p", conf.HOLDER, sd, exe, ...rest], {
    cwd, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: ["ignore", "ignore", errFd],
  });
  child.unref();
  const hp = child.pid;
  const hs = hp ? startOf(hp) : null;
  if (!hp || !hs) { rmIn(sd, "env"); die("the holder did not start", 5, tailOf(sd)); }
  fs.writeFileSync(join(sd, "holder.tmp"), `${hp} ${hs} ${BOOT} ${ownCgroup()}\n`, { mode: 0o600 });
  fs.renameSync(join(sd, "holder.tmp"), join(sd, "holder"));

  const deadline = Date.now() + Number(conf.PID_WAIT_MS || 10_000);
  for (;;) {
    if (fault !== "5" && procOf(sd, "pid")) break;
    if (fault === "5" || startOf(hp) !== hs || Date.now() > deadline) {
      try { process.kill(-hp, "SIGKILL"); } catch { /* gone */ }
      rmIn(sd, "env");
      die(`the holder wrote no pid file: ${id}`, 5, tailOf(sd));
    }
    sleepSync(10);
  }
  rmIn(sd, "env");
  process.exit(0);
}
function tailOf(sd) {
  const t = readIn(sd, "err.log") ?? "";
  const b = Buffer.from(t);
  return b.subarray(Math.max(0, b.length - 2048)).toString("utf8");
}

function hspawn() {
  if (args.length < 5) die("wrong argument count for hspawn");
  const [id, cwd, mode, dash, command, ...rest] = args;
  checkId(id);
  if (mode !== "stream") die(`a mode that is not stream: ${mode}`);
  if (dash !== "--") die("no -- before the command");
  start(id, cwd, commandOf(command), rest);
}

function hspawnClaude() {
  if (args.length < 4) die("wrong argument count for hspawn-claude");
  const [id, cwd, clone, dash, ...rest] = args;
  checkId(id);
  if (clone !== "-" && !isAbsolute(clone)) die(`bad clone: ${clone}`);
  if (dash !== "--") die("no -- before the claude args");
  if (conf.FAKE_HELPER_NO_TOKEN === "1") die("no Claude sign-in for this account", 78);
  const exe = onPath("claude") ?? die("no claude on AGENT_PATH", 127);
  start(id, cwd, exe, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages", ...rest]);
}

function hsend() {
  count(1);
  const [id] = args;
  checkId(id);
  const data = fs.readFileSync(0);
  if (data.length > MAX_FRAME) die("a frame above the limit");
  for (const b of data) if (b !== 10 && (b < 0x20 || b > 0x7e)) die("a byte that is not printable ASCII or LF");
  const sd = sessionDir(id);
  if (!sd) die(`no holder for this id: ${id}`, 3);
  const limit = Number(conf.HSEND_LIMIT_MS || 30_000);
  const deadline = Date.now() + limit;
  const late = () => lives(procOf(sd, "holder")) ? die(`the write did not end in ${limit / 1000} s: ${id}`, 5) : die(`no holder for this id: ${id}`, 3);
  const dfd = fs.openSync(sd, "r");
  const lock = spawnSync("/usr/bin/flock", ["-x", "-w", (limit / 1000).toFixed(3), "3"], { stdio: ["ignore", "ignore", "ignore", dfd] });
  if (lock.status !== 0) late();
  if (!lives(procOf(sd, "holder"))) die(`no holder for this id: ${id}`, 3);
  let fifo;
  try {
    const st = fs.lstatSync(join(sd, "in.fifo"));
    if (!st.isFIFO()) die("in.fifo is not a FIFO");
    fifo = fs.openSync(join(sd, "in.fifo"), C.O_WRONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
  } catch (e) {
    if (e.code === "ENXIO" || e.code === "ENOENT") die(`no holder for this id: ${id}`, 3);
    throw e;
  }
  let off = 0;
  while (off < data.length) {
    try { off += fs.writeSync(fifo, data, off, data.length - off); } catch (e) {
      if (e.code === "EPIPE") die(`no holder for this id: ${id}`, 3);
      if (e.code !== "EAGAIN") throw e;
      if (!lives(procOf(sd, "holder"))) die(`no holder for this id: ${id}`, 3);
      if (Date.now() > deadline) late();
      sleepSync(5);
    }
  }
  process.exit(0);
}

function hstream() {
  count(3);
  const [id, g, offText] = args;
  checkId(id);
  if (g !== "-" && !UUID.test(g)) die("a gen that is not - or a UUID");
  if (!/^\d{1,15}$/.test(offText)) die("an offset that is not a number");
  const off = Number(offText);
  const header = (gen, size, from) => out(`${JSON.stringify({ gen, size, from })}\n`);
  if (takeFault("hstream") === "bad") { out("{\"gen\":\n"); process.exit(0); }
  const sd = sessionDir(id);
  const cur = sd ? genOf(sd) : null;
  if (!sd || !cur) { header(null, 0, 0); process.exit(0); }
  const old = genOf(sd, "gen.1");
  const isOld = g === old && g !== cur;
  const gen = isOld ? old : cur;
  const fd = openIn(sd, isOld ? "out.1.jsonl" : "out.jsonl");
  if (fd === null) { header(gen, 0, 0); process.exit(0); }
  const size = fs.fstatSync(fd).size;
  let pos = g === gen && off <= size ? off : 0;
  header(gen, size, pos);
  const buf = Buffer.allocUnsafe(1 << 20);
  const read = () => {
    const n = fs.readSync(fd, buf, 0, buf.length, pos);
    if (n > 0) { writeAll(1, buf.subarray(0, n)); pos += n; }
    return n;
  };
  // It follows the file while the tool of this gen lives (or its holder, before the pid file).
  const follows = () => {
    if (isOld || genOf(sd) !== gen) return false;
    const t = procOf(sd, "pid");
    return t ? lives(t) : lives(procOf(sd, "holder"));
  };
  for (;;) {
    if (read() > 0) continue;
    if (!follows()) { while (read() > 0) { /* the rest */ } break; }
    sleepSync(20);
  }
  process.exit(0);
}

function hkill() {
  count(1, 2);
  const [id, word] = args;
  checkId(id);
  if (word !== undefined && word !== "int" && word !== "purge") die(`a word that is not int or purge: ${word}`);
  if (takeFault("hkill") === "fail") die("hkill failed (a test fault)", 1);
  const sd = sessionDir(id);
  if (!sd) process.exit(0);
  const h = procOf(sd, "holder");
  const t = procOf(sd, "pid");
  const sig = (pid, s) => { try { process.kill(pid, s); } catch { /* gone */ } };
  if (word === "int" && lives(t)) {
    sig(t.pid, "SIGINT");
    const end = Date.now() + 10_000;
    while (lives(t) && Date.now() < end) sleepSync(20);
  }
  const cg = h && h.boot === BOOT && h.cgroup.endsWith(`headless-${id}.scope`) && h.cgroup !== ownCgroup() ? h.cgroup : null;
  const swept = () => {
    if (!cg) return [];
    try {
      return fs.readFileSync(`/sys/fs/cgroup${cg}/cgroup.procs`, "utf8").split("\n").map(Number).filter((p) => p > 0 && p !== process.pid && startOf(p) !== null);
    } catch { return []; }
  };
  const left = () => lives(h) || lives(t) || swept().length > 0;
  const send = (s) => {
    if (lives(h)) sig(-h.pid, s);
    if (lives(t)) sig(t.pid, s);
    for (const p of swept()) sig(p, s);
  };
  if (left()) {
    send("SIGTERM");
    const end = Date.now() + 5000;
    while (left() && Date.now() < end) sleepSync(20);
    if (left()) send("SIGKILL");
  }
  if (word === "purge") fs.rmSync(sd, { recursive: true, force: true });
  process.exit(0);
}

function halive() {
  count(1);
  const [id] = args;
  checkId(id);
  const fault = takeFault("halive");
  if (fault === "bad") { out("not json\n"); process.exit(0); }
  if (fault === "sleep") sleepSync(60_000);
  const sd = sessionDir(id);
  if (!sd) { out(`${JSON.stringify({ holder: false, tool: false, gen: null, exit: null })}\n`); process.exit(0); }
  let exit = null;
  const text = (readIn(sd, "exit") ?? "").trim();
  if (/^\d{1,3}$/.test(text)) {
    const code = Number(text);
    let at = 0;
    try { at = Math.round(fs.lstatSync(join(sd, "exit")).mtimeMs); } catch { /* gone */ }
    const name = code > 128 ? Object.entries(osc.signals).find(([, n]) => n === code - 128)?.[0] : undefined;
    exit = { code, signal: name ? name.replace(/^SIG/, "") : null, at };
  }
  out(`${JSON.stringify({ holder: lives(procOf(sd, "holder")), tool: lives(procOf(sd, "pid")), gen: genOf(sd), exit })}\n`);
  process.exit(0);
}

function hread() {
  count(2);
  const [id, what] = args;
  checkId(id);
  if (takeFault("hread") === "fail") die("hread failed (a test fault)", 1);
  const name = { passed: "passed", err: "err.log", exit: "exit" }[what];
  if (!name) die(`a name that is not passed, err or exit: ${what}`);
  const sd = sessionDir(id);
  if (!sd) process.exit(0);
  const fd = openIn(sd, name);
  if (fd === null) process.exit(0);
  const all = fs.readFileSync(fd);
  let b = all;
  if (what === "passed" && all.length > 1 << 20) {
    b = all.subarray(all.length - (1 << 20));
    b = b.subarray(b.indexOf(10) + 1);
  } else if (what === "err") b = all.subarray(Math.max(0, all.length - (64 << 10)));
  else if (what === "exit") b = Buffer.from(`${all.toString("utf8").split("\n")[0]}\n`);
  writeAll(1, b);
  process.exit(0);
}

for (const a of verb === "hspawn" || verb === "hspawn-claude" ? args.slice(0, args.indexOf("--") + 1 || args.length) : args) {
  if (/[\x00-\x1f\x7f]/.test(a)) die("a control character in an argument");
}
({ caps, hspawn, "hspawn-claude": hspawnClaude, hsend, hstream, hkill, halive, hread })[verb]();
