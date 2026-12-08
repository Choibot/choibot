// server/chief/queue/backlog.ts — a ticket on hold (the Backlog group of the Queue): an agent's
// open ticket that the user keeps for later. It is `snoozed` with the `backlog` mark and no
// `snoozedUntil`, so no time wakes it: `(snoozedUntil ?? 0) <= now` is true for a ticket with no
// end, and every reader of a snooze's end goes through snoozeDue or snoozeWaits instead. When its
// agent is gone, the scan withdraws it (`agent-gone`) and the mark stays: the row stays in the
// Backlog, and the 30-day purge skips it. An answer, an undo, a withdraw and a merged close drop
// the mark.
// Pure; the Next client imports it, so: types only, no runtime imports.
import type { QueueItem } from "./types.js";

// Only the two fields it reads: the CLI (bin/lib/fleet.ts) has a part of the route's JSON.
export const onHold = (i: Partial<Pick<QueueItem, "status" | "backlog">>): boolean => i.status === "snoozed" && i.backlog !== undefined;

// A ticket on hold whose agent's record is gone (deliver.ts withdrawnGone).
export const goneHeld = (i: QueueItem): boolean => i.status === "withdrawn" && i.lastError === "agent-gone" && i.backlog !== undefined;

// A row of the Backlog group.
export const inBacklog = (i: QueueItem): boolean => onHold(i) || goneHeld(i);

// A snooze whose end has passed: the ticket is open again. Never a ticket on hold.
export const snoozeDue = (i: QueueItem, now: number): boolean => i.status === "snoozed" && !i.backlog && (i.snoozedUntil ?? 0) <= now;

// A snooze whose end is still ahead. Never a ticket on hold.
export const snoozeWaits = (i: QueueItem, now: number): boolean => i.status === "snoozed" && !i.backlog && (i.snoozedUntil ?? 0) > now;

// The rule of isAgentItem (types.ts, with isAgentKind of kinds.ts and CONSOLE_AGENT_ID of
// deploy/ticket.ts), copied: types.ts has runtime imports that the client cannot load.
const CONSOLE_AGENT_ID = "console";
const isAgentTicket = (i: QueueItem): boolean =>
  i.kind !== "deploy" && i.kind !== "limit" && i.kind !== "service" && i.agentId !== CONSOLE_AGENT_ID;

// Only an agent's open ticket goes on hold: never a notice, a rule suggestion or another
// ticket of the console itself (they have no agent to tell).
export const holdable = (i: QueueItem): boolean => i.status === "open" && isAgentTicket(i);

export function withoutBacklog(i: QueueItem): QueueItem {
  const { backlog: _dropped, ...rest } = i;
  return rest;
}
