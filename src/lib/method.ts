// src/lib/method.ts — the client of Settings > Build method (server/settings/method.ts): whether
// code workers write a spec and a plan first and make one pull request (AGENT_SPEC_FIRST).
import { chiefFetch, refusalSentence } from "./chief";

export type MethodSetting = { on: boolean; canSave: boolean; why: string | null };
type Deps = { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null };

export async function fetchMethodSetting(deps: Deps = {}): Promise<MethodSetting> {
  const res = await chiefFetch("/api/settings/method", undefined, deps);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as MethodSetting;
}

export async function saveMethod(on: boolean, deps: Deps = {}): Promise<{ ok: true; on: boolean } | { ok: false; error: string }> {
  try {
    const res = await chiefFetch("/api/settings/method", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }),
    }, deps);
    const b = (await res.json().catch(() => null)) as { on?: unknown; error?: string } | null;
    if (res.ok) return { ok: true, on: typeof b?.on === "boolean" ? b.on : on };
    return { ok: false, error: refusalSentence(res.status, b, "Build method") ?? (typeof b?.error === "string" ? b.error : `The console answered HTTP ${res.status}.`) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}
