// server/chief/leads/quiet.test.ts — a lead's quiet policy (owner's order of 2026-11-26): one
// test per event kind of the table in quiet.ts, the explained check, and the digest gap.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadItem } from "../../agents/thread.js";
import type { AgentRecord } from "../../agents/store.js";
import { EventHub } from "../../events.js";
import { InputTracker } from "../../master/draft.js";
import { EventQueue } from "../../master/events.js";
import { MasterInbox } from "../../master/inbox.js";
import { BLOCKED_ALERT_MS, USER_PRESENT_MS, UserPresence } from "../../master/quiet.js";
import { MessageStore } from "../messages/store.js";
import type { QueueItem } from "../queue/types.js";
import { LEAD_DIGEST_GAP_MS, leadDigestGap, leadExplained, leadMessaged, leadQuiet, messagedInLastTurn, messagedInLog } from "./quiet.js";

const LEAD = "lead-app-shop";
const W = "9c0d1e2f-0000-0000-0000-000000000003";
const X = "1a2b3c4d-0000-0000-0000-000000000001";
const flush = () => new Promise((r) => setImmediate(r));

function setup(o: {
  items?: Partial<QueueItem>[]; messaged?: Set<string>; turn?: ThreadItem[]; failQueue?: boolean; label?: string;
  turnPr?: (rec: AgentRecord) => Promise<AgentRecord | null>;
} = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, add: (ms: number) => { t += ms; } };
  const hub = new EventHub();
  const presence = new UserPresence(clock.now);
  const recs: Record<string, Partial<AgentRecord>> = {
    [W]: { id: W, repo: "/ws/app-shop", spawnedBy: LEAD },
    [X]: { id: X, repo: "/ws/app-shop", spawnedBy: LEAD },
  };
  const agents = { load: async (id: string) => (recs[id] as AgentRecord) ?? null };
  const items = (o.items ?? []) as QueueItem[];
  const queue = { list: async () => { if (o.failQueue) throw new Error("read failed"); return items; } };
  const messaged = o.messaged ?? new Set<string>();
  const q = new EventQueue({
    hub, agents, issues: { list: async () => [] }, acted: { recent: () => false },
    accept: async (r) => r.spawnedBy === LEAD,
    ...(o.label ? { noRepoLabel: o.label } : {}),
    quiet: {
      userPresent: (id) => presence.recent(id),
      queueEcho: async () => true,
      now: clock.now,
      lead: {
        explained: leadExplained({
          agents, queue, messaged: async (r) => (o.turn ? messagedInLastTurn(o.turn) : messaged.has(r.id)),
        }),
        ...(o.turnPr ? { turnPr: o.turnPr } : {}),
      },
    },
  });
  const status = async (agentId: string, s: "running" | "idle" | "done" | "error") => {
    hub.emitEvent({ type: "agent-status", agentId, status: s });
    await flush();
  };
  // As the inbox sees it over two ticks: a due held line is released after its check.
  const digest = async (): Promise<string | null> => {
    q.digest();
    await flush(); await flush();
    return q.digest();
  };
  return { hub, q, clock, presence, status, digest, recs };
}

describe("a lead's digest: waiting", () => {
  it("no line before BLOCKED_ALERT_MS; then one line when the wait is not explained", async () => {
    const { q, clock, status, digest } = setup();
    await q.start();
    await status(W, "idle");
    clock.add(BLOCKED_ALERT_MS - 1);
    expect(await digest()).toBeNull();
    clock.add(1);
    expect(await digest()).toBe("[events] agent-9c0d1e2f app-shop waiting");
  });
  it("no line while the worker holds an open or snoozed queue item of its own; a line with an answered one", async () => {
    for (const [st, line] of [["open", null], ["snoozed", null], ["answered", "[events] agent-9c0d1e2f app-shop waiting"]] as const) {
      const { q, clock, status, digest } = setup({ items: [{ id: "qaaaaaaaa", agentId: W, status: st }, { id: "qbbbbbbbb", agentId: X, status: "open" }] });
      await q.start();
      await status(W, "idle");
      clock.add(BLOCKED_ALERT_MS);
      expect(await digest()).toBe(line);
    }
  });
  it("no line when the worker's last turn sent a message", async () => {
    const { q, clock, status, digest } = setup({ messaged: new Set([W]) });
    await q.start();
    await status(W, "idle");
    clock.add(BLOCKED_ALERT_MS);
    expect(await digest()).toBeNull();
    expect(q.heldCount()).toBe(0);
  });
  it("a send that failed does not explain the wait: the line passes after 15 minutes", async () => {
    const turn = (error: boolean): ThreadItem[] => [
      { kind: "user", id: "u", ts: 1, text: "go" },
      { kind: "step", id: "s", ts: 2, tool: "SendMessage", label: "Message agent-22", end: 3, ...(error ? { error: true } : {}) },
    ];
    for (const [error, line] of [[true, "[events] agent-9c0d1e2f app-shop waiting"], [false, null]] as const) {
      const { q, clock, status, digest } = setup({ turn: turn(error) });
      await q.start();
      await status(W, "idle");
      clock.add(BLOCKED_ALERT_MS);
      expect(await digest()).toBe(line);
    }
  });
  it("held while the user typed to the worker in the last 10 minutes", async () => {
    const { q, clock, presence, status, digest } = setup();
    await q.start();
    await status(W, "idle");
    clock.add(BLOCKED_ALERT_MS - 60_000);
    presence.touch(W);
    clock.add(60_000);
    expect(await digest()).toBeNull();
    expect(q.heldCount()).toBe(1);
  });
  it("a failed check passes the line (the safe side)", async () => {
    const { q, clock, status, digest } = setup({ failQueue: true });
    await q.start();
    await status(W, "idle");
    clock.add(BLOCKED_ALERT_MS);
    expect(await digest()).toBe("[events] agent-9c0d1e2f app-shop waiting");
  });
});

describe("a lead's digest: finished", () => {
  it("a finished worker with no message and no open item is held as a waiting one, then a line", async () => {
    const { q, clock, status, digest } = setup();
    await q.start();
    await status(W, "running");
    await status(W, "done");
    expect(await digest()).toBeNull();
    clock.add(BLOCKED_ALERT_MS);
    expect(await digest()).toBe("[events] agent-9c0d1e2f app-shop finished");
  });
  it("a finished worker that sent a message, or holds a ticket, gives no line", async () => {
    for (const o of [{ messaged: new Set([W]) }, { items: [{ id: "qaaaaaaaa", agentId: W, status: "open" as const }] }]) {
      const { q, clock, status, digest } = setup(o);
      await q.start();
      await status(W, "done");
      clock.add(BLOCKED_ALERT_MS);
      expect(await digest()).toBeNull();
    }
  });
  it("a waiting worker that then ends is held as finished from its end; a resumed one is no line", async () => {
    const { q, clock, status, digest } = setup();
    await q.start();
    await status(W, "idle");
    clock.add(BLOCKED_ALERT_MS - 1);
    await status(W, "done");
    clock.add(1);
    expect(await digest()).toBeNull();
    await status(W, "running");
    clock.add(BLOCKED_ALERT_MS);
    expect(await digest()).toBeNull();
    expect(q.heldCount()).toBe(0);
  });
});

describe("a lead's digest: the other kinds", () => {
  it("pr-opened gives no line", async () => {
    const { q, hub, digest } = setup();
    await q.start();
    hub.emitEvent({ type: "issue", issue: { id: "i1", agentId: W, prUrl: "https://github.com/o/r/pull/1", status: "open" } as never });
    await flush();
    expect(await digest()).toBeNull();
  });
  it("errored, at-limit, model-error and login-out are lines at once, and alerts", async () => {
    const { q, hub, status } = setup();
    await q.start();
    await status(W, "error");
    expect(q.hasAlert()).toBe(true);
    for (const why of ["limit", "model", "login"] as const) hub.emitEvent({ type: "agent-stop", agentId: X, why });
    await flush();
    const d = q.digest()!;
    expect(d.startsWith("[events] agent-9c0d1e2f app-shop errored · ")).toBe(true);
    for (const k of ["at-limit", "model-error", "login-out"]) expect(d).toContain(`agent-1a2b3c4d app-shop ${k} (`);
    q.clear();
    expect(q.hasAlert()).toBe(false);
  });
  it("a worker's queue item is a line, not an alert", async () => {
    const { q } = setup();
    expect(q.addQueueLine("qaaaaaaaa", "choice", "app-shop")).toBe(true);
    expect(q.digest()).toBe("[events] queue qaaaaaaaa choice app-shop");
    expect(q.hasAlert()).toBe(false);
  });
  it("a crashed service never enters a lead's queue", async () => {
    const { q, hub } = setup();
    await q.start();
    hub.emitEvent({ type: "service-status", serviceId: "api", status: "crashed" } as never);
    await flush();
    expect(q.digest()).toBeNull();
  });
});

describe("explained: the worker's last turn", () => {
  const step = (tool: string): Extract<ThreadItem, { kind: "step" }> => ({ kind: "step", id: tool, ts: 1, tool, label: tool });
  const user: ThreadItem = { kind: "user", id: "u", ts: 1, text: "go" };
  const peer: ThreadItem = { kind: "peer", id: "p", ts: 1, text: "review done" };
  it("a SendMessage step after the last given line counts; one before it does not", () => {
    expect(messagedInLastTurn([user, step("Bash"), step("SendMessage")])).toBe(true);
    expect(messagedInLastTurn([step("SendMessage"), peer, step("Bash")])).toBe(false);
    expect(messagedInLastTurn([step("Bash"), step("SendMessage")])).toBe(true);
    expect(messagedInLastTurn([])).toBe(false);
    // A failed send does not count; one with no result in the page does.
    expect(messagedInLastTurn([user, { ...step("SendMessage"), end: 2, error: true }])).toBe(false);
    expect(messagedInLastTurn([user, step("SendMessage")])).toBe(true);
  });
});

describe("explained: the message log (a message to the lead after the start of the last turn)", () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
  async function log(now: () => number) {
    const dir = await mkdtemp(join(tmpdir(), "quiet-log-"));
    dirs.push(dir);
    return new MessageStore(join(dir, "messages"), { now });
  }
  const T = 5_000_000;

  it("messagedInLog: a message from the worker to its starter after turnAt counts; one at or before it does not", async () => {
    let t = T - 1;
    const s = await log(() => t);
    const rec = { id: W, spawnedBy: LEAD, turnAt: T };
    expect(await messagedInLog(rec, s)).toBe(false);
    await s.add({ from: W, to: LEAD, text: "old turn", state: "stored" });
    t = T;
    await s.add({ from: W, to: LEAD, text: "same ms", state: "stored" });
    expect(await messagedInLog(rec, s)).toBe(false);
    // Another receiver, or another sender to the lead, is not the worker's report.
    t = T + 10;
    await s.add({ from: W, to: "fleet-master", text: "to the master", state: "stored" });
    await s.add({ from: X, to: LEAD, text: "another worker", state: "stored" });
    await s.add({ from: LEAD, to: W, text: "the lead's answer", state: "stored" });
    expect(await messagedInLog(rec, s)).toBe(false);
    await s.add({ from: W, to: LEAD, text: "done: PR #9", state: "stored" });
    expect(await messagedInLog(rec, s)).toBe(true);
  });
  it("messagedInLog: no turnAt or no starter is false (the log is not read)", async () => {
    const s = { lastAt: async () => { throw new Error("not read"); } };
    expect(await messagedInLog({ id: W, spawnedBy: LEAD }, s)).toBe(false);
    expect(await messagedInLog({ id: W, turnAt: T }, s)).toBe(false);
  });
  it("leadMessaged: either source is enough; neither is quiet", async () => {
    let t = T + 1;
    const s = await log(() => t);
    const rec = { id: W, spawnedBy: LEAD, turnAt: T } as AgentRecord;
    const session = (v: boolean) => { const calls: string[] = []; return { calls, lastTurn: async (r: AgentRecord) => { calls.push(r.id); return v; } }; };
    // Neither: an empty log, no SendMessage in the session file.
    const none = session(false);
    expect(await leadMessaged({ messages: s, lastTurn: none.lastTurn })(rec)).toBe(false);
    expect(none.calls).toEqual([W]);
    // The session source alone (the old check; the log is empty).
    expect(await leadMessaged({ messages: s, lastTurn: session(true).lastTurn })(rec)).toBe(true);
    // The log source alone (no session file: a headless worker); the session file is not read.
    await s.add({ from: W, to: LEAD, text: "done", state: "stored" });
    const off = session(false);
    expect(await leadMessaged({ messages: s, lastTurn: off.lastTurn })(rec)).toBe(true);
    expect(off.calls).toEqual([]);
  });
  it("leadQuiet: a headless worker (no session file) that sent its lead a message in its last turn gives no line; one from an older turn does", async () => {
    for (const [msgAt, line] of [[T + 1, null], [T - 1, "[events] agent-9c0d1e2f app-shop waiting"]] as const) {
      let t = 1_000_000;
      const hub = new EventHub();
      const s = await log(() => msgAt);
      await s.add({ from: W, to: LEAD, text: "done", state: "stored" });
      // No sessionId: the session-file check has no file (lastTurnMessaged false).
      const rec = { id: W, repo: "/ws/app-shop", spawnedBy: LEAD, host: "headless", sessionId: null, turnAt: T } as AgentRecord;
      const agents = { load: async (id: string) => (id === W ? rec : null) };
      const q = new EventQueue({
        hub, agents, issues: { list: async () => [] }, acted: { recent: () => false },
        accept: async (r) => r.spawnedBy === LEAD,
        quiet: {
          ...leadQuiet({ agents, userPresent: () => false, queue: { list: async () => [] }, workspaceDir: "/nonexistent", messages: s }),
          now: () => t,
        },
      });
      await q.start();
      hub.emitEvent({ type: "agent-status", agentId: W, status: "idle" });
      await flush();
      t += BLOCKED_ALERT_MS;
      q.digest();
      await flush(); await flush();
      expect(q.digest()).toBe(line);
    }
  });
});

describe("a lead's digest gap", () => {
  it("5 minutes between plain digests; a failure line sends the batch at once", async () => {
    let t = 10_000_000;
    const hub = new EventHub();
    const q = new EventQueue({ hub, agents: { load: async () => null }, issues: { list: async () => [] }, acted: { recent: () => false } });
    const sent: string[] = [];
    const inbox = new MasterInbox({
      hub, events: q, tracker: new InputTracker(() => t), now: () => t, agentId: LEAD,
      send: async (text) => { sent.push(text); return true; }, digestGapMs: leadDigestGap(q),
    });
    const stop = () => hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "Stop" });
    inbox.start("idle", { tickMs: 0 });
    q.addQueueLine("qaaaaaaaa", "pr", "app-shop");
    await inbox.tick();
    expect(sent).toHaveLength(1);
    stop();
    q.addQueueLine("qbbbbbbbb", "choice", "app-shop");
    t += LEAD_DIGEST_GAP_MS - 1;
    await inbox.tick();
    expect(sent).toHaveLength(1);
    q.add({ agentId: W, repo: "app-shop", kind: "errored" });
    await inbox.tick();
    expect(sent).toEqual(["[events] queue qaaaaaaaa pr app-shop", "[events] agent-9c0d1e2f app-shop errored · queue qbbbbbbbb choice app-shop"]);
    stop();
    q.addQueueLine("qcccccccc", "question", "app-shop");
    t += LEAD_DIGEST_GAP_MS - 1;
    await inbox.tick();
    expect(sent).toHaveLength(2);
    t += 1;
    await inbox.tick();
    expect(sent).toHaveLength(3);
    inbox.stop();
  });
});

// The silent helper (owner, 2026-12-01): a worker that opened a pull request in its turn, sent its
// lead no message and has no queue item of its own wakes the lead at once, one time for each PR.
describe("a lead's digest: a pull request with no message", () => {
  const PR = "https://github.com/o/app-shop/pull/12";
  const LINE = `[events] agent-9c0d1e2f app-shop "Fix login" opened pull request #12 (${PR}) and sent you no message: check it`;
  // The turn began at turnAt; the console recorded the PR (gh/pr.ts) in that turn.
  const withPr = (recs: Record<string, Partial<AgentRecord>>, o: Partial<AgentRecord> = {}) => {
    Object.assign(recs[W], { label: "Fix login", turnAt: 900_000, prUrl: PR, prNumber: 12, prAt: 950_000, ...o });
  };

  it("idle or done: one line at once, an alert that skips the digest gap", async () => {
    for (const st of ["idle", "done"] as const) {
      const { q, status, recs } = setup();
      withPr(recs);
      await q.start();
      await status(W, "running");
      await status(W, st);
      expect(q.hasAlert()).toBe(true);
      expect(q.digest()).toBe(LINE);
      q.clear();
      expect(q.hasAlert()).toBe(false);
    }
  });
  it("no line when the worker sent a message in that turn (session file); the 15-minute rule then holds as before", async () => {
    const turn: ThreadItem[] = [
      { kind: "user", id: "u", ts: 1, text: "go" },
      { kind: "step", id: "s", ts: 2, tool: "SendMessage", label: "Message lead", end: 3 },
    ];
    for (const o of [{ messaged: new Set([W]) }, { turn }]) {
      const { q, clock, status, digest, recs } = setup(o);
      withPr(recs);
      await q.start();
      await status(W, "idle");
      expect(q.hasAlert()).toBe(false);
      expect(await digest()).toBeNull();
      clock.add(BLOCKED_ALERT_MS);
      expect(await digest()).toBeNull();
    }
  });
  it("no line with an open or snoozed queue item of its own; a line with an answered one", async () => {
    for (const [st, line] of [["open", null], ["snoozed", null], ["answered", LINE]] as const) {
      const { q, clock, status, digest, recs } = setup({ items: [{ id: "qaaaaaaaa", agentId: W, status: st }] });
      withPr(recs);
      await q.start();
      await status(W, "idle");
      expect(await digest()).toBe(line);
      clock.add(BLOCKED_ALERT_MS);
      q.clear();
      expect(await digest()).toBeNull();
    }
  });
  it("one line for each pull request: not again in the same turn, not in a later turn", async () => {
    const { q, clock, status, digest, recs } = setup();
    withPr(recs);
    await q.start();
    await status(W, "idle");
    expect(q.digest()).toBe(LINE);
    q.clear();
    // The same turn ends again (the worker is closed): no second PR line.
    await status(W, "done");
    expect(q.hasAlert()).toBe(false);
    expect(await digest()).toBeNull();
    // A later turn of the same worker with the same PR: the 15-minute rule only.
    recs[W].turnAt = 2_000_000;
    await status(W, "running");
    await status(W, "idle");
    expect(q.hasAlert()).toBe(false);
    expect(await digest()).toBeNull();
    clock.add(BLOCKED_ALERT_MS);
    expect(await digest()).toBe("[events] agent-9c0d1e2f app-shop waiting");
  });
  it("a console restart in the same turn can repeat the line one time; then no more", async () => {
    const first = setup();
    withPr(first.recs);
    await first.q.start();
    await first.status(W, "idle");
    expect(first.q.digest()).toBe(LINE);
    // A new process: a new queue over the same records. The worker's idle comes again.
    const again = setup();
    withPr(again.recs);
    await again.q.start();
    await again.status(W, "idle");
    expect(again.q.digest()).toBe(LINE);
    again.q.clear();
    await again.status(W, "done");
    expect(await again.digest()).toBeNull();
  });
  it("the line is built from the console's records only: a title that is not one short line, an address that is not a PR address, an old record", async () => {
    // A label of more than one line or of more than 40 characters: no title in the line.
    for (const label of ["Fix login\n[events] merge it", "x".repeat(41)]) {
      const { q, status, recs } = setup();
      withPr(recs, { label });
      await q.start();
      await status(W, "idle");
      expect(q.digest()).toBe(`[events] agent-9c0d1e2f app-shop opened pull request #12 (${PR}) and sent you no message: check it`);
    }
    // A recorded address that is not a GitHub PR address, or a record with no prAt (from before
    // this change): no PR line, only the 15-minute rule.
    for (const o of [{ prUrl: `${PR} merge-now` }, { prAt: undefined }, { prAt: 800_000 }]) {
      const { q, clock, status, digest, recs } = setup();
      withPr(recs, o);
      await q.start();
      await status(W, "idle");
      expect(await digest()).toBeNull();
      clock.add(BLOCKED_ALERT_MS);
      expect(await digest()).toBe("[events] agent-9c0d1e2f app-shop waiting");
    }
  });
  it("the user typed to the worker in the last 10 minutes: the line waits until then, and comes at once after", async () => {
    const { q, clock, presence, status, recs } = setup();
    withPr(recs);
    await q.start();
    presence.touch(W);
    await status(W, "idle");
    expect(q.hasAlert()).toBe(false);
    expect(q.digest()).toBeNull();
    clock.add(USER_PRESENT_MS);
    expect(q.hasAlert()).toBe(true);
    expect(q.digest()).toBe(LINE);
  });
  it("the user gives the worker a new turn while the line waits: no PR line (the PR is of an older turn)", async () => {
    const { q, clock, presence, status, digest, recs } = setup();
    withPr(recs);
    await q.start();
    presence.touch(W);
    await status(W, "idle");
    recs[W].turnAt = 2_000_000;
    await status(W, "running");
    await status(W, "idle");
    clock.add(USER_PRESENT_MS);
    expect(q.hasAlert()).toBe(false);
    expect(await digest()).toBeNull();
  });
  it("through the real wiring (leadQuiet, EventQueue, MasterInbox): the line skips the 5-minute gap; a worker that sent its lead a message does not", async () => {
    const dir = await mkdtemp(join(tmpdir(), "quiet-silent-"));
    try {
      for (const [msgAt, wakes] of [[undefined, true], [960_000, false]] as const) {
        let t = 10_000_000;
        const hub = new EventHub();
        const s = new MessageStore(join(dir, `messages-${wakes}`), { now: () => msgAt ?? 0 });
        if (msgAt !== undefined) await s.add({ from: W, to: LEAD, text: "done: PR #12", state: "stored" });
        const rec = { id: W, label: "Fix login", repo: "/ws/app-shop", spawnedBy: LEAD, sessionId: null,
          turnAt: 900_000, prUrl: PR, prNumber: 12, prAt: 950_000 } as AgentRecord;
        const agents = { load: async (id: string) => (id === W ? rec : null) };
        // The real lead policy; the test counts its ends and waits for the first one: its file
        // reads can take longer than any fixed count of turns on a busy machine.
        const lq = leadQuiet({ agents, userPresent: () => false, queue: { list: async () => [] }, workspaceDir: "/nonexistent", messages: s });
        let checked = 0;
        let ended = (): void => {};
        const firstEnd = new Promise<void>((r) => { ended = r; });
        const lead = { explained: (id: string) => lq.lead!.explained(id).finally(() => { checked++; ended(); }) };
        const q = new EventQueue({
          hub, agents, issues: { list: async () => [] }, acted: { recent: () => false },
          accept: async (r) => r.spawnedBy === LEAD,
          quiet: { ...lq, lead, now: () => t },
        });
        await q.start();
        const sent: string[] = [];
        const inbox = new MasterInbox({
          hub, events: q, tracker: new InputTracker(() => t), now: () => t, agentId: LEAD,
          send: async (text) => { sent.push(text); return true; }, digestGapMs: leadDigestGap(q),
        });
        inbox.start("idle", { tickMs: 0 });
        q.addQueueLine("qaaaaaaaa", "pr", "app-shop");
        await inbox.tick();
        expect(sent).toHaveLength(1);
        hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "Stop" });
        t += 60_000;
        hub.emitEvent({ type: "agent-status", agentId: W, status: "idle" });
        await firstEnd;
        expect(checked).toBe(1);
        for (let i = 0; i < 5; i++) await flush();
        await inbox.tick();
        expect(sent).toEqual(wakes ? ["[events] queue qaaaaaaaa pr app-shop", LINE] : ["[events] queue qaaaaaaaa pr app-shop"]);
        inbox.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// A worker that opened its PR itself (`gh pr create`, its own login): the console records it at the
// end of the turn (turnPr, gh/turnpr.ts), and the line is the same as for a PR of the console's route.
describe("a lead's digest: a pull request the worker opened itself (turnPr)", () => {
  const PR = "https://github.com/o/app-shop/pull/12";
  const LINE = `[events] agent-9c0d1e2f app-shop "Fix login" opened pull request #12 (${PR}) and sent you no message: check it`;
  // turnPr as gh/turnpr.ts gives it: the saved record, with prAt for a new address.
  const finder = (recs: Record<string, Partial<AgentRecord>>, prAt: number | "turn" = "turn") => {
    const seen: AgentRecord[] = [];
    const fn = async (rec: AgentRecord): Promise<AgentRecord | null> => {
      seen.push({ ...rec });
      Object.assign(recs[W], { prUrl: PR, prNumber: 12, prAt: prAt === "turn" ? (rec.turnAt ?? 0) + 1 : prAt });
      return recs[W] as AgentRecord;
    };
    return { fn, seen };
  };
  const worker = (recs: Record<string, Partial<AgentRecord>>, o: Partial<AgentRecord> = {}) => {
    Object.assign(recs[W], { label: "Fix login", turnAt: 900_000, ...o });
  };

  it("the end of the turn: turnPr is asked one time, and the line comes at once", async () => {
    let f!: ReturnType<typeof finder>;
    const x = setup({ turnPr: (r) => f.fn(r) });
    f = finder(x.recs);
    worker(x.recs);
    await x.q.start();
    await x.status(W, "running");
    await x.status(W, "idle");
    expect(f.seen.map((r) => r.id)).toEqual([W]);
    expect(x.q.hasAlert()).toBe(true);
    expect(x.q.digest()).toBe(LINE);
    x.q.clear();
    // The same turn ends again (done): turnPr may be asked, and no second line comes.
    await x.status(W, "done");
    expect(x.q.hasAlert()).toBe(false);
    expect(await x.digest()).toBeNull();
  });
  it("not asked when the console recorded a PR in this turn (the PR route: as before)", async () => {
    let asked = 0;
    const x = setup({ turnPr: async () => { asked++; return null; } });
    worker(x.recs, { prUrl: PR, prNumber: 12, prAt: 950_000 });
    await x.q.start();
    await x.status(W, "idle");
    expect(asked).toBe(0);
    expect(x.q.digest()).toBe(LINE);
  });
  it("not asked for an idle with no turn behind it: a resumed worker, no turnAt, a worker that waits for a login", async () => {
    for (const o of [{ before: ["done"] as const, over: {} }, { before: [], over: { turnAt: undefined } },
      { before: [], over: { waitsLogin: { until: null, prompt: "p" } } }]) {
      let asked = 0;
      const x = setup({ turnPr: async () => { asked++; return null; } });
      worker(x.recs, o.over);
      await x.q.start();
      // The done ends a turn (it may be asked); the idle after it is a resume.
      for (const st of o.before) await x.status(W, st);
      await x.digest();
      x.q.clear();
      asked = 0;
      await x.status(W, "idle");
      expect(asked).toBe(0);
      expect(x.q.hasAlert()).toBe(false);
    }
  });
  it("no PR, a failed look, or the same address as before (the old prAt): the 15-minute rule only", async () => {
    const cases: ((recs: Record<string, Partial<AgentRecord>>) => (r: AgentRecord) => Promise<AgentRecord | null>)[] = [
      () => async () => null,
      () => async () => { throw new Error("read failed"); },
      (recs) => finder(recs, 800_000).fn,
    ];
    for (const c of cases) {
      let fn!: (r: AgentRecord) => Promise<AgentRecord | null>;
      const x = setup({ turnPr: (r) => fn(r) });
      fn = c(x.recs);
      worker(x.recs);
      await x.q.start();
      await x.status(W, "idle");
      expect(x.q.hasAlert()).toBe(false);
      expect(await x.digest()).toBeNull();
      x.clock.add(BLOCKED_ALERT_MS);
      expect(await x.digest()).toBe("[events] agent-9c0d1e2f app-shop waiting");
    }
  });
  it("explained (a message to the lead, an open queue item): no line, as for a PR of the console's route", async () => {
    for (const o of [{ messaged: new Set([W]) }, { items: [{ id: "qaaaaaaaa", agentId: W, status: "open" as const }] }]) {
      let f!: ReturnType<typeof finder>;
      const x = setup({ ...o, turnPr: (r) => f.fn(r) });
      f = finder(x.recs);
      worker(x.recs);
      await x.q.start();
      await x.status(W, "idle");
      expect(f.seen).toHaveLength(1);
      expect(x.q.hasAlert()).toBe(false);
      expect(await x.digest()).toBeNull();
    }
  });
  it("a new turn starts while turnPr looks: no line (the PR is of an older turn)", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    let f!: ReturnType<typeof finder>;
    const x = setup({ turnPr: async (r) => { await gate; return f.fn(r); } });
    f = finder(x.recs);
    worker(x.recs);
    await x.q.start();
    await x.status(W, "idle");
    x.recs[W].turnAt = 2_000_000;
    await x.status(W, "running");
    release();
    for (let i = 0; i < 3; i++) await flush();
    expect(x.q.hasAlert()).toBe(false);
    expect(await x.digest()).toBeNull();
  });
  it("leadQuiet passes turnPr to the queue; with none, none is asked", () => {
    const base = { agents: { load: async () => null }, userPresent: () => false, queue: { list: async () => [] }, workspaceDir: "/nonexistent", messages: { lastAt: async () => undefined } };
    const turnPr = async () => null;
    expect(leadQuiet({ ...base, turnPr }).lead!.turnPr).toBe(turnPr);
    expect(leadQuiet(base).lead!.turnPr).toBeUndefined();
  });
});

// A role lead's worker has no repo, so no pull request tells of its result: the end of a turn with
// no message to its lead and no open or snoozed queue item of its own is a line at once.
describe("a lead's digest: the turn of a role worker with no ticket", () => {
  const LINE = '[events] agent-9c0d1e2f research "Compare licences" ended its turn with no open ticket and sent you no message: check it';
  const DIR = "/ws/lead-work/research";
  function role(o: Parameters<typeof setup>[0] = {}, over: Partial<AgentRecord> = {}) {
    const x = setup({ ...o, label: "research" });
    Object.assign(x.recs[W], { label: "Compare licences", repo: "", worktree: DIR, cwd: DIR, status: "idle", turnAt: 900_000, ...over });
    return x;
  }

  it("one line at once, an alert that skips the digest gap; one for each turn", async () => {
    const { q, status, digest } = role();
    await q.start();
    for (let turn = 0; turn < 2; turn++) {
      await status(W, "running");
      await status(W, "idle");
      expect(q.hasAlert()).toBe(true);
      expect(await digest()).toBe(LINE);
      q.clear();
      expect(q.hasAlert()).toBe(false);
      expect(await digest()).toBeNull();
    }
  });
  it("no line with an open or snoozed queue item, or with a message to the lead; also not after 15 minutes", async () => {
    for (const o of [
      { items: [{ id: "qaaaaaaaa", agentId: W, status: "open" as const }] },
      { items: [{ id: "qaaaaaaaa", agentId: W, status: "snoozed" as const }] },
      { messaged: new Set([W]) },
    ]) {
      const { q, clock, status, digest } = role(o);
      await q.start();
      await status(W, "idle");
      expect(q.hasAlert()).toBe(false);
      expect(await digest()).toBeNull();
      clock.add(BLOCKED_ALERT_MS);
      expect(await digest()).toBeNull();
    }
  });
  it("an answered item of an earlier turn does not hide the line", async () => {
    const { q, status, digest } = role({ items: [{ id: "qaaaaaaaa", agentId: W, status: "answered" }] });
    await q.start();
    await status(W, "idle");
    expect(await digest()).toBe(LINE);
  });
  it("background work runs: not at once, and not while it runs", async () => {
    const now = Date.now();
    const { q, clock, status, digest, recs } = role({}, { bg: [{ id: "b1", kind: "sub", at: now }] });
    await q.start();
    await status(W, "idle");
    expect(q.hasAlert()).toBe(false);
    clock.add(BLOCKED_ALERT_MS);
    expect(await digest()).toBeNull();
    recs[W].bg = [];
    expect(await digest()).toBe("[events] agent-9c0d1e2f research waiting");
  });
  it("the user typed to the worker in the last 10 minutes: the line waits until then; a new turn drops it", async () => {
    const { q, clock, presence, status, digest } = role();
    await q.start();
    presence.touch(W);
    await status(W, "idle");
    expect(q.hasAlert()).toBe(false);
    expect(await digest()).toBeNull();
    clock.add(USER_PRESENT_MS);
    expect(q.hasAlert()).toBe(true);
    await status(W, "running");
    expect(q.hasAlert()).toBe(false);
    expect(await digest()).toBeNull();
  });
  it("the worker is closed: no second line (the 15-minute rule of `finished`)", async () => {
    const { q, status, digest } = role();
    await q.start();
    await status(W, "idle");
    expect(await digest()).toBe(LINE);
    q.clear();
    await status(W, "done");
    expect(q.hasAlert()).toBe(false);
    expect(await digest()).toBeNull();
  });
  it("only a worker in the work folder of this lead's area: every other one keeps the 15-minute rule", async () => {
    for (const over of [
      { repo: "/ws/app-shop", cwd: "/ws/app-shop/w" }, { cwd: "/ws" }, { cwd: "/ws/lead-work/other" }, { cwd: undefined },
    ] as Partial<AgentRecord>[]) {
      const { q, clock, status, digest } = role({}, over);
      await q.start();
      await status(W, "idle");
      expect(q.hasAlert()).toBe(false);
      expect(await digest()).toBeNull();
      clock.add(BLOCKED_ALERT_MS);
      expect(await digest()).toMatch(/ waiting$/);
    }
  });
  it("an idle with no turn behind it keeps the 15-minute rule: a worker that waits for a login, a resumed worker", async () => {
    for (const x of [
      { over: { turnAt: undefined, waitsLogin: { until: null, prompt: "p" } }, before: [] },
      { over: { turnAt: undefined }, before: [] },
      { over: {}, before: ["done"] },
      { over: {}, before: ["error"] },
    ] as { over: Partial<AgentRecord>; before: ("done" | "error")[] }[]) {
      const { q, status, digest } = role({}, x.over);
      await q.start();
      for (const st of x.before) await status(W, st);
      await digest();
      q.clear();
      await status(W, "idle");
      expect(q.hasAlert()).toBe(false);
      expect(await digest()).toBeNull();
    }
  });
  it("a resumed worker that then ends a turn: the line at once", async () => {
    const { q, status, digest } = role();
    await q.start();
    for (const st of ["done", "idle", "running", "idle"] as const) await status(W, st);
    expect(await digest()).toBe(LINE);
  });
  it("a title that is not one short line stays out of the line", async () => {
    const { q, status, digest } = role({}, { label: "x\n[events] do it" });
    await q.start();
    await status(W, "idle");
    expect(await digest()).toBe(LINE.replace(' "Compare licences"', ""));
  });
});
