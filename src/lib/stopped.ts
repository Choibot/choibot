// src/lib/stopped.ts — an agent with no terminal whose program ended with an error (the row's
// `stopped`): the words of its line, and "Start again" (POST /api/agents/:id/resume).
import { chiefFetch, refusalSentence } from "./chief";

type Deps = { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null };

// null: it runs. twice: it ended two times in a row, each less than 60 s after its start.
export type Stopped = { twice: boolean } | null;

export const STOPPED_ONCE = "It stopped.";
export const STOPPED_TWICE = "It stopped two times at its start.";
export const STARTING = "Starting…";
export const SETTINGS_SECTION = "no-terminal";

export const stoppedText = (s: { twice: boolean }): string => (s.twice ? STOPPED_TWICE : STOPPED_ONCE);

// A start 202 (already live) is a good answer too. A refusal gives its sentence.
export type StartResult = { ok: true } | { ok: false; why: string };

export async function startAgain(id: string, deps: Deps = {}): Promise<StartResult> {
  try {
    const r = await chiefFetch(`/api/agents/${encodeURIComponent(id)}/resume`, { method: "POST" }, deps);
    if (r.ok) return { ok: true };
    const body = (await r.json().catch(() => null)) as { error?: unknown; userAuth?: string } | null;
    const error = typeof body?.error === "string" ? body.error : undefined;
    return { ok: false, why: refusalSentence(r.status, { ...(error ? { error } : {}), ...(body?.userAuth ? { userAuth: body.userAuth } : {}) }, "Starting an agent")
      ?? error ?? `The console answered HTTP ${r.status}.` };
  } catch {
    return { ok: false, why: "The console did not answer." };
  }
}
