// server/chief/work/types.ts — the work list of a lead: the stored file and the view derived from it.
import type { Dot } from "../../../src/lib/agentGroups.js";
import type { AgentRecord } from "../../agents/store.js";
import type { QueueItem } from "../queue/types.js";

export type WorkOrigin = "lead" | "user" | "ticket";
export type WorkGroup = "waits" | "sort" | "work" | "next" | "done";
export type WorkItem = {
  id: string; title: string; note?: string; origin: WorkOrigin; from?: string; // from = ticket id
  madeAt: number; decidedAt?: number; stepAt: number; after?: string; order: number;
  links: { tickets: string[]; agents: string[]; prs: string[] };
  done?: { at: number; line: string; by: "lead" | "user" | "console" };
  dropped?: { at: number; line?: string; by: "lead" | "user" };
};
export type SortEntry = { item: string } | { dismissed: { line: string; at: number } };
export type WorkFile = {
  v: 1; since: number; nextId: number; items: WorkItem[];
  sorted: Record<string, SortEntry>; marked: Record<string, number>; seenMerged: string[];
};
export type Facts = { leadId: string; now: number; tickets: QueueItem[]; agents: AgentRecord[] };
// A pull request of an item: the state comes from its pr ticket ("unknown" with none).
export type PrMark = { url: string; number: number | null; state: "open" | "merged" | "closed" | "unknown" };
// A ticket line under an item or a worker. at = the ticket's createdAt; prNumber only on a pr ticket (null with no number). turn: open, or a snooze that is due. snoozed: not due
// before `until`. answered: an answer of the last 24 h, `word` = the queue's words (closedText).
export type Strip = { id: string; title: string; kind: "turn" | "snoozed" | "answered"; at: number; prNumber?: number | null; until?: number; word?: string };
// A linked worker as the user's page shows it: only the dot, its word and held (a limit or a wait
// for a login) of the record, never its stop text or login.
export type NestWorker = { id: string; label: string; open: boolean; dot: Dot; word: string; held: boolean; pr?: PrMark; tickets: Strip[] };
// The workers and tickets of an item in "Waits for you" or "In work", for the user's page only.
// own: the strips of tickets whose agentId is no linked worker (the lead's, an unlinked worker's, a
// missing record's). prs: the hand-linked pull requests that no shown worker carries.
export type Nest = { state: "runs" | "held" | "quiet"; own: Strip[]; workers: NestWorker[]; prs: PrMark[] };
export type WorkRow = {
  id: string; title: string; note?: string; origin: WorkOrigin; group: WorkGroup;
  order: number; line: string; // page line: may name a ticket title (user only)
  facts: string;              // console words only: counts, #N, ticket ids, dates
  lateDays: number;           // 0 = not late
  links: {
    tickets: { id: string; title: string; status: QueueItem["status"] }[];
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
};
