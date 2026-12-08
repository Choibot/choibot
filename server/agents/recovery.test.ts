import { claudeRuntime, LEAD_STREAM_FLAGS, NO_AGENTS_MD } from "./runtimes/claude.js";
import { setAgentHelper } from "../chief/hardened.js";
import { onboardedLaunch } from "./runtimes/claude-trust.js";
import type { HelperLaunch } from "./launch.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, appendFile, rm, lstat, symlink } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHARED_DOCS_PROMPT, agentPrompt, widgetsPrompt } from "./argv.js";
import { resolveWidgetsDataDir } from "../widgets/paths.js";
import {
  claudeTranscriptPath,
  ensureTranscriptAt,
  shouldResume,
  resumeAgent,
  masterPreset,
  reconcileAgents,
  switchAccount,
  moveLeadHost,
  noTerminalOffer,
  wantedHost,
  MOVE_IDLE_ERR,
  type RecoveryCtx,
} from "./recovery.js";
import { SessionStore, type AgentRecord } from "./store.js";
import { resumeClosedWithPrompt } from "./closed.js";
import { agentExitHandler } from "./exit.js";
import { EventHub, type ConsoleEvent } from "../events.js";
import { accountPaths, type AccountPaths } from "./accounts.js";
import { NO_MERGE_RULE, NO_OUTWARD_RULE } from "../chief/brain/prompt.js";
import { queueAgentPrompt } from "../chief/queue/prompt.js";
import { chiefCli } from "../chief/paths.js";
import { CHIEF_PROMPT_REV } from "../chief/paths.js";
import { bootRelaunch, restartSession, type ChiefRelaunchCtx } from "../chief/relaunch.js";
import { settingModel } from "./model.js";
import { roleCharter } from "../chief/leads/charter.js";
import { leadIssuesPrompt } from "../chief/leads/prompt.js";
import { LEAD_REMOVED_ERR } from "../chief/leads/areas.js";
import { ROLE_STRONG_ERR, roleById } from "../chief/leads/roles.js";
import { ROLE_WORKER_NO_ROLE_ERR, areaWorkDir, ensureAreaWorkDir } from "../chief/leads/workdir.js";
import { WHY_TERMINAL, endHeadless, initHeadless, setHeadlessOffHost, setupHeadless } from "./headless/wiring.js";
import { endBootMoves, moveAtBoot } from "../chief/leads/lead.js";
import { addHost } from "./host.js";
import { HelperTransport } from "./headless/helper.js";
import { LocalTransport } from "./headless/local.js";
import { HeadlessHost } from "./headless/host.js";
import { SendLog } from "./headless/sendlog.js";
import { setOneSignIn } from "./onesignin.js";

describe("claudeTranscriptPath", () => {
  it("maps a worktree cwd + session id to the claude jsonl path", () => {
    expect(
      claudeTranscriptPath(
        "/home/dev/workspace/infra/.agent-worktrees/agent-a719bb16",
        "c50a3784-b588-4d53-8c3d-7da316415a7a",
      ),
    ).toBe(
      // The root is the default config dir (~/.claude, or $CLAUDE_CONFIG_DIR): the suite's HOME is a
      // temp folder, so the test reads it as the code does.
      join(accountPaths().defaultDir, "projects", "-home-dev-workspace-infra--agent-worktrees-agent-a719bb16", "c50a3784-b588-4d53-8c3d-7da316415a7a.jsonl"),
    );
  });
});

describe("ensureTranscriptAt", () => {
  const CWD = "/ws/repo/.agent-worktrees/agent-x";
  const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  async function projectsRoot(): Promise<string> {
    return mkdtemp(join(tmpdir(), "projects-"));
  }

  it("true when the transcript already sits in the cwd's project dir", async () => {
    const root = await projectsRoot();
    const want = claudeTranscriptPath(CWD, SID, root);
    await mkdir(join(want, ".."), { recursive: true });
    await writeFile(want, "{}\n");
    expect(await ensureTranscriptAt(CWD, SID, root)).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("finds a transcript relocated to another project dir (EnterWorktree) and links it into place", async () => {
    const root = await projectsRoot();
    // EnterWorktree filed the transcript under the WORKTREE's project dir.
    const elsewhere = join(root, "-ws-repo--claude-worktrees-some-feature");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, `${SID}.jsonl`), '{"line":1}\n');

    expect(await ensureTranscriptAt(CWD, SID, root)).toBe(true);
    const want = claudeTranscriptPath(CWD, SID, root);
    expect(await readFile(want, "utf8")).toBe('{"line":1}\n');
    // Same inode: appends from the resumed session stay visible at both paths.
    await appendFile(want, '{"line":2}\n');
    expect(await readFile(join(elsewhere, `${SID}.jsonl`), "utf8")).toContain('{"line":2}');
    await rm(root, { recursive: true, force: true });
  });

  it("brings the session's sidecar dir along (symlink) when present", async () => {
    const root = await projectsRoot();
    const elsewhere = join(root, "-ws-repo--claude-worktrees-some-feature");
    await mkdir(join(elsewhere, SID, "subagents"), { recursive: true });
    await writeFile(join(elsewhere, `${SID}.jsonl`), "{}\n");

    expect(await ensureTranscriptAt(CWD, SID, root)).toBe(true);
    const side = join(claudeTranscriptPath(CWD, SID, root), "..", SID);
    expect((await lstat(side)).isSymbolicLink()).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("false when the transcript exists nowhere", async () => {
    const root = await projectsRoot();
    expect(await ensureTranscriptAt(CWD, SID, root)).toBe(false);
    await rm(root, { recursive: true, force: true });
  });

  it("false when the projects root itself is missing", async () => {
    expect(await ensureTranscriptAt(CWD, SID, "/nonexistent-root-xyz")).toBe(false);
  });
});

const base = {
  id: "x", label: "", repo: "r", worktree: "/w", branch: "b",
  baseBranch: "m", hookToken: "t", status: "idle", createdAt: 0,
} satisfies Omit<AgentRecord, "sessionId">;

describe("shouldResume", () => {
  it("resumes when a session id and transcript both exist", () =>
    expect(shouldResume({ ...base, sessionId: "s" }, true)).toBe(true));
  it("cold-starts when transcript is missing", () =>
    expect(shouldResume({ ...base, sessionId: "s" }, false)).toBe(false));
  it("cold-starts when there is no session id", () =>
    expect(shouldResume({ ...base, sessionId: null }, true)).toBe(false));
});

type Spawned = { id: string; cwd: string; args: string[]; env?: Record<string, string>; command?: string; helperLaunch?: HelperLaunch };

function fakeCtx(recs: AgentRecord[], aliveIds = new Set<string>()) {
  const spawned: Spawned[] = [];
  const ctx = {
    port: 3100,
    workspaceDir: "/ws",
    claudeHooksPathFor: () => "/tmp/h.json",
    writeClaudeHookSettings: async () => {},
    store: {
      list: async () => recs,
      patch: async () => {},
    },
    terminals: {
      has: () => false,
      reattach: async (id: string) => (aliveIds.has(id) ? {} : null),
      spawn: (o: Spawned) => spawned.push(o),
    },
  } as unknown as RecoveryCtx;
  return { spawned, ctx };
}

function rec(over: Partial<AgentRecord>): AgentRecord {
  return { ...base, sessionId: null, ...over } as AgentRecord;
}

describe("resumeAgent", () => {
  it("a claude relaunch carries the onboarding launcher for the helper route, with the same argv", async () => {
    const r1 = rec({ id: "r1" });
    const { ctx, spawned } = fakeCtx([r1]);
    await resumeAgent(r1, ctx);
    expect(spawned[0].command).toBe(claudeRuntime.bin());
    expect(spawned[0].helperLaunch).toEqual({ verb: "spawn", ...onboardedLaunch(claudeRuntime.bin(), spawned[0].args) });
  });

  // The launcher writes the trust of the agent's own clone (claude-trust.ts): the folder comes
  // from AGENT_HOME_ROOT and the record's id, never from its cwd or worktree.
  it("a relaunch of an agent with its own clone gives the launcher AGENT_HOME_ROOT/clones/<id>", async () => {
    // AGENT_HOME_ROOT counts only on a hardened deployment (chief/homes.ts agentHomeRoot).
    const env = {
      CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001",
      AGENT_CLAUDE_CONFIG_DIR: "/home/choibot-agent/.claude", AGENT_HOME_ROOT: "/srv/choibot/agent-homes",
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    try {
      const r1 = rec({ id: "r1", clone: true, repo: "/ws/app", worktree: "/elsewhere", cwd: "/elsewhere" });
      const { ctx, spawned } = fakeCtx([r1]);
      await resumeAgent(r1, ctx);
      expect(spawned[0].helperLaunch).toEqual({ verb: "spawn", ...onboardedLaunch(claudeRuntime.bin(), spawned[0].args, "/srv/choibot/agent-homes/clones/r1") });
    } finally { vi.unstubAllEnvs(); }
  });

  // The live fault: agent 1 was killed and started again before its first turn, with no prompt.
  it("a start with no session to resume sends the kept first message; a resume does not; a new prompt wins", async () => {
    const SID = "11111111-1111-4111-8111-111111111111";
    const cases = [
      { resumes: false, opts: {}, want: "the task", not: null },
      { resumes: true, opts: {}, want: null, not: "the task" },
      { resumes: false, opts: { prompt: "a new message" }, want: "a new message", not: "the task" },
    ] as const;
    try {
      for (const c of cases) {
        vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(c.resumes);
        const r1 = rec({ id: "r1", sessionId: SID, firstPrompt: "the task" });
        const { ctx, spawned } = fakeCtx([r1]);
        await resumeAgent(r1, ctx, c.opts);
        if (c.want) expect(spawned[0].args.at(-1)).toBe(c.want);
        if (c.not) expect(spawned[0].args).not.toContain(c.not);
        expect(spawned[0].args.some((w) => w.startsWith("--resume="))).toBe(c.resumes);
      }
    } finally { vi.restoreAllMocks(); }
  });

  // A kept first message that the start check refuses (runtimes/claude-commands.ts; a one-word
  // line kept for a waiting worker, or a record from before the check) is never an argument of
  // claude: the start goes on with no prompt word and does not throw. The lead's word on N1
  // (2026-11-30): the line is not dropped; it is typed in one time when the screen is ready, on a
  // cold start and on a resume.
  it("a kept first message that the start check refuses: no prompt word, then typed in one time when the screen is ready", async () => {
    try {
      for (const resumes of [false, true]) {
        vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(resumes);
        for (const fp of ["doctor", "continue", "cc://host", "--handle-uri"]) {
          const r1 = rec({ id: "r1", sessionId: "11111111-1111-4111-8111-111111111111", firstPrompt: fp });
          const { ctx, spawned } = fakeCtx([r1]);
          const live = new Set<string>();
          const typed: string[] = [];
          const terminals = {
            ...ctx.terminals, spawn: (o: Spawned) => { live.add(o.id); spawned.push(o); },
            has: (id: string) => live.has(id), inputReady: (id: string) => live.has(id), write: (_id: string, d: string) => { typed.push(d); },
          };
          await resumeAgent(r1, { ...ctx, terminals, sleep: async () => {} } as unknown as RecoveryCtx);
          expect([fp, spawned.length]).toEqual([fp, 1]);
          expect(spawned[0].args.filter((w) => w === fp || w === "--")).toEqual([]);
          expect(spawned[0].args.some((w) => w.startsWith("--resume="))).toBe(resumes);
          for (let i = 0; i < 100 && typed.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
          expect([fp, typed]).toEqual([fp, [`\x1b[200~${fp}\x1b[201~`, "\r"]]);
        }
      }
    } finally { vi.restoreAllMocks(); }
  });

  // Review item 1c: a kept first message that no Claude argv word can hold (a control character
  // other than LF and TAB, more than 131071 bytes: claudeTextProblem; a record from before that
  // rule) is neither sent nor typed. The start goes on without it (no throw, no failed start), the
  // record drops it, and the one log line names the agent's id only.
  it("a kept first message with a control character or of more than 131071 bytes: no prompt word, nothing typed, dropped, a log line with the id only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const resumes of [false, true]) {
        vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(resumes);
        for (const fp of ["\u001b[31m fix the secret bug", "two secret\rwords", "é".repeat(65536)]) {
          warn.mockClear();
          const r1 = rec({ id: "r1", sessionId: "11111111-1111-4111-8111-111111111111", firstPrompt: fp, firstPromptAt: 5 });
          const { ctx, spawned } = fakeCtx([r1]);
          const live = new Set<string>();
          const typed: string[] = [];
          const patches: Partial<AgentRecord>[] = [];
          (ctx.store as { patch: unknown }).patch = async (_id: string, p: Partial<AgentRecord>) => { patches.push(p); };
          const terminals = {
            ...ctx.terminals, spawn: (o: Spawned) => { live.add(o.id); spawned.push(o); },
            has: (id: string) => live.has(id), inputReady: (id: string) => live.has(id), write: (_id: string, d: string) => { typed.push(d); },
          };
          const what = `${resumes} ${JSON.stringify(fp.slice(0, 12))}`;
          expect(await resumeAgent(r1, { ...ctx, terminals, sleep: async () => {} } as unknown as RecoveryCtx), what).toBe(resumes ? "resumed" : "cold");
          expect(spawned, what).toHaveLength(1);
          expect(spawned[0].args.filter((w) => w === fp || w === "--"), what).toEqual([]);
          expect(spawned[0].args.some((w) => w.startsWith("--resume=")), what).toBe(resumes);
          await new Promise((r) => setTimeout(r, 50));
          expect(typed, what).toEqual([]);
          const last = patches.at(-1)!;
          expect([last.status, "firstPrompt" in last, last.firstPrompt, "firstPromptAt" in last, last.firstPromptAt], what).toEqual(["idle", true, undefined, true, undefined]);
          const lines = warn.mock.calls.map((c) => c.join(" ")).filter((l) => l.startsWith("[recovery] r1:"));
          expect(lines, what).toEqual(["[recovery] r1: its kept first message cannot go to Claude (a control character or too long); the start goes on without it"]);
          expect(warn.mock.calls.flat().join(" ")).not.toContain("secret");
        }
      }
    } finally { vi.restoreAllMocks(); }
  });

  // Second read N1: a one-word line to a closed agent resumes it with the real argument list, and
  // the word is no argument of claude (no "--" and no prompt). No throw, no 500.
  it("a line to a closed agent that Claude can read as a command: the argument list has no prompt", async () => {
    try {
      for (const resumes of [true, false]) {
        vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(resumes);
        for (const line of ["continue", "yes", "ok", "cc://x", "-x"]) {
          const r1 = rec({ id: "r1", sessionId: "11111111-1111-4111-8111-111111111111", closedAt: 5, status: "done" });
          const { ctx, spawned } = fakeCtx([r1]);
          const deps = { store: { load: async () => r1, patch: async () => {} }, emit: () => {}, isLive: async () => false,
            resume: (r: AgentRecord, o: { prompt?: string }) => resumeAgent(r, ctx, o) };
          expect([line, await resumeClosedWithPrompt(deps as never, "r1", line)]).toEqual([line, "starting"]);
          expect(spawned).toHaveLength(1);
          expect(spawned[0].args.filter((w) => w === line || w === "--")).toEqual([]);
          expect(spawned[0].args.some((w) => w.startsWith("--resume="))).toBe(resumes);
        }
      }
    } finally { vi.restoreAllMocks(); }
  });

  it("a cold start that sends the kept first message writes when (firstPromptAt); a resume does not", async () => {
    try {
      for (const resumes of [false, true]) {
        vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(resumes);
        const r1 = rec({ id: "r1", sessionId: "11111111-1111-4111-8111-111111111111", firstPrompt: "the task", firstPromptAt: 5 });
        const { ctx } = fakeCtx([r1]);
        const patches: Partial<AgentRecord>[] = [];
        (ctx.store as { patch: unknown }).patch = async (_id: string, p: Partial<AgentRecord>) => { patches.push(p); };
        const t0 = Date.now();
        await resumeAgent(r1, ctx);
        const at = patches.at(-1)?.firstPromptAt;
        if (resumes) expect(at).toBeUndefined();
        else expect(at).toBeGreaterThanOrEqual(t0);
      }
    } finally { vi.restoreAllMocks(); }
  });

  // main sent nothing at a Codex cold start; a Codex agent whose hook plugin fails never
  // clears the message, so it would get its first task again at each start.
  it("a codex agent's cold start sends no kept first message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recovery-codex-fp-"));
    const prev = process.env.CODEX_EXECUTABLE;
    process.env.CODEX_EXECUTABLE = join(dir, "no-such-codex");
    try {
      const cx = rec({ id: "cxp", repo: "/r", worktree: dir, cwd: dir, runtime: "codex", firstPrompt: "the task" });
      const { ctx, spawned } = fakeCtx([cx]);
      await resumeAgent(cx, ctx);
      expect(spawned).toHaveLength(1);
      expect(spawned[0].args.join(" ")).not.toContain("the task");
    } finally {
      if (prev === undefined) delete process.env.CODEX_EXECUTABLE;
      else process.env.CODEX_EXECUTABLE = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("re-applies the fleet master prompt at the master's own cwd", async () => {
    const fleet = rec({
      id: "fleet-master", label: "Master", repo: "", worktree: "/data/master/agent",
      cwd: "/data/master/agent", kind: "fleet-master", createdAt: 1,
    });
    const { ctx, spawned } = fakeCtx([fleet]);
    await resumeAgent(fleet, ctx);
    expect(spawned[0].cwd).toBe("/data/master/agent");
    const sp = spawned[0].args.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length) ?? "";
    expect(sp).toMatch(/^You are the fleet master/);
    expect(sp).toContain(`${claudeRuntime.bin()} agents --json`);
    // The recurring tasks (cron jobs) it took over from the retired cron master, in the host time zone.
    expect(sp).toContain(`## Recurring tasks`);
    expect(sp).toContain(`host time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`);
    expect(sp).not.toContain("Console widgets:");
  });

  it("gives repo agents docs + widgets text and workspace agents the widgets text only", async () => {
    const repoAgent = rec({ id: "r1" }); // base: repo "r", worktree "/w"
    const wsAgent = rec({ id: "w1", repo: "" });
    const { ctx, spawned } = fakeCtx([repoAgent, wsAgent]);
    await reconcileAgents(ctx);
    const byId = Object.fromEntries(spawned.map((s) => [s.id, s.args]));
    // The build method (method.ts) is on with no AGENT_SPEC_FIRST key.
    expect(byId.r1.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length)).toBe(agentPrompt({ id: "r1", repo: "r" }, resolveWidgetsDataDir(), undefined, undefined, true));
    expect(byId.w1.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length)).toBe(widgetsPrompt(join(resolveWidgetsDataDir(), "w1"), { cli: chiefCli(process.cwd()) }));
  });

  it("re-applies the issue prompt after the shared-docs prompt when resuming an issue agent", async () => {
    const issueAgent = rec({ id: "i1", kind: "issue", issueId: "t42" });
    const { ctx, spawned } = fakeCtx([issueAgent]);
    await resumeAgent(issueAgent, ctx);
    const args = spawned[0].args;
    expect(args.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length)).toBe(agentPrompt({ id: "i1", repo: "r", kind: "issue" }, resolveWidgetsDataDir(), undefined, undefined, true));
  });

  // The hook seam writes a settings FILE, which is a Claude-only shape. A Codex
  // agent that took it would launch with no CODEX_HOME — against the user's real
  // ~/.codex, with no hook plugin and so no status reporting at all. Production
  // never sets the seam, but the type must not make that reachable.
  it("ignores the claude hook seam for a codex agent and still runs its prepare()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recovery-codex-"));
    const prev = process.env.CODEX_EXECUTABLE;
    // Fail plugin registration fast instead of shelling out to the real CLI.
    process.env.CODEX_EXECUTABLE = join(dir, "no-such-codex");
    try {
      // repo set, so the generated CODEX_HOME lands under the temp worktree.
      const cx = rec({ id: "cx", repo: "/r", worktree: dir, cwd: dir, runtime: "codex" });
      const { ctx, spawned } = fakeCtx([cx]);
      await resumeAgent(cx, ctx);
      // prepare() ran: CODEX_HOME is set, and no claude settings path reached argv.
      expect(spawned[0].env?.CODEX_HOME).toBeTruthy();
      expect(spawned[0].args).not.toContain("/tmp/h.json");
      expect(spawned[0].args).not.toContain("--settings");
    } finally {
      if (prev === undefined) delete process.env.CODEX_EXECUTABLE;
      else process.env.CODEX_EXECUTABLE = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("writes the docs + widgets text into a codex agent's AGENTS.md on relaunch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recovery-codex-w-"));
    const prev = process.env.CODEX_EXECUTABLE;
    process.env.CODEX_EXECUTABLE = join(dir, "no-such-codex");
    try {
      const cx = rec({ id: "cxw", repo: "/r", worktree: dir, cwd: dir, runtime: "codex" });
      const { ctx, spawned } = fakeCtx([cx]);
      await resumeAgent(cx, ctx);
      const md = await readFile(join(spawned[0].env!.CODEX_HOME, "AGENTS.md"), "utf8");
      expect(md).toContain(SHARED_DOCS_PROMPT);
      expect(md).toContain(widgetsPrompt(join(resolveWidgetsDataDir(), "cxw"), { cli: chiefCli(process.cwd()) }));
    } finally {
      if (prev === undefined) delete process.env.CODEX_EXECUTABLE;
      else process.env.CODEX_EXECUTABLE = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });

});

describe("reconcileAgents", () => {
  it("resumes dead non-done agents and skips done + live ones", async () => {
    const recs = [
      rec({ id: "dead1", repo: "r", worktree: "/w1", sessionId: null, status: "idle", createdAt: 1 }),
      rec({ id: "done1", repo: "r", worktree: "/w2", sessionId: "s", status: "done", createdAt: 2 }),
      rec({ id: "live1", repo: "r", worktree: "/w3", sessionId: "s", status: "running", createdAt: 3 }),
    ];
    const { ctx, spawned } = fakeCtx(recs, new Set(["live1"]));
    const res = await reconcileAgents(ctx);
    expect(spawned.map((s) => s.id)).toEqual(["dead1"]); // only the dead, non-done one
    expect(res.alive).toContain("live1");
    expect(res.cold).toContain("dead1"); // null session id → cold start
    expect(res.resumed).toEqual([]);
  });

  it("flag off: a dead lead record is skipped (no spawn) while a dead worker is resumed", async () => {
    const recs = [
      rec({ id: "lead-app-shop", kind: "lead", area: "app-shop", repo: "", worktree: "/h/lead", cwd: "/h/lead", status: "idle", createdAt: 1 }),
      rec({ id: "dead1", repo: "r", worktree: "/w1", status: "idle", createdAt: 2 }),
    ];
    const { ctx, spawned } = fakeCtx(recs);
    const res = await reconcileAgents(ctx);
    expect(spawned.map((s) => s.id)).toEqual(["dead1"]);
    expect([...res.resumed, ...res.cold, ...res.alive, ...res.failed]).toEqual(["dead1"]);
  });

  it("never restarts a closed agent at boot, whatever its recorded status", async () => {
    const recs = [
      rec({ id: "closedIdle", repo: "r", worktree: "/w1", sessionId: "s1", status: "idle", closedAt: 5, createdAt: 1 }),
      rec({ id: "closedErr", repo: "r", worktree: "/w2", sessionId: "s2", status: "error", closedAt: 5, createdAt: 2 }),
      rec({ id: "closedRun", repo: "r", worktree: "/w3", sessionId: "s3", status: "running", closedAt: 5, createdAt: 3 }),
      rec({ id: "open", repo: "r", worktree: "/w4", sessionId: null, status: "idle", createdAt: 4 }),
    ];
    const { ctx, spawned } = fakeCtx(recs);
    const res = await reconcileAgents(ctx);
    expect(spawned.map((s) => s.id)).toEqual(["open"]);
    expect([...res.resumed, ...res.cold, ...res.alive, ...res.failed]).toEqual(["open"]);
  });

  it("buckets a throwing agent as failed without aborting the loop", async () => {
    const recs = [
      rec({ id: "boom", repo: "r", worktree: "/w1", status: "idle", createdAt: 1 }),
      rec({ id: "ok", repo: "r", worktree: "/w2", status: "idle", createdAt: 2 }),
    ];
    const { ctx, spawned } = fakeCtx(recs);
    (ctx.terminals as unknown as { spawn: (o: Spawned) => void }).spawn = (o: Spawned) => {
      if (o.id === "boom") throw new Error("spawn failed");
      spawned.push(o);
    };
    const res = await reconcileAgents(ctx);
    expect(res.failed).toEqual(["boom"]);
    expect(res.cold).toEqual(["ok"]);
    expect(spawned.map((s) => s.id)).toEqual(["ok"]);
  });
});

// Accounts reach the child as CLAUDE_CONFIG_DIR. The seam path skips the shadow
// dir sync but must still pin the login, or a resumed agent would silently run
// under the default account.
describe("resumeAgent accounts", () => {
  const paths: AccountPaths = { root: "/acc", defaultDir: "/home/u/.claude", defaultClaudeJson: "/home/u/.claude.json" };

  it("sets CLAUDE_CONFIG_DIR for a named account and nothing for the default", async () => {
    const named = rec({ id: "n1", account: "work" });
    const plain = rec({ id: "p1" });
    const { ctx, spawned } = fakeCtx([named, plain]);
    (ctx as { accounts?: AccountPaths }).accounts = paths;
    await reconcileAgents(ctx);
    const byId = Object.fromEntries(spawned.map((s) => [s.id, s.env]));
    expect(byId.n1).toEqual({ CLAUDE_CONFIG_DIR: "/acc/work" });
    expect(byId.p1).toBeUndefined();
  });
});

// Spec §5.2: with chiefActive() a resume puts the agent's identity in its env
// (merged into what the launch path already sets) and writes chiefRev in the
// same store write as the launch status; a flag-off resume clears it.
describe("resumeAgent chief identity", () => {
  const paths: AccountPaths = { root: "/acc", defaultDir: "/home/u/.claude", defaultClaudeJson: "/home/u/.claude.json" };
  afterEach(() => { vi.unstubAllEnvs(); });

  function chiefOn() {
    vi.stubEnv("CHIEF_ENABLED", "1");
    vi.stubEnv("CHIEF_USER_AUTH", "log");
    vi.stubEnv("CHIEF_CONSOLE_URL", "http://127.0.0.1:4999");
  }

  async function withStore(fn: (store: SessionStore, dir: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), "recovery-rev-"));
    try { await fn(new SessionStore(dir), dir); } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const rawRecord = async (dir: string, id: string) =>
    JSON.parse(await readFile(join(dir, `${id}.json`), "utf8")) as Record<string, unknown>;

  it("flag on, claude seam, named account: env holds CLAUDE_CONFIG_DIR and both CHOIBOT_* keys", async () => {
    chiefOn();
    const named = rec({ id: "n1", account: "work", hookToken: "tok-n1", chiefRev: CHIEF_PROMPT_REV, chiefAs: "console" });
    const { ctx, spawned } = fakeCtx([named]);
    (ctx as { accounts?: AccountPaths }).accounts = paths;
    await resumeAgent(named, ctx);
    expect(spawned[0].env).toEqual({ CLAUDE_CONFIG_DIR: "/acc/work", CHOIBOT_AGENT_ID: "n1", CHOIBOT_AGENT_PASS: "tok-n1" });
  });

  it("flag on: workers get NO_MERGE_RULE, the fleet master does not", async () => {
    chiefOn();
    const promptOf = (a: string[]) => a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
    const mk = (id: string, kind: AgentRecord["kind"]) =>
      rec({ id, label: id, repo: "", worktree: `/d/${id}`, cwd: `/d/${id}`, kind, createdAt: 1 });
    const fleet = mk("fleet-master", "fleet-master");
    const worker = rec({ id: "w1" });
    const got: Record<string, string> = {};
    for (const r of [fleet, worker]) {
      const { ctx, spawned } = fakeCtx([r]);
      await resumeAgent(r, ctx);
      got[r.id] = promptOf(spawned[0].args) ?? "";
    }
    expect(got["fleet-master"]).not.toContain(NO_MERGE_RULE);
    expect(got.w1).toContain(`${NO_MERGE_RULE}\n\n${queueAgentPrompt(chiefCli(process.cwd()))}`);
  });

  // Leads with a role (task 3a.3): a resumed worker of a role lead keeps its role prompt, also
  // when its lead is gone; an areas.json that cannot be read fails the launch.
  async function roleWs(fn: (o: { data: string; ws: string; dir: string; w: AgentRecord }) => Promise<void>) {
    const data = await mkdtemp(join(tmpdir(), "chief-rolew-"));
    const ws = await mkdtemp(join(tmpdir(), "chief-rolews-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    try {
      await writeFile(join(data, "areas.json"), JSON.stringify({ research: { repos: [], leadId: "lead-research", role: "research" } }));
      const dir = await ensureAreaWorkDir(ws, "research");
      const w = rec({ id: "rw1", repo: "", worktree: dir, cwd: dir, spawnedBy: "lead-research", createdAt: 1 });
      await fn({ data, ws, dir, w });
    } finally {
      await rm(data, { recursive: true, force: true });
      await rm(ws, { recursive: true, force: true });
    }
  }
  const inWs = (c: ReturnType<typeof fakeCtx>, ws: string) => { (c.ctx as { workspaceDir: string }).workspaceDir = ws; return c; };

  it("flag on: a resumed worker of a role lead gets the role's rules; an unreadable areas.json throws", async () => {
    chiefOn();
    const promptOf = (a: string[]) => a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
    await roleWs(async ({ data, ws, w }) => {
      const { ctx, spawned } = inWs(fakeCtx([w]), ws);
      await resumeAgent(w, ctx);
      const p = promptOf(spawned[0].args);
      expect(p).toContain("Write files only in the folder that your lead names.");
      expect(p).toContain(NO_OUTWARD_RULE);
      expect(p).not.toContain(NO_MERGE_RULE);
      await rm(join(data, "areas.json"));
      await mkdir(join(data, "areas.json")); // EISDIR on read
      const again = inWs(fakeCtx([w]), ws);
      await expect(resumeAgent(w, again.ctx)).rejects.toThrow();
      expect(again.spawned).toHaveLength(0);
    });
  });

  // R3-D6: a worker in a work folder whose role is not known never starts with the code prompt.
  it("a worker in a work folder with no known role does not start: areas.json missing, the area with no role, the chief off", async () => {
    await roleWs(async ({ data, ws, w }) => {
      const off = inWs(fakeCtx([w]), ws);
      await expect(resumeAgent(w, off.ctx)).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
      chiefOn();
      await writeFile(join(data, "areas.json"), JSON.stringify({ research: { repos: [], leadId: "lead-research" } }));
      const none = inWs(fakeCtx([w]), ws);
      await expect(resumeAgent(w, none.ctx)).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
      await rm(join(data, "areas.json"));
      const gone = inWs(fakeCtx([w]), ws);
      await expect(resumeAgent(w, gone.ctx)).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
      expect([...off.spawned, ...none.spawned, ...gone.spawned]).toHaveLength(0);
    });
  });

  // R3-D5: the work folder is checked by its real path before each start.
  it("a worker whose work folder is of another workspace, or became a link, does not start", async () => {
    chiefOn();
    await roleWs(async ({ ws, dir, w }) => {
      const other = await mkdtemp(join(tmpdir(), "chief-rolews2-"));
      try {
        const moved = inWs(fakeCtx([w]), other);
        await expect(resumeAgent(w, moved.ctx)).rejects.toThrow(/is not the work folder of research in this workspace/);
        await rm(dir, { recursive: true });
        await symlink(other, dir);
        const linked = inWs(fakeCtx([w]), ws);
        await expect(resumeAgent(w, linked.ctx)).rejects.toThrow(/is not the work folder of research/);
        expect([...moved.spawned, ...linked.spawned]).toHaveLength(0);
      } finally { await rm(other, { recursive: true, force: true }); }
    });
  });

  // R3-D1/D2: strong protection. The check is keyed on the cwd (no areas.json needed) and comes
  // before the alive/reattach return: a live session from before the move is stopped.
  function liveCtx(recs: AgentRecord[], live: Set<string>) {
    const c = fakeCtx(recs);
    const killed: string[] = [];
    Object.assign((c.ctx as { terminals: object }).terminals, {
      has: (id: string) => live.has(id),
      hasSession: async (id: string) => live.has(`session:${id}`),
      reattach: async (id: string) => (live.has(`session:${id}`) ? {} : null),
      kill: (id: string) => { killed.push(id); live.delete(id); live.delete(`session:${id}`); },
    });
    return { ...c, killed };
  }
  function strongOn() { chiefOn(); vi.stubEnv("CHIEF_AGENT_UID", "1001"); }

  it("resumeAgent refuses a record with removedAt, even when the host says has(id)", async () => {
    const r = rec({ id: "lead-gone", kind: "lead", area: "gone", repo: "", removedAt: 5, createdAt: 1 });
    const c = liveCtx([r], new Set(["lead-gone"]));
    await expect(resumeAgent(r, c.ctx)).rejects.toThrow(LEAD_REMOVED_ERR);
    expect(c.spawned).toHaveLength(0);
    expect(c.killed).toEqual([]);
  });

  it("strong protection: a worker in a work folder does not start, also with no areas.json and in another workspace", async () => {
    strongOn();
    const data = await mkdtemp(join(tmpdir(), "chief-rolew-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    try {
      const w = rec({ id: "rw1", repo: "", worktree: "/old/lead-work/research", cwd: "/old/lead-work/research", spawnedBy: "lead-research", createdAt: 1 });
      const c = liveCtx([w], new Set());
      await expect(resumeAgent(w, c.ctx)).rejects.toThrow(ROLE_STRONG_ERR);
      expect(c.spawned).toHaveLength(0);
      expect(c.killed).toEqual([]);
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("strong protection: a live role worker (held or a dtach session) and a live role lead are stopped, one line each; a live code lead and worker stay", async () => {
    await roleWs(async ({ data, w }) => {
      await writeFile(join(data, "areas.json"), JSON.stringify({
        research: { repos: [], leadId: "lead-research", role: "research" },
        "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" },
      }));
      const w2 = rec({ ...w, id: "rw2" });
      const lead = rec({ id: "lead-research", kind: "lead", area: "research", repo: "", worktree: "/d/l", cwd: "/d/l", createdAt: 1 });
      const code = rec({ id: "lead-app-shop", kind: "lead", area: "app-shop", repo: "", worktree: "/d/c", cwd: "/d/c", createdAt: 1 });
      const worker = rec({ id: "w1" });
      // Basic protection: each one is alive, nothing is stopped.
      chiefOn();
      const basic = liveCtx([w, w2, lead, code, worker], new Set(["rw1", "session:rw2", "lead-research", "lead-app-shop", "w1"]));
      for (const r of [w, w2, lead, code, worker]) expect(await resumeAgent(r, basic.ctx), r.id).toBe("alive");
      expect(basic.killed).toEqual([]);
      // Strong protection.
      strongOn();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const live = new Set(["rw1", "session:rw2", "lead-research", "lead-app-shop", "w1"]);
        const c = liveCtx([w, w2, lead, code, worker], live);
        for (const r of [w, w2, lead]) await expect(resumeAgent(r, c.ctx), r.id).rejects.toThrow(ROLE_STRONG_ERR);
        expect(await resumeAgent(code, c.ctx)).toBe("alive");
        expect(await resumeAgent(worker, c.ctx)).toBe("alive");
        expect(c.killed).toEqual(["rw1", "rw2", "lead-research"]);
        expect(c.spawned).toHaveLength(0);
        expect(warn.mock.calls.map((x) => String(x[0]))).toEqual([
          `[chief] rw1: its session is stopped: ${ROLE_STRONG_ERR}`,
          `[chief] rw2: its session is stopped: ${ROLE_STRONG_ERR}`,
          `[chief] lead-research: its session is stopped: ${ROLE_STRONG_ERR}`,
        ]);
      } finally { warn.mockRestore(); }
    });
  });

  // R3-D9: a role agent that strong protection stops ends as "error" with the reason, in silence:
  // the exit handler gets the id before the kill, so no "done" and no "finished" message.
  function refusedCtx(recs: AgentRecord[], live: Set<string>) {
    const c = liveCtx(recs, live);
    const patches: Array<{ id: string; fields: Partial<AgentRecord> }> = [];
    const events: ConsoleEvent[] = [];
    const hub = new EventHub();
    hub.subscribe((e) => { events.push(e); });
    const refusedExits = new Set<string>();
    const store = { patch: async (id: string, fields: Partial<AgentRecord>) => { patches.push({ id, fields }); } };
    const onExit = agentExitHandler({ services: () => ({ handleExit: () => false }), store, hub, relaunching: new Set(), quiet: new Set(), refused: refusedExits });
    const t = (c.ctx as unknown as { terminals: { has: (id: string) => boolean; kill: (id: string) => void } }).terminals;
    const kill = t.kill;
    // A held session fires the exit handler (terminal.ts onExit); a dtach session alone does not.
    t.kill = (id: string) => { const held = t.has(id); kill(id); if (held) onExit(id, 0, true); };
    Object.assign(c.ctx, { store: { ...(c.ctx as { store: object }).store, ...store }, refusedExits });
    return { ...c, patches, events, refusedExits };
  }
  const STRONG_MARK = { status: "error", refused: { text: ROLE_STRONG_ERR, at: expect.any(Number) } };

  it("strong protection: a stopped role agent ends as error with the reason, and no done or finished message", async () => {
    await roleWs(async ({ data, w }) => {
      await writeFile(join(data, "areas.json"), JSON.stringify({ research: { repos: [], leadId: "lead-research", role: "research" } }));
      const w2 = rec({ ...w, id: "rw2" });
      const lead = rec({ id: "lead-research", kind: "lead", area: "research", repo: "", worktree: "/d/l", cwd: "/d/l", createdAt: 1 });
      strongOn();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const c = refusedCtx([w, w2, lead], new Set(["rw1", "session:rw2", "lead-research"]));
        for (const r of [w, w2, lead]) await expect(resumeAgent(r, c.ctx), r.id).rejects.toThrow(ROLE_STRONG_ERR);
        expect(c.killed).toEqual(["rw1", "rw2", "lead-research"]);
        // The record says error with the reason, before the kill; the held ones end as error again.
        expect(c.patches).toEqual([
          { id: "rw1", fields: STRONG_MARK }, { id: "rw1", fields: { status: "error" } },
          { id: "rw2", fields: STRONG_MARK },
          { id: "lead-research", fields: STRONG_MARK }, { id: "lead-research", fields: { status: "error" } },
        ]);
        expect(c.events).toEqual([
          { type: "agent-status", agentId: "rw1", status: "error", quiet: true },
          { type: "agent-status", agentId: "lead-research", status: "error", quiet: true },
        ]);
        expect(c.events.some((e) => e.type === "agent-status" && e.status === "done")).toBe(false);
        // No id stays in the set: a dtach session alone fires no exit, so it never goes in.
        expect([...c.refusedExits]).toEqual([]);
      } finally { warn.mockRestore(); }
    });
  });

  it("strong protection: a role agent with no session is refused, and nothing of it changes", async () => {
    strongOn();
    const data = await mkdtemp(join(tmpdir(), "chief-rolew-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    try {
      const w = rec({ id: "rw1", repo: "", worktree: "/old/lead-work/research", cwd: "/old/lead-work/research", spawnedBy: "lead-research", createdAt: 1 });
      const c = refusedCtx([w], new Set());
      await expect(resumeAgent(w, c.ctx)).rejects.toThrow(ROLE_STRONG_ERR);
      expect(c.killed).toEqual([]);
      expect(c.patches).toEqual([]);
      expect(c.events).toEqual([]);
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("the reason of a refusal goes at the next start", async () => {
    await roleWs(async ({ ws, w }) => {
      chiefOn();
      const marked = rec({ ...w, status: "error", refused: { text: ROLE_STRONG_ERR, at: 1 } });
      const c = inWs(fakeCtx([marked]), ws);
      const patches: Array<{ id: string; fields: Partial<AgentRecord> }> = [];
      Object.assign((c.ctx as { store: object }).store, { patch: async (id: string, fields: Partial<AgentRecord>) => { patches.push({ id, fields }); } });
      await resumeAgent(marked, c.ctx);
      expect(c.spawned).toHaveLength(1);
      expect(patches.some((p) => p.id === "rw1" && "refused" in p.fields && p.fields.refused === undefined)).toBe(true);
      // A record with no reason gets no such patch.
      const plain = inWs(fakeCtx([w]), ws);
      const plainPatches: Array<Partial<AgentRecord>> = [];
      Object.assign((plain.ctx as { store: object }).store, { patch: async (_id: string, fields: Partial<AgentRecord>) => { plainPatches.push(fields); } });
      await resumeAgent(w, plain.ctx);
      expect(plainPatches.some((f) => "refused" in f)).toBe(false);
    });
  });

  // R3-D10: the workspace path itself can have the shape <x>/lead-work/<name>.
  it("strong protection: an agent whose cwd is the workspace folder is not a role agent, also when that path ends in lead-work/<name>", async () => {
    strongOn();
    const data = await mkdtemp(join(tmpdir(), "chief-rolew-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    try {
      const odd = "/srv/lead-work/notes";
      const a = rec({ id: "wsa", repo: "", worktree: odd, cwd: odd, createdAt: 1 });
      const c = liveCtx([a], new Set(["wsa"]));
      inWs(c, odd);
      expect(await resumeAgent(a, c.ctx)).toBe("alive");
      expect(c.killed).toEqual([]);
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("flag on: a resumed lead gets leadSystemPrompt with its area's repos and charter", async () => {
    chiefOn();
    const data = await mkdtemp(join(tmpdir(), "chief-leadp-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    try {
      await mkdir(join(data, "leads", "app-shop"), { recursive: true });
      await writeFile(join(data, "leads", "app-shop", "charter.md"), "CHARTER-X\n");
      await writeFile(join(data, "areas.json"), JSON.stringify({ "app-shop": { repos: ["app-shop", "ui-kit"], leadId: "lead-app-shop" } }));
      const lead = rec({ id: "lead-app-shop", kind: "lead", area: "app-shop", repo: "", worktree: "/d/l", cwd: "/d/l", createdAt: 1 });
      const { ctx, spawned } = fakeCtx([lead]);
      await resumeAgent(lead, ctx);
      const a = spawned[0].args;
      const prompt = a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
      expect(prompt).toContain("You are the lead for the app-shop area");
      expect(prompt).toContain("CHARTER-X");
      expect(prompt).toContain("Spawn only in: app-shop, ui-kit.");
      expect(prompt).toContain(`Your memory lives in ${join(data, "leads", "app-shop", "memory")}.`);
      // A missing charter and areas.json never throw.
      await rm(join(data, "leads"), { recursive: true });
      await rm(join(data, "areas.json"));
      const again = fakeCtx([lead]);
      await resumeAgent(lead, again.ctx);
      expect(again.spawned[0].args.join(" ")).toContain("You are the lead for the app-shop area");
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("flag on: a resumed role lead gets the role's charter and the about text, read at each launch", async () => {
    chiefOn();
    const data = await mkdtemp(join(tmpdir(), "chief-leadr-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    try {
      const dir = join(data, "leads", "research");
      await mkdir(dir, { recursive: true });
      // A charter.md beside it is not the role lead's charter.
      await writeFile(join(dir, "charter.md"), "CHARTER-X\n");
      await writeFile(join(dir, "about.md"), "ABOUT-ONE");
      await writeFile(join(data, "areas.json"), JSON.stringify({ research: { repos: [], role: "research", leadId: "lead-research" } }));
      const lead = rec({ id: "lead-research", kind: "lead", area: "research", repo: "", worktree: "/d/l", cwd: "/d/l", createdAt: 1 });
      const promptOf = async () => {
        const { ctx, spawned } = fakeCtx([lead]);
        await resumeAgent(lead, ctx);
        const a = spawned[0].args;
        return a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
      };
      const role = roleById("research")!;
      const first = await promptOf();
      expect(first).toContain(roleCharter(role, "ABOUT-ONE"));
      expect(first).not.toContain("CHARTER-X");
      await writeFile(join(dir, "about.md"), "ABOUT-TWO");
      const second = await promptOf();
      expect(second).toContain(roleCharter(role, "ABOUT-TWO"));
      expect(second).not.toContain("ABOUT-ONE");
      // No about text: the role's charter alone.
      await rm(join(dir, "about.md"));
      expect(await promptOf()).toContain(role.charter);
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("flag on: a lead whose area fails AREA_RE gets the worker prompt, with one log line", async () => {
    chiefOn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const lead = rec({ id: "lead-x", kind: "lead", area: "../etc", repo: "", worktree: "/d/l", cwd: "/d/l", createdAt: 1 });
      const { ctx, spawned } = fakeCtx([lead]);
      await resumeAgent(lead, ctx);
      const a = spawned[0].args;
      expect(a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length)).not.toContain("You are the lead");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it("resume argv: --system-prompt-snapshot off right after the autonomy flag when on, absent when off", async () => {
    const r = rec({ id: "s1" });
    const off = fakeCtx([r]);
    await resumeAgent(r, off.ctx);
    expect(off.spawned[0].args).not.toContain("--system-prompt-snapshot");
    chiefOn();
    const on = fakeCtx([r]);
    await resumeAgent(r, on.ctx);
    const a = on.spawned[0].args;
    expect(a).toContain("--system-prompt-snapshot");
    const i = a.indexOf("--dangerously-skip-permissions");
    expect(a[i + 1]).toBe("--system-prompt-snapshot");
    expect(a[i + 2]).toBe("off");
  });

  it("flag off, default account: no env at all, so no CHOIBOT_* key", async () => {
    const plain = rec({ id: "p1" });
    const { ctx, spawned } = fakeCtx([plain]);
    await resumeAgent(plain, ctx);
    expect(spawned[0].env).toBeUndefined();
  });

  it("flag on: writes status idle, chiefRev and chiefAs in one store write", async () => {
    chiefOn();
    await withStore(async (store, dir) => {
      const r = rec({ id: "rv-on", chiefRev: CHIEF_PROMPT_REV, chiefAs: "console" });
      await store.save(r);
      const patch = vi.spyOn(store, "patch");
      const { ctx } = fakeCtx([r]);
      (ctx as { store: SessionStore }).store = store;
      await resumeAgent(r, ctx);
      expect(patch).toHaveBeenCalledTimes(1);
      // runModel: the --model of this start (no own model: the console's setting, Opus by default).
      expect(patch).toHaveBeenCalledWith("rv-on", { status: "idle", chiefRev: CHIEF_PROMPT_REV, chiefAs: "console", runModel: settingModel().model });
      expect((await rawRecord(dir, "rv-on")).chiefRev).toBe(CHIEF_PROMPT_REV);
      expect((await rawRecord(dir, "rv-on")).hookToken).toBe("t");
    });
  });

  // A record of another state (no rev, an older rev, another account): its start writes a new hook
  // token first, and the hook settings and the env carry that token, never the old one.
  for (const [what, over] of [
    ["no rev", {}], ["an older rev", { chiefRev: CHIEF_PROMPT_REV - 1, chiefAs: "console" }],
    ["another account", { chiefRev: CHIEF_PROMPT_REV, chiefAs: "agent" }],
  ] as const) {
    it(`flag on, a record of ${what}: a new hook token before the settings and the env`, async () => {
      chiefOn();
      await withStore(async (store, dir) => {
        const r = rec({ id: "rv-new", hookToken: "old-token", ...over });
        await store.save(r);
        const patch = vi.spyOn(store, "patch");
        const { ctx, spawned } = fakeCtx([r]);
        (ctx as { store: SessionStore }).store = store;
        const written: string[] = [];
        (ctx as { writeClaudeHookSettings?: (x: AgentRecord) => Promise<void> }).writeClaudeHookSettings = async (x) => { written.push(x.hookToken); };
        await resumeAgent(r, ctx);
        const raw = await rawRecord(dir, "rv-new");
        expect(raw.hookToken).not.toBe("old-token");
        expect(raw.hookToken).toMatch(/^[0-9a-f-]{36}$/);
        expect(patch.mock.calls[0]).toEqual(["rv-new", { hookToken: raw.hookToken }]);
        expect(written).toEqual([raw.hookToken]);
        expect(spawned[0].env).toMatchObject({ CHOIBOT_AGENT_ID: "rv-new", CHOIBOT_AGENT_PASS: raw.hookToken });
        expect(raw.chiefRev).toBe(CHIEF_PROMPT_REV);
        expect(raw.chiefAs).toBe("console");
      });
    });
  }

  // One start at a time per id: two starts of one stale record (e.g. the boot and the Resume
  // route) give one session and one new token, and the live session has the token of the record.
  it("flag on, two starts of one stale record at once: one start, one new token, the env has the record's token", async () => {
    chiefOn();
    await withStore(async (store, dir) => {
      const r = rec({ id: "rv-two", hookToken: "old-token" });
      await store.save(r);
      const patch = vi.spyOn(store, "patch");
      const { ctx, spawned } = fakeCtx([r]);
      (ctx as { store: SessionStore }).store = store;
      (ctx as unknown as { terminals: { has: (id: string) => boolean } }).terminals.has = (id) => spawned.some((s) => s.id === id);
      expect(await Promise.all([resumeAgent(r, ctx), resumeAgent(r, ctx)])).toEqual(["cold", "alive"]);
      expect(spawned).toHaveLength(1);
      const raw = await rawRecord(dir, "rv-two");
      expect(raw.hookToken).not.toBe("old-token");
      expect(patch.mock.calls.filter(([, p]) => "hookToken" in p)).toHaveLength(1);
      expect(spawned[0].env).toMatchObject({ CHOIBOT_AGENT_ID: "rv-two", CHOIBOT_AGENT_PASS: raw.hookToken });
    });
  });

  it("a start that fails does not stop the next start of that id; another id does not wait", async () => {
    chiefOn();
    await withStore(async (store) => {
      const a = rec({ id: "rv-fail", hookToken: "old-a" });
      const b = rec({ id: "rv-other", hookToken: "old-b" });
      await store.save(a);
      await store.save(b);
      const { ctx, spawned } = fakeCtx([a, b]);
      (ctx as { store: SessionStore }).store = store;
      let fail = true;
      let release!: () => void;
      const held = new Promise<void>((res) => { release = res; });
      (ctx as { writeClaudeHookSettings?: (x: AgentRecord) => Promise<void> }).writeClaudeHookSettings = async (x) => {
        if (x.id !== "rv-fail") return;
        await held;
        if (fail) { fail = false; throw new Error("no settings"); }
      };
      const first = resumeAgent(a, ctx);
      const second = resumeAgent(a, ctx);
      // rv-fail's first start is held: rv-other starts at once.
      expect(await resumeAgent(b, ctx)).toBe("cold");
      expect(spawned.map((s) => s.id)).toEqual(["rv-other"]);
      release();
      await expect(first).rejects.toThrow("no settings");
      expect(await second).toBe("cold");
      expect(spawned.map((s) => s.id)).toEqual(["rv-other", "rv-fail"]);
    });
  });

  it("flag off: the hook token stays", async () => {
    await withStore(async (store, dir) => {
      const r = rec({ id: "rv-keep", hookToken: "old-token", chiefRev: 1 });
      await store.save(r);
      const { ctx } = fakeCtx([r]);
      (ctx as { store: SessionStore }).store = store;
      await resumeAgent(r, ctx);
      expect((await rawRecord(dir, "rv-keep")).hookToken).toBe("old-token");
    });
  });

  it("flag off: clears a chiefRev left by an earlier flag-on launch from the record file", async () => {
    await withStore(async (store, dir) => {
      const r = rec({ id: "rv-off", status: "error", chiefRev: 1 });
      await store.save(r);
      expect(Object.keys(await rawRecord(dir, "rv-off"))).toContain("chiefRev");
      const { ctx } = fakeCtx([r]);
      (ctx as { store: SessionStore }).store = store;
      await resumeAgent(r, ctx);
      const raw = await rawRecord(dir, "rv-off");
      expect(Object.keys(raw)).not.toContain("chiefRev");
      expect(raw.status).toBe("idle");
    });
  });
});

// A console with two accounts whose core is not active at one boot and is active at the next.
// With the core not active the console sees no session of the second account, skips the leads and
// the Coordinator, and starts its own fleet master; that start clears chiefRev (recovery.ts: the
// rev is written only with chiefActive()). At the next boot with the core active, each live record
// that is not current (chiefaccount.ts chiefCurrent) is relaunched (relaunch.ts bootRelaunch). The
// start in between is a cold start or a resume (warm): both write the same fields.
describe("two accounts: the core not active at one boot, active at the next", () => {
  const TWO = { CHIEF_PERSISTENT_UID: "1002", CHIEF_AGENT_UID: "1001" };
  const ON = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999" };
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); setAgentHelper(false); });

  // A boot with the core active and CHIEF_PERSISTENT_UID unset writes the current rev for a fleet
  // master that runs as the workers' account; the old session of the second account is alive at
  // the next boot with the account set. The account in the record makes it stale.
  for (const warm of [false, true]) {
    it(`a boot without the second account, then with it: the fleet master is relaunched (${warm ? "a resume" : "a cold start"} between)`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "recovery-as-"));
      try {
        const store = new SessionStore(dir);
        vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(warm);
        await store.save(rec({
          id: "fleet-master", label: "fleet-master", kind: "fleet-master", repo: "", worktree: "/d/fm", cwd: "/d/fm",
          sessionId: "s-fm", status: "idle", createdAt: 1, hookToken: "tok-chief", chiefRev: CHIEF_PROMPT_REV, chiefAs: "chief",
        }));
        for (const [k, v] of Object.entries({ ...ON, CHIEF_AGENT_UID: "1001", AGENT_CLAUDE_CONFIG_DIR: "/home/agent/.claude", AGENT_CHIEF_CLAUDE_CONFIG_DIR: "/home/chief/.claude", AGENT_CHIEF_DTACH_DIR: "/run/chief-dtach" })) vi.stubEnv(k, v);
        setAgentHelper(true);

        // Boot 1: the core active, no second account. The session of the second account is not seen.
        const one = fakeCtx([]);
        (one.ctx as { store: SessionStore }).store = store;
        const r1 = await reconcileAgents(one.ctx);
        expect(warm ? r1.resumed : r1.cold).toEqual(["fleet-master"]);
        expect(one.spawned[0].args.some((w) => w.startsWith("--resume="))).toBe(warm);
        const after1 = await store.load("fleet-master");
        expect(after1?.chiefRev).toBe(CHIEF_PROMPT_REV);
        expect(after1?.chiefAs).toBe("agent");
        // Another account than the last start: a new hook token, in the env too.
        expect(after1?.hookToken).not.toBe("tok-chief");
        expect(one.spawned[0].env).toMatchObject({ CHOIBOT_AGENT_PASS: after1?.hookToken });

        // Boot 2: the second account set; its old session is alive and reattached.
        vi.stubEnv("CHIEF_PERSISTENT_UID", "1002");
        const two = fakeCtx([], new Set(["fleet-master"]));
        (two.ctx as { store: SessionStore }).store = store;
        const r2 = await reconcileAgents(two.ctx);
        expect(r2.alive).toEqual(["fleet-master"]);
        const relaunch = vi.fn(async (_id: string) => ({ outcome: "relaunched" as const }));
        expect(await bootRelaunch(r2.alive, { store, relaunch, retry: { arm: vi.fn() } })).toEqual(["fleet-master"]);
        expect(relaunch).toHaveBeenCalledWith("fleet-master");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  for (const warm of [false, true]) it(`a live record whose chiefRev is not current is relaunched; the start in between writes no rev (${warm ? "a resume" : "a cold start"})`, async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(warm);
    const dir = await mkdtemp(join(tmpdir(), "recovery-back-"));
    try {
      const store = new SessionStore(dir);
      const mk = (id: string, kind: AgentRecord["kind"], over: Partial<AgentRecord>) =>
        rec({ id, label: id, kind, repo: "", worktree: `/d/${id}`, cwd: `/d/${id}`, sessionId: `s-${id}`, status: "idle", createdAt: 1, ...over });
      // The fleet master was current before; the lead and the Coordinator were launched by an older console.
      for (const r of [
        mk("fleet-master", "fleet-master", { chiefRev: CHIEF_PROMPT_REV }),
        mk("lead-a", "lead", { area: "a", chiefRev: CHIEF_PROMPT_REV - 1 }),
        mk("coordinator", "coordinator", { chiefRev: CHIEF_PROMPT_REV - 1 }),
      ]) await store.save(r);
      for (const [k, v] of Object.entries(TWO)) vi.stubEnv(k, v);

      // Boot 1, the core not active: no session is seen; only the fleet master starts, as the console's.
      const off = fakeCtx([]);
      (off.ctx as { store: SessionStore }).store = store;
      const r1 = await reconcileAgents(off.ctx);
      expect(off.spawned.map((s) => s.id)).toEqual(["fleet-master"]);
      expect(warm ? r1.resumed : r1.cold).toEqual(["fleet-master"]);
      expect(off.spawned[0].args.some((w) => w.startsWith("--resume="))).toBe(warm);
      expect(r1.alive).toEqual([]);
      expect((await store.load("fleet-master"))?.chiefRev).toBeUndefined();
      expect((await store.load("lead-a"))?.chiefRev).toBe(CHIEF_PROMPT_REV - 1);
      expect((await store.load("coordinator"))?.chiefRev).toBe(CHIEF_PROMPT_REV - 1);

      // Boot 2, the core active: the three sessions of the second account are alive.
      for (const [k, v] of Object.entries(ON)) vi.stubEnv(k, v);
      const on = fakeCtx([], new Set(["fleet-master", "lead-a", "coordinator"]));
      (on.ctx as { store: SessionStore }).store = store;
      const r2 = await reconcileAgents(on.ctx);
      expect(on.spawned).toEqual([]);
      expect([...r2.alive].sort()).toEqual(["coordinator", "fleet-master", "lead-a"]);
      const relaunch = vi.fn(async (_id: string) => ({ outcome: "relaunched" as const }));
      const arm = vi.fn();
      const order = await bootRelaunch(r2.alive, { store, relaunch, retry: { arm } });
      expect(order[0]).toBe("fleet-master");
      expect([...order].sort()).toEqual(["coordinator", "fleet-master", "lead-a"]);
      expect(relaunch.mock.calls.map((c) => c[0])).toEqual(order);
      expect(arm).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// The persistent agents of a two-account console (chief/chiefaccount.ts runsAsChief) read no
// project sources: `--setting-sources user` in the argv and the AGENTS.md plugin set to CLAUDE.md
// files in the --settings file, on a cold start and on a resume. All other records: as before.
describe("resumeAgent: the project sources of the second account", () => {
  const TWO = {
    CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999",
    CHIEF_AGENT_UID: "4242", CHIEF_PERSISTENT_UID: "4343", AGENT_CLAUDE_CONFIG_DIR: "/home/agent/.claude",
    AGENT_CHIEF_CLAUDE_CONFIG_DIR: "/home/chief/.claude",
  };
  const tmps: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs(); setAgentHelper(false);
    while (tmps.length) await rm(tmps.pop()!, { recursive: true, force: true });
  });
  const stub = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); setAgentHelper(true); };
  const persistent = (id: string, kind: AgentRecord["kind"], dir: string) =>
    rec({ id, kind, label: id, repo: "", worktree: dir, cwd: dir, createdAt: 1, sessionId: "11111111-1111-4111-8111-111111111111", ...(kind === "lead" ? { area: "x" } : {}) });
  // The real prepare() (no hook seam): the settings file is the one the agent gets.
  async function start(r: AgentRecord, resumes: boolean, workspaceDir: string) {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(resumes);
    const { ctx, spawned } = fakeCtx([r]);
    const c = ctx as { claudeHooksPathFor?: unknown; writeClaudeHookSettings?: unknown; workspaceDir: string };
    delete c.claudeHooksPathFor; delete c.writeClaudeHookSettings; c.workspaceDir = workspaceDir;
    await resumeAgent(r, ctx);
    const a = spawned[0].args;
    const settings = JSON.parse(await readFile(a[a.indexOf("--settings") + 1], "utf8")) as Record<string, unknown>;
    return { a, settings };
  }
  async function dir(): Promise<string> { const d = await mkdtemp(join(tmpdir(), "recovery-src-")); tmps.push(d); return d; }

  for (const resumes of [false, true]) {
    it(`two accounts, ${resumes ? "a resume" : "a cold start"}: the fleet master, a lead and the Coordinator`, async () => {
      stub(TWO);
      for (const [id, kind] of [["fleet-master", "fleet-master"], ["lead-x", "lead"], ["coordinator", "coordinator"]] as const) {
        const { a, settings } = await start(persistent(id, kind, await dir()), resumes, await dir());
        const i = a.indexOf("--setting-sources");
        expect(a.slice(i - 2, i + 3)).toEqual(["--system-prompt-snapshot", "off", "--setting-sources", "user", "--settings"]);
        expect(a.some((w) => w.startsWith("--resume="))).toBe(resumes);
        expect(settings.pluginConfigs).toEqual(NO_AGENTS_MD);
        expect(settings.skipDangerousModePermissionPrompt).toBe(true);
      }
    });
  }

  it("two accounts: a worker reads its project sources as before", async () => {
    stub(TWO);
    for (const resumes of [false, true]) {
      const wt = await dir();
      const { a, settings } = await start(rec({ id: "8c1f2a5e-0000-4000-8000-000000000001", worktree: wt, cwd: wt }), resumes, await dir());
      expect(a).not.toContain("--setting-sources");
      expect(Object.keys(settings)).toEqual(["hooks", "env", "skipDangerousModePermissionPrompt"]);
    }
  });

  it("one account, or no separate agent uid: the persistent agents as before", async () => {
    // One account: hardened, the real prepare. No separate agent uid: not hardened (the seam).
    stub({ ...TWO, CHIEF_PERSISTENT_UID: "" });
    const { a, settings } = await start(persistent("fleet-master", "fleet-master", await dir()), true, await dir());
    expect(a).not.toContain("--setting-sources");
    expect(Object.keys(settings)).toEqual(["hooks", "env", "skipDangerousModePermissionPrompt"]);
    vi.unstubAllEnvs(); setAgentHelper(false);
    for (const [k, v] of Object.entries({ ...TWO, CHIEF_AGENT_UID: "" })) vi.stubEnv(k, v);
    for (const [id, kind] of [["fleet-master", "fleet-master"], ["lead-x", "lead"], ["coordinator", "coordinator"]] as const) {
      const r = persistent(id, kind, "/d/unused");
      const { ctx, spawned } = fakeCtx([r]);
      await resumeAgent(r, ctx);
      expect(spawned[0].args).not.toContain("--setting-sources");
    }
  });
});

describe("switchAccount", () => {
  const paths: AccountPaths = { root: "/acc", defaultDir: "/home/u/.claude", defaultClaudeJson: "/home/u/.claude.json" };

  // A fake terminal manager whose kill() ends the session a tick later, the
  // way the real one does (PTY exit + dtach socket removal are asynchronous).
  function liveTerminals(liveIds: Set<string>, socketIds = new Set<string>()) {
    const spawned: Spawned[] = [];
    const killed: string[] = [];
    return {
      spawned, killed,
      has: (id: string) => liveIds.has(id),
      hasSession: async (id: string) => socketIds.has(id),
      reattach: async () => null,
      kill: (id: string) => { killed.push(id); setTimeout(() => { liveIds.delete(id); socketIds.delete(id); }, 20); },
      spawn: (o: Spawned) => { liveIds.add(o.id); spawned.push(o); },
    };
  }

  function ctxWith(terminals: ReturnType<typeof liveTerminals>, patches: Array<Partial<AgentRecord>>, r?: AgentRecord) {
    return {
      port: 3100, workspaceDir: "/ws", accounts: paths,
      claudeHooksPathFor: () => "/tmp/h.json",
      writeClaudeHookSettings: async () => {},
      store: {
        list: async () => [], patch: async (_id: string, f: Partial<AgentRecord>) => { patches.push(f); },
        load: async () => (r ? Object.assign({}, r, ...patches) as AgentRecord : null),
      },
      terminals,
    } as unknown as RecoveryCtx;
  }

  it("records the account first, ends the live session, and relaunches under the new login", async () => {
    const r = rec({ id: "a1" });
    const t = liveTerminals(new Set(["a1"]));
    const patches: Array<Partial<AgentRecord>> = [];
    const outcome = await switchAccount(r, "work", ctxWith(t, patches, r));
    expect(outcome).toBe("cold"); // no session id → cold relaunch
    expect(t.killed).toEqual(["a1"]);
    expect(t.spawned).toHaveLength(1);
    expect(t.spawned[0].env).toEqual({ CLAUDE_CONFIG_DIR: "/acc/work" });
    expect(patches[0]).toEqual({ account: "work" });
  });

  it("treats a persisted-but-unattached session as live", async () => {
    const r = rec({ id: "a2", account: "work" });
    const t = liveTerminals(new Set(), new Set(["a2"]));
    const patches: Array<Partial<AgentRecord>> = [];
    await switchAccount(r, undefined, ctxWith(t, patches, r));
    expect(t.killed).toEqual(["a2"]);
    expect(t.spawned[0].env).toBeUndefined(); // back to the default login
    expect(patches[0]).toEqual({ account: undefined });
  });

  it("only patches a dead agent — no kill, no spawn", async () => {
    const r = rec({ id: "a3" });
    const t = liveTerminals(new Set());
    const patches: Array<Partial<AgentRecord>> = [];
    expect(await switchAccount(r, "work", ctxWith(t, patches))).toBe("patched");
    expect(t.killed).toEqual([]);
    expect(t.spawned).toEqual([]);
    expect(patches).toEqual([{ account: "work" }]);
  });
});

// The model of a start (agents/model.ts startModel): a worker moves to the setting at its next
// resume; a lead that resumes its session keeps the model it was saved on.
describe("resumeAgent model", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const modelOf = (a: string[]): string | null => (a.includes("--model") ? a[a.indexOf("--model") + 1] : null);
  const SID = "11111111-1111-4111-8111-111111111111";

  it("a worker: its own model, else the setting, fresh or on a resume of its session", async () => {
    vi.stubEnv("AGENT_MODEL", "sonnet");
    for (const resumes of [false, true]) {
      vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(resumes);
      const own = rec({ id: "m1", model: "fable", sessionId: SID });
      const none = rec({ id: "m2", sessionId: SID });
      const t = fakeCtx([own, none]);
      await resumeAgent(own, t.ctx);
      await resumeAgent(none, t.ctx);
      expect(t.spawned.map((x) => modelOf(x.args))).toEqual(["fable", "sonnet"]);
      expect(t.spawned[1].args.some((w) => w.startsWith("--resume="))).toBe(resumes);
    }
  });

  it("a start ends the wait for a new model", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const r = rec({ id: "m3", model: "haiku", sessionId: SID, modelWaits: true });
    const t = fakeCtx([r]);
    const patch = vi.spyOn(t.ctx.store, "patch");
    await resumeAgent(r, t.ctx);
    const last = patch.mock.calls.at(-1)![1];
    expect([last.runModel, "modelWaits" in last, last.modelWaits]).toEqual(["haiku", true, undefined]);
    // A start that read the record before the pick has the old model: the wait stays.
    const old = rec({ id: "m4", model: "opus", sessionId: SID });
    const t2 = fakeCtx([old]);
    const patch2 = vi.spyOn(t2.ctx.store, "patch");
    await resumeAgent(old, t2.ctx);
    expect(patch2.mock.calls.some(([, f]) => "modelWaits" in f)).toBe(false);
  });

  it("a lead: no flag when it resumes its session (it keeps its model); the setting on a fresh start", async () => {
    vi.stubEnv("AGENT_MODEL", "haiku");
    for (const [resumes, want] of [[true, null], [false, "haiku"]] as const) {
      vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(resumes);
      const lead = rec({ id: "lead-app", kind: "lead", sessionId: SID });
      const t = fakeCtx([lead]);
      await resumeAgent(lead, t.ctx);
      expect(modelOf(t.spawned[0].args)).toBe(want);
    }
  });
});

// The lead prompt as the launch makes it (masterPreset), not only as leadSystemPrompt makes it.
describe("masterPreset: the prompt of a lead at launch", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const opts = { cli: "C", brain: "## Master only\n- m [r_1]" };
  const DEV_WORDS = /\b(repos?|branch(es)?|pull requests?|PRs?|merge[sd]?|merge-pr)\b/i;
  // The issues paragraph of a code lead with repos goes in before the merge rule.
  const withIssues = (g: string): string => g.replace(`\n\n${NO_MERGE_RULE}`, `\n\n${leadIssuesPrompt("C")}\n\n${NO_MERGE_RULE}`);
  const golden = withIssues(readFileSync(join(__dirname, "..", "chief", "testdata", "golden", "lead-prompt-code.txt"), "utf8"));
  async function promptFor(areas: object, area: string, files: Record<string, string>, workspaceDir?: string): Promise<{ p: string; data: string }> {
    const data = await mkdtemp(join(tmpdir(), "chief-preset-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    await writeFile(join(data, "areas.json"), JSON.stringify(areas));
    await mkdir(join(data, "leads", area), { recursive: true });
    for (const [name, text] of Object.entries(files)) await writeFile(join(data, "leads", area, name), text);
    const lead = rec({ id: `lead-${area}`, kind: "lead", area, repo: "", worktree: "/d/l", cwd: "/d/l", createdAt: 1 });
    const preset = await masterPreset(lead, opts, workspaceDir);
    return { p: preset?.systemPrompt ?? "", data };
  }

  it("with the workspace dir: a role lead's prompt names its work folder and the spawn form, with no word of code work", async () => {
    const { p, data } = await promptFor({ research: { repos: [], role: "research", leadId: "lead-research" } }, "research", { "about.md": "We study a protocol." }, "/ws");
    try {
      expect(p).toContain(`Each worker starts in your work folder ${areaWorkDir("/ws", "research")} and writes its files there`);
      expect(p).toContain('{"title":"<2-5 words>","prompt":"..."}');
      expect(p).not.toContain("not available");
      expect(p.match(DEV_WORDS)).toBeNull();
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("strong protection: a lead with a role is refused at launch (a relaunch or a Resume does not pass ensureLead)", async () => {
    vi.stubEnv("CHIEF_ENABLED", "1");
    vi.stubEnv("CHIEF_USER_AUTH", "log");
    vi.stubEnv("CHIEF_CONSOLE_URL", "http://127.0.0.1:4999");
    vi.stubEnv("CHIEF_AGENT_UID", "1001");
    await expect(promptFor({ research: { repos: [], role: "research", leadId: "lead-research" } }, "research", {}, "/ws")).rejects.toThrow(ROLE_STRONG_ERR);
    const { p, data } = await promptFor({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" } }, "app-shop", { "charter.md": "Own the app.\n" }, "/ws");
    try {
      expect(p).toContain("You are the lead for the app-shop area");
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("with the workspace dir: a code lead's prompt is still the golden file", async () => {
    vi.stubEnv("AGENT_SPEC_FIRST", "0");
    const { p, data } = await promptFor({ "app-shop": { repos: ["app-shop", "ui-kit"], leadId: "lead-app-shop" } }, "app-shop", { "charter.md": "Own the app.\n" }, "/ws");
    try {
      expect(p).toBe(golden.replace("/chief/leads/app-shop/memory", join(data, "leads", "app-shop", "memory")));
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("a lead of a role area gets the role prompt: the rule against outward acts, no worker yet, no word of code work", async () => {
    const { p, data } = await promptFor({ research: { repos: [], role: "research", leadId: "lead-research" } }, "research", { "about.md": "We study a protocol." });
    try {
      expect(p).toContain(roleCharter(roleById("research")!, "We study a protocol."));
      expect(p).toContain(NO_OUTWARD_RULE);
      expect(p).not.toContain(NO_MERGE_RULE);
      expect(p).toContain("Workers for this role are not available on this console yet");
      expect(p.match(DEV_WORDS)).toBeNull();
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  it("a lead of a code area gets today's prompt: equal to the golden file", async () => {
    vi.stubEnv("AGENT_SPEC_FIRST", "0");
    const { p, data } = await promptFor({ "app-shop": { repos: ["app-shop", "ui-kit"], leadId: "lead-app-shop" } }, "app-shop", { "charter.md": "Own the app.\n" });
    try {
      expect(p).toBe(golden.replace("/chief/leads/app-shop/memory", join(data, "leads", "app-shop", "memory")));
    } finally { await rm(data, { recursive: true, force: true }); }
  });

  // The build method (agents/method.ts) is on with no AGENT_SPEC_FIRST key: the code lead gets
  // its text; a role lead does not.
  it("with no AGENT_SPEC_FIRST key: a code lead's prompt is the method golden file; a role lead's has no build method", async () => {
    const methodGolden = withIssues(readFileSync(join(__dirname, "..", "chief", "testdata", "golden", "lead-prompt-code-method.txt"), "utf8"));
    const { p, data } = await promptFor({ "app-shop": { repos: ["app-shop", "ui-kit"], leadId: "lead-app-shop" } }, "app-shop", { "charter.md": "Own the app.\n" });
    try {
      expect(p).toBe(methodGolden.replace("/chief/leads/app-shop/memory", join(data, "leads", "app-shop", "memory")));
    } finally { await rm(data, { recursive: true, force: true }); }
    const role = await promptFor({ research: { repos: [], role: "research", leadId: "lead-research" } }, "research", { "about.md": "We study a protocol." }, "/ws");
    try {
      expect(role.p).toContain("You are the lead for the research area");
      expect(role.p).not.toContain("## Build method");
    } finally { await rm(role.data, { recursive: true, force: true }); }
  });
});

// A lead with no terminal (AGENT_HEADLESS_LEADS, headless/wiring.ts): resumeAgent decides its host
// at each start (wantedHost). The wiring's launch is a spy: no program runs here.
describe("resumeAgent: the host of a lead", () => {
  let dir = "";
  afterEach(async () => {
    endHeadless();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });
  const lead = (over: Partial<AgentRecord> = {}) =>
    rec({ id: "lead-a", kind: "lead", area: "a", repo: "", worktree: "/d/l", cwd: "/d/l", sessionId: "SID", createdAt: 1, ...over });
  async function folders() {
    dir = await mkdtemp(join(tmpdir(), "recovery-headless-"));
    return { runDir: join(dir, "run"), stateDir: join(dir, "state"), unitPrefix: "choibot-test-rl-" };
  }
  async function wiring(o: { workers?: boolean; leads?: boolean; chief?: boolean; told?: Array<[string, string]>; quick?: Array<[string, boolean]> }) {
    const host = await folders();
    const w = initHeadless({
      agentEnv: (_id, extra) => ({ ...(extra ?? {}) }), onExit: () => {}, load: async () => null,
      postHook: async () => {}, tellUser: (id, text) => { o.told?.push([id, text]); }, log: () => {},
      host, chiefStateDir: join(dir, "chief-state"),
      accounts: { agent: new LocalTransport({ runDir: host.runDir, unitPrefix: host.unitPrefix }) },
      workers: o.workers ?? false, leads: o.leads ?? false, chief: o.chief ?? false,
      quickEnd: async (id, quick) => { o.quick?.push([id, quick]); },
    });
    const launch = vi.spyOn(w, "launch").mockResolvedValue("started");
    vi.spyOn(w, "first").mockResolvedValue();
    return { w, host, launch };
  }
  function patchesOf(ctx: RecoveryCtx): Array<Partial<AgentRecord>> {
    const out: Array<Partial<AgentRecord>> = [];
    (ctx.store as unknown as { patch: unknown }).patch = async (_id: string, p: Partial<AgentRecord>) => { out.push(p); };
    return out;
  }

  it("a lead with no terminal whose start fails goes to error with a quick end, also at its first start with no terminal, unless another console holds it or the console stops", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const quick: Array<[string, boolean]> = [];
    const { launch } = await wiring({ leads: true, quick });
    for (const [over, why, error] of [
      [{ host: "headless" }, "the worker lead-a did not start: refused", true],
      [{ host: "headless" }, "another console holds the worker lead-a", false],
      [{ host: "headless" }, "the worker lead-a did not start: the console stops", false],
      // Its first start with no terminal (the record says terminal): the same "error".
      [{}, "the worker lead-a did not start: refused", true],
    ] as const) {
      quick.length = 0;
      launch.mockRejectedValueOnce(new Error(why));
      const t = fakeCtx([lead(over)]);
      const patches = patchesOf(t.ctx);
      await expect(resumeAgent(lead(over), t.ctx)).rejects.toThrow(why);
      expect(patches.some((p) => p.status === "error")).toBe(error);
      expect(quick).toEqual(error ? [["lead-a", true]] : []);
      expect(t.spawned).toEqual([]);
    }
  });

  // The fleet master and the Coordinator follow the rules of a lead, behind their own switch.
  const chiefRec = (kind: "fleet-master" | "coordinator", over: Partial<AgentRecord> = {}) =>
    rec({ id: kind === "fleet-master" ? "fleet-master" : "coordinator", kind, repo: "", worktree: "/d/m", cwd: "/d/m", sessionId: "SID", createdAt: 1, ...over });

  it("the fleet master and the Coordinator: the chief switch on starts them with no terminal; off (or only the leads' switch) keeps the terminal", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    for (const kind of ["fleet-master", "coordinator"] as const) {
      const { launch } = await wiring({ chief: true });
      const t = fakeCtx([chiefRec(kind)]);
      const patches = patchesOf(t.ctx);
      expect(await resumeAgent(chiefRec(kind), t.ctx)).toBe("resumed");
      expect(t.spawned).toEqual([]);
      expect(launch.mock.calls[0][1].args).toEqual(expect.arrayContaining(["--resume=SID", ...LEAD_STREAM_FLAGS]));
      expect(patches.some((p) => p.host === "headless")).toBe(true);
      endHeadless();
      const off = await wiring({ leads: true, workers: true });
      const t2 = fakeCtx([chiefRec(kind)]);
      expect(await resumeAgent(chiefRec(kind), t2.ctx)).toBe("resumed");
      expect(off.launch).not.toHaveBeenCalled();
      expect(t2.spawned.map((x) => x.args.includes("--resume=SID"))).toEqual([true]);
      endHeadless();
    }
  });

  it("the fleet master and the Coordinator: a first start with no terminal that throws gives \"error\" and a quick end", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    for (const kind of ["fleet-master", "coordinator"] as const) {
      const quick: Array<[string, boolean]> = [];
      const { launch } = await wiring({ chief: true, quick });
      launch.mockRejectedValueOnce(new Error("refused"));
      const t = fakeCtx([chiefRec(kind)]);
      const patches = patchesOf(t.ctx);
      await expect(resumeAgent(chiefRec(kind), t.ctx)).rejects.toThrow("refused");
      expect(patches.some((p) => p.status === "error")).toBe(true);
      expect(quick).toEqual([[chiefRec(kind).id, true]]);
      expect(t.spawned).toEqual([]);
      endHeadless();
    }
  });

  it("the fleet master moves both ways with the same session: to no terminal with the chief switch, back to the terminal with it off", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { launch } = await wiring({ chief: true });
    const t = fakeCtx([chiefRec("fleet-master")]);
    patchesOf(t.ctx);
    expect(await resumeAgent(chiefRec("fleet-master"), t.ctx)).toBe("resumed");
    expect(launch.mock.calls[0][1].args).toEqual(expect.arrayContaining(["--resume=SID"]));
    // moveLeadHost takes it (a master that does not live: the choice for its next start).
    expect(await moveLeadHost(chiefRec("fleet-master"), "headless", t.ctx)).toEqual({ ok: true, next: true });
    endHeadless();
    const { host, launch: l2 } = await wiring({ workers: true, leads: true });
    mkdirSync(join(host.runDir, "fleet-master"), { recursive: true });
    const back = fakeCtx([chiefRec("fleet-master", { host: "headless" })]);
    const patches = patchesOf(back.ctx);
    expect(await resumeAgent(chiefRec("fleet-master", { host: "headless" }), back.ctx)).toBe("resumed");
    expect(l2).not.toHaveBeenCalled();
    expect(back.spawned.map((x) => [x.args.includes("--resume=SID"), x.args.includes(LEAD_STREAM_FLAGS[0])])).toEqual([[true, false]]);
    expect(patches.some((p) => "host" in p && p.host === undefined)).toBe(true);
    expect(existsSync(join(host.runDir, "fleet-master"))).toBe(false);
    // The move to no terminal with the switch off says why, in the switch's words.
    expect(await moveLeadHost(chiefRec("fleet-master"), "headless", back.ctx)).toEqual({ ok: false, why: WHY_TERMINAL.chiefOff });
    // A worker never moves.
    expect((await moveLeadHost(rec({ id: "w1" }), "headless", back.ctx)).ok).toBe(false);
  });

  it("a lead with LEADS=1 starts headless with --resume and LEAD_STREAM_FLAGS", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    // The terminal launch of the same lead (no wiring): its args are the reference.
    const term = fakeCtx([lead()]);
    expect(await resumeAgent(lead(), term.ctx)).toBe("resumed");
    const terminalArgs = term.spawned[0].args;
    expect(terminalArgs).toEqual(expect.arrayContaining(["--resume=SID", "--settings", "/tmp/h.json"]));
    const { launch } = await wiring({ leads: true });
    const t = fakeCtx([lead()]);
    const patches = patchesOf(t.ctx);
    expect(await resumeAgent(lead(), t.ctx)).toBe("resumed");
    expect(t.spawned).toEqual([]);
    expect(launch).toHaveBeenCalledTimes(1);
    const o = launch.mock.calls[0][1];
    expect(o.args).toEqual([...terminalArgs, ...LEAD_STREAM_FLAGS]);
    expect(o.command).toBe(claudeRuntime.bin());
    expect(o.settingsPath).toBe("/tmp/h.json");
    expect(o.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("1");
    expect(patches.some((p) => p.host === "headless")).toBe(true);
  });

  it("the helper's 78 at the start (launch gives \"no-sign-in\"): \"waits\", no idle patch and no first message; held() gets the id and the task", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const { w, launch } = await wiring({ leads: true });
    launch.mockResolvedValueOnce("no-sign-in");
    const held = vi.spyOn(w, "held").mockImplementation(() => {});
    const t = fakeCtx([lead({ host: "headless" })]);
    const patches = patchesOf(t.ctx);
    expect(await resumeAgent(lead({ host: "headless" }), t.ctx, { prompt: "the task" })).toBe("waits");
    expect(held.mock.calls).toEqual([["lead-a", "the task"]]);
    expect(w.first).not.toHaveBeenCalled();
    expect(patches.some((p) => p.status === "idle" || p.status === "running")).toBe(false);
    expect(t.spawned).toEqual([]);
  });

  it("both SessionStart commands of a lead with no terminal: the same settings file as its terminal start, its own id and pass in the env", async () => {
    vi.stubEnv("CHIEF_ENABLED", "1");
    vi.stubEnv("CHIEF_USER_AUTH", "log");
    vi.stubEnv("CHIEF_CONSOLE_URL", "http://127.0.0.1:4999");
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const one = () => lead({ hookToken: "tok-lead-a", chiefRev: CHIEF_PROMPT_REV, chiefAs: "console" });
    const term = fakeCtx([one()]);
    await resumeAgent(one(), term.ctx);
    const { launch } = await wiring({ leads: true });
    const t = fakeCtx([one()]);
    patchesOf(t.ctx);
    await resumeAgent(one(), t.ctx);
    expect(launch).toHaveBeenCalledTimes(1);
    const o = launch.mock.calls[0][1];
    expect(o.settingsPath).toBe("/tmp/h.json");
    expect(term.spawned[0].args).toEqual(expect.arrayContaining(["--settings", o.settingsPath]));
    expect(o.env).toMatchObject({ CHOIBOT_AGENT_ID: "lead-a", CHOIBOT_AGENT_PASS: "tok-lead-a" });
    expect(term.spawned[0].env).toMatchObject({ CHOIBOT_AGENT_ID: "lead-a", CHOIBOT_AGENT_PASS: "tok-lead-a" });
  });

  it("a removed lead never starts through the host: no launch, no move to no terminal, no offer of the move", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const { launch } = await wiring({ leads: true });
    for (const host of [undefined, "headless" as const]) {
      const gone = lead({ removedAt: 5, host });
      const t = fakeCtx([gone]);
      const patches = patchesOf(t.ctx);
      await expect(resumeAgent(gone, t.ctx)).rejects.toThrow(LEAD_REMOVED_ERR);
      expect(await moveLeadHost(gone, "headless", t.ctx)).toEqual({ ok: false, why: LEAD_REMOVED_ERR });
      expect(t.spawned).toEqual([]);
      expect(patches).toEqual([]);
    }
    expect(noTerminalOffer(lead({ removedAt: 5 }))).toEqual({ why: LEAD_REMOVED_ERR });
    expect(launch).not.toHaveBeenCalled();
  });

  it("LEADS=0 moves a headless lead back to the terminal with the same session", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // No wiring: the stop of the left scope goes through the host of no wiring, on test folders.
    const host = await folders();
    setHeadlessOffHost(host);
    mkdirSync(join(host.runDir, "lead-a"), { recursive: true });
    const t = fakeCtx([lead({ host: "headless" })]);
    const patches = patchesOf(t.ctx);
    expect(await resumeAgent(lead({ host: "headless" }), t.ctx)).toBe("resumed");
    expect(t.spawned).toHaveLength(1);
    expect(t.spawned[0].args).toEqual(expect.arrayContaining(["--resume=SID"]));
    expect(t.spawned[0].args).not.toContain(LEAD_STREAM_FLAGS[0]);
    expect(patches.some((p) => "host" in p && p.host === undefined)).toBe(true);
    expect(existsSync(join(host.runDir, "lead-a"))).toBe(false);
    endHeadless();
    // A wiring of the workers only (the leads' switch off): its host stops and removes the scope.
    const { host: h2, launch } = await wiring({ workers: true });
    mkdirSync(join(h2.runDir, "lead-a"), { recursive: true });
    const t2 = fakeCtx([lead({ host: "headless" })]);
    const patches2 = patchesOf(t2.ctx);
    expect(await resumeAgent(lead({ host: "headless" }), t2.ctx)).toBe("resumed");
    expect(launch).not.toHaveBeenCalled();
    expect(t2.spawned.map((x) => x.args.includes("--resume=SID"))).toEqual([true]);
    expect(patches2.some((p) => "host" in p && p.host === undefined)).toBe(true);
    expect(existsSync(join(h2.runDir, "lead-a"))).toBe(false);
  });

  // The way back (the three keys 0) with a run left: setupHeadless still makes the wiring. A live
  // lead or fleet master in its turn goes on: no stop, "alive", and the boot move waits while it
  // runs. A worker whose run ended starts in a terminal on its session, not headless again.
  it("the three switches off with a run left: a live lead or fleet master in a turn is alive and not stopped, the boot move waits, an ended worker starts in a terminal", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const off = { AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0" };
    for (const [k, v] of Object.entries(off)) vi.stubEnv(k, v);
    const host = await folders();
    const deps = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: () => {}, host, chiefStateDir: join(dir, "chief-state") };
    const { wiring: w } = await setupHeadless({ env: off, deps, scopeProbe: async () => ({ ok: true as const }), left: async () => true });
    expect(w?.switchesOff).toBe(true);
    const launch = vi.spyOn(w!, "launch");
    const stop = vi.spyOn(HeadlessHost.prototype, "stopAsWriter");
    const live = new Set(["lead-a", "fleet-master"]);
    vi.spyOn(HeadlessHost.prototype, "has").mockImplementation((id: string) => live.has(id));
    vi.spyOn(w!, "inTurn").mockReturnValue(true);
    for (const r of [lead({ host: "headless", status: "running" }), chiefRec("fleet-master", { host: "headless", status: "running" })]) {
      mkdirSync(join(host.runDir, r.id), { recursive: true });
      const t = fakeCtx([r]);
      const patches = patchesOf(t.ctx);
      expect(await resumeAgent(r, t.ctx)).toBe("alive");
      expect(t.spawned).toEqual([]);
      expect(patches).toEqual([]);
      // The boot move: not while the record says running. A record that says idle (the hook of
      // its turn was lost) with a turn on the wiring: the relaunch's `when` says no.
      let cur = r;
      const whens: boolean[] = [];
      const store = { ...t.ctx.store, load: async () => cur };
      const relaunchLead = vi.fn(async (_id: string, when: (x: AgentRecord, busy: boolean) => Promise<boolean>) => {
        whens.push(await when(cur, false));
        return { outcome: "retry-on-idle" };
      });
      const d = { store, recoveryCtx: { ...t.ctx, store, relaunchLead } } as unknown as Parameters<typeof moveAtBoot>[0];
      // Its loop of checks waits (a sleep that never ends); each part ends its loop.
      const o = { sleep: () => new Promise<void>(() => {}) };
      await moveAtBoot(d, r.id, o);
      expect(relaunchLead).not.toHaveBeenCalled();
      endBootMoves();
      cur = { ...r, status: "idle" };
      await moveAtBoot(d, r.id, o);
      expect(whens).toEqual([false]);
      endBootMoves();
      expect(existsSync(join(host.runDir, r.id))).toBe(true);
    }
    expect(stop).not.toHaveBeenCalled();
    // A headless worker whose run ended: its left scope is stopped, then a terminal on its session.
    const worker = rec({ id: "w-ended", host: "headless", sessionId: "SID", repo: "", worktree: "/d/w", cwd: "/d/w" });
    mkdirSync(join(host.runDir, worker.id), { recursive: true });
    const t = fakeCtx([worker]);
    const patches = patchesOf(t.ctx);
    expect(await resumeAgent(worker, t.ctx)).toBe("resumed");
    expect(launch).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(t.spawned.map((x) => x.args.includes("--resume=SID"))).toEqual([true]);
    expect(patches.some((p) => "host" in p && p.host === undefined)).toBe(true);
  });

  // A lead that ran with no terminal and stopped, with one message that its program did not take.
  function leftLead(host: { runDir: string; stateDir: string }, text = "hello lead") {
    mkdirSync(join(host.runDir, "lead-a"), { recursive: true });
    mkdirSync(join(host.stateDir, "lead-a"), { recursive: true });
    new SendLog(join(host.stateDir, "lead-a", "sendlog.json")).add(text);
  }
  const NOT_RESENT = `Not sent again after a restart: "hello lead". Send it again if it is still needed.`;

  it("a stopped headless lead with an open message starts in its terminal: the user gets the notResent words for it, once (no wiring, and a wiring)", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // No wiring (all switches off): the words go through the tellUser of setupHeadless.
    const host = await folders();
    setHeadlessOffHost(host);
    const told: Array<[string, string]> = [];
    const deps = {
      agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {},
      tellUser: (id: string, text: string) => { told.push([id, text]); }, log: () => {}, host, chiefStateDir: join(dir, "chief-state"),
    };
    const off = { AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0" };
    expect(await setupHeadless({ env: off, deps })).toEqual({ wiring: null, warning: null });
    leftLead(host);
    const t = fakeCtx([lead({ host: "headless" })]);
    expect(await resumeAgent(lead({ host: "headless" }), t.ctx)).toBe("resumed");
    expect(t.spawned).toHaveLength(1);
    expect(told).toEqual([["lead-a", NOT_RESENT]]);
    expect(existsSync(join(host.stateDir, "lead-a"))).toBe(false);
    // The next start (its record has no host now): no second report.
    const t1 = fakeCtx([lead()]);
    expect(await resumeAgent(lead(), t1.ctx)).toBe("resumed");
    expect(told).toHaveLength(1);
    endHeadless();
    // A wiring of the workers only (the leads' switch off): the wiring's words.
    const told2: Array<[string, string]> = [];
    const { host: h2 } = await wiring({ workers: true, told: told2 });
    leftLead(h2);
    const t2 = fakeCtx([lead({ host: "headless" })]);
    expect(await resumeAgent(lead({ host: "headless" }), t2.ctx)).toBe("resumed");
    expect(t2.spawned).toHaveLength(1);
    expect(told2).toEqual([["lead-a", NOT_RESENT]]);
    const t3 = fakeCtx([lead()]);
    expect(await resumeAgent(lead(), t3.ctx)).toBe("resumed");
    expect(told2).toHaveLength(1);
  });

  // A stop that fails (another console holds the lead, or its program did not stop), with the
  // wiring and with none: no terminal, the plain reason on the lead, one warn line, nothing goes.
  for (const [result, reason] of [
    ["held", "Another console holds this lead. Try again when that console has stopped."],
    ["failed", "The lead's run with no terminal did not stop, so it does not start in its terminal. See the console's log."],
  ] as const) {
    for (const withWiring of [true, false]) {
      it(`a stop that gives ${result} (${withWiring ? "a wiring" : "no wiring"}): no terminal starts, the plain reason, one warn line`, async () => {
        vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const stop = vi.spyOn(HeadlessHost.prototype, "stopAsWriter").mockResolvedValue(result);
        const told: Array<[string, string]> = [];
        let host: { runDir: string; stateDir: string };
        if (withWiring) host = (await wiring({ workers: true, told })).host;
        else { host = await folders(); setHeadlessOffHost(host); }
        leftLead(host);
        const t = fakeCtx([lead({ host: "headless" })]);
        const patches = patchesOf(t.ctx);
        await expect(resumeAgent(lead({ host: "headless" }), t.ctx)).rejects.toThrow(reason);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(t.spawned).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toMatch(/^\[leads\] lead-a: not started in its terminal: its run with no terminal did not end \(/);
        expect(patches.some((p) => "host" in p)).toBe(false);
        expect(patches.some((p) => p.status === "error")).toBe(result === "failed");
        expect(told).toEqual([]);
        expect(existsSync(join(host.stateDir, "lead-a", "sendlog.json"))).toBe(true);
      });
    }
  }

  it("terminal:true keeps the terminal with LEADS=1", async () => {
    vi.spyOn(claudeRuntime, "canResume").mockResolvedValue(true);
    const { launch } = await wiring({ leads: true });
    const t = fakeCtx([lead({ terminal: true })]);
    const patches = patchesOf(t.ctx);
    expect(await resumeAgent(lead({ terminal: true }), t.ctx)).toBe("resumed");
    expect(launch).not.toHaveBeenCalled();
    expect(t.spawned).toHaveLength(1);
    expect(t.spawned[0].args).toEqual(expect.arrayContaining(["--resume=SID"]));
    expect(patches.some((p) => p.host === "headless")).toBe(false);
  });
});

// The item "Run with no terminal" of a lead's pane (GET /api/leads: the row's noTerminal). It comes
// from the reason of the move itself (moveLeadHost): the page shows no move that cannot happen.
describe("noTerminalOffer: the move to no terminal as the leads row gives it", () => {
  let dir = "";
  afterEach(async () => {
    endHeadless();
    vi.unstubAllEnvs();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });
  const lead = (over: Partial<AgentRecord> = {}) => rec({ id: "lead-a", kind: "lead", area: "a", ...over });
  async function wiring(leads: boolean, chief?: "helper") {
    dir = await mkdtemp(join(tmpdir(), "recovery-offer-"));
    const host = { runDir: join(dir, "run"), stateDir: join(dir, "state"), unitPrefix: "choibot-test-offer-" };
    const agent = new LocalTransport({ runDir: host.runDir, unitPrefix: host.unitPrefix });
    const second = chief ? new HelperTransport({
      exec: { sudo: "/made-up/sudo", helper: "/made-up/helper", uid: 4243 }, stateDir: join(dir, "c-state"), unitPrefix: "agent-headless-", onData: () => {},
    }) : undefined;
    return initHeadless({
      agentEnv: (_id, extra) => ({ ...(extra ?? {}) }), onExit: () => {}, load: async () => null,
      postHook: async () => {}, tellUser: () => {}, log: () => {}, host, chiefStateDir: join(dir, "chief-state"),
      accounts: { agent, ...(second ? { chief: second } : {}) }, workers: false, leads, chief: false,
    });
  }
  // The answer of the move itself, for the same record.
  const moveWhy = async (r: AgentRecord) => {
    const out = await moveLeadHost(r, "headless", fakeCtx([r]).ctx);
    return out.ok ? null : out.why;
  };

  it("the switch of the leads off: no item, with or without a wiring, whatever the lead's state", async () => {
    vi.stubEnv("AGENT_HEADLESS_LEADS", "0");
    for (const r of [lead(), lead({ status: "running" }), lead({ terminal: true })]) expect(noTerminalOffer(r)).toBeNull();
    expect(await moveWhy(lead())).toBe(WHY_TERMINAL.leadsOff);
    await wiring(false);
    for (const r of [lead(), lead({ status: "running" })]) expect(noTerminalOffer(r)).toBeNull();
    expect(await moveWhy(lead())).toBe(WHY_TERMINAL.leadsOff);
  });

  it("the switch on: an item; its reason is the move's own reason, none when the move can happen", async () => {
    await wiring(true);
    expect(noTerminalOffer(lead())).toEqual({});
    expect(noTerminalOffer(lead({ terminal: true }))).toEqual({});
    expect(await moveWhy(lead({ terminal: true }))).toBeNull();
    for (const [r, why] of [
      [lead({ status: "running" }), MOVE_IDLE_ERR],
      [lead({ runtime: "codex" }), WHY_TERMINAL.notClaude],
    ] as const) {
      expect(noTerminalOffer(r)).toEqual({ why });
      expect(await moveWhy(r)).toBe(why);
    }
    // A lead with no terminal already, a worker, the master: no item.
    expect(noTerminalOffer(lead({ host: "headless" }))).toBeNull();
    expect(noTerminalOffer(rec({ id: "w1" }))).toBeNull();
    expect(noTerminalOffer(rec({ id: "fleet-master", kind: "fleet-master" }))).toBeNull();
  });

  it("the record read under the relaunch's lock has a sub-agent at work: the move waits, nothing is killed", async () => {
    await wiring(true);
    const r = lead();
    const cur = lead({ status: "idle", bg: [{ id: "s", kind: "sub", at: Date.now() }] });
    const killed: string[] = [];
    const ctx = {
      ...fakeCtx([r]).ctx,
      store: { list: async () => [cur], load: async () => cur, patch: async () => {} },
      terminals: { has: () => true, reattach: async () => null, spawn: () => {}, kill: (id: string) => { killed.push(id); }, lastInputAt: () => undefined, lastOutputAt: () => undefined },
      hub: { subscribe: () => () => {} }, relaunching: new Set<string>(), onRelaunch: () => {}, ensureFleet: async () => "",
      masterHasDraft: () => false, afterRelaunch: async () => {}, now: () => 1_000_000, waitGone: async () => true, resume: async () => {},
    } as unknown as ChiefRelaunchCtx;
    ctx.relaunchLead = (id, when) => restartSession(id, ctx, { when });
    expect(await moveLeadHost(r, "headless", ctx)).toEqual({ ok: false, why: MOVE_IDLE_ERR });
    expect(killed).toEqual([]);
  });

  it("a lead with a sub-agent at work: the move says it waits for idle; an old command or no bg does not hold it", async () => {
    await wiring(true);
    const sub = lead({ status: "idle", bg: [{ id: "s", kind: "sub", at: Date.now() }] });
    expect(noTerminalOffer(sub)).toEqual({ why: MOVE_IDLE_ERR });
    expect(await moveLeadHost(sub, "headless", fakeCtx([sub]).ctx)).toEqual({ ok: false, why: MOVE_IDLE_ERR });
    const old = lead({ status: "idle", bg: [{ id: "c", kind: "cmd", at: Date.now() - 61 * 60_000 }] });
    expect(noTerminalOffer(old)).toEqual({});
    expect(noTerminalOffer(lead({ status: "idle", bg: [] }))).toEqual({});
  });

  // One idle rule: the move's (busyNow under the relaunch: input within 5 s, output within 10 s).
  // The leads row comes each 5 s and cannot follow those windows, so the item stays on for an idle
  // lead; a tap in such a window gets the move's 409 reason (the pane's one status line).
  it("an idle lead with recent input or output: the item is on; the move says it waits for idle, and goes once the lead is quiet", async () => {
    await wiring(true);
    let now = 1_000_000;
    const r = lead();
    const at: { input?: number; output?: number } = { input: now - 1_000 };
    const killed: string[] = [];
    const ctx = {
      ...fakeCtx([r]).ctx,
      store: { list: async () => [r], load: async () => r, patch: async () => {} },
      terminals: {
        has: () => true, reattach: async () => null, spawn: () => {}, kill: (id: string) => { killed.push(id); },
        lastInputAt: () => at.input, lastOutputAt: () => at.output,
      },
      hub: { subscribe: () => () => {} }, relaunching: new Set<string>(), onRelaunch: () => {}, ensureFleet: async () => "",
      masterHasDraft: () => false, afterRelaunch: async () => {}, now: () => now, waitGone: async () => true, resume: async () => {},
    } as unknown as ChiefRelaunchCtx;
    ctx.relaunchLead = (id, when) => restartSession(id, ctx, { when });
    expect(noTerminalOffer(r)).toEqual({});
    expect(await moveLeadHost(r, "headless", ctx)).toEqual({ ok: false, why: MOVE_IDLE_ERR });
    at.input = undefined;
    at.output = now - 9_000;
    expect(noTerminalOffer(r)).toEqual({});
    expect(await moveLeadHost(r, "headless", ctx)).toEqual({ ok: false, why: MOVE_IDLE_ERR });
    expect(killed).toEqual([]);
    now += 2_000;
    expect(await moveLeadHost(r, "headless", ctx)).toEqual({ ok: true });
    expect(killed).toEqual(["lead-a"]);
  });

  // Another move (the user's) took the lock first and moved the lead: under the lock its host is
  // not the one that this move read, so this move does not restart it a second time.
  it("a move whose agent changed host while it waited for the lock: no second restart", async () => {
    await wiring(true);
    const r = lead();
    const t = fakeCtx([r]);
    const killed: string[] = [];
    let other = false;
    const ctx = {
      ...t.ctx,
      store: { list: async () => [r], load: async () => r, patch: async () => {} },
      terminals: { has: () => true, reattach: async () => null, spawn: () => {}, kill: (id: string) => { killed.push(id); } },
      relaunchLead: async (id: string, when: (x: AgentRecord, busy: boolean) => Promise<boolean>) => {
        // The other move ends before this one gets the lock: the lead runs with no terminal now.
        const off = other ? addHost({ owns: (x) => x === id, has: () => true, hasSession: async () => true, reattach: async () => true, inputReady: () => true, kill: () => {}, send: async () => "sent" }) : () => {};
        try {
          if (!(await when(r, false))) return { outcome: "retry-on-idle" };
          killed.push(id);
          return { outcome: "relaunched" };
        } finally { off(); }
      },
    } as unknown as RecoveryCtx;
    other = true;
    expect(await moveLeadHost(r, "headless", ctx, { boot: true })).toEqual({ ok: false, why: MOVE_IDLE_ERR });
    expect(killed).toEqual([]);
    other = false;
    expect(await moveLeadHost(r, "headless", ctx, { boot: true })).toEqual({ ok: true });
    expect(killed).toEqual(["lead-a"]);
  });

  it("the switch on with no wiring (no helper for the leads): the item with that reason, as the move says", async () => {
    vi.stubEnv("AGENT_HEADLESS_LEADS", "1");
    expect(noTerminalOffer(lead())).toEqual({ why: WHY_TERMINAL.noHelper });
    expect(await moveWhy(lead())).toBe(WHY_TERMINAL.noHelper);
  });

  it("the switches on and basic protection with no user scope: a wiring that holds new starts, the lead starts in a terminal, the item with that reason", async () => {
    vi.stubEnv("AGENT_HEADLESS", "1");
    vi.stubEnv("AGENT_HEADLESS_LEADS", "1");
    dir = await mkdtemp(join(tmpdir(), "recovery-offer-"));
    const deps = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: () => {} };
    const r = await setupHeadless({
      env: { AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(dir, "hl") }, deps,
      scopeProbe: async () => ({ ok: false, why: "no bus" }),
    });
    expect(r.wiring?.hold).toBe("noScope");
    expect(wantedHost(lead())).toBe("terminal");
    expect(noTerminalOffer(lead())).toEqual({ why: WHY_TERMINAL.noScope });
    expect(await moveWhy(lead())).toBe(WHY_TERMINAL.noScope);
    // The reason is plain: no path, no word of systemd's own answer.
    expect(WHY_TERMINAL.noScope).not.toMatch(/\/|bus/);
  });

  it("a lead of the second account on its helper: the item, held by that reason while the one sign-in is not active (main's reason with its switch off); no reason while it is", async () => {
    for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242", CHIEF_PERSISTENT_UID: "4243" })) vi.stubEnv(k, v);
    await wiring(true, "helper");
    expect(noTerminalOffer(lead())).toEqual({ why: "Leads of the second account keep their terminal for now." });
    expect(await moveWhy(lead())).toBe("Leads of the second account keep their terminal for now.");
    vi.stubEnv("CLAUDE_ONE_SIGN_IN", "1");
    setOneSignIn({ available: true, active: false });
    try {
      expect(noTerminalOffer(lead())).toEqual({ why: WHY_TERMINAL.needsOneSignIn });
      expect(await moveWhy(lead())).toBe(WHY_TERMINAL.needsOneSignIn);
      setOneSignIn({ available: true, active: true });
      expect(noTerminalOffer(lead())).toEqual({});
      expect(await moveWhy(lead())).toBeNull();
    } finally { setOneSignIn({ available: false, active: false }); }
  });
});
