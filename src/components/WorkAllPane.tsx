// src/components/WorkAllPane.tsx — one task of the Work page: its lead, its title and note, the
// stage it is in and why, the order of its lead (a task in "Next"), its kind and goal, and the
// acts on it. The page shows it in the pane at the right, or in a full layer on a phone.
"use client";
import { ArrowRightIcon, ChevronIcon, CloseIcon } from "./SideIcons";
import { LeadAvatar } from "./LeadAvatar";
import { KindDot, PrIcon, Ring, ToTopIcon, UpIcon } from "./WorkAllParts";
import { allKinds, goalOf, kindLook, nextLine, prOf, webUrl, whyText, type Goal, type KindRef, type OwnKind, type Task, type WorkStage } from "../lib/allWork";
import s from "./WorkAll.module.css";

// The acts of the pane. Each one is a write of the page; `busy`: a write runs now.
export type PaneActs = {
  busy: boolean;
  close(): void;
  openTicket(id: string): void;
  openLead(area: string): void;
  up(t: Task): void;
  top(t: Task): void;
  kind(t: Task, kind: KindRef | null): void;
  goal(t: Task, goal: string | null): void;
  drop(t: Task): void;
  back(t: Task): void;
};

// The way of a task, from the line of its lead to done.
const STEPS: readonly (readonly [WorkStage, string])[] = [["next", "Next"], ["build", "Build"], ["review", "Review"], ["you", "For you"], ["done", "Done"]];
// The pane shows 7 tasks of a long line: the ones around this task.
const LINE_ROWS = 7;

export function TaskPane({ t, tasks, goals, kinds, place, frac, now, phone, a }: {
  t: Task; tasks: Task[]; goals: Goal[]; kinds: readonly OwnKind[]; place: number; frac(id: string): number; now: number; phone: boolean; a: PaneActs;
}) {
  const r = t.row;
  const open = r.stage !== "done";
  const at = r.dropped ? -1 : STEPS.findIndex(([st]) => st === r.stage);
  const pr = r.stage === "review" || (r.stage === "done" && !r.dropped) ? prOf(r) : null;
  const url = pr ? webUrl(pr.url) : null;
  const line = r.stage === "next" ? nextLine(tasks, t.area) : [];
  const me = line.findIndex((x) => x.key === t.key);
  const from = line.length > LINE_ROWS ? Math.max(0, Math.min(me - 3, line.length - LINE_ROWS)) : 0;
  const goal = goalOf(goals, r.goal);
  return (
    <div className={s.paneIn} key={t.key} data-pane={t.key}>
      <div className={s.ptop}>
        <LeadAvatar area={t.area} size={24} />
        <span>{t.area}</span>
        {!phone && <button type="button" className={s.x} aria-label="Close" onClick={a.close}><CloseIcon /></button>}
      </div>
      <h2>{r.title}</h2>
      {r.note && <p className={s.note}>{r.note}</p>}
      {at >= 0 && (
        <ol className={s.stp} aria-label="Stage">
          {STEPS.map(([st, name], i) => (
            <li key={st} data-at={i < at ? "past" : i === at ? "now" : undefined} aria-current={i === at ? "step" : undefined}
              data-tone={i !== at ? undefined : r.held ? "held" : st === "you" ? "you" : undefined}>
              <i /><span>{name}</span>
            </li>
          ))}
        </ol>
      )}
      <p className={s.why}>{whyText(t, place, now)}</p>
      {r.stage === "you" && r.ticket && (
        <div className={s.tcard}>
          <i className={s.dot} data-tone="turn" />
          <span className={s.tt}>{r.ticket.title}</span>
          <button type="button" className={`${s.btn} ${s.pri} ${s.sm}`} data-ticket={r.ticket.id} onClick={() => a.openTicket(r.ticket?.id ?? "")}>Open<ArrowRightIcon /></button>
        </div>
      )}
      {pr && (
        <div className={s.tcard}>
          <span className={s.mk} data-tone="ink1"><PrIcon /></span>
          <span className={s.tt}>Pull request{pr.number !== null && <> <span className={s.mono}>#{pr.number}</span></>}</span>
          {url && <a className={`${s.btn} ${s.sm}`} href={url} target="_blank" rel="noreferrer">Open<ArrowRightIcon /></a>}
        </div>
      )}
      {me >= 0 && (
        <div className={s.blk}>
          <div className={s.plab}>The order of {t.area}</div>
          <ol className={s.ordr}>
            {line.slice(from, from + LINE_ROWS).map((x, i) => (
              <li key={x.key} aria-current={x.key === t.key ? "true" : undefined}>
                <i className={s.rank}>{from + i + 1}</i><span className={s.cut}>{x.row.title}</span>
              </li>
            ))}
          </ol>
          <div className={s.acts}>
            <button type="button" className={s.btn} disabled={me === 0 || a.busy} onClick={() => a.up(t)}><UpIcon />Move up</button>
            <button type="button" className={s.btn} disabled={me === 0 || a.busy} onClick={() => a.top(t)}><ToTopIcon />Move to top</button>
          </div>
        </div>
      )}
      <div className={s.props}>
        {open ? (
          <label className={s.prop}>
            <span className={s.l}>Kind</span>
            <span className={s.pv}>
              {r.kind && <KindDot kind={r.kind} kinds={kinds} />}
              <select value={r.kind ?? ""} disabled={a.busy} onChange={(e) => a.kind(t, allKinds(kinds).find((k) => k === e.target.value) ?? null)}>
                <option value="">No kind</option>
                {allKinds(kinds).map((k) => <option key={k} value={k}>{kindLook(k, kinds)?.name}</option>)}
              </select>
              <ChevronIcon dir="down" />
            </span>
          </label>
        ) : r.kind && kindLook(r.kind, kinds) && (
          <div className={s.prop}><span className={s.l}>Kind</span><span className={s.pv} data-fixed=""><KindDot kind={r.kind} kinds={kinds} /><span>{kindLook(r.kind, kinds)?.name}</span></span></div>
        )}
        {open ? (
          <label className={s.prop}>
            <span className={s.l}>Goal</span>
            <span className={s.pv}>
              {goal && <Ring frac={frac(goal.id)} />}
              <select value={goal?.id ?? ""} disabled={a.busy} onChange={(e) => a.goal(t, e.target.value || null)}>
                <option value="">No goal</option>
                {goals.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
              <ChevronIcon dir="down" />
            </span>
          </label>
        ) : goal && (
          <div className={s.prop}><span className={s.l}>Goal</span><span className={s.pv} data-fixed=""><Ring frac={frac(goal.id)} /><span className={s.cut}>{goal.name}</span></span></div>
        )}
        {r.origin === "user" && (
          <div className={s.prop}><span className={s.l}>Added by</span><span className={s.pv} data-fixed=""><span>You</span></span></div>
        )}
      </div>
      <div className={s.pfoot}>
        {r.dropped ? <button type="button" className={`${s.btn} ${s.ghost}`} disabled={a.busy} onClick={() => a.back(t)}>Bring back</button>
          : open ? <button type="button" className={`${s.btn} ${s.ghost} ${s.danger}`} disabled={a.busy} onClick={() => a.drop(t)}>Drop this task</button> : null}
        <span className={s.sp} />
        <button type="button" className={`${s.btn} ${s.ghost}`} onClick={() => a.openLead(t.area)}>Open {t.area}<ArrowRightIcon /></button>
      </div>
    </div>
  );
}
