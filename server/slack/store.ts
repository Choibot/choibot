// server/slack/store.ts — slack.json, next to the chief's other data (the Telegram link's place):
// the link to Slack (the tokens, the workspace), the switch, the read mark, and each to-do that
// the console took. A file of the console's own account: mode 0600 in a 0700 folder
// (chief/files.ts atomicWrite), never in .env, never in process.env, so no agent gets it.
//
// Only this module and the Slack calls read the tokens. Every view of it (the status API, a log
// line, an error line, the fleet master's line, a ticket) is built from the other fields.
import { rm } from "node:fs/promises";
import { atomicWrite, onChain, readJson } from "../chief/files.js";

export type SlackLink = {
  team: { id: string; name: string };
  userId: string;
  access: string;
  // Only when the app has token rotation on: the refresh token and the end of the access token.
  refresh?: string;
  expiresAt?: number;
  linkedAt: number;
  // The app of the link: ChoiBot's, or the person's own (its Client ID; a public value).
  clientId?: string;
};

// A to-do's way: new (taken from Slack) → delivering (the line is on its way to the fleet master)
// → delivered (the fleet master has it) → ticket (its Queue ticket exists) → then the person's
// answer: kept (Close: it stays open in Slack), completing (mark it done in Slack) → done, or
// gone (Slack does not know it any more), closed (the ticket closed with no answer of the person).
export type TodoState = "new" | "delivering" | "delivered" | "ticket" | "kept" | "completing" | "done" | "gone" | "closed";
export type SlackTodo = {
  ref: string;       // sk_xxxxxx: the name of the to-do for the fleet master and the queue
  id: string;        // Slack's own id (opaque)
  team: string;      // the workspace it came from
  title: string;     // the Slack text, cut and cleaned (quote.ts)
  permalink?: string;
  due?: number;      // Unix seconds
  created: number;   // Unix seconds (Slack's date_created)
  takenAt: number;
  state: TodoState;
  sends: number;     // lines sent to the fleet master
  sentAt?: number;
  ticket?: string;   // the Queue item; "" while the ticket is being made
  tries?: number;    // calls to mark it done
  nextAt?: number;   // no new try before this time
};

// What is wrong now, as one line of the Add-on. `kind` picks the words (lines.ts).
export type SlackProblem =
  | { kind: "lost"; at: number }
  | { kind: "off"; at: number }
  | { kind: "slow"; at: number; until: number }
  | { kind: "other"; at: number; error: string };

export type SlackData = {
  v: 1;
  link?: SlackLink;
  on: boolean;
  // The read mark (Unix seconds): to-dos made at or after it are new. `seen`: the ids taken at or
  // after the mark, so a to-do of the mark's second is not taken twice.
  mark: number;
  seen: { id: string; at: number }[];
  todos: SlackTodo[];
  lastRead?: number;
  problem?: SlackProblem;
  // The person's own Slack app (manifest.ts): its Client ID, a public value. Absent: ChoiBot's app.
  app?: { clientId: string; at: number };
};

export const emptySlack = (): SlackData => ({ v: 1, on: false, mark: 0, seen: [], todos: [] });

// The to-dos that are finished stay 30 days (a late answer of a ticket finds its to-do), at most 300.
const KEEP_MS = 30 * 24 * 3600_000;
const KEEP_MAX = 300;
const SEEN_MAX = 5000;
const FINISHED = new Set<TodoState>(["kept", "done", "gone", "closed"]);

export class SlackStore {
  constructor(readonly path: string) {}

  async read(): Promise<SlackData> {
    const d = await readJson<Partial<SlackData>>(this.path);
    if (!d || d.v !== 1) return emptySlack();
    return { ...emptySlack(), ...d, seen: Array.isArray(d.seen) ? d.seen : [], todos: Array.isArray(d.todos) ? d.todos : [] } as SlackData;
  }

  // One change at a time: read, change, write (atomic, 0600). `fn` returns what the caller needs.
  update<T>(fn: (d: SlackData) => T | Promise<T>, now = Date.now()): Promise<T> {
    return onChain(`slack:${this.path}`, async () => {
      const d = await this.read();
      const r = await fn(d);
      prune(d, now);
      await atomicWrite(this.path, JSON.stringify(d, null, 2));
      return r;
    });
  }

  // Disconnect: the file goes, with the tokens in it.
  remove(): Promise<void> {
    return onChain(`slack:${this.path}`, () => rm(this.path, { force: true }));
  }
}

function prune(d: SlackData, now: number): void {
  // A read of many pages keeps its mark until its end (runner.ts): the seen ids must hold all of it.
  d.seen = d.seen.filter((s) => s.at >= d.mark).slice(-SEEN_MAX);
  const old = d.todos.filter((t) => FINISHED.has(t.state) && now - t.takenAt > KEEP_MS);
  if (old.length) d.todos = d.todos.filter((t) => !old.includes(t));
  if (d.todos.length > KEEP_MAX) {
    const finished = d.todos.filter((t) => FINISHED.has(t.state));
    const drop = new Set(finished.slice(0, d.todos.length - KEEP_MAX));
    d.todos = d.todos.filter((t) => !drop.has(t));
  }
}

// A second wall for any text that leaves this module: a Slack token or an OAuth code never shows.
export function scrub(text: string): string {
  return text
    .replace(/xox[a-z]-[A-Za-z0-9-]+/gi, "xox…")
    .replace(/\b(code|code_verifier|refresh_token|access_token|token)=[^&\s]+/gi, "$1=…");
}
