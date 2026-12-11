import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ARG_MAX, buildCodexArgs, codexProgram, codexRuntime, runnerArgs, runnerJson,
  CODEX_MISSING, RUNNER_CODE, RUNNER_JSON_MAX, RUNNER_JSON_TOO_LARGE,
} from "./codex.js";
import type { AgentRecord } from "../store.js";

const FAKE = fileURLToPath(new URL("../testdata/fake-codex.cjs", import.meta.url));

const rec = (over: Partial<AgentRecord> = {}): AgentRecord => ({
  id: "id-1", label: "l", repo: "/r", worktree: "/w", branch: "b", baseBranch: "m",
  sessionId: null, hookToken: "t", status: "idle", createdAt: 1, runtime: "codex", ...over,
});

// The JSON of the runner: the last argument of `node -e <runner> -- turn <json>`.
const cfgOf = (args: string[]): Record<string, unknown> => JSON.parse(args[args.length - 1]!) as Record<string, unknown>;

afterEach(() => { vi.unstubAllEnvs(); });

describe("codexProgram", () => {
  it("takes CODEX_EXECUTABLE when it is an absolute path of a file", () => {
    expect(codexProgram({ CODEX_EXECUTABLE: FAKE })).toEqual({ bin: FAKE, version: null, pathDir: null });
  });
  it("refuses a relative path, a folder and a path with no file", () => {
    expect(codexProgram({ CODEX_EXECUTABLE: "testdata/fake-codex.cjs" })).toBeNull();
    expect(codexProgram({ CODEX_EXECUTABLE: tmpdir() })).toBeNull();
    expect(codexProgram({ CODEX_EXECUTABLE: join(tmpdir(), "no-such-codex-program") })).toBeNull();
  });
});

describe("runnerArgs", () => {
  it("gives node the runner's code, then the mode and its JSON", () => {
    const args = runnerArgs("status", { bin: FAKE });
    expect(args.slice(0, 4)).toEqual(["-e", RUNNER_CODE, "--", "status"]);
    expect(cfgOf(args)).toEqual({ bin: FAKE });
  });
  it("keeps the runner's code under the helper's limit of one argument", () => {
    expect(Buffer.byteLength(RUNNER_CODE, "utf8")).toBeLessThan(ARG_MAX);
  });
  it("refuses a JSON that is too long, with one line", () => {
    expect(() => runnerJson({ instructions: "x".repeat(RUNNER_JSON_MAX) })).toThrow(RUNNER_JSON_TOO_LARGE);
  });
});

describe("buildCodexArgs", () => {
  it("starts the runner's turn mode with the program, the agent id and the instructions", () => {
    vi.stubEnv("CODEX_EXECUTABLE", FAKE);
    const args = buildCodexArgs({ systemPrompt: "S" }, { cwd: "/w", id: "id-1" });
    expect(args.slice(0, 4)).toEqual(["-e", RUNNER_CODE, "--", "turn"]);
    expect(cfgOf(args)).toEqual({ bin: FAKE, id: "id-1", instructions: "S" });
  });
  it("passes a model preset and the thread of a resume", () => {
    vi.stubEnv("CODEX_EXECUTABLE", FAKE);
    expect(cfgOf(buildCodexArgs({ model: "gpt-6.2-astra" }, { cwd: "/w", resume: "thread-9" })))
      .toEqual({ bin: FAKE, model: "gpt-6.2-astra", thread: "thread-9" });
  });
  it("does not carry a Claude flag or a working-dir flag", () => {
    vi.stubEnv("CODEX_EXECUTABLE", FAKE);
    const args = buildCodexArgs({ systemPrompt: "S" }, { cwd: "/w", settingsPath: "/s.json", prompt: "do it" });
    for (const flag of ["--append-system-prompt", "--settings", "-C", "--dangerously-bypass-approvals-and-sandbox"]) expect(args).not.toContain(flag);
    expect(cfgOf(args)).not.toHaveProperty("prompt");
  });
  it("refuses when the Codex program is not there", () => {
    vi.stubEnv("CODEX_EXECUTABLE", join(tmpdir(), "no-such-codex-program"));
    expect(() => buildCodexArgs({}, { cwd: "/w" })).toThrow(CODEX_MISSING);
  });
});

describe("codex hookToStatus", () => {
  it("captures the session id on SessionStart without going running", () => {
    expect(codexRuntime.hookToStatus({ hook_event_name: "SessionStart", session_id: "s1" }))
      .toEqual({ sessionId: "s1" });
  });
  it("goes running on UserPromptSubmit", () => {
    expect(codexRuntime.hookToStatus({ hook_event_name: "UserPromptSubmit", session_id: "s1" }))
      .toEqual({ status: "running", sessionId: "s1" });
  });
  it("goes idle on Stop", () => {
    expect(codexRuntime.hookToStatus({ hook_event_name: "Stop", session_id: "s1" }))
      .toEqual({ status: "idle", sessionId: "s1" });
  });
  it("drops a path-shaped session id", () => {
    expect(codexRuntime.hookToStatus({ hook_event_name: "SessionStart", session_id: "../etc" }))
      .toEqual({});
  });
});

describe("codex canResume", () => {
  it("is false without a thread id", async () => {
    expect(await codexRuntime.canResume(rec(), "/w")).toBe(false);
  });
  it("is true with a thread id that the runner said", async () => {
    expect(await codexRuntime.canResume(rec({ sessionId: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b" }), "/w")).toBe(true);
  });
  it("is false for a path-shaped or over-long id", async () => {
    expect(await codexRuntime.canResume(rec({ sessionId: "../etc" }), "/w")).toBe(false);
    expect(await codexRuntime.canResume(rec({ sessionId: "a".repeat(200) }), "/w")).toBe(false);
  });
});

describe("codex readPlan", () => {
  it("is empty: no plan rail in this cut", async () => {
    expect(await codexRuntime.readPlan(rec({ sessionId: "t1" }))).toEqual([]);
  });
});

// The runner makes the Codex folder of the account; prepare writes nothing, also under strong
// protection.
describe("codex prepare", () => {
  it("writes nothing in the worktree, with basic and with strong protection", async () => {
    const wt = await mkdtemp(join(tmpdir(), "codex-wt-"));
    try {
      const r = rec({ id: "c1", repo: "/ws/app", worktree: wt, cwd: wt });
      expect(await codexRuntime.prepare(r, { port: 3999, workspaceDir: "/ws-unused" })).toEqual({});
      for (const [k, v] of Object.entries({
        CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001",
      })) vi.stubEnv(k, v);
      expect(await codexRuntime.prepare(r, { port: 3999, workspaceDir: "/ws-unused" })).toEqual({});
      expect(await readdir(wt)).toEqual([]);
    } finally {
      await rm(wt, { recursive: true, force: true });
    }
  });
});
