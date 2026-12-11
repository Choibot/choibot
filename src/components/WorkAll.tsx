// src/components/WorkAll.tsx — the Work page: the tasks of all leads. The head (the view switch and
// "New task"), the filter line (a chip per lead, the Kind and Goal menus), then the list by stage
// (five tiles, a section per stage, the folds "Done this week" and "Ideas") or by goal
// (WorkAllGoals). A press on a row opens the task (WorkAllPane): in the pane at the right, over the
// list under 1100 px, in a full layer on a phone. A write changes nothing here by itself: the list
// comes again from the server on its event. Escape closes a dialog, then a menu, then the pane.
"use client";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowRightIcon, ChevronIcon, CloseIcon, PlusIcon } from "./SideIcons";
import { LeadAvatar } from "./LeadAvatar";
import { PhoneHeader } from "./PhoneHeader";
import { BulbIcon, Dialog, FilterIcon, GoalIcon, KindDot, Menu, Ring, StageMark, TaskRow, TickIcon, type RowCtx } from "./WorkAllParts";
import { GoalDialog, GoalView, RemoveGoalDialog, type GoalFolds } from "./WorkAllGoals";
import { KindDialog, RemoveKindDialog } from "./WorkAllKinds";
import { TaskPane, type PaneActs } from "./WorkAllPane";
import { ensureLeadLooks } from "../lib/leads";
import { useIdeas } from "../lib/useIdeas";
import type { UseAllWork } from "../lib/useAllWork";
import type { WriteResult } from "../lib/work";
import {
  NO_FILTER, NO_GOAL, NOTE_MAX, OPEN_STAGES, STAGE_NAME, TITLE_MAX,
  addGoal, addKind, addTask, allKinds, backTask, counts, doneTasks, dropTask, goalOf, goalSum, kindLook, labelTask, leadsOf, nextLine, openCount,
  orderTasks, places, removeGoal, removeKind, renameGoal, stageTasks, taskKey, tasksOf, topTask, upIds,
  type Filter, type Goal, type GoalSum, type KindRef, type NewTask, type OpenStage, type OwnKind, type Task, type WorkStage,
} from "../lib/allWork";
import s from "./WorkAll.module.css";

type View = "stage" | "goal";
type Dlg = { t: "task" } | { t: "goal" } | { t: "rename"; id: string } | { t: "remove"; id: string } | { t: "kind" } | { t: "unkind"; id: string };
type MenuState = { k: "kind" | "goal" | "act"; goal?: string; at: CSSProperties };
type Toast = { n: number; text: string; undo?: Task; bad?: boolean };
type Folds = GoalFolds & { done: boolean };

// The state that the page starts with (a test gives it; the page itself starts closed).
export type WorkAllStart = {
  view?: View; filter?: Partial<Filter>; sel?: string; folds?: Partial<Folds>; more?: string[]; small?: boolean; dlg?: Dlg;
};

// The view and the filters stay when the page opens again.
const mem: { view: View; filter: Filter } = { view: "stage", filter: NO_FILTER };

// How many rows a stage shows before "more". One lead picked: 8.
const LIMITS: Record<OpenStage, number> = { you: 5, review: 4, build: 5, next: 4 };
const PHONE_LIMITS: Record<OpenStage, number> = { you: 5, review: 2, build: 3, next: 4 };
const ONE_LEAD_LIMIT = 8;
const SHORT_NAME: Partial<Record<WorkStage, string>> = { you: "For you", done: "Done" };
const NO_GOALS: Goal[] = [];
const NO_KINDS: OwnKind[] = [];

// A window of middle width: the rows are narrow and the pane lies over the list.
function useSmall(start: boolean): boolean {
  const [small, setSmall] = useState(start);
  useEffect(() => {
    const m = window.matchMedia("(max-width: 1099px)");
    const up = () => setSmall(m.matches);
    up();
    m.addEventListener("change", up);
    return () => m.removeEventListener("change", up);
  }, []);
  return small;
}

const Select = ({ value, onChange, children }: { value: string; onChange(v: string): void; children: ReactNode }) => (
  <span className={s.selw}><select value={value} onChange={(e) => onChange(e.target.value)}>{children}</select><ChevronIcon dir="down" /></span>
);

// A new task: an order to one lead. `onSend` gives null when it is sent, else the sentence to show.
function TaskDialog({ leads, goals, kinds, area, goal, onClose, onSend }: {
  leads: string[]; goals: Goal[]; kinds: readonly OwnKind[]; area: string; goal: string; onClose(): void; onSend(area: string, t: NewTask): Promise<string | null>;
}) {
  const [title, setTitle] = useState("");
  const [lead, setLead] = useState(area);
  const [kind, setKind] = useState<string>("feature");
  const [under, setUnder] = useState(goal);
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submit = async () => {
    if (busy) return;
    if (!title.trim()) { setErr("Write the task first."); input.current?.focus(); return; }
    setBusy(true);
    const fail = await onSend(lead, { title, note, kind: allKinds(kinds).find((k) => k === kind) ?? null, goal: under || null });
    if (fail !== null) { setBusy(false); setErr(fail); }
  };
  return (
    <Dialog label="New task" onClose={onClose} onSubmit={() => void submit()}>
      <h2>New task</h2>
      <p>It goes to the lead as an order. The lead puts it last in its line.</p>
      <label className={s.ff}>
        <span>Task</span>
        <input ref={input} name="title" value={title} maxLength={TITLE_MAX} placeholder="What must be done" onChange={(e) => { setTitle(e.target.value); setErr(""); }} />
      </label>
      <label className={s.ff}>
        <span>Lead</span>
        <Select value={lead} onChange={setLead}>{leads.map((a) => <option key={a} value={a}>{a}</option>)}</Select>
      </label>
      <div className={s.two}>
        <label className={s.ff}>
          <span>Kind</span>
          <Select value={kind} onChange={setKind}>{allKinds(kinds).map((k) => <option key={k} value={k}>{kindLook(k, kinds)?.name}</option>)}</Select>
        </label>
        <label className={s.ff}>
          <span>Goal</span>
          <Select value={under} onChange={setUnder}><option value="">No goal</option>{goals.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</Select>
        </label>
      </div>
      <label className={s.ff}>
        <span>Note</span>
        <textarea name="note" rows={2} value={note} maxLength={NOTE_MAX} placeholder="More words for the lead, if you want" onChange={(e) => setNote(e.target.value)} />
      </label>
      <span className={s.err} role="status">{err}</span>
      <div className={s.dacts}>
        <button type="button" className={s.btn} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${s.btn} ${s.pri}`} disabled={busy}>Send to the lead</button>
      </div>
    </Dialog>
  );
}

function Item({ on, radio = true, onClick, children }: { on?: boolean; radio?: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" className={s.mi} role={radio ? "menuitemradio" : "menuitem"} aria-checked={radio ? !!on : undefined} onClick={onClick}>
      {children}{on && <TickIcon />}
    </button>
  );
}

export function WorkAll({ data, backlog = 0, phone = false, onBack, onOpenTicket, onOpenLead, onOpenBacklog, now: fixedNow, start }: {
  data: UseAllWork;
  backlog?: number;            // the tickets on hold of the Queue: with the ideas, the count of "Ideas"
  phone?: boolean;
  onBack?: () => void;         // the phone: back to the side menu
  onOpenTicket(id: string): void;
  onOpenLead(area: string): void;
  onOpenBacklog(): void;
  now?: number;
  start?: WorkAllStart;
}) {
  useEffect(ensureLeadLooks, []);
  const all = data.all;
  const ideas = useIdeas(all !== null).ideas.length;

  const [view, setView] = useState<View>(start?.view ?? mem.view);
  const [filter, setFilter] = useState<Filter>(start ? { ...NO_FILTER, ...start.filter } : mem.filter);
  const [sel, setSel] = useState<string | null>(start?.sel ?? null);
  const [folds, setFolds] = useState<Folds>({ done: false, nogoal: false, reached: false, ...start?.folds });
  const [more, setMore] = useState<ReadonlySet<string>>(() => new Set(start?.more));
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dlg, setDlg] = useState<Dlg | null>(start?.dlg ?? null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(() => fixedNow ?? Date.now());
  const small = useSmall(start?.small ?? false);
  const now = fixedNow ?? tick;

  useEffect(() => { mem.view = view; mem.filter = filter; }, [view, filter]);
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const id = setInterval(() => setTick(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [fixedNow]);

  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const secs = useRef<Partial<Record<WorkStage, HTMLElement | null>>>({});
  const menuBtn = useRef<HTMLElement | null>(null);
  const jump = useRef<WorkStage | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const writes = useRef(false);
  const toasts = useRef(0);

  const tasks = all ? tasksOf(all) : [];
  const leads = all ? leadsOf(all) : [];
  const goals = all?.goals ?? NO_GOALS;
  const kinds = all?.kinds ?? NO_KINDS;
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const place = places(tasks);
  const sums = new Map<string, GoalSum>(all ? goals.map((g) => [g.id, goalSum(all, tasks, g.id)]) : []);
  // A filter on a lead, a goal or an added kind that is gone is no filter.
  const f: Filter = {
    area: filter.area !== null && leads.includes(filter.area) ? filter.area : null,
    kind: filter.kind !== null && kindLook(filter.kind, kinds) ? filter.kind : null,
    goal: filter.goal === NO_GOAL || goalOf(goals, filter.goal ?? undefined) ? filter.goal : null,
  };
  const picked = sel ? byKey.get(sel) ?? null : null;
  const narrow = !phone && (small || picked !== null);

  const toTop = () => body.current?.scrollTo({ top: 0 });
  const say = (text: string, o: { undo?: Task; bad?: boolean } = {}) => setToast({ n: ++toasts.current, text, ...o });
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), toast.bad ? 8000 : toast.undo ? 6000 : 3500);
    return () => clearTimeout(id);
  }, [toast]);

  // One write at a time. The list changes when the event of the write comes.
  const write = async (fn: () => Promise<WriteResult>): Promise<WriteResult | null> => {
    if (writes.current) return null;
    writes.current = true;
    setBusy(true);
    const r = await fn();
    writes.current = false;
    if (!alive.current) return null;
    setBusy(false);
    return r;
  };
  // A write of the list: its words show in the status line.
  const act = async (fn: () => Promise<WriteResult>, done: string, undo?: Task): Promise<boolean> => {
    const r = await write(fn);
    if (!r) return false;
    if (r.ok) say(done, { undo }); else say(r.text, { bad: true });
    return r.ok;
  };
  // A write of a dialog: null closes the dialog, a sentence stays in it.
  const send = async (fn: () => Promise<WriteResult>, done: string, then?: () => void): Promise<string | null> => {
    const r = await write(fn);
    if (!r) return alive.current ? "Another change is not done yet. Try again in a moment." : null;
    if (!r.ok) return r.text;
    setDlg(null);
    then?.();
    say(done);
    return null;
  };

  const closeMenu = (focus = false) => {
    setMenu(null);
    if (focus) menuBtn.current?.focus();
  };
  const openMenu = (k: MenuState["k"], btn: HTMLElement, goal?: string) => {
    if (menu && menu.k === k && menu.goal === goal) { closeMenu(); return; }
    const box = root.current?.getBoundingClientRect();
    if (!box) return;
    const r = btn.getBoundingClientRect();
    const rows = k === "kind" ? allKinds(kinds).length + 2 : k === "goal" ? goals.length + 2 : 2;
    const max = Math.max(120, box.height - 16);
    const h = Math.min(rows * (phone ? 44 : 34) + 10, max);
    const top = Math.max(8, Math.min(r.bottom - box.top + 6, box.height - h - 8));
    const side: CSSProperties = k === "act"
      ? { right: Math.max(8, box.right - r.right), transformOrigin: "top right" }
      : { left: Math.max(8, Math.min(r.left - box.left, box.width - 288)) };
    menuBtn.current = btn;
    setMenu({ k, goal, at: { top, maxHeight: max, overflowY: "auto", ...side } });
  };

  const changeView = (v: View) => {
    if (v === view) return;
    setView(v);
    setSel(null);
    closeMenu();
    toTop();
  };
  const pickLead = (a: string | null) => {
    setFilter({ ...filter, area: a });
    setMore(new Set());
    if (picked && a !== null && picked.area !== a) setSel(null);
    closeMenu();
    toTop();
  };
  const pick = (key: string) => {
    closeMenu();
    setSel((cur) => (cur === key && !phone ? null : key));
  };
  const toggleMore = (key: string) => setMore((cur) => {
    const next = new Set(cur);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const toggleFold = (k: keyof Folds) => setFolds((cur) => ({ ...cur, [k]: !cur[k] }));
  const toStage = (st: WorkStage) => {
    if (st === "done") setFolds((cur) => ({ ...cur, done: true }));
    jump.current = st;
  };
  useEffect(() => {
    const st = jump.current;
    if (!st) return;
    jump.current = null;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    secs.current[st]?.scrollIntoView({ block: "start", behavior: calm ? "auto" : "smooth" });
  });

  // A phone: the task layer covers the page, so the focus goes into it and comes back after.
  const sheet = useRef<HTMLDivElement>(null);
  const sheetKey = phone ? picked?.key : undefined;
  useEffect(() => {
    if (!sheetKey) return;
    const was = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheet.current?.querySelector<HTMLElement>("button")?.focus();
    return () => { if (was?.isConnected) was.focus(); };
  }, [sheetKey]);

  // Escape closes the thing on top: a dialog, then a menu, then the task.
  // A dialog of a goal or a kind that is gone (removed on another device) does not show: it is not on top.
  const dlgShown = dlg !== null && ((dlg.t !== "rename" && dlg.t !== "remove" && dlg.t !== "unkind") || (dlg.t === "unkind"
    ? kinds.some((k) => k.id === dlg.id) : goalOf(goals, dlg.id) !== undefined));
  const top = useRef({ dlg: dlgShown, menu, sel: picked });
  top.current = { dlg: dlgShown, menu, sel: picked };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.target instanceof HTMLSelectElement) return;
      const t = top.current;
      if (t.dlg) setDlg(null);
      else if (t.menu) { setMenu(null); menuBtn.current?.focus(); }
      else if (t.sel) setSel(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const goalName = (id: string | null): string => goalOf(goals, id ?? undefined)?.name ?? "";
  const pane: PaneActs = {
    busy,
    close: () => setSel(null),
    openTicket: onOpenTicket,
    openLead: onOpenLead,
    up: (t) => {
      const ids = upIds(nextLine(tasks, t.area), t.row.id);
      if (ids) void act(() => orderTasks(t.area, ids), `Moved up. ${t.area} gets the new order.`);
    },
    top: (t) => void act(() => topTask(t.area, t.row.id), `Moved to the top. ${t.area} starts it next.`),
    kind: (t, kind) => void act(() => labelTask(t.area, t.row.id, { kind }), `Kind changed. ${t.area} gets a notice.`),
    goal: (t, goal) => void act(() => labelTask(t.area, t.row.id, { goal }),
      goal ? `Now under “${goalName(goal)}”. ${t.area} gets a notice.` : `No goal now. ${t.area} gets a notice.`),
    drop: (t) => void act(() => dropTask(t.area, t.row.id), `Dropped. ${t.area} gets a notice.`, t).then((ok) => { if (ok && alive.current) setSel(null); }),
    back: (t) => void act(() => backTask(t.area, t.row.id), `Back in the line of ${t.area}.`),
  };
  const undo = () => {
    const t = toast?.undo;
    if (t) void act(() => backTask(t.area, t.row.id), `Back in the line of ${t.area}.`);
  };

  const c: RowCtx = {
    now, phone, narrow, one: f.area !== null, sel: picked?.key ?? null, place, kinds,
    goal: (id) => goalOf(goals, id),
    frac: (id) => sums.get(id)?.frac ?? 0,
    title: (area, id) => byKey.get(taskKey(area, id))?.row.title ?? null,
    pick, openTicket: onOpenTicket,
  };

  const seg = (
    <div className={s.seg} role="group" aria-label="View">
      <button type="button" aria-pressed={view === "stage"} onClick={() => changeView("stage")}>{phone ? "Stage" : "By stage"}</button>
      <button type="button" aria-pressed={view === "goal"} onClick={() => changeView("goal")}>{phone ? "Goal" : "By goal"}</button>
    </div>
  );
  const ready = all !== null && leads.length > 0;
  const newTask = () => { closeMenu(); setDlg({ t: "task" }); };
  const newGoal = () => { closeMenu(); setDlg({ t: "goal" }); };

  const head = phone ? (
    <PhoneHeader onBack={onBack ?? (() => {})} title="Work" right={ready && (
      <span className={s.headR}>
        {seg}
        <button type="button" className={s.fab} aria-label={view === "goal" ? "New goal" : "New task"} onClick={view === "goal" ? newGoal : newTask}><PlusIcon /></button>
      </span>
    )} />
  ) : (
    <div className={s.head}>
      <h1 className={s.h1}>Work</h1>
      {ready && seg}
      <span className={s.sp} />
      {ready && view === "goal" && <button type="button" className={s.btn} onClick={newGoal}><PlusIcon size={14} />New goal</button>}
      {ready && <button type="button" className={`${s.btn} ${s.pri}`} onClick={newTask}><PlusIcon size={14} />New task</button>}
    </div>
  );

  const goalF = goalOf(goals, f.goal ?? undefined);
  const chips = ready && (
    <div className={s.chips} role="group" aria-label="Filters">
      <button type="button" className={s.chip} aria-pressed={f.area === null} onClick={() => pickLead(null)}>All<span className={s.n}>{openCount(tasks, null)}</span></button>
      {leads.map((a) => (
        <button key={a} type="button" className={s.chip} data-lead={a} aria-pressed={f.area === a} onClick={() => pickLead(a)}>
          <LeadAvatar area={a} size={12} />{a}<span className={s.n}>{openCount(tasks, a)}</span>
        </button>
      ))}
      {phone ? <span className={s.vr} /> : <span className={s.sp} />}
      <button type="button" className={s.chip} data-menu-btn="" data-set={f.kind ? "" : undefined} aria-haspopup="menu" aria-expanded={menu?.k === "kind"}
        onClick={(e) => openMenu("kind", e.currentTarget)}>
        {f.kind ? <KindDot kind={f.kind} kinds={kinds} /> : !phone && <FilterIcon />}{f.kind ? kindLook(f.kind, kinds)?.name : "Kind"}<ChevronIcon dir="down" />
      </button>
      {view === "stage" && (
        <button type="button" className={s.chip} data-menu-btn="" data-set={f.goal ? "" : undefined} aria-haspopup="menu" aria-expanded={menu?.k === "goal"}
          onClick={(e) => openMenu("goal", e.currentTarget)}>
          {goalF ? <Ring frac={sums.get(goalF.id)?.frac ?? 0} /> : <GoalIcon />}
          <span className={s.cut}>{goalF ? goalF.name : f.goal === NO_GOAL ? "No goal" : "Goal"}</span><ChevronIcon dir="down" />
        </button>
      )}
    </div>
  );

  const stageView = () => {
    const n = counts(tasks, f);
    const lists = OPEN_STAGES.map((st) => [st, stageTasks(tasks, st, leads, f)] as const).filter(([, l]) => l.length > 0);
    const done = doneTasks(tasks, f);
    const dropped = done.filter((t) => t.row.dropped).length;
    const doneSum = [n.done ? `${n.done} done` : "", dropped ? `${dropped} dropped` : ""].filter(Boolean).join(" · ");
    const tiles: WorkStage[] = phone ? [...OPEN_STAGES] : [...OPEN_STAGES, "done"];
    const anyFilter = f.area !== null || f.kind !== null || f.goal !== null;
    return (
      <div className={s.list}>
        <div className={`${s.card} ${s.stats}`}>
          {tiles.map((st) => (
            <button key={st} type="button" className={s.tile} data-tile={st} data-zero={n[st] ? undefined : ""} onClick={() => toStage(st)}>
              <span className={s.l}><StageMark stage={st} />{(phone || narrow ? SHORT_NAME[st] : undefined) ?? STAGE_NAME[st]}</span><b>{n[st]}</b>
            </button>
          ))}
        </div>
        {lists.map(([st, items]) => {
          const key = `more:${st}`;
          const lim = f.area !== null ? ONE_LEAD_LIMIT : (phone ? PHONE_LIMITS : LIMITS)[st];
          const open = more.has(key);
          const shown = open ? items : items.slice(0, lim);
          const rest = items.length - shown.length;
          return (
            <section key={st} className={s.sec} data-stage={st} ref={(el) => { secs.current[st] = el; }}>
              <div className={s.sh}>
                <StageMark stage={st} /><h2>{STAGE_NAME[st]}</h2><span className={s.n}>{items.length}</span>
                {st === "next" && !phone && <span className={s.hint}>{f.area === null ? "Each lead takes its own next task" : `In the order of ${f.area}`}</span>}
              </div>
              <div className={s.card}>
                {shown.map((t) => <TaskRow key={t.key} t={t} c={c} />)}
                {rest > 0 ? (
                  <button type="button" className={s.more} aria-expanded={false} onClick={() => toggleMore(key)}>
                    <ChevronIcon dir="down" />{st === "next" && f.area === null ? `${rest} more, in the order of each lead` : `${rest} more`}
                  </button>
                ) : open && items.length > lim ? (
                  <button type="button" className={s.more} aria-expanded onClick={() => toggleMore(key)}><ChevronIcon dir="up" />Show less</button>
                ) : null}
              </div>
            </section>
          );
        })}
        {lists.length === 0 && (
          <p className={s.nothing}>
            {tasks.length === 0 ? "No task yet. A lead adds its tasks, or you add one." : anyFilter ? "No open task fits these filters." : "No open task."}
          </p>
        )}
        <div className={s.folds}>
          <div className={s.card} data-fold="done" data-open={folds.done ? "" : undefined} ref={(el) => { secs.current.done = el; }}>
            <button type="button" className={s.fold} aria-expanded={folds.done} onClick={() => toggleFold("done")}>
              <ChevronIcon dir={folds.done ? "down" : "right"} />Done this week<span className={s.n}>{done.length}</span>
              <span className={s.sp} /><span className={s.r}>{doneSum}</span>
            </button>
            {folds.done && (done.length > 0 ? done.map((t) => <TaskRow key={t.key} t={t} c={c} />) : <div className={s.empty}>Nothing this week.</div>)}
          </div>
          <div className={s.card} data-fold="ideas">
            <button type="button" className={s.fold} onClick={onOpenBacklog}>
              <BulbIcon />Ideas<span className={s.n}>{backlog + ideas}</span>
              <span className={s.sp} /><span className={s.r}>In the Backlog<ArrowRightIcon /></span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  const content = data.refusal ? <p className={s.nothing} role="status">{data.refusal}</p>
    : all === null ? null
    : leads.length === 0 ? <p className={s.nothing}>No lead yet. The tasks of your leads show here.</p>
    : view === "goal" ? (
      <GoalView tasks={tasks} leads={leads} goals={goals} sums={sums} filter={f} c={c} more={more} onMore={toggleMore}
        folds={folds} onFold={toggleFold} menuOf={menu?.k === "act" ? menu.goal ?? null : null} onMenu={(id, btn) => openMenu("act", btn, id)} />
    ) : stageView();

  const taskPane = picked && (
    <TaskPane t={picked} tasks={tasks} goals={goals} kinds={kinds} place={place.get(picked.key) ?? 0} frac={c.frac} now={now} phone={phone} a={pane} />
  );
  const setKind = (kind: KindRef | null) => { setFilter({ ...filter, kind }); closeMenu(true); };
  const setGoal = (goal: string | null) => { setFilter({ ...filter, goal }); closeMenu(true); };
  const menuGoal = menu?.k === "act" ? goalOf(goals, menu.goal) : undefined;
  const dlgGoal = dlg && (dlg.t === "rename" || dlg.t === "remove") ? goalOf(goals, dlg.id) : undefined;
  const dlgKind = dlg?.t === "unkind" ? kinds.find((k) => k.id === dlg.id) : undefined;

  return (
    <div ref={root} className={s.root} data-work-all="" data-phone={phone ? "" : undefined}>
      {head}
      {chips}
      <div className={s.split} data-ov={small && !phone ? "" : undefined}>
        <div ref={body} className={s.body}>{content}</div>
        {!phone && taskPane && <aside className={s.pane} aria-label="Task">{taskPane}</aside>}
      </div>
      {phone && taskPane && (
        <div ref={sheet} className={s.sheet}>
          <PhoneHeader onBack={() => setSel(null)} title="Task" />
          <div className={s.sbody}>{taskPane}</div>
        </div>
      )}
      {menu?.k === "kind" && (
        <Menu at={menu.at} label="Kind" onClose={closeMenu}>
          <Item on={f.kind === null} onClick={() => setKind(null)}><i className={s.rg} data-k="" /><span>All kinds</span></Item>
          {allKinds(kinds).map((k) => {
            const own = kinds.find((x) => x.id === k);
            const item = <Item key={k} on={f.kind === k} onClick={() => setKind(k)}><KindDot kind={k} kinds={kinds} /><span>{kindLook(k, kinds)?.name}</span></Item>;
            if (!own) return item;
            return (
              <div key={k} className={s.mrow}>
                {item}
                <button type="button" className={s.mx} role="menuitem" aria-label={`Remove ${own.name}`} title="Remove"
                  onClick={() => { closeMenu(); setDlg({ t: "unkind", id: own.id }); }}><CloseIcon size={12} /></button>
              </div>
            );
          })}
          <Item radio={false} onClick={() => { closeMenu(); setDlg({ t: "kind" }); }}><PlusIcon size={14} /><span>New kind</span></Item>
        </Menu>
      )}
      {menu?.k === "goal" && (
        <Menu at={menu.at} label="Goal" onClose={closeMenu}>
          <Item on={f.goal === null} onClick={() => setGoal(null)}><i className={s.rg} /><span>All goals</span></Item>
          {goals.map((g) => <Item key={g.id} on={f.goal === g.id} onClick={() => setGoal(g.id)}><Ring frac={sums.get(g.id)?.frac ?? 0} /><span>{g.name}</span></Item>)}
          <Item on={f.goal === NO_GOAL} onClick={() => setGoal(NO_GOAL)}><i className={s.rg} /><span>No goal</span></Item>
        </Menu>
      )}
      {menuGoal && (
        <Menu at={menu?.at ?? {}} label={menuGoal.name} onClose={closeMenu}>
          <Item radio={false} onClick={() => { closeMenu(); setDlg({ t: "rename", id: menuGoal.id }); }}><span>Rename</span></Item>
          <Item radio={false} onClick={() => { closeMenu(); setDlg({ t: "remove", id: menuGoal.id }); }}><span>Remove</span></Item>
        </Menu>
      )}
      {dlg?.t === "task" && ready && (
        <TaskDialog leads={leads} goals={goals} kinds={kinds} area={f.area ?? leads[0] ?? ""} goal={view === "stage" && goalF ? goalF.id : ""} onClose={() => setDlg(null)}
          onSend={(area, t) => send(() => addTask(area, t), `Sent to ${area} as an order.`, () => {
            setView("stage");
            if (f.area !== null && f.area !== area) setFilter({ ...filter, area });
          })} />
      )}
      {dlg?.t === "goal" && (
        <GoalDialog goals={goals} onClose={() => setDlg(null)} onSave={(name) => send(() => addGoal(name), "Goal added. All leads see it now.")} />
      )}
      {dlg?.t === "rename" && dlgGoal && (
        <GoalDialog goal={dlgGoal} goals={goals} onClose={() => setDlg(null)} onSave={(name) => send(() => renameGoal(dlgGoal.id, name), "Goal renamed.")} />
      )}
      {dlg?.t === "remove" && dlgGoal && (
        <RemoveGoalDialog goal={dlgGoal} sum={sums.get(dlgGoal.id)} onClose={() => setDlg(null)} onRemove={() => send(() => removeGoal(dlgGoal.id), "Goal removed.")} />
      )}
      {dlg?.t === "kind" && (
        <KindDialog kinds={kinds} onClose={() => setDlg(null)} onSave={(name) => send(() => addKind(name), "Kind added. All leads see it now.")} />
      )}
      {dlg?.t === "unkind" && dlgKind && (
        <RemoveKindDialog kind={dlgKind} onClose={() => setDlg(null)} onRemove={() => send(() => removeKind(dlgKind.id), "Kind removed.")} />
      )}
      <div className={s.toastAt} role="status">
        {toast && (
          <div className={s.toast} key={toast.n}>
            <span>{toast.text}</span>
            {toast.undo && <button type="button" disabled={busy} onClick={undo}>Undo</button>}
          </div>
        )}
      </div>
    </div>
  );
}
