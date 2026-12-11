// server/agents/codexthread.test.ts — the thread file of a Codex worker (codexthread.ts): its path,
// the lines that go in it, the append with no repeat, and its delete.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAppDataDir } from "../defaults.js";
import { CodexThreads, codexThreadDir, codexThreadPath, headlessRoot, isCodexThread, removeCodexThread, threadLineOf } from "./codexthread.js";

let tmp: string;
let env: Record<string, string>;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "codexthread-"));
  env = { AGENT_HEADLESS_DIR: join(tmp, "headless") };
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const TS = "2026-12-09T10:00:00.000Z";
const ack = (uuid: string, text = "hello") => JSON.stringify({ type: "user", isReplay: true, uuid, timestamp: TS, message: { role: "user", content: [{ type: "text", text }] } });
const answer = (uuid: string, text = "did: hello") => JSON.stringify({ type: "assistant", uuid, timestamp: TS, session_id: "th-1", message: { role: "assistant", model: null, content: [{ type: "text", text }] } });
const note = (uuid: string, text = "Tokens: 1 in, 2 out") => JSON.stringify({ type: "system", subtype: "turn_note", uuid, timestamp: TS, text });
const fileLines = (id: string) => readFileSync(codexThreadPath(id, env), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

describe("the path", () => {
  it("headlessRoot: AGENT_HEADLESS_DIR (trimmed), else <data dir>/headless; the threads folder in it", () => {
    expect(headlessRoot({ AGENT_HEADLESS_DIR: "  /made-up/h  " })).toBe("/made-up/h");
    const base = { HOME: join(tmp, "home") };
    expect(headlessRoot(base)).toBe(join(resolveAppDataDir(base), "headless"));
    expect(headlessRoot({ ...base, AGENT_HEADLESS_DIR: "   " })).toBe(join(resolveAppDataDir(base), "headless"));
    expect(codexThreadDir(env)).toBe(join(tmp, "headless", "threads"));
  });

  it("codexThreadPath: one file per agent id; another word is refused", () => {
    expect(codexThreadPath("w1", env)).toBe(join(tmp, "headless", "threads", "w1.jsonl"));
    expect(codexThreadPath("Agent_2-b", env)).toBe(join(tmp, "headless", "threads", "Agent_2-b.jsonl"));
    for (const bad of ["", "../x", "a/b", "-a", "_a", "a.b", "user", "lead", "master", "a".repeat(65)]) {
      expect(() => codexThreadPath(bad, env)).toThrow("invalid agent id");
    }
  });

  it("isCodexThread: only a .jsonl file of an id, in the threads folder of this console", () => {
    const dir = codexThreadDir(env);
    expect(isCodexThread(join(dir, "w1.jsonl"), env)).toBe(true);
    expect(isCodexThread(join(dir, "sub", "..", "w1.jsonl"), env)).toBe(true);
    for (const bad of [
      join(dir, "w1.txt"), join(dir, ".w1.jsonl"), join(dir, "sub", "w1.jsonl"), join(tmp, "w1.jsonl"),
      join(dir, "..", "w1.jsonl"), join(tmp, "other", "threads", "w1.jsonl"), join(dir, `${"a".repeat(65)}.jsonl`),
    ]) expect(isCodexThread(bad, env)).toBe(false);
  });
});

describe("threadLineOf", () => {
  it("an ack becomes a plain user line; an answer, a step and a turn note stay as they are", () => {
    const a = threadLineOf(ack("u1"))!;
    expect(a.uuid).toBe("u1");
    expect(JSON.parse(a.line)).toEqual({ type: "user", uuid: "u1", timestamp: TS, message: { role: "user", content: [{ type: "text", text: "hello" }] } });
    expect(threadLineOf(answer("a1"))).toEqual({ uuid: "a1", line: answer("a1") });
    expect(threadLineOf(note("n1"))).toEqual({ uuid: "n1", line: note("n1") });
    const result = JSON.stringify({ type: "user", uuid: "t1", timestamp: TS, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "k-item_0", content: "a.txt\n", is_error: false }] } });
    expect(threadLineOf(result)).toEqual({ uuid: "t1", line: result });
  });

  it("a result with usage becomes a numbers line of the turn (the Usage page reads it)", () => {
    const raw = JSON.stringify({ type: "result", uuid: "r2", subtype: "success", is_error: false, session_id: "th-1", result: "did: secret text", num_turns: 2, end: "ok", usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 40, note: "text", bad: -1, huge: Infinity } });
    const t = threadLineOf(raw, () => Date.parse(TS))!;
    expect(t.uuid).toBe("r2");
    expect(JSON.parse(t.line)).toEqual({ type: "system", subtype: "turn_usage", uuid: "r2", timestamp: TS, usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 40 } });
    expect(t.line).not.toContain("secret");
    expect(threadLineOf(JSON.stringify({ type: "result", uuid: "r3", result: "x", usage: { note: "no numbers" } }))).toBeNull();
    expect(threadLineOf(JSON.stringify({ type: "result", uuid: "", usage: { input_tokens: 1 } }))).toBeNull();
  });

  it("other lines are no thread lines", () => {
    for (const raw of [
      JSON.stringify({ type: "system", subtype: "init", uuid: "i1", session_id: "", runtime: "codex" }),
      JSON.stringify({ type: "system", subtype: "init", uuid: "i1", timestamp: TS }),
      JSON.stringify({ type: "result", uuid: "r1", timestamp: TS, result: "x" }),
      JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "m1" } }),
      JSON.stringify({ type: "assistant", timestamp: TS }),
      JSON.stringify({ type: "assistant", uuid: "", timestamp: TS }),
      JSON.stringify({ type: "assistant", uuid: "a1" }),
      JSON.stringify({ type: "assistant", uuid: "a1", timestamp: 5 }),
      ` ${answer("a1")}`, "[1,2]", "{not json", "", "null",
      JSON.stringify({ type: "assistant", uuid: "a1", timestamp: TS, text: "x".repeat(1 << 20) }),
    ]) expect(threadLineOf(raw)).toBeNull();
  });
});

describe("CodexThreads", () => {
  it("append: the folder 0700, the file 0600; a repeat of a uuid is not written; other lines write nothing", () => {
    const t = new CodexThreads(env);
    t.append("w1", JSON.stringify({ type: "system", subtype: "init", uuid: "i1", timestamp: TS }));
    expect(existsSync(codexThreadPath("w1", env))).toBe(false);
    t.append("w1", ack("u1"));
    t.append("w1", answer("a1"));
    t.append("w1", answer("a1"));
    t.append("w1", note("n1"));
    expect(fileLines("w1").map((l) => l.uuid)).toEqual(["u1", "a1", "n1"]);
    expect(fileLines("w1")[0]).not.toHaveProperty("isReplay");
    expect(statSync(codexThreadDir(env)).mode & 0o777).toBe(0o700);
    expect(statSync(codexThreadPath("w1", env)).mode & 0o777).toBe(0o600);
    // Each agent has its own file.
    t.append("w2", ack("u1"));
    expect(fileLines("w2").map((l) => l.uuid)).toEqual(["u1"]);
  });

  it("a new console reads the uuids of the file's tail: the same lines again are not written", () => {
    new CodexThreads(env).append("w1", ack("u1"));
    new CodexThreads(env).append("w1", answer("a1"));
    const again = new CodexThreads(env);
    again.append("w1", ack("u1"));
    again.append("w1", answer("a1"));
    again.append("w1", note("n1"));
    expect(fileLines("w1").map((l) => l.uuid)).toEqual(["u1", "a1", "n1"]);
  });

  it("a failed write warns and never throws: a bad id, a link in place of the file", () => {
    const warns: string[] = [];
    const t = new CodexThreads(env);
    expect(() => t.append("../x", ack("u1"), (l) => warns.push(l))).not.toThrow();
    expect(warns).toEqual(["codex thread ../x: a line was not written (invalid agent id)"]);
    mkdirSync(codexThreadDir(env), { recursive: true });
    writeFileSync(join(tmp, "elsewhere"), "");
    symlinkSync(join(tmp, "elsewhere"), codexThreadPath("w1", env));
    t.append("w1", ack("u1"), (l) => warns.push(l));
    expect(warns).toHaveLength(2);
    expect(warns[1]).toMatch(/^codex thread w1: a line was not written \(/);
    expect(readFileSync(join(tmp, "elsewhere"), "utf8")).toBe("");
    // A line that is not a thread line warns nothing.
    t.append("../x", "not json", (l) => warns.push(l));
    expect(warns).toHaveLength(2);
  });

  it("remove and removeCodexThread: the file goes; a uuid of it can come again; no file or a bad id is no error", () => {
    const t = new CodexThreads(env);
    t.append("w1", ack("u1"));
    t.remove("w1");
    expect(existsSync(codexThreadPath("w1", env))).toBe(false);
    t.append("w1", ack("u1"));
    expect(fileLines("w1").map((l) => l.uuid)).toEqual(["u1"]);
    removeCodexThread("w1", env);
    expect(existsSync(codexThreadPath("w1", env))).toBe(false);
    expect(() => removeCodexThread("w1", env)).not.toThrow();
    expect(() => removeCodexThread("../x", env)).not.toThrow();
    expect(() => t.remove("nothing")).not.toThrow();
  });
});
