// src/lib/useLiveLead.ts — the lead that is open in the lead pane, with its live wait facts. The
// pane's lead is a snapshot (a sidebar row, the next line, a ticket); the wait for the second
// sign-in is read from GET /api/leads, at open and then every 5 s while the lead is open.
import { useEffect, useState } from "react";
import type { Lead } from "./agentGroups";
import { COORDINATOR_ID } from "./coordinator";
import { fetchLeadsState, type LeadRow } from "./leads";

export const LIVE_LEAD_POLL_MS = 5000;

// The snapshot with the facts of its row (by lead id). No row (not read yet, or no such lead):
// the snapshot as it is.
export function liveLead(lead: Lead, rows: LeadRow[] | null): Lead {
  const row = rows?.find((r) => r.leadId === lead.id);
  if (!row) return lead;
  const { waits: _w, waitsLogin: _l, ...rest } = lead;
  return {
    ...rest, status: row.status ?? lead.status,
    ...(row.waits ? { waits: true, ...(row.waitsLogin ? { waitsLogin: true } : {}) } : {}),
    ...(row.model ? { model: row.model } : lead.model ? { model: lead.model } : {}),
    ...(row.account ? { account: row.account } : lead.account ? { account: lead.account } : {}),
  };
}

// The Coordinator has no lead row, and its pane polls for itself: no read for it.
export const readsLive = (lead: Lead | null): boolean => !!lead && lead.id !== COORDINATOR_ID;

export function useLiveLead(lead: Lead | null): Lead | null {
  const id = readsLive(lead) ? lead!.id : null;
  const [read, setRead] = useState<{ id: string; rows: LeadRow[] } | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    let t: ReturnType<typeof setInterval> | undefined;
    const load = () => {
      void fetchLeadsState().then(({ rows, missing }) => {
        if (!live) return;
        setRead({ id, rows });
        if (missing && t) { clearInterval(t); t = undefined; }
      }).catch(() => {});
    };
    load();
    t = setInterval(load, LIVE_LEAD_POLL_MS);
    return () => { live = false; if (t) clearInterval(t); };
  }, [id]);
  if (!lead) return null;
  return liveLead(lead, read && read.id === lead.id ? read.rows : null);
}
