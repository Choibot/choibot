// src/components/WorkAllGoals.tsx — the Work page by goal: a card per goal (its ring, its leads, "N of
// M done", the bar of its tasks and its open tasks), then the folds "No goal" and "Reached". A goal
// with no task shows no count. Also the dialogs of a goal: new, rename and remove.
"use client";
import { useRef, useState } from "react";
import { ChevronIcon, MoreIcon } from "./SideIcons";
import { Dialog, DoneIcon, Face, Ring, TaskRow, type RowCtx } from "./WorkAllParts";
import { GOAL_NAME_MAX, fits, goalNameError, goalOf, openTasks, reached, type Filter, type Goal, type GoalSum, type Task } from "../lib/allWork";
import s from "./WorkAll.module.css";

const NO_SUM: GoalSum = { done: 0, open: [], you: 0, work: 0, next: 0, total: 0, frac: 0, leads: [] };
const tasksWord = (n: number): string => (n === 1 ? "1 task" : `${n} tasks`);

export type GoalFolds = { nogoal: boolean; reached: boolean };
type ViewProps = {
  tasks: Task[]; leads: string[]; goals: Goal[]; sums: Map<string, GoalSum>; filter: Filter; c: RowCtx;
  more: ReadonlySet<string>; onMore(key: string): void;
  folds: GoalFolds; onFold(k: keyof GoalFolds): void;
  menuOf: string | null; onMenu(goal: string, btn: HTMLElement): void;
};

function MenuBtn({ g, p }: { g: Goal; p: ViewProps }) {
  return (
    <button type="button" className={s.gm} data-menu-btn="" data-goal-menu={g.id} aria-haspopup="menu" aria-expanded={p.menuOf === g.id}
      aria-label="Rename or remove" onClick={(e) => p.onMenu(g.id, e.currentTarget)}>
      <MoreIcon size={16} />
    </button>
  );
}

const PARTS = [["d", "done"], ["y", "wait for you"], ["w", "in work"], ["n", "next"]] as const;

function GoalCard({ g, p }: { g: Goal; p: ViewProps }) {
  const sum = p.sums.get(g.id) ?? NO_SUM;
  const vis = sum.open.filter((t) => fits(t, p.filter, true));
  const key = `g:${g.id}`, lim = p.c.phone ? 3 : 5;
  const all = p.more.has(key);
  const shown = all ? vis : vis.slice(0, lim);
  const rest = vis.length - shown.length;
  const n = { d: sum.done, y: sum.you, w: sum.work, n: sum.next };
  const words = PARTS.filter(([k]) => n[k] > 0).map(([k, l]) => `${n[k]} ${l}`);
  const filt = p.filter.area !== null || p.filter.kind !== null;
  return (
    <div className={s.card} data-goal={g.id}>
      <div className={s.gh}>
        <Ring frac={sum.frac} size={20} />
        <h2>{g.name}</h2>
        {sum.leads.length > 0 && <span className={s.who}>{sum.leads.map((a) => <Face key={a} area={a} />)}</span>}
        {sum.total > 0 ? <span className={s.of}><b>{sum.done}</b> of {sum.total} done</span> : <span className={s.sp} />}
        <MenuBtn g={g} p={p} />
      </div>
      <div className={s.bar} role="img" aria-label={words.join(", ") || "No task yet"}>
        {PARTS.map(([k, l]) => (n[k] > 0 ? <i key={k} data-p={k} style={{ flex: n[k] }} title={`${n[k]} ${l}`} /> : null))}
      </div>
      {shown.map((t) => <TaskRow key={t.key} t={t} c={p.c} noGoal />)}
      {vis.length === 0 && (
        <div className={s.empty}>
          {sum.total === 0 ? "No task yet. A lead puts tasks under this goal." : filt ? "No open task here fits the filters." : "No open task."}
        </div>
      )}
      {rest > 0 ? <button type="button" className={s.more} aria-expanded={false} onClick={() => p.onMore(key)}><ChevronIcon dir="down" />{rest} more</button>
        : all && vis.length > lim ? <button type="button" className={s.more} aria-expanded onClick={() => p.onMore(key)}><ChevronIcon dir="up" />Show less</button> : null}
    </div>
  );
}

export function GoalView(p: ViewProps) {
  const sumOf = (g: Goal): GoalSum => p.sums.get(g.id) ?? NO_SUM;
  const live = p.goals.filter((g) => !reached(sumOf(g)));
  const got = p.goals.filter((g) => reached(sumOf(g)));
  const noGoal = openTasks(p.tasks, p.leads, p.filter, true).filter((t) => !goalOf(p.goals, t.row.goal));
  return (
    <div className={s.list}>
      {p.goals.length > 0 ? (
        <div className={s.leg}>
          <span><i data-p="d" />Done</span><span><i data-p="y" />Waits for you</span><span><i data-p="w" />In work</span><span><i data-p="n" />Next</span>
        </div>
      ) : <p className={s.nothing}>No goal yet. Add a goal: your leads put their tasks under it.</p>}
      {live.map((g) => <GoalCard key={g.id} g={g} p={p} />)}
      {(noGoal.length > 0 || got.length > 0) && (
        <div className={s.folds}>
          {noGoal.length > 0 && (
            <div className={s.card} data-fold="nogoal" data-open={p.folds.nogoal ? "" : undefined}>
              <button type="button" className={s.fold} aria-expanded={p.folds.nogoal} onClick={() => p.onFold("nogoal")}>
                <ChevronIcon dir={p.folds.nogoal ? "down" : "right"} />No goal<span className={s.n}>{noGoal.length}</span>
                <span className={s.sp} /><span className={s.r}>{noGoal.length === 1 ? "open task" : "open tasks"}</span>
              </button>
              {p.folds.nogoal && noGoal.map((t) => <TaskRow key={t.key} t={t} c={p.c} noGoal />)}
            </div>
          )}
          {got.length > 0 && (
            <div className={s.card} data-fold="reached" data-open={p.folds.reached ? "" : undefined}>
              <button type="button" className={s.fold} aria-expanded={p.folds.reached} onClick={() => p.onFold("reached")}>
                <ChevronIcon dir={p.folds.reached ? "down" : "right"} />Reached<span className={s.n}>{got.length}</span>
                <span className={s.sp} />{!p.folds.reached && got[0] && <span className={s.reached}><DoneIcon /><span>{got[0].name}</span></span>}
              </button>
              {p.folds.reached && got.map((g) => (
                <div key={g.id} className={s.rw} data-plain="" data-goal={g.id}>
                  <span className={s.mk} data-tone="ok"><DoneIcon /></span>
                  <span className={s.t}>{g.name}</span>
                  <span className={s.rowEnd}><span className={s.ink2}>{tasksWord(sumOf(g).done)}</span><MenuBtn g={g} p={p} /></span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// A new goal, or a new name for one. `onSave` gives null when the goal is saved (the page closes the
// dialog), else the sentence to show.
export function GoalDialog({ goal, goals, onClose, onSave }: {
  goal?: Goal; goals: Goal[]; onClose(): void; onSave(name: string): Promise<string | null>;
}) {
  const [name, setName] = useState(goal?.name ?? "");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const head = goal ? "Rename the goal" : "New goal";
  const submit = async () => {
    if (busy) return;
    const bad = goalNameError(name, goals, goal?.id);
    if (bad) { setErr(bad); input.current?.focus(); return; }
    if (goal && name.trim() === goal.name) { onClose(); return; }
    setBusy(true);
    const fail = await onSave(name);
    if (fail !== null) { setBusy(false); setErr(fail); }
  };
  return (
    <Dialog label={head} onClose={onClose} onSubmit={() => void submit()}>
      <h2>{head}</h2>
      {!goal && <p>All leads see your goals. Each lead puts its own tasks under them.</p>}
      <label className={s.ff}>
        <span>Goal</span>
        <input ref={input} name="name" value={name} maxLength={GOAL_NAME_MAX} placeholder="For example: Paid plans live" onChange={(e) => { setName(e.target.value); setErr(""); }} />
      </label>
      <span className={s.err} role="status">{err}</span>
      <div className={s.dacts}>
        <button type="button" className={s.btn} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${s.btn} ${s.pri}`} disabled={busy}>{goal ? "Save" : "Add the goal"}</button>
      </div>
    </Dialog>
  );
}

// Remove a goal: the page asks first, and says what goes with it.
export function RemoveGoalDialog({ goal, sum, onClose, onRemove }: {
  goal: Goal; sum: GoalSum | undefined; onClose(): void; onRemove(): Promise<string | null>;
}) {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    const fail = await onRemove();
    if (fail !== null) { setBusy(false); setErr(fail); }
  };
  return (
    <Dialog label="Remove the goal" onClose={onClose} onSubmit={() => void submit()}>
      <h2>Remove “{goal.name}”?</h2>
      <p>{sum && sum.total > 0 ? "Its tasks go to “No goal”. Its done count is gone." : "No task is under this goal."}</p>
      <span className={s.err} role="status">{err}</span>
      <div className={s.dacts}>
        <button type="button" className={s.btn} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${s.btn} ${s.pri}`} disabled={busy}>Remove the goal</button>
      </div>
    </Dialog>
  );
}
