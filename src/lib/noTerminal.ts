// src/lib/noTerminal.ts — the client of Settings > Agents with no terminal
// (server/settings/noterminal.ts): whether new agents start with no terminal, and two presses:
// "Turn on" ({ on: true }) and "Use terminals" ({ on: false }, the way back).
import { chiefFetch, refusalSentence } from "./chief";

// `why`: a ready-made sentence of the server for the page (null: nothing stops a save).
// `some`: not on, but a headless switch is on (`on` is false then).
// `any`: at least one headless switch is on (the page offers "Use terminals"); `canOff`: that press
// can be made; `savedOff`: the file holds the way back and the console does not use it yet.
// `waits`: the console restarts when the agents are idle.
// `saved`: the settings file has the switches and the running console does not use them yet; with
// `canSave`, the press restarts the console again.
export type NoTerminalSetting = { on: boolean; ready: boolean; why: string | null; canSave: boolean; saved?: boolean; some?: boolean; any?: boolean; canOff?: boolean; savedOff?: boolean; waits?: boolean };
// `bootAt`: the start time of the console that took the save, the base of the restart wait
// (null: the answer has none).
export type TurnOnResult = { ok: true; restarting: boolean; bootAt: number | null; waits?: true } | { ok: false; error: string };
type Deps = Parameters<typeof chiefFetch>[2];

const ROUTE = "/api/settings/no-terminal";

export async function fetchNoTerminal(deps: Deps = {}): Promise<NoTerminalSetting> {
  const res = await chiefFetch(ROUTE, undefined, deps);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as NoTerminalSetting;
}

// A server text for the page: a sentence (a capital letter first, and a space or an end period),
// never a code word such as "pair-required" or "not found".
export const isSentence = (t: unknown): t is string =>
  typeof t === "string" && /^[A-Z]/.test(t) && (/\s/.test(t) || t.endsWith("."));

// POST { on }. 200: saved; `restarting`: the console restarts to use it; `waits`: at an idle moment.
export async function setNoTerminal(on: boolean, deps: Deps = {}): Promise<TurnOnResult> {
  try {
    const res = await chiefFetch(ROUTE, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }),
    }, deps);
    const b = (await res.json().catch(() => null)) as { restarting?: unknown; bootAt?: unknown; waits?: unknown; error?: string; text?: unknown } | null;
    if (res.ok) {
      const bootAt = typeof b?.bootAt === "number" && Number.isFinite(b.bootAt) ? b.bootAt : null;
      return { ok: true, restarting: b?.restarting === true, bootAt, ...(b?.waits === true ? { waits: true as const } : {}) };
    }
    // "needs-chief" (no chief on this console) carries its sentence in `text`.
    const text = b?.error === "needs-chief" ? b.text : b?.error;
    return { ok: false, error: refusalSentence(res.status, b, on ? "Turning this on" : "Turning this off") ?? (isSentence(text) ? text : `The console answered HTTP ${res.status}.`) };
  } catch {
    return { ok: false, error: "The console did not answer." };
  }
}

export const turnOnNoTerminal = (deps: Deps = {}): Promise<TurnOnResult> => setNoTerminal(true, deps);
export const turnOffNoTerminal = (deps: Deps = {}): Promise<TurnOnResult> => setNoTerminal(false, deps);
