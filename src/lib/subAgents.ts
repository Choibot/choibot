// src/lib/subAgents.ts — the full list of the sub-agents of an agent (route
// GET /api/agents/:id/subagents, server/agents/sublist.ts): the fetch and the pure logic of the rows.
import { modelWord } from "./agents";
import { chiefFetch } from "./chief";
import { fmtSpan, newerSub, type SubagentState } from "./thread";

export const SUBS_PAGE = 24;

export type SubagentsAnswer =
  | { ok: true; now: number; session: string; total: number; running: number; from: number; rows: SubagentState[]; later: boolean }
  | { ok: false; reason: string; now: number };

// The states of the server and those of the loaded thread (sessions from before the list), one
// row for each id; the newer state wins. Running first, then the ended ones, newest end first.
export function subRows(server: SubagentState[], thread: Record<string, SubagentState> | undefined): SubagentState[] {
  const byId = new Map<string, SubagentState>();
  for (const r of server) byId.set(r.id, r);
  for (const id in thread ?? {}) byId.set(id, newerSub(byId.get(id), thread![id]) as SubagentState);
  const at = (r: SubagentState): number => (r.state === "running" ? r.start ?? r.last : r.end ?? r.last);
  return [...byId.values()].sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || at(b) - at(a));
}

// "Opus 5.5 · 4 min · Reads store.ts", "Done in 6 min", "Stopped after 6 min". An unknown part is left out.
export function subLine(r: SubagentState, now: number): string {
  if (r.state === "running") {
    return [modelWord(r.model), r.start ? fmtSpan(now - r.start) : "", r.step].filter(Boolean).join(" · ");
  }
  const word = r.state === "done" ? "Done" : "Stopped";
  if (r.start === undefined || r.end === undefined) return word;
  return `${word} ${r.state === "done" ? "in" : "after"} ${fmtSpan(r.end - r.start)}`;
}

export async function fetchSubagents(agentId: string, from: number, signal?: AbortSignal): Promise<SubagentsAnswer> {
  const r = await chiefFetch(`/api/agents/${encodeURIComponent(agentId)}/subagents?from=${from}`, { signal });
  if (!r.ok) throw new Error(`subagents failed (${r.status})`);
  return r.json();
}
