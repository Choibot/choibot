// server/agents/onesignin-api.ts — the one Claude sign-in (piece S) as the login routes of api.ts
// use it: the mint (claudemint.ts) with its record and its release, the one row of the list of
// logins, and its sign-out (the token of both accounts is cleared through the helper).
//
// The e-mail of the last mint is kept in memory only, for the user's own page: it is never in a
// log line, an event, the record or an answer to an agent.
import { ClaudeMint, type ClaudeMintDeps } from "./claudemint.js";
import type { ClaudeHold } from "./claudehold.js";
import type { LogoutRun } from "./claudelogout.js";
import { DEFAULT_ACCOUNT } from "./accounts.js";
import { oneSignInMode, readMintRecord, refreshOneSignIn, writeMintRecord, type MintRecord } from "./onesignin.js";

export const ONE_REFUSAL = "This server has one Claude sign-in for your lead and your helpers.";
export const ONE_BUSY = "A sign-in is already open.";
// The boot could not check the one sign-in (R30): every sign-in start is refused until a boot checks it.
export const ONE_NOT_CHECKED = "Could not check the sign-in. Restart the console, then try again.";
// One short failure of the check at a mint start: the mode stays, and the next start checks again.
export const ONE_CHECK_FAILED = "Could not check the sign-in. Try again.";
// A mint start while the sign-out of the one row runs: that sign-out would clear its new tokens.
export const ONE_SIGNING_OUT = "A sign-out runs. Try again when it ends.";
export const ONE_LABEL = "Your lead and your helpers";
// The token of `claude setup-token` lasts one year (the date on the page is this, not a read).
export const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export type OneSignInDeps = {
  // The record of the last mint (onesignin.ts mintRecordFile).
  file: string;
  // The mint without its ends: the API gives them (the record, then what waited starts) and the
  // clear of a token that Claude refused.
  mint: Omit<ClaudeMintDeps, "onDone" | "onPartial" | "clearTokens">;
  // `claude-token clear` on both accounts through the helper. True = no token is left there.
  clear: () => Promise<{ chief: boolean; agent: boolean }>;
  hold: Pick<ClaudeHold, "tokenSet" | "forget">;
  // The gate again, before each new mint (R28): "ok" = still available; "gone" = a DEFINITE no,
  // the mode is off now (the wiring set it off, with one line) and the route takes today's login
  // flow; "unknown" = not known, the mode stays and the route answers 503.
  gate?: () => Promise<"ok" | "gone" | "unknown">;
};

export type OneRow = {
  id: string; label: string; email: string | null; loggedIn: boolean; isDefault: true; use: null; agents: number; one: true;
};

export type OneSignIn = {
  mint: ClaudeMint;
  row: (user: boolean, agents: number) => Promise<OneRow>;
  endsAt: () => Promise<number | null>;
  // A token is set on one of the accounts at least (the sign-out has something to clear).
  loggedIn: () => Promise<boolean>;
  signOut: () => Promise<LogoutRun>;
  forget: () => void;
};

// `release`: a mint has put the token on the accounts, so what waits for a sign-in starts.
export function oneSignIn(d: OneSignInDeps, release: () => void, log: (s: string) => void = console.warn): OneSignIn {
  let email: string | null = null;
  let pending: string | null = null;
  const ended = async (r: MintRecord, who: string | null): Promise<void> => {
    await writeMintRecord(d.file, r);
    await refreshOneSignIn(d.file, oneSignInMode().available);
    d.hold.forget();
    email = who;
    release();
  };
  // One line per account whose token is not cleared: the account name and a fixed text.
  const notCleared = (c: { chief: boolean; agent: boolean }): void => {
    for (const a of ["chief", "agent"] as const) if (!c[a]) log(`[accounts] the token of the ${a} account was not cleared`);
  };
  const mint = new ClaudeMint({
    ...d.mint,
    who: async () => {
      pending = null;
      const w = await d.mint.who();
      pending = typeof w?.email === "string" ? w.email : null;
      return w;
    },
    onDone: (r) => ended(r, pending),
    onPartial: (r) => ended(r, null),
    clearTokens: async () => {
      const cleared = await d.clear().catch(() => ({ chief: false, agent: false }));
      d.hold.forget();
      notCleared(cleared);
      if (!cleared.chief || !cleared.agent) throw new Error("a clear failed");
    },
  });
  const both = async (): Promise<[boolean, boolean]> => [await d.hold.tokenSet("chief"), await d.hold.tokenSet("agent")];
  return {
    mint,
    forget: () => d.hold.forget(),
    endsAt: async () => {
      const rec = await readMintRecord(d.file);
      return rec ? rec.mintedAt + ONE_YEAR_MS : null;
    },
    row: async (user, agents) => {
      const rec = await readMintRecord(d.file);
      const [chief, agent] = await both();
      const loggedIn = !!rec && rec.setOn.chief && rec.setOn.agent && chief && agent;
      return { id: DEFAULT_ACCOUNT, label: ONE_LABEL, email: user && loggedIn ? email : null, loggedIn, isDefault: true, use: null, agents, one: true };
    },
    loggedIn: async () => {
      d.hold.forget();
      const [chief, agent] = await both();
      return chief || agent;
    },
    signOut: async () => {
      const cleared = await d.clear().catch(() => ({ chief: false, agent: false }));
      notCleared(cleared);
      const rec = await readMintRecord(d.file);
      // The record stays (the mode stays active): the next sign-in is the mint again.
      if (rec) {
        await writeMintRecord(d.file, { ...rec, setOn: { chief: rec.setOn.chief && !cleared.chief, agent: rec.setOn.agent && !cleared.agent } })
          .catch(() => log("[accounts] the record of the one sign-in was not written after the sign-out"));
      }
      d.hold.forget();
      if (!cleared.chief || !cleared.agent) return { ok: false, why: "failed" };
      email = null;
      return { ok: true };
    },
  };
}
