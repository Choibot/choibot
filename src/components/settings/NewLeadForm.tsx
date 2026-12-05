// src/components/settings/NewLeadForm.tsx — the "New lead" form: "For code" (an area name and its
// repos) or "For a job" (a lead with a role: its role, a name and "About your work"). Both go to
// POST /api/leads (USER only). The form keeps its own fields; it calls onStarted(area) when the
// lead is started and onCancel when the user closes it.
"use client";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchBrain } from "../../lib/brain";
import {
  JOB_WORDS, LEAD_KINDS, ROLE_CHOICES, jobFormView, jobStart, jobSubmitError, startJobLead, type JobForm,
} from "../../lib/leadJob";
import type { LeadRow, RemovedLeadRow } from "../../lib/leads";
import { areaNameError, areaNameFrom, newLeadStart, saveLead, toggleRepo } from "../../lib/settings";
import { cx as s, ErrorLine, Field, FieldGroup, Form, Note } from "./kit";

// The repo chips of a form: every workspace repo, plus any the area lists that the workspace has not.
export function RepoPicker({ all, picked, onChange, disabled }: { all: string[]; picked: string[]; onChange: (next: string[]) => void; disabled?: boolean }) {
  const shown = [...all, ...picked.filter((r) => !all.includes(r))];
  if (shown.length === 0) return <p className={s.note}>No repos in the workspace yet: add one in Repos first.</p>;
  return (
    <div className={s.chips}>
      {shown.map((r) => (
        <button key={r} type="button" className={s.chip} aria-pressed={picked.includes(r)} disabled={disabled}
          onClick={() => onChange(toggleRepo(picked, r, all))}>{r}</button>
      ))}
    </div>
  );
}

type LeadKind = keyof typeof LEAD_KINDS;

// The first choice of "New lead": a lead for code (its repos) or for a job (a role).
export function LeadKindChoice({ kind, onPick, disabled }: { kind: LeadKind; onPick: (k: LeadKind) => void; disabled?: boolean }) {
  return (
    <FieldGroup label="Kind of lead">
      <div className={s.chips}>
        {(Object.keys(LEAD_KINDS) as LeadKind[]).map((k) => (
          <button key={k} type="button" className={s.chip} aria-pressed={kind === k} disabled={disabled} onClick={() => onPick(k)}>{LEAD_KINDS[k]}</button>
        ))}
      </div>
    </FieldGroup>
  );
}

// A note inside a form: the look of Note, on the left edge of the fields.
export function FormNote({ children }: { children: ReactNode }) {
  return <p className={`${s.note} ${s.flush}`}>{children}</p>;
}

// "For a job": the fields and the actions inside the "New lead" form. With strong protection on,
// one line and Cancel only: a lead with a role cannot run there yet.
export function JobLeadFields({ f, onChange, onCancel }: { f: JobForm; onChange: (patch: Partial<JobForm>) => void; onCancel: () => void }) {
  const v = jobFormView(f);
  const cancel = <button type="button" className={`${s.btn} ${s.quiet}`} disabled={f.busy} onClick={onCancel}>Cancel</button>;
  if (!v.fields) return (<><FormNote>{v.line}</FormNote><div className={s.actions}>{cancel}</div></>);
  return (
    <>
      <Field label={JOB_WORDS.role}>
        <select className={s.input} value={f.role} disabled={f.busy} onChange={(e) => onChange({ role: e.target.value })}>
          {ROLE_CHOICES.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      </Field>
      <Field label={JOB_WORDS.name}>
        <input className={s.input} value={f.name} disabled={f.busy} placeholder={f.role}
          onChange={(e) => onChange({ name: e.target.value })} onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }} />
      </Field>
      <Field label={JOB_WORDS.about}>
        <textarea className={s.textarea} value={f.about} disabled={f.busy} rows={5} onChange={(e) => onChange({ about: e.target.value })} />
        <span className={s.help}>{JOB_WORDS.aboutHint}</span>
      </Field>
      {v.aboutError && <ErrorLine text={v.aboutError} />}
      <FormNote>{JOB_WORDS.note}</FormNote>
      <div className={s.actions}>
        <button type="submit" className={`${s.btn} ${s.primary}`} disabled={!v.canStart}>{f.busy ? JOB_WORDS.starting : JOB_WORDS.start}</button>
        {cancel}
      </div>
    </>
  );
}


// `onKind`: the pick of "For code" or "For a job" (the form opens with "For code").
export function NewLeadForm({ allRepos, leads, removed, onStarted, onCancel, onKind }: {
  allRepos: string[]; leads: LeadRow[]; removed: RemovedLeadRow[]; onStarted: (area: string) => void; onCancel: () => void; onKind?: (kind: LeadKind) => void;
}) {
  const areas = leads.map((l) => l.area);
  // The form is filled in at once: the first repo with no lead, and the name made from it.
  const [start] = useState(() => newLeadStart(allRepos, leads));
  const [name, setName] = useState(start.name);
  const [picked, setPicked] = useState<string[]>(start.repos);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // The name of a new lead follows its first repo until the user types a name.
  const [typed, setTyped] = useState(false);
  const [leadKind, setLeadKind] = useState<LeadKind>("code");
  // strong: GET /api/brain says strong protection.
  const [strong, setStrong] = useState(false);
  const [job, setJob] = useState(() => { const j = jobStart(areas); return { role: j.role, name: j.name, about: "", typed: false }; });
  const readStrong = useCallback(() => {
    void fetchBrain().then((v) => setStrong(v.state === "on" && v.brain.hardened)).catch(() => {});
  }, []);
  useEffect(() => { readStrong(); }, [readStrong]);
  // The form opened before the repo list came: fill it in when the list is there.
  useEffect(() => {
    if (typed || name !== "" || picked.length > 0 || allRepos.length === 0) return;
    const next = newLeadStart(allRepos, leads);
    setPicked(next.repos);
    setName(next.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allRepos.length]);
  const pickRepos = (next: string[]) => {
    setPicked(next);
    if (!typed) setName(next.length ? areaNameFrom(next[0], areas) : "");
  };
  // The name of a job lead follows its role until the user types a name.
  const changeJob = (patch: Partial<JobForm>) => setJob((p) => {
    const next = { ...p, ...(patch.about !== undefined ? { about: patch.about } : {}) };
    if (patch.name !== undefined) return { ...next, name: patch.name, typed: true };
    if (patch.role !== undefined) return { ...next, role: patch.role, name: p.typed ? p.name : jobStart(areas, patch.role).name };
    return next;
  });
  const jobForm: JobForm = { strong, role: job.role, name: job.name, about: job.about, existing: areas, busy };

  const submitJob = async () => {
    const bad = jobSubmitError(jobForm) ?? areaNameError(job.name.trim(), [], removed);
    if (bad) { setErr(bad); return; }
    const area = job.name.trim();
    setBusy(true); setErr("");
    const r = await startJobLead(area, job.role, job.about);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    onStarted(area);
  };

  const submit = async () => {
    if (busy) return;
    if (leadKind === "job") { await submitJob(); return; }
    const area = name.trim();
    const bad = areaNameError(area, areas, removed);
    if (bad) { setErr(bad); return; }
    if (picked.length === 0) { setErr("Pick at least one repo: a lead spawns workers only in its repos"); return; }
    setBusy(true); setErr("");
    const r = await saveLead(area, picked);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    onStarted(area);
  };

  return (
    <Form label="New lead" onSubmit={() => void submit()}>
      <LeadKindChoice kind={leadKind} disabled={busy} onPick={(k) => { setLeadKind(k); setErr(""); onKind?.(k); }} />
      {leadKind === "job" ? <JobLeadFields f={jobForm} onChange={changeJob} onCancel={onCancel} /> : <>
      <Field label="Area name">
        <input className={s.input} value={name} autoFocus disabled={busy} placeholder="app"
          onChange={(e) => { setName(e.target.value); setTyped(true); }} onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }} />
      </Field>
      <FieldGroup label="Repos">
        <RepoPicker all={allRepos} picked={picked} onChange={pickRepos} disabled={busy} />
      </FieldGroup>
      <Note>The lead starts at once in its own terminal. It spawns workers only in these repos.</Note>
      <div className={s.actions}>
        <button type="submit" className={`${s.btn} ${s.primary}`} disabled={busy || !name.trim() || picked.length === 0}>{busy ? "Starting…" : "Start lead"}</button>
        <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
      </>}
      <ErrorLine text={err} />
    </Form>
  );
}
