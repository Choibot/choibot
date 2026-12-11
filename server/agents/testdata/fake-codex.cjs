#!/usr/bin/env node
// The made-up `codex` of the tests: the lines of `exec --json` in the shape of the real run of
// 2026-12-10, Codex 0.175.0 (no model, no network, no account). The prompt (stdin) picks what a
// turn does:
//   SLOW     the turn waits 30 s after its first step; SIGINT ends it (exit 1, no turn line, as
//            the real tool); its tokens count in the total of the next turn
//   LIMIT    turn.failed with a usage-limit text, exit 1
//   LOGIN    an error line that says it is not logged in, exit 1
//   CRASH    a stderr line, exit 3
//   ENV      the answer says which keys of the env it sees
//   WARN     a warning item (type "error") before the answer
//   anything else: one command step, one answer ("did: <first line>"), turn.completed, exit 0
// turn.completed gives the running total of the thread: the real totals of one thread (TOTALS), or
// the ones of FAKE_CODEX_TOTALS (JSON, a list of usage objects).
// FAKE_CODEX_PLAN (ids, comma-separated): the models of the plan. A `-m` id out of it gets the
// real lines of a refused model, exit 1; the first exec writes models_cache.json with them.
// A resume with a `-m` id that is not the model of the thread gets the real warning.
// Each call adds one line to $CODEX_HOME/fake-calls.jsonl: argv, cwd, the keys that it sees.
// `login --device-auth`: a link (FAKE_CODEX_LINK, default on auth.openai.com) and a code, then it
// waits for $CODEX_HOME/fake-approve (auth.json written, exit 0) or fake-refuse (exit 1).
// `login status`: exit 0 when auth.json is there. `logout`: auth.json goes.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const home = process.env.CODEX_HOME || "";
const args = process.argv.slice(2);
const KEYS = ["OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "XAI_API_KEY"];
const seen = KEYS.filter((k) => process.env[k] !== undefined);
// `-p <name>`: the text of $CODEX_HOME/<name>.config.toml at the start (null: no such file).
const pAt = args.indexOf("-p");
let profileText;
if (pAt >= 0 && home) { try { profileText = fs.readFileSync(path.join(home, `${args[pAt + 1]}.config.toml`), "utf8"); } catch { profileText = null; } }
if (home) {
  try { fs.appendFileSync(path.join(home, "fake-calls.jsonl"), `${JSON.stringify({ args, cwd: process.cwd(), keys: seen, pid: process.pid, profileText })}\n`); } catch { /* no home */ }
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const auth = path.join(home, "auth.json");

if (args[0] === "--version") { process.stdout.write("codex-cli 0.175.0\n"); process.exit(0); }
if (args[0] === "login" && args[1] === "status") process.exit(fs.existsSync(auth) ? 0 : 1);
if (args[0] === "logout") { try { fs.unlinkSync(auth); } catch { /* none */ } process.exit(0); }
if (args[0] === "login" && args[1] === "--device-auth") {
  const link = process.env.FAKE_CODEX_LINK || "https://auth.openai.com/codex/device";
  process.stderr.write(`\u001b[1mWelcome to Codex\u001b[0m\nOpen this link in your browser:\n  ${link}\nEnter this one-time code:\n  WXYZ-98765\n`);
  const t = setInterval(() => {
    if (fs.existsSync(path.join(home, "fake-refuse"))) { process.stderr.write("the code was refused\n"); process.exit(1); }
    if (fs.existsSync(path.join(home, "fake-approve"))) {
      if (!fs.existsSync(path.join(home, "fake-no-save"))) fs.writeFileSync(auth, JSON.stringify({ tokens: { access_token: "made-up" } }), { mode: 0o600 });
      clearInterval(t);
      process.exit(0);
    }
  }, 50);
  return;
}
if (args[0] !== "exec") { process.stderr.write(`fake codex: not known: ${args.join(" ")}\n`); process.exit(2); }

// The real totals of turn.completed for turns 1, 2, 3 and 6 of one thread (2026-12-10); a later
// turn adds the last step again.
const REAL_TOTALS = [
  { input_tokens: 12555, cached_input_tokens: 10624, cache_write_input_tokens: 0, output_tokens: 6, reasoning_output_tokens: 0 },
  { input_tokens: 48423, cached_input_tokens: 38912, cache_write_input_tokens: 0, output_tokens: 46, reasoning_output_tokens: 0 },
  { input_tokens: 66424, cached_input_tokens: 56704, cache_write_input_tokens: 0, output_tokens: 239, reasoning_output_tokens: 169 },
  { input_tokens: 147027, cached_input_tokens: 114560, cache_write_input_tokens: 0, output_tokens: 285, reasoning_output_tokens: 169 },
];
const TOTALS = process.env.FAKE_CODEX_TOTALS ? JSON.parse(process.env.FAKE_CODEX_TOTALS) : REAL_TOTALS;
function totalAt(n) {
  const last = TOTALS.length - 1;
  if (n <= last || last < 1) return TOTALS[Math.min(n, last)];
  const a = TOTALS[last - 1];
  const b = TOTALS[last];
  return Object.fromEntries(Object.keys(b).map((k) => [k, b[k] + (n - last) * (b[k] - a[k])]));
}
const DEFAULT_MODEL = "gpt-6-luna";
const plan = (process.env.FAKE_CODEX_PLAN || "").split(",").map((s) => s.trim()).filter(Boolean);
// The state of each thread: the turns that used tokens, and the model of its last turn.
const stateFile = path.join(home, "fake-threads.json");
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return {}; } };
const writeState = (thread, v) => { const all = readState(); all[thread] = v; fs.writeFileSync(stateFile, JSON.stringify(all)); };
if (plan.length && home && !fs.existsSync(path.join(home, "models_cache.json"))) {
  const models = [...plan.map((slug, i) => ({ slug, display_name: slug, visibility: "list", priority: i })), { slug: "fake-hidden", visibility: "hide", priority: 99 }];
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ fetched_at: new Date().toISOString(), etag: "made-up", client_version: "0.175.0", models }));
}

const resume = args[1] === "resume";
// The thread id: after `resume` and its flags (the words before "-"), else a new one.
const words = args.filter((a, i) => !a.startsWith("-") && args[i - 1] !== "-m" && args[i - 1] !== "-p");
const thread = resume ? words[words.length - 1] : `th-${crypto.randomBytes(6).toString("hex")}`;
const mAt = args.indexOf("-m");
const picked = mAt >= 0 ? args[mAt + 1] : null;
const was = resume ? readState()[thread] ?? { n: 0, model: DEFAULT_MODEL } : { n: 0, model: null };
const model = picked ?? (resume ? was.model : DEFAULT_MODEL);
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { prompt += d; });
process.stdin.on("end", () => {
  out({ type: "thread.started", thread_id: thread });
  const refused = plan.length > 0 && picked !== null && !plan.includes(picked);
  let warn = 0;
  if (refused) out({ type: "item.completed", item: { id: `item_${warn++}`, type: "error", message: `Model metadata for \`${model}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.` } });
  if (resume && picked && picked !== was.model) {
    out({ type: "item.completed", item: { id: `item_${warn++}`, type: "error", message: `This session was recorded with model \`${was.model}\` but is resuming with \`${picked}\`. Consider switching back to \`${was.model}\` as it may affect Codex performance.` } });
  }
  // A refused model does not run, so the thread keeps the model it had.
  if (!refused) writeState(thread, { n: was.n, model });
  out({ type: "turn.started" });
  if (refused) {
    const message = `The '${model}' model is not supported when using Codex with a ChatGPT account.`;
    out({ type: "error", message });
    out({ type: "turn.failed", error: { message } });
    process.exit(1);
  }
  if (prompt.includes("CRASH")) { process.stderr.write("fake codex: a crash\n"); process.exit(3); }
  if (prompt.includes("LOGIN")) { out({ type: "error", message: "Not logged in. Run codex login." }); process.exit(1); }
  if (prompt.includes("LIMIT")) {
    out({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } });
    process.exit(1);
  }
  out({ type: "item.started", item: { id: `item_${warn}`, type: "command_execution", command: "ls", status: "in_progress" } });
  out({ type: "item.completed", item: { id: `item_${warn}`, type: "command_execution", command: "ls", aggregated_output: "a.txt\n", exit_code: 0, status: "completed" } });
  // The turn used tokens from here: the next total counts them, also at an interrupt.
  writeState(thread, { n: was.n + 1, model });
  const finish = () => {
    if (prompt.includes("WARN")) out({ type: "item.completed", item: { id: `item_${warn + 2}`, type: "error", message: "A made-up warning." } });
    const text = prompt.includes("ENV") ? `keys: ${seen.join(",") || "none"}` : `did: ${prompt.split("\n")[0]}`;
    out({ type: "item.completed", item: { id: `item_${warn + 1}`, type: "agent_message", text } });
    out({ type: "turn.completed", usage: totalAt(was.n) });
    process.exit(0);
  };
  if (prompt.includes("SLOW")) {
    process.on("SIGINT", () => process.exit(1));
    setTimeout(finish, 30000);
  } else finish();
});
