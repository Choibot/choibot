// src/components/TicketBar.tsx — the line above the message box: the open tickets that are no card
// in the thread. It has one height for one ticket and for twenty, so a ticket can stay open for
// days and the end of the thread stays free. A press opens the panel: one ticket shows at once,
// more are one row each and one row is open at a time. The content is the thread's own card
// (TicketCard, bare). Every item string is a React text node.
"use client";
import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { replyBlurEnds } from "../lib/queueGuard";
import { canUndo, ticketPhase } from "../lib/threadTickets";
import { answerSticks, rowScroll, spoken, waits } from "../lib/ticketLine";
import type { TicketLineState } from "../lib/useTicketLine";
import type { ThreadTickets } from "../lib/useThreadTickets";
import { endedText, phaseOf, TicketCard, type TicketCards } from "./ThreadTicket";
import { ChevronIcon } from "./SideIcons";
import s from "./TicketBar.module.css";

type BarProps = { bar: TicketLineState; tix: ThreadTickets; cards: TicketCards; nowTs: number };

// The panel has its own scroller: a fold in a card moves nothing in the thread.
const noop = (): void => {};

const rowHead = (box: HTMLElement | null, id: string): HTMLElement | null =>
  box?.querySelector<HTMLElement>(`[data-ticket-row="${CSS.escape(id)}"] > button`) ?? null;

export function TicketBar({ bar, tix, cards, nowTs }: BarProps) {
  const { line, panel, rows, focus } = bar;
  const box = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const open = panel !== null && rows.length > 0;
  const one = open && rows.length === 1;

  // Another place opened a ticket: the focus goes to its row, never to a text box (on a phone the
  // keyboard would cover the ticket).
  useLayoutEffect(() => {
    if (focus) (rowHead(box.current, focus.id) ?? head.current)?.focus({ preventScroll: true });
  }, [focus]);
  // An answer takes its own button or text box away. The focus then goes to the line, so Esc still
  // closes the panel.
  const inside = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!inside.current || inside.current.isConnected) return;
    inside.current = null;
    if (!document.activeElement || document.activeElement === document.body) head.current?.focus({ preventScroll: true });
  });

  if (!open && line.length === 0) return null;
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || !open || e.defaultPrevented || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    bar.close();
    head.current?.focus({ preventScroll: true });
  };
  return (
    <div className={s.bar}>
      <div
        ref={box} className={s.box} data-open={open ? "" : undefined} onKeyDown={onKeyDown}
        onFocus={(e) => { inside.current = e.target; }}
        onBlur={(e) => { if (replyBlurEnds(e.target, document)) inside.current = null; }}
      >
        <button
          ref={head} type="button" className={s.line} data-ticket-bar="" data-wrap={one ? "" : undefined}
          aria-label={spoken(bar.head, !open && line.some(waits))} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={bar.pressLine}
        >
          {!open && <i className={s.dot} data-tone={line.some(waits) ? "turn" : "idle"} aria-hidden />}
          <span>{bar.head}</span>
          <ChevronIcon dir={open ? "down" : "up"} />
        </button>
        {open && <TicketPanel id={panelId} bar={bar} tix={tix} cards={cards} nowTs={nowTs} />}
      </div>
    </div>
  );
}

function TicketPanel({ id, bar, tix, cards, nowTs }: BarProps & { id: string }) {
  const { rows, panel, focus } = bar;
  const { measure } = cards;
  const one = rows.length === 1;
  const openId = one ? rows[0].id : panel?.row ?? null;
  const shown = rows.find((i) => i.id === openId);
  const answers = shown !== undefined && ticketPhase(shown, nowTs) === "open";
  const area = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [sticks, setSticks] = useState(false);

  // After each change of a size or of the rows: does the answer part stay at the bottom edge, is
  // the text box in use still in view (the phone keyboard takes the room), and did a button move
  // (the shift guard).
  const settle = useCallback(() => {
    const el = area.current;
    if (!el) return;
    const answer = el.querySelector<HTMLElement>("[data-ticket-answer]");
    setSticks(answer !== null && answerSticks(answer.offsetHeight, el.clientHeight));
    const at = document.activeElement;
    if (at instanceof HTMLTextAreaElement && el.contains(at)) {
      const below = at.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
      if (below > 0) el.scrollTop += below + 8;
    }
    measure(false);
  }, [measure]);
  useLayoutEffect(settle, [rows, openId, sticks, settle]);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || !inner.current || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(settle);
    ro.observe(el);
    ro.observe(inner.current);
    const answer = el.querySelector("[data-ticket-answer]");
    if (answer) ro.observe(answer);
    return () => ro.disconnect();
  }, [openId, answers, settle]);

  // A row that opens comes into view: the panel scrolls only as far as the row needs, so the row
  // stays where the press was. Only the panel scrolls, not the page.
  useLayoutEffect(() => {
    const el = area.current;
    const row = openId === null ? null : el?.querySelector(`[data-ticket-row="${CSS.escape(openId)}"]`);
    if (el && row) el.scrollTop += rowScroll(row.getBoundingClientRect(), el.getBoundingClientRect());
  }, [openId, focus]);

  const content = (i: QueueItem) => {
    const phase = ticketPhase(i, nowTs);
    if (phase === "open") {
      return (
        <TicketCard
          item={i} bare sticks={sticks} nowTs={nowTs} readOnly={tix.readOnly} draft={tix.draft(i.id)}
          error={tix.error?.id === i.id ? tix.error.text : null}
          act={tix.act} setDraft={tix.setDraft} dismissError={tix.dismissError} saveSecret={tix.saveSecret}
          movedAt={cards.movedAt} onZoom={cards.onZoom} onToggle={noop}
        />
      );
    }
    return (
      <div className={s.ended}>
        <span>{endedText(i, phase, nowTs)}</span>
        {canUndo(i, nowTs, tix.undoMs, tix.readOnly) && <button type="button" className={s.undo} onClick={() => tix.undo(i)}>Undo</button>}
      </div>
    );
  };
  return (
    <div id={id} ref={area} className={s.area} data-ticket-panel="" data-many={one ? undefined : ""} role="group" aria-label="Open tickets" onScroll={() => measure(true)}>
      <div ref={inner}>
        {rows.map((i) => {
          const phase = ticketPhase(i, nowTs);
          const isOpen = i.id === openId && phase === "open";
          return (
            <div key={i.id} className={s.item} data-ticket-row={i.id}>
              {!one && (phase === "open" ? (
                <button type="button" className={s.row} data-wrap={isOpen ? "" : undefined} aria-label={spoken(i.title, waits(i))} aria-expanded={isOpen} onClick={() => bar.pressRow(i.id)}>
                  <i className={s.dot} data-tone={waits(i) ? "turn" : "idle"} aria-hidden />
                  <span>{i.title}</span>
                  <ChevronIcon dir={isOpen ? "up" : "down"} />
                </button>
              ) : (
                <div className={s.row} data-ended="">
                  <i className={s.dot} data-tone={phaseOf(i, phase).tone} aria-hidden />
                  <span>{i.title}</span>
                </div>
              ))}
              {(one || isOpen || phase !== "open") && <div className={s.in}>{content(i)}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
