// src/components/settings/LeadsSettings.tsx — the areas and their lead (GET /api/leads): the lead's
// avatar and state, its repos, "Edit repos", and "New lead". "New lead" first asks "For code" (an
// area name and its repos, the form of before) or "For a job" (a lead with a role: its role, a name
// and "About your work"; lib/leadJob). Both go to POST /api/leads (USER only): it writes the area,
// then starts its lead if it is not live. A lead with a role shows its role where a code lead shows
// its repos, and "About your work" (GET/PUT /api/leads/:area/about) where a code lead has "Edit
// repos". A press on a lead's avatar changes it (the next of lib/leadAvatar's variants; POST
// /api/leads/:area/avatar, USER only). "Remove" on a lead row opens a panel: the refusal line, or
// what the removal does and a confirm (GET /api/leads/:area/removal, POST /api/leads/:area/remove,
// USER only). A removed lead waits 7 days in the "Removed" group, where "Bring back" restores it.
// There is no route that stops or restarts a lead, so this section has none of them. The "New lead"
// form is NewLeadForm.
"use client";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { fetchLeadsState, fetchRemovedLeads, fetchRemoval, removeLead, restoreLead, type LeadRow, type RemovalInfo, type RemovedLeadRow } from "../../lib/leads";
import { afterRemoveFailed, confirmLines, removedRowLines, workersLeftLine } from "../../lib/leadRemoval";
import { ABOUT_READING, ABOUT_SAVED, JOB_WORDS, aboutEditView, leadRowView, missingRepoShown, readLeadAbout, saveLeadAbout } from "../../lib/leadJob";
import { COORDINATOR_ID, coordinatorLine, coordinatorTone, fetchCoordinator, type CoordinatorView } from "../../lib/coordinator";
import { statusDot } from "../../lib/agentGroups";
import { AVATAR_VARIANTS, avatarVariant } from "../../lib/leadAvatar";
import { leadsStatus, leadWord, sameRepos, saveLead, saveLeadAvatar, type Read } from "../../lib/settings";
import { useRemembered, viewMemory } from "../../lib/viewCache";
import { LeadAvatar } from "../LeadAvatar";
import { DEFAULT_ACCOUNT, PERSISTENT_LOGIN } from "../../lib/accounts";
import { waitCardLine } from "../../lib/oneSignIn";
import { useOneSignIn } from "../../lib/useOneSignIn";
import { ClaudeLogin } from "./ClaudeLogin";
import { approvalLine } from "../WaitsForSignIn";
import { PlusIcon } from "../SideIcons";
import { Block, cx as s, Dot, Empty, ErrorLine, Field, FieldGroup, Form, HowTo, Note, Row, StatusLine, type SectionProps } from "./kit";
import { FormNote, NewLeadForm, RepoPicker } from "./NewLeadForm";
import { useWorkspaceRepos } from "./ReposSettings";
import { USER_CLI } from "../../../server/brand";

const leadsSeen = viewMemory<Read<LeadRow>>(1);
// Kept for the tests that draw these parts: they live in NewLeadForm.
export { JobLeadFields, LeadKindChoice } from "./NewLeadForm";

const coordinatorSeen = viewMemory<CoordinatorView | null>(1);

// The Coordinator: the console's background agent. One quiet row: its state, its last activity
// and a look at its thread. It has no settings and no row in the sidebar.
// `one`: the one sign-in is on (its wait ends with that sign-in).
function CoordinatorRow({ openAgent, one = false }: { openAgent?: (id: string) => void; one?: boolean }) {
  const [view, setView] = useRemembered(coordinatorSeen, "coordinator", null);
  useEffect(() => {
    let live = true;
    const load = () => { void fetchCoordinator().then((v) => { if (live) setView(v); }).catch(() => {}); };
    load();
    const t = setInterval(load, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [setView]);
  if (!view) return null;
  return (
    <div className={s.afterNotes}>
      <Block title="Coordinator">
        {/* Its own row class: on the phone the state goes under the name, in full. */}
        <div className={`${s.row} ${s.coordRow}`} title="The background agent of the console. It reads the events, the runs of the recurring tasks and the lead reports. It writes to you only through the Queue.">
          <Dot tone={coordinatorTone(view.state)} />
          <span className={s.rowName}>Coordinator</span>
          <span className={s.rowMeta}>{coordinatorLine(view, undefined, one)}</span>
          {openAgent && view.state !== "not-started" && (
            <button type="button" className={`${s.btn} ${s.quiet}`} onClick={() => openAgent(COORDINATOR_ID)}>Open its thread</button>
          )}
        </div>
      </Block>
    </div>
  );
}


// "About your work" of a lead with a role: its text, read when the form opens, then saved.
export function AboutEditForm({ area, v, onDraft, onSubmit, onCancel }: {
  area: string; v: { loaded: boolean; failed?: boolean; saved: string; draft: string; busy: boolean };
  onDraft: (text: string) => void; onSubmit: () => void; onCancel: () => void;
}) {
  const view = aboutEditView(v);
  return (
    <Form label={`About the work of ${area}`} onSubmit={onSubmit}>
      <Field label={JOB_WORDS.about}>
        <textarea className={s.textarea} value={v.draft} rows={5} disabled={!v.loaded || v.busy}
          placeholder={view.reading ? ABOUT_READING : undefined} onChange={(e) => onDraft(e.target.value)} />
        <span className={s.help}>{JOB_WORDS.aboutHint}</span>
      </Field>
      {view.error && <ErrorLine text={view.error} />}
      <div className={s.actions}>
        <button type="submit" className={`${s.btn} ${s.primary}`} disabled={!view.canSave}>{v.busy ? "Saving…" : "Save"}</button>
        <button type="button" className={`${s.btn} ${s.quiet}`} disabled={v.busy} onClick={onCancel}>Cancel</button>
      </div>
    </Form>
  );
}

// The Remove panel of one lead: the refusal line, or the lines of the removal and the confirm.
// The lines stand close together; the question wraps and shows the whole name.
export function RemovePanel({ r, onConfirm, onCancel }: {
  r: { area: string; job: boolean; info: RemovalInfo | null; error: string; busy: boolean }; onConfirm: () => void; onCancel: () => void;
}) {
  const refused = r.info?.refusal ?? null;
  return (
    <Form label={`Remove the lead ${r.area}`} onSubmit={onConfirm}>
      {refused ? <div className={s.panelLines}><FormNote>{refused}</FormNote></div> : r.info && (
        <div className={s.panelLines}>
          <p className={s.panelTitle}>{`Remove the lead "${r.area}"?`}</p>
          {confirmLines(r.info.idle, r.job).map((line) => <FormNote key={line}>{line}</FormNote>)}
        </div>
      )}
      <ErrorLine text={r.error} />
      <div className={`${s.actions} ${s.panelActs}`}>
        {r.info && !refused && <button type="submit" className={`${s.btn} ${s.danger}`} disabled={r.busy}>Remove the lead</button>}
        <button type="button" className={`${s.btn} ${s.quiet}`} disabled={r.busy} onClick={onCancel}>Cancel</button>
      </div>
    </Form>
  );
}

export function LeadsSettings({ go, openAgent }: SectionProps) {
  const [read, setRead] = useRemembered(leadsSeen, "leads", null);
  const [repoRead] = useWorkspaceRepos();
  const allRepos = repoRead && "rows" in repoRead ? repoRead.rows.map((r) => r.name) : [];
  const load = useCallback(async () => {
    try {
      const { rows, missing } = await fetchLeadsState();
      setRead(missing ? { off: true } : { rows });
    } catch (e) {
      const text = e instanceof Error && /503/.test(e.message) ? `the chief is misconfigured (see \`${USER_CLI} doctor\`)` : "the console did not answer";
      setRead((p) => (p && "rows" in p ? p : { error: text }));
    }
  }, [setRead]);
  useEffect(() => { void load(); }, [load]);

  const rows = read && "rows" in read ? read.rows : [];
  const off = !!read && "off" in read;
  // The one sign-in of the lead and the helpers: a lead that waits, waits for it.
  const one = useOneSignIn()?.active === true;
  // One form at a time: the new lead, the repos of one area, or the about text of one role area.
  const [form, setForm] = useState<{ kind: "new"; job?: boolean } | { kind: "edit"; area: string } | { kind: "about"; area: string } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  // The lead whose in-place approval is open (temporary: only while the server reports its wait).
  const [approve, setApprove] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [done, setDone] = useState("");
  // The Removed group (GET /api/removed-leads) and the Remove panel of one lead.
  const [removed, setRemoved] = useState<RemovedLeadRow[]>([]);
  const [removing, setRemoving] = useState<{ area: string; job: boolean; info: RemovalInfo | null; error: string; busy: boolean } | null>(null);
  const loadRemoved = useCallback(async () => {
    try { setRemoved(await fetchRemovedLeads()); } catch { /* the group keeps what it had */ }
  }, []);
  useEffect(() => { void loadRemoved(); }, [loadRemoved]);
  // "About your work": the text read from the server, and the user's draft.
  const [about, setAbout] = useState({ loaded: false, failed: false, saved: "", draft: "" });
  const aboutFor = useRef("");
  const open = (next: typeof form, repos: string[] = []) => {
    setForm(next); setPicked(repos); setErr(""); setDone(""); setRemoving(null);
    aboutFor.current = next?.kind === "about" ? next.area : "";
  };
  // "About your work": the form opens at once and fills in when the text comes.
  const openAbout = (l: LeadRow) => {
    open({ kind: "about", area: l.area });
    setAbout({ loaded: false, failed: false, saved: "", draft: "" });
    void readLeadAbout(l.area).then((r) => {
      if (aboutFor.current !== l.area) return;
      if (r.ok) setAbout({ loaded: true, failed: false, saved: r.about, draft: r.about });
      else { setAbout((p) => ({ ...p, failed: true })); setErr(r.error); }
    });
  };
  const close = () => { setForm(null); setErr(""); aboutFor.current = ""; };

  const submitAbout = async () => {
    if (form?.kind !== "about" || busy || !aboutEditView({ ...about, busy }).canSave) return;
    const area = form.area;
    setBusy(true); setErr("");
    const r = await saveLeadAbout(area, about.draft);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    close();
    setDone(ABOUT_SAVED);
  };

  // "Edit repos" of one area.
  const submit = async () => {
    if (form?.kind !== "edit" || busy) return;
    const area = form.area;
    setBusy(true); setErr("");
    const r = await saveLead(area, picked);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    setForm(null);
    await load();
    setDone(`Saved the repos of ${area}.`);
  };

  // "Remove": the panel opens at once and fills in when the server says what the removal does.
  const openRemove = (l: LeadRow) => {
    setForm(null); setErr(""); setDone(""); aboutFor.current = "";
    setRemoving({ area: l.area, job: !!l.role, info: null, error: "", busy: false });
    void fetchRemoval(l.area).then(
      (info) => setRemoving((p) => (p && p.area === l.area ? { ...p, info } : p)),
      () => setRemoving((p) => (p && p.area === l.area ? { ...p, error: "The console did not answer" } : p)),
    );
  };
  const confirmRemove = async () => {
    if (!removing || removing.busy) return;
    const area = removing.area;
    setRemoving({ ...removing, busy: true, error: "" });
    const r = await removeLead(area);
    // A 409 (e.g. a worker started meanwhile) turns the panel into the refusal: its line and Cancel.
    if (!r.ok) { setRemoving((p) => (p && p.area === area ? afterRemoveFailed(p, r) : p)); return; }
    setRemoving(null);
    await Promise.all([load(), loadRemoved()]);
    const left = workersLeftLine(r.left);
    if (left) setDone(left);
  };
  const bringBack = async (area: string) => {
    if (busy) return;
    setBusy(true); setErr(""); setDone("");
    const r = await restoreLead(area);
    if (!r.ok) setErr(r.error);
    await Promise.all([load(), loadRemoved()]);
    setBusy(false);
  };

  // A press on an avatar: the next variant, shown at once, then saved. A refusal puts the old one back.
  const nextAvatar = async (l: LeadRow) => {
    const next = (avatarVariant(l.avatar) + 1) % AVATAR_VARIANTS;
    const put = (v: number) => setRead((p) => (p && "rows" in p ? { rows: p.rows.map((r) => (r.area === l.area ? { ...r, avatar: v } : r)) } : p));
    put(next); setErr(""); setDone("");
    const r = await saveLeadAvatar(l.area, next);
    if (!r.ok) { put(avatarVariant(l.avatar)); setErr(r.error); return; }
    await load();
  };

  const editRow = (l: LeadRow) => form?.kind === "edit" && form.area === l.area;
  const aboutRow = (l: LeadRow) => form?.kind === "about" && form.area === l.area;

  return (
    <>
      <StatusLine status={leadsStatus(read)} />
      {off ? (
        <>
          <Note>A lead runs one area of your work: its repos and their workers. Leads are part of the chief of staff, which is off on this console.</Note>
          <HowTo title="How to turn leads on">
            <p>In the console&apos;s <code>.env</code> file set <code>CHIEF_ENABLED=1</code> and <code>CHIEF_CONSOLE_URL</code> (the address you open the console at), then restart the console. <code>{USER_CLI} doctor</code> checks the set-up.</p>
          </HowTo>
        </>
      ) : (
        <>
          <Block title="Areas" right={form?.kind !== "new" && (
            <button type="button" className={s.btn} disabled={read === null || (!!read && "error" in read)} onClick={() => open({ kind: "new" })}>
              <PlusIcon size={14} />New lead
            </button>
          )}>
            {rows.length === 0 && form?.kind !== "new" && <Empty>{read === null ? "Reading the leads…" : "No areas yet. A lead runs one area: its repos and their workers."}</Empty>}
            {rows.map((l) => { const rv = leadRowView(l); return (
              <Fragment key={l.area}>
                <Row title={l.leadId ?? undefined} className={rv.action === "about" ? `${s.leadRow} ${s.roleRow}` : s.leadRow}>
                  <button type="button" className={s.avatarBtn} onClick={() => void nextAvatar(l)}
                    title="Change avatar" aria-label={`Change the avatar of ${l.area}`}>
                    <LeadAvatar area={l.area} variant={avatarVariant(l.avatar)} size={24} status={{ ...statusDot(l.waits ? "" : l.status ?? "", l), word: leadWord(l.status, l.waits, one, l.bg) }} />
                  </button>
                  <span className={s.rowName}>{l.area}</span>
                  <span className={s.rowMeta}>{rv.meta}</span>
                  {l.waits && !l.waitsLogin
                    ? <button type="button" className={`${s.tag} ${s.tagBtn}`} onClick={() => setApprove(approve === l.area ? null : l.area)}
                        aria-expanded={approve === l.area} aria-label={one ? `Sign in for ${l.area}` : `Approve the sign-in of ${l.area}`}>{leadWord(l.status, l.waits, one, l.bg)}</button>
                    : <span className={s.tag}>{leadWord(l.status, l.waits, one, l.bg)}</span>}
                  {/* The actions: at the end of the row; on the phone a line of their own. */}
                  <span className={s.leadActs} data-part="acts">
                    {rv.action === "repos" && !editRow(l) && (
                      <button type="button" className={`${s.btn} ${s.quiet}`} onClick={() => open({ kind: "edit", area: l.area }, l.repos)}
                        aria-label={`Edit the repos of ${l.area}`}>{rv.actionLabel}</button>
                    )}
                    {rv.action === "about" && !aboutRow(l) && (
                      <button type="button" className={`${s.btn} ${s.quiet}`} onClick={() => openAbout(l)}
                        aria-label={`About the work of ${l.area}`}>{rv.actionLabel}</button>
                    )}
                    {removing?.area !== l.area && (
                      <button type="button" className={`${s.btn} ${s.quiet}`} onClick={() => openRemove(l)}
                        aria-label={`Remove the lead ${l.area}`}>Remove</button>
                    )}
                  </span>
                </Row>
                {l.waits && !l.waitsLogin && approve === l.area && (
                  <>
                    <Note>{one ? waitCardLine("Your lead") : approvalLine("Your lead")}</Note>
                    <ClaudeLogin account={one ? DEFAULT_ACCOUNT : PERSISTENT_LOGIN} auto onClose={() => setApprove(null)} onDone={load} />
                  </>
                )}
                {removing?.area === l.area && <RemovePanel r={removing} onConfirm={() => void confirmRemove()} onCancel={() => setRemoving(null)} />}
                {aboutRow(l) && (
                  <AboutEditForm area={l.area} v={{ ...about, busy }} onDraft={(t) => setAbout((p) => ({ ...p, draft: t }))}
                    onSubmit={() => void submitAbout()} onCancel={close} />
                )}
                {editRow(l) && (
                  <Form label={`Repos of ${l.area}`} onSubmit={() => void submit()}>
                    <FieldGroup label={`Repos of ${l.area}`}>
                      <RepoPicker all={allRepos} picked={picked} onChange={setPicked} disabled={busy} />
                    </FieldGroup>
                    {l.waits ? <Note>{one ? waitCardLine("This lead") : "This lead starts after you press Approve on its row."}</Note>
                      : l.status !== "running" && l.status !== "idle" && <Note>Save also starts this lead: it is not live now.</Note>}
                    <div className={s.actions}>
                      <button type="submit" className={`${s.btn} ${s.primary}`} disabled={busy || sameRepos(picked, l.repos)}>{busy ? "Saving…" : "Save"}</button>
                      <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={close}>Cancel</button>
                    </div>
                  </Form>
                )}
              </Fragment>
            ); })}
            {form?.kind === "new" && (
              <NewLeadForm allRepos={allRepos} leads={rows} removed={removed} onCancel={close} onKind={(k) => setForm({ kind: "new", job: k === "job" })}
                onStarted={(area) => { setForm(null); void load().then(() => setDone(`Lead ${area} is starting. Its row in the sidebar opens it.`)); }} />
            )}
          </Block>
          <ErrorLine text={err} />
          {removed.length > 0 && (
            <Block title="Removed">
              {removed.map((r) => { const v = removedRowLines(r, Date.now()); return (
                <Row key={r.area} className={s.removedRow}>
                  <span className={s.rowName}>{r.area}</span>
                  <span className={s.rowMeta}>{v.lines.map((line, i) => <Fragment key={i}>{i > 0 && <br />}{line}</Fragment>)}</span>
                  {v.canBringBack && (
                    <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={() => void bringBack(r.area)}
                      aria-label={`Bring back the lead ${r.area}`}>Bring back</button>
                  )}
                </Row>
              ); })}
            </Block>
          )}
          {done && <Note>{done}</Note>}
          {rows.length > 0 && <Note>Each lead has its own avatar, made from its area name. Press an avatar to change it.</Note>}
          {missingRepoShown(read && "rows" in read ? rows : null, !form ? null : form.kind === "about" ? "about" : form.kind === "new" && form.job ? "job" : "code") && (
            <Note>Missing a repo? <button type="button" className={`${s.btn} ${s.link}`} onClick={() => go("repos")}>Add it in Repos</button>.</Note>
          )}
          <CoordinatorRow openAgent={openAgent} one={one} />
        </>
      )}
    </>
  );
}
