// src/lib/useTicketLine.ts — the state of the line above the message box (the rules are in
// lib/ticketLine.ts): which open tickets are a full card in the thread, which are in the line,
// and the panel that a press on the line opens.
"use client";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { answerImages } from "./answerImages";
import type { Shown } from "./thread";
import { firstTs, ticketPhase } from "./threadTickets";
import {
  afterSend, foldCards, lastMineTs, lineTickets, lineWords, NO_CARDS, nextCards, panelRows, pressLine, pressRow, showTicket, withSeen,
  type CardState, type Panel,
} from "./ticketLine";
import type { ThreadTickets } from "./useThreadTickets";

// A press on a ticket in another place (the Work list). `n` is new for each press.
export type TicketAsk = { id: string; n: number };

export type TicketLineState = {
  full: ReadonlySet<string>; // tickets that are a full card in the thread
  line: QueueItem[]; // the other open tickets, in the order of the line
  panel: Panel;
  rows: QueueItem[]; // the rows of the open panel
  head: string; // the words of the line, and of the panel's head
  focus: TicketAsk | null; // the row that another place opened last: its head takes the focus
  fold(ids: string[]): void;
  pressLine(): void;
  pressRow(id: string): void;
  open(id: string): void;
  close(): void;
};

const NO_ITEMS: QueueItem[] = [];
const NOTHING = { full: NO_CARDS.full, line: NO_ITEMS };

// The focus is in this ticket's card (in the thread or in the panel).
export function cardHasFocus(id: string): boolean {
  if (typeof document === "undefined") return false;
  const card = document.activeElement?.closest<HTMLElement>("[data-ticket-card]");
  return card?.dataset.ticketCard === id;
}

export function useTicketLine({ tix, items, sent, ask = null }: {
  tix: ThreadTickets; items: Shown[] | undefined; sent: string | null; ask?: TicketAsk | null;
}): TicketLineState {
  const { tickets, clock, now } = tix;
  const live = useRef(tix);
  live.current = tix;
  const held = useCallback((id: string) => live.current.draft(id) !== "" || answerImages.get(id).length > 0 || cardHasFocus(id), []);

  // The memo moves the card state on. A second run with the same input changes nothing.
  const cards = useRef<CardState>(NO_CARDS);
  const [folds, setFolds] = useState(0);
  const lastMine = useMemo(() => (items ? lastMineTs(items) : 0), [items]);
  const { full, line } = useMemo(() => {
    if (!items) return NOTHING; // the thread is not known yet: nothing is decided
    const t = now();
    const open = tickets.filter((i) => ticketPhase(i, t) === "open");
    cards.current = nextCards(cards.current, { open, first: firstTs(items), lastMine, sent, held });
    return { full: cards.current.full, line: lineTickets(open, cards.current.full) };
  }, [items, tickets, clock, now, lastMine, sent, held, folds]); // eslint-disable-line react-hooks/exhaustive-deps
  const fold = useCallback((ids: string[]) => {
    const next = foldCards(cards.current, ids);
    if (next === cards.current) return;
    cards.current = next;
    setFolds((n) => n + 1);
  }, []);

  const [panel, setPanel] = useState<Panel>(null);
  const [focus, setFocus] = useState<TicketAsk | null>(null);
  const rows = useMemo(() => (items ? panelRows(panel, tickets, line) : NO_ITEMS), [items, panel, tickets, line]);
  const open = useCallback((id: string) => {
    fold([id]);
    setPanel((p) => showTicket(p, id));
    setFocus((f) => ({ id, n: (f?.n ?? 0) + 1 }));
  }, [fold]);
  const close = useCallback(() => setPanel(null), []);

  // The panel keeps each ticket that it showed: one that closes now still says how.
  useLayoutEffect(() => setPanel((p) => withSeen(p, line)), [line]);
  // Each ticket of the panel is gone from the queue: there is nothing to show.
  const empty = panel !== null && items !== undefined && rows.length === 0;
  useLayoutEffect(() => { if (empty) setPanel(null); }, [empty]);
  const sentSeen = useRef(sent);
  useLayoutEffect(() => {
    if (sent === null || sent === sentSeen.current) return;
    sentSeen.current = sent;
    setPanel((p) => afterSend(p, line));
  }, [sent, line]);
  // Only a new press opens the panel: a thread that mounts again stays as it is.
  const askSeen = useRef(ask?.n);
  useLayoutEffect(() => {
    if (!ask || ask.n === askSeen.current) return;
    askSeen.current = ask.n;
    open(ask.id);
  }, [ask, open]);

  return {
    full, line, panel, rows, head: lineWords(panel ? rows : line, line.length), focus, fold, open, close,
    pressLine: () => setPanel((p) => pressLine(p, line)),
    pressRow: (id) => setPanel((p) => pressRow(p, id)),
  };
}
