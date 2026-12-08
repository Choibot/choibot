// src/lib/useIdeas.ts — the ideas of the user in the Queue's Backlog (server/chief/backlog): one read
// of GET /api/backlog/ideas when enabled (a paired device), a read again on each `backlog` event and
// on each stream (re)open, and the four writes. No write is optimistic: an idea changes or leaves the
// list only when the server took the write. A failed write gives the words to show, and the caller
// keeps what the user typed. Idea text is the user's own; callers render it as plain text.
"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Idea } from "../../server/chief/backlog/ideas"; // type-only: ideas.ts reads and writes files
import { chiefFetch } from "./chief";
import { backlogWrite } from "./queue";
import { useEvents } from "./useEvents";
import { NOT_SAVED, readGate } from "./work";

export type { Idea };
// The server's limit (server/chief/backlog/ideas.ts IDEA_MAX: one work title); a test keeps the two the same.
export const IDEA_MAX = 120;

type Deps = Parameters<typeof chiefFetch>[2];
export type IdeaDone = { ok: true } | { ok: false; text: string };
export type IdeaSaved = { ok: true; idea: Idea } | { ok: false; text: string };

// The newest first, as the server lists them. A changed idea keeps its place (its first time).
export const withIdea = (list: Idea[], idea: Idea): Idea[] =>
  [...list.filter((x) => x.id !== idea.id), idea].sort((a, b) => b.at - a.at);
export const withoutIdea = (list: Idea[], id: string): Idea[] => list.filter((x) => x.id !== id);

const route = (id?: string, more = ""): string => `/api/backlog/ideas${id ? `/${encodeURIComponent(id)}` : ""}${more}`;

// 404: no backlog route (an older server, chief off): no idea. Any other failure rejects; the caller
// keeps its last list.
export async function fetchIdeas(deps?: Deps): Promise<Idea[]> {
  const res = await chiefFetch(route(), undefined, deps);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`ideas: ${res.status}`);
  const b = (await res.json()) as { ideas?: Idea[] };
  return Array.isArray(b.ideas) ? b.ideas : [];
}

async function saved(path: string, text: string, deps?: Deps): Promise<IdeaSaved> {
  const r = await backlogWrite(path, "POST", { text }, deps);
  if (!r.ok) return { ok: false, text: r.text };
  const idea = (r.body as { idea?: Idea } | null)?.idea;
  return idea ? { ok: true, idea } : { ok: false, text: NOT_SAVED };
}
export const addIdea = (text: string, deps?: Deps): Promise<IdeaSaved> => saved(route(), text, deps);
export const setIdea = (id: string, text: string, deps?: Deps): Promise<IdeaSaved> => saved(route(id), text, deps);
// An idea that is gone already (404) is deleted: what the user asked for is so.
export async function removeIdea(id: string, deps?: Deps): Promise<IdeaDone> {
  const r = await backlogWrite(route(id), "DELETE", undefined, deps);
  return r.ok || r.status === 404 && r.text === "No idea with this id" ? { ok: true } : { ok: false, text: r.text };
}
// Give to a lead: the idea becomes an item of that lead's work list. The server deletes the idea
// only after the item is written.
export async function giveIdea(id: string, area: string, deps?: Deps): Promise<IdeaDone> {
  const r = await backlogWrite(route(id, "/give"), "POST", { area }, deps);
  return r.ok ? { ok: true } : { ok: false, text: r.text };
}

export type UseIdeas = {
  ideas: Idea[];
  add(text: string): Promise<IdeaDone>; set(id: string, text: string): Promise<IdeaDone>;
  remove(id: string): Promise<IdeaDone>; give(id: string, area: string): Promise<IdeaDone>;
};

// `enabled`: the Queue is on and this device is paired (the routes are the user's only).
export function useIdeas(enabled: boolean): UseIdeas {
  const [ideas, setIdeas] = useState<Idea[]>([]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A read that started before a write ended may bring the list from before it: it is dropped.
  const [gate] = useState(readGate);
  const load = useCallback(async () => {
    const n = gate.start();
    const list = await fetchIdeas().catch(() => null);
    if (alive.current && list && gate.take(n)) setIdeas(list);
  }, [gate]);
  useEffect(() => {
    if (!enabled) { setIdeas([]); return; }
    void load();
  }, [enabled, load]);
  useEvents((e) => { if (e.type === "backlog") void load(); }, enabled, () => { void load(); });

  const after = (next: (list: Idea[]) => Idea[]) => {
    gate.take(gate.start());
    if (alive.current) setIdeas(next);
  };
  const add = async (text: string): Promise<IdeaDone> => {
    const r = await addIdea(text);
    if (r.ok) after((l) => withIdea(l, r.idea));
    return r.ok ? { ok: true } : r;
  };
  const set = async (id: string, text: string): Promise<IdeaDone> => {
    const r = await setIdea(id, text);
    if (r.ok) after((l) => withIdea(l, r.idea));
    return r.ok ? { ok: true } : r;
  };
  const remove = async (id: string): Promise<IdeaDone> => {
    const r = await removeIdea(id);
    if (r.ok) after((l) => withoutIdea(l, id));
    return r;
  };
  const give = async (id: string, area: string): Promise<IdeaDone> => {
    const r = await giveIdea(id, area);
    if (r.ok) after((l) => withoutIdea(l, id));
    return r;
  };
  return { ideas: enabled ? ideas : [], add, set, remove, give };
}
