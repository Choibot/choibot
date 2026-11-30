// src/components/WorkList.tsx — the Work tab of a lead: the lead's work list for the user (Waits for
// you, To sort, In work, Next, Done this week, and a closed fold of tickets the lead called not
// work). Titles, lines and worker labels are written by agents: they show as plain text only.
// An item in "Waits for you" or "In work" shows its nest at all times: its own ticket strips, then
// each worker (robot, label, state word, PR mark) with its strips, then the hand-linked PRs.
// A tap on any other row opens its links in place. The row menu has Change, Move to top, Drop (Bring back on
// a done row). The grip drags a row inside its group; a release sends the whole open order.
"use client";
import { Fragment, useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { Nest, NestWorker, NotWorkRow, PrMark, SortRow, Strip, WorkRow, WorkView } from "../../server/chief/work/types";
import { clockText } from "../lib/accounts";
import { addWork, backWork, dropWork, lateWord, makeItem, moveId, orderWork, renameWork, settledOrder, shownIds, sortWord, topWork, type WriteResult } from "../lib/work";
import { CheckIcon, ChevronIcon, GripIcon, InboxIcon, MinusIcon, MoreIcon, PlusIcon } from "./SideIcons";
import { WorkerRobot } from "./WorkerRobot";
import s from "./WorkList.module.css";

export type WorkActions = { area: string; openAgent: (id: string) => void; openTicket: (id: string) => void };

const TITLE_MAX = 120;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
type OpenGroup = "waits" | "work" | "next";
const OPEN_GROUPS: OpenGroup[] = ["waits", "work", "next"];

// The line of a row: the lead's words, then the late part in the warn colour.
function Line({ text, late }: { text: string; late: string }) {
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

// The mark before a row: the group's dot; in "Done this week" a check for a done item and a grey
// dash for a dropped one. `nest`: the state of an "In work" item's workers (a ring while one runs,
// amber when every open worker is held).
export function RowMark({ group, dropped, nest }: { group: WorkRow["group"]; dropped: boolean; nest?: Nest["state"] }) {
  if (group !== "done") return <span className={s.dot} data-g={group} data-nest={nest} aria-hidden />;
  return dropped
    ? <span className={s.check} data-dropped="" aria-hidden><MinusIcon size={14} /></span>
    : <span className={s.check} aria-hidden><CheckIcon size={14} /></span>;
}

// A ticket in "Not work". The ticket's title is a worker's words: it shows only as the quote in the
// row title, and "Make it an item" opens an EMPTY field, so the item holds the user's own words.
export function NotWorkEntry({ row: r, making, onMake, onCancel, onSubmit }: {
  row: NotWorkRow; making: boolean; onMake: () => void; onCancel: () => void; onSubmit: (title: string) => Promise<WriteResult>;
}) {
  return (
    <div className={`${s.row} ${s.plain}`}>
      <div className={s.tx}>
        <b className={s.title}>Ticket “{r.title}”</b>
        <Line text={r.line} late="" />
        {making ? (
          <ItemForm label="Add" onCancel={onCancel} onSubmit={onSubmit} />
        ) : (
          <div className={s.acts}><button type="button" className={s.mini} onClick={onMake}>Make it an item</button></div>
        )}
      </div>
    </div>
  );
}

// The mark of a pull request: "#7 open", "#7 merged", "#7 closed"; "#7" alone with no pr ticket;
// the state word alone when the url has no number ("" when there is neither).
export function prMarkText(p: PrMark): string {
  const num = p.number !== null ? `#${p.number}` : "";
  const state = p.state === "unknown" ? "" : p.state;
  return num && state ? `${num} ${state}` : num || state;
}

// A link only for a GitHub pull request url; any other url is plain text.
function PrTag({ pr, text }: { pr: PrMark; text: string }) {
  return PR_URL.test(pr.url)
    ? <a className={s.prMark} href={pr.url} target="_blank" rel="noopener noreferrer">{text}</a>
    : <span className={s.prMark}>{text}</span>;
}

// The pull request icon, on the grid of SideIcons (16 px, 1.5 stroke, currentColor).
function PrIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="12.5" r="1.5" />
      <path d="M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H7.5M9 3 7.5 4.5 9 6" />
    </svg>
  );
}

// The pill of a strip: "Your turn"; "Snoozed until 14:00" (the queue's words); the answer word.
function stripWord(t: Strip, now: number): string {
  if (t.kind === "turn") return "Your turn";
  if (t.kind === "snoozed") return t.until !== undefined ? `Snoozed until ${clockText(t.until, now)}` : "Snoozed";
  return t.word || "Answered";
}

// One ticket under an item or a worker. A tap opens the ticket.
function StripButton({ strip: t, now, onOpen }: { strip: Strip; now: number; onOpen: (id: string) => void }) {
  const word = stripWord(t, now);
  return (
    <button type="button" className={s.strip} data-strip="" data-kind={t.kind} aria-label={`Open ticket ${t.title}, ${word}`} onClick={() => onOpen(t.id)}>
      <span className={s.stripIcon}>{t.kind === "answered" ? <CheckIcon size={16} /> : <InboxIcon />}</span>
      <span className={s.stripTitle}>{t.title}</span>
      <span className={s.pill}>{word}</span>
    </button>
  );
}

// A worker: the button (robot with its state dot, label, state word) opens the agent; the PR mark is
// its sibling, never inside it.
function WorkerLine({ w, onOpen }: { w: NestWorker; onOpen: (id: string) => void }) {
  const mark = w.pr ? prMarkText(w.pr) : "";
  return (
    <div className={s.worker} data-worker={w.id}>
      <button type="button" className={s.wBtn} aria-label={`Open ${w.label}, ${w.word}`} onClick={() => onOpen(w.id)}>
        <WorkerRobot id={w.id} size={24} status={{ dot: w.dot, word: w.word }} />
        <span className={s.wText}>
          <span className={s.wLabel}>{w.label}</span>
          <span className={w.held ? `${s.wWord} ${s.held}` : s.wWord}>{w.word}</span>
        </span>
      </button>
      {w.pr && mark && <PrTag pr={w.pr} text={mark} />}
    </div>
  );
}

// A hand-linked pull request that no shown worker carries: "Pull request #7" and its state.
function PrLine({ pr }: { pr: PrMark }) {
  const state = pr.state === "unknown" ? "" : pr.state;
  const body = (
    <>
      <span className={s.prIcon}><PrIcon /></span>
      <span className={s.prText}>{pr.number !== null ? `Pull request #${pr.number}` : "Pull request"}</span>
      {state && <span className={s.prMark}>{state}</span>}
    </>
  );
  return PR_URL.test(pr.url)
    ? <a className={s.prLine} href={pr.url} target="_blank" rel="noopener noreferrer">{body}</a>
    : <span className={s.prLine}>{body}</span>;
}

// True when a nest has a line to show (an empty nest shows nothing).
const nestShows = (n?: Nest): n is Nest => !!n && n.own.length + n.workers.length + n.prs.length > 0;

// The nest of an item, in the server's order: own strips, each worker then its strips, the PRs.
function NestBlock({ nest, openAgent, openTicket }: { nest: Nest; openAgent: (id: string) => void; openTicket: (id: string) => void }) {
  const now = Date.now();
  return (
    <div className={s.nest}>
      {nest.own.map((t) => <StripButton key={t.id} strip={t} now={now} onOpen={openTicket} />)}
      {nest.workers.map((w) => (
        <Fragment key={w.id}>
          <WorkerLine w={w} onOpen={openAgent} />
          {w.tickets.map((t) => <StripButton key={t.id} strip={t} now={now} onOpen={openTicket} />)}
        </Fragment>
      ))}
      {nest.prs.map((p, i) => <PrLine key={`${p.url}:${i}`} pr={p} />)}
    </div>
  );
}

type MenuItem = { key: string; label: string; sep?: boolean; onSelect: () => void };

// The row menu: a press runs the item and closes; a press outside or Esc closes.
function RowMenu({ items, name }: { items: MenuItem[]; name: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  return (
    <div className={s.menuWrap} ref={ref} data-open={open ? "" : undefined}>
      <button type="button" className={s.dots} aria-label={`Actions for ${name}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}><MoreIcon size={16} /></button>
      {open && (
        <div className={s.menu} role="menu">
          {items.map((i, n) => (
            <button key={i.key} type="button" role="menuitem" className={s.menuItem} data-sep={i.sep && n > 0 ? "" : undefined} onClick={() => { setOpen(false); i.onSelect(); }}>{i.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

// `quick`: the compact view in the panel beside the chat. It is the same list; it leaves out the grip,
// the row menu, the "Not work" fold and the done rows (a closed fold), and ends with one button.
export function WorkList({ view, refusal, actions, quick }: { view: WorkView | null; refusal: string | null; actions: WorkActions; quick?: { onOpenFull: () => void } }) {
  const { area, openAgent, openTicket } = actions;
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [making, setMaking] = useState<string | null>(null);
  const [notWorkOpen, setNotWorkOpen] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [rowErr, setRowErr] = useState<{ id: string; text: string } | null>(null);
  // The order of one group while it is dragged (until the next list from the server).
  // `saved`: the order was sent and accepted; it shows until the list has it (or 3 s).
  const [drag, setDrag] = useState<{ group: OpenGroup; ids: string[]; saved?: boolean } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const viewRef = useRef(view);
  viewRef.current = view;
  // A new list never cancels a drag in progress: it clears the order only once it has it.
  useEffect(() => {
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
    return <div className={s.wl} data-quick={quick ? "" : undefined}>{refusal ? <p className={s.note}>{refusal}</p> : <div className={s.loading} aria-busy="true" />}</div>;
  }

  const empty = view.waits.length + view.sort.length + view.work.length + view.next.length + view.done.length === 0;
  const dot = (r: WorkRow, g: WorkRow["group"]) => <RowMark group={g} dropped={!!r.dropped} nest={g === "work" ? r.nest?.state : undefined} />;

  const links = (r: WorkRow) => {
    const { tickets, agents, prs } = r.links;
    if (!tickets.length && !agents.length && !prs.length) return null;
    return (
      <div className={s.links}>
        {tickets.map((t) => <button key={t.id} type="button" className={s.link} onClick={() => openTicket(t.id)}>Ticket “{t.title}”</button>)}
        {agents.map((a) => <button key={a.id} type="button" className={s.link} onClick={() => openAgent(a.id)}>{a.label}{a.open ? "" : " · closed"}</button>)}
        {prs.map((p) => {
          const text = `Pull request${p.number !== null ? ` #${p.number}` : ""}${p.state === "unknown" ? "" : ` · ${p.state}`}`;
          return PR_URL.test(p.url)
            ? <a key={p.url} className={s.link} href={p.url} target="_blank" rel="noopener noreferrer">{text}</a>
            : <span key={p.url} className={s.linkPlain}>{text}</span>;
        })}
      </div>
    );
  };

  const workRow = (r: WorkRow, g: WorkRow["group"]) => {
    const isOpenGroup = g !== "done" && g !== "sort";
    const items: MenuItem[] = g === "done"
      ? [{ key: "back", label: "Bring back", onSelect: () => act(r.id, () => backWork(area, r.id)) }]
      : [
        { key: "change", label: "Change", onSelect: () => { setEditId(r.id); setOpenRow(null); } },
        { key: "top", label: "Move to top", onSelect: () => act(r.id, () => topWork(area, r.id)) },
        { key: "drop", label: "Drop", sep: true, onSelect: () => act(r.id, () => dropWork(area, r.id)) },
      ];
    if (editId === r.id) {
      return (
        <div key={r.id} className={s.row} data-work-row={r.id} data-work-group={g}>
          <ItemForm initial={r.title} label="Save" onCancel={() => setEditId(null)} onSubmit={async (t) => { const x = await renameWork(area, r.id, t); if (x.ok) setEditId(null); return x; }} />
        </div>
      );
    }
    const opened = openRow === r.id;
    // A row with a shown nest shows its workers and tickets at all times: its title does not open a list.
    // Its line is the lead's note only (the nest says the ticket and the workers); the late word stays.
    const shown = nestShows(r.nest);
    const tap = !shown && r.links.tickets.length + r.links.agents.length + r.links.prs.length > 0;
    const lineText = shown ? r.note ?? "" : r.line;
    const late = lateWord(r.lateDays);
    return (
      <div key={r.id} className={s.row} data-work-row={r.id} data-work-group={g} data-done={g === "done" ? "" : undefined} data-drag={r.id === dragId ? "" : undefined} data-nested={shown ? "" : undefined}>
        {isOpenGroup && !quick && (
          <span className={s.grip} title="Drag to reorder" aria-hidden onPointerDown={(e) => onGripDown(e, g as OpenGroup, r.id)}><GripIcon size={14} /></span>
        )}
        {dot(r, g)}
        <div className={s.tx}>
          <button type="button" className={s.pick} aria-expanded={tap ? opened : undefined} data-flat={tap ? undefined : ""} onClick={tap ? () => setOpenRow(opened ? null : r.id) : undefined}>
            <b className={s.title}>{r.title}</b>
            {(!shown || lineText || late) && <Line text={lineText} late={late} />}
          </button>
          {tap && opened && links(r)}
          {shown && r.nest && <NestBlock nest={r.nest} openAgent={openAgent} openTicket={openTicket} />}
          {rowErr?.id === r.id && <span className={s.err} role="status">{rowErr.text}</span>}
        </div>
        {!quick && <RowMenu items={items} name={r.title} />}
      </div>
    );
  };

  const group = (key: string, head: string, count: number, body: React.ReactNode) => count > 0 && (
    <section key={key}>
      <h3 className={s.grp}>{head} <span className={s.n}>{count}</span></h3>
      <div className={s.card}>{body}</div>
    </section>
  );

  const sortRow = (r: SortRow) => (
    <div key={r.ticket} className={s.row}>
      <span className={s.dot} data-g="sort" aria-hidden />
      <div className={s.tx}>
        <button type="button" className={s.pick} onClick={() => openTicket(r.ticket)}>
          <b className={s.title}>Ticket “{r.title}”</b>
          <Line text={r.line} late={sortWord(r.lateDays)} />
        </button>
      </div>
    </div>
  );

  const notWorkRow = (r: NotWorkRow) => (
    <NotWorkEntry
      key={r.ticket} row={r} making={making === r.ticket} onMake={() => setMaking(r.ticket)} onCancel={() => setMaking(null)}
      onSubmit={async (t) => { const x = await makeItem(area, r.ticket, t); if (x.ok) setMaking(null); return x; }}
    />
  );

  return (
    <div className={s.wl} data-quick={quick ? "" : undefined}>
      {empty && <p className={s.note}>No items yet. The lead adds its work here.</p>}
      {group("waits", "Waits for you", view.waits.length, rowsOf("waits").map((r) => workRow(r, "waits")))}
      {group("sort", "To sort", view.sort.length, view.sort.map(sortRow))}
      {group("work", "In work", view.work.length, rowsOf("work").map((r) => workRow(r, "work")))}
      {group("next", "Next", view.next.length, rowsOf("next").map((r) => workRow(r, "next")))}
      {quick ? view.done.length > 0 && (
        <section>
          <button type="button" className={s.fold} aria-expanded={doneOpen} onClick={() => setDoneOpen((v) => !v)}>
            <ChevronIcon open={doneOpen} />Done this week <span className={s.n}>{view.done.length}</span>
          </button>
          {doneOpen && <div className={s.card}>{view.done.map((r) => workRow(r, "done"))}</div>}
        </section>
      ) : group("done", "Done this week", view.done.length, view.done.map((r) => workRow(r, "done")))}
      {adding ? (
        <div className={s.formCard}>
          <ItemForm label="Add" onCancel={() => setAdding(false)} onSubmit={async (t) => { const x = await addWork(area, t); if (x.ok) setAdding(false); return x; }} />
        </div>
      ) : (
        <button type="button" className={s.add} onClick={() => setAdding(true)}><PlusIcon size={16} />Add an item</button>
      )}
      {!quick && view.notWork.length > 0 && (
        <section>
          <button type="button" className={s.fold} aria-expanded={notWorkOpen} onClick={() => setNotWorkOpen((v) => !v)}>
            <ChevronIcon open={notWorkOpen} />Not work <span className={s.n}>{view.notWork.length}</span>
          </button>
          {notWorkOpen && <div className={s.card}>{view.notWork.map(notWorkRow)}</div>}
        </section>
      )}
      {quick && <button type="button" className={s.full} onClick={quick.onOpenFull}>Open the full list</button>}
    </div>
  );
}
