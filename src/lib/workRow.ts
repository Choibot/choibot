// src/lib/workRow.ts — pure: line 2 of a closed card of the work list (cardFace), the strips of a
// nest, the words of a worker and the count of the items that wait for the user.
import type { Nest, NestWorker, PrMark, Strip, WorkRow, WorkView } from "../../server/chief/work/types";
import { clockText } from "./accounts";

export type RowDot = "turn" | "snoozed" | "runs" | "held" | "idle";
export type WorkerWord = "runs" | "held" | "idle" | "error" | "done" | "closed";
export type CardWorker = { id: string; label: string; dot: Exclude<WorkerWord, "closed"> };
// Line 2 of a closed card. ticket: a blue dot and the text; a press opens the ticket. workers: the
// first two open workers, `more` = the other open ones, `pr` = the first pull request number.
export type CardFace =
  | { kind: "ticket"; ticket: string; text: string }
  | { kind: "snoozed"; text: string }
  | { kind: "workers"; workers: CardWorker[]; more: number; pr: number | null }
  | { kind: "line"; dot: RowDot; text: string }
  | { kind: "none" };

const DAY = 86_400_000;
const CARD_WORKERS = 2;
const days = (n: number): string => `${n} ${n === 1 ? "day" : "days"}`;
const ageOf = (t: Strip, now: number): number => Math.max(0, Math.floor((now - t.at) / DAY));
const ageText = (t: Strip, now: number): string => { const a = ageOf(t, now); return a >= 1 ? ` · ${days(a)}` : ""; };

const allStrips = (n: Nest | undefined): Strip[] => (n ? [...n.own, ...n.workers.flatMap((w) => w.tickets)] : []);

// Own and workers' strips that wait: "turn" by age (oldest first), then "snoozed" (first to end first).
// A ticket on hold ("hold") does not wait: heldStrips.
export function waitingStrips(n: Nest | undefined): Strip[] {
  const all = allStrips(n);
  const turn = all.filter((t) => t.kind === "turn").sort((a, b) => a.at - b.at);
  const snoozed = all.filter((t) => t.kind === "snoozed").sort((a, b) => (a.until ?? 0) - (b.until ?? 0));
  return [...turn, ...snoozed];
}

// Own and workers' strips of tickets on hold, by age (oldest first).
export function heldStrips(n: Nest | undefined): Strip[] {
  return allStrips(n).filter((t) => t.kind === "hold").sort((a, b) => a.at - b.at);
}

export function answeredStrips(n: Nest | undefined): Strip[] {
  return allStrips(n).filter((t) => t.kind === "answered");
}

export function nestPrs(n: Nest | undefined): PrMark[] {
  if (!n) return [];
  const out: PrMark[] = [];
  for (const p of [...n.workers.flatMap((w) => (w.pr ? [w.pr] : [])), ...n.prs]) if (!out.some((o) => o.url === p.url)) out.push(p);
  return out;
}

export function workerWord(w: NestWorker): WorkerWord {
  if (!w.open) return "closed";
  return openWord(w);
}

// The word of a worker as if it were open (the dot of a card).
function openWord(w: NestWorker): Exclude<WorkerWord, "closed"> {
  if (w.held) return "held";
  if (w.dot === "run") return "runs";
  if (w.dot === "err") return "error";
  if (w.dot === "ok") return "done";
  return "idle";
}

export function stripLine(t: Strip, now: number): string {
  if (t.kind === "turn") return t.title + ageText(t, now);
  if (t.kind === "snoozed") return t.until ? `${t.title} · snoozed until ${clockText(t.until, now)}` : `${t.title} · snoozed`;
  if (t.kind === "hold") return `${t.title} · on hold`;
  return t.title;
}

// The server line with a dot, or no line 2 when the line is empty.
const lineFace = (dot: RowDot, text: string): CardFace => (text ? { kind: "line", dot, text } : { kind: "none" });

// A waits card: the oldest ticket that waits (no age: the open card has it), else the first snooze.
function waitsCard(r: WorkRow, now: number): CardFace {
  const w = waitingStrips(r.nest);
  const first = w[0];
  if (!first) return lineFace("turn", r.line);
  const more = w.length > 1 ? ` · ${w.length - 1} more` : "";
  if (first.kind === "turn") {
    const head = typeof first.prNumber === "number" ? `Pull request #${first.prNumber} waits for your merge`
      : first.prNumber === null ? "A pull request waits for your merge" : first.title;
    return { kind: "ticket", ticket: first.id, text: head + more };
  }
  return { kind: "snoozed", text: (first.until ? `Snoozed until ${clockText(first.until, now)}` : "Snoozed") + more };
}

// A work card: its open workers (nest order) and the first pull request number; with no open
// worker, the server line with the dot of the nest state.
function workCard(r: WorkRow): CardFace {
  const n = r.nest;
  const open = n ? n.workers.filter((w) => w.open) : [];
  if (!n || open.length === 0) {
    const dot: RowDot = n?.state === "runs" ? "runs" : n?.state === "held" ? "held" : "idle";
    return lineFace(dot, r.line);
  }
  return {
    kind: "workers",
    workers: open.slice(0, CARD_WORKERS).map((w) => ({ id: w.id, label: w.label, dot: openWord(w) })),
    more: Math.max(0, open.length - CARD_WORKERS),
    pr: nestPrs(n).find((p) => p.number !== null)?.number ?? null,
  };
}

export function cardFace(r: WorkRow, now: number): CardFace {
  if (r.group === "waits") return waitsCard(r, now);
  if (r.group === "work") return workCard(r);
  return { kind: "none" };
}

// Waits rows that are not snoozed (a row with no strip counts: the server put it in waits).
// The "Later" stack: the person's last press decides. Before a press it is closed while a card
// stands above it, and open when it is the first thing to read (no card).
export function laterOpen(choice: boolean | null, v: WorkView): boolean {
  return choice ?? v.waits.length + v.work.length === 0;
}

export function waitCount(v: WorkView | null, now = Date.now()): number {
  return v ? v.waits.filter((r) => cardFace(r, now).kind !== "snoozed").length : 0;
}
