// src/components/LeadLog.tsx — the log panel of a lead with no terminal (its pane's ⋯ "Show its
// log"): the end of its err.log (GET /api/agents/:id/log), read at open. The lines are text only.
"use client";
import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { LOG_EMPTY, fetchAgentLog } from "../lib/leadHost";
import s from "./LeadLog.module.css";

// null: not read yet.
export type LogState = { lines: string[] } | { error: string } | null;

export function LeadLogBody({ log, listRef }: { log: LogState; listRef?: Ref<HTMLDivElement> }) {
  if (log === null) return <div className={s.note}>Loading…</div>;
  if ("error" in log) return <div className={s.note} data-err="" role="alert">{log.error}</div>;
  if (log.lines.length === 0) return <div className={s.note}>{LOG_EMPTY}</div>;
  return (
    <div className={s.lines} ref={listRef}>
      {log.lines.map((line, i) => <div key={i} data-log-line="">{line || " "}</div>)}
    </div>
  );
}

export function LeadLog({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  const [log, setLog] = useState<LogState>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    setLog(null);
    void fetchAgentLog(agentId).then((r) => { if (live) setLog(r); });
    return () => { live = false; };
  }, [agentId]);
  // The newest line is the last one: it shows first.
  useLayoutEffect(() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; }, [log]);
  return (
    <section className={s.panel} aria-label="The lead's log">
      <div className={s.head}>
        <b>Log</b>
        <button type="button" className={s.close} onClick={onClose}>Close</button>
      </div>
      <LeadLogBody log={log} listRef={list} />
    </section>
  );
}
