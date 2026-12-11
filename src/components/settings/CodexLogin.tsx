// src/components/settings/CodexLogin.tsx — the Codex sign-in of the console, on the page. The
// console runs `codex login --device-auth` in the agents' account (server/agents/codexlogin.ts):
// this block shows the code and the link, and says if Codex is signed in. No terminal. The user
// types the code on the page of the link, never here.
// It has the row shape and the step look of a Claude account (AccountsSettings.tsx,
// ClaudeLogin.tsx). Only when a Codex worker can run on this console (GET
// /api/accounts/login?tool=codex `on`).
"use client";
import { useCallback, useEffect, useState } from "react";
import { cancelCodexLogin, codexLoginProblem, fetchCodexLogin, signOutCodex, startCodexLogin, type CodexLoginView, type CodexState } from "../../lib/accounts";
import { ExternalIcon } from "../SideIcons";
import { StateLine } from "../StateLine";
import { Block, cx as s, ErrorLine, Note, Row } from "./kit";
import b from "./Brain.module.css";
import c from "./TelegramConnect.module.css";

const POLL_MS = 2500;
// The name of the one row: the heading says Codex already.
const CODEX_ROW = "Main account";

export function CodexAccount() {
  const [st, setSt] = useState<CodexState | null>(null);
  // The sign-in steps, and the confirm of the sign-out.
  const [open, setOpen] = useState(false);
  const [out, setOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [said, setSaid] = useState("");
  const load = useCallback(async (): Promise<CodexState | null> => {
    try { const v = await fetchCodexLogin(); setSt(v); return v; } catch { return null; }
  }, []);
  // A sign-in that waits (the page opened again) shows its steps.
  useEffect(() => { void load().then((v) => { if (v?.state === "waiting" || v?.state === "starting") setOpen(true); }); }, [load]);
  const waits = open && (st?.state === "starting" || st?.state === "waiting");
  useEffect(() => {
    if (!waits) return;
    const tick = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(tick);
  }, [waits, load]);

  const take = (v: CodexLoginView) =>
    setSt((p) => (p ? { ...v, on: p.on, why: p.why, signedIn: v.state === "done" ? true : p.signedIn } : p));
  const start = async (fresh: boolean) => {
    setBusy(true); setErr(""); setSaid(""); setOut(false); setOpen(true);
    try { take(await startCodexLogin(fresh)); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const close = async () => {
    setBusy(true);
    await cancelCodexLogin().then(take, () => {});
    setBusy(false); setOpen(false); setErr("");
    void load();
  };
  const signOut = async () => {
    setBusy(true); setErr(""); setSaid("");
    try {
      const r = await signOutCodex();
      setSaid(r.signedOut ? "Codex is signed out." : "Codex did not end the sign-in. Try again.");
      if (r.signedOut) setOut(false);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
    void load();
  };

  if (!st?.on) return null;
  const signedIn = st.signedIn === true;
  const stepsOpen = open;
  return (
    <>
      <Block title="Codex">
        {/* The same row shape as a Claude account: its name, one state badge, the buttons. */}
        <Row title={CODEX_ROW} className={s.loginRow}>
          <span className={s.rowName}>{CODEX_ROW}</span>
          {st.signedIn !== null && <span className={s.tag} data-part="state">{signedIn ? "Signed in" : "Not signed in"}</span>}
          <span className={b.act} data-part="acts" data-idle={signedIn && !stepsOpen && !out ? "" : undefined}>
            {stepsOpen ? (
              <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} data-part="steps-close" onClick={() => void close()}>
                {st.state === "done" ? "Done" : "Cancel"}
              </button>
            ) : <>
              <button type="button" className={`${s.btn} ${signedIn ? s.quiet : ""} ${b.small}`} disabled={busy} data-part="codex-sign-in" onClick={() => void start(false)}>
                {signedIn ? "Sign in again" : "Sign in"}
              </button>
              {signedIn && !out && (
                <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} data-part="codex-sign-out"
                  onClick={() => { setOut(true); setOpen(false); setSaid(""); }}>Sign out</button>
              )}
            </>}
          </span>
        </Row>
        {stepsOpen && (
          <div className={s.form} data-part="codex-steps">
            <CodexSteps view={st} busy={busy} onNew={() => void start(true)} />
          </div>
        )}
        {out && (
          <div className={s.form} data-part="codex-sign-out-form">
            <Note>Codex workers cannot work until you sign in again.</Note>
            <div className={s.actions}>
              <button type="button" className={`${s.btn} ${s.primary}`} disabled={busy} onClick={() => void signOut()}>{busy ? "Signing out…" : "Sign out"}</button>
              <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={() => setOut(false)}>Cancel</button>
            </div>
          </div>
        )}
      </Block>
      <ErrorLine text={err} />
      {said && <Note>{said}</Note>}
      <Note>Only Codex workers use this account.</Note>
    </>
  );
}

// The steps of a sign-in, flat in the list under the row (the row has the Cancel): the code to
// copy, then the page where the person types it. The same look as the Claude steps.
function CodexSteps({ view, busy, onNew }: { view: CodexLoginView; busy: boolean; onNew: () => void }) {
  if (view.state === "waiting") {
    return (
      <div className={c.flat} data-part="codex-login">
        <div className={c.row}>
          <span className={c.mark} aria-hidden>1</span>
          <div className={c.rowBody}>
            <span className={c.stepLabel}>Copy this code.</span>
            <code className={c.code} data-part="codex-code">{view.code}</code>
          </div>
        </div>
        <div className={c.row}>
          <span className={c.mark} aria-hidden>2</span>
          <div className={c.rowBody}>
            <span className={c.stepLabel}>Type it on the page of Codex, and sign in.</span>
            <a className={`${s.btn} ${s.primary}`} href={view.url} target="_blank" rel="noopener noreferrer">Open the sign-in page<ExternalIcon /></a>
          </div>
        </div>
        <StateLine wait text="Waiting for your sign-in" acts={[{ label: "New link", disabled: busy, onClick: onNew }]} />
      </div>
    );
  }
  if (view.state === "done") return <StateLine tone="ok" text="Signed in to Codex." acts={[]} />;
  const failed = view.state === "failed" ? view.reason : null;
  const starting = busy || view.state === "starting";
  return (
    <>
      {failed && <p className={c.bad} role="alert">{codexLoginProblem(failed)}</p>}
      {failed !== "off" && failed !== "no-codex" && (
        <div className={c.acts}>
          <button type="button" className={`${s.btn} ${s.primary}`} disabled={starting} onClick={onNew}>
            {starting ? "Getting the sign-in link…" : "New link"}
          </button>
        </div>
      )}
    </>
  );
}
