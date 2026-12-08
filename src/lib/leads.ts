// src/lib/leads.ts — Master pane: the area leads (GET /api/leads).
import { useEffect, useState, useSyncExternalStore } from "react";
import { chiefFetch } from "./chief";
import { avatarVariant } from "./leadAvatar";
import { actionError, type ActionResult } from "./settings";
import type { BgTask } from "./bgWork";

// `avatar`: the user's "Change avatar" pick for the area (0 or absent = the name's own creature).
export type LeadRow = {
  area: string; repos: string[]; leadId?: string | null; status?: string | null; reportAt?: number | null; avatar?: number;
  // True while the lead waits for the second sign-in (server/chief/chiefwait.ts).
  waits?: boolean;
  // That wait is for a Claude login that was signed out in Settings.
  waitsLogin?: boolean;
  // The model the lead runs on (its last start); absent when the console does not know it.
  model?: string;
  // The Claude login the lead runs under; absent = the default one.
  account?: string;
  // A lead with a role (server/chief/leads/roles.ts): it owns a job and has no repos.
  role?: { id: string; name: string };
  // The lead runs with no terminal; terminal: the user's choice of a terminal for it.
  host?: "headless";
  terminal?: true;
  // The item "Run with no terminal" of its pane, as the server decides it; why: what holds it.
  noTerminal?: { why?: string };
  // No terminal and its program ended with an error (twice: two ends in a row under 60 s from the start).
  stopped?: { twice: boolean } | null;
  // The background work of the lead (src/lib/bgWork.ts); absent = not known.
  bg?: BgTask[];
};

// The areas that have a lead, each with its avatar pick: what LeadAvatar and the Queue need to
// draw a lead the same way everywhere. Every read of GET /api/leads fills it (the sidebar, the
// Master pane and Settings read it anyway); null until the first read.
type Looks = ReadonlyMap<string, number>;
const NO_LOOKS: Looks = new Map();
let looks: Looks | null = null;
let asked = false;
const subs = new Set<() => void>();

function noteLeads(rows: LeadRow[]): void {
  const next = new Map(rows.filter((r) => r.leadId).map((r) => [r.area, avatarVariant(r.avatar)]));
  if (looks && next.size === looks.size && [...next].every(([a, v]) => looks?.get(a) === v)) return;
  looks = next;
  for (const f of subs) f();
}
const subscribe = (f: () => void): (() => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const leadLooks = (): Looks => looks ?? NO_LOOKS;
export function useLeadLooks(): Looks {
  return useSyncExternalStore(subscribe, leadLooks, () => NO_LOOKS);
}
// For a view that shows leads but does not read them itself (the Queue): one read, if none was made.
export function ensureLeadLooks(): void {
  if (looks !== null || asked) return;
  asked = true;
  void fetchLeadsState().catch(() => { asked = false; });
}

// May a lead run with no terminal on this server (the switch of the leads is on: the header of
// GET /api/leads, or a row says so)? null until the first read. When false, the lead pane mounts
// a lead's terminal at once; else it waits for the lead's row (useLiveLead.ts leadHeadless).
let noTerminal: boolean | null = null;
export const noTerminalLeads = (): boolean | null => noTerminal;

type FetchDeps = Parameters<typeof chiefFetch>[2];

// 404 (chief off or no leads route) is an empty list, not an error; `missing`
// tells a poller the route does not exist, so it can stop.
export async function fetchLeadsState(deps?: FetchDeps): Promise<{ rows: LeadRow[]; missing: boolean }> {
  const res = await chiefFetch("/api/leads", undefined, deps);
  if (res.status === 404) { noteLeads([]); noTerminal = false; return { rows: [], missing: true }; }
  if (!res.ok) throw new Error(`leads: ${res.status}`);
  const rows = (await res.json()) as LeadRow[];
  noteLeads(rows);
  noTerminal = res.headers.get("x-leads-no-terminal") === "1" || rows.some((r) => r.host === "headless");
  return { rows, missing: false };
}

// The leads that an idea or a ticket of the Backlog can go to (Give to a lead): each area with a
// lead, in the list order, by its area: the name of the lead in the sidebar and on every other screen.
// Two leads can have one role, so the role's name is not a label.
export type LeadChoice = { area: string; label: string };
export const leadChoices = (rows: LeadRow[]): LeadChoice[] =>
  rows.filter((r) => r.leadId).map((r) => ({ area: r.area, label: r.area }));

export async function fetchLeads(deps?: FetchDeps): Promise<LeadRow[]> {
  return (await fetchLeadsState(deps)).rows;
}

// "3m ago" / "no report" for the last report time (epoch ms).
export function reportAge(at: number | null | undefined, now = Date.now()): string {
  if (!at) return "no report";
  const s = Math.max(0, Math.round((now - at) / 1000));
  return `${s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`} ago`;
}

// A lead in the Removed group (GET /api/removed-leads). deleteAt: when the console deletes it.
// folderLeft: the records are gone but the folder stays until the next server image.
export type RemovedLeadRow = {
  area: string; repos: string[]; avatar?: number; role?: { id: string; name: string };
  removedAt: number; deleteAt: number; deleteFailed: boolean; folderLeft: boolean;
};

export async function fetchRemovedLeads(deps?: FetchDeps): Promise<RemovedLeadRow[]> {
  const res = await chiefFetch("/api/removed-leads", undefined, deps);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`removed leads: ${res.status}`);
  return (await res.json()) as RemovedLeadRow[];
}

// What a removal would do: the idle workers that close, the open Queue items, and the refusal
// line (null: the removal is allowed). GET /api/leads/:area/removal (USER only).
export type RemovalInfo = { idle: number; running: number; openItems: number; refusal: string | null };

export async function fetchRemoval(area: string, deps?: FetchDeps): Promise<RemovalInfo> {
  const res = await chiefFetch(`/api/leads/${encodeURIComponent(area)}/removal`, undefined, deps);
  if (!res.ok) throw new Error(`removal: ${res.status}`);
  return (await res.json()) as RemovalInfo;
}

// `refused`: the server said no (409); `error` is then its refusal line. `left` (remove only): the
// workers that did not close with the lead.
export type LeadActionResult = (Extract<ActionResult, { ok: true }> & { left?: string[] }) | (Extract<ActionResult, { ok: false }> & { refused?: boolean });

async function okBody(res: Response): Promise<LeadActionResult> {
  const body: unknown = await res.json().catch(() => null);
  const left = body && typeof body === "object" ? (body as { left?: unknown }).left : undefined;
  const ids = Array.isArray(left) ? left.filter((x): x is string => typeof x === "string") : [];
  return ids.length > 0 ? { ok: true, left: ids } : { ok: true };
}

async function leadAction(area: string, verb: "remove" | "restore", action: string, deps?: FetchDeps): Promise<LeadActionResult> {
  try {
    const res = await chiefFetch(`/api/leads/${encodeURIComponent(area)}/${verb}`, { method: "POST" }, deps);
    if (res.ok) return okBody(res);
    const error = await actionError(res, action);
    return res.status === 409 ? { ok: false, error, refused: true } : { ok: false, error };
  } catch {
    return { ok: false, error: "The console did not answer" };
  }
}

// POST /api/leads/:area/remove (USER only). A 409 carries the refusal line.
export const removeLead = (area: string, deps?: FetchDeps): Promise<LeadActionResult> => leadAction(area, "remove", "Removing a lead", deps);
// POST /api/leads/:area/restore (USER only): "Bring back".
export const restoreLead = (area: string, deps?: FetchDeps): Promise<LeadActionResult> => leadAction(area, "restore", "Bringing back a lead", deps);

// True when the leads feature is on: the leads room is open and GET /api/leads is not 404. Only a 404 turns it off.
// Until the first read answers, it is false, so a press on "+" opens the agent form at once.
export function useLeadsOn(roomOpen: boolean): boolean {
  const [off, setOff] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void fetchLeadsState().then(({ missing }) => { if (live) setOff(missing); }, () => { if (live) setOff(false); });
    return () => { live = false; };
  }, []);
  return roomOpen && off === false;
}
