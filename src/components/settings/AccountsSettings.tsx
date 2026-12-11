// src/components/settings/AccountsSettings.tsx — the Claude accounts of your server (GET
// /api/accounts): which one new agents start on, which ones are not signed in, and the whole
// sign-in on this page (ClaudeLogin: the sign-in link and the code, no terminal). "Add an account"
// makes a new account and starts its sign-in at once. "Sign out" makes your server forget an
// account (its agents move or stop first; a confirm form says which). With chief on, the paired
// user only. Each row: its name, one state badge, the quiet text, the buttons at the right end.
// The sign-in steps, the move form and the sign-out form open in the list, under their row.
// The one sign-in of the lead and the helpers (GET /api/accounts `oneSignIn`, lib/oneSignIn.ts):
// active, the list is its one row (no Add an account, no Move, no Make default); available but not
// made, a line offers it ("Sign in once"). No `oneSignIn`: today's section.
"use client";
import { Fragment, useCallback, useEffect, useState } from "react";
import {
  cancelClaudeLogin, createAccount, deleteAccount, fetchAccountsState, freeLoginName, loginName, makeDefaultLogin, moveAllAgents, moveFacts, movedText, waitersText,
  signOutFacts, signOutLogin, signOutWord, signedOutText,
  DEFAULT_ACCOUNT, type AccountInfo, type ClaudeLoginView, type MoveChoice, type OneSignInState,
} from "../../lib/accounts";
import { confirmNote, loginRowParts, oneMode, ONE_OFFER, rowMeta, rowName, rowState, SIGN_IN_ONCE } from "../../lib/oneSignIn";
import { Dropdown } from "../Dropdown";
import { accountsStatus, type Read } from "../../lib/settings";
import { useRemembered, viewMemory } from "../../lib/viewCache";
import { PlusIcon } from "../SideIcons";
import { ClaudeLogin } from "./ClaudeLogin";
import { CodexAccount } from "./CodexLogin";
import { Block, cx as s, Empty, ErrorLine, Note, Row, StatusLine, type SectionProps } from "./kit";
import b from "./Brain.module.css";
import m from "../LoginLimitLine.module.css";
import { computerWord } from "../../lib/edition";

type Seen = { read: Read<AccountInfo>; preferred: string; oneSignIn?: OneSignInState | null };
const seen = viewMemory<Seen>(1);
const NONE: Seen = { read: null, preferred: DEFAULT_ACCOUNT };

const nameOf = loginName;
// The use of a login is read again this often while the section is open.
const POLL_MS = 60_000;

export function AccountsSettings(_: SectionProps) {
  const [st, setSt] = useRemembered(seen, "accounts", NONE);
  const load = useCallback(async () => {
    try {
      const { accounts, preferred, oneSignIn } = await fetchAccountsState();
      setSt({ read: { rows: accounts }, preferred, oneSignIn: oneSignIn ?? null });
    } catch {
      setSt((p) => (p.read && "rows" in p.read ? p : { ...p, read: { error: "the console did not answer" } }));
    }
  }, [setSt]);
  useEffect(() => {
    void load();
    const tick = setInterval(() => { if (document.visibilityState === "visible") void load(); }, POLL_MS);
    return () => clearInterval(tick);
  }, [load]);

  const rows = st.read && "rows" in st.read ? st.read.rows : [];
  const now = Date.now();
  const mode = oneMode(st.oneSignIn);
  const [said, setSaid] = useState("");
  // "Make default": new agents start on this login. Agents that run keep theirs.
  const makeDefault = async (id: string) => {
    setBusy(true); setErr(""); setSaid("");
    const r = await makeDefaultLogin(id);
    setBusy(false);
    if (!r.ok) { setErr(r.error ?? "The default account did not change."); return; }
    await load();
  };
  // "Move its agents": each agent of a login that is signed out, not logged in or at its limit
  // goes to another login: workers, leads, the fleet master and the helper for tickets. The login
  // that the user picked for the agents of a login (by the id of that login). No pick: the login
  // with the most room.
  const [picks, setPicks] = useState<Record<string, string>>({});
  const moveAll = async (from: AccountInfo, to: MoveChoice) => {
    setBusy(true); setErr(""); setSaid("");
    const r = await moveAllAgents(from.id, to.id);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    setSaid(movedText(r, to.name));
    setPicks((p) => { const { [from.id]: _gone, ...rest } = p; return rest; });
    await load();
  };
  // The account whose sign-in steps are open, and where: under its row, or under the offer row.
  const [open, setOpen] = useState<{ id: string; at: "row" | "offer" } | null>(null);
  // The state of the open steps (ClaudeLogin): "done" turns the row's Cancel into Done.
  const [openState, setOpenState] = useState<ClaudeLoginView["state"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  // A new login: the console makes it, and its sign-in starts at once. The user gives no
  // name: after the login, the e-mail of the account is its name.
  const add = async () => {
    if (busy) return;
    setBusy(true); setErr("");
    const r = await createAccount(freeLoginName(rows.map((a) => a.id))).catch(() => ({ ok: false as const, error: "The console did not answer", account: undefined }));
    setBusy(false);
    if (!r.ok || !r.account) { setErr(r.error ?? "The account was not made."); return; }
    await load();
    setOpen({ id: r.account.id, at: "row" }); setOpenState(null);
  };
  const remove = async (id: string) => {
    setBusy(true); setErr("");
    const r = await deleteAccount(id).catch(() => ({ ok: false as const, error: "The console did not answer" }));
    setBusy(false);
    if (!r.ok) { setErr(r.error ?? "The account was not removed."); return; }
    if (open?.id === id) setOpen(null);
    await load();
  };
  // The login whose "move its agents" form is open under the list, and what the form needs
  // (filled while the rows are drawn). The form has the room for the list of logins.
  const [moving, setMoving] = useState<string | null>(null);
  // A login with agents that must move (lib/accounts.ts moveFacts): where they can go.
  const factsOf = (a: AccountInfo) => moveFacts(a, rows, picks[a.id], now);
  const from = rows.find((a) => a.id === moving) ?? null;
  const facts = from ? factsOf(from) : null;
  const mover = from && facts && facts.choices.length > 0 ? { from, ...facts } : null;
  // The login whose sign-out block is open, and the login its agents move to (the user's pick).
  const [signing, setSigning] = useState<string | null>(null);
  const [outPicks, setOutPicks] = useState<Record<string, string>>({});
  const out = rows.find((a) => a.id === signing && a.loggedIn) ?? null;
  const outFacts = out ? signOutFacts(out, rows, outPicks[out.id], now) : null;
  const signOut = async (a: AccountInfo, to: MoveChoice | null) => {
    setBusy(true); setErr(""); setSaid("");
    const r = await signOutLogin(a.id, to?.id);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    setSaid(signedOutText(r, nameOf(a), to?.name, a.persistent === true));
    if (r.signedOut) setSigning(null);
    await load();
  };

  // The sign-in steps open under the row that opened them (or under the offer row), in the list.
  const closeSignIn = async (id: string) => {
    await cancelClaudeLogin(undefined, id).catch(() => {});
    setOpen(null); setOpenState(null);
    void load();
  };
  const steps = (id: string) => (
    <div className={s.form} data-part="claude-steps">
      {/* key: steps for each account, so the state of one never shows for another. */}
      <ClaudeLogin key={id} account={id} auto inline onState={setOpenState} onDone={load} onSignedOut={load} />
    </div>
  );
  // The press of a row while its steps are open: Cancel, or Done after a sign-in that ended well.
  const stepsPress = (id: string) => (
    <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} data-part="steps-close" onClick={() => void closeSignIn(id)}>
      {openState === "done" ? "Done" : "Cancel"}
    </button>
  );

  return (
    <>
      <StatusLine status={accountsStatus(st.read, st.preferred)} />
      <Block title="Claude" right={mode === "active" ? undefined : (
        <button type="button" className={s.btn} disabled={busy} onClick={() => void add()}><PlusIcon size={14} />Add an account</button>
      )}>
        {rows.length === 0 && <Empty>{st.read === null ? "Reading the accounts…" : "No accounts found."}</Empty>}
        {rows.map((a) => {
          const { n, choices, to } = factsOf(a);
          const parts = loginRowParts(a, st.preferred);
          // The quiet text: the default (only with a choice of account), who waits, the use.
          const meta = [
            parts.defaultTag && rows.length > 1 ? "Default for new agents" : "",
            a.persistent && !a.loggedIn && (a.waits?.length ?? 0) > 0 ? waitersText(a.waits!) : "",
            rowMeta(a, now),
          ].filter(Boolean).join(" · ");
          const moveWord = n === 1 ? "Move its agent" : `Move its ${n} agents`;
          const stepsOpen = open?.id === a.id && open.at === "row";
          const formOpen = moving === a.id || signing === a.id;
          return (
          <Fragment key={a.id}>
          <Row title={rowName(a)} className={s.loginRow}>
            <span className={s.rowName}>{rowName(a)}</span>
            <span className={s.tag} data-part="state" title={a.signedOut ? "Claude said that this account is signed out. No agent starts on it until you sign in again." : undefined}>{rowState(a)}</span>
            {meta && <span className={s.rowMeta} data-part="use">{meta}</span>}
            {/* An account that needs the user (not signed in, agents to move, a part open under
                it): its buttons always show. Else they show on hover, as in the other lists. */}
            <span className={b.act} data-part="acts" data-idle={!a.loggedIn || choices.length > 0 || stepsOpen || formOpen ? undefined : ""}>
              {stepsOpen ? stepsPress(a.id) : <>
              {/* One other account: one button that names it. More: the user picks the account. */}
              {choices.length === 1 && to && !formOpen && (
                <button type="button" className={`${s.btn} ${b.small}`} disabled={busy} onClick={() => void moveAll(a, to)} data-part="move-all"
                  title={`Each agent of this account moves to ${to.name} and keeps its conversation`}>
                  {moveWord} to {to.name}
                </button>
              )}
              {(choices.length > 1 || (choices.length === 1 && !to)) && !formOpen && (
                <button type="button" className={`${s.btn} ${b.small}`} disabled={busy} onClick={() => { setMoving(a.id); setOpen(null); setSigning(null); }}
                  title="Pick the account that the agents of this account move to">{moveWord}…</button>
              )}
              {parts.makeDefault && !formOpen && (
                <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} onClick={() => void makeDefault(a.id)}
                  title="New agents start on this account">Make default</button>
              )}
              {parts.logIn && !formOpen && (
                <button type="button" className={`${s.btn} ${a.loggedIn ? s.quiet : ""} ${b.small}`} disabled={busy} onClick={() => { setOpen({ id: a.id, at: "row" }); setOpenState(null); setSigning(null); setMoving(null); }}>
                  {parts.logIn}
                </button>
              )}
              {parts.remove && !formOpen && (
                <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} onClick={() => void remove(a.id)}>Remove</button>
              )}
              {parts.signOut && !formOpen && (
                <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} data-part="sign-out"
                  onClick={() => { setSigning(a.id); setMoving(null); setOpen(null); setSaid(""); }}
                  title={`${computerWord({ start: true })} forgets this account. The page says first what happens to its agents.`}>Sign out</button>
              )}
              </>}
            </span>
          </Row>
          {stepsOpen && steps(a.id)}
          {mover && mover.from.id === a.id && (
            <div className={s.form} data-part="move-agents">
              <span className={m.pickRow}>
                <span className={m.quiet}>Move to</span>
                <span className={m.pick} data-part="move-to">
                  <Dropdown
                    value={mover.to?.id ?? ""} placeholder="Pick an account…" disabled={busy}
                    options={mover.choices.map((c) => ({ value: c.id, label: c.label }))}
                    onChange={(id) => setPicks((p) => ({ ...p, [a.id]: id }))}
                    title="The account that the agents move to"
                  />
                </span>
              </span>
              <Note>Each agent keeps its conversation. A busy lead or fleet master moves when it is quiet.</Note>
              <div className={s.actions}>
                <button type="button" className={`${s.btn} ${s.primary}`} disabled={busy || !mover.to}
                  onClick={() => { if (mover.to) void moveAll(a, mover.to).then(() => setMoving(null)); }}>
                  {busy ? "Moving…" : mover.n === 1 ? "Move 1 agent" : `Move ${mover.n} agents`}
                </button>
                <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={() => setMoving(null)}>Cancel</button>
              </div>
            </div>
          )}
          {out && outFacts && out.id === a.id && (
            <div className={s.form} data-part="sign-out-form">
              {outFacts.mode === "move" && outFacts.choices.length > 1 && (
                <span className={m.pickRow}>
                  <span className={m.quiet}>Move to</span>
                  <span className={m.pick}>
                    <Dropdown
                      value={outFacts.to?.id ?? ""} placeholder="Pick an account…" disabled={busy}
                      options={outFacts.choices.map((c) => ({ value: c.id, label: c.label }))}
                      onChange={(id) => setOutPicks((p) => ({ ...p, [a.id]: id }))}
                      title="The account that the agents move to"
                    />
                  </span>
                </span>
              )}
              <Note>{confirmNote(out, outFacts, outFacts.choices.length > 1 ? undefined : outFacts.to?.name, st.oneSignIn?.endsAt ?? null)}</Note>
              <div className={s.actions}>
                <button type="button" className={`${s.btn} ${s.primary}`} disabled={busy || (outFacts.mode === "move" && !outFacts.to)}
                  onClick={() => void signOut(out, outFacts.mode === "move" ? outFacts.to : null)}>
                  {busy ? "Signing out…" : signOutWord(outFacts)}
                </button>
                <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={() => setSigning(null)}>Cancel</button>
              </div>
            </div>
          )}
          </Fragment>
          );
        })}
        {mode === "offer" && (
          <Row title={ONE_OFFER} className={s.loginRow}>
            <span className={s.rowMeta} data-part="one-offer">{ONE_OFFER}</span>
            <span className={b.act} data-part="acts">
              {open?.at === "offer" ? stepsPress(DEFAULT_ACCOUNT) : (
                <button type="button" className={`${s.btn} ${b.small}`} disabled={busy} onClick={() => { setOpen({ id: DEFAULT_ACCOUNT, at: "offer" }); setOpenState(null); setSigning(null); setMoving(null); }}>
                  {SIGN_IN_ONCE}
                </button>
              )}
            </span>
          </Row>
        )}
        {mode === "offer" && open?.at === "offer" && steps(DEFAULT_ACCOUNT)}
      </Block>
      <ErrorLine text={err} />
      {said && <Note>{said}</Note>}
      {/* The one line of help of the Claude part: above Codex, so that it does not read as help for Codex. */}
      <div className={s.partEnd}>
        {rows.some((a) => a.persistent) && <Note>For your assistant's sign-in, use the same Claude account.</Note>}
      </div>
      {/* Codex: one sign-in for the Codex workers, only when they can run here. */}
      <CodexAccount />
    </>
  );
}
