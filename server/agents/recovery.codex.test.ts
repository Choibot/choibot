// server/agents/recovery.codex.test.ts — the relaunch of a Codex worker (recovery.ts resumeAgent).
// It never gets a terminal: with no wiring, or when the wiring refuses it (codexWhy), it throws the
// reason and nothing starts; with the wiring, the record goes to the host with no terminal, and the
// model of the record goes into the runner's settings. The launch is a spy: no program runs.
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resumeAgent, type RecoveryCtx } from "./recovery.js";
import type { AgentRecord } from "./store.js";
import { LocalTransport } from "./headless/local.js";
import { WHY_TERMINAL, endHeadless, initHeadless, type HeadlessWiring } from "./headless/wiring.js";

const FAKE_CODEX = fileURLToPath(new URL("./testdata/fake-codex.cjs", import.meta.url));

let tmp: string | null = null;
afterEach(() => {
  endHeadless();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

const rec = (over: Partial<AgentRecord> & { id: string }): AgentRecord => ({
  label: over.id, repo: "", worktree: "/w", cwd: "/w", branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${over.id}`, status: "idle", createdAt: 1, runtime: "codex", ...over,
});

type Spawned = { id: string; args: string[] };
function fakeCtx() {
  const spawned: Spawned[] = [];
  const patches: Array<[string, Partial<AgentRecord>]> = [];
  const ctx = {
    port: 3100,
    workspaceDir: "/ws",
    store: { list: async () => [], patch: async (id: string, p: Partial<AgentRecord>) => { patches.push([id, p]); } },
    terminals: { has: () => false, reattach: async () => null, spawn: (o: Spawned) => spawned.push(o) },
  } as unknown as RecoveryCtx;
  return { ctx, spawned, patches };
}

function wiring(workers = true): { w: HeadlessWiring; launched: Array<{ id: string; args: string[]; command: string }>; firsts: Array<[string, string | undefined]> } {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "recovery-codex-")));
  const prefix = `recovery-codex-${process.pid}-`;
  const w = initHeadless({
    agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {},
    host: { runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: prefix },
    accounts: { agent: new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: prefix }) },
    workers, leads: false, chief: false, chiefStateDir: join(tmp, "chief-state"), log: () => {},
  });
  const launched: Array<{ id: string; args: string[]; command: string }> = [];
  const firsts: Array<[string, string | undefined]> = [];
  vi.spyOn(w, "launch").mockImplementation(async (r, o) => { launched.push({ id: r.id, args: o.args, command: o.command }); return "started"; });
  vi.spyOn(w, "first").mockImplementation(async (id, prompt) => { firsts.push([id, prompt]); });
  return { w, launched, firsts };
}
const settings = (args: string[]) => {
  expect(args.slice(0, 4)).toEqual(["-e", expect.any(String), "--", "turn"]);
  return JSON.parse(args[4]!) as Record<string, unknown>;
};

describe("resumeAgent: a Codex worker", () => {
  it("with the wiring: the record of a terminal goes to the host with no terminal, on a new thread; its model goes to the runner", async () => {
    vi.stubEnv("AGENT_RUNTIMES", "claude,codex");
    vi.stubEnv("CODEX_EXECUTABLE", FAKE_CODEX);
    const { launched, firsts } = wiring();
    const { ctx, spawned, patches } = fakeCtx();
    const cx = rec({ id: "cx1", sessionId: "th-0123456789ab", runModel: "gpt-6.2-sol" });
    expect(await resumeAgent(cx, ctx, { prompt: "go on" })).toBe("cold");
    expect(spawned).toEqual([]);
    expect(patches[0]).toEqual(["cx1", { host: "headless", sessionId: null }]);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.command).toBe("node");
    expect(settings(launched[0]!.args)).toMatchObject({ bin: FAKE_CODEX, id: "cx1", model: "gpt-6.2-sol" });
    expect(settings(launched[0]!.args)).not.toHaveProperty("thread");
    expect(firsts).toEqual([["cx1", "go on"]]);
    // The idle patch after the start: no Claude model goes in the record.
    expect(patches.at(-1)![1]).toMatchObject({ status: "idle" });
    expect(patches.at(-1)![1]).not.toHaveProperty("runModel");
  });

  it("a worker on its own thread resumes it; no model in the record: the tool's default (no model in the settings)", async () => {
    vi.stubEnv("AGENT_RUNTIMES", "claude,codex");
    vi.stubEnv("CODEX_EXECUTABLE", FAKE_CODEX);
    const { launched } = wiring();
    const { ctx, spawned, patches } = fakeCtx();
    const cx = rec({ id: "cx2", host: "headless", sessionId: "th-0123456789ab" });
    expect(await resumeAgent(cx, ctx)).toBe("resumed");
    expect(spawned).toEqual([]);
    expect(patches.some(([, p]) => "host" in p)).toBe(false);
    const s = settings(launched[0]!.args);
    expect(s).toMatchObject({ id: "cx2", thread: "th-0123456789ab" });
    expect(s).not.toHaveProperty("model");
  });

  it("the wiring refuses it (a lead, Codex off, a terminal asked, the workers' switch off): the reason, no start, no patch", async () => {
    vi.stubEnv("CODEX_EXECUTABLE", FAKE_CODEX);
    const cases: Array<[string, Partial<AgentRecord>, string, boolean]> = [
      ["claude,codex", { kind: "lead", area: "a" }, WHY_TERMINAL.codexKind, true],
      ["claude", {}, WHY_TERMINAL.codexOff, true],
      ["claude,codex", { terminal: true }, WHY_TERMINAL.codexTerminal, true],
      ["claude,codex", {}, WHY_TERMINAL.codexWorkersOff, false],
    ];
    for (const [runtimes, over, why, workers] of cases) {
      vi.stubEnv("AGENT_RUNTIMES", runtimes);
      const { launched } = wiring(workers);
      const { ctx, spawned, patches } = fakeCtx();
      await expect(resumeAgent(rec({ id: "cx3", ...over }), ctx)).rejects.toThrow(why);
      expect([spawned, patches, launched]).toEqual([[], [], []]);
      endHeadless();
      rmSync(tmp!, { recursive: true, force: true });
      tmp = null;
    }
  });

  it("with no wiring: the reason of the switch, never a terminal", async () => {
    vi.stubEnv("AGENT_RUNTIMES", "claude,codex");
    const { ctx, spawned, patches } = fakeCtx();
    await expect(resumeAgent(rec({ id: "cx4", host: "headless" }), ctx, { prompt: "x" })).rejects.toThrow(WHY_TERMINAL.codexWorkersOff);
    expect([spawned, patches]).toEqual([[], []]);
  });
});
