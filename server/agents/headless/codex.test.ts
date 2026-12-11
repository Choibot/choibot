// server/agents/headless/codex.test.ts — a Codex worker in the headless parts: the runner's lines
// in stream.ts and thread.ts, the wiring's codexWhy, the hooks that the console posts for a Codex
// worker (SessionStart, UserPromptSubmit, Stop), its thread file, and the sign-in's run (codexRun,
// codexRunEnd) with the fake Codex program in real systemd user scopes.
// The Codex folder of each test is under the account's home folder (never under /tmp).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HeadlessHost } from "./host.js";
import { LocalTransport } from "./local.js";
import { parseEvent } from "./stream.js";
import { HeadlessWiring, WHY_TERMINAL, type WiringDeps } from "./wiring.js";
import { parseSessionLine } from "../thread.js";
import { CodexThreads, codexThreadPath, threadLineOf } from "../codexthread.js";
import { CODEX_LOGIN_ID, runnerArgs } from "../runtimes/codex.js";
import type { AgentRecord } from "../store.js";

const FAKE_CODEX = fileURLToPath(new URL("../testdata/fake-codex.cjs", import.meta.url));
const PREFIX = `headless-codex-${process.pid}-${randomBytes(3).toString("hex")}-`;
const SYSTEMCTL = existsSync("/usr/bin/systemctl") ? "/usr/bin/systemctl" : "/bin/systemctl";
const LIMIT_TEXT = "Codex: the usage limit of the plan is reached. Send again when it has room.";
const LOGIN_TEXT = "Codex is not signed in. Sign in to Codex in Settings, then send again.";

function userSystemd(): boolean {
  try { execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--no-legend"], { stdio: "ignore" }); return true; } catch { return false; }
}
function ourUnits(): string[] {
  const out = execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--all", "--plain", "--no-legend"], { encoding: "utf8", maxBuffer: 64 << 20 });
  return out.split("\n").map((l) => l.split(/\s+/).find((t) => t.startsWith(PREFIX))).filter((u): u is string => !!u);
}
function stopOurUnits(): void {
  const units = ourUnits();
  if (units.length === 0) return;
  try { execFileSync(SYSTEMCTL, ["--user", "stop", ...units], { stdio: "ignore" }); } catch { /* gone already */ }
  try { execFileSync(SYSTEMCTL, ["--user", "reset-failed", ...units], { stdio: "ignore" }); } catch { /* not failed */ }
}
const SYSTEMD = userSystemd();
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

let tmp: string;
let home: string;
let wirings: HeadlessWiring[] = [];
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "headless-codex-")));
  home = mkdtempSync(join(userInfo().homedir, ".codex-wiring-test-"));
});
afterEach(async () => {
  for (const w of wirings) w.shutdown();
  wirings = [];
  let leaked: string[] = [];
  if (SYSTEMD) {
    const closer = new HeadlessHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: PREFIX });
    let ids: string[] = [];
    try { ids = readdirSync(join(tmp, "run")); } catch { /* no worker */ }
    for (const id of ids) await closer.remove(id);
    closer.shutdown();
    const end = Date.now() + 3_000;
    while ((leaked = ourUnits()).length > 0 && Date.now() < end) await sleep(50);
    stopOurUnits();
  }
  rmSync(tmp, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  expect(leaked).toEqual([]);
}, 30_000);

type Rig = {
  w: HeadlessWiring; exits: Array<[string, number | null, boolean]>; posts: Array<[string, string, Record<string, unknown>]>;
  told: Array<[string, string]>; logs: string[]; recs: Map<string, AgentRecord>; threadEnv: Record<string, string>;
};
function rig(over: Partial<WiringDeps> = {}): Rig {
  const r = { exits: [], posts: [], told: [], logs: [], recs: new Map<string, AgentRecord>(), threadEnv: { AGENT_HEADLESS_DIR: join(tmp, "hl") } } as Omit<Rig, "w">;
  const host = { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: PREFIX, tickMs: 30 };
  const deps: WiringDeps = {
    agentEnv: (_id, extra) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, ...extra }),
    onExit: (id, code, killed) => { r.exits.push([id, code, killed]); },
    load: async (id) => r.recs.get(id) ?? null,
    postHook: async (id, token, body) => { r.posts.push([id, token, body]); },
    tellUser: (id, text) => { r.told.push([id, text]); },
    log: (l) => { r.logs.push(l); },
    host,
    accounts: { agent: new LocalTransport({ runDir: host.runDir, unitPrefix: host.unitPrefix }) },
    workers: true, leads: false, chief: false,
    chiefStateDir: join(tmp, "chief-state"),
    env: { AGENT_RUNTIMES: "claude,codex", WORKSPACE_DIR: tmp, HOME: join(tmp, "home") },
    threads: new CodexThreads(r.threadEnv),
    ...over,
  };
  const w = new HeadlessWiring(deps);
  wirings.push(w);
  return { ...r, w };
}
const record = (id: string, over: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "", worktree: tmp, cwd: tmp, branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${id}`, status: "running", createdAt: 1, host: "headless", runtime: "codex", ...over,
});
type Call = { args: string[]; cwd: string };
const calls = (): Call[] => {
  try { return readFileSync(join(home, "fake-calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call); } catch { return []; }
};

describe("the runner's lines in stream.ts and thread.ts", () => {
  it("parseEvent: the codex init (no thread yet: sessionId null) and the result with its end", () => {
    // rests on the docs, not on a real run (test C1-C8): the runner gives these lines from `exec --json`.
    expect(parseEvent(JSON.stringify({ type: "system", subtype: "init", uuid: "i", session_id: "", model: "gpt-6.1-sol", runtime: "codex", codex_version: "0.175.0", cwd: "/w" })))
      .toEqual({ kind: "init", sessionId: null, model: "gpt-6.1-sol", version: "0.175.0", runtime: "codex" });
    expect(parseEvent({ type: "system", subtype: "init", session_id: "th-1", model: null, runtime: "codex", codex_version: null }))
      .toEqual({ kind: "init", sessionId: "th-1", model: null, version: null, runtime: "codex" });
    // A Claude init has no runtime.
    expect(parseEvent({ type: "system", subtype: "init", session_id: "s", model: "m", claude_code_version: "2.1.0" })).not.toHaveProperty("runtime");
    expect(parseEvent({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "th-1", result: LIMIT_TEXT, num_turns: 2, end: "limit" }))
      .toEqual({ kind: "result", subtype: "error_during_execution", isError: true, sessionId: "th-1", text: LIMIT_TEXT, turns: 2, end: "limit" });
    expect(parseEvent({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "x", num_turns: 1 })).not.toHaveProperty("end");
    expect(parseEvent({ type: "control_response", response: { subtype: "success", request_id: "m1", response: { model: "default" } } }))
      .toEqual({ kind: "control", requestId: "m1", ok: true, model: "default" });
    expect(parseEvent({ type: "control_response", response: { subtype: "error", request_id: "m2", error: "not a model name" } }))
      .toEqual({ kind: "control", requestId: "m2", ok: false, error: "not a model name" });
    expect(parseEvent({ type: "system", subtype: "turn_note", uuid: "n", text: "x" })).toBeNull();
  });

  it("parseSessionLine: a turn_note is a note (one line, at most 300 chars); an empty one is nothing", () => {
    const ts = "2026-12-09T10:00:00.000Z";
    const note = (text: unknown, uuid = "n1") => JSON.stringify({ type: "system", subtype: "turn_note", uuid, timestamp: ts, text });
    expect(parseSessionLine(note("Tokens: 1,200 in (200 cached), 34 out"))).toEqual([{ kind: "note", id: "n1", ts: Date.parse(ts), text: "Tokens: 1,200 in (200 cached), 34 out" }]);
    expect(parseSessionLine(note("a\n  b"))).toEqual([{ kind: "note", id: "n1", ts: Date.parse(ts), text: "a b" }]);
    const long = parseSessionLine(note("x".repeat(400)))[0] as { text: string };
    expect(long.text).toHaveLength(300);
    expect(long.text.endsWith("…")).toBe(true);
    expect(parseSessionLine(note("   "))).toEqual([]);
    expect(parseSessionLine(note(5))).toEqual([]);
    expect(parseSessionLine(note("x", ""))).toEqual([]);
    // The ack of the runner, as the thread file has it, is the user's message.
    const ack = threadLineOf(JSON.stringify({ type: "user", isReplay: true, uuid: "u1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "hello" }] } }))!;
    expect(parseSessionLine(ack.line)).toMatchObject([{ kind: "user", id: "u1", text: "hello" }]);
  });
});

describe("codexWhy", () => {
  it("a worker (no kind or issue) with Codex on and the workers' switch on starts headless", () => {
    const r = rig();
    expect(r.w.whyTerminal({ runtime: "codex" })).toBeNull();
    expect(r.w.whyTerminal({ runtime: "codex", kind: "issue" })).toBeNull();
    // An own clone runs on the local transport too (a Claude one needs a helper).
    expect(r.w.whyTerminal({ runtime: "codex", clone: true })).toBeNull();
    expect(r.w.whyTerminal({ runtime: "claude", clone: true })).toBe(WHY_TERMINAL.clone);
    expect(r.w.eligible({ runtime: "codex" })).toBe(true);
  });

  it("the refusals, in their order: kind, the switch AGENT_RUNTIMES, terminal, the workers' switch", () => {
    const r = rig();
    for (const kind of ["lead", "fleet-master", "coordinator"] as const) expect(r.w.whyTerminal({ runtime: "codex", kind })).toBe(WHY_TERMINAL.codexKind);
    expect(r.w.whyTerminal({ runtime: "codex", terminal: true })).toBe(WHY_TERMINAL.codexTerminal);
    const off = rig({ env: { AGENT_RUNTIMES: "claude" } });
    expect(off.w.whyTerminal({ runtime: "codex" })).toBe(WHY_TERMINAL.codexOff);
    expect(off.w.whyTerminal({ runtime: "codex", kind: "lead" })).toBe(WHY_TERMINAL.codexKind);
    expect(off.w.whyTerminal({ runtime: "codex", terminal: true })).toBe(WHY_TERMINAL.codexOff);
    // No value: the catalog's default has Codex on.
    expect(rig({ env: {} }).w.whyTerminal({ runtime: "codex" })).toBeNull();
    const noWorkers = rig({ workers: false });
    expect(noWorkers.w.whyTerminal({ runtime: "codex" })).toBe(WHY_TERMINAL.codexWorkersOff);
    expect(noWorkers.w.whyTerminal({ runtime: "codex", terminal: true })).toBe(WHY_TERMINAL.codexTerminal);
  });

  it("the holds of the boot: noScope (local) and noAnswer stop Codex; oldClaude does not", () => {
    expect(rig({ hold: "noScope" }).w.whyTerminal({ runtime: "codex" })).toBe(WHY_TERMINAL.noScope);
    expect(rig({ hold: "noAnswer" }).w.whyTerminal({ runtime: "codex" })).toBe(WHY_TERMINAL.noAnswer);
    expect(rig({ hold: "noAnswer", holdCause: "otherForm" }).w.whyTerminal({ runtime: "codex" })).toBe(WHY_TERMINAL.otherForm);
    const old = rig({ hold: "oldClaude" });
    expect(old.w.whyTerminal({ runtime: "codex" })).toBeNull();
    expect(old.w.whyTerminal({ runtime: "claude" })).not.toBeNull();
  });
});

describe.skipIf(!SYSTEMD)("a Codex worker on the wiring (local transport, fake Codex)", { timeout: 60_000 }, () => {
  it("the hooks SessionStart, UserPromptSubmit and Stop; the thread file; a limit and a sign-in end tell the user", async () => {
    const r = rig();
    const rec = record("cx1");
    r.recs.set("cx1", rec);
    // The command of the record is not used on the local transport: the console's own node runs the runner.
    await r.w.launch(rec, { cwd: tmp, command: "node", args: runnerArgs("turn", { bin: FAKE_CODEX, id: "cx1", home }) });
    await r.w.first("cx1", "hello");
    const stops = () => r.posts.filter(([, , b]) => b.hook_event_name === "Stop");
    await until("the Stop hook", () => stops().length === 1);
    const thread = (r.posts.find(([, , b]) => b.hook_event_name === "SessionStart")![2].session_id) as string;
    expect(thread).toMatch(/^th-[0-9a-f]{12}$/);
    // The first init has no thread: the ack comes before the thread's SessionStart.
    expect(r.posts).toEqual([
      ["cx1", "tok-cx1", { hook_event_name: "UserPromptSubmit", prompt: "hello" }],
      ["cx1", "tok-cx1", { hook_event_name: "SessionStart", session_id: thread, source: "startup" }],
      ["cx1", "tok-cx1", { hook_event_name: "Stop", session_id: thread, last_assistant_message: "did: hello" }],
    ]);
    expect(r.told).toEqual([]);
    expect(calls().filter((c) => c.args[0] === "exec")[0]!.cwd).toBe(tmp);
    // The thread file: the ack as a plain user line, the steps, the answer, the note and the numbers of
    // the turn's usage (system/turn_usage, #295); no init, no result.
    const lines = readFileSync(codexThreadPath("cx1", r.threadEnv), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(lines.map((l) => `${l.type}${l.subtype ? `/${l.subtype}` : ""}`)).toEqual(["user", "assistant", "user", "assistant", "system/turn_note", "system/turn_usage"]);
    expect(lines[0]).not.toHaveProperty("isReplay");
    expect(lines[0]!.message.content[0].text).toBe("hello");
    expect(lines[3]!.message.content[0].text).toBe("did: hello");

    expect(await r.w.seam.send("cx1", "LIMIT")).toBe("sent");
    await until("the second Stop", () => stops().length === 2);
    expect(r.posts.slice(3)).toEqual([
      ["cx1", "tok-cx1", { hook_event_name: "UserPromptSubmit", session_id: thread, prompt: "LIMIT" }],
      ["cx1", "tok-cx1", { hook_event_name: "Stop", session_id: thread, last_assistant_message: LIMIT_TEXT }],
    ]);
    await until("the user is told of the limit", () => r.told.length === 1);
    expect(r.told).toEqual([["cx1", LIMIT_TEXT]]);
    expect(await r.w.seam.send("cx1", "LOGIN")).toBe("sent");
    await until("the user is told of the sign-in", () => r.told.length === 2);
    expect(r.told[1]).toEqual(["cx1", LOGIN_TEXT]);
    // An error end tells nothing (the thread has its note).
    expect(await r.w.seam.send("cx1", "CRASH")).toBe("sent");
    await until("the fourth Stop", () => stops().length === 4);
    expect(r.told).toHaveLength(2);
    const notes = readFileSync(codexThreadPath("cx1", r.threadEnv), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { subtype?: string; text?: string })
      .filter((l) => l.subtype === "turn_note").map((l) => l.text);
    expect(notes.slice(1)).toEqual([LIMIT_TEXT, LOGIN_TEXT, "Codex ended with an error: fake codex: a crash"]);
    // The full delete: the thread file goes.
    r.w.dropThread("cx1");
    expect(existsSync(codexThreadPath("cx1", r.threadEnv))).toBe(false);
    expect(r.exits).toEqual([]);
  });

  it("codexRun: the runner's lines go to the sink, its end too, never to onExit, a hook or a thread file; codexRunEnd removes the run", async () => {
    const r = rig();
    const lines: string[] = [];
    const ends: Array<number | null> = [];
    expect(await r.w.codexRun(runnerArgs("status", { bin: FAKE_CODEX, home }), { line: (l) => lines.push(l), exit: (c) => ends.push(c) })).toBeNull();
    await until("the end of the run", () => ends.length === 1);
    expect(ends).toEqual([0]);
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ type: "login", state: "status", signedIn: false, models: [] }]);
    // The run is in the workspace (WORKSPACE_DIR).
    expect(calls()[0]).toMatchObject({ args: ["login", "status"], cwd: tmp });
    expect(r.exits).toEqual([]);
    expect(r.posts).toEqual([]);
    expect(existsSync(codexThreadPath(CODEX_LOGIN_ID, r.threadEnv))).toBe(false);
    await r.w.codexRunEnd();
    expect(r.w.loginSink).toBeNull();
    expect(existsSync(join(tmp, "run", CODEX_LOGIN_ID))).toBe(false);
  });

  it("a second codexRun ends the first one first; the code of a sign-in never goes to the log", async () => {
    const r = rig();
    const first: string[] = [];
    const firstEnds: Array<number | null> = [];
    expect(await r.w.codexRun(runnerArgs("login", { bin: FAKE_CODEX, home }), { line: (l) => first.push(l), exit: (c) => firstEnds.push(c) })).toBeNull();
    await until("the link", () => first.length === 1);
    expect(JSON.parse(first[0]!)).toEqual({ type: "login", state: "waiting", url: "https://auth.openai.com/codex/device", code: "WXYZ-98765" });
    const second: string[] = [];
    const sink = { line: (l: string) => second.push(l), exit: () => {} };
    expect(await r.w.codexRun(runnerArgs("status", { bin: FAKE_CODEX, home }), sink)).toBeNull();
    expect(r.w.loginSink).toBe(sink);
    await until("the status", () => second.length === 1);
    expect(JSON.parse(second[0]!)).toMatchObject({ state: "status" });
    expect(first).toHaveLength(1);
    expect(firstEnds).toEqual([]);
    expect(r.logs.join("\n")).not.toContain("WXYZ-98765");
    await r.w.codexRunEnd();
  });

  it("codexRun: a refused start gives why, and the sink is let go", async () => {
    const r = rig();
    const sink = { line: () => {}, exit: () => {} };
    // A NUL byte in an argument: the host refuses the start.
    expect(await r.w.codexRun(["-e", "x\0"], sink)).toBe("a NUL byte in the command");
    expect(r.w.loginSink).toBeNull();
  });
});
