"use strict";
// server/agents/runtimes/turn-runner.cjs — the runner of a worker on a turn tool (Codex).
//
// The console starts it as `node -e <this file> -- <mode> <json>` (runtimes/codex.ts): in the
// holder of a worker with no terminal (basic protection), or through the helper's `hspawn` (strong
// protection; there the env is the helper's agent env, so every input is in <json>). It is one
// argument of the helper: it stays below 131071 bytes, with no control character but LF and TAB.
//
// Modes:
//   turn    the worker. It speaks the console's side of Claude's message stream (headless/stream.ts).
//           In (stdin, one JSON line each): user {uuid, message}, control_request {request_id,
//           request: {subtype: interrupt | set_model}}.
//           Out (stdout, one JSON line each): system/init at each turn, one user line (isReplay)
//           for each message that a turn takes, assistant and user (tool_result) lines,
//           system/turn_note, result, control_response. The lines with a uuid and a timestamp are
//           also the lines of the thread file that the console writes (headless/wiring.ts).
//           Each turn is one `codex exec --json` child with the prompt on its stdin; a later turn
//           resumes the thread. A message that comes during a turn waits and goes with the next
//           turn (the texts joined).
//   login   `codex login --device-auth`: a "login" line with the link and the code, then one with
//           the end. Nothing of its output goes to stderr (the code is in out.jsonl only).
//   status  `codex login status`: a "login" line, signedIn true or false, and models (the ids that
//           the account lists, from models_cache.json; none when it is not signed in).
//   logout  `codex logout`: a "login" line, signedOut true or false.
//
// <json>: bin (the absolute path of the Codex program), pathDir (its search tool), id (the agent),
// model, thread (the thread to resume), instructions (the agent's own text, in its profile),
// version (of the Codex package),
// home (tests only: the Codex folder; else ~/.codex-agents of the account, 0700).
//
// RESTS ON THE REAL RUN OF 2026-12-10 (Codex 0.175.0, a ChatGPT plan): the lines of `exec --json`
// and `exec resume` for an answer, a command, a refused model and a missing sign-in (codexLine,
// itemLine), the keys of config.toml, the profile file (`-p <name>` layers
// $CODEX_HOME/<name>.config.toml; a resume keeps its text), the end of a turn at SIGINT (exit 1,
// no turn line after it), the usage of turn.completed (usageOf), the texts of a refused model and
// of the warnings at a model change, and models_cache.json (listedModels).
// RESTS ON THE DOCS: the items file_change, mcp_tool_call, web_search and todo_list (not seen: the
// model of `exec` has no plan tool), and the usage-limit texts (LIMIT_WORDS).
// Plain JS (CommonJS for `node -e`), with no package.

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

// The keys that never reach the Codex program (as the helper's KEY_NAMES): Codex signs in only
// with the account's sign-in file.
const KEY_NAMES = [
  "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY",
  "CODEX_API_KEY", "XAI_API_KEY", "CLAUDE_CODE_SIMPLE",
];
const HOME_NAME = ".codex-agents";
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const THREAD_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const LINE_MAX = 4 << 20;      // a longer input line of the console or of Codex is skipped
const MODELS_FILE = "models_cache.json";
const MODELS_FILE_MAX = 1 << 20; // a larger models file gives no list
const MODELS_MAX = 32;
const OUTPUT_MAX = 4000;        // the output of one step in the thread
const NOTE_MAX = 300;
const STOP_MS = 5000;           // SIGINT, then SIGTERM after this long, then SIGKILL
// Shared keys only (each agent's own text is in its profile). RESTS ON THE DOCS.
const CONFIG = [
  "# Written by the console's turn runner at each start. A change here goes at the next start.",
  'forced_login_method = "chatgpt"',
  'cli_auth_credentials_store = "file"',
  "check_for_update_on_startup = false",
  "",
].join("\n");
// The flags of each turn (`exec` and `exec resume` both list them).
const TURN_FLAGS = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"];

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v : "");
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const put = (o) => { process.stdout.write(`${JSON.stringify(o)}\n`); };

function quit(text, code) {
  process.stderr.write(`turn runner: ${text}\n`);
  process.exit(code ?? 2);
}

// A token-like word goes out of a text that the page or a log can show.
function hide(text) {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[hidden]")
    .replace(/\b(sk|rt|at)-[A-Za-z0-9_-]{12,}/g, "[hidden]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[hidden]");
}
function oneLine(text, max) {
  // eslint-disable-next-line no-control-regex
  const t = hide(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// Whole lines of a stream; a line above LINE_MAX is skipped.
function lines(stream, onLine) {
  let buf = "";
  let skip = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (skip) { skip = false; continue; }
      if (line.trim()) onLine(line);
    }
    if (buf.length > LINE_MAX) { buf = ""; skip = true; }
  });
}

function parseJson(line) {
  try { const v = JSON.parse(line); return isObj(v) ? v : null; } catch { return null; }
}

// ── settings ──────────────────────────────────────────────────────────────────────────────────

const mode = process.argv[1];
const cfg = parseJson(process.argv[2] ?? "");
if (!cfg) quit("bad settings");
const bin = str(cfg.bin);
if (!path.isAbsolute(bin)) quit("the Codex program needs an absolute path");
const home = path.isAbsolute(str(cfg.home)) ? str(cfg.home) : path.join(os.userInfo().homedir, HOME_NAME);

// The Codex folder of this account: a real folder of this account, 0700.
function ownHome() {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(home);
  if (!st.isDirectory()) quit("the Codex folder is not a folder");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) quit("the Codex folder is of another account");
  fs.chmodSync(home, 0o700);
  writeIfNew(path.join(home, "config.toml"), CONFIG);
}

function writeIfNew(file, text) {
  try { if (fs.readFileSync(file, "utf8") === text) return; } catch { /* no file yet */ }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// A TOML basic string.
function tomlStr(s) {
  // eslint-disable-next-line no-control-regex
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\u0000-\u001f\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}

// The env of a Codex child: the runner's, with no key of KEY_NAMES, and the Codex folder.
function childEnv() {
  const env = { ...process.env };
  for (const k of KEY_NAMES) delete env[k];
  env.CODEX_HOME = home;
  // The search tool of the package (RESTS ON THE PACKAGE LISTING: vendor/<target>/codex-path).
  const dir = str(cfg.pathDir);
  if (path.isAbsolute(dir)) env.PATH = env.PATH ? `${dir}${path.delimiter}${env.PATH}` : dir;
  return env;
}

// A signal to the child and to what it started (its own process group).
function signal(c, sig) {
  try { process.kill(-c.pid, sig); } catch { try { c.kill(sig); } catch { /* gone */ } }
}

// ── the end classes ───────────────────────────────────────────────────────────────────────────

// The real text of a model that the plan does not give (2026-12-10): an "error" line, then
// turn.failed with the same text, exit 1.
const MODEL_REFUSED = /The '([^']{1,64})' model is not supported when using Codex with a ChatGPT account/;
// RESTS ON THE DOCS, except "401 Unauthorized" (the real text with no sign-in file).
const LOGIN_WORDS = /not (logged|signed) in|log ?in again|sign ?in again|please (log|sign) ?in|unauthori[sz]ed|\b401\b|token (has )?expired|refresh token|codex login/i;
const LIMIT_WORDS = /usage limit|rate limit|quota|\b429\b|too many requests|limit (was |has been )?reached/i;

function endOf(t, code) {
  if (t.interrupted) return "interrupted";
  if (code === 0 && !t.failed) return "ok";
  const why = `${t.failure} ${t.stderr}`;
  if (MODEL_REFUSED.test(why)) return "error";
  if (LOGIN_WORDS.test(why)) return "login";
  if (LIMIT_WORDS.test(why)) return "limit";
  return "error";
}

function endText(end, t, code) {
  if (end === "interrupted") return "Interrupted";
  if (end === "login") return "Codex is not signed in. Sign in to Codex in Settings, then send again.";
  if (end === "limit") return "Codex: the usage limit of the plan is reached. Send again when it has room.";
  const refused = MODEL_REFUSED.exec(`${t.failure} ${t.stderr}`);
  if (refused) {
    const id = MODEL_RE.test(refused[1]) ? refused[1] : (t.model ?? "default");
    return `Codex cannot use the model ${id} with this sign-in. Pick another model, then send again.`;
  }
  const why = oneLine(t.failure || lastLine(t.stderr) || (code === null ? "the program was stopped" : `exit code ${code}`), 200);
  return `Codex ended with an error: ${why}`;
}

function lastLine(text) {
  const ls = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return ls.length ? ls[ls.length - 1] : "";
}

// The usage of turn.completed is the running total of the thread (the real run of 2026-12-10),
// not the tokens of the turn. cached_input_tokens and cache_write_input_tokens are parts of
// input_tokens; reasoning_output_tokens is a part of output_tokens.
const USAGE_KEYS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"];
const ZERO = Object.freeze(Object.fromEntries(USAGE_KEYS.map((k) => [k, 0])));
const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
function usageOf(u) {
  if (!isObj(u) || !USAGE_KEYS.some((k) => count(u[k]) !== null)) return null;
  return Object.fromEntries(USAGE_KEYS.map((k) => [k, count(u[k]) ?? 0]));
}
// The tokens of one turn: this total less the last total of the thread. Not known (null) when
// the last total is not known, or when a count goes down.
function usageDiff(total, last) {
  if (!total || !last) return null;
  const d = Object.fromEntries(USAGE_KEYS.map((k) => [k, total[k] - last[k]]));
  return USAGE_KEYS.every((k) => d[k] >= 0) ? d : null;
}
const fmt = (n) => Math.round(n).toLocaleString("en-US");
function tokensNote(u) {
  if (!u) return null;
  const parts = (list) => { const p = list.filter(([n]) => n > 0).map(([n, w]) => `${fmt(n)} ${w}`); return p.length ? ` (${p.join(", ")})` : ""; };
  const inParts = parts([[u.cached_input_tokens, "cached"], [u.cache_write_input_tokens, "written to the cache"]]);
  const outParts = parts([[u.reasoning_output_tokens, "reasoning"]]);
  return `Tokens: ${fmt(u.input_tokens)} in${inParts}, ${fmt(u.output_tokens)} out${outParts}`;
}

// The warnings of Codex at a model change (the real texts of 2026-12-10): the menu of the page
// changes the model, so they are no news to the user.
const QUIET_WARNINGS = [
  /^This session was recorded with model `[^`]*` but is resuming with `/,
  /^Model metadata for `[^`]*` not found\b/,
];

// ── turn mode ─────────────────────────────────────────────────────────────────────────────────

function turnMode() {
  const id = str(cfg.id);
  if (!SAFE_ID.test(id)) quit("bad agent id");
  let model = MODEL_RE.test(str(cfg.model)) ? str(cfg.model) : null;
  let thread = THREAD_RE.test(str(cfg.thread)) ? str(cfg.thread) : null;
  // The last usage total of the thread. A thread of an earlier runner (a restart, a resume) has
  // no known total: its first turn here reports no usage.
  let total = thread ? null : ZERO;
  const version = /^[0-9A-Za-z.+-]{1,40}$/.test(str(cfg.version)) ? str(cfg.version) : null;
  ownHome();
  // The agent's own text: its profile, on an exec that starts a thread only. The file is there
  // only while that exec runs. RESTS ON THE DOCS: a resume keeps the text of its thread, and
  // `exec resume` gets no `-p`.
  const instructions = str(cfg.instructions).trim();
  const profile = instructions ? `agent-${id}` : null;
  const profileFile = profile ? path.join(home, `${profile}.config.toml`) : null;
  const dropProfile = () => { if (profileFile) try { fs.unlinkSync(profileFile); } catch { /* no file */ } };

  const queue = [];
  let child = null;
  let turn = null;
  let ending = false;
  let turns = 0;

  const init = () => put({
    type: "system", subtype: "init", uuid: uuid(), session_id: thread ?? "", model, runtime: "codex",
    codex_version: version, cwd: process.cwd(),
  });
  const assistant = (content) => put({
    type: "assistant", uuid: uuid(), timestamp: now(), session_id: thread ?? "",
    message: { role: "assistant", model, content },
  });
  const toolResult = (useId, text, isError) => put({
    type: "user", uuid: uuid(), timestamp: now(), session_id: thread ?? "",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: useId, content: text.slice(0, OUTPUT_MAX), is_error: isError }] },
  });
  const note = (text) => put({ type: "system", subtype: "turn_note", uuid: uuid(), timestamp: now(), text });
  const answer = (rid, ok, response, error) => put({
    type: "control_response",
    response: ok ? { subtype: "success", request_id: rid, ...(response ? { response } : {}) } : { subtype: "error", request_id: rid, error },
  });

  // One step of the thread: its tool_use at the first sight, its tool_result at its end.
  function step(t, kind, item, name, input, output, failed) {
    const useId = `${t.key}-${item.id}`;
    if (!t.seen.has(item.id)) {
      t.seen.add(item.id);
      assistant([{ type: "tool_use", id: useId, name, input }]);
    }
    if (kind === "item.completed") toolResult(useId, output, failed);
  }

  // One item of `exec --json` (RESTS ON THE DOCS: the item types and their fields).
  function itemLine(t, kind, item) {
    if (!isObj(item) || !str(item.id)) return;
    const failed = item.status === "failed";
    switch (item.type) {
      case "agent_message": {
        const text = str(item.text).trim();
        if (kind === "item.completed" && text) { t.last = text; assistant([{ type: "text", text }]); }
        return;
      }
      case "command_execution": {
        const exit = typeof item.exit_code === "number" ? item.exit_code : null;
        step(t, kind, item, "Bash", { command: str(item.command) }, str(item.aggregated_output), failed || (exit !== null && exit !== 0));
        return;
      }
      case "file_change": {
        if (kind !== "item.completed") return;
        const changes = Array.isArray(item.changes) ? item.changes.filter(isObj) : [];
        const input = changes.length === 1 ? { file_path: str(changes[0].path) } : { description: `Change ${changes.length} files` };
        step(t, kind, item, "Edit", input, changes.map((c) => `${str(c.kind)} ${str(c.path)}`).join("\n"), failed);
        return;
      }
      case "mcp_tool_call": {
        const name = `mcp__${str(item.server) || "tool"}__${str(item.tool) || "call"}`;
        const output = item.error ? str(isObj(item.error) ? item.error.message : item.error) : JSON.stringify(item.result ?? "");
        step(t, kind, item, name, isObj(item.arguments) ? item.arguments : {}, output, failed || Boolean(item.error));
        return;
      }
      case "web_search":
        step(t, kind, item, "WebSearch", { query: str(item.query) }, "", false);
        return;
      case "todo_list":
        step(t, kind, item, "TodoWrite", {}, "", false);
        return;
      case "error": {
        const text = str(item.message).trim();
        if (kind === "item.completed" && text && !QUIET_WARNINGS.some((re) => re.test(text))) note(`Codex: ${oneLine(text, NOTE_MAX)}`);
        return;
      }
      default:
        return; // reasoning and any type of a later version
    }
  }

  // One line of `exec --json` (RESTS ON THE DOCS: the event types and their fields).
  function codexLine(t, line) {
    const e = parseJson(line);
    if (!e) return;
    switch (e.type) {
      case "thread.started":
        if (THREAD_RE.test(str(e.thread_id)) && e.thread_id !== thread) {
          thread = e.thread_id;
          total = t.fresh ? ZERO : null; // a new thread starts at zero
          init();
        }
        return;
      case "turn.completed":
        t.total = usageOf(e.usage) ?? t.total;
        return;
      case "turn.failed":
        t.failed = true;
        t.failure = str(isObj(e.error) ? e.error.message : "") || "the turn failed";
        return;
      case "error":
        // Also a step of a retry: it counts only at an end that is not ok.
        t.failure = str(e.message) || t.failure;
        return;
      case "item.started": case "item.updated": case "item.completed":
        itemLine(t, e.type, e.item);
        return;
      default:
        return;
    }
  }

  function startTurn() {
    if (child || ending || !queue.length) return;
    const batch = queue.splice(0);
    turns += 1;
    const t = {
      key: crypto.randomBytes(4).toString("hex"), seen: new Set(), interrupted: false, failed: false, failure: "", stderr: "",
      total: null, fresh: !thread, model, last: "", done: false, stopTimer: null,
    };
    turn = t;
    init();
    for (const m of batch) put({ type: "user", isReplay: true, uuid: m.uuid, timestamp: now(), message: { role: "user", content: [{ type: "text", text: m.text }] } });
    const pick = model ? ["-m", model] : [];
    if (!thread && profileFile) writeIfNew(profileFile, `developer_instructions = ${tomlStr(instructions)}\n`);
    t.profile = !thread && profileFile !== null;
    const args = thread
      ? ["exec", "resume", ...TURN_FLAGS, ...pick, thread, "-"]
      : ["exec", ...TURN_FLAGS, ...pick, ...(profile ? ["-p", profile] : []), "-"];
    let c;
    try {
      c = spawn(bin, args, { cwd: process.cwd(), env: childEnv(), stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (err) {
      t.failure = `the program did not start (${str(err && err.code) || "error"})`;
      endTurn(t, null);
      return;
    }
    child = c;
    t.child = c;
    c.on("error", (err) => {
      t.failure = `the program did not start (${str(err && err.code) || "error"})`;
      if (c.pid === undefined) endTurn(t, null);
    });
    c.stdin.on("error", () => { /* the program ended before it read the prompt */ });
    c.stdin.end(batch.map((m) => m.text).join("\n\n"));
    lines(c.stdout, (line) => codexLine(t, line));
    c.stderr.setEncoding("utf8");
    c.stderr.on("data", (s) => { t.stderr = (t.stderr + s).slice(-4096); });
    c.on("close", (code) => endTurn(t, code));
  }

  function endTurn(t, code) {
    if (t.done) return;
    t.done = true;
    if (t.stopTimer) clearTimeout(t.stopTimer);
    if (t.profile) dropProfile();
    if (turn === t) { turn = null; child = null; }
    const end = endOf(t, code);
    // A turn with no usage line (interrupted, failed) reports none: its tokens come in the total
    // of the next turn, and so in its difference.
    const usage = usageDiff(t.total, total);
    if (t.total) total = t.total;
    const tokens = tokensNote(usage);
    if (tokens) note(tokens);
    const text = end === "ok" ? t.last : endText(end, t, code);
    if (end !== "ok") note(text);
    if (end === "error" && t.stderr.trim()) process.stderr.write(`codex: ${oneLine(lastLine(t.stderr), 300)}\n`);
    put({
      type: "result", uuid: uuid(), subtype: end === "ok" ? "success" : "error_during_execution", is_error: end !== "ok",
      session_id: thread ?? "", result: text, num_turns: turns, end, ...(usage ? { usage } : {}),
    });
    if (ending) { process.exit(0); return; }
    startTurn();
  }

  function interrupt() {
    const t = turn;
    if (!t || !t.child || t.interrupted) return;
    t.interrupted = true;
    signal(t.child, "SIGINT");
    t.stopTimer = setTimeout(() => {
      signal(t.child, "SIGTERM");
      t.stopTimer = setTimeout(() => signal(t.child, "SIGKILL"), STOP_MS);
    }, STOP_MS);
  }

  lines(process.stdin, (line) => {
    const o = parseJson(line);
    if (!o) return;
    if (o.type === "user") {
      const m = isObj(o.message) ? o.message : {};
      const text = typeof m.content === "string" ? m.content
        : Array.isArray(m.content) ? m.content.filter((b) => isObj(b) && b.type === "text").map((b) => str(b.text)).join("\n") : "";
      if (!text.trim()) return;
      queue.push({ uuid: str(o.uuid) || uuid(), text });
      startTurn();
    } else if (o.type === "control_request") {
      const rid = str(o.request_id);
      const r = isObj(o.request) ? o.request : {};
      if (r.subtype === "interrupt") { interrupt(); answer(rid, true); }
      else if (r.subtype === "set_model") {
        // "default": no -m, the tool's own default model.
        if (r.model === "default") { model = null; answer(rid, true, { model: "default" }); }
        else if (MODEL_RE.test(str(r.model))) { model = str(r.model); answer(rid, true, { model }); }
        else answer(rid, false, null, "not a model name");
      } else answer(rid, false, null, "not known to this runner");
    }
  });
  // The console's side closed: the turn ends, then the runner.
  process.stdin.on("end", () => { ending = true; if (!child) process.exit(0); });
  process.on("SIGINT", interrupt);
  for (const sig of ["SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      ending = true;
      if (!child) process.exit(0);
      signal(child, "SIGTERM");
      setTimeout(() => process.exit(0), STOP_MS).unref();
    });
  }
}

// ── the sign-in modes ─────────────────────────────────────────────────────────────────────────

// The child's output stays here: only the "login" lines go out.
function run(args, onOut, done) {
  let c;
  try {
    c = spawn(bin, args, { cwd: process.cwd(), env: childEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  } catch { done(null); return null; }
  let over = false;
  const end = (code) => { if (!over) { over = true; done(code); } };
  c.on("error", () => { if (c.pid === undefined) end(null); });
  for (const s of [c.stdout, c.stderr]) { s.setEncoding("utf8"); s.on("data", (d) => onOut(d)); }
  c.on("close", (code) => end(code));
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, () => { signal(c, "SIGTERM"); setTimeout(() => process.exit(0), STOP_MS).unref(); });
  return c;
}

// RESTS ON THE DOCS: the form of the link and of the code (C1 gives them). The console checks the
// host of the link against its fixed list.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const LINK = /https:\/\/[^\s"'<>()]+/;
const CODE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;

function loginMode() {
  ownHome();
  const auth = path.join(home, "auth.json");
  const before = (() => { try { return fs.statSync(auth).mtimeMs; } catch { return 0; } })();
  let text = "";
  let shown = false;
  run(["login", "--device-auth"], (d) => {
    if (shown) return;
    text = (text + d.replace(ANSI, "")).slice(-16384);
    const url = LINK.exec(text);
    const code = url ? CODE.exec(text.slice(url.index + url[0].length)) ?? CODE.exec(text) : null;
    if (url && code) {
      shown = true;
      put({ type: "login", state: "waiting", url: url[0].replace(/[.,;:]+$/, ""), code: code[1] });
    }
  }, (code) => {
    if (code !== 0) { put({ type: "login", state: "failed", reason: shown ? "refused" : "no-code" }); process.exit(0); }
    let saved = false;
    try { saved = fs.statSync(auth).mtimeMs > before; } catch { saved = false; }
    if (!saved) { put({ type: "login", state: "failed", reason: "not-saved" }); process.exit(0); }
    run(["login", "status"], () => { /* its text can name the account: not used */ }, (s) => {
      put(s === 0 ? { type: "login", state: "done" } : { type: "login", state: "failed", reason: "not-saved" });
      process.exit(0);
    });
  });
}

// The ids that the account lists: models_cache.json of the Codex folder, which Codex writes (the
// vendor's own file; its shape can change). Only "slug" and "visibility" are read; a broken,
// missing or too large file gives no id. Seen 2026-12-10: { models: [{ slug, visibility:
// "list" | "hide", … }], … }, written at the first turn of the account.
function listedModels() {
  let fd = null;
  try {
    fd = fs.openSync(path.join(home, MODELS_FILE), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MODELS_FILE_MAX) return [];
    const buf = Buffer.alloc(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    const doc = JSON.parse(buf.subarray(0, n).toString("utf8"));
    if (!isObj(doc) || !Array.isArray(doc.models)) return [];
    const ids = [];
    for (const m of doc.models) {
      if (ids.length >= MODELS_MAX) break;
      if (!isObj(m) || m.visibility !== "list") continue;
      const id = str(m.slug);
      if (MODEL_RE.test(id) && id !== "default" && !ids.includes(id)) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function statusMode() {
  ownHome();
  run(["login", "status"], () => { /* not used */ }, (code) => {
    put({ type: "login", state: "status", signedIn: code === 0, models: code === 0 ? listedModels() : [] });
    process.exit(0);
  });
}

function logoutMode() {
  ownHome();
  run(["logout"], () => { /* not used */ }, (code) => {
    let gone = false;
    try { fs.statSync(path.join(home, "auth.json")); } catch { gone = true; }
    put({ type: "login", state: "signed-out", signedOut: code === 0 || gone });
    process.exit(0);
  });
}

if (mode === "turn") turnMode();
else if (mode === "login") loginMode();
else if (mode === "status") statusMode();
else if (mode === "logout") logoutMode();
else quit("bad mode");
