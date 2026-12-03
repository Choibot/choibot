// What the user does to a notice (notice.ts): the answer closes it and goes nowhere.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Caller } from "../auth.js";
import { QueueActions } from "./actions.js";
import { auditLines, get, harness, lines, ok, raw, reset, ruleEvents } from "./actions.fixture.js";
import { Deliverer, type DelivererDeps } from "./deliver.js";
import type { NewItem } from "./store.js";

let root: string;
let clock: number;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "chief-notice-actions-")); clock = 7_000_000; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const NOTICE: NewItem = {
  kind: "question", agentId: "console", createdBy: { agentId: "console", kind: "script" },
  repo: "script/notice", area: "script/notice", title: "Backup failed", body: "The disk is full.", blocking: false,
};
const USER: Caller = { level: "user", agentHeaders: false, device: "phone" };

async function setup() {
  const h = harness(root, () => clock);
  const mergeState = vi.fn(async () => ({ state: "not-merged" as const, detail: "open" }));
  const onRuleAnswered = vi.fn();
  const actions = new QueueActions({
    store: h.store, rules: h.rules, decisions: h.decisions, agents: { load: async () => null },
    deliverer: h.kicker, inbox: { cancel: () => "absent" }, audit: h.audit,
    undoMs: 600_000, now: () => clock, log: h.log, mergeState, onRuleAnswered,
  });
  const { id } = await h.store.add(NOTICE);
  reset(h);
  clock += 1000;
  return { ...h, actions, id, mergeState, onRuleAnswered };
}

describe("answerUser on a notice", () => {
  for (const [name, body, answer] of [
    ["Done", { value: "approve" }, { value: "approve" }],
    ["a text", { value: "reply", text: "I freed 5 GB." }, { value: "reply", text: "I freed 5 GB." }],
  ] as const) {
    it(`${name} closes it at once: no agent is told, no rule and no decision is kept, no merge is asked`, async () => {
      const f = await setup();
      const item = ok(await f.actions.answerUser(f.id, body, "tab"));
      expect(item).toMatchObject({ status: "answered", answerSeq: 1, closedAt: clock, delivery: { state: "delivered", attempts: 0 } });
      expect(item.answer).toEqual({ ...answer, by: "user", via: "tab", at: clock });
      expect(await get(f, f.id)).toEqual({ ...item, updatedAt: clock });
      // One write under the lock, and nothing else: no kick, no decision line, no rule, no audit.
      expect(f.steps).toEqual([{ what: "write", held: 1 }]);
      expect(f.kicks).toEqual([]);
      expect([await lines(f), await ruleEvents(f), await auditLines(f), f.logs]).toEqual([[], [], [], []]);
      expect(f.mergeState).not.toHaveBeenCalled();
      expect(f.onRuleAnswered).not.toHaveBeenCalled();
    });
  }

  it("a tap in Telegram is the same answer; a second answer is refused", async () => {
    const f = await setup();
    expect(ok(await f.actions.answerUser(f.id, { value: "approve" }, "telegram")).answer?.via).toBe("telegram");
    const before = raw(f, f.id);
    expect(await f.actions.answerUser(f.id, { value: "reply", text: "x" }, "tab")).toMatchObject({ code: 409, body: { error: "already answered", item: { id: f.id } } });
    expect(raw(f, f.id)).toBe(before);
  });

  it("a wrong answer or an image writes nothing, and the next one counts", async () => {
    const f = await setup();
    const before = raw(f, f.id);
    expect(await f.actions.answerUser(f.id, { value: "changes", text: "x" }, "tab")).toEqual({ code: 400, body: { error: "value must be approve or reply" } });
    expect(await f.actions.answerUser(f.id, { value: "reply", text: "x", images: ["d-0123456789abcdef.png"] }, "tab")).toEqual({ code: 400, body: { error: "a notice takes no images" } });
    expect(await f.actions.answerImage(f.id, Buffer.from("x"))).toEqual({ code: 400, error: "this ticket takes no images" });
    expect(raw(f, f.id)).toBe(before);
    ok(await f.actions.answerUser(f.id, { value: "approve" }, "tab"));
  });

  it("a snoozed one takes the answer too", async () => {
    const f = await setup();
    ok(await f.actions.snooze(f.id, 60));
    const item = ok(await f.actions.answerUser(f.id, { value: "approve" }, "tab"));
    expect([item.status, "snoozedUntil" in item]).toEqual(["answered", false]);
  });
});

describe("the other actions on a notice", () => {
  it("there is no undo: nothing went out", async () => {
    const f = await setup();
    ok(await f.actions.answerUser(f.id, { value: "approve" }, "tab"));
    expect(await f.actions.undo(f.id, USER)).toMatchObject({ code: 409, body: { error: "nothing to undo" } });
    expect((await get(f, f.id)).status).toBe("answered");
  });

  it("the user withdraws it, and no agent does", async () => {
    const f = await setup();
    const agent: Caller = { level: "agent", agentHeaders: true, agentId: "a1", kind: "worker" };
    expect(await f.actions.withdraw(f.id, agent)).toEqual({ code: 403, body: { error: "only the user can withdraw a ticket of the console" } });
    expect(ok(await f.actions.withdraw(f.id, USER))).toMatchObject({ status: "withdrawn", closedAt: clock });
    expect(f.kicks).toEqual([]);
  });

  it("a snooze ends on its time, as for each other ticket; an answered one is sent to nobody by the scan", async () => {
    const f = await setup();
    // The agents, the composer, the inbox and the rules: the scan asks none of them for a notice.
    const used = vi.fn(async () => { throw new Error("not for a notice"); });
    const deliverer = new Deliverer({
      store: f.store, now: () => clock, log: f.log, undoMs: 600_000, hub: { subscribe: () => () => {} },
      agents: { load: used, exists: used }, composer: { inputInternal: used }, inbox: { pushConsole: used }, rules: { hit: used },
    } as unknown as DelivererDeps);
    ok(await f.actions.snooze(f.id, 60));
    await deliverer.tick();
    expect((await get(f, f.id)).status).toBe("snoozed");
    clock += 60 * 60_000;
    await deliverer.tick();
    expect((await get(f, f.id)).status).toBe("open");
    ok(await f.actions.answerUser(f.id, { value: "approve" }, "tab"));
    const before = raw(f, f.id);
    clock += 24 * 60 * 60_000;
    await deliverer.tick();
    expect(raw(f, f.id)).toBe(before);
    expect(used).not.toHaveBeenCalled();
    expect(f.logs).toEqual([]);
  });
});
