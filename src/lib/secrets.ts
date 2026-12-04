// src/lib/secrets.ts — the page's side of the secrets (Settings, "Secrets"): the four calls of
// server/secrets/api.ts and the words of a row. The list never holds a value; a value goes to the
// server one time, in the body of an add or a replace, and no answer or error text holds it.
import { chiefFetch } from "./chief";
import { actionError, type ActionResult, type Read } from "./settings";
import { fmtClock, fmtDay } from "./thread";
// Types only from the server module (no node import reaches the browser).
import type { SecretInfo } from "../../server/secrets/store";

// One row of GET /api/secrets: the name, the note, the dates and who used it last, in words.
export type SecretRow = SecretInfo & { usedByLabel: string | null };

const NO_ANSWER = "The console did not answer";
const MIN = 60_000;
const HOUR = 60 * MIN;

// The list, or off (404: this console has no such routes), or the error.
export async function fetchSecrets(): Promise<Read<SecretRow>> {
  try {
    const res = await chiefFetch("/api/secrets");
    if (res.status === 404) return { off: true };
    if (!res.ok) return { error: await actionError(res, "Reading the secrets") };
    const body = (await res.json()) as { secrets?: SecretRow[] };
    return { rows: Array.isArray(body.secrets) ? body.secrets : [] };
  } catch {
    return { error: NO_ANSWER.toLowerCase() };
  }
}

async function send(url: string, method: "POST" | "PUT" | "DELETE", body: unknown, action: string): Promise<ActionResult> {
  try {
    const init: RequestInit = body === undefined
      ? { method }
      : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await chiefFetch(url, init);
    return res.ok ? { ok: true } : { ok: false, error: await actionError(res, action) };
  } catch {
    // Never the error's own text: it could quote the request.
    return { ok: false, error: NO_ANSWER };
  }
}

const at = (name: string): string => `/api/secrets/${encodeURIComponent(name)}`;

export const addSecret = (s: { name: string; value: string; note: string }): Promise<ActionResult> =>
  send("/api/secrets", "POST", { name: s.name, value: s.value, note: s.note }, "Adding a secret");

// A new value, a new note, or both (a part that is not given stays as it is).
export const replaceSecret = (name: string, p: { value?: string; note?: string }): Promise<ActionResult> =>
  send(at(name), "PUT", { ...(p.value !== undefined ? { value: p.value } : {}), ...(p.note !== undefined ? { note: p.note } : {}) }, "Replacing a secret");

export const deleteSecret = (name: string): Promise<ActionResult> => send(at(name), "DELETE", undefined, "Deleting a secret");

const byWho = (label: string | null): string => (label && label.trim() ? ` by ${label.trim()}` : "");

const sameDay = (a: number, b: number): boolean => {
  const x = new Date(a), y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
};

// The last use, at the right of a row: "Not used", "Used now by X", "Used 12 min ago by X",
// "Used 2 h ago by X", "Used today 09:12 by X", "Used 28 Nov by X". No label: no "by X".
export function usedText(usedAt: number | null, usedByLabel: string | null, now: number): string {
  if (usedAt === null) return "Not used";
  const ago = Math.max(0, now - usedAt);
  const by = byWho(usedByLabel);
  if (ago < MIN) return `Used now${by}`;
  if (ago < HOUR) return `Used ${Math.floor(ago / MIN)} min ago${by}`;
  if (ago < 6 * HOUR) return `Used ${Math.floor(ago / HOUR)} h ago${by}`;
  if (sameDay(usedAt, now)) return `Used today ${fmtClock(usedAt)}${by}`;
  return `Used ${fmtDay(usedAt)}${by}`;
}

// The last change, the row's hover text: "Changed 28 Nov 09:12 by phone". A device is named by
// its label; another author as it is.
export function changedText(changedAt: number, changedBy: string): string {
  const who = changedBy.startsWith("device:") ? changedBy.slice("device:".length) : changedBy;
  return `Changed ${fmtDay(changedAt)} ${fmtClock(changedAt)}${byWho(who)}`;
}

// The Delete button of a row, in two presses. `text` is on the button; `label` names the secret
// for a screen reader, and after the first press it says what the second press does.
export function deleteWords(name: string, asking: boolean): { text: string; label: string } {
  return asking ? { text: `Delete ${name}`, label: `Confirm delete ${name}` } : { text: "Delete", label: `Delete ${name}` };
}

// What the Name field keeps of what the person types: capitals, digits and _.
export const cleanName = (typed: string): string => typed.toUpperCase().replace(/[^A-Z0-9_]/g, "");

// Whether the buttons work, and whether the section says "Pair a device to add secrets". The page
// head says "Read only: pair this device…" when the console has the routes (it has the chief of
// staff: the read gave rows or an error) and this browser has no token: then the section says
// nothing more. `token`: a token is stored; `refused`: the server refused it (pair-required).
export function writeState(read: Read<SecretRow>, token: boolean, refused: boolean): { canWrite: boolean; pairLine: boolean } {
  if (read === null) return { canWrite: false, pairLine: false };
  if ("off" in read) return { canWrite: false, pairLine: true };
  const paired = token && !refused;
  return { canWrite: paired && "rows" in read, pairLine: token && refused };
}
