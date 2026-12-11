// src/lib/oneSignIn.ts — the words and the choices of the page for the one Claude sign-in of the
// lead and the helpers (server/agents/onesignin-api.ts, piece S): the sign-in card, its done line
// and "Not my account", the sign-out confirm with its date, the wait card, the row in Settings,
// AI accounts, and the offer. Pure: the parts only call these. With no one sign-in (no
// `oneSignIn` in GET /api/accounts, no `one` on a view or a row) each choice gives today's page.
import { thisWord } from "./edition";
import {
  claudeLoginDone, clockText, loginMeta, loginName, signOutNote,
  type AccountInfo, type ClaudeLoginReason, type ClaudeLoginView, type OneSignInState, type SignOutFacts,
} from "./accounts";

export const ONE_TOP = "One sign-in for your lead and your helpers.";
export const NOT_MY_ACCOUNT = "Not my account";
export const ONE_OFFER = "One sign-in can cover your lead and your helpers.";
export const SIGN_IN_ONCE = "Sign in once";

// The steps of the sign-in card. The one sign-in has its own first step; the others are today's.
export function loginSteps(one: boolean): string[] {
  return [
    one ? "Open the sign-in page of Claude. Sign in and approve." : "Open the sign-in page of Claude. Sign in with the account you want here, and approve.",
    "The page shows a code. Copy it.",
    "Paste the code here.",
  ];
}

// "Signed in as ada@example.com · Acme". An organisation with no e-mail names no account.
export function oneDoneLine(v: { email: string | null; org?: string | null }): string {
  if (!v.email) return "Signed in. Claude Code does not say which account.";
  return `Signed in as ${v.email}${v.org ? ` · ${v.org}` : ""}`;
}

// The done card: its line, the quiet line under it, and its press. The one sign-in: "Not my
// account" (the sign-out of the one row). Else today's "Sign in again".
export function doneCard(v: { email: string | null; plan: string | null; org?: string | null; one?: true }): { line: string; quiet: string | null; press: string } {
  if (v.one) return { line: oneDoneLine(v), quiet: null, press: NOT_MY_ACCOUNT };
  return {
    line: claudeLoginDone(v),
    quiet: "Not the right account? Press Sign in again, and sign in with the other account on the page of Claude.",
    press: "Sign in again",
  };
}

// The press of a failed sign-in: "Try again" where its text says Try again, else today's "New link".
export function failedPress(reason: ClaudeLoginReason, one: boolean): string {
  return reason === "not-read" || reason === "helpers-not-saved" || (one && reason === "not-saved") ? "Try again" : "New link";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// "28 Nov 2027": the day with no leading zero, the short month, the year, in UTC.
export function oneDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// The sign-out confirm of the one sign-in. `endsAt`: the end of the token; null: not known.
export function signOutWords(endsAt: number | null): string {
  const head = `Signs out on ${thisWord()} only.`;
  return endsAt === null ? `${head} The token still works.` : `${head} The token works until ${oneDate(endsAt)}.`;
}

// The text of a sign-out confirm: the one row's words with the date, else today's text.
export function confirmNote(a: Pick<AccountInfo, "one" | "persistent" | "userLogin">, f: Pick<SignOutFacts, "n" | "mode">, to: string | undefined, endsAt: number | null): string {
  return a.one ? signOutWords(endsAt) : signOutNote(a, f, to);
}

// The wait card of the fleet master, a lead and the Coordinator: "Your lead starts by itself after
// your Claude sign-in."
export const waitCardLine = (who: string): string => `${who} starts by itself after your Claude sign-in.`;

// The mode of the page: "off" (no one sign-in: today's page), "offer" (it can be used: the line and
// "Sign in once"), "active" (the one row).
export function oneMode(st: OneSignInState | null | undefined): "off" | "offer" | "active" {
  return !st ? "off" : st.active ? "active" : "offer";
}

// The login card takes the state of the server only when it is its own. A view of the one sign-in
// is the card's for each account: each card starts the same sign-in (R23).
export function cardView(next: ClaudeLoginView, account: string): ClaudeLoginView {
  return next.state === "idle" || next.one || next.account === account ? next : { state: "idle" };
}

export const hasOneSignIn = (accounts: AccountInfo[]): boolean => accounts.some((a) => a.one);

// The other logins that are logged in, for the limit line of an agent. The one sign-in: none, also
// for an agent on an old extra login (R24): there is no move.
export function otherLogins(accounts: AccountInfo[], current: string): number {
  return hasOneSignIn(accounts) ? 0 : accounts.filter((a) => a.id !== current && a.loggedIn).length;
}

// ---- the row in Settings, AI accounts ----

// The name of a row. The one row: its label, never the e-mail (the e-mail is in its quiet line).
export const rowName = (a: AccountInfo): string => (a.one ? a.label : loginName(a));

// The quiet line of a row: the one row has its e-mail first. An account at its limit has that in
// its badge (rowState): the line keeps only the time it comes back ("until 14:00") and its agents.
export function rowMeta(a: AccountInfo, now: number): string {
  const n = a.agents ?? 0;
  const meta = atLimit(a)
    ? [a.use?.until ? `until ${clockText(a.use.until, now)}` : "", n > 0 ? `${n} agent${n === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ")
    : loginMeta(a, now);
  return a.one ? [a.email ?? "", meta].filter(Boolean).join(" · ") : meta;
}

const atLimit = (a: Pick<AccountInfo, "loggedIn" | "use">): boolean => a.loggedIn && !!a.use?.atLimit;

// The one state badge of a row: "Signed in", "At its limit", "Signed out" (Claude said so) or
// "Not signed in".
export const rowState = (a: Pick<AccountInfo, "loggedIn" | "signedOut" | "use">): string =>
  (atLimit(a) ? "At its limit" : a.loggedIn ? "Signed in" : a.signedOut ? "Signed out" : "Not signed in");

// The parts of a row. The one row: no "Default for new agents", no Make default, no Remove, and
// no "Sign in again" (a new sign-in is "Not my account", then "Sign in"). `logIn`: the word of the
// login press; null: none.
export type LoginRowParts = { defaultTag: boolean; makeDefault: boolean; logIn: string | null; remove: boolean; signOut: boolean };
export function loginRowParts(a: AccountInfo, preferred: string): LoginRowParts {
  if (a.one) return { defaultTag: false, makeDefault: false, logIn: a.loggedIn ? null : "Sign in", remove: false, signOut: a.loggedIn };
  return {
    defaultTag: a.id === preferred,
    makeDefault: a.loggedIn && a.id !== preferred && !a.persistent,
    logIn: a.loggedIn ? "Sign in again" : "Sign in",
    remove: !a.isDefault && !a.loggedIn && !a.persistent,
    signOut: a.loggedIn,
  };
}
