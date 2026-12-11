// src/components/AccountBar.tsx — which Claude login the selected agent runs
// under, and the control to move it to another one (AccountBar); and the
// sidebar footer's account line (AccountLine). Sits in the right rail
// under the git-state bar. Only rendered once the box has a second login (or
// the agent is already on a named one): a one-login console never sees it.
//
// Switching relaunches a live agent under the new login with its conversation
// resumed (see server/agents/recovery.ts switchAccount). The in-flight turn of
// a RUNNING agent would be lost, so the control is disabled until the agent is
// idle — the rest of the rail already tells you when that is.
"use client";
import { useCallback, useEffect, useState } from "react";
import { fetchAgent } from "../lib/agents";
import { agentMemory, useRemembered, viewMemory } from "../lib/viewCache";
import { fetchAccounts, fetchAccountsState, switchAgentAccount, accountShort, DEFAULT_ACCOUNT, type AccountInfo } from "../lib/accounts";
import { accountLineView } from "../lib/accountLine";
import { showsLoginControl } from "../lib/loginPick";
import { useUsageFold, useUsageWorst } from "../lib/useUsageFoot";
import { Dropdown } from "./Dropdown";
import { ChevronIcon } from "./SideIcons";
import s from "./AccountBar.module.css";

// What was seen last (lib/viewCache): the logins, each agent's login and the footer line show on
// the first frame when they mount again. A switch is checked by the server.
const accountsSeen = viewMemory<AccountInfo[] | null>(1);
const agentAccounts = agentMemory<string | null>();
const stateSeen = viewMemory<{ accounts: AccountInfo[]; preferred: string } | null>(1);

export function AccountBar({ agentId, status }: { agentId: string; status: string }) {
  const [accounts, setAccounts] = useRemembered(accountsSeen, "accounts", null);
  // null = not loaded; "" = not a Claude agent (no bar); else the account id. Keyed by agent: the
  // prior agent's login never shows under the new one.
  const [current, setCurrent] = useRemembered(agentAccounts, agentId, null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    let live = true;
    setErr("");
    void fetchAccounts().then((a) => { if (live) setAccounts(a); }).catch(() => {});
    void fetchAgent(agentId)
      .then((a) => {
        if (!live) return;
        setCurrent(a.runtime && a.runtime !== "claude" ? "" : (a.account ?? DEFAULT_ACCOUNT));
      })
      .catch(() => {});
    return () => { live = false; };
  }, [agentId, setAccounts, setCurrent]);

  if (!accounts || current === null || current === "") return null;
  // One login that the agent is on, or the one sign-in (no move): no control.
  if (!showsLoginControl(accounts, current)) return null;

  const running = status === "running";
  const onPick = async (id: string) => {
    if (id === current || busy) return;
    setBusy(true); setErr("");
    try {
      await switchAgentAccount(agentId, id);
      setCurrent(id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "switch failed");
    } finally {
      setBusy(false);
    }
  };

  const title = running
    ? "Wait until the agent is idle: switching relaunches it and would drop the turn in flight"
    : busy ? "Switching…" : "Switch this agent to another Claude account (the conversation resumes)";

  return (
    <div className={s.bar}>
      <div className={s.row}>
        <span className={s.label}>Account</span>
        <div className={s.pick}>
          <Dropdown
            value={current}
            placeholder="account…"
            options={accounts.map((a) => ({ value: a.id, label: accountShort(a) }))}
            onChange={(v) => void onPick(v)}
            disabled={running || busy}
            title={title}
          />
        </div>
      </div>
      {busy && <div className={s.note}>switching login — the session relaunches and resumes…</div>}
      {err && <div className={s.err}>{err}</div>}
    </div>
  );
}

// The sidebar footer's account line (desktop shell): the Claude login new agents start on and
// whether it is signed in (lib/accountLine). An agent's own login is switched in its rail
// (AccountBar). Not signed in: a press opens the sign-in (onSignIn). Could not check: a press
// checks again. Otherwise it is the header of the usage lines under it (UsageMeter): a press folds
// them, and the folded header shows a dot in the colour of the worst line.
export function AccountLine({ onSignIn }: { onSignIn?: () => void }) {
  const [st, setSt] = useRemembered(stateSeen, "state", null);
  const [failed, setFailed] = useState(false);
  const worst = useUsageWorst();
  const [folded, toggleFold] = useUsageFold();
  const load = useCallback(() => {
    let live = true;
    void fetchAccountsState().then((v) => { if (live) { setSt(v); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [setSt]);
  useEffect(() => load(), [load]);
  const v = accountLineView(st, failed);
  const press = v.action === "sign-in" ? onSignIn : v.action === "retry" ? () => { load(); } : undefined;
  const who = (
    <>
      <span className={s.avatar} aria-hidden />
      <span className={s.who}>
        <span className={s.whoName}>{v.name || "\u00A0"}</span>
        <span className={s.whoSub}>
          {v.warn && <span className={`${s.dot} ${s.close}`} aria-hidden />}
          <span className={s.whoText}>{v.sub || "\u00A0"}</span>
          {/* One mark: open, the chevron; folded, a dot in the colour of the worst line. */}
          {worst !== null && !press && (folded
            ? <span className={`${s.dot} ${s[worst] ?? ""}`} aria-hidden />
            : <span className={s.fold} aria-hidden><ChevronIcon open size={10} /></span>)}
        </span>
      </span>
    </>
  );
  if (press) {
    return (
      <button type="button" className={`${s.line} ${s.lineBtn}`} onClick={press}
        title={v.action === "sign-in" ? "Sign in to Claude" : "Check again"}>
        {who}
      </button>
    );
  }
  // No usage lines (no answer yet, or usage is not available): nothing to fold.
  if (worst === null) return <div className={s.line}>{who}</div>;
  const state = worst === "limit" ? "An account is at its limit. " : worst === "close" ? "An account is close to its limit. " : "";
  return (
    <button type="button" className={`${s.line} ${s.lineBtn}`} onClick={toggleFold} aria-expanded={!folded} aria-controls="usage-lines"
      title={`${folded ? state : ""}${folded ? "Show" : "Hide"} the usage`}>
      {who}
    </button>
  );
}
