// server/agents/launch.test.ts — the launch of an agent through its host (launch.ts): the verb, the
// command and the args, for a terminal and for a message stream, with and without its own clone,
// with the one sign-in not active and active.
import { afterEach, describe, expect, it, vi } from "vitest";
import { helperLaunchOf, STREAM_FLAGS, type HelperLaunch, type LaunchHost } from "./launch.js";
import { setOneSignIn } from "./onesignin.js";
import { onboardedLaunch } from "./runtimes/claude-trust.js";
import { LEAD_STREAM_FLAGS, buildClaudeArgs, claudeRuntime } from "./runtimes/claude.js";
import type { AgentRecord } from "./store.js";

const BIN = "/opt/tools/bin/claude-bin";
const HOSTS: LaunchHost[] = ["terminal", "stream"];
const rec = (over: Partial<AgentRecord> = {}): AgentRecord =>
  ({ id: "a1", repo: "/ws/app", worktree: "/elsewhere", cwd: "/elsewhere", sessionId: null, hookToken: "t", status: "idle", createdAt: 1, ...over }) as AgentRecord;
const active = () => setOneSignIn({ available: true, active: true });
// AGENT_HOME_ROOT counts only on a hardened deployment (chief/homes.ts agentHomeRoot).
const hardened = () => {
  const env = {
    CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001",
    AGENT_CLAUDE_CONFIG_DIR: "/home/choibot-agent/.claude", AGENT_HOME_ROOT: "/srv/choibot/agent-homes",
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
};
const thrown = (f: () => unknown): Error => {
  try { f(); } catch (e) { return e as Error; }
  throw new Error("no throw");
};

const STRONG = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242", AGENT_HOME_ROOT: "/srv/homes-made-up" };
const ARGS = ["--model", "haiku", "--setting-sources", "user", "--settings", "/s.json"];

const record = (id: string, over: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "", worktree: "/w", cwd: "/w", branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${id}`, status: "running", createdAt: 1, ...over,
});

afterEach(() => {
  setOneSignIn({ available: false, active: false });
  vi.unstubAllEnvs();
});

describe("helperLaunchOf", () => {
  it("the stream flags are the form that host.ts reads", () => {
    expect(STREAM_FLAGS).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"]);
  });

  it("stream → hspawn, command = bin, args = STREAM_FLAGS + args as given (a --setting-sources user in args stays once)", () => {
    const l = helperLaunchOf(record("w1"), "stream", BIN, ARGS);
    expect(l).toEqual({ verb: "hspawn", command: BIN, args: [...STREAM_FLAGS, ...ARGS] });
    const args = (l as { args: string[] }).args;
    expect(args.filter((a) => a === "--setting-sources")).toHaveLength(1);
    // Args with no --setting-sources get none.
    expect(helperLaunchOf(record("w1"), "stream", BIN, ["--model", "haiku"])).toEqual({ verb: "hspawn", command: BIN, args: [...STREAM_FLAGS, "--model", "haiku"] });
    // The args of the caller are not changed.
    expect(ARGS).toEqual(["--model", "haiku", "--setting-sources", "user", "--settings", "/s.json"]);
  });

  it("stream with its own clone → hspawn through the clone launcher, the stream flags first", () => {
    for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
    const l = helperLaunchOf(record("w2", { clone: true }), "stream", BIN, ARGS);
    expect(l).toEqual({ verb: "hspawn", ...onboardedLaunch(BIN, [...STREAM_FLAGS, ...ARGS], "/srv/homes-made-up/clones/w2") });
  });

  it("terminal → spawn with today's onboarded launcher", () => {
    for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
    for (const rec of [record("w3"), record("w4", { clone: true })]) {
      const today = claudeRuntime.helperLaunch!(BIN, ARGS, rec);
      expect(helperLaunchOf(rec, "terminal", BIN, ARGS)).toEqual({ verb: "spawn", ...today });
    }
    expect(helperLaunchOf(record("w5"), "terminal", BIN, ARGS)).toEqual({ verb: "spawn", ...onboardedLaunch(BIN, ARGS, undefined) });
  });

  it("terminal of a lead, the Coordinator and the fleet master: the same launch as the runtime's, with the home; a stream: no home (-p shows no folder question)", () => {
    for (const [k, v] of Object.entries(STRONG)) vi.stubEnv(k, v);
    const lead = record("lead-shop", { kind: "lead", area: "shop" });
    for (const rec of [lead, record("coordinator", { kind: "coordinator" }), record("fleet-master", { kind: "fleet-master" })]) {
      expect(helperLaunchOf(rec, "terminal", BIN, ARGS)).toEqual({ verb: "spawn", ...claudeRuntime.helperLaunch!(BIN, ARGS, rec) });
      expect(helperLaunchOf(rec, "stream", BIN, ARGS)).toEqual({ verb: "hspawn", command: BIN, args: [...STREAM_FLAGS, ...ARGS] });
    }
    expect(helperLaunchOf(lead, "terminal", BIN, ARGS)).toEqual({ verb: "spawn", ...onboardedLaunch(BIN, ARGS, undefined, "/srv/homes-made-up/leads/shop/agent") });
  });

  it("never a -claude verb while the one sign-in is not active", () => {
    for (const host of ["terminal", "stream"] as const) {
      for (const rec of [record("w6"), record("w7", { clone: true }), record("lead-shop", { kind: "lead" })]) {
        expect(["spawn", "hspawn"]).toContain(helperLaunchOf(rec, host, BIN, ARGS).verb);
      }
    }
  });
});

describe("helperLaunchOf: not active", () => {
  it("not active: the terminal gets today's launcher", () => {
    const args = buildClaudeArgs({ model: "opus" }, { prompt: "hi" });
    for (const available of [false, true]) {
      setOneSignIn({ available, active: false });
      expect(helperLaunchOf(rec(), "terminal", BIN, args)).toEqual({ verb: "spawn", ...onboardedLaunch(BIN, args) });
    }
  });

  it("not active: a clone record's launcher names its clone, as today", () => {
    hardened();
    const args = buildClaudeArgs({ model: "opus" }, {});
    expect(helperLaunchOf(rec({ clone: true }), "terminal", BIN, args))
      .toEqual({ verb: "spawn", ...onboardedLaunch(BIN, args, "/srv/choibot/agent-homes/clones/a1") });
  });
});

describe("helperLaunchOf: active", () => {
  it("active: a worker gets spawn-claude with its args", () => {
    active();
    const args = buildClaudeArgs({ model: "opus" }, { resume: "s1", prompt: "hi" });
    expect(helperLaunchOf(rec(), "terminal", BIN, [...args])).toEqual({ verb: "spawn-claude", clone: null, args });
    const sargs = buildClaudeArgs({ model: "opus" }, { resume: "s1" });
    expect(helperLaunchOf(rec(), "stream", BIN, [...sargs])).toEqual({ verb: "hspawn-claude", clone: null, args: sargs });
  });

  it("active: a chief agent keeps --setting-sources user on both hosts", () => {
    active();
    const opts = { promptSnapshotOff: true, projectSourcesOff: true, settingsPath: "/h/s.json", resume: "0b1c2d3e-aaaa" };
    for (const host of HOSTS) {
      const args = buildClaudeArgs({ model: "opus", systemPrompt: "the lead" }, host === "terminal" ? { ...opts, prompt: "go" } : opts);
      const r = helperLaunchOf(rec({ id: "lead-app", kind: "lead" }), host, BIN, args);
      expect(r.args).toEqual(args);
      const i = r.args.indexOf("--setting-sources");
      expect(r.args.slice(i, i + 2)).toEqual(["--setting-sources", "user"]);
      expect(r.args).not.toContain("-p");
    }
  });

  it("active: the Claude verbs get no binary word", () => {
    active();
    const args = buildClaudeArgs({ model: "opus" }, {});
    for (const host of HOSTS) {
      const r: HelperLaunch = helperLaunchOf(rec(), host, BIN, args);
      expect(r).not.toHaveProperty("command");
      expect(JSON.stringify(r)).not.toContain(BIN);
    }
  });

  it("active: a clone record names its clone", () => {
    hardened();
    active();
    for (const host of HOSTS) {
      expect(helperLaunchOf(rec({ clone: true }), host, BIN, ["--model", "opus"]))
        .toEqual({ verb: host === "terminal" ? "spawn-claude" : "hspawn-claude", clone: "/srv/choibot/agent-homes/clones/a1", args: ["--model", "opus"] });
      expect(helperLaunchOf(rec({ kind: "lead" }), host, BIN, ["--model", "opus"])).toMatchObject({ clone: null });
    }
  });

  it("active: --bare throws", () => {
    active();
    for (const host of HOSTS) {
      expect(() => helperLaunchOf(rec(), host, BIN, ["--model", "opus", "--bare"])).toThrow(new Error("not a flag of the Claude verbs: --bare"));
    }
  });

  it("active: --mcp-config throws; the message has the flag name and not the value", () => {
    active();
    for (const host of HOSTS) {
      const e = thrown(() => helperLaunchOf(rec(), host, BIN, ["--mcp-config", "/secret/mcp.json"]));
      expect(e.message).toBe("not a flag of the Claude verbs: --mcp-config");
      const eq = thrown(() => helperLaunchOf(rec(), host, BIN, ["--mcp-config=/secret/mcp.json"]));
      expect(eq.message).toBe("not a flag of the Claude verbs: --mcp-config=");
      expect(eq.message).not.toContain("secret");
    }
  });

  it("active: --setting-sources project throws", () => {
    active();
    for (const host of HOSTS) {
      const e = thrown(() => helperLaunchOf(rec(), host, BIN, ["--setting-sources", "project"]));
      expect(e.message).toBe("not a flag of the Claude verbs: --setting-sources");
      expect(() => helperLaunchOf(rec(), host, BIN, ["--system-prompt-snapshot", "on"])).toThrow("not a flag of the Claude verbs: --system-prompt-snapshot");
    }
  });

  it("active: --model twice throws; a flag with no value throws", () => {
    active();
    for (const host of HOSTS) {
      const e = thrown(() => helperLaunchOf(rec(), host, BIN, ["--model", "opus", "--effort", "high", "--model", "sonnet"]));
      expect(e.message).toBe("not a flag of the Claude verbs: --model");
      expect(e.message).not.toContain("sonnet");
      expect(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", "--dangerously-skip-permissions"])).toThrow("not a flag of the Claude verbs: --dangerously-skip-permissions");
      expect(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", "--resume"])).toThrow("not a flag of the Claude verbs: --resume");
    }
  });

  it("active: a prompt on the stream throws; the message has no prompt text", () => {
    active();
    const e = thrown(() => helperLaunchOf(rec(), "stream", BIN, ["--model", "opus", "the secret task"]));
    expect(e.message).toBe("not a flag of the Claude verbs: <prompt>");
    expect(() => helperLaunchOf(rec(), "stream", BIN, ["--disallowedTools", "Task,Bash"])).not.toThrow();
  });

  it("active: the terminal takes one last prompt; a word after it throws; --disallowedTools throws", () => {
    active();
    const ok = ["--model", "opus", "--append-system-prompt", "-starts with a dash", "the task"];
    expect(helperLaunchOf(rec(), "terminal", BIN, ok)).toEqual({ verb: "spawn-claude", clone: null, args: ok });
    for (const bad of [["the task", "--model", "opus"], ["one", "two"]]) {
      const e = thrown(() => helperLaunchOf(rec(), "terminal", BIN, bad));
      expect(e.message).toBe("not a flag of the Claude verbs: <prompt>");
      expect(e.message).not.toContain("task");
    }
    expect(() => helperLaunchOf(rec(), "terminal", BIN, ["--disallowedTools", "Task"])).toThrow(new Error("not a flag of the Claude verbs: --disallowedTools"));
    expect(() => helperLaunchOf(rec(), "terminal", BIN, ["--", "x"])).toThrow(new Error("not a flag of the Claude verbs: --"));
    expect(() => helperLaunchOf(rec(), "terminal", BIN, [""])).toThrow(new Error("not a flag of the Claude verbs: <prompt>"));
  });

  it("active: a lead with no terminal gets hspawn-claude with LEAD_STREAM_FLAGS as given (the stream takes --disallowedTools once)", () => {
    active();
    const args = [...buildClaudeArgs({ model: "opus", systemPrompt: "the lead" }, { settingsPath: "/h/s.json", resume: "s1", projectSourcesOff: true }), ...LEAD_STREAM_FLAGS];
    expect(helperLaunchOf(rec({ id: "lead-app", kind: "lead" }), "stream", BIN, [...args])).toEqual({ verb: "hspawn-claude", clone: null, args });
    expect(() => helperLaunchOf(rec({ id: "lead-app", kind: "lead" }), "stream", BIN, [...args, ...LEAD_STREAM_FLAGS])).toThrow(new Error("not a flag of the Claude verbs: --disallowedTools"));
  });
});

describe("helperLaunchOf: active, the words of a refusal", () => {
  it("active: a value that starts with \"-\" throws (not --append-system-prompt); the message names the flag", () => {
    active();
    for (const host of HOSTS) {
      for (const flag of ["--model", "--effort", "--resume", "--settings"]) {
        for (const v of ["--bare", "-x", "--mcp-config=/tmp/x.json", "-"]) {
          const e = thrown(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", flag, v]));
          expect(e.message, `${host} ${flag} ${v}`).toBe(`not a flag of the Claude verbs: ${flag}`);
          expect(e.message).not.toContain("bare");
          expect(e.message).not.toContain("mcp");
        }
      }
      const sys = ["--append-system-prompt", "--starts with two dashes", "--model", "opus"];
      expect(helperLaunchOf(rec(), host, BIN, sys)).toEqual({ verb: host === "terminal" ? "spawn-claude" : "hspawn-claude", clone: null, args: sys });
    }
    const e = thrown(() => helperLaunchOf(rec(), "stream", BIN, ["--disallowedTools", "--bare"]));
    expect(e.message).toBe("not a flag of the Claude verbs: --disallowedTools");
    // Off: today's launcher, with no check (as on main).
    setOneSignIn({ available: false, active: false });
    for (const host of HOSTS) expect(() => helperLaunchOf(rec(), host, BIN, ["--model", "--bare"])).not.toThrow();
  });

  it("active: a prompt that starts with \"-\" throws as <prompt>, with no prompt text in the message", () => {
    active();
    for (const host of HOSTS) {
      for (const p of ["-fix the secret bug", "--- the secret notes", "-é secret", "-", "-x\nsecret"]) {
        const e = thrown(() => helperLaunchOf(rec(), host, BIN, ["--model", "opus", p]));
        expect(e.message, `${host} ${p}`).toBe("not a flag of the Claude verbs: <prompt>");
        expect(e.message).not.toContain("secret");
      }
      // A flag-shaped word keeps its name (up to its "="), never its value.
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["--mcp-config=/tmp/secret.json"])).message).toBe("not a flag of the Claude verbs: --mcp-config=");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["--task=the secret text"])).message).toBe("not a flag of the Claude verbs: --task=");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["-p"])).message).toBe("not a flag of the Claude verbs: -p");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, [`--${"a".repeat(80)}`])).message).toBe("not a flag of the Claude verbs: <prompt>");
    }
  });
});

describe("helperLaunchOf: other runtimes", () => {
  it("codex: always the plain verb", () => {
    const args = ["--dangerously-bypass-approvals-and-sandbox", "--bare", "a prompt"];
    for (const on of [false, true]) {
      setOneSignIn({ available: on, active: on });
      expect(helperLaunchOf(rec({ runtime: "codex" }), "terminal", "codex", args)).toEqual({ verb: "spawn", command: "codex", args });
      expect(helperLaunchOf(rec({ runtime: "codex" }), "stream", "codex", args)).toEqual({ verb: "hspawn", command: "codex", args });
    }
  });
});
