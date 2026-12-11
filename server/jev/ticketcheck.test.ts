// server/jev/ticketcheck.test.ts — check B of the TypeSafe checks: the ticket checks at add (page
// repeats the body; first sentence not plain; same ask as an open ticket). A fake jev only, with
// made-up tickets.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { JevRunner } from "./jev.js";
import {
  AS_IS_HINT, FLAG_TEXT, jevTicketCheck, OPEN_MAX, PLAIN_QUESTION, REPEAT_QUESTION, SAME_QUESTION,
  type OpenTicket, type TicketDraft,
} from "./ticketcheck.js";

const OPEN: OpenTicket[] = [
  { id: "q0000000a", agentId: "w-other", kind: "choice", title: "Which plan for the demo shop?", createdAt: 2 },
  { id: "q0000000b", agentId: "w-self", kind: "pr", title: "Add the price table", createdAt: 1 },
];
const T: TicketDraft = { kind: "question", title: "Pick a color for the demo button", body: "The demo button needs one color. Blue or green?",
  by: { agentId: "w-self", kind: "worker" } };

type Answers = { repeat?: number; plain?: number; same?: { choice: string; confidence: number } };
function mk(a: Answers | JevRunner, o: { ready?: boolean; hardened?: boolean; open?: OpenTicket[] | (() => Promise<OpenTicket[]>) } = {}) {
  const sent: { state: Record<string, unknown>; questions: Record<string, { type: string; instructions: string; criteria?: Record<string, string> }> }[] = [];
  const logs: string[] = [];
  let openReads = 0;
  const run: JevRunner = async (args, ms) => {
    sent.push(JSON.parse(readFileSync(args[1]!, "utf8")));
    if (typeof a === "function") return a(args, ms);
    return JSON.stringify({ answers: {
      ...(a.repeat !== undefined ? { repeat: { noul: a.repeat } } : {}),
      ...(a.plain !== undefined ? { plain: { noul: a.plain } } : {}),
      ...(a.same ? { same: a.same } : {}),
    } });
  };
  let t = 0;
  const check = jevTicketCheck({
    ready: () => o.ready ?? true,
    open: typeof o.open === "function" ? o.open : async () => { openReads++; return (o.open as OpenTicket[] | undefined) ?? OPEN; },
    hardened: () => o.hardened ?? false,
    run, now: () => (t += 40), log: (s) => logs.push(s),
  });
  return { check, sent, logs, openReads: () => openReads };
}

describe("jevTicketCheck", () => {
  it("with the switch off or jev not ready: added, no call", async () => {
    const m = mk({ plain: 0.01 }, { ready: false });
    expect(await m.check(T)).toBeNull();
    expect(m.sent).toHaveLength(0);
    expect(m.openReads()).toBe(0);
  });
  it("one call per ticket: the brainstorm's questions over the title, body, page words and open titles", async () => {
    const m = mk({ repeat: 0.1, plain: 0.9, same: { choice: "none", confidence: 0.95 } });
    expect(await m.check({ ...T, page: "<style>p{}</style><p>Blue costs <b>more</b>.</p>" })).toBeNull();
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]!.state).toEqual({
      ticket: { kind: "question", title: T.title, body: T.body, page: "Blue costs more ." },
      open: { q0000000a: "Choice: Which plan for the demo shop?", q0000000b: "PR: Add the price table" },
    });
    expect(m.sent[0]!.questions.repeat).toEqual({ type: "noul", instructions: REPEAT_QUESTION });
    expect(m.sent[0]!.questions.plain).toEqual({ type: "noul", instructions: PLAIN_QUESTION });
    expect(m.sent[0]!.questions.same).toMatchObject({ type: "choice", instructions: SAME_QUESTION });
    expect(Object.keys(m.sent[0]!.questions.same!.criteria!)).toEqual(["q0000000a", "q0000000b", "none"]);
    expect(m.logs).toEqual(["[jev] ticket check: no flag (repeat=0.10 plain=0.90 same=none@0.95, 40 ms)"]);
  });
  it("flags a page that repeats the body only when sure (p > 0.8)", async () => {
    const page = { ...T, page: "<p>The demo button needs one color.</p>" };
    expect(await mk({ repeat: 0.8, plain: 0.9 }).check(page)).toBeNull();
    expect(await mk({ repeat: 0.81, plain: 0.9 }).check(page)).toBe(`Not added (TypeSafe check): ${FLAG_TEXT.repeat} ${AS_IS_HINT}`);
  });
  it("flags a first sentence that is not plain only when sure (p < 0.2)", async () => {
    expect(await mk({ plain: 0.2 }).check(T)).toBeNull();
    expect(await mk({ plain: 0.19 }).check(T)).toBe(`Not added (TypeSafe check): ${FLAG_TEXT.plain} ${AS_IS_HINT}`);
  });
  it("flags the same ask as an open ticket only with a sure pick of an open id", async () => {
    const same = (choice: string, confidence: number) => mk({ plain: 0.9, same: { choice, confidence } }).check(T);
    expect(await same("q0000000a", 0.7)).toBe(
      `Not added (TypeSafe check): It looks like the same ask as the open ticket q0000000a ("Which plan for the demo shop?"). ${AS_IS_HINT}`);
    expect(await same("q0000000a", 0.69)).toBeNull();
    expect(await same("none", 0.99)).toBeNull();
    expect(await same("q0000000z", 0.99)).toBeNull();
  });
  it("counts each ticket it sends back (the Usage page), and no added one", async () => {
    let n = 0;
    const mkCount = (a: Answers) => jevTicketCheck({ ready: () => true, open: async () => [], hardened: () => false, log: () => {}, count: () => { n++; },
      run: async () => JSON.stringify({ answers: { ...(a.plain !== undefined ? { plain: { noul: a.plain } } : {}) } }) });
    expect(await mkCount({ plain: 0.05 })(T)).not.toBeNull();
    expect(await mkCount({ plain: 0.9 })(T)).toBeNull();
    expect(n).toBe(1);
  });
  it("puts every sure flag in one refusal", async () => {
    const m = mk({ repeat: 0.95, plain: 0.05, same: { choice: "q0000000a", confidence: 0.9 } });
    const why = await m.check({ ...T, page: "<p>x</p>" });
    expect(why).toBe(`Not added (TypeSafe check): ${FLAG_TEXT.repeat} ${FLAG_TEXT.plain} It looks like the same ask as the open ticket q0000000a ("Which plan for the demo shop?"). ${AS_IS_HINT}`);
    expect(m.logs[0]).toBe("[jev] ticket check: flags repeat,plain,same (repeat=0.95 plain=0.05 same=q0000000a@0.90, 40 ms)");
  });
  it("asks only what applies: no page, no repeat; no open ticket, no same; a pr item, no same", async () => {
    const a = mk({ plain: 0.9 }, { open: [] });
    await a.check(T);
    expect(Object.keys(a.sent[0]!.questions)).toEqual(["plain"]);
    expect(a.sent[0]!.state).toEqual({ ticket: { kind: "question", title: T.title, body: T.body } });
    const pr = mk({ plain: 0.9 });
    await pr.check({ ...T, kind: "pr" });
    expect(Object.keys(pr.sent[0]!.questions)).toEqual(["plain"]);
    expect(pr.openReads()).toBe(0);
    const none = mk({});
    expect(await none.check({ ...T, kind: "pr", body: " " })).toBeNull();
    expect(none.sent).toHaveLength(0);
  });
  it("sends the OPEN_MAX newest open titles", async () => {
    const many = Array.from({ length: OPEN_MAX + 3 }, (_, i) => ({ id: `q${String(i).padStart(8, "0")}`, agentId: "w-other", kind: "question" as const, title: `t${i}`, createdAt: i }));
    const m = mk({ plain: 0.9 }, { open: many });
    await m.check(T);
    const ids = Object.keys(m.sent[0]!.state.open as object);
    expect(ids).toHaveLength(OPEN_MAX);
    expect(ids[0]).toBe(`q${String(OPEN_MAX + 2).padStart(8, "0")}`);
  });
  it("compares only the tickets the caller may list: with strong protection, a worker or an issue agent its own", async () => {
    const ids = async (hardened: boolean, by: TicketDraft["by"]) => {
      const m = mk({ plain: 0.9, same: { choice: "none", confidence: 0.9 } }, { hardened });
      await m.check({ ...T, by });
      return Object.keys((m.sent[0]!.state.open ?? {}) as object);
    };
    expect(await ids(true, { agentId: "w-self", kind: "worker" })).toEqual(["q0000000b"]);
    expect(await ids(true, { agentId: "w-self", kind: "issue" })).toEqual(["q0000000b"]);
    expect(await ids(true, { agentId: "w-none", kind: "worker" })).toEqual([]);
    expect(await ids(true, { agentId: "lead-1", kind: "lead" })).toEqual(["q0000000a", "q0000000b"]);
    expect(await ids(true, { agentId: "master", kind: "fleet-master" })).toEqual(["q0000000a", "q0000000b"]);
    expect(await ids(false, { agentId: "w-self", kind: "worker" })).toEqual(["q0000000a", "q0000000b"]);
    // So a sure pick of another agent's ticket cannot name it to a worker.
    const m = mk({ plain: 0.9, same: { choice: "q0000000a", confidence: 0.99 } }, { hardened: true });
    expect(await m.check(T)).toBeNull();
  });
  it("fails open: an error, the time limit, bad JSON, no answer or a failed read of the queue add the ticket", async () => {
    expect(await mk(async () => { throw new Error("killed"); }).check(T)).toBeNull();
    expect(await mk(async () => "nope").check(T)).toBeNull();
    expect(await mk(async () => JSON.stringify({ answers: {} })).check(T)).toBeNull();
    expect(await mk({ plain: 0.01 }, { open: async () => { throw new Error("disk"); } }).check(T)).toBeNull();
  });
  it("logs numbers and flag names only, never ticket text", async () => {
    const m = mk({ plain: 0.05, same: { choice: "q0000000a", confidence: 0.9 } });
    await m.check(T);
    expect(m.logs.join("\n")).not.toContain("demo");
  });
  it("logs a same answer that is not \"none\" and not an open id as \"other\", never as it is", async () => {
    const m = mk({ plain: 0.9, same: { choice: "a made-up answer", confidence: 0.99 } });
    expect(await m.check(T)).toBeNull();
    expect(m.logs).toEqual(["[jev] ticket check: no flag (repeat=- plain=0.90 same=other@0.99, 40 ms)"]);
  });
});
