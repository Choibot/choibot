import { describe, expect, it } from "vitest";
import { goneHeld, holdable, inBacklog, onHold, snoozeDue, snoozeWaits, withoutBacklog } from "./backlog.js";
import { isAgentItem, type QueueItem } from "./types.js";

const NOW = 1_000_000_000;
const mk = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q7k2m9x1a", kind: "choice", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "r", area: "r",
  title: "t", body: "b", createdAt: NOW, updatedAt: NOW, status: "open", blocking: false, history: [], answerSeq: 0, ...o,
});

// The five cases of every helper: an open ticket, one snoozed with an end (due or not), one on
// hold, one on hold whose agent is gone, and one its agent withdrew.
const open = mk();
const waits = mk({ status: "snoozed", snoozedUntil: NOW + 1 });
const due = mk({ status: "snoozed", snoozedUntil: NOW });
const held = mk({ status: "snoozed", backlog: { at: NOW - 5 } });
const gone = mk({ status: "withdrawn", lastError: "agent-gone", closedAt: NOW - 1, backlog: { at: NOW - 5 } });
const withdrawn = mk({ status: "withdrawn", closedAt: NOW - 1 });
const goneOnly = mk({ status: "withdrawn", lastError: "agent-gone", closedAt: NOW - 1 });

describe("backlog helpers", () => {
  it("onHold: only a snoozed ticket with the backlog mark", () => {
    expect([open, waits, due, held, gone, withdrawn, goneOnly].map(onHold)).toEqual([false, false, false, true, false, false, false]);
  });

  it("goneHeld: only a ticket withdrawn agent-gone that keeps the backlog mark", () => {
    expect([open, waits, due, held, gone, withdrawn, goneOnly].map(goneHeld)).toEqual([false, false, false, false, true, false, false]);
    expect(goneHeld(mk({ status: "withdrawn", lastError: "merged", backlog: { at: 1 } }))).toBe(false);
  });

  it("inBacklog: a ticket on hold or a gone one that was on hold", () => {
    expect([open, waits, due, held, gone, withdrawn, goneOnly].map(inBacklog)).toEqual([false, false, false, true, true, false, false]);
  });

  it("snoozeDue: a snoozed ticket whose end passed; never a ticket on hold", () => {
    expect([open, waits, due, held, gone, withdrawn].map((i) => snoozeDue(i, NOW))).toEqual([false, false, true, false, false, false]);
    expect(snoozeDue(mk({ status: "snoozed", backlog: { at: 1 } }), 9e15)).toBe(false);
    expect(snoozeDue(mk({ status: "snoozed", backlog: { at: 1 } }), Number.MAX_SAFE_INTEGER)).toBe(false);
    // A snoozed ticket with no end and no mark (a hand-edited file) is due, as before.
    expect(snoozeDue(mk({ status: "snoozed" }), NOW)).toBe(true);
  });

  it("snoozeWaits: a snoozed ticket whose end is still ahead; never a ticket on hold", () => {
    expect([open, waits, due, held, gone, withdrawn].map((i) => snoozeWaits(i, NOW))).toEqual([false, true, false, false, false, false]);
    expect(snoozeWaits(mk({ status: "snoozed", snoozedUntil: NOW + 1, backlog: { at: 1 } }), NOW)).toBe(false);
  });

  it("holdable: only an open ticket of an agent", () => {
    expect([open, waits, due, held, gone, withdrawn].map(holdable)).toEqual([true, false, false, false, false, false]);
    expect(holdable(mk({ status: "answered" }))).toBe(false);
    // The console's own tickets (the deploy, the usage limit, a rule suggestion, a notice) never go on hold.
    expect(holdable(mk({ kind: "deploy", agentId: "console" }))).toBe(false);
    expect(holdable(mk({ kind: "limit", agentId: "console" }))).toBe(false);
    expect(holdable(mk({ kind: "service", agentId: "console" }))).toBe(false);
    expect(holdable(mk({ kind: "choice", agentId: "console", rule: { id: "r_abcde" } }))).toBe(false);
    expect(holdable(mk({ kind: "question", agentId: "console", createdBy: { agentId: "console", kind: "script" } }))).toBe(false);
  });

  it("holdable keeps the rule of isAgentItem for each kind and each agent id (backlog.ts has its own copy)", () => {
    const kinds: QueueItem["kind"][] = ["pr", "choice", "preview", "question", "doc", "site", "deploy", "limit", "service"];
    for (const kind of kinds) {
      for (const agentId of ["a1", "console", "fleet-master", "lead-app"]) {
        const i = mk({ kind, agentId });
        expect(holdable(i), `${kind} ${agentId}`).toBe(isAgentItem(i));
      }
    }
  });

  it("withoutBacklog: the same ticket with no backlog key; a ticket with none is equal", () => {
    const back = withoutBacklog(held);
    expect("backlog" in back).toBe(false);
    expect(back).toEqual({ ...held, backlog: undefined });
    expect(held.backlog).toEqual({ at: NOW - 5 });
    expect(withoutBacklog(open)).toEqual(open);
    expect("backlog" in withoutBacklog(open)).toBe(false);
  });
});
