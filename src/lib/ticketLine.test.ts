import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import type { Shown } from "./thread";
import {
  NO_CARDS, answerSticks, afterSend, foldCards, lastMineTs, lineTickets, lineWords, nextCards, panelRows, pressLine, pressRow, rowScroll, showTicket, spoken,
  ticketPress, waits, withSeen, type CardState, type Panel,
} from "./ticketLine";

const T0 = Date.UTC(2026, 10, 10, 12, 0, 0);
const min = (n: number): number => T0 + n * 60_000;

function ticket(id: string, at: number, p: Partial<QueueItem> = {}): QueueItem {
  return {
    id, kind: "choice", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "r", area: "x",
    title: `T ${id}`, body: "", createdAt: at, updatedAt: at, status: "open", blocking: false, history: [], answerSeq: 0, ...p,
  };
}
const user = (id: string, ts: number, p: Partial<Extract<Shown, { kind: "user" }>> = {}): Shown => ({ kind: "user", id, ts, text: "hi", ...p });
const ids = (s: ReadonlySet<string>): string[] => [...s].sort();
const never = (): boolean => false;
const call = (prev: CardState, open: QueueItem[], p: { first?: number | undefined; lastMine?: number; sent?: string | null; held?: (id: string) => boolean } = {}): CardState =>
  nextCards(prev, { open, first: "first" in p ? p.first : min(0), lastMine: p.lastMine ?? 0, sent: p.sent ?? null, held: p.held ?? never });

describe("lastMineTs", () => {
  it("is the newest message of the person, not an answer line, a digest or a reminder", () => {
    const items = [user("u1", min(1)), user("u2", min(2), { via: "queue", ref: "q1" }), user("u3", min(3), { via: "events" }), user("u4", min(4), { via: "reminder" })];
    expect(lastMineTs(items)).toBe(min(1));
    expect(lastMineTs([])).toBe(0);
  });
});

describe("nextCards", () => {
  it("the newest ticket in range with no message after it is full; an older one is small", () => {
    const s = call(NO_CARDS, [ticket("q1", min(1)), ticket("q2", min(2))]);
    expect(ids(s.full)).toEqual(["q2"]);
    expect(ids(s.small)).toEqual(["q1"]);
  });

  it("a message of the person after it makes it small; an answer line, a digest and a reminder do not", () => {
    const t = ticket("q1", min(5));
    expect(ids(call(NO_CARDS, [t], { lastMine: lastMineTs([user("u", min(6))]) }).small)).toEqual(["q1"]);
    for (const via of ["queue", "events", "reminder"] as const) {
      expect(ids(call(NO_CARDS, [t], { lastMine: lastMineTs([user("u", min(6), { via })]) }).full)).toEqual(["q1"]);
    }
  });

  it("a sent message that changes makes the full one small; the first value at the start does not", () => {
    const t = ticket("q1", min(5));
    const start = call(NO_CARDS, [t], { sent: "l1" });
    expect(ids(start.full)).toEqual(["q1"]);
    expect(start.sent).toBe("l1");
    const same = call(start, [t], { sent: "l1" });
    expect(ids(same.full)).toEqual(["q1"]);
    const next = call(start, [t], { sent: "l2" });
    expect(ids(next.small)).toEqual(["q1"]);
    expect(next.full.size).toBe(0);
  });

  it("a newer ticket makes the older one small; when the newer one is answered, the older one stays small", () => {
    const q1 = ticket("q1", min(1));
    const q2 = ticket("q2", min(2));
    const a = call(NO_CARDS, [q1]);
    expect(ids(a.full)).toEqual(["q1"]);
    const b = call(a, [q1, q2]);
    expect(ids(b.full)).toEqual(["q2"]);
    expect(ids(b.small)).toEqual(["q1"]);
    const c = call(b, [q1]);
    expect(ids(c.small)).toEqual(["q1"]);
    expect(c.full.size).toBe(0);
  });

  it("a held card stays full after a sent message and after a newer ticket; small at the next call when not held", () => {
    const q1 = ticket("q1", min(1));
    const q2 = ticket("q2", min(2));
    const a = call(NO_CARDS, [q1], { sent: "l1" });
    const held = (id: string): boolean => id === "q1";
    const b = call(a, [q1], { sent: "l2", held });
    expect(ids(b.full)).toEqual(["q1"]);
    const c = call(b, [q1, q2], { sent: "l2", held });
    expect(ids(c.full)).toEqual(["q1", "q2"]);
    const d = call(c, [q1, q2], { sent: "l2" });
    expect(ids(d.full)).toEqual(["q2"]);
    expect(ids(d.small)).toEqual(["q1"]);
  });

  it("a ticket before the loaded range is small, and stays small when first moves back past it", () => {
    const t = ticket("q1", min(3));
    const a = call(NO_CARDS, [t], { first: min(5) });
    expect(ids(a.small)).toEqual(["q1"]);
    const b = call(a, [t], { first: min(0) });
    expect(ids(b.small)).toEqual(["q1"]);
    expect(b.full.size).toBe(0);
  });

  it("no loaded item: all small; nothing changed: the same object", () => {
    const t = ticket("q1", min(3));
    const a = call(NO_CARDS, [t], { first: undefined });
    expect(ids(a.small)).toEqual(["q1"]);
    expect(call(a, [t], { first: undefined })).toBe(a);
    const b = call(NO_CARDS, [t]);
    expect(call(b, [t])).toBe(b);
  });
});

describe("foldCards", () => {
  it("makes a held full card small too; nextCards keeps it small", () => {
    const t = ticket("q1", min(1));
    const a = call(NO_CARDS, [t]);
    const f = foldCards(a, ["q1"]);
    expect(ids(f.small)).toEqual(["q1"]);
    expect(f.full.size).toBe(0);
    expect(ids(call(f, [t], { held: (id) => id === "q1" }).small)).toEqual(["q1"]);
    expect(foldCards(f, ["q1"])).toBe(f);
  });
});

describe("a card with a half answer that the chat wrote past", () => {
  it("is in the line, and no later call makes it a card again", () => {
    const open = [ticket("q1", min(1)), ticket("q2", min(2))];
    const held = (): boolean => true;
    const seen = call(NO_CARDS, open, { held });
    expect(lineTickets(open, seen.full).map((i) => i.id)).toEqual(["q1"]);
    const next = call(foldCards(seen, ["q2"]), open, { held });
    expect(ids(next.full)).toEqual([]);
    expect(lineTickets(open, next.full).map((i) => i.id)).toEqual(["q1", "q2"]);
  });
});

describe("spoken", () => {
  it("says what the blue dot shows", () => {
    expect(spoken("5 open tickets", true)).toBe("5 open tickets, an agent waits");
    expect(spoken("Open ticket: T", false)).toBe("Open ticket: T");
  });
});

describe("lineTickets", () => {
  it("lists the ones that wait first, then the oldest; without the full ones", () => {
    const open = [ticket("q1", min(1)), ticket("q2", min(2), { blocking: true }), ticket("q3", min(3), { kind: "deploy" }), ticket("q4", min(4)), ticket("q5", min(0))];
    expect(waits(open[1])).toBe(true);
    expect(waits(open[0])).toBe(false);
    expect(lineTickets(open, new Set(["q4"])).map((i) => i.id)).toEqual(["q2", "q3", "q5", "q1"]);
  });
});

describe("lineWords", () => {
  const rows = (n: number): QueueItem[] => Array.from({ length: n }, (_, k) => ticket(`q${k}`, min(k)));
  it("is the title for one row, also with no open ticket", () => {
    expect(lineWords(rows(1), 1)).toBe("T q0");
    expect(lineWords(rows(1), 0)).toBe("T q0");
  });
  it("counts the open tickets for more rows", () => {
    expect(lineWords(rows(5), 5)).toBe("5 open tickets");
    expect(lineWords(rows(2), 1)).toBe("1 open ticket");
    expect(lineWords(rows(2), 0)).toBe("No open tickets");
  });
});

describe("panel", () => {
  const one = [ticket("q1", min(1))];
  const three = [ticket("q1", min(1)), ticket("q2", min(2)), ticket("q3", min(3))];
  it("pressLine opens with the row of a single ticket, with no row for more, and closes an open panel", () => {
    expect(pressLine(null, one)).toEqual({ row: "q1", seen: ["q1"] });
    expect(pressLine(null, three)).toEqual({ row: null, seen: ["q1", "q2", "q3"] });
    expect(pressLine({ row: null, seen: ["q1"] }, one)).toBeNull();
  });
  it("pressRow opens a row, closes the other, and closes the open one", () => {
    const p: Panel = { row: null, seen: ["q1", "q2"] };
    const a = pressRow(p, "q1");
    expect(a?.row).toBe("q1");
    expect(pressRow(a, "q2")?.row).toBe("q2");
    expect(pressRow(a, "q1")?.row).toBeNull();
  });
  it("showTicket opens the panel at the ticket, from closed and from another row", () => {
    expect(showTicket(null, "q2")).toEqual({ row: "q2", seen: ["q2"] });
    expect(showTicket({ row: "q1", seen: ["q1"] }, "q2")).toEqual({ row: "q2", seen: ["q1", "q2"] });
  });
  it("withSeen adds the new tickets, and is the same object when nothing is new", () => {
    const p: Panel = { row: null, seen: ["q1"] };
    expect(withSeen(p, one)).toBe(p);
    expect(withSeen(p, three)?.seen).toEqual(["q1", "q2", "q3"]);
    expect(withSeen(null, three)).toBeNull();
  });
  it("panelRows keeps an answered and a withdrawn ticket it showed, and leaves out a gone one", () => {
    const p: Panel = { row: null, seen: ["q1", "q2", "q9"] };
    const tickets = [ticket("q1", min(1), { status: "answered" }), ticket("q2", min(2), { status: "withdrawn" }), ticket("q3", min(3))];
    const line = lineTickets([tickets[2]], new Set());
    expect(panelRows(p, tickets, line).map((i) => i.id)).toEqual(["q1", "q2", "q3"]);
    expect(panelRows(null, tickets, line)).toEqual([]);
  });
  it("panelRows puts a new ticket in at its place", () => {
    const old = ticket("q1", min(1));
    const fresh = ticket("q0", min(0));
    const p: Panel = { row: null, seen: ["q1"] };
    expect(panelRows(p, [old, fresh], lineTickets([old, fresh], new Set())).map((i) => i.id)).toEqual(["q0", "q1"]);
  });
  it("afterSend closes a panel with no open ticket left, and keeps it with one", () => {
    const p: Panel = { row: "q1", seen: ["q1"] };
    expect(afterSend(p, [])).toBeNull();
    expect(afterSend(p, one)).toBe(p);
    expect(afterSend(null, [])).toBeNull();
  });
});

describe("ticketPress", () => {
  const tickets = [ticket("q1", min(1)), ticket("q2", min(1), { status: "answered" }), ticket("q3", min(1), { status: "snoozed", snoozedUntil: min(90) }), ticket("q4", min(1), { agentId: "a2" })];
  const press = (id: string, thread = true, list = tickets): string => ticketPress({ id, tickets: list, now: min(5), thread });
  it("goes to the panel for an open ticket of this agent", () => {
    expect(press("q1")).toBe("panel");
  });
  it("goes to the Queue for an answered, snoozed or unknown ticket, and when the thread is not shown", () => {
    expect(press("q2")).toBe("queue");
    expect(press("q3")).toBe("queue");
    expect(press("q9")).toBe("queue");
    expect(press("q1", false)).toBe("queue");
  });
});

describe("answerSticks", () => {
  it("sticks only when the text keeps room", () => {
    expect(answerSticks(150, 387)).toBe(true);
    expect(answerSticks(300, 387)).toBe(false);
    expect(answerSticks(10, 0)).toBe(false);
  });
});

describe("rowScroll", () => {
  const box = { top: 100, bottom: 500 };
  it("does not move the panel when the row that opens is in view", () => {
    expect(rowScroll({ top: 140, bottom: 380 }, box)).toBe(0);
  });
  it("shows the end of the row, but never goes past its head", () => {
    expect(rowScroll({ top: 400, bottom: 620 }, box)).toBe(120);
    expect(rowScroll({ top: 180, bottom: 900 }, box)).toBe(80);
  });
  it("goes back to the head of a row that is above the view", () => {
    expect(rowScroll({ top: 40, bottom: 300 }, box)).toBe(-60);
  });
});
