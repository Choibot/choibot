// src/lib/ticketLine.ts — the rules of the line above the message box (pure).
// Which open ticket is a full card in the thread, which are small (listed in the line), the order
// and the words of the line, the panel state, and where a press from another place goes.
// All ticket text is untrusted: callers render it as plain text.
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import type { Shown } from "./thread";
import { ticketPhase } from "./threadTickets";
import { speakerOf } from "./threadWho";

// `full`: tickets drawn as a card. `small`: tickets in the line, for ever (a ticket never grows by itself).
// `sent`: the last local message id the rules saw; undefined = not seen yet.
export type CardState = { full: ReadonlySet<string>; small: ReadonlySet<string>; sent: string | null | undefined };
export const NO_CARDS: CardState = { full: new Set(), small: new Set(), sent: undefined };

// The time of the person's newest own message. An answer line (via "queue") is not a message of the person.
export function lastMineTs(items: readonly Shown[]): number {
  let ts = 0;
  for (const m of items) {
    if (m.kind !== "user" || m.via === "queue" || !speakerOf(m).mine) continue;
    if (m.ts > ts) ts = m.ts;
  }
  return ts;
}

const same = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((x) => b.has(x));

// open: every open ticket of the agent, oldest first. sent: Outbox.lastLocal. Same object when nothing changed.
export function nextCards(prev: CardState, o: { open: readonly QueueItem[]; first: number | undefined; lastMine: number; sent: string | null; held: (id: string) => boolean }): CardState {
  const sentNow = prev.sent !== undefined && o.sent !== null && o.sent !== prev.sent;
  const newest = o.open[o.open.length - 1]?.id;
  const full = new Set<string>();
  const small = new Set(prev.small);
  for (const t of o.open) {
    if (small.has(t.id)) continue;
    const fresh = o.first !== undefined && t.id === newest && t.createdAt >= o.first && t.createdAt > o.lastMine && !sentNow;
    // A card with a draft stays a card while it is in view (foldCards: the chat wrote past it).
    if (fresh || (prev.full.has(t.id) && o.first !== undefined && o.held(t.id))) full.add(t.id);
    else small.add(t.id);
  }
  const sent = o.sent ?? prev.sent ?? null;
  return same(full, prev.full) && same(small, prev.small) && sent === prev.sent ? prev : { full, small, sent };
}

// These tickets become small now (the chat wrote past them, or the person opens one in the panel).
export function foldCards(prev: CardState, ids: readonly string[]): CardState {
  if (ids.every((id) => !prev.full.has(id) && prev.small.has(id))) return prev;
  const full = new Set(prev.full);
  const small = new Set(prev.small);
  for (const id of ids) { full.delete(id); small.add(id); }
  return { ...prev, full, small };
}

export const waits = (i: QueueItem): boolean => i.blocking || i.kind === "deploy"; // the blue dot

// The dot has no words: what a screen reader says for a ticket, or for the line.
export const spoken = (text: string, waiting: boolean): string => (waiting ? `${text}, an agent waits` : text);

const byLine = (a: QueueItem, b: QueueItem): number =>
  Number(waits(b)) - Number(waits(a)) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// The open tickets that are not a full card: those that wait first, then oldest first (then id).
export function lineTickets(open: readonly QueueItem[], full: ReadonlySet<string>): QueueItem[] {
  return open.filter((i) => !full.has(i.id)).sort(byLine);
}

// The panel: null = closed. row: the open row. seen: each ticket that it showed since it opened.
export type Panel = { row: string | null; seen: readonly string[] } | null;

const withId = (seen: readonly string[], id: string): readonly string[] => (seen.includes(id) ? seen : [...seen, id]);

// Closed → open (one ticket: its row is open; more: no row); open → closed.
export function pressLine(p: Panel, line: readonly QueueItem[]): Panel {
  if (p) return null;
  return { row: line.length === 1 ? line[0].id : null, seen: line.map((i) => i.id) };
}

// Opens the row and closes the other; the open one closes.
export function pressRow(p: Panel, id: string): Panel {
  if (!p) return p;
  return { row: p.row === id ? null : id, seen: withId(p.seen, id) };
}

// Opens the panel at this ticket, also when it is open at another.
export function showTicket(p: Panel, id: string): Panel {
  return { row: id, seen: withId(p?.seen ?? [], id) };
}

// Same object when nothing is new.
export function withSeen(p: Panel, line: readonly QueueItem[]): Panel {
  if (!p) return p;
  const add = line.filter((i) => !p.seen.includes(i.id)).map((i) => i.id);
  return add.length === 0 ? p : { ...p, seen: [...p.seen, ...add] };
}

// A sent message closes a panel with no open ticket left.
export function afterSend(p: Panel, line: readonly QueueItem[]): Panel {
  return p && line.length === 0 ? null : p;
}

// The line and what the panel showed, also when it is closed now. A ticket that closed keeps its row;
// one that is gone from `tickets` is left out.
export function panelRows(p: Panel, tickets: readonly QueueItem[], line: readonly QueueItem[]): QueueItem[] {
  if (!p) return [];
  const byId = new Map(tickets.map((i) => [i.id, i]));
  const ids = new Set([...line.map((i) => i.id), ...p.seen]);
  return [...ids].flatMap((id) => byId.get(id) ?? line.find((i) => i.id === id) ?? []).sort(byLine);
}

// The words of the line and of the panel's head. rows: panelRows when the panel is open, else line.
export function lineWords(rows: readonly QueueItem[], open: number): string {
  if (rows.length === 1) return rows[0].title;
  return open === 0 ? "No open tickets" : `${open} open ${open === 1 ? "ticket" : "tickets"}`;
}

// A press on a ticket in another place (the Work list): the panel only for an open ticket of this agent while the thread shows.
export function ticketPress(o: { id: string; tickets: readonly QueueItem[]; now: number; thread: boolean }): "panel" | "queue" {
  const t = o.tickets.find((i) => i.id === o.id);
  return o.thread && t && ticketPhase(t, o.now) === "open" ? "panel" : "queue";
}

// The answer part stays at the panel's bottom edge only when it leaves room for the text.
export const answerSticks = (answerPx: number, boxPx: number): boolean => boxPx > 0 && answerPx <= boxPx * 0.6;

// How far the panel scrolls for a row that opens: until its end shows, but never past its head.
export function rowScroll(row: { top: number; bottom: number }, box: { top: number; bottom: number }): number {
  const head = row.top - box.top;
  return Math.min(head, Math.max(0, row.bottom - box.bottom));
}
