// server/agents/runtimes/turn-runner.test.ts — the turn runner (turn-runner.cjs) with the fake
// Codex program (../testdata/fake-codex.cjs): the turn mode, the sign-in modes, and a worker on
// the local holder transport and on the fake helper transport.
// The Codex folder of each test is under the account's home folder (never under /tmp).
// The lines and the numbers of the fake are the ones of the real run of 2026-12-10 (Codex 0.175.0):
// the usage totals of one thread, the texts of a refused model and of the warnings at a model
// change, the shape of models_cache.json, exit 1 at SIGINT. The texts of `login` rest on the docs.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNNER_CODE, runnerArgs } from "./codex.js";
import { HeadlessHost } from "../headless/host.js";
import { LocalTransport } from "../headless/local.js";
import { HelperTransport } from "../headless/helper.js";
import type { StreamEvent } from "../headless/stream.js";
import { helperRig } from "../testdata/headless/helper-rig.js";

const FAKE_CODEX = fileURLToPath(new URL("../testdata/fake-codex.cjs", import.meta.url));
const BASE_ENV = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/nonexistent", LANG: "C.UTF-8" };
const FLAGS = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"];
const KEYS = {
  CLAUDE_CODE_OAUTH_TOKEN: "made-up-1", ANTHROPIC_API_KEY: "made-up-2", ANTHROPIC_AUTH_TOKEN: "made-up-3",
  OPENAI_API_KEY: "sk-made-up-key-0000", CODEX_API_KEY: "made-up-5", XAI_API_KEY: "made-up-6", CLAUDE_CODE_SIMPLE: "1",
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => T | undefined | null | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(20);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type L = Record<string, any>;
const isInit = (l: L) => l.type === "system" && l.subtype === "init";
const isAck = (l: L) => l.type === "user" && l.isReplay === true;
const isResult = (l: L) => l.type === "result";
const isNote = (l: L) => l.type === "system" && l.subtype === "turn_note";
const isControl = (l: L) => l.type === "control_response";
const isToolUse = (l: L) => l.type === "assistant" && l.message?.content?.[0]?.type === "tool_use";
const isToolResult = (l: L) => l.type === "user" && l.message?.content?.[0]?.type === "tool_result";
const isText = (l: L) => l.type === "assistant" && l.message?.content?.[0]?.type === "text";
const user = (uuid: string, text: string) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text }] } });
const ctl = (rid: string, request: Record<string, unknown>) => ({ type: "control_request", request_id: rid, request });
const notes = (r: { lines: L[] }) => r.lines.filter(isNote).map((l) => l.text as string);
// The real usage totals of turn.completed for turns 1, 2, 3 and 6 of one thread (the fake's TOTALS).
const usage = (i: number, c: number, w: number, o: number, rz: number) =>
  ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: w, output_tokens: o, reasoning_output_tokens: rz });
const T1 = usage(12555, 10624, 0, 6, 0);
const T2 = usage(48423, 38912, 0, 46, 0);
const T6 = usage(147027, 114560, 0, 285, 169);

let home: string;  // CODEX_HOME of the test
let work: string;  // the cwd of the runner
let children: ChildProcess[] = [];

beforeEach(() => {
  home = mkdtempSync(join(userInfo().homedir, ".codex-runner-test-"));
  work = realpathSync(mkdtempSync(join(tmpdir(), "turn-runner-")));
});
afterEach(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGTERM");
  children = [];
  await sleep(50);
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

type Run = {
  c: ChildProcess; lines: L[]; err: () => string; exited: Promise<number | null>;
  send: (o: object) => void;
  nth: (what: string, pred: (l: L) => boolean, n?: number) => Promise<L>;
};
function runner(mode: string, cfg: Record<string, unknown>, env: Record<string, string> = {}, args?: string[]): Run {
  const c = spawn(process.execPath, args ?? runnerArgs(mode as "turn", cfg), { cwd: work, env: { ...BASE_ENV, ...env } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
  children.push(c);
  const lines: L[] = [];
  let buf = "";
  let err = "";
  c.stdout!.setEncoding("utf8");
  c.stdout!.on("data", (d: string) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (l.trim()) lines.push(JSON.parse(l) as L);
    }
  });
  c.stderr!.setEncoding("utf8");
  c.stderr!.on("data", (d: string) => { err += d; });
  c.stdin!.on("error", () => { /* the runner ended */ });
  const exited = new Promise<number | null>((res) => c.on("close", (code) => res(code)));
  return {
    c, lines, exited, err: () => err,
    send: (o) => { c.stdin!.write(`${JSON.stringify(o)}\n`); },
    nth: (what, pred, n = 1) => until(what, () => lines.filter(pred)[n - 1]),
  };
}

type Call = { args: string[]; cwd: string; keys: string[]; profileText?: string | null };
function calls(): Call[] {
  try {
    return readFileSync(join(home, "fake-calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call);
  } catch { return []; }
}
const execCalls = () => calls().filter((c) => c.args[0] === "exec");

describe("the turn mode", { timeout: 30_000 }, () => {
  it("a turn: init (runtime codex), the ack, the steps, the tokens note and the result; the next turn resumes the thread", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home, model: "gpt-6.2-astra", version: "0.175.0", instructions: 'Say "hi".\nThen stop.' });
    r.send({ type: "user", uuid: "u0", message: { role: "user", content: "   " } }); // an empty text: no turn
    r.send({ type: "user", uuid: "u1", message: { role: "user", content: "hello" } });
    const res = await r.nth("the result", isResult);
    // The first turn of a new thread: its total is its usage.
    expect(res).toMatchObject({ subtype: "success", is_error: false, result: "did: hello", num_turns: 1, end: "ok", usage: T1 });
    const inits = r.lines.filter(isInit);
    expect(inits[0]).toMatchObject({ session_id: "", model: "gpt-6.2-astra", runtime: "codex", codex_version: "0.175.0", cwd: work });
    // thread.started gives a new thread: a second init with its id.
    const thread = inits[1]!.session_id as string;
    expect(thread).toMatch(/^th-[0-9a-f]{12}$/);
    expect(res.session_id).toBe(thread);
    const acks = r.lines.filter(isAck);
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({ uuid: "u1", message: { role: "user", content: [{ type: "text", text: "hello" }] } });
    expect(typeof acks[0]!.timestamp).toBe("string");
    const use = r.lines.find(isToolUse)!;
    const block = use.message.content[0];
    expect(block).toMatchObject({ name: "Bash", input: { command: "ls" } });
    expect(block.id).toMatch(/^[0-9a-f]{8}-item_0$/);
    expect(r.lines.find(isToolResult)!.message.content[0]).toEqual({ type: "tool_result", tool_use_id: block.id, content: "a.txt\n", is_error: false });
    expect(r.lines.find(isText)!.message.content[0]).toEqual({ type: "text", text: "did: hello" });
    expect(notes(r)).toEqual(["Tokens: 12,555 in (10,624 cached), 6 out"]);
    // The order of the lines of one turn.
    const at = (p: (l: L) => boolean) => r.lines.findIndex(p);
    const order = [at(isInit), at(isAck), r.lines.indexOf(inits[1]!), at(isToolUse), at(isToolResult), at(isText), at(isNote), at(isResult)];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The exec of the first turn: the flags, the model, the profile and the prompt on stdin.
    expect(execCalls()).toHaveLength(1);
    expect(execCalls()[0]!.args).toEqual(["exec", ...FLAGS, "-m", "gpt-6.2-astra", "-p", "agent-cx1", "-"]);
    expect(execCalls()[0]!.cwd).toBe(work);
    // The profile was there at the start of that exec, and is gone after it.
    expect(execCalls()[0]!.profileText).toBe('developer_instructions = "Say \\"hi\\".\\u000aThen stop."\n');
    expect(existsSync(join(home, "agent-cx1.config.toml"))).toBe(false);
    const config = readFileSync(join(home, "config.toml"), "utf8");
    expect(config).toContain('forced_login_method = "chatgpt"');
    expect(config).toContain('cli_auth_credentials_store = "file"');
    expect(config).toContain("check_for_update_on_startup = false");
    expect(statSync(home).mode & 0o777).toBe(0o700);

    r.send(user("u2", "again"));
    const res2 = await r.nth("the second result", isResult, 2);
    // The second turn: its total less the first one.
    expect(res2).toMatchObject({ end: "ok", result: "did: again", num_turns: 2, session_id: thread, usage: usage(35868, 28288, 0, 40, 0) });
    expect(notes(r).at(-1)).toBe("Tokens: 35,868 in (28,288 cached), 40 out");
    expect(execCalls()[1]!.args).toEqual(["exec", "resume", ...FLAGS, "-m", "gpt-6.2-astra", thread, "-"]);
    // The thread did not change: one init for the second turn, with the thread.
    expect(r.lines.filter(isInit)).toHaveLength(3);
    expect(r.lines.filter(isInit)[2]).toMatchObject({ session_id: thread });
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
    expect(r.err()).toBe("");
  });

  it("a resume id in the settings: the first turn resumes it, with no profile and no usage (no last total); the next one has its difference", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home, thread: "th-0123456789ab", instructions: "Be brief." });
    r.send(user("u1", "hello"));
    const res = await r.nth("the result", isResult);
    expect(res).toMatchObject({ end: "ok", session_id: "th-0123456789ab" });
    // The thread's total (T1 here) has tokens of the turns of an earlier runner: no usage, no note.
    expect(res.usage).toBeUndefined();
    expect(notes(r)).toEqual([]);
    expect(r.lines.filter(isInit)).toHaveLength(1);
    expect(r.lines.find(isInit)).toMatchObject({ session_id: "th-0123456789ab", model: null, codex_version: null });
    expect(execCalls()[0]!.args).toEqual(["exec", "resume", ...FLAGS, "th-0123456789ab", "-"]);
    r.send(user("u2", "again"));
    expect(await r.nth("the second result", isResult, 2)).toMatchObject({ end: "ok", usage: usage(35868, 28288, 0, 40, 0) });
    expect(notes(r)).toEqual(["Tokens: 35,868 in (28,288 cached), 40 out"]);
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("usage: each turn has the difference of the thread's totals; an interrupted turn has none, and its tokens come with the next turn", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home });
    r.send(user("u1", "one"));
    expect((await r.nth("result 1", isResult)).usage).toEqual(T1);
    r.send(user("u2", "two"));
    expect((await r.nth("result 2", isResult, 2)).usage).toEqual(usage(35868, 28288, 0, 40, 0));
    r.send(user("u3", "SLOW three"));
    await r.nth("the step of turn 3", isToolUse, 3);
    r.send(ctl("i1", { subtype: "interrupt" }));
    const third = await r.nth("result 3", isResult, 3);
    expect(third).toMatchObject({ end: "interrupted" });
    expect(third.usage).toBeUndefined();
    r.send(user("u4", "four"));
    // The real total of turn 6 less the one of turn 2: the turn that was interrupted is in it.
    const fourth = await r.nth("result 4", isResult, 4);
    expect(fourth.usage).toEqual({
      input_tokens: T6.input_tokens - T2.input_tokens, cached_input_tokens: T6.cached_input_tokens - T2.cached_input_tokens,
      cache_write_input_tokens: 0, output_tokens: T6.output_tokens - T2.output_tokens, reasoning_output_tokens: 169,
    });
    expect(notes(r)).toEqual([
      "Tokens: 12,555 in (10,624 cached), 6 out",
      "Tokens: 35,868 in (28,288 cached), 40 out",
      "Interrupted",
      "Tokens: 98,604 in (75,648 cached), 239 out (169 reasoning)",
    ]);
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("usage: tokens written to the cache are in the note; a total that goes down, or a usage with no count, gives no usage", async () => {
    const totals = [usage(1000, 0, 300, 20, 5), usage(900, 0, 300, 30, 5), usage(2000, 0, 300, 40, 5), { other: 1 }];
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home }, { FAKE_CODEX_TOTALS: JSON.stringify(totals) });
    r.send(user("u1", "one"));
    expect((await r.nth("result 1", isResult)).usage).toEqual(totals[0]);
    r.send(user("u2", "two"));
    expect((await r.nth("result 2", isResult, 2)).usage).toBeUndefined();
    r.send(user("u3", "three"));
    // The last total (of turn 2) counts, also when it gave no usage.
    expect((await r.nth("result 3", isResult, 3)).usage).toEqual(usage(1100, 0, 0, 10, 0));
    r.send(user("u4", "four"));
    expect((await r.nth("result 4", isResult, 4)).usage).toBeUndefined();
    expect(notes(r)).toEqual([
      "Tokens: 1,000 in (300 written to the cache), 20 out (5 reasoning)",
      "Tokens: 1,100 in, 10 out",
    ]);
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("queue and join: messages during a turn go with the next turn; interrupt ends the turn", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home });
    r.send(user("u1", "SLOW one"));
    await r.nth("the first step", isToolUse);
    r.send(user("u2", "b"));
    r.send(user("u3", "c"));
    await sleep(100);
    expect(r.lines.filter(isAck).map((l) => l.uuid)).toEqual(["u1"]); // b and c wait
    r.send(ctl("r1", { subtype: "interrupt" }));
    expect(await r.nth("the answer", isControl)).toEqual({ type: "control_response", response: { subtype: "success", request_id: "r1" } });
    const first = await r.nth("the first result", isResult);
    expect(first).toMatchObject({ subtype: "error_during_execution", is_error: true, end: "interrupted", result: "Interrupted", num_turns: 1 });
    expect(r.lines.filter(isNote).map((l) => l.text)).toContain("Interrupted");
    expect(first.usage).toBeUndefined();
    const second = await r.nth("the second result", isResult, 2);
    // The interrupted turn's tokens are in the total of this one (the fake counts them).
    expect(second).toMatchObject({ end: "ok", result: "did: b", num_turns: 2, usage: T2 });
    expect(r.lines.filter(isAck).map((l) => l.uuid)).toEqual(["u1", "u2", "u3"]);
    const ex = execCalls();
    expect(ex).toHaveLength(2);
    expect(ex[1]!.args).toEqual(["exec", "resume", ...FLAGS, first.session_id, "-"]);
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
    expect(execCalls()).toHaveLength(2);
  });

  it("SIGINT to the runner ends the turn as interrupted; the runner goes on", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home });
    r.send(user("u1", "SLOW one"));
    await r.nth("the first step", isToolUse);
    r.c.kill("SIGINT");
    // Codex exits 1 at SIGINT (as the fake): the end is "interrupted", not "error" (no error note,
    // no stderr line).
    expect(await r.nth("the result", isResult)).toMatchObject({ end: "interrupted", is_error: true, result: "Interrupted" });
    expect(notes(r)).toEqual(["Interrupted"]);
    expect(r.err()).toBe("");
    r.send(user("u2", "next"));
    expect(await r.nth("the next result", isResult, 2)).toMatchObject({ end: "ok", result: "did: next" });
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("set_model: a name goes to -m; \"default\" gives no -m (model null); a bad name and another subtype are refused", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home });
    r.send(ctl("m1", { subtype: "set_model", model: "gpt-5.6-luna" }));
    expect(await r.nth("m1", isControl)).toEqual({ type: "control_response", response: { subtype: "success", request_id: "m1", response: { model: "gpt-5.6-luna" } } });
    r.send(user("u1", "one"));
    await r.nth("result 1", isResult);
    expect(r.lines.find(isInit)).toMatchObject({ model: "gpt-5.6-luna" });
    expect(execCalls()[0]!.args).toEqual(["exec", ...FLAGS, "-m", "gpt-5.6-luna", "-"]);
    r.send(ctl("m2", { subtype: "set_model", model: "default" }));
    expect(await r.nth("m2", isControl, 2)).toMatchObject({ response: { subtype: "success", request_id: "m2", response: { model: "default" } } });
    r.send(user("u2", "two"));
    await r.nth("result 2", isResult, 2);
    const ex = execCalls();
    expect(ex[1]!.args).not.toContain("-m");
    expect(ex[1]!.args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(r.lines.filter(isInit).at(-1)).toMatchObject({ model: null });
    r.send(ctl("m3", { subtype: "set_model", model: "-bad name" }));
    expect(await r.nth("m3", isControl, 3)).toEqual({ type: "control_response", response: { subtype: "error", request_id: "m3", error: "not a model name" } });
    r.send(ctl("m4", { subtype: "other" }));
    expect(await r.nth("m4", isControl, 4)).toEqual({ type: "control_response", response: { subtype: "error", request_id: "m4", error: "not known to this runner" } });
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("the end classes: limit, login and error, each with its note and text", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home });
    r.send(user("u1", "LIMIT"));
    const limit = await r.nth("limit", isResult);
    const limitText = "Codex: the usage limit of the plan is reached. Send again when it has room.";
    expect(limit).toMatchObject({ subtype: "error_during_execution", is_error: true, end: "limit", result: limitText });
    expect(limit.usage).toBeUndefined();
    r.send(user("u2", "LOGIN"));
    const login = await r.nth("login", isResult, 2);
    const loginText = "Codex is not signed in. Sign in to Codex in Settings, then send again.";
    expect(login).toMatchObject({ is_error: true, end: "login", result: loginText });
    r.send(user("u3", "CRASH"));
    const crash = await r.nth("error", isResult, 3);
    expect(crash).toMatchObject({ is_error: true, end: "error", result: "Codex ended with an error: fake codex: a crash" });
    expect(r.lines.filter(isNote).map((l) => l.text)).toEqual([limitText, loginText, "Codex ended with an error: fake codex: a crash"]);
    // Only the error class writes the last stderr line of Codex to the runner's stderr.
    expect(r.err()).toBe("codex: fake codex: a crash\n");
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("a model that the plan does not give: one plain note that names it; the warnings at a model change give no note", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home }, { FAKE_CODEX_PLAN: "gpt-6-luna,gpt-5.6-luna" });
    r.send(user("u1", "one"));
    await r.nth("result 1", isResult);
    // A new model on the thread: Codex warns ("This session was recorded with model …").
    r.send(ctl("m1", { subtype: "set_model", model: "gpt-5.6-luna" }));
    r.send(user("u2", "two"));
    expect(await r.nth("result 2", isResult, 2)).toMatchObject({ end: "ok" });
    // An id of the vendor's page that the plan refuses (the real lines: two warnings, an error line,
    // turn.failed, exit 1).
    r.send(ctl("m2", { subtype: "set_model", model: "gpt-6.2-astra" }));
    r.send(user("u3", "three"));
    const refusedText = "Codex cannot use the model gpt-6.2-astra with this sign-in. Pick another model, then send again.";
    const refused = await r.nth("result 3", isResult, 3);
    expect(refused).toMatchObject({ subtype: "error_during_execution", is_error: true, end: "error", result: refusedText });
    expect(refused.usage).toBeUndefined();
    // Another warning of Codex is still a note.
    r.send(ctl("m3", { subtype: "set_model", model: "default" }));
    r.send(user("u4", "WARN four"));
    expect(await r.nth("result 4", isResult, 4)).toMatchObject({ end: "ok" });
    const all = notes(r);
    expect(all.filter((t) => !t.startsWith("Tokens: "))).toEqual([refusedText, "Codex: A made-up warning."]);
    expect(all.some((t) => /recorded with model|Model metadata/.test(t))).toBe(false);
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("no key of KEY_NAMES reaches the Codex program; CODEX_HOME is the Codex folder", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home }, KEYS);
    r.send(user("u1", "ENV"));
    expect(await r.nth("the result", isResult)).toMatchObject({ end: "ok", result: "keys: none" });
    // The fake writes its calls to $CODEX_HOME/fake-calls.jsonl.
    expect(execCalls()).toHaveLength(1);
    expect(execCalls()[0]!.keys).toEqual([]);
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
  });

  it("the end of stdin with no turn ends the runner (0); bad settings end it with 2", async () => {
    const r = runner("turn", { bin: FAKE_CODEX, id: "cx1", home });
    r.c.stdin!.end();
    expect(await r.exited).toBe(0);
    expect(r.lines).toEqual([]);

    const badId = runner("turn", { bin: FAKE_CODEX, id: "a/b", home });
    expect(await badId.exited).toBe(2);
    expect(badId.err()).toBe("turn runner: bad agent id\n");
    const relative = runner("turn", { bin: "codex", id: "cx1", home });
    expect(await relative.exited).toBe(2);
    expect(relative.err()).toBe("turn runner: the Codex program needs an absolute path\n");
    const badMode = runner("other", { bin: FAKE_CODEX, home });
    expect(await badMode.exited).toBe(2);
    expect(badMode.err()).toBe("turn runner: bad mode\n");
    const badJson = runner("turn", {}, {}, ["-e", RUNNER_CODE, "--", "turn", "not json"]);
    expect(await badJson.exited).toBe(2);
    expect(badJson.err()).toBe("turn runner: bad settings\n");
    expect(calls()).toEqual([]);
  });
});

describe("the sign-in modes", { timeout: 30_000 }, () => {
  const isLogin = (state: string) => (l: L) => l.type === "login" && l.state === state;

  it("login: the link and the code, then done (auth.json written, status 0); nothing goes to stderr", async () => {
    const r = runner("login", { bin: FAKE_CODEX, home });
    expect(await r.nth("waiting", isLogin("waiting"))).toEqual({ type: "login", state: "waiting", url: "https://auth.openai.com/codex/device", code: "WXYZ-98765" });
    writeFileSync(join(home, "fake-approve"), "");
    expect(await r.nth("done", isLogin("done"))).toEqual({ type: "login", state: "done" });
    expect(await r.exited).toBe(0);
    expect(existsSync(join(home, "auth.json"))).toBe(true);
    expect(r.lines).toHaveLength(2);
    expect(r.err()).toBe("");
    expect(calls().map((c) => c.args)).toEqual([["login", "--device-auth"], ["login", "status"]]);
  });

  it("login: a sign-in with no new auth.json gives not-saved", async () => {
    writeFileSync(join(home, "fake-no-save"), "");
    const r = runner("login", { bin: FAKE_CODEX, home });
    await r.nth("waiting", isLogin("waiting"));
    writeFileSync(join(home, "fake-approve"), "");
    expect(await r.nth("failed", isLogin("failed"))).toEqual({ type: "login", state: "failed", reason: "not-saved" });
    expect(await r.exited).toBe(0);
    expect(r.err()).toBe("");
  });

  it("login: a refused code gives refused; nothing of Codex's text goes to stderr", async () => {
    const r = runner("login", { bin: FAKE_CODEX, home });
    await r.nth("waiting", isLogin("waiting"));
    writeFileSync(join(home, "fake-refuse"), "");
    expect(await r.nth("failed", isLogin("failed"))).toEqual({ type: "login", state: "failed", reason: "refused" });
    expect(await r.exited).toBe(0);
    expect(r.err()).toBe("");
  });

  it("login: the end mark of a sentence goes out of the link; an http link is no link (no-code)", async () => {
    const r = runner("login", { bin: FAKE_CODEX, home }, { FAKE_CODEX_LINK: "https://chatgpt.com/device." });
    expect(await r.nth("waiting", isLogin("waiting"))).toMatchObject({ url: "https://chatgpt.com/device", code: "WXYZ-98765" });
    writeFileSync(join(home, "fake-refuse"), "");
    expect(await r.exited).toBe(0);

    rmSync(join(home, "fake-refuse"));
    const http = runner("login", { bin: FAKE_CODEX, home }, { FAKE_CODEX_LINK: "http://auth.openai.com/codex/device" });
    await sleep(300);
    expect(http.lines).toEqual([]);
    writeFileSync(join(home, "fake-refuse"), "");
    expect(await http.nth("failed", isLogin("failed"))).toEqual({ type: "login", state: "failed", reason: "no-code" });
    expect(await http.exited).toBe(0);
    expect(http.lines.filter(isLogin("waiting"))).toEqual([]);
  });

  it("status: signedIn false, then true with auth.json; logout: signedOut and auth.json gone", async () => {
    const s1 = runner("status", { bin: FAKE_CODEX, home });
    expect(await s1.exited).toBe(0);
    expect(s1.lines).toEqual([{ type: "login", state: "status", signedIn: false, models: [] }]);
    writeFileSync(join(home, "auth.json"), "{}");
    const s2 = runner("status", { bin: FAKE_CODEX, home });
    expect(await s2.exited).toBe(0);
    // No models_cache.json yet (Codex writes it at the first turn): no id.
    expect(s2.lines).toEqual([{ type: "login", state: "status", signedIn: true, models: [] }]);
    const out = runner("logout", { bin: FAKE_CODEX, home });
    expect(await out.exited).toBe(0);
    expect(out.lines).toEqual([{ type: "login", state: "signed-out", signedOut: true }]);
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain('forced_login_method = "chatgpt"');
  });

  it("status: the models of models_cache.json (slug, visibility \"list\"); a broken, missing, large or linked file gives none", async () => {
    const status = async () => {
      const s = runner("status", { bin: FAKE_CODEX, home });
      expect(await s.exited).toBe(0);
      return s.lines[0]!.models as string[];
    };
    const cache = join(home, "models_cache.json");
    const entry = (slug: unknown, visibility: unknown) => ({
      slug, display_name: String(slug), description: "", default_reasoning_level: "medium", supported_reasoning_levels: [],
      shell_type: "default", visibility, supported_in_api: true, priority: 1,
    });
    // The shape and the ids of the real file (2026-12-10).
    const real = {
      fetched_at: "2026-12-10T12:00:00Z", etag: "made-up", client_version: "0.175.0", identity: "made-up",
      models: [entry("gpt-reserve", "hide"), entry("gpt-6-luna", "list"), entry("gpt-5.6-terra", "hide"), entry("gpt-5.6-luna", "list"), entry("codex-auto-review", "hide")],
    };
    writeFileSync(join(home, "auth.json"), "{}");
    writeFileSync(cache, JSON.stringify(real));
    expect(await status()).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
    // A bad slug, "default", a repeat, a missing visibility and an entry that is not an object are skipped.
    writeFileSync(cache, JSON.stringify({ models: [entry("-bad", "list"), entry("a b", "list"), entry("default", "list"), entry(7, "list"), entry("gpt-6-luna", "list"), entry("gpt-6-luna", "list"), entry("x", undefined), "gpt-1", null] }));
    expect(await status()).toEqual(["gpt-6-luna"]);
    writeFileSync(cache, JSON.stringify({ models: Array.from({ length: 50 }, (_, i) => entry(`m-${i}`, "list")) }));
    expect(await status()).toHaveLength(32);
    for (const broken of ["{not json", "[]", JSON.stringify({ models: {} }), JSON.stringify({ list: real.models }), ""]) {
      writeFileSync(cache, broken);
      expect(await status()).toEqual([]);
    }
    writeFileSync(cache, JSON.stringify({ ...real, pad: "x".repeat(1 << 20) }));
    expect(await status()).toEqual([]);
    rmSync(cache);
    expect(await status()).toEqual([]);
    // A link in place of the file: not followed.
    const other = join(home, "other.json");
    writeFileSync(other, JSON.stringify(real));
    symlinkSync(other, cache);
    expect(await status()).toEqual([]);
    // Signed out: no id, also with a good file.
    rmSync(cache);
    writeFileSync(cache, JSON.stringify(real));
    rmSync(join(home, "auth.json"));
    expect(await status()).toEqual([]);
  });
});

// ── a worker on the holder transports (as the console runs it) ───────────────────────────────

const PREFIX = `turn-runner-${process.pid}-${randomBytes(3).toString("hex")}-`;
const UNIT_PREFIX = `${PREFIX}headless-`;
const SYSTEMCTL = existsSync("/usr/bin/systemctl") ? "/usr/bin/systemctl" : "/bin/systemctl";
function userSystemd(): boolean {
  try { execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--no-legend"], { stdio: "ignore" }); return true; } catch { return false; }
}
function ourUnits(): string[] {
  // The list of all scope units of the account can be larger than the default buffer.
  const out = execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--all", "--plain", "--no-legend"], { encoding: "utf8", maxBuffer: 64 << 20 });
  return out.split("\n").map((l) => l.split(/\s+/).find((t) => t.startsWith(PREFIX))).filter((u): u is string => !!u);
}
function stopOurUnits(): void {
  const units = ourUnits();
  if (units.length === 0) return;
  try { execFileSync(SYSTEMCTL, ["--user", "stop", ...units], { stdio: "ignore" }); } catch { /* gone already */ }
  try { execFileSync(SYSTEMCTL, ["--user", "reset-failed", ...units], { stdio: "ignore" }); } catch { /* not failed */ }
}

describe.skipIf(!userSystemd())("a Codex worker on the holder transports", { timeout: 60_000 }, () => {
  let hosts: HeadlessHost[] = [];
  afterEach(async () => {
    for (const h of hosts) h.shutdown();
    hosts = [];
    const closer = new HeadlessHost({ runDir: join(work, "run"), stateDir: join(work, "state"), unitPrefix: UNIT_PREFIX });
    const ids = new Set<string>();
    for (const d of [join(work, "run"), join(work, "state"), join(work, "helper", "run")]) try { for (const id of readdirSync(d)) ids.add(id); } catch { /* none */ }
    for (const id of ids) await closer.remove(id);
    closer.shutdown();
    let leaked: string[] = [];
    const end = Date.now() + 3_000;
    while ((leaked = ourUnits()).length > 0 && Date.now() < end) await sleep(50);
    stopOurUnits();
    expect(leaked).toEqual([]);
  }, 30_000);

  type Res = Extract<StreamEvent, { kind: "result" }>;
  async function drive(h: HeadlessHost, events: StreamEvent[], command: string, env: Record<string, string | undefined>): Promise<void> {
    const id = "cx1";
    const results = () => events.filter((e): e is Res => e.kind === "result");
    expect(await h.spawn({ id, cwd: work, command, args: runnerArgs("turn", { bin: FAKE_CODEX, id, home }), env })).toEqual({ ok: true, notResent: [] });
    expect(await h.send(id, "hello")).toBe("sent");
    const r1 = await until("result 1", () => results()[0]);
    expect(r1).toMatchObject({ isError: false, text: "did: hello", turns: 1, end: "ok" });
    expect(r1.sessionId).toMatch(/^th-[0-9a-f]{12}$/);
    expect(events.find((e) => e.kind === "init")).toMatchObject({ kind: "init", runtime: "codex", sessionId: null });
    expect(events.find((e) => e.kind === "ack")).toMatchObject({ kind: "ack", text: "hello" });
    expect(await h.setModel(id, "gpt-6.1-sol")).toEqual({ ok: true });
    expect(await h.send(id, "again")).toBe("sent");
    expect(await until("result 2", () => results()[1])).toMatchObject({ end: "ok", text: "did: again", sessionId: r1.sessionId });
    expect(execCalls()[1]!.args).toEqual(["exec", "resume", ...FLAGS, "-m", "gpt-6.1-sol", r1.sessionId, "-"]);
    const before = events.filter((e) => e.kind === "assistant").length;
    expect(await h.send(id, "SLOW three")).toBe("sent");
    await until("the step of turn 3", () => events.filter((e) => e.kind === "assistant").length > before);
    expect(await h.interrupt(id)).toBe(true);
    expect(await until("result 3", () => results()[2])).toMatchObject({ isError: true, end: "interrupted", text: "Interrupted" });
    expect(await h.remove(id)).toBe("removed");
  }

  it("the local holder transport", async () => {
    const events: StreamEvent[] = [];
    const runDir = join(work, "run");
    const h = new HeadlessHost({
      runDir, stateDir: join(work, "state"), unitPrefix: UNIT_PREFIX, tickMs: 30,
      transport: new LocalTransport({ runDir, unitPrefix: UNIT_PREFIX }), onEvent: (_id, e) => events.push(e),
    });
    hosts.push(h);
    await drive(h, events, process.execPath, { ...BASE_ENV, ...KEYS });
    expect(calls().every((c) => c.keys.length === 0)).toBe(true);
  });

  it("the fake helper transport", async () => {
    const hr = helperRig(work);
    const events: StreamEvent[] = [];
    const h = new HeadlessHost({
      runDir: join(work, "run"), stateDir: join(work, "state"), unitPrefix: UNIT_PREFIX, tickMs: 30,
      transport: new HelperTransport({ exec: hr.exec, stateDir: join(work, "state"), unitPrefix: UNIT_PREFIX, onData: () => {} }),
      onEvent: (_id, e) => events.push(e),
    });
    hosts.push(h);
    await drive(h, events, hr.node, { PATH: `${hr.bin}:/usr/bin:/bin`, HOME: join(hr.dir, "home") });
    expect(hr.calls().some((c) => c.verb === "hspawn")).toBe(true);
  });
});
