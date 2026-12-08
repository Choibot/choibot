"use client";
// src/components/LeadPicker.tsx — Give to a lead: a menu of the leads (a sheet on a phone) for an
// idea of the Backlog and for a ticket on hold whose agent is gone. Each lead by the name the user
// knows (leads.ts leadChoices). No lead: no control. A pick waits for the server; a refusal shows
// beside the button, and the idea or ticket stays.
import { useEffect, useRef, useState } from "react";
import { fetchLeadsState, leadChoices, type LeadChoice } from "../lib/leads";
import type { IdeaDone } from "../lib/useIdeas";
import { MenuButton } from "./MenuButton";
import { ChevronIcon } from "./SideIcons";
import s from "./QueueView.module.css";

export function LeadPicker({ phone, onGive }: { phone: boolean; onGive(area: string, label: string): Promise<IdeaDone> }) {
  const [leads, setLeads] = useState<LeadChoice[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const busy = useRef(false);
  useEffect(() => {
    let live = true;
    void fetchLeadsState().then(({ rows }) => { if (live) setLeads(leadChoices(rows)); }, () => { if (live) setLeads([]); });
    return () => { live = false; };
  }, []);
  if (!leads || leads.length === 0) return null;
  const give = async (c: LeadChoice) => {
    if (busy.current) return; // one give at a time
    busy.current = true;
    setErr(null);
    const r = await onGive(c.area, c.label);
    busy.current = false;
    if (!r.ok) setErr(r.text);
  };
  return (
    <>
      {err && <span className={s.ideaErr} role="alert">{err}</span>}
      <MenuButton
        className={s.b} label="Give to a lead" placement="above" align="end" {...(phone ? { sheet: s.sheet } : {})}
        items={leads.map((c) => ({ key: c.area, label: c.label, onPick: () => void give(c) }))}
      >Give to a lead<span className={s.factCaret} aria-hidden><ChevronIcon open size={10} /></span></MenuButton>
    </>
  );
}
