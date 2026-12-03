// server/agents/launch.test.ts — the launch of an agent through its host (launch.ts): the verb, the
// command and the args, for a terminal and for a message stream, with and without its own clone,
// with the one sign-in not active and active.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARG_STRLEN_MAX, EFFORT_RE, helperLaunchOf, MODEL_RE, STREAM_FLAGS, STREAM_MIN_CLAUDE, TEXT_MAX, TOOLS_RE, UUID_RE, streamClaudeOld, streamClaudeVersion,
  type HelperLaunch, type LaunchHost,
} from "./launch.js";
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
// A session id of the helper's UUID_RE (small hex letters only).
const SID = "0b1c2d3e-1111-4222-8333-123456789abc";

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
    const args = buildClaudeArgs({ model: "opus" }, { prompt: "hi there" });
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
    const args = buildClaudeArgs({ model: "opus", systemPrompt: "-the rules" }, { resume: SID, prompt: "hi there" });
    expect(args.slice(-2)).toEqual(["--", "hi there"]);
    expect(helperLaunchOf(rec(), "terminal", BIN, [...args])).toEqual({ verb: "spawn-claude", clone: null, args });
    const sargs = buildClaudeArgs({ model: "opus", systemPrompt: "-the rules" }, { resume: SID });
    expect(helperLaunchOf(rec(), "stream", BIN, [...sargs])).toEqual({ verb: "hspawn-claude", clone: null, args: sargs });
  });

  it("active: a chief agent keeps --setting-sources user on both hosts", () => {
    active();
    const opts = { promptSnapshotOff: true, projectSourcesOff: true, settingsPath: "/h/s.json", resume: SID };
    for (const host of HOSTS) {
      const args = buildClaudeArgs({ model: "opus", systemPrompt: "the lead" }, host === "terminal" ? { ...opts, prompt: "go on" } : opts);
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
      // --settings takes its value in the next word: with no next word, it throws.
      expect(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", "--settings"])).toThrow(new Error("not a flag of the Claude verbs: --settings"));
      expect(() => helperLaunchOf(rec(), host, BIN, ["--model"])).toThrow(new Error("not a flag of the Claude verbs: --model"));
      // --resume with no "=" throws too (its two-word form is refused, with or without a value).
      expect(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", "--resume"])).toThrow("not a flag of the Claude verbs: --resume");
    }
  });

  it("active: the terminal takes \"--\" and one prompt as the last two words; --disallowedTools throws", () => {
    active();
    const ok = ["--model", "opus", "--append-system-prompt=-starts with a dash", `--resume=${SID}`, "--", "the task"];
    expect(helperLaunchOf(rec(), "terminal", BIN, ok)).toEqual({ verb: "spawn-claude", clone: null, args: ok });
    // With no prompt there is no "--".
    expect(helperLaunchOf(rec(), "terminal", BIN, ["--model", "opus"])).toEqual({ verb: "spawn-claude", clone: null, args: ["--model", "opus"] });
    expect(() => helperLaunchOf(rec(), "terminal", BIN, ["--disallowedTools", "Task"])).toThrow(new Error("not a flag of the Claude verbs: --disallowedTools"));
  });

  it("active: \"--\" that is not the second-last word throws as --", () => {
    active();
    for (const bad of [["--"], ["--", "the task", "--model", "opus"], ["--", "the task", "more words"], ["--model", "opus", "--"]]) {
      expect(thrown(() => helperLaunchOf(rec(), "terminal", BIN, bad)).message, bad.join(" ")).toBe("not a flag of the Claude verbs: --");
    }
  });

  it("active: a prompt with no \"--\" before it throws as <prompt>, with no prompt text", () => {
    active();
    for (const bad of [["the secret task"], ["--model", "opus", "the secret task"], ["the secret task", "--model", "opus"], ["one secret", "two secret"], [""]]) {
      const e = thrown(() => helperLaunchOf(rec(), "terminal", BIN, bad));
      expect(e.message, bad.join(" ")).toBe("not a flag of the Claude verbs: <prompt>");
      expect(e.message).not.toContain("secret");
    }
  });

  it("active: a prompt of a form that claudePromptProblem refuses throws as <prompt>, with no prompt text", () => {
    active();
    for (const p of ["doctor", "secretword", "  login  ", "cc://secret", "https://secret.example", "-fix the secret bug", "--model secret"]) {
      const e = thrown(() => helperLaunchOf(rec(), "terminal", BIN, ["--model", "opus", "--", p]));
      expect(e.message, JSON.stringify(p)).toBe("not a flag of the Claude verbs: <prompt>");
      expect(e.message).not.toContain("secret");
    }
    // Two words, or one word with a capital letter or a dot, are a prompt.
    for (const p of ["fix the bug", "Doctor", "notes.md", "line one\nline two"]) {
      expect(() => helperLaunchOf(rec(), "terminal", BIN, ["--", p]), JSON.stringify(p)).not.toThrow();
    }
  });

  it("active: an empty prompt, a prompt of white space only and a prompt that fails the text rule throw as <prompt>", () => {
    active();
    // No prompt after "--" (the console puts no "--" for it), and the text rule of the helper's
    // text_ok: a control character other than LF and TAB, or more than 131071 bytes in UTF-8.
    for (const p of ["", "   ", " \t\n ", "a\u0001secret", "two secret\rwords", "two \x1b[31msecret words", "two secret\x7fwords", "é".repeat(65536)]) {
      const e = thrown(() => helperLaunchOf(rec(), "terminal", BIN, ["--model", "opus", "--", p]));
      expect(e.message, JSON.stringify(p.slice(0, 20))).toBe("not a flag of the Claude verbs: <prompt>");
      expect(e.message).not.toContain("secret");
    }
    // "é" is 2 bytes: 65535 of them and one "a" are 131071 bytes, the most. A C1 character (U+0085)
    // and TAB are text.
    expect(Buffer.byteLength("é".repeat(65536))).toBe(131072);
    for (const p of [`${"é".repeat(65535)}a`, "two\u0085words", "two\twords"]) {
      expect(() => helperLaunchOf(rec(), "terminal", BIN, ["--", p]), JSON.stringify(p.slice(0, 20))).not.toThrow();
    }
  });

  it("active: \"--\" or a prompt on the stream throws", () => {
    active();
    expect(thrown(() => helperLaunchOf(rec(), "stream", BIN, ["--model", "opus", "--", "the secret task"])).message).toBe("not a flag of the Claude verbs: --");
    const e = thrown(() => helperLaunchOf(rec(), "stream", BIN, ["--model", "opus", "the secret task"]));
    expect(e.message).toBe("not a flag of the Claude verbs: <prompt>");
    expect(e.message).not.toContain("secret");
    expect(() => helperLaunchOf(rec(), "stream", BIN, ["--disallowedTools", "Task,Bash"])).not.toThrow();
  });

  it("active: the two-word --resume and --append-system-prompt throw; the message has no value", () => {
    active();
    for (const host of HOSTS) {
      const r = thrown(() => helperLaunchOf(rec(), host, BIN, ["--model", "opus", "--resume", SID]));
      expect(r.message).toBe("not a flag of the Claude verbs: --resume");
      expect(r.message).not.toContain(SID);
      const a = thrown(() => helperLaunchOf(rec(), host, BIN, ["--append-system-prompt", "the secret rules"]));
      expect(a.message).toBe("not a flag of the Claude verbs: --append-system-prompt");
      expect(a.message).not.toContain("secret");
      // The other flags take no "=" form.
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["--model=opus"])).message).toBe("not a flag of the Claude verbs: --model=");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions=1"])).message).toBe("not a flag of the Claude verbs: --dangerously-skip-permissions=");
    }
  });

  it("active: --resume=<id> takes only a UUID of small hex letters; the message has no id", () => {
    active();
    for (const host of HOSTS) {
      expect(() => helperLaunchOf(rec(), host, BIN, [`--resume=${SID}`])).not.toThrow();
      for (const id of ["", "s1", "0b1c2d3e-aaaa", SID.toUpperCase(), `${SID}0`, SID.replace(/-/g, ""), "-cd000000", `${SID};rm-x`, `${SID}\n`]) {
        const e = thrown(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", `--resume=${id}`]));
        expect(e.message, `${host} ${JSON.stringify(id)}`).toBe("not a flag of the Claude verbs: --resume=");
      }
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, [`--resume=${SID}`, `--resume=${SID}`])).message).toBe("not a flag of the Claude verbs: --resume=");
      // Each flag at most once, by its name up to "=": a second joined word throws.
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["--append-system-prompt=a", "--append-system-prompt=b"])).message).toBe("not a flag of the Claude verbs: --append-system-prompt=");
    }
  });

  it("active: the value rules of the helper (model, effort, settings, tools, text)", () => {
    active();
    for (const host of HOSTS) {
      for (const [args, name] of [
        [["--model", "Opus"], "--model"], [["--model", "opus[1m]"], "--model"], [["--effort", "x1"], "--effort"],
        [["--settings", "s.json"], "--settings"], [["--settings", "/s\n.json"], "--settings"],
        [["--append-system-prompt=a\u0007b"], "--append-system-prompt="], [["--append-system-prompt=a\rb"], "--append-system-prompt="],
        [[`--append-system-prompt=${"a".repeat(131072)}`], "--append-system-prompt="], [[`--append-system-prompt=${"é".repeat(65536)}`], "--append-system-prompt="],
      ] as [string[], string][]) {
        expect(thrown(() => helperLaunchOf(rec(), host, BIN, args)).message, `${host} ${name}`).toBe(`not a flag of the Claude verbs: ${name}`);
      }
      // LF and TAB are text. The joined word is one argv word: "--append-system-prompt=" (23 bytes)
      // and its text are at most 131071 bytes, so the longest text is 131048 bytes.
      expect(() => helperLaunchOf(rec(), host, BIN, ["--append-system-prompt=line one\n\tline two"])).not.toThrow();
      expect(() => helperLaunchOf(rec(), host, BIN, [`--append-system-prompt=${"a".repeat(131048)}`])).not.toThrow();
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, [`--append-system-prompt=${"a".repeat(131049)}`])).message).toBe("not a flag of the Claude verbs: --append-system-prompt=");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, [`--append-system-prompt=${"é".repeat(65524)}a`])).message).toBe("not a flag of the Claude verbs: --append-system-prompt=");
      expect(() => helperLaunchOf(rec(), host, BIN, [`--append-system-prompt=${"é".repeat(65524)}`])).not.toThrow();
    }
    expect(thrown(() => helperLaunchOf(rec(), "stream", BIN, ["--disallowedTools", "Task,"])).message).toBe("not a flag of the Claude verbs: --disallowedTools");
  });

  it("active: a lead with no terminal gets hspawn-claude with LEAD_STREAM_FLAGS as given (the stream takes --disallowedTools once)", () => {
    active();
    const args = [...buildClaudeArgs({ model: "opus", systemPrompt: "the lead" }, { settingsPath: "/h/s.json", resume: SID, projectSourcesOff: true }), ...LEAD_STREAM_FLAGS];
    expect(helperLaunchOf(rec({ id: "lead-app", kind: "lead" }), "stream", BIN, [...args])).toEqual({ verb: "hspawn-claude", clone: null, args });
    expect(() => helperLaunchOf(rec({ id: "lead-app", kind: "lead" }), "stream", BIN, [...args, ...LEAD_STREAM_FLAGS])).toThrow(new Error("not a flag of the Claude verbs: --disallowedTools"));
  });
});

describe("helperLaunchOf: active, the words of a refusal", () => {
  it("active: a value that starts with \"-\" throws (not the text of --append-system-prompt=); the message names the flag", () => {
    active();
    for (const host of HOSTS) {
      for (const v of ["--bare", "-x", "--mcp-config=/tmp/x.json", "-"]) {
        for (const flag of ["--model", "--effort", "--settings"]) {
          const e = thrown(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", flag, v]));
          expect(e.message, `${host} ${flag} ${v}`).toBe(`not a flag of the Claude verbs: ${flag}`);
          expect(e.message).not.toContain("bare");
          expect(e.message).not.toContain("mcp");
        }
        // --resume takes its value only in its joined word (--resume=<id>).
        const r = thrown(() => helperLaunchOf(rec(), host, BIN, ["--dangerously-skip-permissions", `--resume=${v}`]));
        expect(r.message, `${host} --resume=${v}`).toBe("not a flag of the Claude verbs: --resume=");
        expect(r.message).not.toContain("bare");
        expect(r.message).not.toContain("mcp");
      }
      const sys = ["--append-system-prompt=--starts with two dashes", "--model", "opus"];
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
        if (host === "terminal") {
          const d = thrown(() => helperLaunchOf(rec(), host, BIN, ["--model", "opus", "--", p]));
          expect(d.message, `${host} -- ${p}`).toBe("not a flag of the Claude verbs: <prompt>");
          expect(d.message).not.toContain("secret");
        }
      }
      // A flag-shaped word keeps its name (up to its "="), never its value.
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["--mcp-config=/tmp/secret.json"])).message).toBe("not a flag of the Claude verbs: --mcp-config=");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["--task=the secret text"])).message).toBe("not a flag of the Claude verbs: --task=");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, ["-p"])).message).toBe("not a flag of the Claude verbs: -p");
      expect(thrown(() => helperLaunchOf(rec(), host, BIN, [`--${"a".repeat(80)}`])).message).toBe("not a flag of the Claude verbs: <prompt>");
    }
  });
});

// The rules of the pre-check and of the helper's claude_args are one set: the same strings
// (claude-commands.test.ts reads the helper in the same way).
const HELPER = join(import.meta.dirname, "..", "..", "deploy", "choibot-agent-exec");
const helperText = (): string => readFileSync(HELPER, "utf8");
// The value of `readonly <name>=<value>` (in single quotes or not) in the helper.
function helperValue(name: string): string {
  const m = new RegExp(`^readonly ${name}=(?:'([^'\\n]+)'|(\\S+))$`, "m").exec(helperText());
  if (!m) throw new Error(`no ${name} in the helper`);
  return m[1] ?? m[2];
}
// The regex of a value in claude_args: `[[ $# -ge 2 && $2 =~ <regex> ]] || die "$verb: <what> refused"`.
function helperArgRe(what: string): string {
  const all = [...helperText().matchAll(/\[\[ \$# -ge 2 && \$2 =~ (\S+) \]\] \|\| die "\$verb: ([a-z ]+) refused"/g)];
  const m = all.filter((x) => x[2] === what);
  if (m.length !== 1) throw new Error(`${m.length} checks of ${what} in the helper's claude_args`);
  return m[0][1];
}

describe("helperLaunchOf: the same rules as the helper (deploy/choibot-agent-exec)", () => {
  it("UUID_RE, the model, effort and tool names, TEXT_MAX and ARG_STRLEN_MAX equal the helper's", () => {
    expect(UUID_RE.source).toBe(helperValue("UUID_RE"));
    expect(MODEL_RE.source).toBe(helperArgRe("model name"));
    expect(EFFORT_RE.source).toBe(helperArgRe("effort"));
    expect(TOOLS_RE.source).toBe(helperArgRe("tool names"));
    expect(TEXT_MAX).toBe(Number(helperValue("TEXT_MAX")));
    expect(ARG_STRLEN_MAX).toBe(Number(helperValue("ARG_STRLEN_MAX")));
    // No flag of the regexes changes the match (the helper's ERE has none).
    for (const re of [UUID_RE, MODEL_RE, EFFORT_RE, TOOLS_RE]) expect(re.flags).toBe("");
    // The values as the review read them, so a change of both shows here too.
    expect([UUID_RE.source, MODEL_RE.source, EFFORT_RE.source, TOOLS_RE.source, TEXT_MAX, ARG_STRLEN_MAX]).toEqual([
      "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "^[a-z][a-z0-9.-]{0,63}$", "^[a-z]{1,16}$",
      "^[A-Za-z]+(,[A-Za-z]+)*$", 131071, 131071,
    ]);
    // The helper counts bytes and its [[:cntrl:]] is ASCII only: LC_ALL=C at its top level.
    expect(helperText()).toMatch(/^export LC_ALL=C$/m);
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

// The floor of the stream path: the one Claude version it was measured with. A fake binary in a
// temp folder answers --version (never a real claude).
describe("the version floor of the stream path", () => {
  it("is 2.1.332; below it is old; at it, later, or not known (null) is not", () => {
    expect(STREAM_MIN_CLAUDE).toBe("2.1.332");
    for (const v of ["2.1.331", "2.0.999", "1.9.400"]) expect(streamClaudeOld(v), v).toBe(true);
    for (const v of ["2.1.332", "2.1.400", "2.2.0", "10.0.0", null]) expect(streamClaudeOld(v), String(v)).toBe(false);
  });
  it("reads the --version of the binary that the launch gives (CLAUDE_CODE_EXECUTABLE): the first x.y.z, else null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stream-version-"));
    try {
      const fake = (name: string, body: string) => {
        const f = join(dir, name);
        writeFileSync(f, `#!/bin/sh\n${body}\n`);
        chmodSync(f, 0o755);
        return f;
      };
      expect(await streamClaudeVersion({ CLAUDE_CODE_EXECUTABLE: fake("old", 'echo "2.1.331 (Claude Code)"'), PATH: "/usr/bin:/bin" })).toBe("2.1.331");
      expect(await streamClaudeVersion({ CLAUDE_CODE_EXECUTABLE: fake("fails", "exit 1"), PATH: "/usr/bin:/bin" })).toBeNull();
      expect(await streamClaudeVersion({ CLAUDE_CODE_EXECUTABLE: fake("none", "echo no version"), PATH: "/usr/bin:/bin" })).toBeNull();
      expect(await streamClaudeVersion({ CLAUDE_CODE_EXECUTABLE: join(dir, "missing"), PATH: "/usr/bin:/bin" })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
