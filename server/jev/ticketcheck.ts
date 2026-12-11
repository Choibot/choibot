// server/jev/ticketcheck.ts — check B of the TypeSafe checks (w194): when an agent adds a ticket (a worker,
// a lead or the fleet master), one jev call asks up to three things. Only a sure answer flags:
//   repeat  (with a page)       the page repeats the body                       p > NOT_SURE_HIGH
//   plain   (with a body)       the first sentence says what the ticket is      p < NOT_SURE_LOW
//   same    (not a pr; an open  the same ask as an open ticket                 a ticket, confidence
//            ticket exists)                                                     >= CHOICE_SURE
// A flag refuses the add (queue/add.ts, status 409, nothing kept) with one sentence per flag and the way
// out: the same JSON with "asIs": true adds it with no check. A not-sure answer and every failure: no flag.
// Sent to TypeSafe (masked, jev.ts): the ticket's kind, title, body and page text, and the kind and
// title of the newest open tickets that the caller may list: with strong protection, a worker lists
// only its own (as GET /api/queue), so the refusal never names a ticket of another agent to it.
import type { ItemKind, QueueKind } from "../chief/kinds.js";
import type { QueueItem } from "../chief/queue/types.js";
import { CHOICE_SURE, jevBatch, NOT_SURE_HIGH, NOT_SURE_LOW, pageText, type JevQuestion, type JevRunner } from "./jev.js";

export const OPEN_MAX = 30;
// The wording of the w193 brainstorm (48 made-up tickets: 0 wrong sure answers).
export const REPEAT_QUESTION = "Does `ticket.page` repeat what `ticket.body` already says (the same facts or sentences), instead of"
  + " adding a table, details or an illustration that `ticket.body` does not have?";
export const PLAIN_QUESTION = "Does the first sentence of `ticket.body` say in plain words what this ticket is about, so that a"
  + " person who does not know the code understands it? Answer no when it starts with file names, ids, commit hashes, jargon,"
  + " or a status remark.";
export const SAME_QUESTION = "Is `ticket` the same ask as one ticket in `open`, so that one answer of the user settles both?"
  + " Pick that ticket, or none.";
const SAME_NONE = "A new ask: no open ticket asks the same thing, even when some words are shared.";

export const AS_IS_HINT = "Fix the ticket, or send the same JSON with \"asIs\": true to add it as it is.";
export const FLAG_TEXT = {
  repeat: "The page repeats the body: the page should hold only what the body does not say.",
  plain: "The first sentence of the body does not say in plain words what this ticket is about.",
} as const;

export type TicketDraft = { kind: QueueKind; title: string; body: string; page?: string; by: QueueItem["createdBy"] };
export type OpenTicket = { id: string; agentId: string; kind: ItemKind; title: string; createdAt: number };

export type TicketCheckDeps = {
  // The switch is on and jev can run (jev.ts jevReady), read at each add.
  ready: () => boolean;
  // The open and snoozed tickets of the queue.
  open: () => Promise<OpenTicket[]>;
  // Strong protection (chief/hardened.ts hardenedDeployment): a worker lists only its own tickets.
  hardened: () => boolean;
  run?: JevRunner;
  timeoutMs?: number;
  now?: () => number;
  log?: (s: string) => void;
  // One ticket sent back to be fixed (the Usage page counts them: tokens/checks.ts).
  count?: () => void;
};

const KIND_WORD: Partial<Record<ItemKind, string>> = { pr: "PR", doc: "Document" };
const kindWord = (k: ItemKind): string => KIND_WORD[k] ?? k[0]!.toUpperCase() + k.slice(1);

// The refusal of a flagged add, or null (add it).
export function jevTicketCheck(d: TicketCheckDeps): (t: TicketDraft) => Promise<string | null> {
  const log = d.log ?? ((s: string) => console.warn(s));
  const now = d.now ?? Date.now;
  return async (t) => {
    if (!d.ready()) return null;
    try {
      const page = t.page === undefined ? "" : pageText(t.page);
      const own = d.hardened() && (t.by.kind === "worker" || t.by.kind === "issue");
      const listed = t.kind === "pr" ? [] : (await d.open()).filter((o) => !own || o.agentId === t.by.agentId);
      const open = listed.sort((a, b) => b.createdAt - a.createdAt).slice(0, OPEN_MAX);
      const questions: Record<string, JevQuestion> = {};
      if (page) questions.repeat = { type: "noul", instructions: REPEAT_QUESTION };
      if (t.body.trim()) questions.plain = { type: "noul", instructions: PLAIN_QUESTION };
      const openText = Object.fromEntries(open.map((o) => [o.id, `${kindWord(o.kind)}: ${o.title}`]));
      if (open.length > 0) questions.same = { type: "choice", instructions: SAME_QUESTION, criteria: { ...openText, none: SAME_NONE } };
      if (Object.keys(questions).length === 0) return null;
      const state = {
        ticket: { kind: t.kind, title: t.title, body: t.body, ...(page ? { page } : {}) },
        ...(open.length > 0 ? { open: openText } : {}),
      };
      const t0 = now();
      const a = await jevBatch(state, questions, { run: d.run, timeoutMs: d.timeoutMs });
      const ms = now() - t0;
      if (a === null) {
        log(`[jev] ticket check: no answer (${ms} ms): added`);
        return null;
      }
      const flags: string[] = [];
      const said: string[] = [];
      const repeat = a.repeat?.noul;
      if (repeat !== undefined && repeat > NOT_SURE_HIGH) { flags.push("repeat"); said.push(FLAG_TEXT.repeat); }
      const plain = a.plain?.noul;
      if (plain !== undefined && plain < NOT_SURE_LOW) { flags.push("plain"); said.push(FLAG_TEXT.plain); }
      const same = a.same;
      const dup = same?.choice !== undefined && same.choice !== "none" ? open.find((o) => o.id === same.choice) : undefined;
      if (dup && (same?.confidence ?? 0) >= CHOICE_SURE) {
        flags.push("same");
        said.push(`It looks like the same ask as the open ticket ${dup.id} (${JSON.stringify(dup.title)}).`);
      }
      const nums = [`repeat=${repeat?.toFixed(2) ?? "-"}`, `plain=${plain?.toFixed(2) ?? "-"}`, `same=${sameLog(same?.choice, dup)}@${same?.confidence?.toFixed(2) ?? "-"}`];
      log(`[jev] ticket check: ${flags.length ? `flags ${flags.join(",")}` : "no flag"} (${nums.join(" ")}, ${ms} ms)`);
      if (flags.length === 0) return null;
      d.count?.();
      return `Not added (TypeSafe check): ${said.join(" ")} ${AS_IS_HINT}`;
    } catch (e) {
      log(`[jev] ticket check failed (added): ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };
}

// The "same" answer in the log: no answer, "none", the id of an open ticket, or "other". Other text
// from jev's output does not go to the log as it is.
function sameLog(choice: string | undefined, dup: OpenTicket | undefined): string {
  if (choice === undefined) return "-";
  if (choice === "none") return "none";
  return dup ? dup.id : "other";
}
