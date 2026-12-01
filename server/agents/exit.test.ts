// server/agents/exit.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventHub, type ConsoleEvent } from "../events.js";
import type { AgentRecord } from "./store.js";
import { agentExitHandler, type AgentExitHandler } from "./exit.js";

// The id the fake service manager owns; every other id is an agent.
const SVC = "svc:db";

describe("agentExitHandler", () => {
  let patches: Array<{ id: string; fields: Partial<AgentRecord> }>;
  let events: ConsoleEvent[];
  let serviceExits: Array<[string, number, boolean]>;
  let relaunching: Set<string>;
  let quiet: Set<string>;
  let refused: Set<string>;
  let onExit: (id: string, code: number, killed: boolean) => void;

  beforeEach(() => {
    patches = [];
    events = [];
    serviceExits = [];
    relaunching = new Set();
    quiet = new Set();
    refused = new Set();
    const hub = new EventHub();
    hub.subscribe((e) => { events.push(e); });
    onExit = agentExitHandler({
      services: () => ({
        handleExit: (id, code, killed) => { serviceExits.push([id, code, killed]); return id === SVC; },
      }),
      store: { patch: async (id, fields) => { patches.push({ id, fields }); } },
      hub,
      relaunching,
      quiet,
      refused,
    });
  });

  it("a refused exit (strong protection stopped a role agent): the record is error, the event says quiet, the id leaves the set", () => {
    refused.add("r");
    onExit("r", 0, true);
    expect(patches).toEqual([{ id: "r", fields: { status: "error" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: "r", status: "error", quiet: true }]);
    expect(refused.has("r")).toBe(false);
    // The next exit of that id is a usual one.
    onExit("r", 0, true);
    expect(events.at(-1)).toEqual({ type: "agent-status", agentId: "r", status: "done" });
  });

  it("a quiet exit (a sign-out ended it): the record is done, the event says quiet, the id leaves the set", () => {
    quiet.add("q");
    onExit("q", 0, true);
    expect(patches).toEqual([{ id: "q", fields: { status: "done" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: "q", status: "done", quiet: true }]);
    expect(quiet.has("q")).toBe(false);
    // The next exit of that id is a usual one.
    onExit("q", 0, true);
    expect(events.at(-1)).toEqual({ type: "agent-status", agentId: "q", status: "done" });
  });

  it("marks a killed agent done and emits the status event", () => {
    onExit("a", 1, true);
    expect(patches).toEqual([{ id: "a", fields: { status: "done" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: "a", status: "done" }]);
  });

  it("marks an agent that exited with code 0 done", () => {
    onExit("a", 0, false);
    expect(patches).toEqual([{ id: "a", fields: { status: "done" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: "a", status: "done" }]);
  });

  it("catches a rejected patch: the event is still emitted and no rejection escapes", async () => {
    // An unhandled rejection becomes an uncaughtException, and index.ts exits.
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hub = new EventHub();
      hub.subscribe((e) => { events.push(e); });
      const failing = agentExitHandler({
        services: () => ({ handleExit: () => false }),
        store: { patch: async () => { throw new Error("disk full"); } },
        hub,
        relaunching,
      });
      failing("a", 1, false);
      expect(events).toEqual([{ type: "agent-status", agentId: "a", status: "error" }]);
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
      expect(warn).toHaveBeenCalledWith("[exit] a patch failed:", "disk full");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });

  it("marks an agent that exited with a non-zero code error", () => {
    onExit("a", 137, false);
    expect(patches).toEqual([{ id: "a", fields: { status: "error" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: "a", status: "error" }]);
  });

  it("skips the patch and the event for an id in relaunching", () => {
    relaunching.add("a");
    onExit("a", 0, true);
    onExit("a", 1, false);
    expect(patches).toEqual([]);
    expect(events).toEqual([]);
  });

  it("only reads relaunching: other ids are still marked, the set is unchanged", () => {
    relaunching.add("a");
    onExit("b", 0, true);
    expect(patches).toEqual([{ id: "b", fields: { status: "done" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: "b", status: "done" }]);
    expect([...relaunching]).toEqual(["a"]);
  });

  it("leaves a service exit to the service manager", () => {
    onExit(SVC, 1, false);
    expect(serviceExits).toEqual([[SVC, 1, false]]);
    expect(patches).toEqual([]);
    expect(events).toEqual([]);
  });

  it("asks the service manager before reading relaunching", () => {
    relaunching.add("a");
    onExit("a", 0, true);
    expect(serviceExits).toEqual([["a", 0, true]]);
  });

  it("reads the managers through the getters at exit time, not at build time", () => {
    // index.ts assigns `services` after `new TerminalManager`.
    let services: { handleExit(id: string, code: number, killed: boolean): boolean } | undefined;
    const late = agentExitHandler({
      services: () => services!,
      store: { patch: async (id, fields) => { patches.push({ id, fields }); } },
      hub: new EventHub(),
      relaunching,
    });
    services = { handleExit: (id) => id === SVC };
    late(SVC, 1, false);
    expect(patches).toEqual([]);
  });
});

// One sign-in (piece S): a Claude agent whose launch finds no sign-in token ends with code 78. That
// is a quiet hold (the agent waits for the sign-in), never an error. The terminal host and the
// stream host both reach this one rule.
describe("agentExitHandler: exit 78 of the one sign-in", () => {
  const SELF = process.getuid?.() ?? 1000;
  const ON = {
    CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: String(SELF + 1),
    CHIEF_PERSISTENT_UID: String(SELF + 2), AGENT_CLAUDE_CONFIG_DIR: "/home/agent/.claude", AGENT_CHIEF_CLAUDE_CONFIG_DIR: "/home/chief/.claude",
    AGENT_CHIEF_DTACH_DIR: "/run/dtach-chief", AGENT_DTACH_DIR: "/run/dtach",
  };
  const WORKER = "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e";
  const CODEX = "1c0d6b5f-8a2e-4d3b-8f4c-2e3d4c5b6a7f";
  const HOLD = { status: "done", waitsLogin: { until: null, prompt: "", signin: true } };

  let patches: Array<{ id: string; fields: Partial<AgentRecord> }>;
  let events: ConsoleEvent[];
  let holds: string[];
  let active: boolean;
  let quiet: Set<string>;
  let relaunching: Set<string>;
  let onExit: AgentExitHandler;

  beforeEach(() => {
    for (const [k, v] of Object.entries(ON)) vi.stubEnv(k, v);
    patches = [];
    events = [];
    holds = [];
    active = true;
    quiet = new Set();
    relaunching = new Set();
    const hub = new EventHub();
    hub.subscribe((e) => { events.push(e); });
    onExit = agentExitHandler({
      services: () => ({ handleExit: () => false }),
      store: { patch: async (id, fields) => { patches.push({ id, fields }); } },
      hub,
      relaunching,
      quiet,
      noSignIn: { active: () => active, claude: (id) => id !== CODEX, onHold: (id) => { holds.push(id); } },
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("exit: 78 while active holds a worker quietly", () => {
    onExit(WORKER, 78, false);
    expect(patches).toEqual([{ id: WORKER, fields: HOLD }]);
    expect(patches[0].fields.waitsLogin?.signin).toBe(true);
    expect(patches[0].fields.status).not.toBe("error");
    expect(events).toEqual([{ type: "agent-status", agentId: WORKER, status: "done", quiet: true }]);
    expect(holds).toEqual([WORKER]);
  });

  it("exit: 78 of a lead while active is done and quiet, with no worker wait (ChiefWait holds it)", () => {
    onExit("lead-app", 78, false);
    expect(patches).toEqual([{ id: "lead-app", fields: { status: "done" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: "lead-app", status: "done", quiet: true }]);
    expect(holds).toEqual(["lead-app"]);
  });

  it("exit: 78 while not active is today's error", () => {
    active = false;
    onExit(WORKER, 78, false);
    expect(patches).toEqual([{ id: WORKER, fields: { status: "error" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: WORKER, status: "error" }]);
    expect(holds).toEqual([]);
  });

  it("exit: 78 of a codex agent is today's error", () => {
    onExit(CODEX, 78, false);
    expect(patches).toEqual([{ id: CODEX, fields: { status: "error" } }]);
    expect(events).toEqual([{ type: "agent-status", agentId: CODEX, status: "error" }]);
    expect(holds).toEqual([]);
  });

  it("another code while active is today's rule", () => {
    onExit(WORKER, 1, false);
    onExit(WORKER, 0, false);
    expect(patches.map((p) => p.fields)).toEqual([{ status: "error" }, { status: "done" }]);
    expect(holds).toEqual([]);
  });

  it("exit: a terminal exit and a stream exit reach the same rule", () => {
    // TerminalManager register → onExit(id, exitCode, killed).
    const terminal = (id: string, code: number, killed: boolean) => onExit(id, code, killed);
    // The stream host (headless/wiring.ts onExit): no code is -1, else the code.
    const stream = (id: string, code: number | null, killed: boolean) => onExit(id, code ?? -1, killed);
    terminal(WORKER, 78, false);
    stream(CODEX.replace("1c0d", "2d1e"), 78, false);
    expect(patches[1].fields).toEqual(patches[0].fields);
    expect(patches[0].fields).toEqual(HOLD);
    expect(events.map((e) => ({ ...e, agentId: "x" }))).toEqual([
      { type: "agent-status", agentId: "x", status: "done", quiet: true },
      { type: "agent-status", agentId: "x", status: "done", quiet: true },
    ]);
    expect(holds).toHaveLength(2);
  });

  it("exit: a killed exit with 78 is a stop, not a hold", () => {
    onExit(WORKER, 78, true);
    onExit("lead-app", 78, true);
    expect(patches).toEqual([{ id: WORKER, fields: { status: "done" } }, { id: "lead-app", fields: { status: "done" } }]);
    expect(events).toEqual([
      { type: "agent-status", agentId: WORKER, status: "done" },
      { type: "agent-status", agentId: "lead-app", status: "done" },
    ]);
    expect(holds).toEqual([]);
  });

  it("a relaunch kill and a quiet exit keep their own rule, also with code 78", () => {
    relaunching.add("lead-app");
    onExit("lead-app", 78, true);
    quiet.add(WORKER);
    onExit(WORKER, 78, true);
    expect(patches).toEqual([{ id: WORKER, fields: { status: "done" } }]);
    expect(holds).toEqual([]);
  });

  // The 78 at moment (a) of a headless start (headless/wiring.ts launch gives "no-sign-in"): the
  // caller holds it after its own steps, with the task of that start.
  it("held(): the hold with the task of the start for a worker, done only for a lead; quiet, onHold; also for an id in relaunching", () => {
    relaunching.add(WORKER);
    relaunching.add("lead-app");
    onExit.held(WORKER, "Fix bug #12");
    onExit.held("lead-app", "the lead's task");
    expect(patches).toEqual([
      { id: WORKER, fields: { status: "done", waitsLogin: { until: null, prompt: "Fix bug #12", signin: true } } },
      { id: "lead-app", fields: { status: "done" } },
    ]);
    expect(events).toEqual([
      { type: "agent-status", agentId: WORKER, status: "done", quiet: true },
      { type: "agent-status", agentId: "lead-app", status: "done", quiet: true },
    ]);
    expect(holds).toEqual([WORKER, "lead-app"]);
    // The set is only read.
    expect([...relaunching]).toEqual([WORKER, "lead-app"]);
  });

  it("held() with no task: the same hold as an exit 78", () => {
    onExit.held(WORKER, "");
    onExit(WORKER, 78, false);
    expect(patches).toEqual([{ id: WORKER, fields: HOLD }, { id: WORKER, fields: HOLD }]);
  });

  it("a dep that throws never breaks the exit: today's rule, one warn line", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hub = new EventHub();
      hub.subscribe((e) => { events.push(e); });
      const broken = agentExitHandler({
        services: () => ({ handleExit: () => false }),
        store: { patch: async (id, fields) => { patches.push({ id, fields }); } },
        hub,
        relaunching,
        noSignIn: { active: () => true, claude: () => { throw new Error("no record"); }, onHold: () => {} },
      });
      expect(() => broken(WORKER, 78, false)).not.toThrow();
      expect(patches).toEqual([{ id: WORKER, fields: { status: "error" } }]);
      expect(warn).toHaveBeenCalledWith(`[exit] ${WORKER} exit 78 check failed:`, "no record");

      // A throwing onHold: the hold is in place, and the exit goes on.
      patches = [];
      const holdThrows = agentExitHandler({
        services: () => ({ handleExit: () => false }),
        store: { patch: async (id, fields) => { patches.push({ id, fields }); } },
        hub,
        relaunching,
        noSignIn: { active: () => true, claude: () => true, onHold: () => { throw new Error("boom"); } },
      });
      expect(() => holdThrows(WORKER, 78, false)).not.toThrow();
      expect(patches).toEqual([{ id: WORKER, fields: HOLD }]);
      expect(warn).toHaveBeenCalledWith(`[exit] ${WORKER} hold failed:`, "boom");
    } finally {
      warn.mockRestore();
    }
  });

  it("exit 78 of an id that is not known yet: the hold or today's exit after one read; a failed read is today's", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hub = new EventHub();
      hub.subscribe((e) => { events.push(e); });
      let answer: (v: boolean) => void = () => {};
      const later = agentExitHandler({
        services: () => ({ handleExit: () => false }),
        store: { patch: async (id, fields) => { patches.push({ id, fields }); } },
        hub,
        relaunching,
        noSignIn: {
          active: () => true,
          claude: (id) => (id === CODEX ? Promise.reject(new Error("no read")) : new Promise<boolean>((done) => { answer = done; })),
          onHold: (id) => { holds.push(id); },
        },
      });
      later(WORKER, 78, false);
      // Nothing yet: the exit waits for the read.
      expect([patches, events, holds]).toEqual([[], [], []]);
      answer(true);
      await new Promise((r) => setTimeout(r, 5));
      expect(patches).toEqual([{ id: WORKER, fields: HOLD }]);
      expect(events).toEqual([{ type: "agent-status", agentId: WORKER, status: "done", quiet: true }]);
      expect(holds).toEqual([WORKER]);
      later(CODEX, 78, false);
      await new Promise((r) => setTimeout(r, 5));
      expect(patches[1]).toEqual({ id: CODEX, fields: { status: "error" } });
      expect(warn).toHaveBeenCalledWith(`[exit] ${CODEX} exit 78 check failed:`, "no read");
      // Another code never waits for a read.
      later(WORKER, 1, false);
      expect(patches[2]).toEqual({ id: WORKER, fields: { status: "error" } });
    } finally {
      warn.mockRestore();
    }
  });

  it("a rejected patch of a hold is caught", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failing = agentExitHandler({
        services: () => ({ handleExit: () => false }),
        store: { patch: async () => { throw new Error("disk full"); } },
        hub: new EventHub(),
        relaunching,
        noSignIn: { active: () => true, claude: () => true, onHold: (id) => { holds.push(id); } },
      });
      failing(WORKER, 78, false);
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
      expect(holds).toEqual([WORKER]);
      expect(warn).toHaveBeenCalledWith(`[exit] ${WORKER} patch failed:`, "disk full");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });
});
