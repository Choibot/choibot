// src/components/settings/ClaudeLogin.tsx — the Claude sign-in of one account, on the page. The
// console runs the login of Claude Code on your server (server/agents/claudelogin.ts): these
// steps show the sign-in link, take the code that the page of Claude gives, and say who is
// signed in. No terminal. The code goes to your server one time and is not kept.
// The wait: two steps with a numeral mark and a label (open the page; paste the code), and one
// state line.
//
// The AI accounts section of Settings (`inline`: flat in the list, under the row; the row has the
// Cancel) and the "Sign in to Claude" row of the Set-up list (a card with its own Cancel) both
// draw this one part.
//
// The one sign-in of the lead and the helpers (piece S): the server answers each account with the
// same sign-in (`one: true` on the view). Then the card has its own first line and step, the done
// line names the account, and "Not my account" signs that one sign-in out (with a confirm).
"use client";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  cancelClaudeLogin, claudeLoginProblem, fetchClaudeLogin, fetchNotMine, loginName, sendClaudeLoginCode, signedOutText, signOutFacts, signOutLogin,
  signOutWord, startClaudeLogin,
  DEFAULT_ACCOUNT, type ClaudeLoginView, type SignOutFacts,
} from "../../lib/accounts";
import { cardView, doneCard, failedPress, ONE_TOP, signOutWords } from "../../lib/oneSignIn";
import { ExternalIcon } from "../SideIcons";
import { StateLine } from "../StateLine";
import { cx as k } from "./kit";
import c from "./TelegramConnect.module.css";

const POLL_MS = 2500;

// The confirm of "Not my account": what the sign-out of the one sign-in does, with its date.
type NotMine = { name: string; facts: Pick<SignOutFacts, "n" | "mode">; endsAt: number | null };

// `account`: the account to sign in to. `auto`: start at once (the user pressed the button that
// opened these steps). `onDone`: a sign-in ended well. `onClose`: the user closes the card.
// `onSignedOut`: "Not my account" signed the one sign-in out. `inline`: no card and no Cancel or
// Done (the row above has them); `onState` tells the row the state of the steps.
export function ClaudeLogin({ account, auto = false, startLabel = "Sign in to Claude", inline = false, onDone, onClose, onSignedOut, onState }: {
  account: string; auto?: boolean; startLabel?: string; inline?: boolean; onDone?: () => void | Promise<void>; onClose?: () => void; onSignedOut?: () => void | Promise<void>;
  onState?: (state: ClaudeLoginView["state"]) => void;
}) {
  const [view, setView] = useState<ClaudeLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [code, setCode] = useState("");
  const [notMine, setNotMine] = useState<NotMine | null>(null);
  const [said, setSaid] = useState("");
  const done = useRef(onDone);
  done.current = onDone;
  // The caller hears one time of each login that ends well.
  const told = useRef(false);
  const tell = useRef(onState);
  tell.current = onState;
  useEffect(() => { if (view) tell.current?.(view.state); }, [view?.state]); // eslint-disable-line react-hooks/exhaustive-deps
  // The box of the steps: a card on its own, flat in a list.
  const box = inline ? c.flat : c.card;
  // The state of the server is for this card only when it is of this account, or of the one
  // sign-in (lib/oneSignIn.ts cardView).
  const take = useCallback((next: ClaudeLoginView) => {
    const mine = cardView(next, account);
    setView(mine);
    if (mine.state !== "done") { told.current = false; return; }
    if (!told.current) { told.current = true; void done.current?.(); }
  }, [account]);

  const start = useCallback(async (fresh: boolean) => {
    setBusy(true); setErr(""); setCode(""); setSaid("");
    try { take(await startClaudeLogin(account, fresh)); } catch (e) { setErr((e as Error).message); setView((v) => v ?? { state: "idle" }); } finally { setBusy(false); }
  }, [account, take]);

  const started = useRef(false);
  useEffect(() => {
    let live = true;
    void fetchClaudeLogin(undefined, account).then((v) => {
      if (!live) return;
      // A result of an earlier login is old news. A login of this account (or the one sign-in)
      // that waits is shown.
      const mine = cardView(v, account);
      const waits = mine.state === "waiting" || mine.state === "starting" || mine.state === "checking";
      if (waits) take(v);
      else if (auto && !started.current) { started.current = true; void start(false); }
      else setView({ state: "idle" });
    }, () => { if (live) setView({ state: "idle" }); });
    return () => { live = false; };
  }, [account, auto, start, take]);

  const open = view?.state === "starting" || view?.state === "waiting" || view?.state === "checking";
  useEffect(() => {
    if (!open) return;
    const tick = setInterval(() => { void fetchClaudeLogin(undefined, account).then(take, () => {}); }, POLL_MS);
    return () => clearInterval(tick);
  }, [open, take]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const text = code.trim();
    if (!text || busy) return;
    setBusy(true); setErr("");
    try { take(await sendClaudeLoginCode(text, undefined, account)); setCode(""); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  const close = async () => {
    await cancelClaudeLogin(undefined, account).catch(() => {});
    setView({ state: "idle" }); setErr(""); setCode(""); setNotMine(null);
    onClose?.();
  };
  // "Not my account": read the one row (its agents) and the end of its token for the confirm.
  const askNotMine = async () => {
    setBusy(true); setErr("");
    try {
      const st = await fetchNotMine();
      const row = st.accounts.find((a) => a.one) ?? st.accounts.find((a) => a.id === DEFAULT_ACCOUNT) ?? null;
      setNotMine({
        name: row ? loginName(row) : "Main account",
        facts: row ? signOutFacts(row, st.accounts, undefined, Date.now()) : { n: 0, mode: "none" },
        endsAt: st.oneSignIn?.endsAt ?? null,
      });
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  // The sign-out of the one row (POST /api/accounts/default/logout): the server signs out both
  // accounts of the one sign-in. Then the card can start a new sign-in.
  const signOutOne = async (m: NotMine) => {
    setBusy(true); setErr("");
    const r = await signOutLogin(DEFAULT_ACCOUNT, undefined);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    setSaid(signedOutText(r, m.name));
    if (!r.signedOut) return;
    setNotMine(null); told.current = false; setView({ state: "idle" });
    await onSignedOut?.();
  };

  if (view === null) return <p className={c.quiet}>Reading the state of the sign-in…</p>;

  if (view.state === "waiting" || view.state === "checking") {
    const checking = view.state === "checking";
    // The main action moves with the person: open the page first, then finish with the code.
    const typed = code.trim() !== "";
    return (
      <div className={box} data-box={inline ? undefined : ""} data-part="claude-login">
        {view.one && <p className={c.line}>{ONE_TOP}</p>}
        <div className={c.row}>
          <span className={c.mark} aria-hidden>1</span>
          <div className={c.rowBody}>
            <span className={c.stepLabel}>Sign in on the page of Claude.</span>
            <a className={`${k.btn} ${typed ? "" : k.primary}`} href={view.state === "waiting" ? view.url : undefined} target="_blank" rel="noopener noreferrer"
              aria-disabled={checking || undefined}>Open the sign-in page<ExternalIcon /></a>
          </div>
        </div>
        <form className={c.row} onSubmit={(e) => void send(e)} aria-label="Finish the sign-in">
          <span className={c.mark} aria-hidden>2</span>
          <div className={c.rowBody}>
            <label className={c.stepLabel} htmlFor={`claude-code-${account}`}>Paste the code that the page shows.</label>
            <input id={`claude-code-${account}`} className={`${k.input} ${c.codeInput}`} type="password" value={code} placeholder="Code" aria-label="Code of the Claude page"
              autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={busy || checking}
              onChange={(e) => { setCode(e.target.value); setErr(""); }} />
            <button type="submit" className={`${k.btn} ${typed || checking ? k.primary : ""}`} disabled={busy || checking || !typed}>{checking ? "Checking…" : "Finish"}</button>
          </div>
        </form>
        {err && <p className={c.bad} role="alert">{err}</p>}
        <StateLine wait text={checking ? "Claude checks the code" : "Waiting for your code"} acts={[
          ...(checking ? [] : [{ label: "New link", disabled: busy, onClick: () => void start(true) }]),
          ...(inline ? [] : [{ label: "Cancel", disabled: busy, onClick: () => void close() }]),
        ]} />
      </div>
    );
  }

  if (view.state === "done") {
    const d = doneCard(view);
    return (
      <div className={box} data-box={inline ? undefined : ""} data-part="claude-login">
        <StateLine tone="ok" text={d.line} acts={notMine ? [] : [
          { label: d.press, disabled: busy, onClick: () => void (view.one ? askNotMine() : start(true)) },
          ...(onClose && !inline ? [{ label: "Done", onClick: () => void close() }] : []),
        ]} />
        {notMine && (
          <div className={c.confirm} data-box="" role="group" aria-label="Confirm" data-part="not-my-account">
            <p className={c.line}>{signOutWords(notMine.endsAt)}</p>
            <div className={c.acts}>
              <button type="button" className={`${k.btn} ${k.primary}`} disabled={busy} onClick={() => void signOutOne(notMine)}>
                {busy ? "Signing out…" : signOutWord(notMine.facts)}
              </button>
              <button type="button" className={`${k.btn} ${k.quiet}`} disabled={busy} onClick={() => { setNotMine(null); setErr(""); setSaid(""); }}>Cancel</button>
            </div>
          </div>
        )}
        {/* Only the one sign-in's card (Not my account): with no one sign-in, today's done card. */}
        {view.one && err && <p className={c.bad} role="alert">{err}</p>}
        {view.one && said && <p className={c.quiet}>{said}</p>}
      </div>
    );
  }

  const failed = view.state === "failed" ? view.reason : null;
  const one = view.state === "failed" && view.one === true;
  const starting = busy || view.state === "starting";
  return (
    <>
      {said && <p className={c.good} role="status">{said}</p>}
      {failed && <p className={c.bad} role="alert">{claudeLoginProblem(failed, one)}</p>}
      {err && <p className={c.bad} role="alert">{err}</p>}
      {failed !== "no-claude" && (
        <div className={c.acts}>
          <button type="button" className={`${k.btn} ${k.primary}`} disabled={starting} onClick={() => void start(failed !== null)}>
            {starting ? "Getting the sign-in link…" : failed ? failedPress(failed, one) : startLabel}
          </button>
          {onClose && !inline && <button type="button" className={`${k.btn} ${k.quiet}`} disabled={busy} onClick={() => void close()}>Cancel</button>}
        </div>
      )}
    </>
  );
}
