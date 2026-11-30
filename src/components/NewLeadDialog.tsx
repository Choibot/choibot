"use client";
// The "New lead" dialog of the "+" menu. The same frame as NewAgentDialog. It reads the repos, the
// leads and the removed leads on each open, then shows the form (the form does not fetch).
import { useEffect, useRef, useState } from "react";
import { NewLeadForm } from "./settings/NewLeadForm";
import { CloseIcon } from "./SideIcons";
import { fetchLeads, fetchRemovedLeads, type LeadRow, type RemovedLeadRow } from "../lib/leads";
import { fetchRepos } from "../lib/agents";
import s from "./AgentSidebar.module.css";

type Data = { allRepos: string[]; leads: LeadRow[]; removed: RemovedLeadRow[] };

export function NewLeadDialog({ open, onClose, onStarted }: { open: boolean; onClose: () => void; onStarted: (area: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const downOnBackdrop = useRef(false);
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);

  // Each open reads the data again. The form mounts after the data comes.
  useEffect(() => {
    if (!open) { setData(null); setFailed(false); return; }
    let live = true;
    void Promise.all([fetchRepos(), fetchLeads(), fetchRemovedLeads()]).then(
      ([repos, leads, removed]) => { if (live) setData({ allRepos: repos.repos.map((r) => r.name), leads, removed }); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={s.dialog}
      aria-labelledby="new-lead-title"
      onClose={onClose}
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (downOnBackdrop.current && e.target === e.currentTarget) onClose(); downOnBackdrop.current = false; }}
    >
      <div className={s.dialogHead}>
        <h2 id="new-lead-title" className={s.dialogTitle}>New lead</h2>
        <button type="button" className={s.dialogClose} aria-label="Close" title="Close (Esc)" onClick={onClose}><CloseIcon /></button>
      </div>
      <div style={{ padding: 16 }}>
        {failed && <p role="alert" style={{ margin: 0, color: "var(--ink-1)", fontSize: "var(--text-sm)" }}>The console did not answer. Close this and try again.</p>}
        {open && data && <NewLeadForm allRepos={data.allRepos} leads={data.leads} removed={data.removed} onStarted={onStarted} onCancel={onClose} />}
      </div>
    </dialog>
  );
}
