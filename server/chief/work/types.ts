// server/chief/work/types.ts — the work list of a lead: the stored file and the view derived from it.
import type { Dot } from "../../../src/lib/agentGroups.js";
import type { AgentRecord } from "../../agents/store.js";
import type { QueueItem } from "../queue/types.js";

export type WorkOrigin = "lead" | "user" | "ticket";
export type WorkGroup = "waits" | "sort" | "work" | "next" | "done";
// The labels of an item. kind: a built-in kind, or the id of an own kind of the console (kinds.ts).
// goal: the id of a goal of the user (goals.ts).
export const WORK_KINDS = ["feature", "bug", "infra", "chore", "marketing", "research", "design", "admin"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
// An own kind: one list for the console, made by the user or a lead. color: a slot of the own
// palette (1 to KIND_COLORS, the --k-c<n> colours).
export type OwnKind = { id: string; name: string; color: number; madeAt: number };
export type KindRef = WorkKind | `k${number}`;
export type Goal = { id: string; name: string; madeAt: number };
// The stage of an item on the page of all work, from facts only (view.ts stageOf). you: a ticket
// waits for the user. review: a linked pull request is not merged and not closed. build: a worker
// is open. next: none of these.
export type WorkStage = "you" | "review" | "build" | "next" | "done";
export type WorkItem = {
  id: string; title: string; note?: string; origin: WorkOrigin; from?: string; // from = ticket id
  kind?: KindRef; goal?: string;
  madeAt: number; decidedAt?: number; stepAt: number; after?: string; order: number;
  links: { tickets: string[]; agents: string[]; prs: string[] };
  done?: { at: number; line: string; by: "lead" | "user" | "console" };
  dropped?: { at: number; line?: string; by: "lead" | "user" };
};
export type SortEntry = { item: string } | { dismissed: { line: string; at: number } };
export type WorkFile = {
  v: 1; since: number; nextId: number; items: WorkItem[];
  sorted: Record<string, SortEntry>; marked: Record<string, number>; seenMerged: string[];
  labelAsk?: number; // when the lead got the one order to label its open items (sweep.ts)
  // goal id -> the done items of that goal that left the file (ops.ts prune): the count of a goal
  // never goes back when an old done item goes.
  goalDone?: Record<string, number>;
};
// goals, kinds: the ids of the goals and of the own kinds that exist (none when the caller has no
// such store).
export type Facts = { leadId: string; now: number; tickets: QueueItem[]; agents: AgentRecord[]; goals?: string[]; kinds?: string[] };
// A pull request of an item: the state comes from its pr ticket ("unknown" with none).
export type PrMark = { url: string; number: number | null; state: "open" | "merged" | "closed" | "unknown" };
// A ticket line under an item or a worker. at = the ticket's createdAt; prNumber only on a pr ticket (null with no number). turn: open, or a snooze that is due. snoozed: not due
// before `until`. hold: on hold (queue/backlog.ts onHold), no `until`: it does not wait for the user. answered: an answer of the last 24 h, `word` = the queue's words (closedText).
export type Strip = { id: string; title: string; kind: "turn" | "snoozed" | "hold" | "answered"; at: number; prNumber?: number | null; until?: number; word?: string };
// A linked worker as the user's page shows it: only the dot, its word and held (a limit or a wait
// for a login) of the record, never its stop text or login.
export type NestWorker = { id: string; label: string; open: boolean; dot: Dot; word: string; held: boolean; pr?: PrMark; tickets: Strip[] };
// The workers and tickets of an item in "Waits for you" or "In work", for the user's page only.
// own: the strips of tickets whose agentId is no linked worker (the lead's, an unlinked worker's, a
// missing record's). prs: the hand-linked pull requests that no shown worker carries.
export type Nest = { state: "runs" | "held" | "quiet"; own: Strip[]; workers: NestWorker[]; prs: PrMark[] };
export type WorkRow = {
  id: string; title: string; note?: string; origin: WorkOrigin; group: WorkGroup;
  kind?: KindRef; goal?: string; // an own kind and a goal: only one that exists
  stage: WorkStage; stepAt: number;
  held?: true;                // all its open workers are at a limit or wait for a login
  ticket?: { id: string; title: string }; // the oldest ticket that waits for the user (stage "you")
  order: number; line: string; // page line: may name a ticket title (user only)
  facts: string;              // console words only: counts, #N, ticket ids, dates
  lateDays: number;           // 0 = not late
  links: {
    tickets: { id: string; title: string; status: QueueItem["status"]; hold?: true }[]; // hold: on hold (onHold)
    agents: { id: string; label: string; open: boolean }[];
    prs: PrMark[];
  };
  nest?: Nest;                // waits and work rows of the user's page only
  doneAt?: number; openWorkers: number;
  dropped?: true;             // in "Done this week": dropped, not done
};
export type SortRow = { ticket: string; title: string; line: string; answeredAt: number; lateDays: number };
export type NotWorkRow = { ticket: string; title: string; line: string; at: number };
export type WorkView = {
  area: string; count: number; // open items (waits+work+next) + sort rows
  waits: WorkRow[]; sort: SortRow[]; work: WorkRow[]; next: WorkRow[]; done: WorkRow[]; notWork: NotWorkRow[];
  goalDone: Record<string, number>; // goal id -> its done items of all time (a dropped item is not counted)
  kinds?: OwnKind[];          // the own kinds, in the page's read of one area only (never in a lead's text)
};
// GET /api/work: every live lead's view, the goals of the user and the own kinds.
// leads: each live area, also one with no work file yet (it has no view in "areas"). The page
// offers these leads for a first task. An older server sends no such key.
export type AllWork = { areas: WorkView[]; goals: Goal[]; kinds?: OwnKind[]; leads?: string[] };
