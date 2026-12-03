// server/chief/queue/notice.readers.test.ts — the parts of the Queue that work for an agent's ticket
// leave a notice alone: no suggestion, no auto answer, no undo, no "agent gone", no line to an agent.
// The stores, the actions and the scan are the real ones.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { EventHub } from "../../events.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import type { Caller } from "../auth.js";
import { QueueActions, userAnswersOnly } from "./actions.js";
import { get, harness, lines, ok, patch, raw } from "./actions.fixture.js";
import { AutoAnswer } from "./auto.js";
import { Deliverer, RETENTION_MS } from "./deliver.js";
import { isNotice } from "./notice.js";
import { QueueStore, type NewItem } from "./store.js";
import { isAgentItem, type QueueItem } from "./types.js";

const DAY = 86_400_000;
const UNDO_MS = 600_000;
const MASTER: Caller = { level: "master", agentHeaders: true, agentId: FLEET_MASTER_ID, kind: "fleet-master" };
const LEAD: Caller = { level: "lead", agentHeaders: true, agentId: "lead-notice", kind: "lead" };
const USER: Caller = { level: "user", agentHeaders: false, device: "phone" };
const NOTICE: NewItem = {
  kind: "question", agentId: "console", createdBy: { agentId: "console", kind: "script" }, repo: "script/notice", area: "script/notice",
  title: "Disk is 91 percent full", body: "/var: 4 GB free", blocking: false,
};
const question: NewItem = { ...NOTICE, agentId: "a1", createdBy: { agentId: "a1", kind: "worker" } };

let root: string;
let clock: number;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "notice-readers-")); clock = 50 * DAY; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

// Every agent that a ticket names exists, but for "gone"; what a part sends is in `sent`.
async function setup() {
  const h = harness(root, () => clock);
  const sent: string[] = [];
  const agents = {
    load: async (id: string) => ({ id, kind: id === FLEET_MASTER_ID ? "fleet-master" : undefined }) as AgentRecord,
    exists: async (id: string) => id !== "console" && id !== "gone",
  };
  const actions = new QueueActions({
    store: h.store, rules: h.rules, decisions: h.decisions, agents, deliverer: h.kicker, inbox: { cancel: () => "absent" },
    audit: h.audit, undoMs: UNDO_MS, now: () => clock, log: h.log, mergeState: async () => ({ state: "not-merged", detail: "open" }),
  });
  const auto = new AutoAnswer({
    store: h.store, rules: h.rules, agents, audit: h.audit, deliverer: h.kicker, mode: () => "hardened", threshold: 0.5, undoMs: UNDO_MS,
    onAuto: () => { sent.push("auto"); }, now: () => clock, log: h.log,
  });
  const deliverer = new Deliverer({
    store: h.store, agents, composer: { inputInternal: async (id) => { sent.push(id); return { code: 200, body: { delivered: true } }; } },
    inbox: { pushConsole: async () => { sent.push("master"); } }, rules: { hit: async () => { sent.push("hit"); } },
    hub: new EventHub(), now: () => clock, undoMs: UNDO_MS, log: h.log,
  });
  // A rule that fits each ticket of the area.
  const { rule } = await h.rules.add({ text: "close it", state: "active", kind: "decision", source: { origin: "panel" }, scope: { area: "*", audience: "all" } });
  const { id } = await h.store.add(NOTICE);
  return { ...h, actions, auto, deliverer, sent, ruleId: rule.id, id };
}
// The stored form after Done or after a text: closed for the person, nothing to send.
const answered = (value: string, text?: string) => (i: QueueItem): QueueItem => ({
  ...i, status: "answered", answerSeq: 1, answer: { value, ...(text ? { text } : {}), by: "user", via: "tab", at: clock },
  delivery: { msgId: `${i.id}-1`, state: "delivered", attempts: 0 },
});

describe("a notice in the store", () => {
  it("a restart reads it again with who made it: a notice, and no ticket of an agent", async () => {
    const f = await setup();
    const again = await new QueueStore(join(root, "queue"), { now: () => clock, log: f.log }).list();
    expect(again).toEqual([await get(f, f.id)]);
    expect([again.map(isNotice), again.map(isAgentItem), f.logs]).toEqual([[true], [false], []]);
  });
});

describe("only the person answers a notice", () => {
  it("no suggestion and no auto answer of the master; nothing is written", async () => {
    const f = await setup();
    const before = raw(f, f.id);
    expect(await userAnswersOnly(await get(f, f.id), { load: async () => null })).toBe(true);
    expect((await f.actions.recommend(f.id, { value: "reply", text: "fine", why: "w", ruleIds: [f.ruleId] }, MASTER)).code).toBe(409);
    expect((await f.auto.apply(f.id, { value: "reply", text: "fine", auto: true, ruleIds: [f.ruleId], confidence: 0.99 }, MASTER)).code).toBe(409);
    expect([raw(f, f.id), f.sent, f.kicks]).toEqual([before, [], []]);
  });
  it("the master and a lead do not withdraw it; the person does", async () => {
    const f = await setup();
    for (const c of [MASTER, LEAD]) expect((await f.actions.withdraw(f.id, c)).code).toBe(403);
    expect((await get(f, f.id)).status).toBe("open");
    expect(ok(await f.actions.withdraw(f.id, USER)).status).toBe("withdrawn");
  });
  it("no undo of a closed one, as the page shows none", async () => {
    const f = await setup();
    await patch(f, f.id, answered("approve"));
    expect((await f.actions.undo(f.id, USER, {})).code).toBe(409);
    expect([(await get(f, f.id)).status, await lines(f)]).toEqual(["answered", []]);
  });
});

// What the routes of an image and of "Resend" and "Mark delivered" do with it (api.ts).
describe("a notice takes no image and has nothing to send again", () => {
  it.each<[string, ((i: QueueItem) => QueueItem) | null]>([
    ["open", null], ["after Done", answered("approve")], ["after a text", answered("reply", "I look at it")],
  ])("%s: each is refused, and nothing is written", async (_name, to) => {
    const f = await setup();
    if (to) await patch(f, f.id, to);
    const before = raw(f, f.id);
    expect(await f.actions.answerImage(f.id, Buffer.from("x"))).toEqual({ code: 400, error: "this ticket takes no images" });
    for (const action of ["resend", "mark-delivered"]) {
      for (const slot of ["answer", "withdrawal"]) {
        expect([action, slot, await f.actions.deliveryAction(f.id, action, slot)]).toMatchObject([action, slot, { code: 409, body: { error: "only an unknown or failed slot" } }]);
      }
    }
    expect([raw(f, f.id), f.sent, f.kicks]).toEqual([before, [], []]);
  });
});

describe("the scan of the Queue", () => {
  it("an open notice waits for the person: it has no agent that is gone, and a snooze ends", async () => {
    const f = await setup();
    const { id: other } = await f.store.add({ ...question, agentId: "gone" });
    await f.deliverer.tick();
    expect([(await get(f, f.id)).status, (await get(f, other)).status]).toEqual(["open", "withdrawn"]);
    ok(await f.actions.snooze(f.id, 60));
    await f.deliverer.tick();
    expect((await get(f, f.id)).status).toBe("snoozed");
    clock += 60 * 60_000;
    await f.deliverer.tick();
    expect([(await get(f, f.id)).status, f.sent]).toEqual(["open", []]);
  });
  it("an answered or withdrawn one sends nothing to an agent, and goes after the time of each closed ticket", async () => {
    const f = await setup();
    const { id: text } = await f.store.add({ ...NOTICE, title: "Another one" });
    const { id: gone } = await f.store.add({ ...NOTICE, title: "A third one" });
    await patch(f, f.id, answered("approve"));
    await patch(f, text, answered("reply", "I look at it"));
    ok(await f.actions.withdraw(gone, USER));
    clock += UNDO_MS;
    await f.deliverer.tick();
    for (const id of [f.id, text, gone]) expect((await get(f, id)).closedAt).toBeDefined();
    clock += RETENTION_MS + DAY;
    await f.deliverer.tick();
    expect([await f.store.list(), f.sent]).toEqual([[], []]);
  });
});
