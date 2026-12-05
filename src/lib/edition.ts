// src/lib/edition.ts — which edition of the console this page talks to (server/edition.ts): the
// server edition, or a local edition (the console on a person's own Mac or PC). GET /api/version
// names a local edition; the server edition's answer has no such field. The page reads it once.
// Until it is read, and when the read fails, the edition is "server": today's words.
import { useSyncExternalStore } from "react";
import { thisWordOf, wordOf, type Edition } from "../../server/edition"; // no node import in that file
import { chiefFetch } from "./chief";

export type { Edition };

let current: Edition = "server";
let loading: Promise<Edition> | null = null;
const listeners = new Set<() => void>();

const set = (e: Edition): void => {
  if (e === current) return;
  current = e;
  for (const l of [...listeners]) l();
};

export const currentEdition = (): Edition => current;

// A read that failed (the console restarts): the next use after this time reads again.
export const RETRY_MS = 5_000;

// One read for the whole page: each caller gets the same promise. An answer is kept for the
// page's life; a failed read only for RETRY_MS.
export function loadEdition(deps: { fetch?: typeof fetch } = {}): Promise<Edition> {
  if (loading) return loading;
  const mine = (async (): Promise<Edition> => {
    let read = false;
    try {
      const res = await chiefFetch("/api/version", undefined, deps);
      if (res.ok) {
        const b = (await res.json().catch(() => null)) as { edition?: unknown } | null;
        if (b) {
          read = true;
          if (b.edition === "local-mac" || b.edition === "local-windows") set(b.edition);
        }
      }
    } catch { /* not read */ }
    // A page that shows the edition reads again by itself (it may not render again).
    if (!read) {
      setTimeout(() => {
        if (loading !== mine) return;
        loading = null;
        if (listeners.size > 0) void loadEdition(deps);
      }, RETRY_MS);
    }
    return current;
  })();
  loading = mine;
  return mine;
}

// A listener of the edition (useEdition's; a test's). Gives the stop.
export const subscribeEdition = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => { listeners.delete(l); };
};
const subscribe = subscribeEdition;

// The edition for a component: it renders again when the edition arrives. The first use starts
// the read.
export function useEdition(): Edition {
  const e = useSyncExternalStore(subscribe, () => current, () => "server" as Edition);
  if (typeof window !== "undefined") void loadEdition();
  return e;
}

// The word for the machine that runs the console, at call time: "your server" until the
// edition is known.
export const computerWord = (opts: { start?: boolean } = {}): string => wordOf(current, opts);
// Where a text says "this server": "this server", "this Mac", "this PC".
export const thisWord = (opts: { start?: boolean } = {}): string => thisWordOf(current, opts);

// For the tests.
export function resetEdition(): void {
  current = "server";
  loading = null;
  listeners.clear();
}
