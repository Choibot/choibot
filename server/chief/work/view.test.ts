import { describe, expect, it } from "vitest";
import { closedText } from "../../../src/lib/threadTickets.js";
import { waitCount } from "../../../src/lib/workRow.js";
import type { AgentRecord } from "../../agents/store.js";
import { closedMerged } from "../queue/lines.js";
import type { QueueItem } from "../queue/types.js";
import { addItem, doneItem, dropItem, emptyFile, linkRef, prune, setItem } from "./ops.js";
import { contextText, DAY_MS } from "./text.js";
import type { Facts, WorkFile, WorkRow, WorkView } from "./types.js";
import { deriveView, groupOf, linkedPrUrls, linkedTickets, ownTickets, stageOf, unsorted } from "./view.js";

const LEAD = "lead-console";
// 29 Nov 2026, noon local time.
const NOW = new Date(2026, 10, 29, 12, 0, 0).getTime();
const PR = "https://github.com/o/r/pull/201";

const ticket = (o: Partial<QueueItem> & { id: string }): QueueItem => ({
  kind: "question", agentId: LEAD, createdBy: { agentId: LEAD, kind: "lead" }, repo: "r", area: "console",
  title: "Plan and spec", body: "", createdAt: NOW, updatedAt: NOW, status: "open", blocking: false, history: [], answerSeq: 0, ...o,
});
const agent = (o: Partial<AgentRecord> & { id: string }): AgentRecord =>
  ({ label: "worker", repo: "r", worktree: "/w", branch: "b", baseBranch: "main", sessionId: null, hookToken: "t", status: "running", createdAt: 0, ...o }) as AgentRecord;
const facts = (o: Partial<Facts> = {}): Facts => ({ leadId: LEAD, now: NOW, tickets: [], agents: [], ...o });
const ok = (r: ReturnType<typeof addItem>): WorkFile => { if ("error" in r) throw new Error(r.error); return r.file; };
const base = (since = 0): WorkFile => ({ ...emptyFile(since), since });
const withItem = (o: Partial<Parameters<typeof addItem>[1]> = {}, f = base()): WorkFile =>
  ok(addItem(f, { title: "Item", origin: "lead", now: NOW, ...o }));
const link = (f: WorkFile, ref: string): WorkFile => ok(linkRef(f, "w1", ref, NOW));

describe("groupOf", () => {
  it("is next with no links", () => {
    expect(groupOf(withItem().items[0]!, facts())).toBe("next");
  });
  it("is waits for an open or snoozed linked ticket", () => {
    const f = link(withItem(), "q1a2b3c4d");
    expect(groupOf(f.items[0]!, facts({ tickets: [ticket({ id: "q1a2b3c4d" })] }))).toBe("waits");
    expect(groupOf(f.items[0]!, facts({ tickets: [ticket({ id: "q1a2b3c4d", status: "snoozed" })] }))).toBe("waits");
    expect(groupOf(f.items[0]!, facts({ tickets: [ticket({ id: "q1a2b3c4d", status: "answered" })] }))).toBe("next");
  });
  it("is work for a linked agent that is not closed", () => {
    const f = link(withItem(), "agent-1");
    expect(groupOf(f.items[0]!, facts({ agents: [agent({ id: "agent-1" })] }))).toBe("work");
    expect(groupOf(f.items[0]!, facts({ agents: [agent({ id: "agent-1", closedAt: 5 })] }))).toBe("next");
  });
  it("puts waits before work", () => {
    const f = link(link(withItem(), "agent-1"), "q1a2b3c4d");
    expect(groupOf(f.items[0]!, facts({ agents: [agent({ id: "agent-1" })], tickets: [ticket({ id: "q1a2b3c4d" })] }))).toBe("waits");
  });
  it("a ticket on hold does not make an item wait: next with no open worker, work with one", () => {
    const held = ticket({ id: "q1a2b3c4d", status: "snoozed", backlog: { at: NOW - 5 } });
    const f = link(withItem(), "q1a2b3c4d");
    expect(groupOf(f.items[0]!, facts({ tickets: [held] }))).toBe("next");
    const w = link(f, "agent-1");
    expect(groupOf(w.items[0]!, facts({ tickets: [held], agents: [agent({ id: "agent-1" })] }))).toBe("work");
    expect(groupOf(w.items[0]!, facts({ tickets: [held], agents: [agent({ id: "agent-1", closedAt: 5 })] }))).toBe("next");
    // Another ticket that waits still makes the item wait.
    const two = link(f, "q2a2b3c4d");
    expect(groupOf(two.items[0]!, facts({ tickets: [held, ticket({ id: "q2a2b3c4d" })] }))).toBe("waits");
  });
  it("is done for a done or dropped item", () => {
    const f = ok(doneItem(withItem(), "w1", { by: "user", now: NOW }));
    expect(groupOf(f.items[0]!, facts())).toBe("done");
    expect(groupOf(ok(dropItem(withItem(), "w1", { by: "user", now: NOW })).items[0]!, facts())).toBe("done");
  });
});

describe("links", () => {
  it("finds tickets of a linked agent and pr tickets of a linked pr or an agent's pr", () => {
    const tickets = [
      ticket({ id: "q0000000a", agentId: "agent-1" }),
      ticket({ id: "q0000000b", kind: "pr", agentId: "agent-9", pr: { url: PR, number: 201 } }),
      ticket({ id: "q0000000c", kind: "pr", agentId: "agent-9", pr: { url: "https://github.com/o/r/pull/5", number: 5 } }),
      ticket({ id: "q0000000d" }),
    ];
    const f1 = link(withItem(), "agent-1");
    const fa = facts({ tickets, agents: [agent({ id: "agent-1", prUrl: "https://github.com/o/r/pull/5" })] });
    expect(linkedTickets(f1.items[0]!, fa).map((t) => t.id).sort()).toEqual(["q0000000a", "q0000000c"]);
    expect(linkedPrUrls(f1.items[0]!, fa)).toEqual(["https://github.com/o/r/pull/5"]);
    const f2 = link(withItem(), PR);
    expect(linkedTickets(f2.items[0]!, fa).map((t) => t.id)).toEqual(["q0000000b"]);
  });
  it("own tickets: the lead's and its workers'", () => {
    const tickets = [ticket({ id: "q0000000a" }), ticket({ id: "q0000000b", agentId: "w1" }), ticket({ id: "q0000000c", agentId: "x" })];
    const fa = facts({ tickets, agents: [agent({ id: "w1", spawnedBy: LEAD }), agent({ id: "x", spawnedBy: "lead-other" })] });
    expect(ownTickets(fa).map((t) => t.id)).toEqual(["q0000000a", "q0000000b"]);
  });
});

describe("unsorted", () => {
  const answered = (id: string, at: number, o: Partial<QueueItem> = {}): QueueItem =>
    ticket({ id, status: "answered", answer: { value: "A", by: "user", via: "tab", at }, ...o });
  it("takes answered, non-pr tickets answered after since, not sorted, not linked", () => {
    const since = NOW - 5 * DAY_MS;
    const tickets = [
      answered("q0000000a", NOW - DAY_MS),
      answered("q0000000b", since - 1),
      answered("q0000000c", NOW - DAY_MS, { kind: "pr", pr: { url: PR, number: 201 } }),
      answered("q0000000d", NOW - DAY_MS),
      answered("q0000000e", NOW - DAY_MS),
      answered("q0000000f", NOW - DAY_MS, { agentId: "elsewhere" }),
      ticket({ id: "q0000000g" }),
    ];
    let f = withItem({}, base(since));
    f = link(f, "q0000000d");
    f = { ...f, sorted: { q0000000e: { dismissed: { line: "x", at: NOW } } } };
    expect(unsorted(f, facts({ tickets })).map((t) => t.id)).toEqual(["q0000000a"]);
  });
  it("a notice of a script is in no lead's list, also when it is answered, and also in the area `notice`", () => {
    const from = { agentId: "console", createdBy: { agentId: "console", kind: "script" as const }, repo: "script/notice", area: "script/notice" };
    const tickets = [
      ticket({ id: "q0000000a", ...from }),
      answered("q0000000b", NOW - DAY_MS, { ...from, answer: { value: "approve", by: "user", via: "tab", at: NOW - DAY_MS } }),
      answered("q0000000c", NOW - DAY_MS, { ...from, answer: { value: "reply", text: "I look at it", by: "user", via: "telegram", at: NOW - DAY_MS } }),
      ticket({ id: "q0000000d", ...from, status: "withdrawn" }),
      answered("q0000000e", NOW - DAY_MS),
    ];
    for (const leadId of [LEAD, "lead-notice"]) {
      const fa = facts({ leadId, tickets, agents: [agent({ id: "w1", spawnedBy: leadId })] });
      const own = leadId === LEAD ? ["q0000000e"] : [];
      expect(ownTickets(fa).map((t) => t.id)).toEqual(own);
      expect(unsorted(withItem(), fa).map((t) => t.id)).toEqual(own);
      const v = deriveView("notice", withItem(), fa);
      expect(v.sort.map((r) => r.ticket)).toEqual(own);
      expect(v.next.map((r) => r.id)).toEqual(["w1"]);
    }
  });
  it("a lead that links the id of a notice by hand sees its id, its title and its state at that item, not its text", () => {
    const notice = (o: Partial<QueueItem> = {}): QueueItem =>
      ticket({ id: "q0000000a", agentId: "console", createdBy: { agentId: "console", kind: "script" }, repo: "script/notice", area: "script/notice", title: "Disk", body: "SECRET-TEXT", ...o });
    const f = link(withItem(), "q0000000a");
    const open = deriveView("notice", f, facts({ tickets: [notice()] }));
    expect(open.waits.map((r) => r.links.tickets)).toEqual([[{ id: "q0000000a", title: "Disk", status: "open" }]]);
    const done = deriveView("notice", f, facts({ tickets: [notice({ status: "answered", answer: { value: "approve", by: "user", via: "tab", at: NOW } })] }));
    expect([done.next.map((r) => r.id), done.sort]).toEqual([["w1"], []]);
    expect(JSON.stringify([open, done])).not.toContain("SECRET-TEXT");
  });
});

describe("deriveView", () => {
  it("writes the page lines", () => {
    const d28 = new Date(2026, 10, 28, 9).getTime();
    const tickets = [
      ticket({ id: "q0000000a", createdAt: NOW }),
      ticket({ id: "q0000000b", createdAt: d28 }),
      ticket({ id: "q0000000c", kind: "pr", agentId: "agent-1", pr: { url: PR, number: 201 } }),
    ];
    let f = base();
    f = ok(addItem(f, { title: "one", origin: "lead", now: NOW }));
    f = ok(addItem(f, { title: "two", origin: "lead", now: NOW }));
    f = ok(addItem(f, { title: "three", origin: "lead", now: NOW }));
    f = ok(addItem(f, { title: "four", origin: "lead", now: NOW }));
    f = ok(linkRef(f, "w1", "q0000000a", NOW));
    f = ok(linkRef(f, "w2", "q0000000b", NOW));
    f = ok(linkRef(f, "w3", "agent-1", NOW));
    const fa = facts({ tickets, agents: [agent({ id: "agent-1" }), agent({ id: "agent-2" })] });
    const v = deriveView("console", f, fa);
    // w1 and w2 wait (their tickets are open); w3 works with a pr ticket via its agent (open) -> waits too
    expect(v.waits.find((r) => r.id === "w1")!.line).toBe("Ticket “Plan and spec” · asked today");
    expect(v.waits.find((r) => r.id === "w2")!.line).toBe("Ticket “Plan and spec” · asked on 28 Nov");
    expect(v.next.map((r) => r.id)).toEqual(["w4"]);
  });
  it("work lines", () => {
    let f = link(withItem(), "agent-1");
    f = link(f, "agent-2");
    const fa = facts({ agents: [agent({ id: "agent-1" }), agent({ id: "agent-2" })] });
    expect(deriveView("c", f, fa).work[0]!.line).toBe("2 workers at work · no pull request yet");
    const one = link(withItem(), "agent-1");
    const pr = ticket({ id: "q0000000c", kind: "pr", status: "answered", agentId: "elsewhere", pr: { url: PR, number: 201 } });
    const r = deriveView("c", link(one, PR), facts({ agents: [agent({ id: "agent-1" })], tickets: [pr] })).work[0]!;
    expect(r.line).toBe("1 worker at work · pull request #201");
    expect(r.openWorkers).toBe(1);
  });
  it("next lines", () => {
    const d28 = new Date(2026, 10, 28, 9).getTime();
    const mk = (o: Parameters<typeof addItem>[1]) => deriveView("c", ok(addItem(base(), o)), facts()).next[0]!.line;
    expect(mk({ title: "t", note: "my note", origin: "lead", now: d28 })).toBe("my note");
    expect(mk({ title: "t", origin: "lead", decidedAt: d28, now: NOW })).toBe("You decided it on 28 Nov");
    expect(mk({ title: "t", origin: "user", now: d28 })).toBe("You added it on 28 Nov");
    expect(mk({ title: "t", origin: "lead", now: d28 })).toBe("Added on 28 Nov");
  });
  it("done lines and the 7 day window", () => {
    const mkDone = (o: Parameters<typeof doneItem>[2]) => deriveView("c", ok(doneItem(withItem(), "w1", o)), facts()).done[0]!.line;
    expect(mkDone({ by: "console", line: "Pull request #199 merged", now: NOW })).toBe("Pull request #199 merged");
    expect(mkDone({ by: "lead", line: "shipped", now: NOW })).toBe("Done: shipped");
    const dr = (o: Parameters<typeof dropItem>[2]) => deriveView("c", ok(dropItem(withItem(), "w1", o)), facts()).done[0]!.line;
    expect(dr({ by: "user", now: NOW })).toBe("Dropped by you");
    expect(dr({ by: "lead", line: "no need", now: NOW })).toBe("Dropped: no need");
    expect(deriveView("c", ok(dropItem(withItem(), "w1", { by: "user", now: NOW })), facts()).done[0]!.dropped).toBe(true);
    expect(deriveView("c", ok(doneItem(withItem(), "w1", { by: "user", now: NOW })), facts()).done[0]).not.toHaveProperty("dropped");
    const old = ok(doneItem(withItem(), "w1", { by: "user", now: NOW - 8 * DAY_MS }));
    expect(deriveView("c", old, facts()).done).toEqual([]);
    expect(deriveView("c", ok(doneItem(withItem(), "w1", { by: "user", now: NOW - 6 * DAY_MS })), facts()).done).toHaveLength(1);
  });
  it("late days", () => {
    const f = withItem({ now: NOW - 3 * DAY_MS - 1000 });
    expect(deriveView("c", f, facts()).next[0]!.lateDays).toBe(3);
    expect(deriveView("c", withItem({ now: NOW - 3600_000 }), facts()).next[0]!.lateDays).toBe(0);
    // waits are never late
    const w = link(withItem({ now: NOW - 5 * DAY_MS }), "q1a2b3c4d");
    expect(deriveView("c", w, facts({ tickets: [ticket({ id: "q1a2b3c4d" })] })).waits[0]!.lateDays).toBe(0);
  });
  it("an item whose open ticket is on hold is never late, in next and in work; answered, it is late again", () => {
    const old = NOW - 3 * DAY_MS;
    const held = ticket({ id: "q1a2b3c4d", status: "snoozed", backlog: { at: NOW - 5 } });
    const f = ok(linkRef(withItem({ now: old }), "w1", "q1a2b3c4d", old));
    const next = deriveView("c", f, facts({ tickets: [held] })).next[0]!;
    expect([next.lateDays, next.facts]).toEqual([0, "on hold: ticket q1a2b3c4d"]);
    const fw = ok(linkRef(f, "w1", "agent-1", old));
    const work = deriveView("c", fw, facts({ tickets: [held], agents: [agent({ id: "agent-1" })] })).work[0]!;
    expect([work.lateDays, work.facts]).toEqual([0, "1 worker at work"]);
    const answered = ticket({ id: "q1a2b3c4d", status: "answered" });
    expect(deriveView("c", f, facts({ tickets: [answered] })).next[0]!.lateDays).toBe(3);
  });
  it("an item that waits for an open item is not late; for a done item it is", () => {
    let f = withItem({ now: NOW - 3 * DAY_MS });
    f = ok(addItem(f, { title: "b", origin: "lead", after: "w1", now: NOW - 3 * DAY_MS }));
    expect(deriveView("c", f, facts()).next.find((r) => r.id === "w2")!.lateDays).toBe(0);
    f = ok(doneItem(f, "w1", { by: "user", now: NOW }));
    f = ok(setItem(f, "w2", { by: "user", now: NOW - 3 * DAY_MS }));
    expect(deriveView("c", f, facts()).next.find((r) => r.id === "w2")!.lateDays).toBe(3);
  });
  it("sort rows, count and not-work rows", () => {
    const d29 = new Date(2026, 10, 29, 8).getTime();
    const tickets = [
      ticket({ id: "q0000000a", kind: "choice", status: "answered", choice: { options: [{ key: "A", label: "Option A" }] }, answer: { value: "A", by: "user", via: "tab", at: d29 } }),
      ticket({ id: "q0000000b", status: "answered", answer: { value: "yes", by: "user", via: "tab", at: d29 } }),
      ticket({ id: "q0000000c", title: "Dismissed one" }),
    ];
    let f = withItem();
    f = { ...f, sorted: { q0000000c: { dismissed: { line: "chat only", at: NOW } } } };
    const v = deriveView("console", f, facts({ tickets }));
    expect(v.sort.map((s) => s.line)).toEqual(["You picked Option A on 29 Nov", "You answered on 29 Nov"]);
    expect(v.count).toBe(1 + 2);
    expect(v.notWork).toEqual([{ ticket: "q0000000c", title: "Dismissed one", line: "chat only", at: NOW }]);
  });
  it("a ticket on hold: in next its line and facts name it, the lead reads its id only; a waits line names the ticket that waits", () => {
    const held = ticket({ id: "q0000000a", title: "Which shelf?", status: "snoozed", backlog: { at: NOW - 5 }, createdAt: NOW - 2 * DAY_MS });
    const f = link(withItem(), "q0000000a");
    const v = deriveView("c", f, facts({ tickets: [held] }));
    expect(v.waits).toEqual([]);
    const r = v.next[0]!;
    expect([r.line, r.facts]).toEqual(["Ticket “Which shelf?” · on hold", "on hold: ticket q0000000a"]);
    expect(r.links.tickets).toEqual([{ id: "q0000000a", title: "Which shelf?", status: "snoozed", hold: true }]);
    const text = contextText(v, { cli: "choibot" });
    expect(text).toContain("Next:\n- w1 Item · on hold: ticket q0000000a");
    expect(text).not.toContain("Which shelf?");
    // An older ticket on hold and a newer one that waits: the waits line names the one that waits.
    const open = ticket({ id: "q0000000b", title: "Which colour?" });
    const both = deriveView("c", link(f, "q0000000b"), facts({ tickets: [held, open] })).waits[0]!;
    expect([both.line, both.facts]).toEqual(["Ticket “Which colour?” · asked today", "waits for you: ticket q0000000b"]);
    expect(both.links.tickets.map((t) => t.hold)).toEqual([true, undefined]);
  });
  it("sort late days come from the answer time", () => {
    const t = ticket({ id: "q0000000a", status: "answered", answer: { value: "x", by: "user", via: "tab", at: NOW - 2 * DAY_MS } });
    expect(deriveView("c", base(), facts({ tickets: [t] })).sort[0]!.lateDays).toBe(2);
  });
});

describe("added kinds in the view", () => {
  it("a row keeps a built-in kind and an added kind that is in the facts; a gone added kind is dropped", () => {
    let f = withItem({ kind: "marketing" });
    f = ok(addItem(f, { title: "Two", origin: "lead", kind: "k1", now: NOW }));
    f = ok(addItem(f, { title: "Three", origin: "lead", kind: "k2", now: NOW }));
    const kinds = (v: WorkView) => v.next.map((r) => [r.id, r.kind ?? "-"]);
    expect(kinds(deriveView("console", f, facts({ kinds: ["k1"] })))).toEqual([["w1", "marketing"], ["w2", "k1"], ["w3", "-"]]);
    expect(kinds(deriveView("console", f, facts()))).toEqual([["w1", "marketing"], ["w2", "-"], ["w3", "-"]]);
  });
});
describe("nest", () => {
  const PR2 = "https://github.com/o/r/pull/202";
  const answer = (at: number, value = "approve"): QueueItem["answer"] => ({ value, by: "user", via: "tab", at });
  const view = (f: WorkFile, fa: Facts): WorkView => deriveView("c", f, fa, { nest: true });
  const nestOf = (v: WorkView, id = "w1") => [...v.waits, ...v.work].find((r) => r.id === id)!.nest!;

  it("nests a worker's tickets under it and the lead's ticket in own", () => {
    // Linked in the other order: the workers come in createdAt order.
    let f = link(link(withItem(), "agent-2"), "agent-1");
    f = link(f, "q0000000b");
    const fa = facts({
      agents: [agent({ id: "agent-1", createdAt: 1 }), agent({ id: "agent-2", status: "idle", createdAt: 2 })],
      tickets: [ticket({ id: "q0000000a", agentId: "agent-1" }), ticket({ id: "q0000000b" })],
    });
    const n = nestOf(view(f, fa));
    expect(n.own.map((s) => s.id)).toEqual(["q0000000b"]);
    expect(n.workers.map((w) => w.id)).toEqual(["agent-1", "agent-2"]);
    expect(n.workers[0]!.tickets[0]).toEqual({ id: "q0000000a", title: "Plan and spec", kind: "turn", at: NOW });
    expect(n.workers[0]).toMatchObject({ label: "worker", open: true, dot: "run", word: "running", held: false });
    expect(n.workers[1]).toMatchObject({ open: true, dot: "turn", word: "your turn", held: false, tickets: [] });
    expect(n.state).toBe("runs");
    expect(n.prs).toEqual([]);
  });

  it("a hand-linked ticket of an unlinked worker goes in own", () => {
    const f = link(link(withItem(), "agent-1"), "q0000000c");
    const fa = facts({
      agents: [agent({ id: "agent-1", createdAt: 1 }), agent({ id: "agent-9", spawnedBy: LEAD, createdAt: 2 })],
      tickets: [ticket({ id: "q0000000c", agentId: "agent-9" })],
    });
    const n = nestOf(view(f, fa));
    expect(n.own.map((s) => s.id)).toEqual(["q0000000c"]);
    expect(n.workers.map((w) => [w.id, w.tickets.length])).toEqual([["agent-1", 0]]);
  });

  it("a missing worker record: no line, its ticket in own", () => {
    const f = link(link(withItem(), "agent-1"), "agent-7");
    const fa = facts({ agents: [agent({ id: "agent-1" })], tickets: [ticket({ id: "q0000000d", agentId: "agent-7" })] });
    const n = nestOf(view(f, fa));
    expect(n.workers.map((w) => w.id)).toEqual(["agent-1"]);
    expect(n.own.map((s) => s.id)).toEqual(["q0000000d"]);
  });

  it("held: a limit or a wait for a login; the item is held only when every open worker is", () => {
    const limit = agent({ id: "agent-1", status: "idle", stop: { why: "limit", text: "x", at: NOW }, createdAt: 1 });
    let f = link(withItem(), "agent-1");
    let n = nestOf(view(f, facts({ agents: [limit] })));
    expect(n.workers[0]).toMatchObject({ dot: "err", word: "stopped at a limit", held: true });
    expect(n.state).toBe("held");
    f = link(f, "agent-2");
    n = nestOf(view(f, facts({ agents: [limit, agent({ id: "agent-2", createdAt: 2 })] })));
    expect(n.state).toBe("runs");
    n = nestOf(view(f, facts({ agents: [limit, agent({ id: "agent-2", status: "idle", createdAt: 2 })] })));
    expect(n.workers[1]!.held).toBe(false);
    expect(n.state).toBe("quiet");
    const waits = agent({ id: "agent-3", status: "idle", waitsLogin: { until: NOW + 1, prompt: "", signin: true } });
    n = nestOf(view(link(withItem(), "agent-3"), facts({ agents: [waits] })));
    expect(n.workers[0]).toMatchObject({ dot: "idle", word: "waits for your Claude sign-in", held: true });
    expect(n.state).toBe("held");
  });

  it("the worker sends no stop text or account", () => {
    const a = agent({
      id: "agent-1", status: "idle", account: "acct-secret", stop: { why: "login", text: "secret stop text", at: NOW },
      startedOn: { from: "login-secret", until: null }, goOn: { to: "login-other-secret", at: NOW },
    });
    const n = nestOf(view(link(withItem(), "agent-1"), facts({ agents: [a] })));
    const s = JSON.stringify(n);
    expect(s).not.toContain("secret stop text");
    expect(s).not.toContain("acct-secret");
    expect(s).not.toContain("login-secret");
    expect(s).not.toContain("login-other-secret");
    expect(Object.keys(n.workers[0]!).sort()).toEqual(["dot", "held", "id", "label", "open", "tickets", "word"]);
    expect(n.workers[0]).toMatchObject({ dot: "err", word: "its Claude account is signed out", held: true });
  });

  it("a strip has at (createdAt); only a pr ticket has prNumber", () => {
    const pr = ticket({ id: "q0000000a", kind: "pr", createdAt: NOW - 50, pr: { url: "https://github.com/o/r/pull/7", number: 7 } });
    const noNum = ticket({ id: "q0000000c", kind: "pr", createdAt: NOW - 40, pr: { url: "https://github.com/o/r/pulls", number: 0 } });
    const q = ticket({ id: "q0000000b", createdAt: NOW - 60 });
    let f = withItem();
    for (const t of [pr, noNum, q]) f = link(f, t.id);
    const own = nestOf(view(f, facts({ tickets: [pr, noNum, q] }))).own;
    const by = (id: string) => own.find((x) => x.id === id)!;
    expect(by("q0000000a")).toMatchObject({ at: NOW - 50, prNumber: 7 });
    expect(by("q0000000c")).toMatchObject({ at: NOW - 40, prNumber: null });
    expect(by("q0000000b").at).toBe(NOW - 60);
    expect("prNumber" in by("q0000000b")).toBe(false);
  });

  it("a closed worker shows only with a strip, with closedDot", () => {
    const closed = agent({ id: "agent-1", status: "done", closedAt: 5 });
    const f = link(withItem(), "agent-1");
    let n = nestOf(view(f, facts({ agents: [closed], tickets: [ticket({ id: "q0000000a", agentId: "agent-1" })] })));
    expect(n.workers).toEqual([{ id: "agent-1", label: "worker", open: false, dot: "idle", word: "stopped", held: false,
      tickets: [{ id: "q0000000a", title: "Plan and spec", kind: "turn", at: NOW }] }]);
    expect(n.state).toBe("quiet");
    // With no ticket the item works only by its second worker: the closed one has no line.
    n = nestOf(view(link(f, "agent-2"), facts({ agents: [closed, agent({ id: "agent-2", createdAt: 2 })] })));
    expect(n.workers.map((w) => w.id)).toEqual(["agent-2"]);
  });

  it("answered < 24 h shows with closedText, older hides", () => {
    const pr = ticket({ id: "q0000000a", kind: "pr", agentId: "agent-1", status: "answered", createdAt: NOW - 10,
      pr: { url: PR, number: 201 }, answer: answer(NOW - 1000) });
    const old = ticket({ id: "q0000000b", agentId: "agent-1", status: "answered", createdAt: NOW - 20, answer: answer(NOW - DAY_MS, "yes") });
    const choice = ticket({ id: "q0000000c", kind: "choice", agentId: "agent-1", status: "answered", createdAt: NOW - 5,
      choice: { options: [{ key: "A", label: "Option A" }] }, answer: answer(NOW - 2000, "A") });
    const n = nestOf(view(link(withItem(), "agent-1"), facts({ agents: [agent({ id: "agent-1" })], tickets: [pr, old, choice] })));
    expect(n.workers[0]!.tickets).toEqual([
      { id: "q0000000a", title: "Plan and spec", kind: "answered", at: NOW - 10, prNumber: 201, word: closedText(pr) },
      { id: "q0000000c", title: "Plan and spec", kind: "answered", at: NOW - 5, word: closedText(choice) },
    ]);
    expect(closedText(pr)).toBe("Approved");
    expect(closedText(choice)).toBe("A · Option A");
  });

  it("snooze due is turn, not due is snoozed with until; strips sort turn, snoozed, answered, then createdAt", () => {
    const later = NOW + 3600_000;
    const tickets = [
      ticket({ id: "q0000000a", status: "answered", createdAt: NOW - 9, answer: answer(NOW - 1000, "yes") }),
      ticket({ id: "q0000000b", status: "snoozed", snoozedUntil: later, createdAt: NOW - 8 }),
      ticket({ id: "q0000000c", status: "snoozed", snoozedUntil: NOW, createdAt: NOW - 3 }),
      ticket({ id: "q0000000d", status: "snoozed", createdAt: NOW - 1 }),
      ticket({ id: "q0000000e", createdAt: NOW - 2 }),
    ];
    let f = withItem();
    for (const t of tickets) f = link(f, t.id);
    const n = nestOf(view(f, facts({ tickets })));
    expect(n.own).toEqual([
      { id: "q0000000c", title: "Plan and spec", kind: "turn", at: NOW - 3 },
      { id: "q0000000e", title: "Plan and spec", kind: "turn", at: NOW - 2 },
      { id: "q0000000d", title: "Plan and spec", kind: "turn", at: NOW - 1 },
      { id: "q0000000b", title: "Plan and spec", kind: "snoozed", at: NOW - 8, until: later },
      { id: "q0000000a", title: "Plan and spec", kind: "answered", at: NOW - 9, word: "yes" },
    ]);
    expect(n.workers).toEqual([]);
    expect(n.state).toBe("quiet");
  });

  it("a ticket on hold is a hold strip with no until, ranked with snoozed; its pull request stays open; no row waits", () => {
    const held = ticket({ id: "q0000000a", kind: "pr", agentId: "agent-1", status: "snoozed", backlog: { at: NOW - 5 }, pr: { url: PR, number: 201 }, createdAt: NOW - 9 });
    const fa = facts({ agents: [agent({ id: "agent-1", prUrl: PR })], tickets: [held] });
    const v = view(link(withItem(), "agent-1"), fa);
    expect(v.waits).toEqual([]);
    const w = nestOf(v).workers[0]!;
    expect(w.tickets).toEqual([{ id: "q0000000a", title: "Plan and spec", kind: "hold", at: NOW - 9, prNumber: 201 }]);
    expect(w.pr).toEqual({ url: PR, number: 201, state: "open" });
    expect(waitCount(v, NOW)).toBe(0);
    // With a turn, a snooze and an answer: turn first, then hold and snoozed by createdAt, then answered.
    const tickets = [
      held,
      ticket({ id: "q0000000b", agentId: "agent-1", status: "snoozed", snoozedUntil: NOW + 3600_000, createdAt: NOW - 8 }),
      ticket({ id: "q0000000c", agentId: "agent-1", createdAt: NOW - 1 }),
      ticket({ id: "q0000000d", agentId: "agent-1", status: "answered", createdAt: NOW - 20, answer: answer(NOW - 1000, "yes") }),
    ];
    const all = nestOf(view(link(withItem(), "agent-1"), facts({ agents: [agent({ id: "agent-1" })], tickets })));
    expect(all.workers[0]!.tickets.map((s) => [s.id, s.kind])).toEqual([
      ["q0000000c", "turn"], ["q0000000a", "hold"], ["q0000000b", "snoozed"], ["q0000000d", "answered"],
    ]);
  });

  it("auto, undone and withdrawn tickets show no strip", () => {
    const tickets = [
      ticket({ id: "q0000000a", agentId: "agent-1", status: "auto", answer: { value: "yes", by: "master", via: "tab", at: NOW - 1000 } }),
      ticket({ id: "q0000000b", agentId: "agent-1", status: "undone", answer: answer(NOW - 1000, "yes") }),
      ticket({ id: "q0000000c", agentId: "agent-1", status: "withdrawn" }),
      ticket({ id: "q0000000d", agentId: "agent-1", status: "answered" }), // no answer: no time, no strip
    ];
    const n = nestOf(view(link(withItem(), "agent-1"), facts({ agents: [agent({ id: "agent-1" })], tickets })));
    expect(n.workers[0]!.tickets).toEqual([]);
    expect(n.own).toEqual([]);
  });

  it("PR marks: a worker's prUrl on the worker, a hand-linked PR in prs once", () => {
    const w = agent({ id: "agent-1", prUrl: PR, createdAt: 1 });
    const prT = ticket({ id: "q0000000a", kind: "pr", agentId: "agent-1", pr: { url: PR, number: 201 } });
    const f = link(link(link(withItem(), "agent-1"), PR), PR2);
    let n = nestOf(view(f, facts({ agents: [w], tickets: [prT] })));
    expect(n.workers[0]!.pr).toEqual({ url: PR, number: 201, state: "open" });
    expect(n.workers[0]!.tickets.map((s) => s.id)).toEqual(["q0000000a"]);
    expect(n.prs).toEqual([{ url: PR2, number: 202, state: "unknown" }]);
    // A worker that does not show does not carry its PR: the hand-linked PR is a line of the item.
    const gone = agent({ id: "agent-1", prUrl: PR, status: "done", closedAt: 5, createdAt: 1 });
    n = nestOf(view(link(f, "agent-2"), facts({ agents: [gone, agent({ id: "agent-2", createdAt: 2 })] })));
    expect(n.workers.map((x) => x.id)).toEqual(["agent-2"]);
    expect(n.workers[0]).not.toHaveProperty("pr");
    expect(n.prs.map((p) => p.url)).toEqual([PR, PR2]);
  });

  describe("PR mark: every pr ticket of the url counts, in any list order", () => {
    // The queue's real shapes: the user asks for changes (the ticket is answered), the worker makes a
    // new pr ticket of the same PR, and the queue closes that one on the merge (closedMerged).
    const w = agent({ id: "agent-1", prUrl: PR });
    const changes = ticket({ id: "q0000000a", kind: "pr", agentId: "agent-1", status: "answered", createdAt: NOW - 20,
      pr: { url: PR, number: 201 }, answer: { value: "changes", text: "fix it", by: "user", via: "tab", at: NOW - 1000 } });
    const second = ticket({ id: "q0000000b", kind: "pr", agentId: "agent-1", status: "open", createdAt: NOW - 10, pr: { url: PR, number: 201 } });
    const merged = closedMerged(second, NOW - 5);
    const closed: QueueItem = { ...second, status: "withdrawn", lastError: "closed", closedAt: NOW - 5 }; // prwatch.ts, PR closed
    const rowOf = (tickets: QueueItem[]): WorkRow => {
      const v = view(link(withItem(), "agent-1"), facts({ agents: [w], tickets }));
      return [...v.waits, ...v.work].find((r) => r.id === "w1")!;
    };
    const both = (a: QueueItem, b: QueueItem): WorkRow[] => [rowOf([a, b]), rowOf([b, a])];

    it("answered changes + a second ticket closed by the merge: merged, and the answered strip keeps its word", () => {
      expect(merged).toMatchObject({ status: "withdrawn", lastError: "merged" });
      expect(merged.answer).toBeUndefined();
      for (const r of both(changes, merged)) {
        expect(r.nest!.workers[0]!.pr).toEqual({ url: PR, number: 201, state: "merged" });
        expect(r.links.prs).toEqual([{ url: PR, number: 201, state: "merged" }]);
        expect(r.nest!.workers[0]!.tickets).toEqual([{ id: "q0000000a", title: "Plan and spec", kind: "answered", at: NOW - 20, prNumber: 201, word: closedText(changes) }]);
      }
      expect(closedText(changes)).toBe("Changes requested: fix it");
    });

    it("answered changes + a new open ticket: open", () => {
      for (const r of both(changes, second)) {
        expect(r.nest!.workers[0]!.pr).toEqual({ url: PR, number: 201, state: "open" });
        expect(r.links.prs).toEqual([{ url: PR, number: 201, state: "open" }]);
      }
    });

    it("answered changes + a second ticket closed with the PR: closed; the answered ticket alone: unknown", () => {
      for (const r of both(changes, closed)) expect(r.nest!.workers[0]!.pr!.state).toBe("closed");
      expect(rowOf([changes]).nest!.workers[0]!.pr!.state).toBe("unknown");
    });
  });

  it("a worker linked to two items shows under both", () => {
    let f = link(withItem(), "agent-1");
    f = ok(addItem(f, { title: "Two", origin: "lead", now: NOW }));
    f = ok(linkRef(f, "w2", "agent-1", NOW));
    const v = view(f, facts({ agents: [agent({ id: "agent-1" })], tickets: [ticket({ id: "q0000000a", agentId: "agent-1" })] }));
    expect(v.waits.map((r) => r.id)).toEqual(["w1", "w2"]);
    for (const r of v.waits) expect(r.nest!.workers.map((w) => [w.id, w.tickets.map((s) => s.id)])).toEqual([["agent-1", ["q0000000a"]]]);
  });

  it("no nest key on next, done and sort rows, and none without the option", () => {
    let f = base();
    for (const title of ["waits", "work", "next", "done"]) f = ok(addItem(f, { title, origin: "lead", now: NOW }));
    f = ok(linkRef(f, "w1", "q0000000a", NOW));
    f = ok(linkRef(f, "w2", "agent-1", NOW));
    f = ok(doneItem(f, "w4", { by: "user", now: NOW }));
    const fa = facts({
      agents: [agent({ id: "agent-1" })],
      tickets: [ticket({ id: "q0000000a" }), ticket({ id: "q0000000z", status: "answered", answer: answer(NOW - 1000, "yes") })],
    });
    const v = view(f, fa);
    expect([v.waits.length, v.work.length, v.next.length, v.done.length, v.sort.length]).toEqual([1, 1, 1, 1, 1]);
    expect(v.waits[0]).toHaveProperty("nest");
    expect(v.work[0]).toHaveProperty("nest");
    expect("nest" in v.next[0]!).toBe(false);
    expect("nest" in v.done[0]!).toBe(false);
    expect("nest" in v.sort[0]!).toBe(false);
    const plain = deriveView("c", f, fa);
    for (const r of [...plain.waits, ...plain.work, ...plain.next, ...plain.done]) expect("nest" in r).toBe(false);
    // The option adds the key and changes nothing else.
    const drop = (rows: WorkRow[]): WorkRow[] => rows.map(({ nest: _n, ...r }) => r);
    expect({ ...v, waits: drop(v.waits), work: drop(v.work) }).toEqual(plain);
  });
});

describe("stage, labels and goals", () => {
  const PR3 = "https://github.com/o/r/pull/203";
  const prT = (o: Partial<QueueItem> = {}): QueueItem =>
    ticket({ id: "q0000000p", kind: "pr", agentId: "agent-1", pr: { url: PR3, number: 203 }, ...o });
  const merged = closedMerged(prT(), NOW - 5);
  const closed: QueueItem = { ...prT(), status: "withdrawn", lastError: "closed", closedAt: NOW - 5 };
  const onHoldT = (o: Partial<QueueItem> = {}): QueueItem => ticket({ status: "snoozed", backlog: { at: NOW - 5 }, ...o } as QueueItem & { id: string });
  const stage = (f: WorkFile, fa: Facts = facts()): string => stageOf(f.items[0]!, fa);
  const rowOf = (v: WorkView, id = "w1"): WorkRow => [...v.waits, ...v.work, ...v.next, ...v.done].find((r) => r.id === id)!;

  it("done for a done or a dropped item, also with an open ticket", () => {
    const f = link(withItem(), "q1a2b3c4d");
    const fa = facts({ tickets: [ticket({ id: "q1a2b3c4d" })] });
    expect(stage(ok(doneItem(f, "w1", { by: "user", now: NOW })), fa)).toBe("done");
    expect(stage(ok(dropItem(f, "w1", { by: "user", now: NOW })), fa)).toBe("done");
  });
  it("you: a ticket waits for the user; a ticket on hold does not", () => {
    const f = link(withItem(), "q1a2b3c4d");
    expect(stage(f, facts({ tickets: [ticket({ id: "q1a2b3c4d" })] }))).toBe("you");
    expect(stage(f, facts({ tickets: [onHoldT({ id: "q1a2b3c4d" })] }))).toBe("next");
  });
  it("an open pr ticket waits for the user: you, before review", () => {
    const f = link(link(withItem(), "agent-1"), PR3);
    expect(stage(f, facts({ agents: [agent({ id: "agent-1" })], tickets: [prT()] }))).toBe("you");
  });
  it("review: a linked pull request that is not merged and not closed (on hold, or no ticket tells)", () => {
    const f = link(link(withItem(), "agent-1"), PR3);
    const a = [agent({ id: "agent-1" })];
    expect(stage(f, facts({ agents: a, tickets: [prT({ status: "snoozed", backlog: { at: NOW - 5 } } as Partial<QueueItem>)] }))).toBe("review");
    expect(stage(f, facts({ agents: a }))).toBe("review");
    // The PR of a linked worker counts too.
    const w = link(withItem(), "agent-1");
    expect(stage(w, facts({ agents: [agent({ id: "agent-1", prUrl: PR3, closedAt: 5, status: "done" })] }))).toBe("review");
  });
  it("a merged or closed pull request: build with an open worker, else next", () => {
    const f = link(link(withItem(), "agent-1"), PR3);
    for (const t of [merged, closed]) {
      expect(stage(f, facts({ agents: [agent({ id: "agent-1" })], tickets: [t] })), t.status).toBe("build");
      expect(stage(f, facts({ agents: [agent({ id: "agent-1", closedAt: 5 })], tickets: [t] })), t.status).toBe("next");
    }
  });
  it("build: an open worker and no pull request; next: nothing of these", () => {
    const f = link(withItem(), "agent-1");
    expect(stage(f, facts({ agents: [agent({ id: "agent-1" })] }))).toBe("build");
    expect(stage(f, facts({ agents: [agent({ id: "agent-1", closedAt: 5 })] }))).toBe("next");
    expect(stage(withItem())).toBe("next");
  });
  it("the row carries stage and stepAt; kind always, goal only when the goal exists", () => {
    const f = withItem({ kind: "bug", goal: "g2" });
    let r = rowOf(deriveView("c", f, facts({ goals: ["g1", "g2"] })));
    expect(r).toMatchObject({ kind: "bug", goal: "g2", stage: "next", stepAt: NOW });
    r = rowOf(deriveView("c", f, facts({ goals: ["g1"] })));
    expect([r.kind, "goal" in r]).toEqual(["bug", false]);
    r = rowOf(deriveView("c", f, facts()));
    expect("goal" in r).toBe(false);
    r = rowOf(deriveView("c", withItem(), facts({ goals: ["g1"] })));
    expect(["kind" in r, "goal" in r, "held" in r, "ticket" in r]).toEqual([false, false, false, false]);
  });
  it("held: an open item whose open workers are all at a limit; not with one that runs, not a done item", () => {
    const limit = (id: string): AgentRecord => agent({ id, status: "idle", stop: { why: "limit", text: "x", at: NOW } });
    let f = link(withItem(), "agent-1");
    expect(rowOf(deriveView("c", f, facts({ agents: [limit("agent-1")] }))).held).toBe(true);
    f = link(f, "agent-2");
    expect("held" in rowOf(deriveView("c", f, facts({ agents: [limit("agent-1"), agent({ id: "agent-2" })] })))).toBe(false);
    // A closed worker does not count.
    expect(rowOf(deriveView("c", f, facts({ agents: [limit("agent-1"), agent({ id: "agent-2", closedAt: 5 })] }))).held).toBe(true);
    expect("held" in rowOf(deriveView("c", withItem(), facts()))).toBe(false);
    const done = ok(doneItem(link(withItem(), "agent-1"), "w1", { by: "user", now: NOW }));
    expect("held" in rowOf(deriveView("c", done, facts({ agents: [limit("agent-1")] })))).toBe(false);
  });
  it("ticket: the oldest ticket that waits for the user, with its id and title; none for a ticket on hold", () => {
    let f = link(link(withItem(), "q0000000b"), "q0000000a");
    f = link(f, "q0000000c");
    const fa = facts({ tickets: [
      ticket({ id: "q0000000a", title: "Newer", createdAt: NOW - 10 }),
      ticket({ id: "q0000000b", title: "Older", createdAt: NOW - 20 }),
      onHoldT({ id: "q0000000c", title: "On hold", createdAt: NOW - 30 }),
    ] });
    expect(rowOf(deriveView("c", f, fa)).ticket).toEqual({ id: "q0000000b", title: "Older" });
    const held = facts({ tickets: [onHoldT({ id: "q0000000c" })] });
    expect("ticket" in rowOf(deriveView("c", link(withItem(), "q0000000c"), held))).toBe(false);
  });
  it("goalDone: done items of each goal that exists, of all time; a dropped or open item does not count", () => {
    let f = base();
    for (const goal of ["g1", "g1", "g2", "g1", "g9", "g1"]) f = ok(addItem(f, { title: "t", goal, origin: "lead", now: NOW }));
    f = ok(addItem(f, { title: "no goal", origin: "lead", now: NOW }));
    f = ok(doneItem(f, "w1", { by: "lead", now: NOW - 400 * DAY_MS }));
    f = ok(doneItem(f, "w2", { by: "lead", now: NOW }));
    f = ok(doneItem(f, "w3", { by: "lead", now: NOW }));
    f = ok(dropItem(f, "w4", { by: "user", now: NOW }));
    f = ok(doneItem(f, "w5", { by: "lead", now: NOW }));
    f = ok(doneItem(f, "w7", { by: "lead", now: NOW }));
    const v = deriveView("c", f, facts({ goals: ["g1", "g2"] }));
    expect(v.goalDone).toEqual({ g1: 2, g2: 1 });
    // The item of 400 days ago is not in "Done this week", but it counts.
    expect(v.done.map((r) => r.id).sort()).toEqual(["w2", "w3", "w4", "w5", "w7"]);
    expect(deriveView("c", f, facts()).goalDone).toEqual({});
  });
  it("goalDone adds the count of the old done items that left the file, only for a goal that exists", () => {
    let f = base();
    f = ok(addItem(f, { title: "t", goal: "g1", origin: "lead", now: NOW }));
    f = ok(doneItem(f, "w1", { by: "lead", now: NOW }));
    f = { ...f, goalDone: { g1: 7, g2: 3, g9: 5 } };
    expect(deriveView("c", f, facts({ goals: ["g1", "g2"] })).goalDone).toEqual({ g1: 8, g2: 3 });
    expect(deriveView("c", f, facts()).goalDone).toEqual({});
    // The same sum before and after the old item goes.
    let g = base();
    g = ok(addItem(g, { title: "old", goal: "g1", origin: "lead", now: NOW }));
    g = ok(doneItem(g, "w1", { by: "lead", now: NOW - 61 * DAY_MS }));
    const pruned = prune(g, NOW);
    expect(pruned.items).toEqual([]);
    expect(deriveView("c", g, facts({ goals: ["g1"] })).goalDone).toEqual({ g1: 1 });
    expect(deriveView("c", pruned, facts({ goals: ["g1"] })).goalDone).toEqual({ g1: 1 });
  });
  it("a view leaves the file as it is", () => {
    const f = withItem({ kind: "bug", goal: "g9" });
    const copy = structuredClone(f);
    deriveView("c", f, facts({ goals: ["g1"] }), { nest: true });
    expect(f).toEqual(copy);
  });
  it("the stage does not change the group", () => {
    const f = link(link(withItem(), "agent-1"), PR3);
    const v = deriveView("c", f, facts({ agents: [agent({ id: "agent-1" })] }));
    expect(v.work.map((r) => [r.id, r.stage])).toEqual([["w1", "review"]]);
  });
});
