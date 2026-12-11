import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { SERVICE_CLOSED } from "../../server/svc/ticket";
import type { Shown } from "./thread";
import { agentTickets, canUndo, closedAt, closedMark, closedText, kindWord, replyShows, threadRows, ticketPhase, type Row } from "./threadTickets";

const T0 = Date.UTC(2026, 10, 10, 12, 0, 0);
const min = (n: number): number => T0 + n * 60_000;
const day = (): string => "d";

function ticket(id: string, at: number, p: Partial<QueueItem> = {}): QueueItem {
  return {
    id, kind: "choice", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "r", area: "x",
    title: `T ${id}`, body: "", createdAt: at, updatedAt: at, status: "open", blocking: false, history: [], answerSeq: 0, ...p,
  };
}
const user = (id: string, ts: number, text = "hi", p: Partial<Extract<Shown, { kind: "user" }>> = {}): Shown => ({ kind: "user", id, ts, text, ...p });
const agent = (id: string, ts: number, text = "ok"): Shown => ({ kind: "assistant", id, ts, text });
const step = (id: string, ts: number, end?: number): Shown => ({ kind: "step", id, ts, tool: "Bash", label: id, ...(end !== undefined ? { end } : {}) });
const answered = (id: string, at: number, answerAt: number, p: Partial<QueueItem> = {}): QueueItem =>
  ticket(id, at, { status: "answered", answer: { value: "A", by: "user", via: "tab", at: answerAt }, ...p });

const shape = (rows: Row[]): string[] => rows.map((r) =>
  r.type === "ticket" ? `ticket:${r.item.id}:${r.phase}`
    : r.type === "steps" ? `steps:${r.steps.map((s) => s.id).join("+")}`
    : r.type === "day" ? "day" : `${r.type}:${r.item.id}`);

describe("ticketPhase", () => {
  it("follows the Queue view's Open rule", () => {
    expect(ticketPhase(ticket("q1", T0), T0)).toBe("open");
    expect(ticketPhase(ticket("q1", T0, { status: "snoozed", snoozedUntil: min(60) }), min(1))).toBe("snoozed");
    expect(ticketPhase(ticket("q1", T0, { status: "snoozed", snoozedUntil: min(60) }), min(60))).toBe("open");
    expect(ticketPhase(answered("q1", T0, min(1)), min(2))).toBe("answered");
    expect(ticketPhase(ticket("q1", T0, { status: "auto" }), T0)).toBe("answered");
    expect(ticketPhase(ticket("q1", T0, { status: "withdrawn" }), T0)).toBe("withdrawn");
  });
  it("a ticket on hold is in its own phase: never open, never snoozed (it has no end time)", () => {
    expect(ticketPhase(ticket("q1", T0, { status: "snoozed", backlog: { at: T0 } }), min(1))).toBe("hold");
    expect(ticketPhase(ticket("q1", T0, { status: "snoozed", backlog: { at: T0 }, snoozedUntil: min(60) }), min(1))).toBe("hold");
    // Its agent is gone: it is closed (withdrawn), also while it stays in the Backlog.
    expect(ticketPhase(ticket("q1", T0, { status: "withdrawn", lastError: "agent-gone", backlog: { at: T0 } }), min(1))).toBe("withdrawn");
  });
});

describe("agentTickets", () => {
  it("keeps this agent's tickets, oldest first", () => {
    const items = [ticket("q3", min(3)), ticket("q1", min(1), { agentId: "a2" }), ticket("q2", min(2)), ticket("q0", min(2))];
    expect(agentTickets(items, "a1").map((i) => i.id)).toEqual(["q0", "q2", "q3"]);
    expect(agentTickets(items, "lead-app").map((i) => i.id)).toEqual([]);
  });
});

describe("threadRows", () => {
  it("is the plain block list with no tickets", () => {
    expect(shape(threadRows([user("u1", min(0)), agent("a1", min(1))], [], min(5), day))).toEqual(["msg:u1", "msg:a1"]);
  });

  it("puts a ticket where the agent asked", () => {
    const items = [user("u1", min(0)), agent("a1", min(2)), agent("a2", min(6))];
    expect(shape(threadRows(items, [ticket("q1", min(3))], min(9), day))).toEqual(["msg:u1", "msg:a1", "ticket:q1:open", "msg:a2"]);
  });

  it("puts a ticket after the last block when nothing came later", () => {
    const items = [user("u1", min(0)), agent("a1", min(2))];
    expect(shape(threadRows(items, [ticket("q1", min(3))], min(9), day))).toEqual(["msg:u1", "msg:a1", "ticket:q1:open"]);
  });

  it("does not split a run of steps: the ticket follows the run it was made in", () => {
    const items = [user("u1", min(0)), step("s1", min(1), min(2)), step("s2", min(3), min(4)), step("s3", min(5), min(6)), agent("a1", min(7))];
    expect(shape(threadRows(items, [ticket("q1", min(4))], min(9), day))).toEqual(["msg:u1", "steps:s1+s2+s3", "ticket:q1:open", "msg:a1"]);
  });

  it("keeps two tickets of one moment in the order they were made", () => {
    const items = [user("u1", min(0)), step("s1", min(1), min(2)), agent("a1", min(7))];
    const rows = threadRows(items, [ticket("q1", min(3), { kind: "pr" }), ticket("q2", min(4), { kind: "preview" })], min(9), day);
    expect(shape(rows)).toEqual(["msg:u1", "steps:s1", "ticket:q1:open", "ticket:q2:open", "msg:a1"]);
  });

  it("gives no row to a ticket from before the loaded range, open or closed", () => {
    const items = [user("u1", min(10)), agent("a1", min(11))];
    const rows = threadRows(items, [ticket("q1", min(3)), ticket("q2", min(12))], min(20), day);
    expect(shape(rows)).toEqual(["msg:u1", "msg:a1", "ticket:q2:open"]);
  });

  it("hides a closed or snoozed ticket from before the loaded range until its page loads", () => {
    const old = [answered("q1", min(3), min(4)), ticket("q2", min(3), { status: "withdrawn" }), ticket("q3", min(3), { status: "snoozed", snoozedUntil: min(90) })];
    const items = [user("u1", min(10)), agent("a1", min(11))];
    expect(shape(threadRows(items, old, min(20), day))).toEqual(["msg:u1", "msg:a1"]);
    const withOlder = [agent("a0", min(1)), ...items];
    expect(shape(threadRows(withOlder, old, min(20), day))).toEqual([
      "msg:a0", "ticket:q1:answered", "ticket:q2:withdrawn", "ticket:q3:snoozed", "msg:u1", "msg:a1",
    ]);
  });

  it("shows the session line of an answer whose ticket is out of range, and drops it when the page loads", () => {
    const items = [user("u1", min(10)), user("u2", min(21), "choice: A", { via: "queue", ref: "q1" })];
    const t = answered("q1", min(3), min(20));
    expect(shape(threadRows(items, [t], min(22), day))).toEqual(["msg:u1", "msg:u2"]);
    const withOlder = [agent("a0", min(1)), ...items];
    expect(shape(threadRows(withOlder, [t], min(22), day))).toEqual(["msg:a0", "ticket:q1:answered", "msg:u1"]);
  });

  it("gives no row to a snoozed ticket whose snooze ended while its place is out of range", () => {
    const items = [user("u1", min(10))];
    const t = ticket("q1", min(3), { status: "snoozed", snoozedUntil: min(30) });
    expect(shape(threadRows(items, [t], min(31), day))).toEqual(["msg:u1"]);
  });

  it("gives no row to an open ticket of a thread with no messages", () => {
    expect(shape(threadRows([], [ticket("q1", min(3))], min(9), day))).toEqual([]);
  });

  it("shows the answer one time: the session line of a shown, answered ticket is left out", () => {
    const items = [
      user("u1", min(0)), agent("a1", min(2)),
      user("u2", min(5), "choice: A (first)", { via: "queue", ref: "q1" }), agent("a2", min(6)),
    ];
    const rows = threadRows(items, [answered("q1", min(3), min(5) - 400)], min(9), day);
    expect(shape(rows)).toEqual(["msg:u1", "msg:a1", "ticket:q1:answered", "msg:a2"]);
  });

  it("keeps the session lines of an answer that was undone, and hides only the current answer", () => {
    const items = [
      agent("a1", min(2)),
      user("u2", min(5), "choice: A (first)", { via: "queue", ref: "q1" }),
      user("u3", min(6), "the earlier answer (A) is withdrawn; wait for the user", { via: "queue", ref: "q1" }),
      user("u4", min(8), "choice: B (second)", { via: "queue", ref: "q1" }),
    ];
    const open = ticket("q1", min(3), { history: [{ value: "A", by: "user", via: "tab", at: min(5) }] });
    expect(shape(threadRows(items, [open], min(7), day))).toEqual(["msg:a1", "ticket:q1:open", "msg:u2", "msg:u3", "msg:u4"]);
    const again = answered("q1", min(3), min(8) - 300);
    expect(shape(threadRows(items, [again], min(9), day))).toEqual(["msg:a1", "ticket:q1:answered", "msg:u2", "msg:u3"]);
  });

  it("keeps the session line when its ticket is not shown, and a line of another ticket", () => {
    const items = [user("u1", min(10)), user("u2", min(11), "pr: approved", { via: "queue", ref: "q1" }), user("u3", min(12), "x", { via: "queue", ref: "q9" })];
    const rows = threadRows(items, [answered("q1", min(3), min(11) - 200), answered("q2", min(10) + 5, min(13))], min(20), day);
    expect(shape(rows)).toEqual(["msg:u1", "ticket:q2:answered", "msg:u2", "msg:u3"]);
  });

  it("keeps the session line of a withdrawn ticket's earlier answer", () => {
    const items = [agent("a1", min(2)), user("u2", min(5), "choice: A", { via: "queue", ref: "q1" })];
    const t = ticket("q1", min(3), { status: "withdrawn", closedAt: min(8) });
    expect(shape(threadRows(items, [t], min(9), day))).toEqual(["msg:a1", "ticket:q1:withdrawn", "msg:u2"]);
  });

  it("ignores an item with no time when it places a ticket", () => {
    const items = [user("u0", 0), user("u1", min(1)), agent("a1", min(4))];
    expect(shape(threadRows(items, [ticket("q1", min(2))], min(9), day))).toEqual(["msg:u0", "msg:u1", "ticket:q1:open", "msg:a1"]);
  });
});

describe("kindWord", () => {
  it("a doc ticket is a Document", () => {
    expect(kindWord(ticket("q1", T0, { kind: "doc" }))).toBe("Document");
    expect(kindWord(ticket("q1", T0, { kind: "preview" }))).toBe("Preview");
  });
  it("a branch ticket (a repo with no GitHub) shows Branch; a GitHub pr ticket shows PR", () => {
    const branch = ticket("q1", T0, { kind: "pr", pr: { local: { repo: "my-project", branch: "agent/x" } } });
    expect(kindWord(branch)).toBe("Branch");
    expect(branch.kind).toBe("pr");
    expect(kindWord(ticket("q2", T0, { kind: "pr", pr: { url: "https://github.com/o/r/pull/1", number: 1 } }))).toBe("PR");
  });
});

describe("closedText", () => {
  it("names the answer by kind", () => {
    const a = (kind: QueueItem["kind"], value: string, text?: string, p: Partial<QueueItem> = {}): QueueItem =>
      ticket("q1", T0, { kind, status: "answered", answer: { value, ...(text !== undefined ? { text } : {}), by: "user", via: "tab", at: min(1) }, ...p });
    expect(closedText(a("pr", "approve"))).toBe("Approved");
    expect(closedText(a("preview", "approve"))).toBe("Looks good");
    expect(closedText(a("doc", "approve"))).toBe("Looks good");
    expect(closedText(a("pr", "changes", "rename x"))).toBe("Changes requested: rename x");
    expect(closedText(a("doc", "changes", "add the sources"))).toBe("Changes requested: add the sources");
    expect(closedText(a("choice", "B", undefined, { choice: { options: [{ key: "A", label: "one" }, { key: "B", label: "two" }] } }))).toBe("B · two");
    expect(closedText(a("choice", "reply", "neither"))).toBe("neither");
    expect(closedText(a("question", "reply", "at 5 pm"))).toBe("at 5 pm");
  });
  it("an answer of images and no text says how many; with text, the text", () => {
    const img = (n: number) => Array.from({ length: n }, (_, k) => ({ name: `a1-${k + 1}.png`, path: `.choibot/uploads/screenshot-1-${k}.png` }));
    const a = (kind: QueueItem["kind"], value: string, n: number, text?: string): QueueItem =>
      ticket("q1", T0, { kind, status: "answered", answer: { value, ...(text !== undefined ? { text } : {}), by: "user", via: "tab", at: min(1), images: img(n) } });
    expect(closedText(a("question", "reply", 2))).toBe("2 files");
    expect(closedText(a("choice", "reply", 1))).toBe("1 file");
    expect(closedText(a("preview", "changes", 1))).toBe("Changes requested: 1 file");
    expect(closedText(a("question", "reply", 3, "see these"))).toBe("see these");
  });
  it("marks an auto answer with its rules", () => {
    const t = ticket("q1", T0, { status: "auto", answer: { value: "A", by: "master", via: "cli", at: min(1), ruleIds: ["r7"] }, choice: { options: [{ key: "A", label: "one" }] } });
    expect(closedText(t)).toBe("Auto (rule r7): A · one");
  });
  it("says why a ticket closed with no answer", () => {
    expect(closedText(ticket("q1", T0, { status: "withdrawn" }))).toBe("Withdrawn");
    expect(closedText(ticket("q1", T0, { status: "withdrawn", lastError: "merged" }))).toBe("PR merged");
    const gh = { url: "https://github.com/o/r/pull/7", number: 7 } as QueueItem["pr"];
    expect(closedText(ticket("q1", T0, { kind: "pr", pr: gh, status: "withdrawn", lastError: "merged" }))).toBe("PR merged");
    const branch = { local: { repo: "shop", branch: "agent/b1" } } as QueueItem["pr"];
    expect(closedText(ticket("q1", T0, { kind: "pr", pr: branch, status: "withdrawn", lastError: "merged" }))).toBe("Branch merged");
    expect(closedText(ticket("q1", T0, { status: "withdrawn", lastError: "closed" }))).toBe("PR closed");
    expect(closedText(ticket("q1", T0, { status: "withdrawn", lastError: "agent-gone" }))).toBe("Agent gone");
  });
  it("a notice closes as Done or as the typed text, with no undo, and is in no thread", () => {
    const n = ticket("q1", T0, { kind: "question", agentId: "console", createdBy: { agentId: "console", kind: "script" } });
    const said = (a: Partial<NonNullable<QueueItem["answer"]>>) => closedText({ ...n, status: "answered", answer: { value: "reply", by: "user", via: "tab", at: T0, ...a } });
    expect(kindWord(n)).toBe("Notice");
    expect(kindWord({ ...n, createdBy: { agentId: "console", kind: "console" } })).toBe("Question");
    expect(said({ value: "approve" })).toBe("Done");
    expect(said({ text: "I look at it" })).toBe("I look at it");
    const done: QueueItem = { ...n, status: "answered", answer: { value: "approve", by: "user", via: "tab", at: T0 }, closedAt: T0 };
    const gone: QueueItem = { ...n, status: "withdrawn", closedAt: T0 };
    expect([closedMark(done), closedMark(gone), closedText(gone)]).toEqual(["✓", "×", "Withdrawn"]);
    expect(canUndo(done, T0, min(10) - T0, false)).toBe(false);
    for (const i of [n, done, gone]) for (const a of ["a1", "fleet-master", "coordinator", "lead-x"]) expect(agentTickets([i], a), `${i.status} ${a}`).toEqual([]);
  });
  it("a service ticket closes in the words of what happened, with a tick for work that was done", () => {
    const at = (lastError?: string) => ticket("q1", T0, { kind: "service", status: "withdrawn", ...(lastError ? { lastError } : {}) });
    const said = (lastError?: string) => `${closedMark(at(lastError))} ${closedText(at(lastError))}`;
    expect(said(SERVICE_CLOSED.started)).toBe("✓ Started");
    expect(said(SERVICE_CLOSED.updated)).toBe("✓ Updated");
    expect(said(SERVICE_CLOSED.again)).toBe("✓ Started again");
    expect(said(SERVICE_CLOSED.installed)).toBe("× Installed, not started");
    expect(said(SERVICE_CLOSED.unfinished)).toBe("× Update not complete");
    expect(said(SERVICE_CLOSED.notNow)).toBe("× Not now");
    expect(said(SERVICE_CLOSED.replaced)).toBe("× Closed: a newer proposal replaced it");
    expect(said(SERVICE_CLOSED.stopped)).toBe("× Stopped by you");
    expect(said(SERVICE_CLOSED.removed)).toBe("× Removed");
    expect(said(SERVICE_CLOSED.gone)).toBe("× Closed: it is no longer open");
    expect(said()).toBe("× Dismissed");
  });
});

describe("closedAt and canUndo", () => {
  it("uses the answer time, else the close time", () => {
    expect(closedAt(answered("q1", T0, min(4)))).toBe(min(4));
    expect(closedAt(ticket("q1", T0, { status: "withdrawn", closedAt: min(6) }))).toBe(min(6));
  });
  it("allows an undo only inside the window, and never read-only", () => {
    const t = answered("q1", T0, min(4));
    expect(canUndo(t, min(5), 10 * 60_000, false)).toBe(true);
    expect(canUndo(t, min(15), 10 * 60_000, false)).toBe(false);
    expect(canUndo(t, min(5), 10 * 60_000, true)).toBe(false);
    expect(canUndo(ticket("q1", T0, { status: "withdrawn" }), min(5), 10 * 60_000, false)).toBe(false);
  });
  it("a pin ticket answered Pin has no undo (the page stays); one answered No has", () => {
    const pinned = answered("q1", T0, min(4), { pin: { widget: "sales" }, answer: { value: "pin", by: "user", via: "tab", at: min(4) } });
    const no = answered("q2", T0, min(4), { pin: { widget: "sales" }, answer: { value: "no", by: "user", via: "tab", at: min(4) } });
    expect(canUndo(pinned, min(5), 10 * 60_000, false)).toBe(false);
    expect(canUndo(no, min(5), 10 * 60_000, false)).toBe(true);
  });
  it("a site ticket has no undo: not after Keep, Replace or No", () => {
    const site = { id: "s00000001", files: 1, bytes: 10, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 };
    for (const value of ["keep", "replace", "no"]) {
      const t = answered("q1", T0, min(4), { kind: "site", site, answer: { value, by: "user", via: "tab", at: min(4) } });
      expect(canUndo(t, min(5), 10 * 60_000, false), value).toBe(false);
    }
    expect(kindWord(ticket("q1", T0, { kind: "site", site }))).toBe("Site");
  });
});

describe("replyShows", () => {
  const base = { canReply: true, open: false, question: false, draft: "", files: 0, note: null as string | null };
  it("a closed reply of a card opens for the line on a file left out (a drop from the chat)", () => {
    expect(replyShows(base)).toBe(false);
    expect(replyShows({ ...base, note: "a.zip: type not allowed" })).toBe(true);
    expect(replyShows({ ...base, files: 1 })).toBe(true);
    expect(replyShows({ ...base, question: true })).toBe(true);
    expect(replyShows({ ...base, canReply: false, note: "a.zip: type not allowed" })).toBe(false);
  });
});

describe("a secret ticket in the chat", () => {
  const sec = (p: Partial<QueueItem> = {}) => ticket("s1", min(0), { kind: "question", secret: { name: "WEATHER_API_KEY" }, ...p });
  it("is a Secret; it closes as Saved NAME or No; a saved secret has no Undo", () => {
    expect(kindWord(sec())).toBe("Secret");
    const saved = sec({ status: "answered", answer: { value: "saved", text: "Saved WEATHER_API_KEY", by: "user", via: "tab", at: min(1) } });
    const no = sec({ status: "answered", answer: { value: "no", by: "user", via: "tab", at: min(1) } });
    expect(closedText(saved)).toContain("Saved WEATHER_API_KEY");
    expect(closedText(no)).toContain("No");
    expect(closedText(no)).not.toContain("Saved");
    expect(canUndo(saved, min(2), 600_000, false)).toBe(false);
    expect(canUndo(no, min(2), 600_000, false)).toBe(true);
  });
});
