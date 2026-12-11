// server/chief/leads/quiet.ts — a lead's quiet policy (owner's order of 2026-11-26, "cut the
// token use"): a lead is woken only by an event it must act on. Each digest turn of a lead
// reads its whole context again, so a line it does not act on is the most costly line.
// The fleet master's policy (master/quiet.ts) stays as it is.
//
// What a lead's digest gets (EventQueue with `quiet.lead`, MasterInbox with digestGapMs):
//   waiting (status idle, issue needs-input)  held: a line only when the worker waited
//   finished (status done)                    BLOCKED_ALERT_MS with no status change, the user
//                                             did not type to it within USER_PRESENT_MS, it has
//                                             no open or snoozed queue item of its own, and its
//                                             last turn sent no message (SendMessage, or a
//                                             message to its lead in the log)
//   pr-opened                                 no line: its message or its pr item carries it
//   pr-silent (status idle or done, the       a line, at once: it skips the digest gap. One
//     worker opened a PR in that turn: the    line for each PR (in memory: a restart in that
//     console recorded prAt after turnAt,     turn can give it one more time). Not when the
//     by its PR route or, for a PR the
//     worker opened itself, by turnPr at
//     the end of the turn: gh/turnpr.ts)
//                                             worker sent its lead a message in that turn, or
//                                             has an open or snoozed queue item of its own;
//                                             then the held line above. While the user typed
//                                             to the worker within USER_PRESENT_MS it waits,
//                                             and a new turn drops it (the user saw the PR)
//   turn-silent (status idle of a worker in  a line, at once, for each such turn: the result of
//     the work folder of a role lead, with    a role lead's worker has no PR. Not when the worker
//     no background work of its own)          sent its lead a message in that turn, or has an open
//                                             or snoozed queue item of its own; the rest as
//                                             pr-silent
//   errored, at-limit, model-error, login-out a line, at once: it skips the digest gap
//   queue pr | preview | choice | question |  a line (the lead reads them and may recommend)
//     doc
//   service crashed, cron, lead-*             never in a lead's queue
// Plain lines come at most once per LEAD_DIGEST_GAP_MS; a failure line sends the batch at once.
import { readThreadBefore, sessionFileFor } from "../../agents/threadfile.js";
import type { ThreadItem } from "../../agents/thread.js";
import type { AgentRecord, SessionStore } from "../../agents/store.js";
import type { EventQueue } from "../../master/events.js";
import type { QuietPolicy } from "../../master/quiet.js";
import type { MessageStore } from "../messages/store.js";
import type { QueueItem } from "../queue/types.js";

// Of the lead's 192 event turns on 2026-11-26, 135 came within 5 min of the one before.
export const LEAD_DIGEST_GAP_MS = 5 * 60_000;

// The inbox's gap: none while a failure line waits.
export function leadDigestGap(events: Pick<EventQueue, "hasAlert">): () => number {
  return () => (events.hasAlert() ? 0 : LEAD_DIGEST_GAP_MS);
}

// The last turn: the items after the last line the agent was given (the user's, the console's
// or another session's). With no such line in the page, the whole page. A send that failed
// (its result says so: `error`, thread.ts) does not count: the lead never got it. A send whose
// result is not in the page has no `end` and no `error`: it counts.
export function messagedInLastTurn(items: ThreadItem[]): boolean {
  let i = items.length - 1;
  while (i >= 0 && items[i].kind !== "user" && items[i].kind !== "peer") i--;
  return items.slice(i + 1).some((it) => it.kind === "step" && it.tool === "SendMessage" && !it.error);
}

// One tail read of the agent's Claude session file (through the helper with strong protection).
// No file: false.
export async function lastTurnMessaged(rec: AgentRecord, ctx: { workspaceDir: string; projectsRoot?: string }): Promise<boolean> {
  const file = await sessionFileFor(rec, ctx);
  if (!file.ok) return false;
  const page = await readThreadBefore(file.path, null);
  return page !== null && messagedInLastTurn(page.items);
}

// The message log: the worker's newest message to its starter (`<cli> msg send --to lead`) is
// after the start of its last turn (turnAt, the UserPromptSubmit hook). A headless worker has
// no session file: this is its source. No starter or no turnAt: false (the log is not read).
export async function messagedInLog(
  rec: Pick<AgentRecord, "id" | "spawnedBy" | "turnAt">, store: Pick<MessageStore, "lastAt">,
): Promise<boolean> {
  if (!rec.spawnedBy || rec.turnAt === undefined) return false;
  const at = await store.lastAt(rec.id, rec.spawnedBy);
  return at !== undefined && at > rec.turnAt;
}

// Either source is enough: the log first (in memory), then the session file (one tail read).
export function leadMessaged(d: {
  messages: Pick<MessageStore, "lastAt">;
  lastTurn: (rec: AgentRecord) => Promise<boolean>;
}): (rec: AgentRecord) => Promise<boolean> {
  return async (rec) => (await messagedInLog(rec, d.messages)) || d.lastTurn(rec);
}

export type LeadQuietDeps = {
  userPresent(agentId: string): boolean;
  blockedMs?: number;
  queue: { list(): Promise<QueueItem[]> };
  workspaceDir: string;
  // The chief core's message log (boot.ts): the quiet deps exist only with an active core.
  messages: Pick<MessageStore, "lastAt">;
  // A PR that a worker opened itself in its last turn (gh/turnpr.ts makeTurnPr). Absent: none is looked for.
  turnPr?: (rec: AgentRecord) => Promise<AgentRecord | null>;
};

// A held line is explained when the worker waits on someone who knows: it holds an open or
// snoozed queue item (the user has it), or its last turn sent a message (its lead has it).
export function leadExplained(d: {
  agents: Pick<SessionStore, "load">;
  queue: { list(): Promise<QueueItem[]> };
  messaged: (rec: AgentRecord) => Promise<boolean>;
}): (agentId: string) => Promise<boolean> {
  return async (agentId) => {
    const items = await d.queue.list();
    if (items.some((i) => i.agentId === agentId && (i.status === "open" || i.status === "snoozed"))) return true;
    const rec = await d.agents.load(agentId);
    return rec !== null && (await d.messaged(rec));
  };
}

export function leadQuiet(d: LeadQuietDeps & { agents: Pick<SessionStore, "load"> }): QuietPolicy {
  return {
    ...(d.blockedMs !== undefined ? { blockedMs: d.blockedMs } : {}),
    userPresent: d.userPresent,
    // Never asked: a lead's queue gets its workers' item lines by addQueueLine, not addQueue.
    queueEcho: async () => true,
    lead: {
      explained: leadExplained({
        agents: d.agents, queue: d.queue,
        messaged: leadMessaged({ messages: d.messages, lastTurn: (rec) => lastTurnMessaged(rec, { workspaceDir: d.workspaceDir }) }),
      }),
      ...(d.turnPr ? { turnPr: d.turnPr } : {}),
    },
  };
}
