// server/agents/claudehold.ts — the hold of a Claude agent with no sign-in (one sign-in mode,
// piece S). While the one sign-in is active, a Claude launch that finds no token for its account
// ends with exit 78 (loginwords.mjs NO_SIGN_IN_EXIT). That is a hold: the agent waits for the
// sign-in, it is never an error (exit.ts). This file keeps the token status of each account for a
// short time, names the account of an agent and starts a held persistent agent's wait.
//
// No runtime import of onesignin.ts or terminal.ts: exit.ts imports this file, and those two load
// node-pty.
import type { TokenAccount } from "./onesignin.js";
import type { AgentRecord } from "./store.js";
import type { ChiefWait } from "../chief/chiefwait.js";
import { runsAsChief } from "../chief/chiefaccount.js";

// How long an answer of the status reader is kept: a known "set" or "none" 60 s, no answer 5 s.
export const STATUS_KEEP_MS = 60_000;
export const UNKNOWN_KEEP_MS = 5_000;

type Kept = { v: boolean | null; at: number };

export class ClaudeHold {
  private kept = new Map<TokenAccount, Kept>();
  private reads = new Map<TokenAccount, Promise<boolean | null>>();
  // forget() adds one: a read that started before it is not kept.
  private gen = 0;

  // status: true = a token is set, false = none, null = no answer (a failed read counts as null).
  constructor(private d: { status: (a: TokenAccount) => Promise<boolean | null>; now?: () => number }) {}

  // A token is known to be set for the account.
  async tokenSet(a: TokenAccount): Promise<boolean> {
    return (await this.read(a)) === true;
  }

  // The account is known to have no token. No answer is neither this nor tokenSet.
  async signedOut(a: TokenAccount): Promise<boolean> {
    return (await this.read(a)) === false;
  }

  // Drop what is kept (a sign-in or a sign-out just changed it).
  forget(): void {
    this.gen++;
    this.kept.clear();
    this.reads.clear();
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private read(a: TokenAccount): Promise<boolean | null> {
    const k = this.kept.get(a);
    if (k && this.now() - k.at < (k.v === null ? UNKNOWN_KEEP_MS : STATUS_KEEP_MS)) return Promise.resolve(k.v);
    const pending = this.reads.get(a);
    if (pending) return pending;
    const gen = this.gen;
    const run = (async (): Promise<boolean | null> => {
      let v: boolean | null;
      try {
        const r = await this.d.status(a);
        v = r === true || r === false ? r : null;
      } catch {
        v = null;
      }
      if (gen === this.gen) {
        this.kept.set(a, { v, at: this.now() });
        this.reads.delete(a);
      }
      return v;
    })();
    this.reads.set(a, run);
    return run;
  }
}

// The account whose token a Claude agent's launch reads: the second account for a persistent id
// that runs as it, else the workers' account.
export const accountOfAgent = (id: string): TokenAccount => (runsAsChief(id) ? "chief" : "agent");

// The onHold of exit.ts (ruling R2): the status is dropped (the next read sees the sign-in), and a
// persistent agent of the second account waits in ChiefWait, which starts it after the sign-in. A
// worker needs nothing more: its record waits (waitsLogin). A closed or removed agent, or one with
// no record, is not started. Never throws, and leaves no rejection unhandled.
//
// Ruling R7: when the status says the token is there again, the agent starts once (`start`). A
// second hold of the same id within STATUS_KEEP_MS after that start does not start it again (the
// token file is there, but its launch still finds none): it waits in ChiefWait (hold), with no
// status read, until the next sign-in. So no fast start loop.
export function holdStarter(d: {
  hold: Pick<ClaudeHold, "forget">;
  chiefWait: Pick<ChiefWait, "mayStart" | "hold">;
  get: (id: string) => Promise<AgentRecord | null>;
  start: (id: string) => Promise<unknown>;
  now?: () => number;
}): (id: string) => void {
  const warn = (id: string, what: string, e: unknown) =>
    console.warn(`[hold] ${id}: ${what}:`, e instanceof Error ? e.message : e);
  const now = d.now ?? Date.now;
  // The time of the last start after a hold, per id.
  const startedAt = new Map<string, number>();
  return (id) => {
    try { d.hold.forget(); } catch (e) { warn(id, "the status could not be dropped", e); }
    void (async () => {
      if (!runsAsChief(id)) return;
      const rec = await d.get(id);
      if (!rec || rec.closedAt != null || rec.removedAt !== undefined) return;
      const t = startedAt.get(id);
      if (t !== undefined && now() - t < STATUS_KEEP_MS) {
        d.chiefWait.hold(id);
        return;
      }
      // Before the await: a second hold of this id meanwhile sees this start (never two starts).
      // No start after all: the time before it is back.
      startedAt.set(id, now());
      let may = false;
      try { may = await d.chiefWait.mayStart(id); } finally {
        if (!may) { if (t === undefined) startedAt.delete(id); else startedAt.set(id, t); }
      }
      if (!may) return;
      await d.start(id);
    })().catch((e) => warn(id, "the start after the sign-in failed", e));
  };
}

// The worker's side of the hold while the one sign-in is active (agents/api.ts, ruling R14): a new
// worker waits when the workers' account is KNOWN to have no token, and a waiting worker starts
// only on a KNOWN token. A read is capped at `ms` (agentlogin.ts HOLD_READ_MS): late or failed =
// not known, so neither.
export function workerSignIn(hold: Pick<ClaudeHold, "tokenSet" | "signedOut">, ms = 3_000): { signedOut: () => Promise<boolean>; signedIn: () => Promise<boolean> } {
  const capped = (read: () => Promise<boolean>) => (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((done) => { timer = setTimeout(() => done(false), ms); });
    const now = (async () => { try { return (await read()) === true; } catch { return false; } })();
    return Promise.race([now, late]).finally(() => clearTimeout(timer));
  };
  return { signedOut: capped(() => hold.signedOut("agent")), signedIn: capped(() => hold.tokenSet("agent")) };
}
