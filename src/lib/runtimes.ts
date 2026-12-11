// src/lib/runtimes.ts
// The one list of agent runtimes, for the page and for the server. Claude leads because it is the
// server-side default: an agent created with no runtime is a Claude agent.
//   on:      in the default of the switch AGENT_RUNTIMES (server/agents/switches.mjs), the same in
//            both places (hosted and self-hosted).
//   workers: a runtime that runs workers only (no lead, no fleet master, no Coordinator, no
//            recurring task).
export type RuntimeId = "claude" | "codex";

export type RuntimeInfo = { id: RuntimeId; label: string; on: boolean; workers: boolean };

export const RUNTIMES: readonly RuntimeInfo[] = [
  { id: "claude", label: "Claude", on: true, workers: false },
  { id: "codex", label: "Codex", on: true, workers: true },
];

// The ids that the switch AGENT_RUNTIMES gives with no value.
export const DEFAULT_RUNTIMES: readonly RuntimeId[] = RUNTIMES.filter((r) => r.on).map((r) => r.id);

// Records predate the field, so an absent runtime reads as Claude. An unknown id
// falls back to itself rather than lying about which runtime produced the agent.
export function runtimeLabel(id?: string): string {
  if (!id) return "Claude";
  return RUNTIMES.find((r) => r.id === id)?.label ?? id;
}
