// src/components/WorkAllParts.tsx — the small parts of the Work page: its icons, the ring of a goal,
// the mark of a stage and of a task, the kind pill, one row of a task, and the frame of a menu and
// of a dialog. A row is a control: its title button covers the whole row, and the ticket button is
// a sibling above it (no button inside a button). Titles, notes, ticket titles and goal names are
// plain text.
"use client";
import { useEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRightIcon } from "./SideIcons";
import { LeadAvatar } from "./LeadAvatar";
import { afterId, kindLook, prOf, rowWhen, workersText, type Goal, type KindRef, type OwnKind, type Task, type WorkStage } from "../lib/allWork";
import s from "./WorkAll.module.css";

function Svg({ size = 14, w = 1.5, children }: { size?: number; w?: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={w}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" style={{ flex: "none" }}>
      {children}
    </svg>
  );
}
export const PrIcon = () => <Svg><circle cx="4" cy="3.5" r="1.6" /><circle cx="4" cy="12.5" r="1.6" /><circle cx="12" cy="12.5" r="1.6" /><path d="M4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.5" /><path d="M9 3 7.5 4.5 9 6" /></Svg>;
export const DoneIcon = () => <Svg w={1.7}><circle cx="8" cy="8" r="6.2" /><path d="m5.4 8.2 1.8 1.8 3.4-3.6" /></Svg>;
export const GoneIcon = () => <Svg><circle cx="8" cy="8" r="6.2" /><path d="m6 6 4 4M10 6l-4 4" /></Svg>;
export const TodoIcon = () => <Svg><circle cx="8" cy="8" r="6" /></Svg>;
export const TickIcon = () => <Svg w={1.7}><path d="m3.5 8.5 3 3 6-7" /></Svg>;
export const GoalIcon = () => <Svg size={13}><path d="M3.5 14V2.5" /><path d="M3.5 3h8l-1.6 3 1.6 3h-8" /></Svg>;
export const BulbIcon = () => <Svg><path d="M5.5 10.5a4.5 4.5 0 1 1 5 0V12h-5z" /><path d="M6.5 14h3" /></Svg>;
export const FilterIcon = () => <Svg size={13}><path d="M2.5 4h11M4.5 8h7M6.5 12h3" /></Svg>;
export const ToTopIcon = () => <Svg size={13} w={1.6}><path d="M3.5 3h9M8 13V6.5M4.8 9.2 8 6l3.2 3.2" /></Svg>;
export const UpIcon = () => <Svg size={13} w={1.6}><path d="M8 13V3.5M4.2 7.2 8 3.5l3.8 3.7" /></Svg>;

// The ring of a goal: how far the goal is. It is the mark of a goal on the whole page.
export function Ring({ frac, size = 14 }: { frac: number; size?: number }) {
  const r = 5.4, c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(Number.isFinite(frac) ? frac : 0, 1));
  return (
    <svg className={s.ring} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <circle className={s.ringBase} cx="8" cy="8" r={r} fill="none" strokeWidth="2.4" />
      {f > 0 && <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeDasharray={`${(c * f).toFixed(2)} ${c.toFixed(2)}`} transform="rotate(-90 8 8)" />}
    </svg>
  );
}

const Dot = ({ tone }: { tone: "turn" | "run" | "warn" }) => <i className={s.dot} data-tone={tone} />;

// The mark of a stage: in a tile and in the head of a section.
export function StageMark({ stage }: { stage: WorkStage }) {
  if (stage === "you") return <span className={s.mk}><Dot tone="turn" /></span>;
  if (stage === "build") return <span className={s.mk}><Dot tone="run" /></span>;
  if (stage === "review") return <span className={s.mk} data-tone="ink1"><PrIcon /></span>;
  if (stage === "next") return <span className={s.mk} data-tone="ink2"><TodoIcon /></span>;
  return <span className={s.mk} data-tone="ok"><DoneIcon /></span>;
}
// The mark of a task: as its stage; a task in "Next" shows its place in the line of its lead.
export function TaskMark({ t, place }: { t: Task; place: number }) {
  const r = t.row;
  if (r.dropped) return <span className={s.mk} data-tone="ink2"><GoneIcon /></span>;
  if (r.stage === "build") return <span className={s.mk}><Dot tone={r.held ? "warn" : "run"} /></span>;
  if (r.stage === "next") return <span className={s.mk}><i className={s.rank}>{place}</i></span>;
  return <StageMark stage={r.stage} />;
}

// A kind as a pill or a dot: a built-in kind has its own colour (data-kind), an added kind the
// colour of its slot (data-kc); the name is plain text. An added kind that is not in the list: an
// empty cell.
export function KindPill({ kind, kinds }: { kind: KindRef; kinds: readonly OwnKind[] }) {
  const l = kindLook(kind, kinds);
  return l ? <span className={s.kd} data-kind={l.kind} data-kc={l.slot} title={l.slot ? l.name : undefined}>{l.name}</span> : <span />;
}
export function KindDot({ kind, kinds }: { kind: KindRef; kinds: readonly OwnKind[] }) {
  const l = kindLook(kind, kinds);
  return l ? <i className={s.kdot} data-kind={l.kind} data-kc={l.slot} title={l.name} /> : <span />;
}
export const GoalTag = ({ goal, frac }: { goal: Goal; frac: number }) => (
  <span className={s.goal}><Ring frac={frac} /><span>{goal.name}</span></span>
);
// The avatar of a lead with no name beside it.
export const Face = ({ area }: { area: string }) => <span title={area} style={{ display: "inline-flex" }}><LeadAvatar area={area} size={24} label={area} /></span>;

// What a row needs from the page.
export type RowCtx = {
  now: number; phone: boolean; narrow: boolean;
  one: boolean;                 // one lead is picked: a row shows no lead
  sel: string | null;           // the key of the task in the pane
  kinds: readonly OwnKind[];    // the added kinds of the console
  place: Map<string, number>;   // lib/allWork places()
  goal(id: string | undefined): Goal | undefined;
  frac(id: string): number;     // how far a goal is
  title(area: string, id: string): string | null; // the title of another task of the lead
  pick(key: string): void;
  openTicket(id: string): void;
};

const TicketPill = ({ t, c }: { t: Task; c: RowCtx }) => {
  const k = t.row.ticket;
  if (!k) return <span />;
  return (
    <button type="button" className={s.tkb} data-ticket={k.id} title="Open the ticket" onClick={() => c.openTicket(k.id)}>
      <span>{k.title}</span><ArrowRightIcon />
    </button>
  );
};

// The middle fact of a row: the ticket, the pull request, the workers, or what the task waits for.
function Detail({ t, c }: { t: Task; c: RowCtx }) {
  const r = t.row;
  if (r.dropped) return <span className={s.ink2}>Dropped</span>;
  const pr = prOf(r);
  const num = pr && pr.number !== null ? <span className={s.mono}>#{pr.number}</span> : null;
  if (r.stage === "done") return num ? <span className={s.ink2}>Merged {num}</span> : <span className={s.ink2}>Done</span>;
  if (r.stage === "you") return <TicketPill t={t} c={c} />;
  if (r.stage === "review") return <span className={`${s.ink1} ${s.cut}`}>{num ?? "Pull request"}{r.held && <span className={s.warnT}> · At a limit</span>}</span>;
  if (r.stage === "build") return r.held ? <span className={s.warnT}>At a limit</span> : <span className={s.ink1}>{workersText(Math.max(1, r.openWorkers))}</span>;
  const after = afterId(r.facts);
  const title = after ? c.title(t.area, after) : null;
  if (title) return <span className={`${s.ink2} ${s.cut}`}>After “{title}”</span>;
  return r.note ? <span className={`${s.ink2} ${s.cut}`}>{r.note}</span> : <span />;
}

// One row of a task. `noGoal`: the row is under its goal already.
export function TaskRow({ t, c, noGoal }: { t: Task; c: RowCtx; noGoal?: boolean }) {
  const r = t.row;
  const g = c.goal(r.goal);
  const sel = c.sel === t.key;
  const pick = (
    <button type="button" className={s.pick} data-pick="" aria-pressed={sel} onClick={() => c.pick(t.key)}>
      <TaskMark t={t} place={c.place.get(t.key) ?? 0} />
      <span className={s.t}>{r.title}</span>
    </button>
  );
  const when = <span className={s.when} data-late={r.stage !== "done" && r.lateDays >= 1 ? "" : undefined}>{rowWhen(r, c.now)}</span>;
  const marks = { "data-task": t.key, "data-sel": sel ? "" : undefined, "data-gone": r.dropped ? "" : undefined };
  if (c.phone) {
    const pr = prOf(r);
    const parts: ReactNode[] = [];
    if (!c.one) parts.push(<Face key="a" area={t.area} />);
    if (r.stage === "you") parts.push(<TicketPill key="t" t={t} c={c} />);
    else {
      if (r.kind && kindLook(r.kind, c.kinds)) parts.push(<KindPill key="k" kind={r.kind} kinds={c.kinds} />);
      if ((r.stage === "review" || (r.stage === "done" && !r.dropped)) && pr && pr.number !== null) parts.push(<span key="p" className={s.mono}>#{pr.number}</span>);
      if (r.held && (r.stage === "build" || r.stage === "review")) parts.push(<span key="h" className={s.warnT}>At a limit</span>);
      if (g && !noGoal) parts.push(<GoalTag key="g" goal={g} frac={c.frac(g.id)} />);
    }
    return (
      <div className={s.rw} {...marks}>
        {pick}{when}
        {parts.length > 0 && <span className={s.sub}>{parts}</span>}
      </div>
    );
  }
  const cols = ["18px", "minmax(0,1fr)", c.narrow ? "minmax(0,176px)" : "minmax(0,232px)"];
  const goalCell = !c.narrow && !noGoal;
  if (goalCell) cols.push("minmax(0,184px)");
  // The kind: 76 px holds the longest built-in name ("Marketing"); a longer added name ends in "…".
  cols.push(c.narrow ? "8px" : "76px");
  if (!c.one) cols.push("24px");
  cols.push("42px");
  return (
    <div className={s.rw} {...marks} style={{ gridTemplateColumns: cols.join(" ") }}>
      {pick}
      <Detail t={t} c={c} />
      {goalCell && (g ? <GoalTag goal={g} frac={c.frac(g.id)} /> : <span />)}
      {!r.kind ? <span /> : c.narrow ? <KindDot kind={r.kind} kinds={c.kinds} /> : <KindPill kind={r.kind} kinds={c.kinds} />}
      {!c.one && <Face area={t.area} />}
      {when}
    </div>
  );
}

// The frame of a menu. It opens with the focus on its picked item; the arrow keys move the focus;
// a press outside closes it (the button that opened it has data-menu-btn and closes it itself).
export function Menu({ at, label, onClose, children }: { at: CSSProperties; label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    (el.querySelector<HTMLElement>('[aria-checked="true"]') ?? el.querySelector<HTMLElement>("button"))?.focus();
    const out = (e: PointerEvent) => {
      const n = e.target instanceof Element ? e.target : null;
      if (n && (el.contains(n) || n.closest("[data-menu-btn]"))) return;
      close.current();
    };
    document.addEventListener("pointerdown", out);
    return () => document.removeEventListener("pointerdown", out);
  }, []);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "ArrowDown" ? (i + 1) % items.length : e.key === "ArrowUp" ? (i - 1 + items.length) % items.length
      : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : -1;
    if (e.key === "Tab") { close.current(); return; }
    if (to < 0 || !items.length) return;
    e.preventDefault();
    items[to]?.focus();
  };
  return <div ref={ref} className={s.menu} role="menu" aria-label={label} style={at} onKeyDown={onKey}>{children}</div>;
}

const CAN_FOCUS = "input, select, textarea, button:not(:disabled), a[href]";

// The frame of a dialog: a form over a scrim. The focus goes to its first field and stays inside;
// it goes back to where it was when the dialog closes. A press on the scrim closes the dialog.
export function Dialog({ label, onClose, onSubmit, children }: { label: string; onClose: () => void; onSubmit: () => void; children: ReactNode }) {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const was = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.querySelector<HTMLElement>(CAN_FOCUS)?.focus();
    return () => { if (was?.isConnected) was.focus(); };
  }, []);
  const onKey = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key !== "Tab") return;
    const els = [...(ref.current?.querySelectorAll<HTMLElement>(CAN_FOCUS) ?? [])];
    const first = els[0], last = els[els.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  return (
    <>
      <div className={s.scrim} onClick={onClose} />
      <div className={s.dlgAt}>
        <form ref={ref} className={s.dlg} role="dialog" aria-modal="true" aria-label={label} autoComplete="off" noValidate
          onSubmit={(e) => { e.preventDefault(); onSubmit(); }} onKeyDown={onKey}>
          {children}
        </form>
      </div>
    </>
  );
}
