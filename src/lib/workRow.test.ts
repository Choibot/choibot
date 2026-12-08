import { describe, expect, it } from "vitest";
import type { Nest, NestWorker, Strip, WorkRow, WorkView } from "../../server/chief/work/types";
import { clockText } from "./accounts";
import { answeredStrips, cardFace, heldStrips, laterOpen, nestPrs, stripLine, waitCount, waitingStrips, workerWord } from "./workRow";

const DAY = 86_400_000;
const NOW = new Date(2026, 10, 29, 12, 0, 0).getTime();

const strip = (o: Partial<Strip> & { id: string }): Strip => ({ title: "Pick the paper size", kind: "turn", at: NOW, ...o });
const worker = (o: Partial<NestWorker> & { id: string }): NestWorker =>
  ({ label: "w", open: true, dot: "run", word: "running", held: false, tickets: [], ...o });
const nest = (o: Partial<Nest> = {}): Nest => ({ state: "quiet", own: [], workers: [], prs: [], ...o });
const row = (o: Partial<WorkRow> = {}): WorkRow => ({
  id: "w1", title: "Item", origin: "lead", group: "waits", stage: "you", stepAt: 0, order: 0, line: "the line", facts: "f", lateDays: 0,
  links: { tickets: [], agents: [], prs: [] }, openWorkers: 0, ...o,
});

describe("waitingStrips", () => {
  it("turn by at (oldest first), then snoozed by until, own and workers together", () => {
    const n = nest({
      own: [strip({ id: "t2", at: NOW - 5 }), strip({ id: "s2", kind: "snoozed", until: NOW + 9 }), strip({ id: "a", kind: "answered" })],
      workers: [worker({ id: "x", tickets: [strip({ id: "t1", at: NOW - 9 }), strip({ id: "s1", kind: "snoozed", until: NOW + 1 })] })],
    });
    expect(waitingStrips(n).map((s) => s.id)).toEqual(["t1", "t2", "s1", "s2"]);
    expect(waitingStrips(undefined)).toEqual([]);
  });
  it("a ticket on hold does not wait: it is in heldStrips (oldest first), never in waitingStrips", () => {
    const n = nest({
      own: [strip({ id: "h2", kind: "hold", at: NOW - 2 }), strip({ id: "t" })],
      workers: [worker({ id: "x", tickets: [strip({ id: "h1", kind: "hold", at: NOW - 7 }), strip({ id: "s", kind: "snoozed", until: NOW + 1 })] })],
    });
    expect(waitingStrips(n).map((s) => s.id)).toEqual(["t", "s"]);
    expect(heldStrips(n).map((s) => s.id)).toEqual(["h1", "h2"]);
    expect(heldStrips(undefined)).toEqual([]);
  });
});

describe("answeredStrips", () => {
  it("keeps the order: own first, then by worker", () => {
    const n = nest({
      own: [strip({ id: "o", kind: "answered" }), strip({ id: "t" })],
      workers: [worker({ id: "x", tickets: [strip({ id: "w1", kind: "answered" })] }), worker({ id: "y", tickets: [strip({ id: "w2", kind: "answered" })] })],
    });
    expect(answeredStrips(n).map((s) => s.id)).toEqual(["o", "w1", "w2"]);
    expect(answeredStrips(undefined)).toEqual([]);
  });
});

describe("nestPrs", () => {
  it("lists each worker's pr, then n.prs, one per url", () => {
    const a = { url: "u/1", number: 1, state: "open" as const }, b = { url: "u/2", number: 2, state: "open" as const };
    const n = nest({ workers: [worker({ id: "x", pr: a }), worker({ id: "y" })], prs: [a, b] });
    expect(nestPrs(n)).toEqual([a, b]);
    expect(nestPrs(undefined)).toEqual([]);
  });
});

describe("workerWord", () => {
  it("maps closed, held, dots", () => {
    expect(workerWord(worker({ id: "a", open: false }))).toBe("closed");
    expect(workerWord(worker({ id: "a", held: true, dot: "err" }))).toBe("held");
    expect(workerWord(worker({ id: "a", dot: "run" }))).toBe("runs");
    expect(workerWord(worker({ id: "a", dot: "err" }))).toBe("error");
    expect(workerWord(worker({ id: "a", dot: "ok" }))).toBe("done");
    expect(workerWord(worker({ id: "a", dot: "idle" }))).toBe("idle");
    expect(workerWord(worker({ id: "a", dot: "turn" }))).toBe("idle");
  });
});

describe("stripLine", () => {
  it("turn with age, snoozed with clock, answered plain", () => {
    expect(stripLine(strip({ id: "a" }), NOW)).toBe("Pick the paper size");
    expect(stripLine(strip({ id: "a", at: NOW - DAY }), NOW)).toBe("Pick the paper size · 1 day");
    expect(stripLine(strip({ id: "a", at: NOW - 3 * DAY }), NOW)).toBe("Pick the paper size · 3 days");
    const until = NOW + 3600_000;
    expect(stripLine(strip({ id: "a", kind: "snoozed", until }), NOW)).toBe(`Pick the paper size · snoozed until ${clockText(until, NOW)}`);
    expect(stripLine(strip({ id: "a", kind: "answered", word: "yes" }), NOW)).toBe("Pick the paper size");
  });
  it("snoozed with no until: title · snoozed", () => {
    expect(stripLine(strip({ id: "a", kind: "snoozed" }), NOW)).toBe("Pick the paper size · snoozed");
  });
  it("on hold: title · on hold, no age", () => {
    expect(stripLine(strip({ id: "a", kind: "hold", at: NOW - 3 * DAY }), NOW)).toBe("Pick the paper size · on hold");
  });
});

describe("cardFace: waits", () => {
  it("a turn ticket: the title, the ticket id, no age", () => {
    const r = row({ nest: nest({ own: [strip({ id: "q1", at: NOW - 3 * DAY })] }) });
    expect(cardFace(r, NOW)).toEqual({ kind: "ticket", ticket: "q1", text: "Pick the paper size" });
  });
  it("2 turn tickets: the older one + 1 more", () => {
    const r = row({ nest: nest({ own: [strip({ id: "new", title: "New", at: NOW }), strip({ id: "old", title: "Old", at: NOW - 2 * DAY })] }) });
    expect(cardFace(r, NOW)).toEqual({ kind: "ticket", ticket: "old", text: "Old · 1 more" });
  });
  it("turn + snoozed: the turn one wins, the snoozed one counts in more", () => {
    const r = row({ nest: nest({ own: [strip({ id: "s", kind: "snoozed", until: NOW + 5 }), strip({ id: "t", title: "Turn" })] }) });
    expect(cardFace(r, NOW)).toEqual({ kind: "ticket", ticket: "t", text: "Turn · 1 more" });
  });
  it("a worker's ticket counts as the item's", () => {
    const r = row({ nest: nest({ workers: [worker({ id: "x", tickets: [strip({ id: "wq", title: "Which glue?" })] })] }) });
    expect(cardFace(r, NOW)).toEqual({ kind: "ticket", ticket: "wq", text: "Which glue?" });
  });
  it("a pull request ticket: the merge words, with and without a number", () => {
    const r = row({ nest: nest({ own: [strip({ id: "p", at: NOW - DAY, prNumber: 412 })] }) });
    expect(cardFace(r, NOW)).toEqual({ kind: "ticket", ticket: "p", text: "Pull request #412 waits for your merge" });
    const r2 = row({ nest: nest({ own: [strip({ id: "p", prNumber: null }), strip({ id: "q" })] }) });
    expect(cardFace(r2, NOW)).toMatchObject({ kind: "ticket", text: "A pull request waits for your merge · 1 more" });
  });
  it("only snoozed: the first to end, + N more", () => {
    const u1 = NOW + 3600_000, u2 = NOW + 7200_000;
    const r = row({ nest: nest({ own: [strip({ id: "b", kind: "snoozed", until: u2 }), strip({ id: "a", kind: "snoozed", until: u1 })] }) });
    expect(cardFace(r, NOW)).toEqual({ kind: "snoozed", text: `Snoozed until ${clockText(u1, NOW)} · 1 more` });
  });
  it("snoozed with no until", () => {
    expect(cardFace(row({ nest: nest({ own: [strip({ id: "a", kind: "snoozed" })] }) }), NOW)).toEqual({ kind: "snoozed", text: "Snoozed" });
  });
  it("no strip in the nest, or no nest: the server line with the blue dot; none when it is empty", () => {
    expect(cardFace(row({ nest: nest() }), NOW)).toEqual({ kind: "line", dot: "turn", text: "the line" });
    expect(cardFace(row(), NOW)).toEqual({ kind: "line", dot: "turn", text: "the line" });
    expect(cardFace(row({ line: "" }), NOW)).toEqual({ kind: "none" });
  });
});

describe("cardFace: work", () => {
  let seq = 0;
  const w = (o: Partial<Parameters<typeof worker>[0]> = {}) => worker({ id: `w${++seq}`, label: `L${seq}`, ...o });
  const work = (n: Nest | undefined, o: Partial<WorkRow> = {}) => row({ group: "work", nest: n, ...o });
  const face = (n: Nest | undefined, o: Partial<WorkRow> = {}) => cardFace(work(n, o), NOW);
  it("one open worker: its dot and label, the pull request number", () => {
    const a = w({ label: "Counter", pr: { url: "u/9", number: 9, state: "open" } });
    expect(face(nest({ state: "runs", workers: [a] }))).toEqual({
      kind: "workers", workers: [{ id: a.id, label: "Counter", dot: "runs" }], more: 0, pr: 9,
    });
  });
  it("the dot of each state: held, error, idle, done", () => {
    const dots = (x: NestWorker) => (face(nest({ workers: [x] })) as { workers: { dot: string }[] }).workers[0]!.dot;
    expect(dots(w({ held: true, dot: "err" }))).toBe("held");
    expect(dots(w({ dot: "err" }))).toBe("error");
    expect(dots(w({ dot: "idle" }))).toBe("idle");
    expect(dots(w({ dot: "turn" }))).toBe("idle");
    expect(dots(w({ dot: "ok" }))).toBe("done");
  });
  it("2 open workers: both, no more", () => {
    const f = face(nest({ workers: [w({ label: "A" }), w({ label: "B", dot: "idle" })] }));
    expect(f).toMatchObject({ kind: "workers", more: 0, pr: null });
    expect((f as { workers: { label: string }[] }).workers.map((x) => x.label)).toEqual(["A", "B"]);
  });
  it("3 and 5 open workers: the first 2 in nest order, + the rest", () => {
    const three = face(nest({ workers: [w({ label: "A" }), w({ label: "B" }), w({ label: "C" })] }));
    expect(three).toMatchObject({ kind: "workers", more: 1 });
    expect((three as { workers: { label: string }[] }).workers.map((x) => x.label)).toEqual(["A", "B"]);
    const five = face(nest({ workers: [w({ label: "A" }), w({ label: "B", held: true }), w(), w(), w()] }));
    expect(five).toMatchObject({ kind: "workers", more: 3 });
    expect((five as { workers: { label: string; dot: string }[] }).workers).toEqual([
      expect.objectContaining({ label: "A", dot: "runs" }), expect.objectContaining({ label: "B", dot: "held" }),
    ]);
  });
  it("closed workers do not show and do not count", () => {
    const f = face(nest({ workers: [w({ label: "Gone", open: false }), w({ label: "Here", dot: "idle" })] }));
    expect(f).toMatchObject({ kind: "workers", more: 0, workers: [{ label: "Here", dot: "idle" }] });
  });
  it("the pull request number: the first one with a number, from a worker or from nest.prs", () => {
    const noNum = { url: "u/x", number: null, state: "open" as const };
    expect(face(nest({ workers: [w({ pr: noNum })] }))).toMatchObject({ pr: null });
    expect(face(nest({ workers: [w({ pr: noNum })], prs: [{ url: "u/4", number: 4, state: "merged" }] }))).toMatchObject({ pr: 4 });
    expect(face(nest({ workers: [w(), w({ pr: { url: "u/7", number: 7, state: "open" } })], prs: [{ url: "u/4", number: 4, state: "open" }] }))).toMatchObject({ pr: 7 });
  });
  it("no open worker: the server line with the dot of the nest state; none when the line is empty", () => {
    expect(face(nest({ state: "runs", workers: [w({ open: false })] }))).toEqual({ kind: "line", dot: "runs", text: "the line" });
    expect(face(nest({ state: "held" }))).toEqual({ kind: "line", dot: "held", text: "the line" });
    expect(face(nest({ state: "quiet" }))).toEqual({ kind: "line", dot: "idle", text: "the line" });
    expect(face(undefined)).toEqual({ kind: "line", dot: "idle", text: "the line" });
    expect(face(nest(), { line: "" })).toEqual({ kind: "none" });
  });
  it("a late item: no late words in line 2", () => {
    expect(JSON.stringify(face(nest({ workers: [w()] }), { lateDays: 3 }))).not.toContain("step");
    expect(JSON.stringify(face(nest(), { lateDays: 3 }))).not.toContain("step");
  });
});

describe("cardFace: next and done", () => {
  it("no line 2", () => {
    expect(cardFace(row({ group: "next", lateDays: 3 }), NOW)).toEqual({ kind: "none" });
    expect(cardFace(row({ group: "done", line: "Done on Mon" }), NOW)).toEqual({ kind: "none" });
  });
});

describe("waitCount", () => {
  it("leaves out a snoozed row; a waits row with no strip counts", () => {
    const turn = row({ id: "a", nest: nest({ own: [strip({ id: "t" })] }) });
    const snz = row({ id: "b", nest: nest({ own: [strip({ id: "s", kind: "snoozed", until: NOW + 3600_000 })] }) });
    const bare = row({ id: "c", line: "" });
    const v = { area: "a", count: 3, waits: [turn, snz, bare], sort: [], work: [], next: [], done: [], notWork: [], goalDone: {} } as WorkView;
    // The list passes its own clock (one read per render); with none, waitCount reads Date.now().
    expect(waitCount(v, NOW)).toBe(2);
    expect(waitCount(v)).toBe(2);
    expect(waitCount(null, NOW)).toBe(0);
  });
  it("a ticket on hold is no ticket that waits: not in the card, not in more, not in the count", () => {
    const until = NOW + 3600_000;
    const turn = row({ id: "a", nest: nest({ own: [strip({ id: "h", kind: "hold", at: NOW - 9 }), strip({ id: "t", title: "Turn" })] }) });
    const snz = row({ id: "b", nest: nest({ own: [strip({ id: "h2", kind: "hold" }), strip({ id: "s", kind: "snoozed", until })] }) });
    expect(cardFace(turn, NOW)).toEqual({ kind: "ticket", ticket: "t", text: "Turn" });
    expect(cardFace(snz, NOW)).toEqual({ kind: "snoozed", text: `Snoozed until ${clockText(until, NOW)}` });
    const held = row({ id: "c", group: "work", nest: nest({ own: [strip({ id: "h3", kind: "hold" })] }) });
    const v = { area: "a", count: 3, waits: [turn, snz], sort: [], work: [held], next: [], done: [], notWork: [], goalDone: {} } as WorkView;
    expect(waitCount(v, NOW)).toBe(1);
  });
});

describe("laterOpen", () => {
  const view = (waits: WorkRow[], work: WorkRow[]) => ({ area: "a", count: 0, waits, sort: [], work, next: [row({ id: "n" })], done: [], notWork: [], goalDone: {} }) as WorkView;
  it("before a press: closed under a card, open when no card stands above it", () => {
    expect(laterOpen(null, view([row({ id: "a" })], []))).toBe(false);
    expect(laterOpen(null, view([], [row({ id: "b" })]))).toBe(false);
    expect(laterOpen(null, view([], []))).toBe(true);
  });
  it("after a press: the person's choice stays", () => {
    expect(laterOpen(false, view([], []))).toBe(false);
    expect(laterOpen(true, view([row({ id: "a" })], []))).toBe(true);
  });
});
