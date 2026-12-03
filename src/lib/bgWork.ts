// The background work of an agent that waits for the user (record field `bg`, kept from the
// hooks in server/agents/bghook.ts). Pure: the server and the page both import it.
// `bg` absent = not known (an agent from before this field); [] = none.
export type BgTask = { id: string; kind: "sub" | "flow" | "cmd"; at: number }; // at: first sight, ms
export type BgHolder = { status: string; bg?: BgTask[] };

// A lost hook must not hide an agent for ever: an entry counts only for this long.
export const CMD_MAX_MS = 60 * 60_000, SUB_MAX_MS = 12 * 60 * 60_000, BG_CAP = 50;

const limit = (t: BgTask) => (t.kind === "cmd" ? CMD_MAX_MS : SUB_MAX_MS);

// Only an agent that waits ("idle") has background work to show; a running one shows "running".
export function bgLive(a: BgHolder, now: number = Date.now()): BgTask[] {
  if (a.status !== "idle" || !a.bg) return [];
  return a.bg.filter((t) => now - t.at < limit(t));
}

export const bgWorks = (a: BgHolder, now?: number): boolean => bgLive(a, now).length > 0;

export const subsWork = (a: BgHolder, now?: number): boolean => bgLive(a, now).some((t) => t.kind !== "cmd");

// A live sub-agent entry: only then the state word opens the sub-agents panel.
export const bgHasSub = (a: BgHolder, now?: number): boolean => bgLive(a, now).some((t) => t.kind === "sub");

// The first kind that counts gives the word: sub-agents, then workflows, then commands.
export function bgWord(a: BgHolder, now?: number): string | null {
  const live = bgLive(a, now);
  const n = (k: BgTask["kind"]) => live.filter((t) => t.kind === k).length;
  if (n("sub")) return n("sub") === 1 ? "1 sub-agent works" : `${n("sub")} sub-agents work`;
  if (n("flow")) return n("flow") === 1 ? "A workflow runs" : `${n("flow")} workflows run`;
  if (n("cmd")) return n("cmd") === 1 ? "A command runs" : `${n("cmd")} commands run`;
  return null;
}

// When the next live entry passes its limit: the page and the notifier look again then.
export function bgNext(a: BgHolder, now?: number): number | null {
  const ends = bgLive(a, now).map((t) => t.at + limit(t));
  return ends.length ? Math.min(...ends) : null;
}

// The `bg` a page holds after an agent-status or agent-bg event. An agent that ended has no
// work (the server clears the record then, and a later idle event carries no list).
export function bgOfEvent(ev: { status?: string; bg?: BgTask[] }, had: BgTask[] | undefined): BgTask[] | undefined {
  if (ev.bg) return ev.bg;
  return ev.status === "done" || ev.status === "error" ? [] : had;
}
