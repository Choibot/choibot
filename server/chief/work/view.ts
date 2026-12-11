// server/chief/work/view.ts — what a work file means now: the group of each item is derived at read
// time from the tickets and workers it links (never stored), and the answered tickets that no item
// covers come as "To sort". The stage of an item (the page of all work) is derived the same way.
import { limitWord } from "../../../src/lib/accounts.js";
import { agentDot, closedDot } from "../../../src/lib/agentGroups.js";
import { closedText } from "../../../src/lib/threadTickets.js";
import type { AgentRecord } from "../../agents/store.js";
import { onHold, snoozeDue } from "../queue/backlog.js";
import type { QueueItem } from "../queue/types.js";
import { isKind } from "./ops.js";
import { DAY_MS } from "./text.js";
import type {
  Facts, KindRef, Nest, NestWorker, NotWorkRow, PrMark, SortRow, Strip, WorkFile, WorkGroup, WorkItem, WorkRow, WorkStage, WorkView,
} from "./types.js";

const DONE_SHOW_MS = 7 * DAY_MS;

export const dateText = (at: number): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();
const prNumberOf = (url: string): number | null => {
  const m = /\/pull\/(\d+)$/.exec(url);
  return m ? Number(m[1]) : null;
};

function linkedAgents(item: WorkItem, facts: Facts): AgentRecord[] {
  return item.links.agents.map((id) => facts.agents.find((a) => a.id === id)).filter((a): a is AgentRecord => !!a);
}

export function linkedPrUrls(item: WorkItem, facts: Facts): string[] {
  const urls = [...item.links.prs];
  for (const a of linkedAgents(item, facts)) if (a.prUrl && !urls.includes(a.prUrl)) urls.push(a.prUrl);
  return urls;
}

export function linkedTickets(item: WorkItem, facts: Facts): QueueItem[] {
  const agentIds = new Set(item.links.agents);
  const prs = new Set(linkedPrUrls(item, facts));
  return facts.tickets.filter((t) =>
    item.links.tickets.includes(t.id) || agentIds.has(t.agentId)
    || (t.kind === "pr" && !!t.pr && "url" in t.pr && prs.has(t.pr.url)));
}

const prUrlOf = (t: QueueItem): string => (t.kind === "pr" && t.pr && "url" in t.pr ? t.pr.url : "");

// An item names a pull request of its own: a link to its address, or to its ticket.
function namesOwnPr(item: WorkItem, facts: Facts): boolean {
  return item.links.prs.length > 0 || item.links.tickets.some((id) => facts.tickets.some((x) => x.id === id && x.kind === "pr"));
}

// The item names this ticket itself: by its id, by its pull request address, or (only for an item
// that names no pull request of its own) as the prUrl of a linked worker.
function namesTicket(item: WorkItem, t: QueueItem, facts: Facts): boolean {
  if (item.links.tickets.includes(t.id)) return true;
  const url = prUrlOf(t);
  if (!url) return false;
  if (item.links.prs.includes(url)) return true;
  return !namesOwnPr(item, facts) && linkedAgents(item, facts).some((a) => a.prUrl === url);
}

// The open items that the merge of pull request ticket t closes: the items that name it. With none:
// the one open item that links the ticket's worker, when it names no pull request of its own (a
// worker of a lead has no prUrl). Two items of one worker never close on the same merge. A target
// stays open while another of its tickets is open, except a pull request ticket that another open
// item names.
export function mergeTargets(open: WorkItem[], t: QueueItem, facts: Facts): WorkItem[] {
  let hit = open.filter((i) => namesTicket(i, t, facts));
  if (hit.length === 0) {
    const byWorker = open.filter((i) => i.links.agents.includes(t.agentId));
    hit = byWorker.length === 1 && !namesOwnPr(byWorker[0]!, facts) ? byWorker : [];
  }
  const elsewhere = (i: WorkItem, x: QueueItem): boolean =>
    x.kind === "pr" && !namesTicket(i, x, facts) && open.some((o) => o.id !== i.id && namesTicket(o, x, facts));
  return hit.filter((i) => !linkedTickets(i, facts).some((x) => x.id !== t.id && ticketOpen(x) && !elsewhere(i, x)));
}

export function ownTickets(facts: Facts): QueueItem[] {
  const mine = new Set(facts.agents.filter((a) => a.spawnedBy === facts.leadId).map((a) => a.id));
  return facts.tickets.filter((t) => t.agentId === facts.leadId || mine.has(t.agentId));
}

const itemOpen = (i: WorkItem): boolean => !i.done && !i.dropped;
const endAt = (i: WorkItem): number => i.done?.at ?? i.dropped?.at ?? 0;
const ticketOpen = (t: QueueItem): boolean => t.status === "open" || t.status === "snoozed";
// An open ticket that waits for the user: not one on hold (the user keeps it for later).
const waitsForUser = (t: QueueItem): boolean => ticketOpen(t) && !onHold(t);
export const agentOpen = (a: AgentRecord): boolean => a.closedAt === undefined;

// Pull request url as a mark, from ALL pr tickets of the url (one PR can have an answered ticket and
// a newer one; the list order is arbitrary): open while any is open or snoozed, else merged or closed
// by the reason one closed (queue/lines.ts closedMerged, prwatch.ts), else "unknown".
function prMark(url: string, facts: Facts): PrMark {
  const ts = facts.tickets.filter((x) => prUrlOf(x) === url);
  const state: PrMark["state"] = ts.some(ticketOpen) ? "open"
    : ts.some((t) => t.lastError === "merged") ? "merged" : ts.some((t) => t.lastError === "closed") ? "closed" : "unknown";
  return { url, number: prNumberOf(url), state };
}

// The strip of ticket t: open or a due snooze (sortOpen's rule) is the user's turn; a ticket on
// hold (no end); a snooze that is not due yet; an answer of the last 24 h in the queue's words. Any
// other ticket has none.
function stripOf(t: QueueItem, now: number): Strip | null {
  const base = { id: t.id, title: t.title, at: t.createdAt, ...(t.kind === "pr" ? { prNumber: prNumberOf(prUrlOf(t)) } : {}) };
  if (t.status === "open" || snoozeDue(t, now)) return { ...base, kind: "turn" };
  if (onHold(t)) return { ...base, kind: "hold" };
  if (t.status === "snoozed") return { ...base, kind: "snoozed", until: t.snoozedUntil ?? 0 };
  if (t.status === "answered" && t.answer && now - t.answer.at < DAY_MS) return { ...base, kind: "answered", word: closedText(t) };
  return null;
}

const STRIP_RANK: Record<Strip["kind"], number> = { turn: 0, snoozed: 1, hold: 1, answered: 2 };

// The workers of an item with their tickets under them. A ticket goes under the linked worker of
// its agentId, else in own. An open worker always shows; a closed one only with a strip. A worker
// sends its dot, word and held only (never its stop text or login).
function nestOf(item: WorkItem, facts: Facts): Nest {
  const agents = linkedAgents(item, facts).sort((a, b) => a.createdAt - b.createdAt);
  const under = new Map<string, Strip[]>(agents.map((a) => [a.id, []]));
  const own: Strip[] = [];
  const strips = linkedTickets(item, facts)
    .flatMap((t) => { const s = stripOf(t, facts.now); return s ? [{ t, s }] : []; })
    .sort((a, b) => STRIP_RANK[a.s.kind] - STRIP_RANK[b.s.kind] || a.t.createdAt - b.t.createdAt);
  for (const { t, s } of strips) (under.get(t.agentId) ?? own).push(s);
  const workers: NestWorker[] = [];
  for (const a of agents) {
    const tickets = under.get(a.id)!;
    const open = agentOpen(a);
    if (!open && tickets.length === 0) continue;
    const { dot, word } = open ? agentDot(a) : closedDot(a.status);
    workers.push({
      id: a.id, label: a.label, open, dot, word, held: open && limitWord(a) !== null,
      ...(a.prUrl ? { pr: prMark(a.prUrl, facts) } : {}), tickets,
    });
  }
  const carried = new Set(workers.flatMap((w) => (w.pr ? [w.pr.url] : [])));
  const prs = item.links.prs.filter((url) => !carried.has(url)).map((url) => prMark(url, facts));
  const openWorkers = workers.filter((w) => w.open);
  const state: Nest["state"] = workers.some((w) => w.dot === "run") ? "runs"
    : openWorkers.length > 0 && openWorkers.every((w) => w.held) ? "held" : "quiet";
  return { state, own, workers, prs };
}

export function groupOf(item: WorkItem, facts: Facts): WorkGroup {
  if (!itemOpen(item)) return "done";
  if (linkedTickets(item, facts).some(waitsForUser)) return "waits";
  if (linkedAgents(item, facts).some(agentOpen)) return "work";
  return "next";
}

// The stage of an item on the page of all work: done, a ticket waits for the user, a linked pull
// request is not merged and not closed (open, or no ticket tells), a worker is open, or next.
export function stageOf(item: WorkItem, facts: Facts): WorkStage {
  if (!itemOpen(item)) return "done";
  if (linkedTickets(item, facts).some(waitsForUser)) return "you";
  const inReview = (url: string): boolean => { const s = prMark(url, facts).state; return s === "open" || s === "unknown"; };
  if (linkedPrUrls(item, facts).some(inReview)) return "review";
  if (linkedAgents(item, facts).some(agentOpen)) return "build";
  return "next";
}

// The goal of an item, only when it is a goal that exists.
const goalOf = (item: WorkItem, facts: Facts): string | undefined =>
  item.goal !== undefined && facts.goals?.includes(item.goal) ? item.goal : undefined;
// The kind of an item: a built-in kind, or an own kind only when it exists.
const kindOf = (item: WorkItem, facts: Facts): KindRef | undefined =>
  item.kind !== undefined && (isKind(item.kind) || facts.kinds?.includes(item.kind)) ? item.kind : undefined;

export function unsorted(f: WorkFile, facts: Facts): QueueItem[] {
  const covered = new Set<string>();
  for (const it of f.items) for (const t of linkedTickets(it, facts)) covered.add(t.id);
  return ownTickets(facts).filter((t) =>
    t.status === "answered" && t.kind !== "pr" && !!t.answer && t.answer.at > f.since
    && !f.sorted[t.id] && !covered.has(t.id));
}

function answerLine(t: QueueItem): string {
  const when = dateText(t.answer?.at ?? t.updatedAt);
  if (t.kind === "choice" && t.answer) {
    const opt = t.choice?.options.find((o) => o.key === t.answer!.value);
    return `You picked ${opt?.label ?? t.answer.value} on ${when}`;
  }
  return `You answered on ${when}`;
}

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;

function row(item: WorkItem, group: WorkGroup, f: WorkFile, facts: Facts, nest: boolean): WorkRow {
  const { now } = facts;
  const tickets = linkedTickets(item, facts);
  const agents = linkedAgents(item, facts);
  const openAgents = agents.filter(agentOpen);
  const prs = linkedPrUrls(item, facts).map((url) => prMark(url, facts));
  const afterItem = item.after ? f.items.find((i) => i.id === item.after) : undefined;
  const byAge = (a: QueueItem, b: QueueItem): number => a.createdAt - b.createdAt;
  const openTicket = tickets.filter(waitsForUser).sort(byAge)[0];
  const heldTicket = tickets.filter(onHold).sort(byAge)[0];
  // Never late: an item that waits for the user, for another open item, or on a ticket on hold.
  const late = (group === "work" || group === "next") && !(afterItem && itemOpen(afterItem)) && !heldTicket
    ? Math.floor((now - item.stepAt) / DAY_MS) : 0;
  const lateDays = late >= 1 ? late : 0;
  // Held: an open item whose open workers (one at least) are all at a limit or wait for a login
  // (the test of nestOf).
  const held = itemOpen(item) && openAgents.length > 0 && openAgents.every((a) => limitWord(a) !== null);
  const goal = goalOf(item, facts);
  const kind = kindOf(item, facts);
  const prNo = prs.find((p) => p.number !== null)?.number ?? null;
  let line = "";
  const facts_: string[] = [];
  if (group === "waits" && openTicket) {
    const asked = sameDay(openTicket.createdAt, now) ? "asked today" : `asked on ${dateText(openTicket.createdAt)}`;
    line = `Ticket “${openTicket.title}” · ${asked}`;
    facts_.push(`waits for you: ticket ${openTicket.id}`);
  } else if (group === "work") {
    line = `${plural(openAgents.length, "worker")} at work · ${prNo !== null ? `pull request #${prNo}` : "no pull request yet"}`;
    facts_.push(`${plural(openAgents.length, "worker")} at work`);
    if (prNo !== null) facts_.push(`pull request #${prNo}`);
  } else if (group === "next" && heldTicket) {
    line = `Ticket “${heldTicket.title}” · on hold`;
    facts_.push(`on hold: ticket ${heldTicket.id}`);
  } else if (group === "next") {
    line = item.note ?? (item.decidedAt !== undefined ? `You decided it on ${dateText(item.decidedAt)}`
      : item.origin === "user" ? `You added it on ${dateText(item.madeAt)}` : `Added on ${dateText(item.madeAt)}`);
    facts_.push(`added ${dateText(item.madeAt)}`);
  } else if (group === "done") {
    if (item.done) {
      line = item.done.by === "console" ? (item.done.line || "Done") : item.done.line ? `Done: ${item.done.line}` : "Done";
    } else if (item.dropped) {
      line = item.dropped.line ? `Dropped: ${item.dropped.line}` : "Dropped by you";
    }
    facts_.push(`${item.done ? "done" : "dropped"} ${dateText(endAt(item))}`);
  }
  if (item.after && afterItem && itemOpen(afterItem)) facts_.push(`after ${item.after}`);
  if (lateDays) facts_.push(`no step for ${plural(lateDays, "day")}`);

  return {
    id: item.id, title: item.title, ...(item.note ? { note: item.note } : {}), origin: item.origin, group,
    ...(kind ? { kind } : {}), ...(goal ? { goal } : {}),
    stage: stageOf(item, facts), stepAt: item.stepAt,
    ...(held ? { held: true as const } : {}),
    ...(openTicket ? { ticket: { id: openTicket.id, title: openTicket.title } } : {}),
    order: item.order, line, facts: facts_.join(" · "), lateDays,
    links: {
      tickets: tickets.map((t) => ({ id: t.id, title: t.title, status: t.status, ...(onHold(t) ? { hold: true as const } : {}) })),
      agents: agents.map((a) => ({ id: a.id, label: a.label, open: agentOpen(a) })),
      prs,
    },
    ...(nest && (group === "waits" || group === "work") ? { nest: nestOf(item, facts) } : {}),
    ...(group === "done" ? { doneAt: endAt(item) } : {}),
    ...(group === "done" && !item.done && item.dropped ? { dropped: true as const } : {}),
    openWorkers: openAgents.length,
  };
}

// o.nest: the waits and work rows carry their workers and tickets (the user's page only).
export function deriveView(area: string, f: WorkFile, facts: Facts, o?: { nest?: boolean }): WorkView {
  const v: WorkView = { area, count: 0, waits: [], sort: [], work: [], next: [], done: [], notWork: [], goalDone: {} };
  // Done of all time: the old done items that left the file (f.goalDone, of a goal that exists)...
  for (const [goal, n] of Object.entries(f.goalDone ?? {})) if (facts.goals?.includes(goal)) v.goalDone[goal] = n;
  for (const item of f.items) {
    // ...and the done items of the file; a dropped item does not count.
    const goal = item.done && !item.dropped ? goalOf(item, facts) : undefined;
    if (goal) v.goalDone[goal] = (v.goalDone[goal] ?? 0) + 1;
    const g = groupOf(item, facts);
    if (g === "done" && facts.now - endAt(item) > DONE_SHOW_MS) continue;
    const r = row(item, g, f, facts, o?.nest === true);
    (g === "waits" ? v.waits : g === "work" ? v.work : g === "next" ? v.next : v.done).push(r);
  }
  for (const g of [v.waits, v.work, v.next]) g.sort((a, b) => a.order - b.order);
  v.done.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
  for (const t of unsorted(f, facts)) {
    const at = t.answer!.at;
    const late = Math.floor((facts.now - at) / DAY_MS);
    v.sort.push({ ticket: t.id, title: t.title, line: answerLine(t), answeredAt: at, lateDays: late >= 1 ? late : 0 } satisfies SortRow);
  }
  v.sort.sort((a, b) => a.answeredAt - b.answeredAt);
  for (const [ticket, e] of Object.entries(f.sorted)) {
    if (!("dismissed" in e)) continue;
    const t = facts.tickets.find((x) => x.id === ticket);
    v.notWork.push({ ticket, title: t?.title ?? "", line: e.dismissed.line, at: e.dismissed.at } satisfies NotWorkRow);
  }
  v.notWork.sort((a, b) => b.at - a.at);
  v.count = v.waits.length + v.work.length + v.next.length + v.sort.length;
  return v;
}
