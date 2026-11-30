// src/lib/helperSeen.ts — the "New" mark of the tour's first helper in the agent list. The mark
// shows until the user opens that agent. The ids opened are kept per device in localStorage; with
// no storage, an in-memory set holds them for the page session.
import { useCallback, useEffect, useState } from "react";
import type { NextLine } from "../../server/setup/next";
import { browserStore } from "./agentGroups";

export const SEEN_KEY = "tour.helper.seen";
type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void };

export function readSeen(store: Store | null): string[] {
  try {
    const raw = store?.getItem(SEEN_KEY);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}

export function writeSeen(store: Store | null, ids: readonly string[]): void {
  try { store?.setItem(SEEN_KEY, JSON.stringify(ids)); } catch { /* no storage: the memory set holds it */ }
}

// The agent id to mark: the helper of the next-step line (phase "helper-works"), unless seen.
export function pickFresh(line: NextLine | null | undefined, seen: ReadonlySet<string>): string | null {
  if (!line || line.phase !== "helper-works" || line.target.kind !== "agent") return null;
  return seen.has(line.target.id) ? null : line.target.id;
}

const memory = new Set<string>();

// `selectedId`: the agent open now. Opening the fresh agent, by any path, marks it seen.
export function useFreshHelper(line: NextLine | null | undefined, selectedId: string | null): string | null {
  const [, bump] = useState(0);
  const seenNow = (): Set<string> => new Set([...readSeen(browserStore()), ...memory]);
  const fresh = pickFresh(line, seenNow());
  const markSeen = useCallback((id: string) => {
    memory.add(id);
    writeSeen(browserStore(), [...new Set([...readSeen(browserStore()), id])]);
    bump((n) => n + 1);
  }, []);
  useEffect(() => { if (fresh && selectedId === fresh) markSeen(fresh); }, [fresh, selectedId, markSeen]);
  return fresh;
}

// Test hook: forget the in-memory set.
export function resetSeenMemory(): void { memory.clear(); }
