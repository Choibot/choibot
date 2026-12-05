#!/usr/bin/env node
// server/agents/testdata/headless/fake-stream-claude.mjs — a fake `claude -p` with a message
// stream, for the tests of the headless host. No model, no network. As claude 2.1.332
// (stream-2.1.332.txt, stream-2.1.332-commands.txt and README.md here):
//   - input lines end at "\n" only (not at U+2028/U+2029); an empty line is skipped; a line that is
//     not JSON ends it at once, with claude's error text (exit 1);
//   - each input: command_lifecycle queued (command_uuid = the uuid of our line), started, …,
//     completed: a message that joined a turn before the result, the turn's own input after it;
//     at an interrupt: the result, then cancelled;
//   - a message: init, its replay (with our uuid), an assistant text, a result;
//   - a message that comes during a turn joins it: its replay, one more turn, and the result has
//     the text of the last reply;
//   - an input that starts with "/" never joins a turn. A known local command (/compact, /model,
//     /clear, /context) waits until the turn ends. /model: init, the assistant text, the replay
//     "<command-name>/model</command-name>…" with our uuid, a result with the same text, 0 turns.
//     /compact as the real one (status, init, compact_boundary, a synthetic user line, a synthetic
//     assistant line, the replay of its stdout with a new uuid, its own replay with our uuid, a
//     result with "", 0 turns). /clear as the real one: conversation_reset (user_message_uuid =
//     our uuid), a new session id, init, its replay, a result with "", 0 turns. An unknown
//     command ("/nosuchcmd now") is a message to the model, as "/tmp/x is full";
//   - /fake-noreplay (the fake's own): a local command with no replay (an input that only its
//     command_lifecycle closes);
//   - an interrupt: control_response success, "[Request interrupted by user]", then a result
//     error_during_execution with no "result" key;
//   - set_model (seen in one real run of 2.1.335): control_response success with the model, or error
//     with a text. The turn that runs goes on; the next init has the new model.
// Knobs at the start of a message: "[fake sleep=<ms> split=<ms>]": the turn takes <ms>; the
// result line is written in two parts, <ms> apart. "[fake limit]": the plan is at its limit: init,
// the replay, an error result with claude's limit words, then exit 1 (with FAKE_TRANSCRIPT=1, the
// limit words also go into the session file, as claude's API error line: isApiErrorMessage). "[fake model=refuse]" and
// "[fake model=silent]": each later set_model is refused, or gets no answer.
// "[fake wait=<ms>]": no line for <ms> after the init (as a long wait for the model's first byte).
// "[fake think=<ms>]": thinking_tokens lines for <ms> before the replay (as 2.1.337 on a long
// first thinking); with "otheruuid" their user_message_uuid is not ours. "[fake noreplay]": after
// the init (and the wait and the thinking, if asked), the result: no replay and no line of the
// assistant ("[fake noreplay error]": an error result, as an interrupt before the replay). "[fake otherturn]": first a turn of no message (init,
// a thinking_tokens line of another uuid, a result), then the turn of this one.
// FAKE_SIGNED_OUT=1: the login is signed out: claude's sign-out words on stderr about 300 ms after
// the start, before any init, then exit (FAKE_EXIT, else 1).
// FAKE_EXIT=<code>: exit with that code about 300 ms after the start, with no output (with
// FAKE_STDERR_JSON=<a JSON string>: that text on stderr just before the exit).
// FAKE_LOG: each input line that it read, appended as one JSON line (for the tests).
// FAKE_ENV_LOG: at start, {env, umask} of this process, as one JSON line.
// FAKE_TRANSCRIPT=1 (off without it): each replay of a message and each assistant text also goes,
// as one line, into the session file where Claude keeps it:
// <CLAUDE_CONFIG_DIR or $HOME/.claude>/projects/<cwd with each "/" and "." as "-">/<session id>.jsonl
// (the lines that the console's thread reader takes: parentUuid first, uuid, timestamp, message).
import { appendFileSync, mkdirSync, readFileSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join as pathJoin } from "node:path";

const args = process.argv.slice(2);
// --resume=<id> (the console's form), or --resume <id>.
const at = args.indexOf("--resume");
const joined = args.find((a) => a.startsWith("--resume="));
let sessionId = joined ? joined.slice("--resume=".length) : at >= 0 && args[at + 1] ? args[at + 1] : randomUUID();
const startWord = args.includes("--model") ? args[args.indexOf("--model") + 1] : "haiku";
let model = /^(fable|opus|sonnet|haiku)$/.test(startWord) ? `claude-${startWord}-5-5` : startWord;
let lastText = "";
let modelKnob = "";           // "refuse" or "silent": how set_model answers
const queue = [];
// While a message runs: { timer, uuids (its commands), turns, text, split, joinable }.
let turn = null;

if (process.env.FAKE_ENV_LOG) {
  const umask = /^Umask:\s*(\d+)/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? null;
  appendFileSync(process.env.FAKE_ENV_LOG, `${JSON.stringify({ env: process.env, umask })}\n`);
}

if (process.env.FAKE_SIGNED_OUT === "1") {
  setTimeout(() => {
    process.stderr.write("Not logged in · Please run /login\n");
    process.exit(Number(process.env.FAKE_EXIT || 1));
  }, 300);
} else if (process.env.FAKE_EXIT) {
  setTimeout(() => {
    if (process.env.FAKE_STDERR_JSON) writeSync(2, JSON.parse(process.env.FAKE_STDERR_JSON));
    process.exit(Number(process.env.FAKE_EXIT));
  }, 300);
}

const out = (v) => writeSync(1, `${JSON.stringify(v)}\n`);
const usage = { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 };
const lifecycle = (uuid, state) => out({ type: "command_lifecycle", command_uuid: uuid, state, uuid: randomUUID(), session_id: sessionId });

function init() {
  out({
    type: "system", subtype: "init", cwd: process.cwd(), session_id: sessionId, tools: ["Bash", "Read", "Edit"],
    mcp_servers: [], model, permissionMode: "bypassPermissions", slash_commands: ["compact", "context", "model", "clear"],
    apiKeySource: "none", claude_code_version: "2.1.332", output_style: "default", agents: ["general-purpose"], skills: [],
    plugins: [], uuid: randomUUID(), user_message_uuids: [],
  });
}
// One line of the session file (FAKE_TRANSCRIPT=1).
function transcript(type, message, uuid, extra = {}) {
  if (process.env.FAKE_TRANSCRIPT !== "1") return;
  const dir = pathJoin(process.env.CLAUDE_CONFIG_DIR || pathJoin(process.env.HOME ?? "", ".claude"), "projects", process.cwd().replace(/[/.]/g, "-"));
  mkdirSync(dir, { recursive: true });
  appendFileSync(pathJoin(dir, `${sessionId}.jsonl`), `${JSON.stringify({ parentUuid: null, isSidechain: false, type, message, uuid, timestamp: new Date().toISOString(), sessionId, cwd: process.cwd(), ...extra })}\n`);
}
const assistant = (text) => {
  lastText = text;
  const uuid = randomUUID();
  const message = { id: `msg_${randomUUID().slice(0, 8)}`, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: null, usage };
  out({ type: "assistant", parent_tool_use_id: null, session_id: sessionId, uuid, message });
  transcript("assistant", message, uuid);
};
const replay = (message, uuid) => {
  out({ type: "user", message, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: new Date().toISOString(), isReplay: true });
  transcript("user", message, uuid);
};
// As 2.1.332: "type" is not the first key; an error result has no "result" key.
const result = (subtype, text, turns, isError = false) => ({
  duration_api_ms: turns ? 10 : 0, stop_reason: isError ? null : "end_turn", session_id: sessionId, type: "result", subtype,
  is_error: isError, duration_ms: 12, num_turns: turns, ...(isError ? {} : { result: text }), total_cost_usd: 0, usage,
  modelUsage: {}, permission_denials: [], uuid: randomUUID(),
});
const textOf = (m) => (typeof m?.content === "string" ? m.content
  : Array.isArray(m?.content) ? m.content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "");
const command = (name, a) => `<command-name>${name}</command-name>\n            <command-message>${name.slice(1)}</command-message>\n            <command-args>${a}</command-args>`;

function knobs(text) {
  const m = /^\[fake([^\]]*)\]/.exec(text);
  const get = (k) => Number((new RegExp(`${k}=(\\d+)`).exec(m?.[1] ?? "") ?? [])[1] ?? 0);
  const model = /model=(refuse|silent)/.exec(m?.[1] ?? "")?.[1] ?? "";
  const word = (w) => new RegExp(`(^|\\s)${w}(\\s|$)`).test(m?.[1] ?? "");
  return { sleep: get("sleep"), split: get("split"), think: get("think"), wait: get("wait"), model, limit: word("limit"), noreplay: word("noreplay"), error: word("error"), otheruuid: word("otheruuid"), otherturn: word("otherturn") };
}

// The end of a turn: completed of the joined messages, the result line (whole or in two parts: a
// cut line in out.jsonl for a while), completed of the turn's own input.
function end(uuids, line, split) {
  for (const u of uuids.slice(1)) lifecycle(u, "completed");
  const buf = Buffer.from(`${JSON.stringify(line)}\n`);
  const done = () => { if (uuids[0]) lifecycle(uuids[0], "completed"); turn = null; next(); };
  if (!split) { writeSync(1, buf); done(); return; }
  const half = Math.floor(buf.length / 2) + 1; // may cut a UTF-8 char: the reader must wait anyway
  writeSync(1, buf.subarray(0, half));
  turn = { timer: setTimeout(() => { writeSync(1, buf.subarray(half)); done(); }, split), uuids: [], joinable: false };
}

function local(msg, text) {
  const uuid = msg.uuid ?? randomUUID();
  const [name, ...rest] = text.trim().split(/\s+/);
  const a = rest.join(" ");
  lifecycle(uuid, "started");
  if (name === "/compact") {
    out({ type: "system", subtype: "status", status: "compacting", session_id: sessionId, uuid: randomUUID() });
    out({ type: "system", subtype: "status", status: null, session_id: sessionId, uuid: randomUUID() });
    init();
    out({ type: "system", subtype: "compact_boundary", session_id: sessionId, uuid: randomUUID(), compact_metadata: { trigger: "manual", pre_tokens: 36000 } });
    out({ type: "user", message: { role: "user", content: "This session is being continued from a previous conversation." }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID(), isReplay: false, isSynthetic: true });
    if (lastText) assistant(lastText);
    replay({ role: "user", content: "<local-command-stdout>Compacted </local-command-stdout>" }, randomUUID());
    replay({ role: "user", content: command(name, a) }, uuid);
    end([uuid], result("success", "", 0), 0);
    return;
  }
  if (name === "/clear") {
    const conv = randomUUID(); // as captured: the new session id is another uuid
    out({ type: "conversation_reset", new_conversation_id: conv, uuid: conv, trigger: "clear", user_message_uuid: uuid, timestamp: new Date().toISOString(), session_id: sessionId });
    sessionId = randomUUID();
  }
  init();
  let said = "";
  if (name === "/model") said = `Set model to \`${a}\` for this session only`;
  else if (name !== "/clear") said = `Ran ${name}`;
  if (said) assistant(said);
  if (name !== "/fake-noreplay") replay({ role: "user", content: command(name, a) }, uuid);
  if (name === "/model") model = `claude-${a}-5-5`;
  end([uuid], result("success", said, 0), 0);
}

const LOCAL = new Set(["/compact", "/model", "/clear", "/context", "/fake-noreplay"]);

function next() {
  if (turn || queue.length === 0) return;
  const msg = queue.shift();
  const text = textOf(msg.message);
  if (LOCAL.has(text.trim().split(/\s+/)[0])) { local(msg, text); return; }
  const k = knobs(text);
  if (k.model) modelKnob = k.model;
  const uuid = msg.uuid ?? randomUUID();
  if (k.otherturn) otherTurn();
  lifecycle(uuid, "started");
  init();
  const go = () => {
    if (k.noreplay) end([uuid], k.error ? result("error_during_execution", "", 0, true) : result("success", "", 1), 0);
    else answer(msg, text, k, uuid);
  };
  const thinkThenGo = () => { turn = null; if (k.think) think(k, uuid, go); else go(); };
  if (k.wait) turn = { uuids: [uuid], joinable: false, timer: setTimeout(thinkThenGo, k.wait) };
  else thinkThenGo();
}

// As 2.1.337 on a long first thinking: a thinking_tokens line each 100 ms for <ms> (its
// user_message_uuid: our uuid, as captured in stream-2.1.332-commands.txt; with "otheruuid" a
// new uuid), then then().
function think(k, uuid, then) {
  const thinkFor = k.otheruuid ? randomUUID() : uuid;
  let tokens = 0;
  const tick = setInterval(() => {
    tokens += 40;
    out({ type: "system", subtype: "thinking_tokens", estimated_tokens: tokens, estimated_tokens_delta: 40, session_id: sessionId, uuid: randomUUID(), user_message_uuid: thinkFor });
  }, 100);
  turn = { uuids: [uuid], joinable: false, timer: setTimeout(() => { clearInterval(tick); turn = null; then(); }, k.think) };
}

// A turn that is not of this message (as one that Claude begins by itself), before it: an init, a
// thinking_tokens line of another message, a result. No line of this message.
function otherTurn() {
  init();
  out({ type: "system", subtype: "thinking_tokens", estimated_tokens: 40, estimated_tokens_delta: 40, session_id: sessionId, uuid: randomUUID(), user_message_uuid: randomUUID() });
  out(result("success", "", 1));
}

function answer(msg, text, k, uuid) {
  replay(msg.message, uuid);
  if (k.limit) {
    const words = "You've hit your limit · resets 5pm";
    transcript("assistant", { id: `msg_${randomUUID().slice(0, 8)}`, type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: words }], stop_reason: "stop_sequence", usage }, randomUUID(), { isApiErrorMessage: true });
    out({ ...result("success", "", 1), is_error: true, result: words });
    process.exit(1);
  }
  assistant(`echo: ${text.slice(0, 40)}`);
  turn = { uuids: [uuid], turns: 1, text: `echo: ${text.slice(0, 40)}`, split: k.split, joinable: true };
  turn.timer = setTimeout(() => end(turn.uuids, result("success", turn.text, turn.turns), turn.split), k.sleep);
}

// A message during a turn: Claude takes it into the turn (captured).
function join(msg) {
  const text = textOf(msg.message);
  const uuid = msg.uuid ?? randomUUID();
  replay(msg.message, uuid);
  lifecycle(uuid, "started");
  assistant(`echo: ${text.slice(0, 40)}`);
  turn.uuids.push(uuid);
  turn.turns += 1;
  turn.text = `echo: ${text.slice(0, 40)}`;
}

function interrupt(requestId) {
  out({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { still_queued: [] } } });
  if (!turn?.joinable) return;
  clearTimeout(turn.timer);
  out({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID(), timestamp: new Date().toISOString() });
  out(result("error_during_execution", "", turn.turns, true));
  for (const u of turn.uuids) lifecycle(u, "cancelled");
  turn = null;
  next();
}

function setModel(requestId, name) {
  if (modelKnob === "silent") return;
  if (modelKnob === "refuse") {
    out({ type: "control_response", response: { subtype: "error", request_id: requestId, error: `Model ${name} is not\tavailable for this login` } });
    return;
  }
  model = `claude-${name}-5-5`;
  out({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { model } } });
}

function onLine(line) {
  if (line.trim() === "") return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) {
    process.stderr.write(`Error parsing streaming input line (type=user, ${line.length} chars): ${e}\n`);
    process.exit(1);
  }
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(msg)}\n`);
  if (msg?.type === "control_request" && msg.request?.subtype === "interrupt") { interrupt(msg.request_id); return; }
  if (msg?.type === "control_request" && msg.request?.subtype === "set_model") { setModel(msg.request_id, msg.request.model); return; }
  if (msg?.type !== "user") return;
  lifecycle(msg.uuid ?? randomUUID(), "queued");
  if (turn?.joinable && !textOf(msg.message).startsWith("/") && queue.length === 0) { join(msg); return; }
  queue.push(msg);
  next();
}

// Lines end at "\n" only, as claude reads them (readline would also end one at U+2028/U+2029).
let pending = Buffer.alloc(0);
process.stdin.on("data", (d) => {
  pending = Buffer.concat([pending, d]);
  let i;
  while ((i = pending.indexOf(0x0a)) >= 0) {
    const line = pending.subarray(0, i).toString("utf8");
    pending = pending.subarray(i + 1);
    onLine(line);
  }
});
process.stdin.on("end", () => {
  if (pending.length) onLine(pending.toString("utf8"));
  const quit = () => { if (turn || queue.length) setTimeout(quit, 20); else process.exit(0); };
  quit();
});
