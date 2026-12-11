// The contract every agent runtime satisfies. One implementation per CLI the
// console can host in a PTY. Everything here is called from api.ts or
// recovery.ts — no runtime detail leaks past this boundary.
import type { AgentRecord, AgentRuntimeId } from "../store.js";
import type { AgentTask } from "../tasks.js";
import type { AccountPaths } from "../accounts.js";

// Launch-time knobs that are not per-request. `model`/`effort` are unused by
// today's call sites but kept because buildClaudeArgs already accepts them.
export type Preset = { model?: string; effort?: string; systemPrompt?: string };

export type ArgOpts = { prompt?: string; settingsPath?: string; resume?: string; cwd?: string;
  // Codex only (Claude ignores it): the agent's id, the name of its profile in the Codex folder.
  id?: string;
  // Claude only (Codex ignores it): launch with --system-prompt-snapshot off so a
  // relaunch picks up the new prompt. Set when chiefActive() (spec §6.4).
  promptSnapshotOff?: boolean;
  // Claude only (Codex ignores it): launch with --setting-sources user, so the session reads only
  // user settings. Set for a persistent agent of the second account only (runtimes/claude.ts
  // noProjectSources).
  projectSourcesOff?: boolean };

// What prepare() is given: enough to place per-agent config and point hooks at us.
// `systemPrompt` is the same string the caller hands to buildArgs — Claude
// delivers it via --append-system-prompt and ignores it here; Codex gets it in
// the turn runner's JSON (codex.ts buildCodexArgs) and prepares nothing.
// `accounts` is where the Claude login dirs live (accounts.ts); production
// omits it and the adapter resolves it from the environment.
export type PrepareCtx = { port: number; workspaceDir: string; systemPrompt?: string; accounts?: AccountPaths };

// What prepare() hands back to the spawn call.
export type PrepareResult = {
  env?: Record<string, string>;
  // The path passed to buildArgs as `settingsPath`. The Codex turn runner
  // writes its own config in CODEX_HOME, so Codex returns none.
  settingsPath?: string;
};

export type HookPayload = {
  hook_event_name?: string;
  session_id?: string;
  source?: string;
  transcript_path?: string;
  // Claude's Stop payload: the final assistant text of the turn (see hooks.ts).
  last_assistant_message?: string;
  // Claude's Stop payload: the background work still running (agents/bghook.ts). Not checked here.
  background_tasks?: unknown;
  // SubagentStart / SubagentStop payload.
  agent_id?: string;
  agent_type?: string;
  // Notification payload: what it is for (absent on the headless host's synthetic one).
  notification_type?: string;
  // The headless host's synthetic Notification (source TURN_ENDED, events.ts): the time of the
  // result of the turn that it speaks of. Not checked here.
  ended_at?: unknown;
};

export type HookStatus = {
  status?: "running" | "idle";
  sessionId?: string;
};

// What readPlan is allowed to be pointed at. `tasksRoot` is the Claude harness
// task directory (default ~/.claude/tasks); it is a dependency rather than an
// env var on purpose — CLAUDE_TASKS_ROOT is NOT a Claude Code variable, so a
// value picked up from the ambient environment could only ever aim the Plan rail
// at a directory Claude never writes. Codex has no plan rail yet.
export type PlanCtx = { tasksRoot?: string };

export interface AgentRuntime {
  id: AgentRuntimeId;
  /** Absolute path or bare name of the CLI to spawn. */
  bin(): string;
  /** Write per-agent config before spawn. Called on create AND on every resume. */
  prepare(rec: AgentRecord, ctx: PrepareCtx): Promise<PrepareResult>;
  buildArgs(preset: Preset, opts: ArgOpts): string[];
  hookToStatus(payload: HookPayload): HookStatus;
  /** Whether a full-conversation resume is possible for this record. */
  canResume(rec: AgentRecord, cwd: string): Promise<boolean>;
  /** The agent's live plan/task list for the rail. Empty is a normal state. */
  readPlan(rec: AgentRecord, ctx?: PlanCtx): Promise<AgentTask[]>;
  /** The command of a spawn through the root helper (strong protection), where the console
   *  cannot prepare the agent's config: a launcher that does it as the agent, then execs `bin`.
   *  `rec`: the agent's record (its own clone gets its folder trust there). */
  helperLaunch?(bin: string, args: string[], rec: AgentRecord): { command: string; args: string[] };
}
