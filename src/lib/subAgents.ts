// src/lib/subAgents.ts — the full list of the sub-agents of an agent (route
// GET /api/agents/:id/subagents, server/agents/sublist.ts): the answer and the fetch.
import { chiefFetch } from "./chief";
import type { SubagentState } from "./thread";

export const SUBS_PAGE = 24;

export type SubagentsAnswer =
  | { ok: true; now: number; session: string; total: number; running: number; from: number; rows: SubagentState[]; later: boolean }
  | { ok: false; reason: string; now: number };

export async function fetchSubagents(agentId: string, from: number, signal?: AbortSignal): Promise<SubagentsAnswer> {
  const r = await chiefFetch(`/api/agents/${encodeURIComponent(agentId)}/subagents?from=${from}`, { signal });
  if (!r.ok) throw new Error(`subagents failed (${r.status})`);
  return r.json();
}
