// src/lib/oneSignIn.test.ts — the words of the one Claude sign-in on the page (piece S): the card,
// its done line and "Not my account", the sign-out confirm with its date, the wait card, the
// Settings row and the offer. With no one sign-in each part keeps today's words.
import { describe, expect, it } from "vitest";
import type { AccountInfo, ClaudeLoginView } from "./accounts";
import {
  NOT_MY_ACCOUNT, ONE_OFFER, ONE_TOP, SIGN_IN_ONCE, cardView, confirmNote, doneCard, failedPress, hasOneSignIn, loginRowParts, loginSteps, oneDate,
  oneDoneLine, oneMode, otherLogins, rowMeta, rowName, rowState, signOutWords, waitCardLine,
} from "./oneSignIn";

const DAY = 24 * 60 * 60 * 1000;
const MINTED = Date.UTC(2026, 10, 28, 15, 30);
const ENDS = MINTED + 365 * DAY;
const NOW = Date.UTC(2026, 10, 30, 12, 0);
const acct = (id: string, over: Partial<AccountInfo> = {}): AccountInfo => ({ id, label: id, email: `${id}@example.com`, loggedIn: true, isDefault: id === "default", ...over });
const ONE = (over: Partial<AccountInfo> = {}): AccountInfo => ({ id: "default", label: "Your lead and your helpers", email: "ada@example.com", loggedIn: true, isDefault: true, use: null, agents: 0, one: true, ...over });

describe("the texts of the one sign-in", () => {
  it("are the product texts, word for word", () => {
    expect(ONE_TOP).toBe("One sign-in for your lead and your helpers.");
    expect(NOT_MY_ACCOUNT).toBe("Not my account");
    expect(ONE_OFFER).toBe("One sign-in can cover your lead and your helpers.");
    expect(SIGN_IN_ONCE).toBe("Sign in once");
  });

  it("the steps of the card: step 1 of the one sign-in; steps 2 and 3 as today", () => {
    expect(loginSteps(true)).toEqual(["Open the sign-in page of Claude. Sign in and approve.", "The page shows a code. Copy it.", "Paste the code here."]);
    expect(loginSteps(false)).toEqual(["Open the sign-in page of Claude. Sign in with the account you want here, and approve.", "The page shows a code. Copy it.", "Paste the code here."]);
  });
});

describe("the done card", () => {
  it("oneDoneLine: the e-mail and the organisation; no fields: Claude Code does not say which account", () => {
    expect(oneDoneLine({ email: "ada@example.com", org: "Acme" })).toBe("Signed in as ada@example.com · Acme");
    expect(oneDoneLine({ email: "ada@example.com", org: null })).toBe("Signed in as ada@example.com");
    expect(oneDoneLine({ email: "ada@example.com" })).toBe("Signed in as ada@example.com");
    expect(oneDoneLine({ email: null, org: null })).toBe("Signed in. Claude Code does not say which account.");
    // An organisation with no e-mail names no account.
    expect(oneDoneLine({ email: null, org: "Acme" })).toBe("Signed in. Claude Code does not say which account.");
  });

  it("one sign-in: the done line and Not my account, with no Log in again and no words of it", () => {
    const d = doneCard({ email: "ada@example.com", plan: null, org: "Acme", one: true });
    expect(d).toEqual({ line: "Signed in as ada@example.com · Acme", quiet: null, press: "Not my account" });
    expect(JSON.stringify(d)).not.toMatch(/Log in again/);
  });

  it("no one sign-in: today's done card", () => {
    expect(doneCard({ email: "ada@example.com", plan: "Max" })).toEqual({
      line: "Signed in as ada@example.com. Plan: Max.",
      quiet: "Not the right account? Press Sign in again, and sign in with the other account on the page of Claude.",
      press: "Sign in again",
    });
  });
});

describe("the sign-out confirm of the one sign-in", () => {
  it("the date: day, short month, year, in UTC, with no leading zero", () => {
    expect(oneDate(ENDS)).toBe("28 Nov 2027");
    expect(oneDate(Date.UTC(2027, 0, 5, 23, 59))).toBe("5 Jan 2027");
    expect(oneDate(Date.UTC(2027, 4, 1, 0, 0))).toBe("1 May 2027");
  });

  it("says what the sign-out does and the date the token works until (mintedAt + 365 days)", () => {
    expect(signOutWords(ENDS)).toBe("Signs out on this server only. The token works until 28 Nov 2027.");
  });

  it("with no date (no record): the first two sentences only", () => {
    expect(signOutWords(null)).toBe("Signs out on this server only. The token still works.");
  });
});

describe("the wait card of the fleet master, a lead and the Coordinator", () => {
  it("{Who} starts by itself after your Claude sign-in.", () => {
    expect(waitCardLine("Your lead")).toBe("Your lead starts by itself after your Claude sign-in.");
    expect(waitCardLine("The fleet master")).toBe("The fleet master starts by itself after your Claude sign-in.");
    expect(waitCardLine("The Coordinator")).toBe("The Coordinator starts by itself after your Claude sign-in.");
  });
});

describe("the mode of the page", () => {
  it("no oneSignIn key: off (today's page); available: the offer; active: the one row", () => {
    expect(oneMode(undefined)).toBe("off");
    expect(oneMode(null)).toBe("off");
    expect(oneMode({ available: true, active: false, endsAt: null })).toBe("offer");
    expect(oneMode({ available: true, active: true, endsAt: ENDS })).toBe("active");
  });
});

describe("the row of the one sign-in in Settings, AI accounts", () => {
  it("its name is the label, never the e-mail; the e-mail is in its quiet line", () => {
    expect(rowName(ONE())).toBe("Your lead and your helpers");
    expect(rowMeta(ONE({ agents: 2 }), NOW)).toBe("ada@example.com · 2 agents");
    expect(rowMeta(ONE({ email: null }), NOW)).toBe("");
  });

  it("the one state badge of a row", () => {
    expect(rowState({ loggedIn: true, signedOut: false })).toBe("Signed in");
    expect(rowState({ loggedIn: false, signedOut: true })).toBe("Signed out");
    expect(rowState({ loggedIn: false, signedOut: false })).toBe("Not signed in");
    expect(rowState({ loggedIn: true, use: { session: 100, week: 20, atLimit: true, until: null } })).toBe("At its limit");
  });

  it("a row at its limit: the badge says so, the quiet line keeps the time and the agents", () => {
    const until = new Date(2026, 11, 9, 19, 38).getTime();
    const a = acct("login-2", { agents: 1, use: { session: 100, week: 17, atLimit: true, until } });
    expect(rowState(a)).toBe("At its limit");
    expect(rowMeta(a, new Date(2026, 11, 9, 15, 0).getTime())).toBe("until 19:38 · 1 agent");
    expect(rowMeta({ ...a, use: { ...a.use!, until: null } }, until)).toBe("1 agent");
  });

  it("another row: today's name and quiet line", () => {
    const a = acct("login-2", { agents: 1, use: { session: 40, week: 10, atLimit: false, until: null } });
    expect(rowName(a)).toBe("login-2@example.com");
    expect(rowMeta(a, NOW)).toBe("5-hour window 40% · week 10% · 1 agent");
  });

  it("the one row: no default tag, no Make default, no Log in again, no Remove; Log in when signed out; Sign out", () => {
    expect(loginRowParts(ONE(), "default")).toEqual({ defaultTag: false, makeDefault: false, logIn: null, remove: false, signOut: true });
    expect(loginRowParts(ONE({ loggedIn: false }), "default")).toEqual({ defaultTag: false, makeDefault: false, logIn: "Sign in", remove: false, signOut: false });
  });

  it("the other rows: today's parts", () => {
    expect(loginRowParts(acct("default"), "default")).toEqual({ defaultTag: true, makeDefault: false, logIn: "Sign in again", remove: false, signOut: true });
    expect(loginRowParts(acct("login-2"), "default")).toEqual({ defaultTag: false, makeDefault: true, logIn: "Sign in again", remove: false, signOut: true });
    expect(loginRowParts(acct("login-2", { loggedIn: false }), "default")).toEqual({ defaultTag: false, makeDefault: false, logIn: "Sign in", remove: true, signOut: false });
    expect(loginRowParts(acct("persistent", { persistent: true }), "default")).toEqual({ defaultTag: false, makeDefault: false, logIn: "Sign in again", remove: false, signOut: true });
    expect(loginRowParts(acct("persistent", { persistent: true, loggedIn: false }), "default")).toEqual({ defaultTag: false, makeDefault: false, logIn: "Sign in", remove: false, signOut: false });
  });
});

describe("the card takes the state of the one sign-in for each account (R23)", () => {
  it("a view with one: true is this card's, whichever account started it", () => {
    const v: ClaudeLoginView = { state: "waiting", account: "persistent", url: "https://claude.ai/x", leftMs: 60_000, one: true };
    expect(cardView(v, "default")).toBe(v);
    expect(cardView(v, "persistent")).toBe(v);
    expect(cardView({ state: "done", account: "login-2", email: null, plan: null, one: true }, "default").state).toBe("done");
  });

  it("no one: today's filter by account; idle stays idle", () => {
    const v: ClaudeLoginView = { state: "waiting", account: "login-2", url: "https://claude.ai/x", leftMs: 60_000 };
    expect(cardView(v, "login-2")).toBe(v);
    expect(cardView(v, "default")).toEqual({ state: "idle" });
    expect(cardView({ state: "failed", account: "login-2", reason: "expired" }, "default")).toEqual({ state: "idle" });
    expect(cardView({ state: "idle" }, "default")).toEqual({ state: "idle" });
  });
});

describe("no Move to the one row (R24)", () => {
  it("with a one row: no other login, also for an agent on an old extra login", () => {
    expect(hasOneSignIn([ONE()])).toBe(true);
    expect(otherLogins([ONE()], "login-2")).toBe(0);
    expect(otherLogins([ONE()], "default")).toBe(0);
  });

  it("no one row: the count of the other logins that are logged in, as today", () => {
    const rows = [acct("default"), acct("login-2"), acct("login-3", { loggedIn: false })];
    expect(hasOneSignIn(rows)).toBe(false);
    expect(otherLogins(rows, "default")).toBe(1);
    expect(otherLogins(rows, "login-3")).toBe(2);
  });
});

describe("the press of a failed sign-in", () => {
  it("Try again where the text says Try again; else New link, as today", () => {
    expect(failedPress("not-read", true)).toBe("Try again");
    expect(failedPress("not-saved", true)).toBe("Try again");
    expect(failedPress("helpers-not-saved", true)).toBe("Try again");
    expect(failedPress("expired", true)).toBe("New link");
    expect(failedPress("wrong-code", true)).toBe("New link");
    expect(failedPress("not-saved", false)).toBe("New link");
    expect(failedPress("failed", false)).toBe("New link");
  });
});

describe("the text of the sign-out confirm", () => {
  it("the one row: the words of the one sign-in with the date", () => {
    expect(confirmNote(ONE({ agents: 2 }), { n: 2, mode: "stop" }, undefined, ENDS)).toBe(signOutWords(ENDS));
  });

  it("another row: today's text", () => {
    expect(confirmNote(acct("login-2"), { n: 0, mode: "none" }, undefined, ENDS)).toBe("Your server forgets this account until you sign in again.");
  });
});
