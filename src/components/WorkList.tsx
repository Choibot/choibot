// src/components/WorkList.tsx — the work list of a lead for the user: a column of cards. The Work tab
// and the quick view beside the chat (`quick`) show the same list: first a card for each item whose
// tickets wait for the user, then a card for each item in work, then closed stacks: "To sort",
// "Later" (the items that come next), "Done this week" and (Work tab only) "Not work".
// A closed card is the title and at most one more line (cardFace, src/lib/workRow.ts): the ticket
// that waits, the snooze, the open workers with their state dots and the pull request number, or
// the server line. A press on the card opens it in place: the tickets, the workers, the pull
// requests, the note, the late mark, the answers of today and Change, Move to top, Drop (Bring back
// on a done row). The ticket line is its own button beside the title button: a press opens that
// ticket, never the card. An open stack has one row for each item; a press on a row opens it in place.
// Titles, notes, lines and worker labels are written by agents: they show as plain text only.
// The grip drags a card (or a row of the open "Later" stack) inside its group; a release sends the
// whole open order.
"use client";
import { useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode } from "react";
import type { NotWorkRow, OwnKind, PrMark, SortRow, WorkRow, WorkView } from "../../server/chief/work/types";
import { addWork, backWork, dropWork, lateWord, makeItem, moveId, orderWork, renameWork, settledOrder, shownIds, sortWord, topWork, type WriteResult } from "../lib/work";
import { answeredStrips, cardFace, heldStrips, laterOpen, nestPrs, stripLine, waitingStrips, workerWord, type CardFace } from "../lib/workRow";
import { ArrowRightIcon, CheckIcon, ChevronIcon, ExternalIcon, GripIcon, MinusIcon, PlusIcon } from "./SideIcons";
import { FilterIcon, GoneIcon, KindPill, StageMark } from "./WorkAllParts";
import s from "./WorkList.module.css";
import wa from "./WorkAll.module.css";

export type WorkActions = { area: string; openAgent: (id: string) => void; openTicket: (id: string) => void };

const TITLE_MAX = 120;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
type OpenGroup = "waits" | "work" | "next";
const OPEN_GROUPS: OpenGroup[] = ["waits", "work", "next"];
type Act = { key: string; label: string; onSelect: () => void };
type StackKind = "sort" | "later" | "done" | "notwork";
const STACK_MARK: Record<StackKind, string> = {
  sort: "data-sort-fold", later: "data-next-fold", done: "data-done-fold", notwork: "data-notwork-fold",
};
// The mark before a stack's label: the marks of the Work page ("Later" is its "Next", "Done" its "Done").
// Made at render time (no JSX runs when the module loads).
function stackIcon(kind: StackKind): ReactNode {
  if (kind === "later") return <StageMark stage="next" />;
  if (kind === "done") return <StageMark stage="done" />;
  return <span className={wa.mk} data-tone="ink2">{kind === "sort" ? <FilterIcon /> : <GoneIcon />}</span>;
}

// A state dot. The colour is not the only sign: each dot has a name for a screen reader.
export type DotWord = "turn" | "snoozed" | "runs" | "held" | "idle" | "error" | "done";
const DOT_NAME: Record<DotWord, string> = {
  turn: "Waits for you", snoozed: "Snoozed", runs: "Runs", held: "Held", idle: "Idle", error: "Error", done: "Done",
};
// `name`: another name for a screen reader (a ticket on hold has the snoozed dot, named "On hold").
export function StateDot({ dot, name }: { dot: DotWord | null; name?: string }) {
  if (!dot) return <span className={s.dot} aria-hidden />;
  return <span className={s.dot} data-dot={dot} role="img" aria-label={name ?? DOT_NAME[dot]} />;
}

// The mark of a row in "Done this week": a check for a done item, a grey dash for a dropped one.
export function DoneMark({ dropped }: { dropped: boolean }) {
  return dropped
    ? <span className={s.check} data-dropped="" aria-hidden><MinusIcon size={14} /></span>
    : <span className={s.check} aria-hidden><CheckIcon size={14} /></span>;
}

// The line of a sort row or a "Not work" ticket: the words, then the late part in the warn colour.
function Line({ text, late }: { text: string; late: string }) {
  if (!text && !late) return null;
  return <span className={s.line}>{text}{late && <>{text ? " · " : ""}<span className={s.late}>{late}</span></>}</span>;
}

// One field and its buttons: Add a new item, Save a changed title, or Add from a ticket.
function ItemForm({ initial = "", label, onSubmit, onCancel }: {
  initial?: string; label: string; onSubmit: (title: string) => Promise<WriteResult>; onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; ref.current?.focus(); return () => { alive.current = false; }; }, []);
  const title = v.trim();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title || busy) return;
    setBusy(true);
    setErr(null);
    const r = await onSubmit(title);
    if (!alive.current) return;
    setBusy(false);
    if (!r.ok) setErr(r.text);
  };
  return (
    <form className={s.form} onSubmit={(e) => void submit(e)}>
      <input
        ref={ref} className={s.input} value={v} maxLength={TITLE_MAX} placeholder="What must the lead do?" aria-label="Item"
        enterKeyHint="done" onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onCancel(); } }}
      />
      <div className={s.formRow}>
        <span className={s.hint}>{err ? <span className={s.err} role="status">{err}</span> : "The lead gets it as an order."}</span>
        <button type="button" className={s.quiet} onClick={onCancel}>Cancel</button>
        <button type="submit" className={s.primary} disabled={!title || busy}>{label}</button>
      </div>
    </form>
  );
}

// A ticket in "Not work". The ticket's title is a worker's words: it shows only as the quote in the
// row title, and "Make it an item" opens an EMPTY field, so the item holds the user's own words.
export function NotWorkEntry({ row: r, making, onMake, onCancel, onSubmit }: {
  row: NotWorkRow; making: boolean; onMake: () => void; onCancel: () => void; onSubmit: (title: string) => Promise<WriteResult>;
}) {
  return (
    <div className={s.solo}>
      <b className={s.soloTitle}>Ticket “{r.title}”</b>
      <Line text={r.line} late="" />
      {making ? (
        <ItemForm label="Add" onCancel={onCancel} onSubmit={onSubmit} />
      ) : (
        <div className={s.acts}><button type="button" className={s.act} onClick={onMake}>Make it an item</button></div>
      )}
    </div>
  );
}

// "Pull request #7 · open": no "#N" with no number, no state when it is unknown.
const prText = (p: PrMark): string => `Pull request${p.number !== null ? ` #${p.number}` : ""}${p.state === "unknown" ? "" : ` · ${p.state}`}`;
const cap = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

// The id of a row in the view (all groups that show item rows), or null when it left the view.
export function keepOpen(open: string | null, view: WorkView | null): string | null {
  if (open === null || !view) return null;
  return [view.waits, view.work, view.next, view.done].some((rows) => rows.some((r) => r.id === open)) ? open : null;
}

// Line 2 of a closed card. Only "ticket" is a control: its own button, beside the title button.
function Face({ face, openTicket }: { face: CardFace; openTicket: (id: string) => void }) {
  switch (face.kind) {
    case "none": return null;
    case "ticket":
      return (
        // The name starts with the visible line (label in name, WCAG 2.5.3), then says what a press does.
        <button type="button" className={s.go} data-face="ticket" data-go-ticket={face.ticket} aria-label={`${face.text}: open the ticket`} onClick={() => openTicket(face.ticket)}>
          <StateDot dot="turn" /><span className={s.goText}>{face.text}</span><ArrowRightIcon />
        </button>
      );
    case "snoozed":
      return <div className={s.m} data-face="snoozed"><StateDot dot="snoozed" /><span className={s.mt}>{face.text}</span></div>;
    case "line":
      return <div className={s.m} data-face="line"><StateDot dot={face.dot} /><span className={s.mt}>{face.text}</span></div>;
    case "workers":
      return (
        <div className={s.m} data-face="workers">
          {face.workers.map((w) => <span key={w.id} className={s.who}><StateDot dot={w.dot} /><span className={s.mt}>{w.label}</span></span>)}
          {face.more > 0 && <span className={s.more}>+{face.more}</span>}
          {face.pr !== null && <span className={s.pr}>#{face.pr}</span>}
        </div>
      );
  }
}

// One open-part line: a dot (or an empty place for one), the text, the icon at the right edge.
type PartLine = { id: string; text: string; dot: DotWord | null; dotName?: string };

// One item: a card (waits, work) or a row of an open stack (next, done). PURE (no hook): the list
// owns the state and passes it in. Closed: the title button (its ::after covers the whole item) and,
// on a card, line 2. Open: the part under the title, in this order: tickets, workers, pull
// requests, the note, the late mark, "N answered today", actions; an error at the end.
const NO_KINDS: readonly OwnKind[] = [];

export function ItemRow(p: {
  row: WorkRow; group: WorkRow["group"]; now: number; opened: boolean; answeredOpen: boolean; quick: boolean; dragging: boolean; error: string | null;
  kinds?: readonly OwnKind[]; // the added kinds of the console (the view of the area)
  onToggle: () => void; onAnswered: () => void; openTicket: (id: string) => void; openAgent: (id: string) => void;
  acts: Act[];
  onGripDown?: (e: ReactPointerEvent) => void;
}): ReactElement {
  const { row: r, group: g, now, quick, openTicket, openAgent } = p;
  const card = g === "waits" || g === "work";
  const n = r.nest;
  // A next row with no note shows its line; not the line of a ticket on hold: its ticket line says it.
  const note = r.note || (g === "next" && !r.links.tickets.some((t) => t.hold) ? r.line : "");
  const late = r.lateDays > 0 ? cap(lateWord(r.lateDays)) : "";
  // In a nest, a ticket on hold comes after the ones that wait, with the snoozed dot. With no nest
  // (always so in Next and Done): a linked ticket that waits (open, snoozed, not on hold) is a dark
  // ticket line; any other is a muted line with its state, so it does not look like one that waits.
  const waits = (t: WorkRow["links"]["tickets"][number]) => (t.status === "open" || t.status === "snoozed") && !t.hold;
  const tickets: PartLine[] = n
    ? [...waitingStrips(n), ...heldStrips(n)].map((t) => ({
      id: t.id, text: stripLine(t, now), dot: t.kind === "turn" ? "turn" : "snoozed", ...(t.kind === "hold" ? { dotName: "On hold" } : {}),
    }))
    : r.links.tickets.filter(waits).map((t) => ({ id: t.id, text: t.title, dot: t.status === "snoozed" ? "snoozed" : "turn" }));
  const oldTickets: PartLine[] = n ? [] : r.links.tickets.filter((t) => !waits(t))
    .map((t) => ({ id: t.id, text: `${t.title} · ${t.hold ? "on hold" : t.status === "answered" ? "answered" : "closed"}`, dot: null }));
  const workers: PartLine[] = n
    ? n.workers.map((w) => {
      const word = workerWord(w);
      return { id: w.id, text: word === "closed" ? `${w.label} · closed` : w.label, dot: word === "closed" ? null : word };
    })
    : r.links.agents.map((a) => ({ id: a.id, text: a.open ? a.label : `${a.label} · closed`, dot: null }));
  const prs = n ? nestPrs(n) : r.links.prs;
  const answered = answeredStrips(n);
  const canOpen = !!note || !!late || tickets.length + oldTickets.length + workers.length + prs.length + answered.length + p.acts.length > 0;
  const opened = p.opened && canOpen;
  const partId = `${quick ? "wq" : "wl"}-open-${r.id}`;
  const err = p.error ? <span className={s.err} role="status">{p.error}</span> : null;

  const title = (
    <>
      {g === "done" && <DoneMark dropped={!!r.dropped} />}
      <b className={s.title}>{r.title}</b>
      {r.kind && <KindPill kind={r.kind} kinds={p.kinds ?? NO_KINDS} />}
    </>
  );
  const line = (t: PartLine, kind: "ticket" | "answered" | "worker", onClick: () => void): ReactNode => (
    <button key={t.id} type="button" className={s.ln} data-line={kind} onClick={onClick}>
      <StateDot dot={t.dot} name={t.dotName} /><span className={s.lt}>{t.text}</span><ChevronIcon dir="right" />
    </button>
  );
  return (
    <div
      className={card ? s.card : s.srow} data-work-row={r.id} data-work-group={g} data-card={card ? "" : undefined}
      data-open={opened ? "" : undefined} data-done={g === "done" ? "" : undefined} data-dropped={r.dropped ? "" : undefined} data-drag={p.dragging ? "" : undefined}
    >
      {canOpen ? (
        <button type="button" className={s.pick} data-pick="" aria-expanded={opened} aria-controls={opened ? partId : undefined} onClick={p.onToggle}>{title}</button>
      ) : (
        <div className={s.pick} data-pick="">{title}</div>
      )}
      {p.onGripDown && (
        <span className={s.grip} title="Drag to reorder" aria-hidden onPointerDown={p.onGripDown} data-swipe-back="off"><GripIcon size={14} /></span>
      )}
      {card && !opened && <Face face={cardFace(r, now)} openTicket={openTicket} />}
      {opened ? (
        <div className={s.part} data-open-part="" id={partId}>
          {tickets.map((t) => line(t, "ticket", () => openTicket(t.id)))}
          {oldTickets.map((t) => line(t, "answered", () => openTicket(t.id)))}
          {workers.map((w) => line(w, "worker", () => openAgent(w.id)))}
          {prs.map((pr, i) => PR_URL.test(pr.url) ? (
            <a key={`${pr.url}:${i}`} className={s.ln} data-line="pr" href={pr.url} target="_blank" rel="noopener noreferrer">
              <StateDot dot={null} /><span className={s.lt}>{prText(pr)}</span><ExternalIcon />
            </a>
          ) : (
            <span key={`${pr.url}:${i}`} className={s.ln} data-line="pr"><StateDot dot={null} /><span className={s.lt}>{prText(pr)}</span></span>
          ))}
          {note && <p className={s.note} data-note="">{note}</p>}
          {late && <p className={s.lateMark} data-late="">{late}</p>}
          {answered.length > 0 && (
            <button type="button" className={s.sub} data-answered-fold="" aria-expanded={p.answeredOpen} onClick={p.onAnswered}>
              <span className={s.lt}>{`${answered.length} answered today`}</span><ChevronIcon dir={p.answeredOpen ? "up" : "down"} />
            </button>
          )}
          {p.answeredOpen && answered.map((t) => (
            <button key={t.id} type="button" className={s.ln} data-line="answered" onClick={() => openTicket(t.id)}>
              <StateDot dot={null} />
              <span className={s.lt}><span className={s.aTitle}>{t.title}</span><span className={s.aWord}>{t.word || "Answered"}</span></span>
              <ChevronIcon dir="right" />
            </button>
          ))}
          {p.acts.length > 0 && (
            <div className={s.acts} data-acts="">
              {p.acts.map((a) => <button key={a.key} type="button" className={s.act} onClick={a.onSelect}>{a.label}</button>)}
            </div>
          )}
          {err}
        </div>
      ) : err && <div className={s.after}>{err}</div>}
    </div>
  );
}

// A closed stack of rows: the head (label, count, chevron) on one surface with two card edges
// under it; open, one row for each item under the head. `mark` names it for the tests and the
// path test (data-next-fold, …).
function Stack({ kind, label, count, open, onToggle, idBase, children }: {
  kind: StackKind; label: string; count: number; open: boolean; onToggle: () => void; idBase: string; children: ReactNode;
}) {
  const id = `${idBase}-stack-${kind}`;
  return (
    <section className={s.stack} data-stack={kind} data-open={open ? "" : undefined}>
      <div className={s.stackCard}>
        <button type="button" className={s.stackHead} {...{ [STACK_MARK[kind]]: "" }} aria-expanded={open} aria-controls={open ? id : undefined} onClick={onToggle}>
          {stackIcon(kind)}
          <span className={s.stackLabel}>{label}</span>
          <span className={s.count}>{count}</span>
          <span className={s.cv} aria-hidden><ChevronIcon dir="right" /></span>
        </button>
        {open && <div className={s.stackBody} id={id}>{children}</div>}
      </div>
    </section>
  );
}

// `quick`: the panel beside the chat. It is the same list; it leaves out the "Not work" stack and
// ends with "Full list" beside "Add an item".
export function WorkList({ view, refusal, actions, quick }: { view: WorkView | null; refusal: string | null; actions: WorkActions; quick?: { onOpenFull: () => void } }) {
  const { area, openAgent, openTicket } = actions;
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [answeredOpen, setAnsweredOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  // null: the person did not press "Later" yet (then `laterOpen` decides).
  const [nextOpen, setNextOpen] = useState<boolean | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const [notWorkOpen, setNotWorkOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [making, setMaking] = useState<string | null>(null);
  const [rowErr, setRowErr] = useState<{ id: string; text: string } | null>(null);
  // The order of one group while it is dragged (until the next list from the server).
  // `saved`: the order was sent and accepted; it shows until the list has it (or 3 s).
  const [drag, setDrag] = useState<{ group: OpenGroup; ids: string[]; saved?: boolean } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const viewRef = useRef(view);
  viewRef.current = view;
  // A row that left the list closes; a new list never cancels a drag in progress: it clears the
  // order only once it has it.
  useEffect(() => {
    setOpenRow((o) => keepOpen(o, view));
    setEditId((e) => keepOpen(e, view));
    setDrag((d) => (d?.saved && view && settledOrder(d.ids, view[d.group].map((r) => r.id)) ? null : d));
  }, [view]);
  const savedKey = drag?.saved ? drag.ids.join(",") : null;
  useEffect(() => {
    if (savedKey === null) return;
    const t = setTimeout(() => setDrag((d) => (d?.saved ? null : d)), 3000);
    return () => clearTimeout(t);
  }, [savedKey]);

  const rowsOf = (g: OpenGroup): WorkRow[] => {
    const rows = view?.[g] ?? [];
    if (drag?.group !== g) return rows;
    const by = new Map(rows.map((r) => [r.id, r]));
    return shownIds(drag.ids, rows.map((r) => r.id)).flatMap((id) => by.get(id) ?? []);
  };

  // Drag by the grip, as the Agents list: the listeners sit on window (the live reorder can move
  // the grip's own row in the DOM, which drops pointer capture).
  const onGripDown = (e: ReactPointerEvent, g: OpenGroup, id: string) => {
    e.preventDefault();
    setRowErr(null);
    setDrag({ group: g, ids: (viewRef.current?.[g] ?? []).map((r) => r.id) });
    setDragId(id);
  };
  useEffect(() => {
    if (!dragId) return;
    let moved = false;
    const onMove = (e: PointerEvent) => {
      const row = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-work-row]");
      const over = row?.dataset.workRow;
      const cur = dragRef.current;
      if (!over || !cur || over === dragId || row?.dataset.workGroup !== cur.group) return;
      moved = true;
      setDrag({ group: cur.group, ids: moveId(cur.ids, dragId, over) });
    };
    const onUp = () => {
      setDragId(null);
      const cur = dragRef.current;
      const v = viewRef.current;
      if (!moved || !cur || !v) { setDrag(null); return; }
      // The whole open order: waits, in work, next, each in the order shown. The dragged group is
      // checked against the live view, so an id that left the group during the drag is not sent.
      const ids = OPEN_GROUPS.flatMap((g) => (g === cur.group ? shownIds(cur.ids, v[g].map((r) => r.id)) : v[g].map((r) => r.id)));
      setDrag({ ...cur, saved: false });
      void orderWork(area, ids).then((r) => {
        if (!r.ok) { setDrag(null); setRowErr({ id: dragId, text: r.text }); }
        else setDrag((d) => (d && d.ids.join(",") === cur.ids.join(",") ? { ...d, saved: true } : d));
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [dragId, area]);

  const act = (id: string, run: () => Promise<WriteResult>) => {
    setRowErr(null);
    void run().then((r) => { if (!r.ok) setRowErr({ id, text: r.text }); });
  };

  if (!view) {
    return <div className={s.wl} data-quick={quick ? "" : undefined}>{refusal ? <p className={s.empty}>{refusal}</p> : <div className={s.loading} aria-busy="true" />}</div>;
  }

  const now = Date.now();
  const empty = view.waits.length + view.sort.length + view.work.length + view.next.length + view.done.length === 0;
  const idBase = quick ? "wq" : "wl";

  const itemRow = (r: WorkRow, g: WorkRow["group"]) => {
    if (editId === r.id) {
      // "Change": the form takes the place of the item's content, on the same surface.
      return (
        <div key={r.id} className={g === "waits" || g === "work" ? s.card : s.srow} data-work-row={r.id} data-work-group={g} data-edit="">
          <ItemForm initial={r.title} label="Save" onCancel={() => setEditId(null)} onSubmit={async (t) => { const x = await renameWork(area, r.id, t); if (x.ok) setEditId(null); return x; }} />
        </div>
      );
    }
    const acts: Act[] = g === "done"
      ? [{ key: "back", label: "Bring back", onSelect: () => act(r.id, () => backWork(area, r.id)) }]
      : [
        { key: "change", label: "Change", onSelect: () => { setEditId(r.id); setOpenRow(null); } },
        { key: "top", label: "Move to top", onSelect: () => act(r.id, () => topWork(area, r.id)) },
        { key: "drop", label: "Drop", onSelect: () => act(r.id, () => dropWork(area, r.id)) },
      ];
    const opened = openRow === r.id;
    return (
      <ItemRow
        key={r.id} row={r} group={g} now={now} kinds={view.kinds} opened={opened} answeredOpen={opened && answeredOpen} quick={!!quick}
        dragging={r.id === dragId} error={rowErr?.id === r.id ? rowErr.text : null}
        onToggle={() => { setOpenRow(opened ? null : r.id); setAnsweredOpen(false); }}
        onAnswered={() => setAnsweredOpen((v) => !v)} openTicket={openTicket} openAgent={openAgent} acts={acts}
        onGripDown={g !== "done" ? (e) => onGripDown(e, g as OpenGroup, r.id) : undefined}
      />
    );
  };

  const sortRow = (r: SortRow) => (
    <button key={r.ticket} type="button" className={s.sortRow} data-sort-ticket={r.ticket} onClick={() => openTicket(r.ticket)}>
      <b className={s.soloTitle}>{r.title}</b>
      <Line text={r.line} late={sortWord(r.lateDays)} />
    </button>
  );

  const notWorkRow = (r: NotWorkRow) => (
    <NotWorkEntry
      key={r.ticket} row={r} making={making === r.ticket} onMake={() => setMaking(r.ticket)} onCancel={() => setMaking(null)}
      onSubmit={async (t) => { const x = await makeItem(area, r.ticket, t); if (x.ok) setMaking(null); return x; }}
    />
  );

  return (
    <div className={s.wl} data-quick={quick ? "" : undefined}>
      {empty && <p className={s.empty}>No items yet. The lead adds its work here.</p>}
      {rowsOf("waits").map((r) => itemRow(r, "waits"))}
      {rowsOf("work").map((r) => itemRow(r, "work"))}
      {view.sort.length > 0 && (
        <Stack kind="sort" label="To sort" count={view.sort.length} open={sortOpen} onToggle={() => setSortOpen((v) => !v)} idBase={idBase}>
          {view.sort.map(sortRow)}
        </Stack>
      )}
      {view.next.length > 0 && (
        <Stack kind="later" label="Later" count={view.next.length} open={laterOpen(nextOpen, view)} onToggle={() => setNextOpen(!laterOpen(nextOpen, view))} idBase={idBase}>
          {rowsOf("next").map((r) => itemRow(r, "next"))}
        </Stack>
      )}
      {view.done.length > 0 && (
        <Stack kind="done" label="Done this week" count={view.done.length} open={doneOpen} onToggle={() => setDoneOpen((v) => !v)} idBase={idBase}>
          {view.done.map((r) => itemRow(r, "done"))}
        </Stack>
      )}
      {!quick && view.notWork.length > 0 && (
        <Stack kind="notwork" label="Not work" count={view.notWork.length} open={notWorkOpen} onToggle={() => setNotWorkOpen((v) => !v)} idBase={idBase}>
          {view.notWork.map(notWorkRow)}
        </Stack>
      )}
      {adding && (
        <div className={s.card} data-add-form="">
          <ItemForm label="Add" onCancel={() => setAdding(false)} onSubmit={async (t) => { const x = await addWork(area, t); if (x.ok) setAdding(false); return x; }} />
        </div>
      )}
      {(!adding || quick) && (
        <div className={s.foot}>
          {!adding && <button type="button" className={s.add} onClick={() => setAdding(true)}><PlusIcon size={14} />Add an item</button>}
          {quick && <button type="button" className={s.full} onClick={quick.onOpenFull}>Full list</button>}
        </div>
      )}
    </div>
  );
}
