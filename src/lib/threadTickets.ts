// src/lib/threadTickets.ts — the queue tickets of one agent, placed in its thread (pure).
// A ticket shows only at its own place: after the last thread block that began before the ticket
// was created. A ticket whose place is before the loaded range (or with no loaded item) has no
// row; the thread's line above the message box lists it (ticketLine.ts). An answered ticket is one
// line that holds the answer; the session line that delivered the same answer ("[queue <id>] …")
// is then left out, so the answer shows one time. When the ticket has no row, that session line shows.
// All item text is untrusted: callers render it as plain text.
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { isNotice, NOTICE_DONE } from "../../server/chief/queue/notice";
import { sortOpen } from "../../server/chief/queue/priority";
import { onHold } from "../../server/chief/queue/backlog";
import { isPinKept } from "../../server/chief/queue/sections";
import { CONSOLE_AGENT_ID, DEPLOY_CLOSED, runLine, updateLine } from "../../server/chief/deploy/ticket";
import { LIMIT_CLOSED } from "../../server/chief/limit/ticket";
import { SERVICE_CLOSED } from "../../server/svc/ticket";
import { toBlocks, type Block, type Shown } from "./thread";

export type TicketPhase = "open" | "snoozed" | "hold" | "answered" | "withdrawn";

// Open by the Queue view's own rule (sortOpen: open, or a snooze that ended). A ticket on hold
// (server/chief/queue/backlog) is never open and has no end time.
export function ticketPhase(i: QueueItem, now: number): TicketPhase {
  if (sortOpen([i], now).length === 1) return "open";
  if (onHold(i)) return "hold";
  if (i.status === "snoozed") return "snoozed";
  return i.status === "withdrawn" ? "withdrawn" : "answered";
}

const FLEET_MASTER_ID = "fleet-master"; // = server/master/paths.ts (a node module)

// The tickets whose answer goes to this agent (the rule of the agent row's count), oldest first.
// The console's own deploy ticket has no agent: it shows in the fleet master's thread.
export function agentTickets(items: QueueItem[], agentId: string): QueueItem[] {
  const mine = (i: QueueItem): boolean => i.agentId === agentId || (agentId === FLEET_MASTER_ID && i.agentId === CONSOLE_AGENT_ID && i.kind === "deploy");
  return items.filter(mine).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

export type TicketRow = { type: "ticket"; key: string; item: QueueItem; phase: TicketPhase };
export type Row = Block | TicketRow;

// The session line of an answer is written after the answer commit. The two clocks are one
// machine's; the slack covers a line stamped a moment early.
const ANSWER_SLACK_MS = 5_000;

const blockStart = (b: Block): number => (b.type === "steps" ? b.from : b.type === "day" ? b.ts : b.item.ts);

// True while an answer can still be taken back (the server's undo window).
const undoable = (i: QueueItem, now: number, undoMs: number): boolean =>
  (i.status === "answered" || i.status === "auto") && !!i.answer && now - i.answer.at <= undoMs;

// The time of the first loaded item: a ticket before it has no place in the thread.
export const firstTs = (items: readonly Shown[]): number | undefined => items.find((it) => it.ts > 0)?.ts;

// Items and tickets → the rows the thread draws.
export function threadRows(items: Shown[], tickets: QueueItem[], now: number, dayOf?: (ts: number) => string): Row[] {
  if (tickets.length === 0) return toBlocks(items, dayOf);
  const first = firstTs(items);
  const inPlace = first === undefined ? [] : tickets.filter((t) => t.createdAt >= first);

  // One time, not two: the line of a shown, answered ticket holds the answer.
  const told = new Map<string, number>();
  for (const t of inPlace) if (t.answer && ticketPhase(t, now) === "answered") told.set(t.id, t.answer.at);
  const kept = told.size === 0 ? items : items.filter((it) => {
    if (it.kind !== "user" || it.via !== "queue" || !it.ref || !it.ts) return true;
    const at = told.get(it.ref);
    return at === undefined || it.ts < at - ANSWER_SLACK_MS;
  });

  const row = (item: QueueItem): TicketRow => ({ type: "ticket", key: `t:${item.id}`, item, phase: ticketPhase(item, now) });
  const out: Row[] = [];
  let n = 0;
  for (const b of toBlocks(kept, dayOf)) {
    const start = blockStart(b);
    while (n < inPlace.length && start > 0 && inPlace[n].createdAt < start) out.push(row(inPlace[n++]));
    out.push(b);
  }
  while (n < inPlace.length) out.push(row(inPlace[n++]));
  return out;
}

const KIND_WORD: Record<QueueItem["kind"], string> = { pr: "PR", preview: "Preview", choice: "Choice", question: "Question", deploy: "Deploy", limit: "Usage limit", service: "Service", doc: "Document", site: "Site" };
// The release variant of the console's own ticket (server/update) is an Update.
// A branch ticket (a repo on the server, no GitHub) is a Branch: only the shown word, the kind stays "pr".
// A question that asks for a secret (server/chief/queue/types `secret`) is a Secret.
export const kindWord = (i: QueueItem): string =>
  (i.kind === "deploy" && i.deploy?.release ? "Update" : i.kind === "pr" && !!i.pr && "local" in i.pr ? "Branch" : isNotice(i) ? "Notice"
    : i.kind === "question" && i.secret ? "Secret" : KIND_WORD[i.kind] ?? i.kind);

// What ended a service ticket. The console closes it as withdrawn, also after the person's Start.
const SERVICE_ENDS = new Map<string | undefined, string>([
  [SERVICE_CLOSED.started, "Started"], [SERVICE_CLOSED.updated, "Updated"], [SERVICE_CLOSED.again, "Started again"],
  [SERVICE_CLOSED.installed, "Installed, not started"], [SERVICE_CLOSED.unfinished, "Update not complete"],
  [SERVICE_CLOSED.notNow, "Not now"], [SERVICE_CLOSED.stopped, "Stopped by you"], [SERVICE_CLOSED.removed, "Removed"],
  [SERVICE_CLOSED.replaced, "Closed: a newer proposal replaced it"], [SERVICE_CLOSED.gone, "Closed: it is no longer open"],
]);
const SERVICE_DONE: (string | undefined)[] = [SERVICE_CLOSED.started, SERVICE_CLOSED.updated, SERVICE_CLOSED.again];

// The words of a closed ticket's line. An item closed with no answer says why.
export function closedText(i: QueueItem): string {
  if (i.status === "withdrawn") {
    if (i.kind === "deploy") {
      if (i.lastError === DEPLOY_CLOSED.deployed) return runLine(i.deploy?.run) || "Deployed";
      if (i.lastError === DEPLOY_CLOSED.live) return i.deploy?.release ? "Closed: this console runs the newest version" : "Closed: the running build has all of main";
      if (i.lastError === DEPLOY_CLOSED.updated || i.lastError === DEPLOY_CLOSED.updateFailed) return updateLine(i.deploy?.update) || "Update ended";
      return "Dismissed";
    }
    if (i.kind === "limit") {
      if (i.lastError === LIMIT_CLOSED.none) return "Closed: no agent is blocked now";
      if (i.lastError === LIMIT_CLOSED.renotified) return "Closed: a newer ticket lists these agents";
      if (i.lastError === LIMIT_CLOSED.duplicate) return "Closed: a duplicate";
      return "Dismissed";
    }
    if (i.kind === "service") return SERVICE_ENDS.get(i.lastError) ?? "Dismissed";
    // A branch ticket (a repo on the server, no GitHub) has no pull request: its branch was merged.
    if (i.lastError === "merged") return i.pr && "local" in i.pr ? "Branch merged" : "PR merged";
    if (i.lastError === "closed") return "PR closed";
    if (i.lastError === "agent-gone") return "Agent gone";
    return "Withdrawn";
  }
  const a = i.answer;
  if (!a) return "Closed";
  // An answer of files and no text says how many (lib/answerImages), as the agent's line does.
  const n = a.images?.length ?? 0;
  const text = a.text?.trim() || (n > 0 ? `${n} ${n === 1 ? "file" : "files"}` : "");
  let said: string;
  if (i.kind === "pr" || i.kind === "preview" || i.kind === "doc") {
    said = a.value === "approve" ? (i.kind === "pr" ? "Approved" : "Looks good") : `Changes requested${text ? `: ${text}` : ""}`;
  } else if (i.kind === "question" && i.secret) {
    // The words the agent got (server/chief/queue/lines.ts): "Saved NAME" or "No".
    said = a.value === "saved" ? `Saved ${i.secret.name}` : "No";
  } else if (i.kind === "choice" && a.value !== "reply") {
    const label = i.choice?.options.find((o) => o.key === a.value)?.label;
    said = `${a.value}${label ? ` · ${label}` : ""}${text ? ` — ${text}` : ""}`;
  } else {
    said = text || (isNotice(i) && a.value === NOTICE_DONE.value ? NOTICE_DONE.label : a.value);
  }
  if (a.by !== "master") return said;
  const rules = a.ruleIds?.length ? ` (rule ${a.ruleIds.join(", ")})` : "";
  return `Auto${rules}: ${said}`;
}

// The mark of a closed ticket: ✓ for an answer, for a deploy that was done and for a service that
// started, × for any other close with no answer (withdrawn, PR closed, agent gone).
export const closedMark = (i: QueueItem): "✓" | "×" =>
  (i.status !== "withdrawn" || (i.kind === "deploy" && (i.lastError === DEPLOY_CLOSED.deployed || i.lastError === DEPLOY_CLOSED.updated))
    || (i.kind === "limit" && i.lastError === LIMIT_CLOSED.none) || (i.kind === "service" && SERVICE_DONE.includes(i.lastError)) ? "✓" : "×");

// When the ticket closed: the answer's time, else the close time.
export const closedAt = (i: QueueItem): number => (i.status !== "withdrawn" && i.answer ? i.answer.at : i.closedAt ?? i.updatedAt);

// True while the user can still take the answer back (the Queue view's rule). Never for a Pin: the
// page stays, so the user unpins it in the sidebar (sections.ts isPinKept). Never for a notice: its
// answer went to nobody, so there is nothing to take back. Never for a site ticket: Keep or Replace
// changed the kept sites and No deleted the offered copy (the server refuses it: SITE_NO_UNDO).
// Never for a saved secret: the value is in the store (the server refuses it: SECRET_NO_UNDO).
export const canUndo = (i: QueueItem, now: number, undoMs: number, readOnly: boolean): boolean =>
  !readOnly && undoable(i, now, undoMs) && !isPinKept(i) && !isNotice(i) && i.kind !== "site" && !(i.secret && i.answer?.value === "saved");

// The reply part of a card shows: a question always; another ticket that takes a reply when the user
// opened it, or when it holds text, files, or the line on files left out (a drop from the chat's cover).
export function replyShows(o: { canReply: boolean; open: boolean; question: boolean; draft: string; files: number; note: string | null }): boolean {
  return o.canReply && (o.open || o.question || o.draft !== "" || o.files > 0 || o.note !== null);
}
