// server/agents/closed.ts
// Closed agents. The rail's ✕ does not delete an agent: it sets `closedAt`,
// stops its session for real (claude, dtach and every process they started, so
// the memory is freed) and moves it to the Closed section. The record,
// worktree, branch, transcript and sessionId stay, so it can be resumed later.
// A closed agent starts again only on an explicit action: Reopen/Resume in the
// rail, `choibot agents resume <id>`, or a new prompt sent to it. Boot never
// restarts it (reconcileAgents skips it). The masters can never be closed.
// This purge deletes a closed agent for good once it has been closed longer than
// CLOSED_TTL_MS. With the chief on, an open reminder keeps it (a due reminder
// reopens it), and the TTL runs from its last reminder's end if that is later.
import { isPersistentKind, type AgentRecord, type SessionStore } from "./store.js";
import type { AgentEvent } from "../events.js";
import { claudePromptProblem, claudeTextProblem } from "./runtimes/claude-commands.js";

export const CLOSED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type ReopenDeps = {
  store: Pick<SessionStore, "load" | "patch">;
  emit: (e: AgentEvent) => void;
};

// A closed agent that is used again goes back to the open list: it got a new
// prompt, it was resumed, or the user pressed Enter in its tab. Returns true
// when it was closed. The rail moves it on the agent-reopened event.
// `liveOnly`: reopen only an agent whose session is still up (status running
// or idle). Enter in a tab uses it, so a keypress never reopens a stopped agent.
export async function reopenIfClosed(
  deps: ReopenDeps, id: string, opts: { liveOnly?: boolean } = {},
): Promise<boolean> {
  const rec = await deps.store.load(id);
  if (!rec || rec.closedAt === undefined) return false;
  if (opts.liveOnly && rec.status !== "running" && rec.status !== "idle") return false;
  await deps.store.patch(id, { closedAt: undefined });
  deps.emit({ type: "agent-reopened", agentId: id });
  return true;
}

export type CloseDeps = ReopenDeps & {
  // TerminalManager.kill: ends the dtach master and the session's whole
  // process tree.
  kill: (id: string) => void;
};

// Close an agent: mark it closed and stopped, then stop its session. The
// record is written BEFORE the kill, so the exit handler's own status write
// keeps closedAt and nothing reads a closed agent as live.
export async function closeAgent(
  deps: CloseDeps, id: string,
): Promise<"closed" | "not-found" | "master"> {
  const rec = await deps.store.load(id);
  if (!rec) return "not-found";
  if (isPersistentKind(rec.kind)) return "master";
  await deps.store.patch(id, { closedAt: rec.closedAt ?? Date.now(), status: "done" });
  deps.kill(id);
  deps.emit({ type: "agent-status", agentId: id, status: "done" });
  return "closed";
}

export type ResumeClosedDeps = ReopenDeps & {
  isLive: (id: string) => Promise<boolean>;
  // recovery.ts resumeAgent: `claude --resume <sessionId>` in the worktree.
  // "waits": a persistent agent that waits for the second sign-in (chief/chiefwait.ts).
  resume: (rec: AgentRecord, opts: { prompt?: string }) => Promise<"resumed" | "cold" | "alive" | "waits">;
};

// The most that the start of a waiting worker takes as its first task (the first task and the
// lines kept after it), in bytes: below the size of one argument of a process (128 KiB).
export const WAIT_PROMPT_MAX_BYTES = 100_000;

// A new prompt for a closed agent whose session is stopped: reopen it and
// resume the same session with the prompt as its first turn. Returns false
// (and does nothing) when the agent is not closed or its session is still up;
// the caller then types the prompt into the live terminal as usual.
// "kept": the agent is a worker that waits for a login (store.ts waitsLogin): it has no session
// to take the line. The line goes after its first task, and the agent reopens, so it starts with
// both when a login is back. The caller says "kept", not "sent". A line that would make the first
// task too large is not kept: false.
// "starting": the line is one that Claude can read as a command or an option (one small word, an
// address, a leading "-": runtimes/claude-commands.ts). It is never an argument of claude: the
// session starts with no prompt, and the caller gives the line to it as to any agent that starts
// (the composer page keeps the line and sends it again; a Telegram reply waits for the screen).
// { refused }: a terminal Claude agent, and the line holds a control character other than LF and
// TAB or is longer than one argv word (runtimes/claude-commands.ts claudeTextProblem). Nothing
// starts, nothing is kept, and nothing is typed: the caller shows `refused`, the user's line.
export type ResumeClosedResult = boolean | "kept" | "starting" | { refused: string };
export async function resumeClosedWithPrompt(
  deps: ResumeClosedDeps, id: string, prompt: string,
): Promise<ResumeClosedResult> {
  const rec = await deps.store.load(id);
  if (!rec || rec.closedAt === undefined || isPersistentKind(rec.kind)) return false;
  if (await deps.isLive(id)) return false;
  const terminalClaude = (rec.runtime ?? "claude") === "claude" && rec.host !== "headless";
  // Also for a worker that waits for a login: its kept lines are the prompt of its start.
  const textProblem = terminalClaude ? claudeTextProblem(prompt) : null;
  if (textProblem) return { refused: textProblem.line };
  if (rec.waitsLogin) {
    const first = rec.waitsLogin.prompt;
    const kept = first.trim() ? `${first}\n\n${prompt}` : prompt;
    if (Buffer.byteLength(kept) > WAIT_PROMPT_MAX_BYTES) return false;
    await deps.store.patch(id, { waitsLogin: { ...rec.waitsLogin, prompt: kept } });
    await reopenIfClosed(deps, id);
    return "kept";
  }
  const typed = terminalClaude && claudePromptProblem(prompt) !== null;
  const outcome = await deps.resume(rec, typed ? {} : { prompt });
  await reopenIfClosed(deps, id);
  // A worker whose start found no Claude sign-in (recovery.ts "waits"): its hold keeps the line for
  // the start after the sign-in, and its status stays "done".
  if (outcome === "waits") return "kept";
  deps.emit({ type: "agent-status", agentId: id, status: "idle" });
  return typed ? "starting" : true;
}

export type PurgeDeps = {
  store: Pick<SessionStore, "list">;
  // The full delete path (kill PTY, discard worktree, drop record + widgets).
  remove: (id: string) => Promise<void>;
  onPurged?: (rec: AgentRecord) => void;
  now?: () => number;
  ttlMs?: number;
  // Chief on (chief/remind/store.ts purgeHolds): per agent, "open" while one
  // of its reminders is open or delivering, else when its last one settled
  // (delivered, cancelled or failed); an agent with none is absent. Flag off
  // it is absent, and only closedAt counts.
  reminderHolds?: () => Promise<ReadonlyMap<string, "open" | number>>;
};

// Delete every agent closed longer than the TTL. Returns the ids deleted. One
// failing record never aborts the pass. With reminderHolds, a closed agent
// with an open reminder stays, and the TTL runs from the later of closedAt
// and its last reminder's settle time; a lookup that throws deletes nothing.
export async function purgeClosedAgents(deps: PurgeDeps): Promise<string[]> {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? CLOSED_TTL_MS;
  const holds = await deps.reminderHolds?.();
  const purged: string[] = [];
  for (const rec of await deps.store.list()) {
    if (rec.closedAt === undefined) continue;
    const hold = holds?.get(rec.id);
    if (hold === "open") continue;
    const since = hold === undefined ? rec.closedAt : Math.max(rec.closedAt, hold);
    if (now() - since < ttlMs) continue;
    if (isPersistentKind(rec.kind)) continue; // masters and leads outlive the closed-agent TTL
    try {
      await deps.remove(rec.id);
    } catch (e) {
      console.warn(`[closed] ${rec.id} purge skipped:`, e instanceof Error ? e.message : e);
      continue;
    }
    purged.push(rec.id);
    deps.onPurged?.(rec);
  }
  return purged;
}

const INTERVAL_MS = 60 * 60 * 1000;

// Run purgeClosedAgents now and then hourly. Returns a stop function.
// `extra`: one more job of the same tick, after the closed pass (chief/leads/purge.ts). A throw of
// either job is logged; the timer goes on.
export function startClosedPurge(deps: PurgeDeps & { intervalMs?: number; extra?: () => Promise<unknown> }): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tick = (): void => {
    void purgeClosedAgents(deps)
      .catch((e) => console.error("[closed] pass failed:", e))
      .then(() => deps.extra?.())
      .catch((e) => console.error("[closed] extra pass failed:", e))
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(tick, deps.intervalMs ?? INTERVAL_MS);
        timer.unref?.();
      });
  };
  tick();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
