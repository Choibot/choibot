// src/lib/secretAsk.ts — the page's side of a secret ticket (an agent asks the person for a secret,
// server/chief/queue/actions.ts saveSecret): the words of the ticket, the one POST of a save, and
// the link between the value field and the buttons and keys outside it.
// The value is only in the field (SecretAsk.tsx: a field that React does not control). It goes to
// the server one time, in the body of the POST, and no state, store, answer or error text holds it.
// The link below keeps only two facts per field: the field has text, and the name is in use.
"use client";
import { useSyncExternalStore } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { chiefFetch } from "./chief";
import { usedText, type SecretRow } from "./secrets";

export const secretAskLine = (agentTitle: string): { before: string; name: string; after: string } =>
  ({ before: "Agent ", name: agentTitle, after: " asks for a secret." });
export const SECRET_SHARE_LINE = "After the save, every agent of this console can use it.";
export const SECRET_PLACEHOLDER = "Paste the value here";
export const SAVE_SECRET_LABEL = "Save secret";
export const REPLACE_SECRET_LABEL = "Replace secret";

// The name is in use before the save: who used it last and when, in the words of Settings > Secrets.
export function inUseLine(row: Pick<SecretRow, "usedAt" | "usedByLabel">, now: number): string {
  return `This name is in use. ${usedText(row.usedAt, row.usedByLabel, now)}. Replace deletes its old value.`;
}

// ---- the save ----

export type SecretSave = { ok: true; item: QueueItem } | { ok: false; status: number; error: string; item?: QueueItem };
const NO_ANSWER = "The console did not answer";

// POST /api/queue/:id/secret. A refusal gives the server's own fixed text; a failed request gives
// a fixed text too (never the error's own text: it could quote the request).
export async function postSecret(id: string, value: string, replace: boolean, fetcher: typeof chiefFetch = chiefFetch): Promise<SecretSave> {
  try {
    const res = await fetcher(`/api/queue/${encodeURIComponent(id)}/secret`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(replace ? { value, replace: true } : { value }),
    });
    const b = (await res.json().catch(() => null)) as (Partial<QueueItem> & { error?: unknown; item?: QueueItem }) | null;
    if (res.ok && b && typeof b.id === "string") return { ok: true, item: b as QueueItem };
    return {
      ok: false, status: res.status, error: typeof b?.error === "string" ? b.error : `Saving the secret failed (HTTP ${res.status})`,
      ...(b?.item ? { item: b.item } : {}),
    };
  } catch {
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

// The save from the field: an empty field gets the focus; else its value goes to `onSave` one
// time, and the field is emptied when the server took it. A refusal keeps the text (the person can
// try again, or replace). Gives "empty", or the result of the save.
export type ValueField = { value: string; focus(): void };
export async function saveFromField(
  el: ValueField, replace: boolean, onSave: (value: string, replace: boolean) => Promise<SecretSave>,
): Promise<"empty" | SecretSave> {
  if (el.value === "") { el.focus(); return "empty"; }
  const r = await onSave(el.value, replace);
  if (r.ok) el.value = "";
  return r;
}

// ---- the value field and what is outside it ----

export type FieldFacts = { filled: boolean; inUse: boolean };
const NONE: FieldFacts = { filled: false, inUse: false };
// A field on screen: its press, its own two facts, and when the person typed in it last.
type Field = { press: () => void; facts: FieldFacts; typed: number };
const fields = new Map<string, Field[]>();
// The facts that the buttons show: those of the field that a press goes to (one object per change).
const shown = new Map<string, FieldFacts>();
const watchers = new Set<() => void>();
const watch = (f: () => void) => { watchers.add(f); return () => { watchers.delete(f); }; };
let typedSeq = 0;

// The field that a press goes to: of the fields with text, the one typed in last; with none, the
// one bound last. The same ticket can be on screen two times (a short overlap of two views):
// the press goes to the text, never to an empty field while another one holds text.
const target = (id: string): Field | undefined => {
  const list = fields.get(id) ?? [];
  let best: Field | undefined;
  for (const f of list) if (f.facts.filled && (!best || f.typed > best.typed)) best = f;
  return best ?? list.at(-1);
};
const update = (id: string): void => {
  const next = target(id)?.facts ?? NONE;
  const cur = shown.get(id) ?? NONE;
  if (!fields.has(id)) shown.delete(id);
  if (next.filled === cur.filled && next.inUse === cur.inUse) return;
  if (fields.has(id)) shown.set(id, { ...next });
  for (const f of watchers) f();
};

// The ticket's field is on screen: `press` is its Save (the field has text) or puts the focus in it
// (the field is empty). `set` gives the field's own facts; `end` ends the link (its facts go with it).
export type SecretFieldLink = { set(next: Partial<FieldFacts>): void; end(): void };
export function bindSecretField(id: string, press: () => void): SecretFieldLink {
  const me: Field = { press, facts: NONE, typed: 0 };
  fields.set(id, [...(fields.get(id) ?? []), me]);
  update(id);
  return {
    set(next) {
      if (next.filled) me.typed = ++typedSeq;
      me.facts = { ...me.facts, ...next };
      update(id);
    },
    end() {
      const rest = (fields.get(id) ?? []).filter((f) => f !== me);
      if (rest.length > 0) fields.set(id, rest);
      else fields.delete(id);
      update(id);
    },
  };
}

// The Save button outside the field (the Queue's foot) and the `s` key. False: no field on screen.
export function pressSecretSave(id: string): boolean {
  const f = target(id);
  if (!f) return false;
  f.press();
  return true;
}

export const secretFieldFacts = (id: string): FieldFacts => shown.get(id) ?? NONE;
export function useFieldFacts(id: string): FieldFacts {
  return useSyncExternalStore(watch, () => secretFieldFacts(id), () => NONE);
}
