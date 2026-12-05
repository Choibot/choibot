// src/lib/useLiveLead.ts — the lead that is open in the lead pane, with its live wait facts. The
// pane's lead is a snapshot (a sidebar row, the next line, a ticket); the wait for the second
// sign-in is read from GET /api/leads, at open and then every 5 s while the lead is open.
import { useEffect, useState } from "react";
import type { Lead } from "./agentGroups";
import { COORDINATOR_ID } from "./coordinator";
import { fetchLeadsState, noTerminalLeads, type LeadRow } from "./leads";

export const LIVE_LEAD_POLL_MS = 5000;

// The snapshot with the facts of its row (by lead id; the wait, the host, the move to no
// terminal come only from the row). Not read yet: the snapshot as it is. A good read with no row
// of it (a lead opened from a ticket as lead-<area>): its host is known, none (its terminal).
export function liveLead(lead: Lead, rows: LeadRow[] | null): Lead {
  const row = rows?.find((r) => r.leadId === lead.id);
  if (!row) {
    if (!rows) return lead;
    const { host: _h, noTerminal: _n, stopped: _s, ...kept } = lead;
    return { ...kept, hostKnown: true };
  }
  const { waits: _w, waitsLogin: _l, host: _h, noTerminal: _n, stopped: _s, ...rest } = lead;
  return {
    ...rest, status: row.status ?? lead.status, hostKnown: true,
    ...(row.waits ? { waits: true, ...(row.waitsLogin ? { waitsLogin: true } : {}) } : {}),
    ...(row.host ? { host: row.host } : {}),
    ...(row.noTerminal ? { noTerminal: row.noTerminal } : {}),
    ...(row.stopped ? { stopped: row.stopped } : {}),
    ...(row.model ? { model: row.model } : lead.model ? { model: lead.model } : {}),
    ...(row.account ? { account: row.account } : lead.account ? { account: lead.account } : {}),
  };
}

// The pane's `headless`: from the live row (a good read with no row: false); until a good read,
// false (its terminal mounts at once, as with no switch) when no lead may run with no terminal on
// this server, else null (not known yet: no terminal mounts). A snapshot (a ticket, the next line)
// has no host.
export const leadHeadless = (lead: Lead, may: boolean | null = noTerminalLeads()): boolean | null =>
  (lead.hostKnown ? lead.host === "headless" : may === false ? false : null);

// A read of the leads now (a good move of a lead: its new host and items at once, not after up to
// 5 s): each open lead pane's reader reads again. onReadLeadsNow gives the call that removes it.
const readers = new Set<() => void>();
export function onReadLeadsNow(read: () => void): () => void {
  readers.add(read);
  return () => { readers.delete(read); };
}
export function readLeadsNow(): void {
  for (const read of [...readers]) read();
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
    const off = onReadLeadsNow(load);
    return () => { live = false; off(); if (t) clearInterval(t); };
  }, [id]);
  if (!lead) return null;
  return liveLead(lead, read && read.id === lead.id ? read.rows : null);
}
