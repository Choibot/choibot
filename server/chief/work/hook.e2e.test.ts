// server/chief/work/hook.e2e.test.ts — the lead's list reaches its session: the settings file of
// hookSettingsJson, the work command run as Claude Code runs it, and the fake claude.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHookSettings } from "../../agents/hooks.js";
import { hookSettingsJson } from "../../agents/runtimes/claude.js";
import type { AgentRecord } from "../../agents/store.js";
import { envKey } from "../../names.mjs";
import { DeviceStore } from "../auth.js";
import { makeGate } from "../gate.js";
import { factsFor, registerWorkApi } from "./api.js";
import { GOALS_FILE, GoalStore } from "./goals.js";
import { KINDS_FILE, KindStore } from "./kinds.js";
import { addItem } from "./ops.js";
import { WorkStore } from "./store.js";
import { contextText } from "./text.js";
import type { WorkFile } from "./types.js";
import { deriveView } from "./view.js";

const SCRIPT = join(__dirname, "..", "..", "..", "scripts", "chief-fake-claude.sh");
const BASE_ENV: Record<string, string> = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" };
const NOW = new Date(2026, 10, 29, 12, 0, 0).getTime();
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree: `/ws/wt-${id}`, cwd: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}-0123456789`, status: "running", createdAt: 1, ...o,
});
const RECORDS: Record<string, AgentRecord> = {
  "lead-app": rec("lead-app", { kind: "lead", area: "app" }),
  "agent-1": rec("agent-1", { spawnedBy: "lead-app" }),
};

let dir: string;
let app: FastifyInstance;
let port: number;
let store: WorkStore;
let agents: { load: (id: string) => Promise<AgentRecord | null>; list: () => Promise<AgentRecord[]> };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "work-hook-"));
  const devices = new DeviceStore(join(dir, "user-devices.json"));
  agents = { load: async (id) => RECORDS[id] ?? null, list: async () => Object.values(RECORDS) };
  store = new WorkStore({ leadsDir: join(dir, "leads"), now: () => NOW });
  const queue = { list: async () => [], get: async () => null };
  app = Fastify();
  registerWorkApi(app, {
    gate: makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } }),
    store, agents, queue, areas: async () => ["app"], notify: () => {}, cli: "tool", now: () => NOW, log: () => {},
    goals: new GoalStore({ file: join(dir, GOALS_FILE), now: () => NOW }),
    kinds: new KindStore({ file: join(dir, KINDS_FILE), now: () => NOW }),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
  // One item in the lead's own list: w1.
  await store.update("app", (f) => (addItem(f, { title: "Build the thing", origin: "lead", now: NOW }) as { file: WorkFile }).file);
});
afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

const settingsFor = (id: string): { hooks: { SessionStart: { hooks: { command: string }[] }[] } } =>
  JSON.parse(hookSettingsJson(RECORDS[id]!, port, OFF));
const workCmd = (id: string): string => {
  const c = settingsFor(id).hooks.SessionStart[0]!.hooks.map((h) => h.command).find((x) => x.includes("/work-context"));
  return c ?? "";
};
// Async: the server runs in this process, so a blocking spawn would starve it.
function run(cmd: string, args: string[], input: string, o: { env: Record<string, string>; cwd?: string }): Promise<{ stdout: string; status: number | null }> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { env: o.env as NodeJS.ProcessEnv, cwd: o.cwd, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    c.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    const t = setTimeout(() => c.kill("SIGKILL"), 15_000);
    c.on("close", (status) => { clearTimeout(t); resolve({ stdout, status }); });
    c.stdin.on("error", () => {});
    c.stdin.end(input);
  });
}
const OFF = { AGENT_COMPACT_WINDOW: "off" };
// The session env of a record: its pass under the key the console sets (chief/paths.ts agentIdentityEnv).
const PASS = envKey("AGENT_PASS");
const passEnv = (token: string): Record<string, string> => ({ ...BASE_ENV, [PASS]: token });
const PAYLOAD = '{"hook_event_name":"SessionStart","session_id":"s1","source":"startup"}';

describe("the work command", () => {
  it("settings: a lead has the command, a worker has not", () => {
    expect(settingsFor("lead-app").hooks.SessionStart[0]!.hooks).toHaveLength(2);
    expect(settingsFor("agent-1").hooks.SessionStart[0]!.hooks).toHaveLength(1);
    expect(workCmd("agent-1")).toBe("");
    expect(hookSettingsJson(RECORDS["agent-1"]!, port, OFF)).toBe(JSON.stringify({
      ...buildHookSettings({ agentId: "agent-1", token: RECORDS["agent-1"]!.hookToken, port }),
      skipDangerousModePermissionPrompt: true,
    }));
  });

  it("a lead: stdout is the context text of its own view", async () => {
    const view = deriveView("app", await store.read("app"), await factsFor("app", { agents, queue: { list: async () => [], get: async () => null } as never, now: () => NOW }));
    const want = contextText(view, { cli: "tool" });
    expect(want).toContain("w1");
    const r = await run("sh", ["-c", workCmd("lead-app")], PAYLOAD, { env: passEnv(RECORDS["lead-app"]!.hookToken) });
    expect(r.stdout).toBe(want);
  });

  it("the command text holds no token; the lead's pass comes from the env of the session", () => {
    const cmd = workCmd("lead-app");
    expect(cmd).not.toContain(RECORDS["lead-app"]!.hookToken);
    expect(cmd).not.toContain("token=");
    expect(cmd).toContain(`\${${PASS}}`);
  });

  it("the command with a worker's own id and pass prints nothing (403)", async () => {
    const w = RECORDS["agent-1"]!;
    const cmd = workCmd("lead-app").replace("/agents/lead-app/", `/agents/${w.id}/`);
    expect(cmd).toContain("/api/agents/agent-1/work-context\"");
    const r = await run("sh", ["-c", cmd], PAYLOAD, { env: passEnv(w.hookToken) });
    expect(r.stdout).toBe("");
  });

  it("a wrong pass, or no pass in the env, prints nothing", async () => {
    expect((await run("sh", ["-c", workCmd("lead-app")], PAYLOAD, { env: passEnv("nope") })).stdout).toBe("");
    expect((await run("sh", ["-c", workCmd("lead-app")], PAYLOAD, { env: BASE_ENV })).stdout).toBe("");
  });

  it("the fake claude prints the list between its markers; a worker's file prints nothing", async () => {
    const home = join(dir, "home");
    const log = join(dir, "log");
    mkdirSync(home); mkdirSync(log);
    const fake = (id: string) => {
      const f = join(dir, `${id}.settings.json`);
      writeFileSync(f, hookSettingsJson(RECORDS[id]!, port, OFF));
      return run("bash", [SCRIPT, "--settings", f], "", { cwd: dir, env: { ...passEnv(RECORDS[id]!.hookToken), HOME: home, CHIEF_FAKE_LOG: log, CHOIBOT_AGENT_ID: id } });
    };
    const a = await fake("lead-app");
    expect(a.stdout).toContain("[session-start context]");
    expect(a.stdout).toContain("[/session-start context]");
    expect(a.stdout).toContain("w1");
    const b = await fake("agent-1");
    expect(b.stdout).not.toContain("[session-start context]");
  });

  it("the fake never runs a work command on the live port (a curl stand-in would print SHIM)", async () => {
    const home = join(dir, "home2");
    const log = join(dir, "log2");
    const shim = join(dir, "shim");
    mkdirSync(home); mkdirSync(log); mkdirSync(shim);
    writeFileSync(join(shim, "curl"), "#!/bin/sh\ncat >/dev/null\necho SHIM\n", { mode: 0o755 });
    const env = { ...passEnv(RECORDS["lead-app"]!.hookToken), PATH: `${shim}:${BASE_ENV.PATH}`, HOME: home, CHIEF_FAKE_LOG: log, CHOIBOT_AGENT_ID: "lead-app" };
    const go = (p: number) => {
      const f = join(dir, `live-${p}.settings.json`);
      writeFileSync(f, hookSettingsJson(RECORDS["lead-app"]!, p, OFF));
      return run("bash", [SCRIPT, "--settings", f], "", { cwd: dir, env });
    };
    expect((await go(port)).stdout).toContain("SHIM"); // the stand-in works on another port
    const r = await go(3100);
    expect(r.stdout).not.toContain("SHIM");
    expect(r.stdout).not.toContain("[session-start context]");
  });
});
