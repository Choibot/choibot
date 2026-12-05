// src/components/ChangesRail.tsx — the inspector on the right of an agent's
// panel (A · Inset): text tabs Changes / Docs, the branch line, the open
// PR's checks line, Review and Open in editor, then the body. Changes lists the
// agent's edited files in sections (Uncommitted, Committed); Docs switches the
// center to the repo's docs. Workspace agents have no single worktree: no Docs tab.
// A role lead's worker (`workFolder`) has no git: the rail is the plain list of its folder's files.
"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { agentChangedFiles, changedFilesMemory, discardAgentFile, type ChangedFile } from "../lib/agents";
import { fetchAgentPr, fetchPrCi, type AgentPr, type PrCi } from "../lib/gh";
import { sortCheckRuns, formatDuration } from "../lib/cockpit";
import { useFold } from "../lib/useFold";
import { checksLine, fileSections } from "../lib/rail";
import { AGENT_MAX, agentMemory, useRemembered, viewMemory } from "../lib/viewCache";
import { BranchIcon, GitStateBar } from "./GitStateBar";
import { ChevronIcon, CloseIcon, ExternalIcon, Mark } from "./SideIcons";
import { AccountBar } from "./AccountBar";
import { UsageMeter } from "./UsageMeter";
import s from "./ChangesRail.module.css";

// Status → short glyph + color class. Mirrors git porcelain shorthand.
const GLYPH: Record<ChangedFile["status"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "U",
};

// Commit-state → the word shown on the right of each row.
const STATE_LABEL: Record<ChangedFile["state"], string> = {
  committed: "committed",
  uncommitted: "uncommitted",
  untracked: "untracked",
};

// What the rail showed of each agent the last time (lib/viewCache): an agent opened again shows
// its files, PR and checks on the first frame, and a switch never shows the prior agent's.
const NO_FILES: ChangedFile[] = [];
const prs = agentMemory<AgentPr | null>();
const cis = viewMemory<PrCi | null>(AGENT_MAX); // by slug#number

function splitPath(rel: string): { dir: string; base: string } {
  const i = rel.lastIndexOf("/");
  return i < 0 ? { dir: "", base: rel } : { dir: rel.slice(0, i + 1), base: rel.slice(i + 1) };
}

export function ChangesRail({
  agentId,
  status,
  activeFile,
  onSelectFile,
  branch,
  branchTitle,
  onCopyBranch,
  worktree,
  onOpenEditor,
  onSeePr,
  reviewing,
  onToggleReview,
  docs,
  onToggleDocs,
  workspace,
  workFolder = false,
  usage = true,
}: {
  agentId: string;
  status: string;
  activeFile?: string;
  onSelectFile: (rel: string) => void;
  branch?: string;
  branchTitle?: string;
  onCopyBranch?: () => void;
  worktree?: string;
  onOpenEditor?: () => void;
  // Jump to the agent's open PR in the cockpit. When set and the branch has an
  // open PR, the Editor button becomes "PR #n" targeting that row.
  onSeePr?: (pr: { slug: string; number: number }) => void;
  reviewing: boolean;
  onToggleReview: () => void;
  // Docs mode: the center pane shows the repo's .md files instead of the
  // terminal. The toggle lives here so all center-pane switches share one row.
  docs: boolean;
  onToggleDocs: () => void;
  // Workspace (no-repo) agent: no single HEAD/base, so the git-state bar is
  // meaningless and changed-file paths are namespaced `<repo>/<path>`.
  workspace?: boolean;
  workFolder?: boolean;
  // The usage section at the bottom (the phone's Changes sheet). The desktop shell shows usage in
  // the sidebar footer instead.
  usage?: boolean;
}) {
  const [files, setFiles] = useRemembered(changedFilesMemory, agentId, NO_FILES);
  // Slow the poll once the agent is settled — its tree changes rarely then.
  const interval = status === "done" || status === "error" ? 5000 : 2000;

  const liveRef = useRef(true);
  const reload = useCallback(() => {
    void agentChangedFiles(agentId)
      .then((r) => { if (liveRef.current) setFiles(r.files); })
      .catch(() => { /* transient — keep last good list */ });
  }, [agentId, setFiles]);

  useEffect(() => {
    liveRef.current = true;
    reload();
    const t = setInterval(reload, interval);
    return () => { liveRef.current = false; clearInterval(t); };
  }, [reload, interval]);

  const discardFile = useCallback((rel: string) => {
    if (!window.confirm(`Discard all changes to ${rel}? This reverts the file and cannot be undone.`)) return;
    // Optimistically drop it; reload reconciles with the real tree on success.
    setFiles((prev) => prev.filter((f) => f.rel !== rel));
    void discardAgentFile(agentId, rel).finally(reload);
  }, [agentId, reload, setFiles]);

  // The branch's PR, if any. Each poll is a gh call to GitHub, so this runs on
  // a much slower clock than the local file/git polls above.
  const [pr, setPr] = useRemembered(prs, agentId, null);
  useEffect(() => {
    if (workFolder) return;
    let live = true;
    const load = () => { void fetchAgentPr(agentId).then((p) => { if (live) setPr(p); }); };
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [agentId, setPr, workFolder]);

  const openPr = pr && pr.state === "OPEN" ? pr : null;

  // CI output for the open PR: check runs, deployment previews (Vercel et al),
  // failing-log tails. Keyed on slug#number — not the openPr object, which is a
  // fresh identity every PR poll — and on the same 60s clock (the server caches
  // the underlying gh calls for 60s anyway).
  // A new PR shows its own remembered checks (else none) at once.
  const prKey = openPr ? `${openPr.slug}#${openPr.number}` : null;
  const [ci, setCi] = useRemembered(cis, prKey, null);
  // Folded by default: the checks line says enough until you ask for each run.
  const [ciFold, toggleCiFold] = useFold("rail.ci.folded", true);
  useEffect(() => {
    if (!prKey) return;
    const [slug, number] = [prKey.slice(0, prKey.lastIndexOf("#")), Number(prKey.slice(prKey.lastIndexOf("#") + 1))];
    let live = true;
    const load = () => { void fetchPrCi(slug, number).then((d) => { if (live && d) setCi(d); }); };
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [prKey, setCi]);

  const sections = fileSections(files);
  // Not read yet for this agent (nothing remembered): no count and no "No changes yet." until the
  // first answer, so the rail does not say "none" and then list files.
  const filesKnown = files !== NO_FILES;
  const checks = ci ? checksLine(ci) : null;
  const ciRows = !!ci && (ci.deployments.length > 0 || ci.checkRuns.length > 0);
  // Changes is the rail's body; Docs switches the center to the repo's docs (the rail stays).
  // One of the two is underlined. A rail with no Docs button (a workspace agent) shows Changes
  // as a plain label: a toggle with one state would only look pressable.
  const tab = (on: boolean) => `${s.tab} ${on ? s.tabOn : ""}`;
  const count = <span className={s.pill} style={filesKnown ? undefined : { visibility: "hidden" }}>{files.length}</span>;

  if (workFolder) {
    return (
      <div className={s.rail}>
        <div className={s.tabs} role="group" aria-label="Inspector"><span className={tab(true)}>Files {count}</span></div>
        <AccountBar agentId={agentId} status={status} />
        {files.length === 0 ? (
          <div className={s.empty} style={filesKnown ? undefined : { visibility: "hidden" }}>No files yet.</div>
        ) : (
          <div className={s.list}>
            <ul className={s.files}>
              {files.map((f) => {
                const { dir, base } = splitPath(f.rel);
                return (
                  <li key={f.rel} className={s.row}>
                    <button
                      type="button" className={`${s.item} ${f.rel === activeFile ? s.itemActive : ""}`}
                      aria-current={f.rel === activeFile ? "true" : undefined} onClick={() => onSelectFile(f.rel)} title={f.rel}
                    >
                      <span className={s.path}><bdi>{dir && <span className={s.dir}>{dir}</span>}<b className={s.base}>{base}</b></bdi></span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {usage && <UsageMeter />}
      </div>
    );
  }

  return (
    <div className={s.rail}>
      <div className={s.tabs} role="group" aria-label="Inspector">
        {/* Plain toggle buttons — deliberately NOT the ARIA tab pattern (that
            contract wants tabpanel wiring + arrow-key focus); aria-pressed
            describes exactly what these are. */}
        {worktree ? (
          <button type="button" aria-pressed={!docs} className={tab(!docs)} onClick={() => { if (docs) onToggleDocs(); }}>
            Changes {count}
          </button>
        ) : (
          <span className={tab(true)}>Changes {count}</span>
        )}
        {worktree && (
          <button type="button" aria-pressed={docs} className={tab(docs)} onClick={onToggleDocs}
            title={docs ? "Back to the thread" : "The repo's docs and shared pages, in the panel"}>Docs</button>
        )}
      </div>
      <div className={s.top}>
        {workspace
          ? branch && <div className={s.line} title={branchTitle}><BranchIcon /><span className={s.mono}>{branch}</span></div>
          : <GitStateBar agentId={agentId} status={status} branch={branch} title={branchTitle} onCopy={onCopyBranch} />}
        {/* The branch's open PR: its checks in one line (a click shows each
            run, the previews and failing-log tails), and a jump to its row in
            the GitHub view. */}
        {openPr && (
          <div className={s.ciWrap}>
            <div className={s.ciLine}>
              {ciRows ? (
                <button type="button" className={s.ciToggle} onClick={toggleCiFold} aria-expanded={!ciFold}
                  title={ciFold ? "Show each check" : "Hide the checks"}>
                  <i className={s.dot} data-tone={checks?.tone ?? "run"} aria-hidden />
                  <span className={s.ciText}>{checks?.text ?? "Checks"}</span>
                  <span className={s.caret} aria-hidden><ChevronIcon open={!ciFold} /></span>
                </button>
              ) : (
                <span className={s.ciToggle}>
                  <i className={s.dot} data-tone="idle" aria-hidden />
                  <span className={s.ciText}>{ci ? "No checks" : "Checks…"}</span>
                </span>
              )}
              {onSeePr && (
                <button type="button" className={s.prLink} onClick={() => onSeePr({ slug: openPr.slug, number: openPr.number })}
                  title={`Open PR #${openPr.number} in the GitHub view`}>PR #{openPr.number}</button>
              )}
            </div>
            {ci && ciRows && !ciFold && (
              <div className={s.ciBody}>
                {ci.deployments.map((d) => (
                  <a key={`${d.environment}-${d.url}`} className={s.ciRow} href={d.url} target="_blank" rel="noreferrer"
                    title={`${d.environment} — ${d.url}`}>
                    <span className={`${s.ciGlyph} ${d.state === "success" ? s.ciOk : d.state === "failure" || d.state === "error" ? s.ciBad : s.ciPend}`}>
                      <Mark kind={d.state === "success" ? "ok" : d.state === "failure" || d.state === "error" ? "fail" : "run"} />
                    </span>
                    <span className={s.ciName}>{d.environment}</span>
                    <span className={s.ciMeta}>preview <ExternalIcon size={10} /></span>
                  </a>
                ))}
                {sortCheckRuns(ci.checkRuns).map((r) => {
                  const inner = (
                    <>
                      <span className={`${s.ciGlyph} ${r.status === "passed" ? s.ciOk : r.status === "failed" ? s.ciBad : s.ciPend}`}>
                        <Mark kind={r.status === "passed" ? "ok" : r.status === "failed" ? "fail" : "run"} />
                      </span>
                      <span className={s.ciName}>{r.name}</span>
                      <span className={s.ciMeta}>{formatDuration(r.durationMs)}{r.url && <ExternalIcon size={10} />}</span>
                    </>
                  );
                  return r.url
                    ? <a key={`${r.name}-${r.url}`} className={s.ciRow} href={r.url} target="_blank" rel="noreferrer" title={r.name}>{inner}</a>
                    : <div key={r.name} className={s.ciRow} title={r.name}>{inner}</div>;
                })}
                {ci.logs.map((l) => (
                  <details key={l.runId} className={s.ciLogWrap}>
                    <summary className={s.ciLogSummary}><ChevronIcon dir="right" size={10} />Failing output · run {l.runId}</summary>
                    <pre className={s.ciLog}>{l.tail}</pre>
                  </details>
                ))}
              </div>
            )}
          </div>
        )}
        <div className={s.btns}>
          <button type="button" className={`${s.btn} ${s.pri}`} onClick={onToggleReview} aria-pressed={reviewing}>
            {reviewing ? "Close review" : "Review"}
          </button>
          {worktree && onOpenEditor && <button type="button" className={s.btn} onClick={onOpenEditor}>Open in editor</button>}
        </div>
      </div>
      <AccountBar agentId={agentId} status={status} />
      {(files.length === 0 ? (
        <div className={s.empty} style={filesKnown ? undefined : { visibility: "hidden" }}>No changes yet.</div>
      ) : (
        <div className={s.list}>
          {sections.map((sec) => (
            <section key={sec.label} aria-label={sec.label}>
              <h3 className={s.flh}>{sec.label}</h3>
              <ul className={s.files}>
                {sec.files.map((f) => {
                  const { dir, base } = splitPath(f.rel);
                  return (
                    <li key={f.rel} className={s.row}>
                      <button
                        type="button"
                        className={`${s.item} ${f.rel === activeFile ? s.itemActive : ""}`}
                        aria-current={f.rel === activeFile ? "true" : undefined}
                        onClick={() => onSelectFile(f.rel)}
                        title={`${f.rel} · ${STATE_LABEL[f.state]}`}
                      >
                        <span className={s.st} aria-label={f.status}>{GLYPH[f.status]}</span>
                        <span className={s.path}><bdi>{dir && <span className={s.dir}>{dir}</span>}<b className={s.base}>{base}</b></bdi></span>
                        <span className={s.nums}>
                          {!!f.add && <span className={s.add}>+{f.add}</span>}
                          {!!f.del && <span className={s.del}>{"\u2212"}{f.del}</span>}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={s.discard}
                        onClick={() => discardFile(f.rel)}
                        title="Discard this change"
                        aria-label={`Discard changes to ${f.rel}`}
                      >
                        <CloseIcon size={12} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      ))}
      {/* Account-wide subscription usage (the phone's sheet only; the desktop
          shell has it in the sidebar footer), pinned to the bottom: the body
          above it flex-grows to fill the rail. */}
      {usage && <UsageMeter />}
    </div>
  );
}
