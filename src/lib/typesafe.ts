// src/lib/typesafe.ts — the client of Settings > Add-ons > TypeSafe checks (server/settings/typesafe.ts):
// whether the console asks jev before a wake for a choice or a question, and before it adds a ticket.
import { chiefFetch, refusalSentence } from "./chief";

// missing: "program" (no jev on this computer), "key" (jev has no TypeSafe key) or null.
export type TypeSafeSetting = { on: boolean; missing: "program" | "key" | null; canSave: boolean; why: string | null };
type Deps = { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null };

export async function fetchTypeSafeSetting(deps: Deps = {}): Promise<TypeSafeSetting> {
  const res = await chiefFetch("/api/settings/typesafe", undefined, deps);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as TypeSafeSetting;
}

export async function saveTypeSafe(on: boolean, deps: Deps = {}): Promise<{ ok: true; on: boolean } | { ok: false; error: string }> {
  try {
    const res = await chiefFetch("/api/settings/typesafe", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }),
    }, deps);
    const b = (await res.json().catch(() => null)) as { on?: unknown; error?: string } | null;
    if (res.ok) return { ok: true, on: typeof b?.on === "boolean" ? b.on : on };
    return { ok: false, error: refusalSentence(res.status, b, "TypeSafe checks") ?? (typeof b?.error === "string" ? b.error : `The console answered HTTP ${res.status}.`) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}
