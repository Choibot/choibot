// src/components/SubAgents.tsx — the panel with all the sub-agents of an agent: the frame and the
// cards of the Work panel, two groups ("Working", "Done"), a card for each sub-agent (its title, a
// dot and one short line) that opens its steps and its last message in place. State: lib/useSubAgents.ts.
"use client";
import { useEffect, useMemo, useState } from "react";
import { SubBody } from "./ThreadView";
import { WorkQuick } from "./WorkQuick";
import { subLine, subRows } from "../lib/subAgents";
import { groupRows, useSubAgents, type SubPanel } from "../lib/useSubAgents";
import type { SubagentState } from "../lib/thread";
import w from "./WorkList.module.css";
import s from "./SubAgents.module.css";

// The icon of the head button: one line that splits in two.
export function SubAgentsIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden>
      <circle cx="4" cy="3.5" r="1.5" /><circle cx="12" cy="12.5" r="1.5" /><circle cx="12" cy="7" r="1.5" />
      <path d="M4 5v4.5a3 3 0 0 0 3 3h3.5M4 7h6.5" />
    </svg>
  );
}

const NOOP = () => {};
const CLOCK_MS = 5000;
// The dot words of the Work cards.
const DOT: Record<SubagentState["state"], string> = { running: "runs", done: "done", stopped: "held" };

function Row({ agentId, r, now, skew, open, onToggle }: {
  agentId: string; r: SubagentState; now: number; skew: number; open: boolean; onToggle: (id: string) => void;
}) {
  return (
    <div className={w.card} data-open={open ? "" : undefined} data-sub={r.id}>
      <button type="button" className={w.pick} aria-expanded={open} onClick={() => onToggle(r.id)}>
        <span className={w.title}>{r.description || "Sub-agent"}</span>
        <span className={w.m}>
          <i className={w.dot} data-dot={DOT[r.state]} aria-hidden />
          <span className={w.mt}>{subLine(r, now) || "Working"}</span>
        </span>
      </button>
      {open && <div className={`${w.part} ${s.part}`}><SubBody agentId={agentId} subId={r.id} running={r.state === "running"} skew={skew} depth={0} onRead={NOOP} /></div>}
    </div>
  );
}

// `rows`: all the rows to show, sorted (subRows). The rows are in one flat list under their
// headings, keyed by id: a row that ends moves to "Done" and keeps its open steps.
export function SubAgentsList({ agentId, rows, ready, error, earlier, loadingMore, skew, onEarlier, onRetry }: {
  agentId: string; rows: SubagentState[]; ready: boolean; error: boolean; earlier: boolean; loadingMore: boolean; skew: number;
  onEarlier: () => void; onRetry: () => void;
}) {
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) => setOpenIds((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const anyRunning = rows.some((r) => r.state === "running");
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!anyRunning) return;
    setTick(Date.now());
    const t = setInterval(() => setTick(Date.now()), CLOCK_MS);
    return () => clearInterval(t);
  }, [anyRunning]);
  const now = tick + skew;
  const { working, done } = groupRows(rows);
  const row = (r: SubagentState) => <Row key={r.id} agentId={agentId} r={r} now={now} skew={skew} open={openIds.has(r.id)} onToggle={toggle} />;
  return (
    <div className={s.list}>
      {working.length > 0 && <h3 key="h-working" className={s.grp}>Working</h3>}
      {working.map(row)}
      {done.length > 0 && <h3 key="h-done" className={s.grp}>Done</h3>}
      {done.map(row)}
      {earlier && (
        <button type="button" className={s.more} onClick={onEarlier} disabled={loadingMore}>{loadingMore ? "Loading…" : "Earlier"}</button>
      )}
      {rows.length === 0 && ready && !error && <p className={s.empty}>No sub-agent yet.</p>}
      {rows.length === 0 && error && (
        <p className={s.empty}>The list cannot be read. <button type="button" className={s.retry} onClick={onRetry}>Try again</button></p>
      )}
    </div>
  );
}

// The panel: reads only while open. `threadSubs`: the states in the loaded thread (sessions from
// before the list kept ids); `mode`: beside the chat or a sheet over it.
export function SubAgentsPanel({ agentId, panel, mode, skew, threadSubs }: {
  agentId: string; panel: SubPanel; mode: "side" | "sheet"; skew: number; threadSubs: Record<string, SubagentState> | undefined;
}) {
  const h = useSubAgents(agentId, panel.open);
  const rows = useMemo(() => subRows(h.held?.rows ?? [], threadSubs), [h.held, threadSubs]);
  return (
    <WorkQuick
      open={panel.open} mode={mode} animate={panel.animate} onClose={panel.close} panelRef={panel.panelRef}
      title="Sub-agents" label="Sub-agents" closeLabel="Close the sub-agents"
    >
      <SubAgentsList
        agentId={agentId} rows={rows} ready={h.held !== null} error={h.error} earlier={h.earlier} loadingMore={h.loadingMore}
        skew={skew} onEarlier={h.loadEarlier} onRetry={h.retry}
      />
    </WorkQuick>
  );
}
