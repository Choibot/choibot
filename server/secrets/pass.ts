// server/secrets/pass.ts — the run pass: a short-lived token for ONE run of a recurring task or of a
// widget's script, so that the run can use a secret by its name (POST /api/secrets/use) with no
// agent token of its own.
//
// In memory only: a restart of the console ends every pass (a run that started before it then
// gets 403 for its next ask, and no new pass). Only the sha256 of each pass is kept, with its owner and its end time. The check of a
// pass compares it with EVERY live pass, each with timingSafeEqual, and never stops early, so the
// time of the check does not say which pass, or how much of one, was right.
//
// The owner says who uses the secret (the audit's `by`):
//   "task:<job>"                  one run of the recurring task <job> (bin/lib/cronspec.ts NAME_RE);
//   "widget:<agentId>/<widgetId>" one run of the script of a widget of an agent.
//
// Limits on the live passes: PASS_LIMITS.max for EACH kind (the tasks' and the widgets'), so the
// widgets of the agents never stop a recurring task; and WIDGET_PASSES_PER_AGENT for the widgets of
// one agent, so one agent never stops the widgets of the others. The dead passes go before each count.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NAME_RE as JOB_NAME_RE } from "../../bin/lib/cronspec.js";
import { isAgentId } from "../ids.js";
import { isWidgetId } from "../widgets/paths.js";

export const PASS_LIMITS = { maxMs: 721 * 60_000, max: 200 } as const; // the longest job limit is 720 min
export const WIDGET_PASSES_PER_AGENT = 20;

// A pass as the routes take it: 32 random bytes, base64url.
export const PASS_RE = /^[A-Za-z0-9_-]{43}$/;

// A limit of the live passes is full (above): the caller waits for one to end.
export class RunPassFull extends Error {
  constructor() {
    super("too many live run passes");
    this.name = "RunPassFull";
  }
}

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

export type PassOwner = { kind: "task"; job: string } | { kind: "widget"; agentId: string; widgetId: string };

// The one parse of an owner (above): its parts, or null for anything else.
export function parsePassOwner(owner: unknown): PassOwner | null {
  if (typeof owner !== "string") return null;
  if (owner.startsWith("task:")) {
    const job = owner.slice("task:".length);
    return JOB_NAME_RE.test(job) ? { kind: "task", job } : null;
  }
  if (!owner.startsWith("widget:")) return null;
  const rest = owner.slice("widget:".length);
  const cut = rest.indexOf("/");
  if (cut <= 0) return null;
  const agentId = rest.slice(0, cut);
  const widgetId = rest.slice(cut + 1);
  return isAgentId(agentId) && isWidgetId(widgetId) ? { kind: "widget", agentId, widgetId } : null;
}


type Entry = { hash: Buffer; owner: string; of: PassOwner; until: number };

export class RunPassStore {
  private readonly now: () => number;
  private entries: Entry[] = [];

  constructor(d: { now?: () => number } = {}) {
    this.now = d.now ?? Date.now;
  }

  /** A new pass for `owner`, alive for `ttlMs` (at most PASS_LIMITS.maxMs). Throws RunPassFull when a limit is full. */
  make(owner: string, ttlMs: number): string {
    const of = parsePassOwner(owner);
    if (of === null) throw new Error("not an owner of a run pass");
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("not a time for a run pass");
    this.sweep();
    const sameKind = this.entries.filter((e) => e.of.kind === of.kind);
    if (sameKind.length >= PASS_LIMITS.max) throw new RunPassFull();
    if (of.kind === "widget" && sameKind.filter((e) => e.of.kind === "widget" && e.of.agentId === of.agentId).length >= WIDGET_PASSES_PER_AGENT) {
      throw new RunPassFull();
    }
    const pass = randomBytes(32).toString("base64url");
    this.entries.push({ hash: sha256(pass), owner, of, until: this.now() + Math.min(ttlMs, PASS_LIMITS.maxMs) });
    return pass;
  }

  /** Ends a pass. False when it is unknown, dead or ended before. */
  end(pass: string): boolean {
    const i = this.find(pass);
    if (i < 0) return false;
    this.entries.splice(i, 1);
    return true;
  }

  /** The owner of a live pass; null when the pass is unknown, dead or ended. */
  ownerOf(pass: string): string | null {
    const i = this.find(pass);
    return i < 0 ? null : this.entries[i].owner;
  }

  private sweep(): void {
    const t = this.now();
    this.entries = this.entries.filter((e) => e.until > t);
  }

  // The index of the live pass, or -1. Every live entry is compared (no early stop).
  private find(pass: string): number {
    if (typeof pass !== "string" || !PASS_RE.test(pass)) return -1;
    this.sweep();
    const want = sha256(pass);
    let found = -1;
    for (let i = 0; i < this.entries.length; i++) {
      if (timingSafeEqual(this.entries[i].hash, want) && found < 0) found = i;
    }
    return found;
  }
}
