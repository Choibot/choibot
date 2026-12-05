// src/components/setup/GithubStep.tsx — the open "Connect GitHub" row of the Set-up list: the
// code login of GitHub, started by a button and run on the server, and then one confirm for the
// name on commits when git has none. The row never says "connected" by itself: it reads the
// state of the login, and the check of the step list decides (onDone reads the list again).
// No password and no token is typed here or passes through this page. With the GitHub app switch
// on (the view has `app`), the login is the ChoiBot app's, with the same code. One action: the
// person chooses the app's repos in the next step, "Pick a repo" (RepoStep). In Set-up the two are
// ONE trip to GitHub (src/lib/githubTrip.ts): press 1 opens the tab that later goes on to the
// app's install page.
"use client";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { onReturn, openTrip } from "../../lib/githubTrip";
import {
  appApproveLine, appReachLine, oneStepCard, fetchCommitName, fetchLogin, loginProblem, needsCommitName, saveCommitName, startLogin,
  type CommitNameView, type LoginView,
} from "../../lib/setupActions";
import type { SetupRow } from "../../lib/setup";
import { CopyCode } from "../CopyCode";
import { ExternalIcon } from "../SideIcons";
import { StateLine, type LineAct } from "../StateLine";
import { cx as k } from "../settings/kit";
import { Pending } from "./Fold";
import { localLink, LocalRepo, offersLocalRepo } from "./LocalRepo";
import c from "./Setup.module.css";
import { computerWord } from "../../lib/edition";

const POLL_MS = 3000;

// The name for commits: what the step will set, and one button to confirm.
function CommitName({ onDone }: { onDone: () => Promise<void> }) {
  const [view, setView] = useState<CommitNameView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    void fetchCommitName().then((v) => { if (live) setView(v); }, (e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, []);
  const save = async () => {
    setBusy(true); setErr("");
    try { await saveCommitName(); await onDone(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  if (!view) return err ? <p className={c.error} role="alert">{err}</p> : <Pending className={c.today}>Reading your GitHub account…</Pending>;
  if (!view.suggest) return <p className={c.today}>GitHub gave no account to take the name from. Press Check again.</p>;
  return (
    <>
      <p className={c.today}>Commits need a name and an e-mail. These come from GitHub.</p>
      <dl className={c.facts} data-box="">
        {!view.name && <><dt>Name</dt><dd>{view.suggest.name}</dd></>}
        {!view.email && <><dt>E-mail</dt><dd>{view.suggest.email}</dd></>}
      </dl>
      {err && <p className={c.error} role="alert">{err}</p>}
      <div className={c.acts}>
        <button type="button" className={`${k.btn} ${k.primary}`} disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Use this name"}</button>
      </div>
    </>
  );
}

// `place`: with the ChoiBot app (the view has `app`), step 2 says what the approval gives.
// `more`: the quiet links of the card (the second way), after "New code".
function CodeCard({ view, onFresh, busy, place, more }: {
  view: Extract<LoginView, { state: "waiting" }>; onFresh: () => void; busy: boolean; place: "setup" | "settings"; more: LineAct[];
}) {
  return (
    <div className={c.card} data-box="" data-part="code">
      <CopyCode code={view.code} />
      <div className={c.acts}>
        <a className={`${k.btn} ${k.primary}`} href={view.url} target="_blank" rel="noopener noreferrer">Open github.com/login/device<ExternalIcon /></a>
      </div>
      <p className={c.today}>{view.app ? appApproveLine(place) : "Type the code there, then approve."}</p>
      <StateLine wait text="Waiting for your approval" acts={[{ label: "New code", disabled: busy, onClick: onFresh }, ...more]} />
    </div>
  );
}

// The name for commits with the ChoiBot app in Set-up: taken from the GitHub account with no
// confirm (the server sets it only where git has none). If that fails, the ask of today.
function AutoCommitName({ onDone }: { onDone: () => Promise<void> }) {
  const [ask, setAsk] = useState(false);
  const tried = useRef(false);
  useEffect(() => {
    if (tried.current) return;
    tried.current = true;
    void saveCommitName().then(() => onDone(), () => setAsk(true));
  }, [onDone]);
  if (ask) return <CommitName onDone={onDone} />;
  return <p className={c.today}>Taking the name for your commits from GitHub…</p>;
}

// The one card "Connect GitHub" of the ChoiBot app in Set-up (oneStepCard has its words). Press 1
// is a link: it opens GitHub's device page with the code in it (the tab of the one trip), and
// copies the code. `more`: the quiet links of the card (the second way), in its one state line
// under the button. A failed try (`err`: a request that failed): its warning in that line.
function OneStepCard({ view, pressed, onPress, onFresh, busy, more, err }: {
  view: LoginView | null; pressed: boolean; onPress: (e: MouseEvent<HTMLAnchorElement>, code: string, href: string) => void; onFresh: () => void; busy: boolean;
  more: LineAct[]; err: string;
}) {
  const card = oneStepCard(view, pressed);
  const line = (acts: LineAct[]) => (err || acts.length > 0) && <StateLine tone={err ? "warn" : undefined} text={err} acts={acts} />;
  if (card.kind === "approved") return <p className={c.today}>{card.line}</p>;
  if (card.kind === "starting") return <><p className={c.today}>{card.line}</p>{line(more)}</>;
  if (card.kind === "failed") {
    return (
      <>
        <div className={c.acts}><button type="button" className={`${k.btn} ${k.primary}`} disabled={busy} onClick={onFresh}>{busy ? "Asking GitHub for a code…" : "New code"}</button></div>
        <StateLine tone="warn" text={card.line} acts={more} />
      </>
    );
  }
  return (
    <div className={c.card} data-box="" data-part="code">
      <CopyCode code={card.code} />
      <div className={c.acts}>
        <a className={`${k.btn} ${k.primary}`} href={card.href} target="_blank" rel="noopener noreferrer" onClick={(e) => onPress(e, card.code, card.href)}>{card.button}<ExternalIcon /></a>
      </div>
      <p className={c.today}>{card.line}</p>
      {card.kind === "approve" && !err
        ? <StateLine wait text="Waiting for your approval" acts={[{ label: "New code", disabled: busy, onClick: onFresh }, ...more]} />
        : line(card.kind === "approve" ? [{ label: "New code", disabled: busy, onClick: onFresh }, ...more] : more)}
    </div>
  );
}

// `place`: the Set-up list (the default) or Settings, for the line on what the app reaches.
// `localRepo`: the set-up list's own mount; the card also offers a repo with no GitHub (LocalRepo):
// a quiet link in its one state line, and a press changes the card in place. A done row with that
// repo (`row.local`) shows only the quiet link "Connect GitHub" (its one line says where the code is).
export function GithubStep({ row, onDone, place = "setup", localRepo = false }: {
  row: SetupRow; onDone: () => Promise<void>; place?: "setup" | "settings"; localRepo?: boolean;
}) {
  const [view, setView] = useState<LoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const named = needsCommitName(row);
  // The one step of the ChoiBot app (src/lib/setup.ts oneGithubStep): only in Set-up.
  const oneStep = place === "setup" && row.app === true;
  const [pressed, setPressed] = useState(false);
  // `local`: the card shows the second way (LocalRepo). `connect`: a done row with a repo on the
  // server: the person pressed "Connect GitHub".
  const [local, setLocal] = useState(false);
  const [connect, setConnect] = useState(false);
  const quiet = row.state === "done" && !!row.local && !connect;
  const autoStarted = useRef(false);
  const done = useRef(onDone);
  done.current = onDone;
  // The step list is read again one time for each login that ends well.
  const told = useRef(false);
  const take = useCallback((next: LoginView) => {
    setView(next);
    if (next.state !== "done") { told.current = false; return; }
    if (!told.current) { told.current = true; void done.current(); }
  }, []);

  useEffect(() => {
    if (named) return;
    let live = true;
    // A login that ended before this row opened is old news: the check of the list decided.
    void fetchLogin().then((v) => { if (live) setView(v.state === "done" ? { state: "idle" } : v); }, () => { if (live) setView({ state: "idle" }); });
    return () => { live = false; };
  }, [named]);

  const waits = view?.state === "starting" || view?.state === "waiting";
  useEffect(() => {
    if (named || !waits) return;
    const read = () => { void fetchLogin().then(take, () => {}); };
    const tick = setInterval(read, POLL_MS);
    // Back from GitHub: the state at once, not at the next tick (a phone stops the ticks of a
    // tab that is out of sight).
    const stop = onReturn(read);
    return () => { clearInterval(tick); stop(); };
  }, [named, waits, take]);

  const start = async (fresh: boolean) => {
    setBusy(true); setErr("");
    if (fresh) setPressed(false);
    try { take(await startLogin(fresh)); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  // The one step: the code is asked for when the card opens, so that press 1 has it.
  useEffect(() => {
    if (!oneStep || named || quiet || view?.state !== "idle" || autoStarted.current) return;
    autoStarted.current = true;
    void start(false);
  }, [oneStep, named, quiet, view]);

  // A plain press opens the tab of the one trip; a press with a key or another button (a new
  // window, a new tab in the back) is the link's own, as before.
  const press = (e: MouseEvent<HTMLAnchorElement>, code: string, href: string) => {
    setPressed(true);
    try { void navigator.clipboard?.writeText(code).catch(() => {}); } catch { /* the code is on the card */ }
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (openTrip(href)) e.preventDefault();
  };

  if (named) return oneStep ? <AutoCommitName onDone={onDone} /> : <CommitName onDone={onDone} />;
  if (quiet) {
    return (
      <div>
        <button type="button" className={`${k.btn} ${k.link}`} onClick={() => { setConnect(true); setLocal(false); if (!oneStep) void start(false); }}>Connect GitHub</button>
      </div>
    );
  }
  // The second way: a repo on the server with no GitHub (LocalRepo), in place of this card.
  const offers = offersLocalRepo(row, localRepo, view);
  if (offers && local) return <LocalRepo gitTooOld={row.gitTooOld} onDone={onDone} onBack={() => setLocal(false)} />;
  const more: LineAct[] = offers ? [{ label: localLink(), onClick: () => setLocal(true) }] : [];
  if (oneStep) {
    return <OneStepCard view={view} pressed={pressed} busy={busy} more={more} err={err} onPress={press} onFresh={() => void start(true)} />;
  }
  if (view === null) return <><Pending className={c.today}>Reading the state of the login…</Pending>{more.length > 0 && <StateLine acts={more} />}</>;
  if (view.state === "waiting") return <CodeCard view={view} busy={busy} place={place} more={more} onFresh={() => void start(true)} />;
  const failed = view.state === "failed" ? view.reason : null;
  const app = view.app ?? null;
  const again = failed !== null && failed !== "no-gh" && failed !== "env-token";
  // Not connected is the normal start: no warning before a try. A try that failed: its warning in
  // the one state line under the button.
  const warn = failed ? loginProblem(failed) : err;
  return (
    <>
      {failed
        ? null
        : view.state === "done"
          ? <p className={c.today}>GitHub approved the login. The check runs now.</p>
          // In Set-up the title and its one line say enough: the code card explains the rest.
          : place === "setup"
            ? null
            : app
              ? (
                <>
                  <p className={c.today}>You get a short code. You type it on github.com and approve.</p>
                  <p className={c.today}>{appReachLine(place)}</p>
                </>
              )
              : <p className={c.today}>You get a short code. You type it on github.com and approve. No password and no token passes through this page: GitHub gives {computerWord()} its own key.</p>}
      {failed !== "env-token" && (
        <div className={c.acts}>
          <button type="button" className={`${k.btn} ${k.primary}`} disabled={busy || view.state === "starting"} onClick={() => void start(again)}>
            {busy || view.state === "starting" ? "Asking GitHub for a code…" : again ? "New code" : "Connect GitHub"}
          </button>
        </div>
      )}
      {(warn || more.length > 0) && <StateLine tone={warn ? "warn" : undefined} text={warn} acts={more} />}
    </>
  );
}
