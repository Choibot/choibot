// src/lib/leadHost.ts — the ⋯ items of a lead's pane for its host (a terminal or none), the move
// between the two (POST /api/agents/:id/host) and the log of a lead with no terminal
// (GET /api/agents/:id/log). The page has no rule of its own for the move to no terminal: the
// leads row gives it (noTerminal), with the reason that holds it.
import { chiefFetch, refusalSentence } from "./chief";

type Deps = { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null };

export type PaneAction = { key: "log" | "to-terminal" | "to-headless"; label: string; disabled?: true; title?: string };

// The server's MOVE_IDLE_ERR, as the item's title while the lead runs.
export const MOVE_IDLE_TEXT = "Possible when the lead is idle.";
export const LOG_EMPTY = "No log lines yet.";
export const LOG_READ_ERR = "The log could not be read.";

// headless: the row's host is "headless". noTerminal: the row's item for a lead in a terminal.
export function leadActions(o: { headless: boolean; running: boolean; noTerminal?: { why?: string } }): PaneAction[] {
  if (o.headless) {
    return [
      { key: "log", label: "Show its log" },
      { key: "to-terminal", label: "Open in a terminal", ...(o.running ? { disabled: true as const, title: MOVE_IDLE_TEXT } : {}) },
    ];
  }
  if (!o.noTerminal) return [];
  const why = o.noTerminal.why;
  return [{ key: "to-headless", label: "Run with no terminal", ...(why ? { disabled: true as const, title: why } : {}) }];
}

// The reason of an item that cannot run (disabled, with a title): a tap shows it on the status
// line and starts no move. null: the item runs, or it has no reason to show.
export const heldReason = (a: PaneAction): string | null => (a.disabled === true && a.title ? a.title : null);

export const notMoved = (why: string) => `Not moved: ${why}`;
export const SET_NEXT_START = "Set for its next start.";
export const MOVED = "Moved.";

// ok: moved now, or (next) set for the lead's next start: it does not live. Else the reason.
export type MoveResult = { ok: true; next: boolean } | { ok: false; why: string };

export async function moveLead(id: string, to: "terminal" | "headless", deps: Deps = {}): Promise<MoveResult> {
  try {
    const r = await chiefFetch(`/api/agents/${encodeURIComponent(id)}/host`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to }),
    }, deps);
    const body = (await r.json().catch(() => null)) as { error?: unknown; userAuth?: string; next?: unknown } | null;
    if (r.ok) return { ok: true, next: body?.next === true };
    const error = typeof body?.error === "string" ? body.error : undefined;
    return { ok: false, why: refusalSentence(r.status, { ...(error ? { error } : {}), ...(body?.userAuth ? { userAuth: body.userAuth } : {}) }, "Moving a lead")
      ?? error ?? `The console answered HTTP ${r.status}.` };
  } catch {
    return { ok: false, why: "The console did not answer." };
  }
}

// The pane's status line after a move: the refusal, one line for a lead that does not live (the
// move is its next start), or "Moved." for a move now (the pane reads the leads at once: the row
// brings the new host and items).
export function moveLine(r: MoveResult): { ok: boolean; line: string } {
  if (!r.ok) return { ok: false, line: notMoved(r.why) };
  return { ok: true, line: r.next ? SET_NEXT_START : MOVED };
}

// 404: no folder of the lead yet, so no lines. Any other failure: the page's sentence.
export async function fetchAgentLog(id: string, deps: Deps = {}): Promise<{ lines: string[] } | { error: string }> {
  try {
    const r = await chiefFetch(`/api/agents/${encodeURIComponent(id)}/log`, undefined, deps);
    if (r.status === 404) return { lines: [] };
    if (!r.ok) return { error: LOG_READ_ERR };
    const body = (await r.json().catch(() => null)) as { lines?: unknown } | null;
    const lines = body?.lines;
    return Array.isArray(lines) && lines.every((l) => typeof l === "string") ? { lines } : { error: LOG_READ_ERR };
  } catch {
    return { error: LOG_READ_ERR };
  }
}
