import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { deliverySlot, optimisticDelivery, planAction, runAnswer, undeliveredText } from "./queueActions";

const OPTS = [{ key: "A", label: "a" }, { key: "B", label: "b" }];
const item = (o: Partial<QueueItem>): QueueItem =>
  ({ id: "q1", kind: "choice", agentId: "worker-1", status: "open", choice: { options: OPTS }, ...o }) as QueueItem;
const rec = { value: "B", why: "w", ruleIds: [], by: "fleet-master", at: 1 };
const NOW = 1_000_000;
const ctx = (focused: QueueItem | undefined, o: Partial<{ readOnly: boolean; draft: string; now: number; images: string[]; imagesWait: boolean }> = {}) =>
  ({ focused, readOnly: false, draft: "", snoozeMin: 60, now: NOW, ...o });

describe("deliverySlot with a waiting merged notice (decision 60)", () => {
  it("Resend acts on the stuck withdrawal, not on the notice that waits for its agent", () => {
    const i = item({ kind: "pr", status: "withdrawn", lastError: "merged",
      delivery: { msgId: "q1-m", state: "failed", attempts: 1, lastError: "not-live" }, withdrawal: { msgId: "q1-w1", state: "failed", attempts: 1 } });
    expect(deliverySlot(i)).toBe("withdrawal");
    expect(deliverySlot({ ...i, delivery: { msgId: "q1-m", state: "unknown", attempts: 1 } })).toBe("answer");
  });
});

describe("planAction", () => {
  it("guards: read-only, no focus, not an Open row", () => {
    expect(planAction({ t: "approve" }, ctx(item({ kind: "pr" }), { readOnly: true }))).toBeNull();
    expect(planAction({ t: "approve" }, ctx(undefined))).toBeNull();
    expect(planAction({ t: "approve" }, ctx(item({ kind: "pr", status: "answered" })))).toBeNull();
  });
  it("approve answers a preview only; on a pr it never answers: it plans the server's merge check (decision 60)", () => {
    const pv = item({ kind: "preview" });
    expect(planAction({ t: "approve" }, ctx(pv))).toEqual({ t: "answer", item: pv, value: "approve" });
    const pr = item({ kind: "pr" });
    expect(planAction({ t: "approve" }, ctx(pr))).toEqual({ t: "checkPr", item: pr });
    expect(planAction({ t: "approve" }, ctx(item({})))).toBeNull();
  });
  it("a notice: approve is Done, a typed text is the reply; no other question takes approve", () => {
    const n = item({ kind: "question", choice: undefined, agentId: "console", createdBy: { agentId: "console", kind: "script" } });
    expect(planAction({ t: "approve" }, ctx(n))).toEqual({ t: "answer", item: n, value: "approve" });
    expect(planAction({ t: "send" }, ctx(n, { draft: " seen " }))).toEqual({ t: "answer", item: n, value: "reply", text: "seen", sent: true });
    expect(planAction({ t: "send" }, ctx(n))).toBeNull();
    expect(planAction({ t: "approve" }, ctx(n, { draft: "seen" })), "a typed text is not lost: the button is Send then").toBeNull();
    expect(planAction({ t: "accept" }, ctx(n))).toBeNull();
    expect(planAction({ t: "approve" }, ctx(n, { readOnly: true }))).toBeNull();
    expect(planAction({ t: "approve" }, ctx(item({ kind: "question", choice: undefined })))).toBeNull();
  });
  it("no action on a pr item plans an approve answer", () => {
    const pr = item({ kind: "pr", recommend: { value: "approve", why: "w", ruleIds: ["r_abc12"], by: "fleet-master", at: 1 } });
    const all = [{ t: "approve" }, { t: "accept" }, { t: "pick", key: "A" }, { t: "send" }, { t: "changes" }, { t: "reply" }, { t: "open" }, { t: "snooze" }] as const;
    for (const a of all) {
      const p = planAction(a, ctx(pr, { draft: "approve" }));
      expect(p?.t === "answer" && p.value === "approve", a.t).toBe(false);
    }
    // The reply box sends `changes`, with its text.
    expect(planAction({ t: "send" }, ctx(pr, { draft: "approve" }))).toEqual({ t: "answer", item: pr, value: "changes", text: "approve", sent: true });
  });
  it("read-only: no merge check either", () => {
    expect(planAction({ t: "approve" }, ctx(item({ kind: "pr" }), { readOnly: true }))).toBeNull();
  });
  it("pick only a real option of a choice", () => {
    const c = item({});
    expect(planAction({ t: "pick", key: "A" }, ctx(c))).toEqual({ t: "answer", item: c, value: "A" });
    expect(planAction({ t: "pick", key: "F" }, ctx(c))).toBeNull();
    expect(planAction({ t: "pick", key: "A" }, ctx(item({ kind: "question" })))).toBeNull();
  });
  it("accept: choice sends the value, question sends reply + text; none without recommend or for persistent agents", () => {
    const c = item({ recommend: rec });
    expect(planAction({ t: "accept" }, ctx(c))).toEqual({ t: "answer", item: c, value: "B" });
    const q = item({ kind: "question", recommend: { ...rec, value: "yes" } });
    expect(planAction({ t: "accept" }, ctx(q))).toEqual({ t: "answer", item: q, value: "reply", text: "yes" });
    expect(planAction({ t: "accept" }, ctx(item({})))).toBeNull();
    expect(planAction({ t: "accept" }, ctx(item({ recommend: rec, agentId: "fleet-master" })))).toBeNull();
    expect(planAction({ t: "accept" }, ctx(item({ kind: "pr", recommend: rec })))).toBeNull();
  });
  it("no key answers a service ticket: its own buttons do", () => {
    const i = item({ kind: "service", choice: undefined, recommend: undefined });
    for (const t of ["accept", "approve", "snooze", "reply", "open"] as const) expect(planAction({ t }, ctx(i)), t).toBeNull();
  });
  it("snooze carries the minutes", () => {
    const c = item({});
    expect(planAction({ t: "snooze" }, ctx(c))).toEqual({ t: "snooze", item: c, minutes: 60 });
  });
  it("open: the pr on GitHub (the url of the Open PR link), else the preview url, else a branch's Reconcile, else nothing", () => {
    const gh = "https://github.com/o/r/pull/1";
    expect(planAction({ t: "open" }, ctx(item({ kind: "pr", pr: { url: gh, number: 1 } } as Partial<QueueItem>)))).toEqual({ t: "open", url: gh });
    expect(planAction({ t: "open" }, ctx(item({ kind: "pr", pr: { url: "https://x/1", number: 1 } } as Partial<QueueItem>)))).toBeNull();
    expect(planAction({ t: "open" }, ctx(item({ kind: "preview", preview: { url: "https://p" } } as Partial<QueueItem>)))).toEqual({ t: "open", url: "https://p" });
    // A branch ticket: the href of its "Open Reconcile" link, in this tab (not a new tab).
    expect(planAction({ t: "open" }, ctx(item({ kind: "pr", pr: { local: { branch: "b" } } } as Partial<QueueItem>)))).toEqual({ t: "go", href: "/#agent=worker-1&reconcile" });
    expect(planAction({ t: "open" }, ctx(item({ kind: "pr", pr: { local: { branch: "b" } } } as Partial<QueueItem>), { readOnly: true }))).toBeNull();
    expect(planAction({ t: "open" }, ctx(item({ kind: "pr" })))).toBeNull();
  });
  it("changes and reply focus the reply box", () => {
    expect(planAction({ t: "changes" }, ctx(item({ kind: "pr" })))).toEqual({ t: "focusReply" });
    expect(planAction({ t: "reply" }, ctx(item({})))).toEqual({ t: "focusReply" });
  });
  it("send: trimmed text, value by kind; empty draft sends nothing", () => {
    const pr = item({ kind: "pr" });
    expect(planAction({ t: "send" }, ctx(pr, { draft: "  fix it \n" }))).toEqual({ t: "answer", item: pr, value: "changes", text: "fix it", sent: true });
    const q = item({ kind: "question" });
    expect(planAction({ t: "send" }, ctx(q, { draft: "hi" }))).toMatchObject({ value: "reply", text: "hi" });
    expect(planAction({ t: "send" }, ctx(q, { draft: "  " }))).toBeNull();
  });
  it("send with images (lib/answerImages): no text is needed; it waits while an image goes up or failed", () => {
    const q = item({ kind: "question" });
    const D = ["d-0123456789abcdef.png"];
    expect(planAction({ t: "send" }, ctx(q, { images: D }))).toEqual({ t: "answer", item: q, value: "reply", images: D, sent: true });
    expect(planAction({ t: "send" }, ctx(q, { draft: "see", images: D }))).toEqual({ t: "answer", item: q, value: "reply", text: "see", images: D, sent: true });
    expect(planAction({ t: "send" }, ctx(q, { draft: "see", images: D, imagesWait: true }))).toBeNull();
    expect(planAction({ t: "send" }, ctx(q, { images: [] }))).toBeNull();
    // A choice: the images go with "other" (reply); a pr or a preview: with the change request.
    expect(planAction({ t: "send" }, ctx(item({}), { images: D }))).toMatchObject({ value: "reply", images: D });
    expect(planAction({ t: "send" }, ctx(item({ kind: "preview" }), { images: D }))).toMatchObject({ value: "changes", images: D });
    // A pick by button never takes the images.
    expect(planAction({ t: "pick", key: "A" }, ctx(item({}), { images: D }))).toEqual({ t: "answer", item: item({}), value: "A" });
  });
  it("other actions route nowhere", () => {
    expect(planAction({ t: "help" }, ctx(item({})))).toBeNull();
  });
  it("a doc: approve answers approve; send answers changes with the text; open and merge plan nothing", () => {
    const d = item({ kind: "doc", choice: undefined });
    expect(planAction({ t: "approve" }, ctx(d))).toEqual({ t: "answer", item: d, value: "approve" });
    expect(planAction({ t: "send" }, ctx(d, { draft: " add the sources " }))).toEqual({ t: "answer", item: d, value: "changes", text: "add the sources", sent: true });
    expect(planAction({ t: "open" }, ctx(d))).toBeNull();
    expect(planAction({ t: "merge" }, ctx(d))).toBeNull();
  });
  it("approve on a preview", () => {
    const pv = item({ kind: "preview" });
    expect(planAction({ t: "approve" }, ctx(pv))).toEqual({ t: "answer", item: pv, value: "approve" });
  });
  it("read-only blocks every action, not only approve", () => {
    const c = item({ recommend: rec });
    for (const a of [{ t: "pick", key: "A" }, { t: "accept" }, { t: "snooze" }, { t: "changes" }, { t: "reply" }, { t: "send" }] as const) {
      expect(planAction(a, ctx(c, { readOnly: true, draft: "x" })), a.t).toBeNull();
    }
  });
  it("send on a choice is a reply with the text", () => {
    const c = item({});
    expect(planAction({ t: "send" }, ctx(c, { draft: "neither" }))).toEqual({ t: "answer", item: c, value: "reply", text: "neither", sent: true });
  });
  it("move, undo, cancel and goQueue route nowhere", () => {
    for (const a of [{ t: "move", by: 1 }, { t: "undo" }, { t: "cancel" }, { t: "goQueue" }] as const) {
      expect(planAction(a, ctx(item({ recommend: rec }))), a.t).toBeNull();
    }
  });
  it("decision 39 on a question: no accept for a persistent agent's item", () => {
    expect(planAction({ t: "accept" }, ctx(item({ kind: "question", recommend: rec, agentId: "lead-app-shop" })))).toBeNull();
  });
  it("a snoozed item whose snooze ended (snoozedUntil <= now) is an Open row: it can be answered", () => {
    const sn = item({ kind: "preview", status: "snoozed", snoozedUntil: NOW - 1 });
    expect(planAction({ t: "approve" }, ctx(sn))).toEqual({ t: "answer", item: sn, value: "approve" });
    const due = item({ kind: "preview", status: "snoozed", snoozedUntil: NOW });
    expect(planAction({ t: "approve" }, ctx(due))).toEqual({ t: "answer", item: due, value: "approve" });
    const pr = item({ kind: "pr", status: "snoozed", snoozedUntil: NOW });
    expect(planAction({ t: "approve" }, ctx(pr))).toEqual({ t: "checkPr", item: pr });
  });
  it("a snoozed item that is not due yet is not an Open row: no action", () => {
    const sn = item({ kind: "pr", status: "snoozed", snoozedUntil: NOW + 1 });
    for (const a of [{ t: "approve" }, { t: "snooze" }, { t: "changes" }, { t: "send" }] as const) {
      expect(planAction(a, ctx(sn, { draft: "x" })), a.t).toBeNull();
    }
  });
});

describe("planAction: the Backlog (a ticket on hold)", () => {
  const held = (o: Partial<QueueItem> = {}) => item({ status: "snoozed", backlog: { at: NOW - 1 }, ...o });
  it("`b` moves an Open ticket of an agent to the backlog", () => {
    const f = item({});
    expect(planAction({ t: "hold" }, ctx(f))).toEqual({ t: "hold", item: f });
    const pr = item({ kind: "pr", blocking: false });
    expect(planAction({ t: "hold" }, ctx(pr))).toEqual({ t: "hold", item: pr });
  });
  it("the console's own tickets and a notice never go to the backlog; read-only never moves", () => {
    for (const o of [{ kind: "deploy" }, { kind: "limit" }, { kind: "service" }, { agentId: "console" }] as Partial<QueueItem>[]) {
      expect(planAction({ t: "hold" }, ctx(item(o))), JSON.stringify(o)).toBeNull();
    }
    expect(planAction({ t: "hold" }, ctx(item({}), { readOnly: true }))).toBeNull();
    // A snooze that ended is an Open row, but the server holds only an open ticket ("not-open").
    expect(planAction({ t: "hold" }, ctx(item({ status: "snoozed", snoozedUntil: NOW - 1 })))).toBeNull();
  });
  it("a ticket on hold is not an Open row (it has no snoozedUntil), but its pane answers it as usual", () => {
    const f = held();
    expect(planAction({ t: "pick", key: "B" }, ctx(f))).toEqual({ t: "answer", item: f, value: "B" });
    expect(planAction({ t: "send" }, ctx(f, { draft: "later" }))).toEqual({ t: "answer", item: f, value: "reply", text: "later", sent: true });
    const pv = held({ kind: "preview" });
    expect(planAction({ t: "approve" }, ctx(pv))).toEqual({ t: "answer", item: pv, value: "approve" });
  });
  it("a ticket on hold is never snoozed or moved again; read-only answers nothing", () => {
    const f = held();
    expect(planAction({ t: "snooze" }, ctx(f))).toBeNull();
    expect(planAction({ t: "hold" }, ctx(f))).toBeNull();
    expect(planAction({ t: "pick", key: "A" }, ctx(f, { readOnly: true }))).toBeNull();
  });
  it("a ticket whose agent is gone answers nothing", () => {
    const g = item({ status: "withdrawn", lastError: "agent-gone", backlog: { at: NOW - 1 } });
    for (const a of [{ t: "pick", key: "A" }, { t: "snooze" }, { t: "hold" }, { t: "send" }] as const) {
      expect(planAction(a, ctx(g, { draft: "x" })), a.t).toBeNull();
    }
  });
});

describe("runAnswer (I2)", () => {
  const plan = { t: "answer" as const, item: item({ kind: "pr" }), value: "changes", text: "fix it", sent: true as const };
  const noPin = async () => { throw new Error("not a pin ticket"); };
  it("clears the sent draft only once the server took the answer", async () => {
    const cleared: string[] = [];
    expect(await runAnswer(plan, { respond: async () => true, clearDraft: (id) => cleared.push(id), pin: noPin })).toBe(true);
    expect(cleared).toEqual(["q1"]);
  });
  it("keeps the draft on a 409, a 400 or a network error", async () => {
    const cleared: string[] = [];
    expect(await runAnswer(plan, { respond: async () => false, clearDraft: (id) => cleared.push(id), pin: noPin })).toBe(false);
    expect(cleared).toEqual([]);
  });
  it("a pin ticket's Pin or No goes to pin (not optimistic), never to respond", async () => {
    const p = item({ kind: "question", choice: undefined, pin: { widget: "rate-x" } });
    const pins: unknown[][] = [];
    const respond = async () => { throw new Error("respond on a pin ticket"); };
    expect(await runAnswer({ t: "answer", item: p, value: "pin" }, { respond, clearDraft: () => {}, pin: async (...a) => { pins.push(a); return true; } })).toBe(true);
    expect(await runAnswer({ t: "answer", item: p, value: "no" }, { respond, clearDraft: () => {}, pin: async (...a) => { pins.push(a); return false; } })).toBe(false);
    expect(pins).toEqual([[p, "pin"], [p, "no"]]);
  });
  it("a pin ticket with any other value is not sent", async () => {
    const p = item({ kind: "question", choice: undefined, pin: { widget: "rate-x" } });
    const calls: unknown[] = [];
    expect(await runAnswer({ t: "answer", item: p, value: "reply", text: "yes" }, { respond: async () => { calls.push(1); return true; }, clearDraft: () => {}, pin: async () => { calls.push(2); return true; } })).toBe(false);
    expect(calls).toEqual([]);
  });
  it("an answer that was not typed (a key or button) never touches a draft", async () => {
    const cleared: string[] = [];
    const calls: unknown[][] = [];
    await runAnswer({ t: "answer", item: item({}), value: "A" }, { respond: async (...a) => { calls.push(a); return true; }, clearDraft: (id) => cleared.push(id), pin: noPin });
    expect(cleared).toEqual([]);
    expect(calls).toEqual([[item({}), "A", undefined, undefined]]);
  });
});

describe("optimisticDelivery", () => {
  const stuck = item({ status: "answered", delivery: { msgId: "m", state: "failed", attempts: 3 } });
  it("Resend: the stuck slot goes pending; Mark delivered: delivered", () => {
    expect(optimisticDelivery(stuck, "resend").delivery?.state).toBe("pending");
    expect(optimisticDelivery(stuck, "mark-delivered").delivery?.state).toBe("delivered");
  });
  it("the withdrawal slot when the answer slot is fine", () => {
    const w = item({ status: "withdrawn", delivery: { msgId: "m", state: "delivered", attempts: 1 }, withdrawal: { msgId: "w", state: "unknown", attempts: 2 } });
    expect(optimisticDelivery(w, "mark-delivered").withdrawal?.state).toBe("delivered");
    expect(optimisticDelivery(w, "resend").withdrawal?.state).toBe("pending");
    expect(optimisticDelivery(w, "resend").delivery?.state).toBe("delivered");
  });
});

describe("deliverySlot", () => {
  it("answer when the answer slot is stuck, else withdrawal", () => {
    expect(deliverySlot(item({ delivery: { msgId: "m", state: "failed", attempts: 1 } }))).toBe("answer");
    expect(deliverySlot(item({ delivery: { msgId: "m", state: "unknown", attempts: 1 } }))).toBe("answer");
    expect(deliverySlot(item({ delivery: { msgId: "m", state: "delivered", attempts: 1 }, withdrawal: { msgId: "w", state: "failed", attempts: 1 } }))).toBe("withdrawal");
  });
});

// Final fix wave, minor 3: the Undelivered row says what the slot's state means (spec §5.4 steps 4–5),
// so the user knows when Resend can send a line twice.
describe("undeliveredText", () => {
  const slot = (state: "failed" | "unknown", lastError?: string) => ({ msgId: "m", state, attempts: 1, ...(lastError ? { lastError } : {}) });
  it("unknown: may have been delivered — confirm (whatever lastError says)", () => {
    expect(undeliveredText(item({ delivery: slot("unknown") }))).toBe("may have been delivered — confirm");
    expect(undeliveredText(item({ delivery: slot("unknown", "socket hang up") }))).toBe("may have been delivered — confirm");
  });
  it("failed not-live: undelivered · Resume agent", () => {
    expect(undeliveredText(item({ delivery: slot("failed", "not-live") }))).toBe("undelivered · Resume agent");
  });
  it("failed otherwise: the lastError, or plain undelivered", () => {
    expect(undeliveredText(item({ delivery: slot("failed", "no-master") }))).toBe("undelivered · no-master");
    expect(undeliveredText(item({ delivery: slot("failed") }))).toBe("undelivered");
    expect(undeliveredText(item({ delivery: slot("failed", "x".repeat(300)) })).length).toBeLessThanOrEqual(140);
  });
  it("the stuck withdrawal slot is named as such (the slot Resend acts on)", () => {
    expect(undeliveredText(item({ delivery: { msgId: "m", state: "pending", attempts: 0 }, withdrawal: slot("unknown") })))
      .toBe("withdrawal: may have been delivered — confirm");
    expect(undeliveredText(item({ withdrawal: slot("failed", "not-live") }))).toBe("withdrawal: undelivered · Resume agent");
  });
});

describe("planAction: merge (the m key)", () => {
  const pr = item({ kind: "pr", pr: { url: "https://github.com/o/r/pull/3", number: 3 } });
  it("plans the confirm step only, never a merge", () => {
    expect(planAction({ t: "merge" }, ctx(pr))).toEqual({ t: "mergeAsk", item: pr });
  });
  it("a branch ticket: the same confirm step of its Merge", () => {
    const branch = item({ kind: "pr", pr: { local: { repo: "r", branch: "b" } } });
    expect(planAction({ t: "merge" }, ctx(branch))).toEqual({ t: "mergeAsk", item: branch });
    expect(planAction({ t: "merge" }, ctx(branch, { readOnly: true }))).toBeNull();
  });
  it("nothing for a read-only device, a closed ticket, a pr with no facts or another kind", () => {
    expect(planAction({ t: "merge" }, ctx(pr, { readOnly: true }))).toBeNull();
    expect(planAction({ t: "merge" }, ctx({ ...pr, status: "answered" }))).toBeNull();
    expect(planAction({ t: "merge" }, ctx(item({ kind: "pr" })))).toBeNull();
    expect(planAction({ t: "merge" }, ctx(item({ kind: "preview" })))).toBeNull();
    expect(planAction({ t: "merge" }, ctx(item({ kind: "deploy" })))).toBeNull();
  });
});

// A pin ticket (an agent asks to keep a widget as a page): only Pin or No answers it. No reply,
// no send, no accept: a typed text never pins.
describe("planAction: a pin ticket", () => {
  const pin = item({ kind: "question", choice: undefined, pin: { widget: "rate-x" } });
  it("pin and no answer with the value pin or no", () => {
    expect(planAction({ t: "pin" }, ctx(pin))).toEqual({ t: "answer", item: pin, value: "pin" });
    expect(planAction({ t: "no" }, ctx(pin))).toEqual({ t: "answer", item: pin, value: "no" });
  });
  it("no reply focus, no send, no accept, no pick", () => {
    const rpin = { ...pin, recommend: { value: "pin", why: "w", ruleIds: [], by: "fleet-master" as const, at: 1 } } as QueueItem;
    for (const a of [{ t: "reply" }, { t: "changes" }, { t: "send" }, { t: "accept" }, { t: "pick", key: "A" }, { t: "approve" }] as const) {
      expect(planAction(a, ctx(rpin, { draft: "pin", images: ["i1.png"] })), a.t).toBeNull();
    }
  });
  it("pin and no do nothing on any other item, read-only, or a ticket that is not open", () => {
    for (const o of [{ kind: "question" as const, choice: undefined }, {}, { kind: "preview" as const }]) {
      expect(planAction({ t: "pin" }, ctx(item(o)))).toBeNull();
      expect(planAction({ t: "no" }, ctx(item(o)))).toBeNull();
    }
    expect(planAction({ t: "pin" }, ctx(pin, { readOnly: true }))).toBeNull();
    expect(planAction({ t: "pin" }, ctx({ ...pin, status: "answered" } as QueueItem))).toBeNull();
  });
});

// A site ticket (an agent offers a frozen copy of its web files): only Keep (Replace for a new
// version) or No answers it, never with text, and not optimistic (the `pin` path).
describe("a site ticket", () => {
  const facts = { id: "s00000001", files: 1, bytes: 10, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 };
  const site = item({ kind: "site", choice: undefined, site: facts });
  const next = item({ kind: "site", choice: undefined, site: { ...facts, replaces: "s00000002", replacesTitle: "Old" } });
  it("keep and no answer a new site; replace and no a new version; nothing else answers", () => {
    expect(planAction({ t: "keep" }, ctx(site))).toEqual({ t: "answer", item: site, value: "keep" });
    expect(planAction({ t: "no" }, ctx(site))).toEqual({ t: "answer", item: site, value: "no" });
    expect(planAction({ t: "replace" }, ctx(site))).toBeNull();
    expect(planAction({ t: "replace" }, ctx(next))).toEqual({ t: "answer", item: next, value: "replace" });
    expect(planAction({ t: "keep" }, ctx(next))).toBeNull();
    expect(planAction({ t: "snooze" }, ctx(site))).toEqual({ t: "snooze", item: site, minutes: 60 });
    const rsite = { ...site, recommend: { value: "keep", why: "w", ruleIds: [], by: "fleet-master", at: 1 } } as QueueItem;
    for (const a of [{ t: "reply" }, { t: "changes" }, { t: "send" }, { t: "accept" }, { t: "pick", key: "A" }, { t: "approve" }, { t: "pin" }] as const) {
      expect(planAction(a, ctx(rsite, { draft: "keep", images: ["i1.png"] })), a.t).toBeNull();
    }
  });
  it("keep and replace do nothing on another item, read-only, or a ticket that is not open", () => {
    for (const o of [{ kind: "question" as const, choice: undefined }, {}, { kind: "question" as const, choice: undefined, pin: { widget: "w" } }]) {
      expect(planAction({ t: "keep" }, ctx(item(o)))).toBeNull();
      expect(planAction({ t: "replace" }, ctx(item(o)))).toBeNull();
    }
    expect(planAction({ t: "keep" }, ctx(site, { readOnly: true }))).toBeNull();
    expect(planAction({ t: "keep" }, ctx({ ...site, status: "answered" } as QueueItem))).toBeNull();
  });
  it("the answer goes to the person's path (not optimistic), never to respond; a wrong value is not sent", async () => {
    const sent: unknown[][] = [];
    const respond = async () => { throw new Error("respond on a site ticket"); };
    const pin = async (...a: unknown[]) => { sent.push(a); return true; };
    expect(await runAnswer({ t: "answer", item: site, value: "keep" }, { respond, clearDraft: () => {}, pin })).toBe(true);
    expect(await runAnswer({ t: "answer", item: site, value: "no" }, { respond, clearDraft: () => {}, pin })).toBe(true);
    expect(await runAnswer({ t: "answer", item: next, value: "replace" }, { respond, clearDraft: () => {}, pin })).toBe(true);
    expect(await runAnswer({ t: "answer", item: site, value: "replace" }, { respond, clearDraft: () => {}, pin })).toBe(false);
    expect(await runAnswer({ t: "answer", item: next, value: "keep" }, { respond, clearDraft: () => {}, pin })).toBe(false);
    expect(await runAnswer({ t: "answer", item: site, value: "reply", text: "yes" }, { respond, clearDraft: () => {}, pin })).toBe(false);
    expect(sent).toEqual([[site, "keep"], [site, "no"], [next, "replace"]]);
  });
});

describe("a secret ticket's plans", () => {
  const sec = item({ kind: "question", choice: undefined, secret: { name: "WEATHER_API_KEY" } });
  it("s goes to the ticket's field, n says no, the snooze stays; no reply, pick or accept; nothing read-only", () => {
    expect(planAction({ t: "save" }, ctx(sec))).toEqual({ t: "saveSecret", item: sec });
    expect(planAction({ t: "no" }, ctx(sec))).toEqual({ t: "answer", item: sec, value: "no" });
    expect(planAction({ t: "snooze" }, ctx(sec))).toEqual({ t: "snooze", item: sec, minutes: 60 });
    for (const a of [{ t: "reply" }, { t: "pick", key: "A" }, { t: "accept" }, { t: "pin" }] as const) expect(planAction(a, ctx(sec, { draft: "example-value" })), a.t).toBeNull();
    expect(planAction({ t: "save" }, ctx(sec, { readOnly: true }))).toBeNull();
  });
  it("runAnswer: only No, to the person's path; no other value is sent", async () => {
    const pins: unknown[] = [];
    const d = { respond: async () => { throw new Error("no respond"); }, clearDraft: () => {}, pin: async (...a: unknown[]) => { pins.push(a); return true; } };
    expect(await runAnswer({ t: "answer", item: sec, value: "no" }, d)).toBe(true);
    expect(await runAnswer({ t: "answer", item: sec, value: "saved" }, d)).toBe(false);
    expect(pins).toEqual([[sec, "no"]]);
  });
});
