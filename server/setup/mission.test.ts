// server/setup/mission.test.ts — the first mission of the tour: the state from made-up facts, the
// store (one message per mission, a wait for a lead that starts, a quiet window before "stopped")
// and the route (the paired user's alone).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputResult } from "../agents/composer.js";
import type { AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, USER_HEADER } from "../chief/auth.js";
import { CHIEF_ERR, makeGate } from "../chief/gate.js";
import type { Areas } from "../chief/leads/areas.js";
import type { QueueItem } from "../chief/queue/types.js";
import { NEEDS_PAIRING } from "./actions.js";
import {
  MissionStore, SEND_GAP_MS, SEND_TRIES, STOP_QUIET_MS, lostLineLeft, missionState, registerMissionApi,
  type MissionFacts, type MissionRecord, type MissionTicket,
} from "./mission.js";
import { MISSION_WIDGET, SEND_FAILED, missionAsk, missionText } from "./missionRecipe.js";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "setup-mission-")); file = join(dir, "mission.json"); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// ------------------------------------------------------------------ the state table (pure)

const SENT = 100_000;
const REC: MissionRecord = { v: 1, area: "shop", leadId: "lead-shop", text: "Make me a page", sentAt: SENT, tries: 1 };
const PIN: MissionTicket = { id: "q1", kind: "pin", agentId: "h1", widget: MISSION_WIDGET };
type Lead = NonNullable<MissionFacts["lead"]>;
type Helper = MissionFacts["helpers"][number];
const idleLead = (turnAt?: number): Lead => ({ status: "idle", ...(turnAt !== undefined ? { turnAt } : {}) });
const h = (o: Partial<Helper> = {}): Helper => ({ id: "h1", status: "running", createdAt: SENT + 5, ...o });
const facts = (o: Partial<MissionFacts>): MissionFacts => ({ record: REC, lead: idleLead(SENT - 50), helpers: [], ticket: null, ...o });

describe("missionState: one state from the facts; the time only for a lost line", () => {
  it("ask: no record", () => {
    expect(missionState(facts({ record: null }))).toBe("ask");
    expect(missionState(facts({ record: null, lead: null }))).toBe("ask");
  });

  it("sent: the lead is idle and its last turn started before the send (the message is not in yet)", () => {
    expect(missionState(facts({ lead: idleLead(SENT - 50) }))).toBe("sent");
    expect(missionState(facts({ lead: idleLead() }))).toBe("sent");
  });

  it("sent: the lead runs its turn and has no helper yet", () => {
    expect(missionState(facts({ lead: { status: "running", turnAt: SENT + 10 } }))).toBe("sent");
  });

  it("helper: a helper of the lead runs", () => {
    expect(missionState(facts({ helpers: [h()] }))).toBe("helper");
    expect(missionState(facts({ lead: { status: "running", turnAt: SENT + 10 }, helpers: [h({ status: "idle" })] }))).toBe("helper");
  });

  it("helper: a helper at rest with a sub-agent at work is not stopped; an old command does not count", () => {
    const now = SENT + 2 * 60 * 60_000;
    const sub = [{ id: "s", kind: "sub" as const, at: SENT + 9 }];
    const old = [{ id: "c", kind: "cmd" as const, at: SENT + 9 }];
    const lead = idleLead(SENT + 10);
    expect(missionState(facts({ now, lead, helpers: [h({ status: "idle", bg: sub })] }))).toBe("helper");
    expect(missionState(facts({ now, lead, helpers: [h({ status: "idle", bg: old })] }))).toBe("stopped");
    expect(missionState(facts({ now, lead: { ...lead, bg: sub } }))).toBe("sent");
    // One helper waits for a login, the other has a sub-agent at work.
    const waiting = h({ status: "done", waitsLogin: { until: null, prompt: "p" } });
    expect(missionState(facts({ now, lead, helpers: [waiting, h({ id: "h2", status: "idle", bg: sub })] }))).toBe("helper");
    // A lead with a sub-agent at work can take a line: a lost line stays a lost line.
    expect(missionState(facts({ now, lead: { ...idleLead(SENT - 50), bg: sub } }))).toBe("stopped");
  });

  it("waits: an open helper waits for a login and none runs", () => {
    const waiting = h({ status: "done", waitsLogin: { until: null, prompt: "p" } });
    expect(missionState(facts({ helpers: [waiting] }))).toBe("waits");
    // Another helper runs: the mission is at work.
    expect(missionState(facts({ helpers: [waiting, h({ id: "h2" })] }))).toBe("helper");
    // A closed helper that waits does not count.
    expect(missionState(facts({ lead: idleLead(SENT + 1), helpers: [{ ...waiting, closedAt: SENT + 9 }] }))).toBe("stopped");
  });

  it("page: a pin ticket of a helper", () => {
    expect(missionState(facts({ helpers: [h({ status: "idle" })], ticket: PIN }))).toBe("page");
  });

  it("page: a pull request ticket with no record (a console in the old mission)", () => {
    expect(missionState(facts({ record: null, helpers: [h({ status: "idle" })], ticket: { id: "q2", kind: "pr", agentId: "h1" } }))).toBe("page");
  });

  it("stopped: the lead ended its turn with no helper, or the lead is gone", () => {
    expect(missionState(facts({ lead: idleLead(SENT + 10) }))).toBe("stopped");
    expect(missionState(facts({ lead: null }))).toBe("stopped");
    expect(missionState(facts({ lead: { ...idleLead(SENT - 50), removedAt: SENT + 3 } }))).toBe("stopped");
    expect(missionState(facts({ lead: { status: "running", turnAt: SENT - 50, closedAt: SENT + 3 } }))).toBe("stopped");
  });

  it("stopped: the helpers ended with no ticket and the lead is idle", () => {
    expect(missionState(facts({ lead: idleLead(SENT + 10), helpers: [h({ status: "idle" })] }))).toBe("stopped");
    expect(missionState(facts({ helpers: [h({ status: "running", closedAt: SENT + 60 })] }))).toBe("stopped");
    expect(missionState(facts({ helpers: [h({ status: "error" })] }))).toBe("stopped");
  });

  it("stopped: a lost line (no turn of the lead since the send, no helper, the lead at rest) from STOP_QUIET_MS after the send", () => {
    const END = SENT + STOP_QUIET_MS;
    const at = (now: number, o: Partial<MissionFacts> = {}) => missionState(facts({ now, ...o }));
    expect(at(END - 1)).toBe("sent");
    expect(at(END)).toBe("stopped");
    expect(at(END, { lead: idleLead() })).toBe("stopped");
    // Not while the lead starts, runs a turn, or waits for a login (or its approval).
    expect(at(END, { lead: { ...idleLead(SENT - 50), starting: true } })).toBe("sent");
    expect(at(END, { lead: { status: "running", turnAt: SENT - 50 } })).toBe("sent");
    expect(at(END, { lead: { ...idleLead(SENT - 50), waits: true } })).toBe("sent");
    // Not with a helper, or a turn of the lead at or after the send.
    expect(at(END, { helpers: [h()] })).toBe("helper");
    expect(at(END, { lead: { status: "running", turnAt: SENT } })).toBe("sent");
    // No time in the facts: never a lost line.
    expect(missionState(facts({}))).toBe("sent");
  });

  it("lostLineLeft: the time left to the stop of a lost line, null when the facts do not hold", () => {
    expect(lostLineLeft(facts({ now: SENT + 5_000 }))).toBe(STOP_QUIET_MS - 5_000);
    expect(lostLineLeft(facts({ now: SENT + STOP_QUIET_MS + 9 }))).toBe(-9);
    for (const o of [
      { record: null },
      { record: { ...REC, busy: true as const } },
      { helpers: [h({ status: "idle" })] },
      { lead: null },
      { lead: { ...idleLead(SENT - 50), closedAt: SENT + 1 } },
      { lead: { status: "done" as const, turnAt: SENT - 50 } },
      { lead: idleLead(SENT) },
      { lead: { ...idleLead(SENT - 50), starting: true as const } },
      { lead: { ...idleLead(SENT - 50), waits: true as const } },
    ] as Partial<MissionFacts>[]) {
      expect(lostLineLeft(facts({ now: SENT + STOP_QUIET_MS, ...o })), JSON.stringify(o)).toBeNull();
    }
    expect(lostLineLeft(facts({}))).toBeNull();
  });

  it("busy at the send: the line came in inside a turn that already ran", () => {
    const busy: MissionRecord = { ...REC, busy: true };
    // The lead still runs that turn: the line waits in it.
    expect(missionState(facts({ record: busy, lead: { status: "running", turnAt: SENT - 50 } }))).toBe("sent");
    // The lead is at rest and made no helper: no new turn is needed to say "stopped".
    expect(missionState(facts({ record: busy, lead: idleLead(SENT - 50) }))).toBe("stopped");
    expect(missionState(facts({ record: busy, lead: idleLead(SENT - 50), helpers: [h()] }))).toBe("helper");
  });
});

// ------------------------------------------------------------------ the store

const LEAD_ID = "lead-shop";
const OK: InputResult = { code: 200, body: { delivered: true } };
const STARTING: InputResult = { code: 409, body: { reason: "starting" } };
const BASE = { label: "", repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null, hookToken: "t" };
const leadRec = (o: Partial<AgentRecord> = {}): AgentRecord => ({ ...BASE, id: LEAD_ID, kind: "lead", area: "shop", status: "idle", createdAt: 1, ...o });
const helperRec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({ ...BASE, id, repo: "/work/shop", spawnedBy: LEAD_ID, status: "running", createdAt: 1, ...o });
const item = (o: Partial<QueueItem>): QueueItem => ({
  id: "q1", kind: "question", agentId: "h1", createdBy: { agentId: "h1", kind: "worker" }, repo: "shop", area: "shop",
  title: "Pin your first page?", body: "", createdAt: 0, updatedAt: 0, status: "open", blocking: false, history: [], answerSeq: 0, ...o,
});

// A timer by hand (MissionDeps.timer): a test fires it, so no real wait.
type Fake = { fn: () => void; ms: number; live: boolean };
function fakeTimers() {
  const all: Fake[] = [];
  return {
    all,
    live: (): Fake[] => all.filter((t) => t.live),
    timer: {
      set: (fn: () => void, ms: number): Fake => { const t = { fn, ms, live: true }; all.push(t); return t; },
      clear: (h: unknown) => { (h as Fake).live = false; },
    },
    fire: () => { const t = all.find((x) => x.live)!; t.live = false; t.fn(); },
  };
}

// timer: null = the store's own timer (setTimeout).
function world(o: { answers?: InputResult[]; hold?: Promise<void>; timer?: null } = {}) {
  const timers = fakeTimers();
  // The waits of w.sent: the fake send resolves each one at its nth call.
  let waits: { n: number; done: () => void }[] = [];
  const w = {
    timers,
    t: SENT,
    records: [leadRec()] as AgentRecord[],
    items: [] as QueueItem[],
    areas: { shop: { repos: ["shop"], leadId: LEAD_ID } } as Areas,
    answers: [...(o.answers ?? [])],
    // Each send waits for it (when set): a test reads the files while the send runs.
    hold: o.hold,
    sends: [] as { id: string; msgId: string; text: string }[],
    slept: [] as number[],
    changes: 0,
    logs: [] as string[],
    // The lead waits for a login (index.ts waitsForLogin), or starts (ComposerGate.starting).
    waits: false,
    starting: false,
    startAsks: 0,
    // Resolves at the nth call of the fake send (counted from 1), before the send waits for hold.
    sent: (n: number): Promise<void> => new Promise<void>((done) => { if (w.sends.length >= n) done(); else waits.push({ n, done }); }),
  };
  const make = () => new MissionStore({
    file, workspaceDir: "/work",
    agents: { list: async () => w.records.map((r) => ({ ...r })) },
    tickets: async () => w.items,
    areas: async () => w.areas,
    send: async (id, msgId, text) => {
      w.sends.push({ id, msgId, text });
      const now = waits.filter((x) => x.n <= w.sends.length);
      waits = waits.filter((x) => x.n > w.sends.length);
      for (const x of now) x.done();
      if (w.hold) await w.hold;
      return w.answers.shift() ?? OK;
    },
    // A wait moves the clock: the record's sentAt must be the time before the first try.
    now: () => w.t, sleep: async (ms) => { w.slept.push(ms); w.t += ms; }, onChange: () => { w.changes++; }, log: (l) => w.logs.push(l),
    leadWaits: (id) => id === LEAD_ID && w.waits,
    leadStarting: async (id) => { w.startAsks++; return id === LEAD_ID && w.starting; },
    ...(o.timer === null ? {} : { timer: timers.timer }),
  });
  return { w, make, s: make() };
}

const onDisk = (): MissionRecord => JSON.parse(readFileSync(file, "utf8")) as MissionRecord;
const setLead = (w: { records: AgentRecord[] }, o: Partial<AgentRecord>) => { w.records[0] = { ...w.records[0], ...o }; };
// The atomic write's temp file is a folder (chief/files.ts atomicWrite): each write of mission.json fails.
const breakWrites = () => mkdirSync(`${file}.tmp-${process.pid}`);
// The mission is in state stopped: the lead took a turn after the send and is at rest, for longer
// than the quiet window.
async function toStopped(w: ReturnType<typeof world>["w"], s: MissionStore): Promise<void> {
  setLead(w, { turnAt: w.t + 1 });
  w.t += 1_000;
  await s.view();
  w.t += STOP_QUIET_MS;
  expect((await s.view()).state).toBe("stopped");
}

describe("MissionStore.view", () => {
  it("no record: the first area with a lead and a repo; its ask", async () => {
    const { w, s } = world();
    w.areas = { ops: { repos: [], role: "ops" as never }, gone: { repos: ["old"], removedAt: 5 }, nolead: { repos: ["x"] }, shop: { repos: ["shop", "api"], leadId: LEAD_ID } };
    expect(await s.view()).toEqual({ state: "ask", area: "shop", repo: "shop", ask: missionAsk("shop"), tries: 0, ticket: null });
  });

  it("lastState: the state of the last view (the watch of the tour reads it); none before a view", async () => {
    const { w, s } = world();
    expect(s.lastState()).toBeNull();
    await s.send("shop");
    expect(s.lastState()).toBe("sent");
    w.records.push(helperRec("h1", { createdAt: SENT + 2 }));
    expect(s.lastState()).toBe("sent");
    await s.view();
    expect(s.lastState()).toBe("helper");
  });

  it("no lead at all: ask with no area", async () => {
    const { w, s } = world();
    w.records = [];
    expect(await s.view()).toEqual({ state: "ask", area: null, repo: null, ask: null, tries: 0, ticket: null });
  });

  it("helpers: of this lead, not a lead, made or with a turn at or after the send", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.records.push(
      helperRec("old", { createdAt: SENT - 1 }),
      helperRec("old-turn", { createdAt: SENT - 9, turnAt: SENT - 1 }),
      helperRec("other", { spawnedBy: "lead-api", createdAt: SENT + 1 }),
      { ...leadRec({ id: "lead-sub", spawnedBy: LEAD_ID, createdAt: SENT + 1 }) },
    );
    expect((await s.view()).state).toBe("sent");
    w.records.push(helperRec("h1", { createdAt: SENT + 2 }));
    expect((await s.view()).state).toBe("helper");
  });

  it("after Try again: a helper of an earlier try counts by a later turn; its ticket by the ticket's time", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.records.push(helperRec("h1", { createdAt: SENT + 2, turnAt: SENT + 2, status: "idle" }));
    await toStopped(w, s);
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { tries: 2 } });
    const t2 = w.t;
    expect((await s.view()).state).toBe("sent");
    // The lead gives the ask to the helper of try 1: a new turn of it.
    w.records[1] = { ...w.records[1], status: "running", turnAt: t2 + 5 };
    expect((await s.view()).state).toBe("helper");
    // Its pin ticket counts, also when its turn time is older than the new send.
    w.records[1] = { ...w.records[1], status: "idle", turnAt: SENT + 2 };
    w.items = [item({ id: "old", agentId: "h1", pin: { widget: MISSION_WIDGET }, createdAt: t2 - 1 })];
    expect((await s.view()).ticket).toBeNull();
    w.items.push(item({ id: "new", agentId: "h1", pin: { widget: MISSION_WIDGET }, createdAt: t2 + 9 }));
    expect(await s.view()).toMatchObject({ state: "page", tries: 2, ticket: { id: "new", agentId: "h1" } });
  });

  it("page by a pin ticket of a helper; its answer", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.records.push(helperRec("h1", { createdAt: SENT + 2, status: "idle" }));
    w.items = [item({ pin: { widget: MISSION_WIDGET }, createdAt: SENT + 3, status: "answered", answer: { value: "pin", by: "user", via: "tab", at: SENT + 4 } })];
    expect(await s.view()).toMatchObject({ state: "page", ticket: { id: "q1", kind: "pin", agentId: "h1", widget: MISSION_WIDGET, answer: "pin" } });
  });

  it("the ticket with the person's first answer stays the ticket: a later ticket does not take its place", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.records.push(helperRec("h1", { createdAt: SENT + 2, status: "idle" }));
    w.items = [item({ pin: { widget: MISSION_WIDGET }, createdAt: SENT + 3, status: "answered", answer: { value: "pin", by: "user", via: "tab", at: SENT + 4 } })];
    // A later task of the lead: an open pull request ticket, then a merged one.
    w.items.push(item({ id: "q5", kind: "pr", createdAt: SENT + 50 }));
    expect(await s.view()).toMatchObject({ state: "page", ticket: { id: "q1", kind: "pin", answer: "pin" } });
    w.items.push(item({ id: "q6", kind: "pr", createdAt: SENT + 60, status: "withdrawn", lastError: "merged" }));
    expect(await s.view()).toMatchObject({ state: "page", ticket: { id: "q1", kind: "pin", answer: "pin" } });
  });

  it("a withdrawn pin ticket is no ticket", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.records.push(helperRec("h1", { createdAt: SENT + 2, status: "idle" }));
    w.items = [item({ pin: { widget: MISSION_WIDGET }, createdAt: SENT + 3, status: "withdrawn", lastError: "agent-gone" })];
    const v = await s.view();
    expect(v.ticket).toBeNull();
    expect(v.state).not.toBe("page");
  });

  it("a merged pull request ticket is a ticket (answer merged); a closed one is not", async () => {
    const { w, s } = world();
    w.records.push(helperRec("h1", { createdAt: 5, status: "idle" }));
    w.items = [item({ id: "q9", kind: "pr", createdAt: 6, status: "withdrawn", lastError: "closed" })];
    expect((await s.view()).ticket).toBeNull();
    w.items.push(item({ id: "q2", kind: "pr", createdAt: 7, status: "withdrawn", lastError: "merged" }));
    // No record: every helper of the lead counts (a console in the old mission).
    expect(await s.view()).toMatchObject({ state: "page", tries: 0, ticket: { id: "q2", kind: "pr", agentId: "h1", answer: "merged" } });
  });

  it("the newest ticket of the mission's helpers; another agent's ticket does not count", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.records.push(helperRec("h1", { createdAt: SENT + 2 }), helperRec("x", { spawnedBy: "lead-api", createdAt: SENT + 2 }));
    w.items = [
      item({ id: "a", agentId: "x", pin: { widget: "w" }, createdAt: SENT + 9 }),
      item({ id: "b", agentId: "h1", kind: "question", createdAt: SENT + 8 }),
      item({ id: "c", agentId: "h1", pin: { widget: MISSION_WIDGET }, createdAt: SENT + 4 }),
      item({ id: "d", agentId: "h1", pin: { widget: MISSION_WIDGET }, createdAt: SENT + 6 }),
    ];
    expect((await s.view()).ticket?.id).toBe("d");
  });

  it("the ticket stays after its helper's record is gone (deleted, or purged after its close)", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.items = [item({ agentId: "gone", pin: { widget: MISSION_WIDGET }, createdAt: SENT + 4, status: "answered", answer: { value: "pin", by: "user", via: "tab", at: SENT + 5 } })];
    expect(await s.view()).toMatchObject({ state: "page", ticket: { agentId: "gone", answer: "pin" } });
    // Not one of this mission: another area, or made before the send.
    w.items = [item({ agentId: "gone", area: "api", pin: { widget: MISSION_WIDGET }, createdAt: SENT + 4 }), item({ id: "q0", agentId: "gone", pin: { widget: MISSION_WIDGET }, createdAt: SENT - 4 })];
    expect((await s.view()).ticket).toBeNull();
  });

  it("a ticket of an agent with no record: only a pin ticket of the mission's widget", async () => {
    const { w, s } = world();
    await s.send("shop");
    // The recipe asks for no pull request, and another widget is not the mission's page.
    w.items = [
      item({ id: "pr", agentId: "gone", kind: "pr", createdAt: SENT + 4 }),
      item({ id: "other", agentId: "gone", pin: { widget: "prices" }, createdAt: SENT + 5 }),
    ];
    expect((await s.view()).ticket).toBeNull();
    w.items.push(item({ id: "pin", agentId: "gone", pin: { widget: MISSION_WIDGET }, createdAt: SENT + 3 }));
    expect(await s.view()).toMatchObject({ state: "page", ticket: { id: "pin" } });
  });

  it("quiet window: stopped facts give sent first, stopped only after STOP_QUIET_MS", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.t = SENT + 2_000;
    expect((await s.view()).state).toBe("sent");
    w.t += STOP_QUIET_MS - 1;
    expect((await s.view()).state).toBe("sent");
    w.t = SENT + 2_000 + 21_000;
    expect((await s.view()).state).toBe("stopped");
  });

  it("quiet window: facts that change start the window again", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    const t0 = SENT + 1_000;
    w.t = t0;
    expect((await s.view()).state).toBe("sent");
    // The lead took one more turn and ended it.
    w.t = t0 + 10_000;
    setLead(w, { turnAt: t0 + 9_000 });
    expect((await s.view()).state).toBe("sent");
    w.t = t0 + 21_000;
    expect((await s.view()).state).toBe("sent");
    w.t = t0 + 31_000;
    expect((await s.view()).state).toBe("stopped");
  });

  it("a helper at rest with a sub-agent at work: helper until the work ends, then the quiet window", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.records.push(helperRec("h1", { createdAt: SENT + 2, status: "idle", bg: [{ id: "s", kind: "sub", at: SENT + 3 }] }));
    w.t = SENT + 10 * STOP_QUIET_MS;
    expect((await s.view()).state).toBe("helper");
    w.t += STOP_QUIET_MS + 1;
    expect((await s.view()).state).toBe("helper");
    w.records[1] = { ...w.records[1], bg: [] };
    expect((await s.view()).state).toBe("helper");
    w.t += STOP_QUIET_MS + 1;
    expect((await s.view()).state).toBe("stopped");
  });

  it("a helper idle between two turns: no flash of stopped", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.records.push(helperRec("h1", { createdAt: SENT + 2, status: "idle" }));
    const t0 = SENT + 1_000;
    w.t = t0;
    expect((await s.view()).state).toBe("helper");
    w.t = t0 + 15_000;
    w.records[1] = { ...w.records[1], status: "running" };
    expect((await s.view()).state).toBe("helper");
    w.t = t0 + 18_000;
    w.records[1] = { ...w.records[1], status: "idle" };
    expect((await s.view()).state).toBe("helper");
    w.t = t0 + 18_000 + STOP_QUIET_MS - 1;
    expect((await s.view()).state).toBe("helper");
    w.t = t0 + 18_000 + STOP_QUIET_MS;
    expect((await s.view()).state).toBe("stopped");
  });

  it("a restart (a new store, the same file) keeps the state", async () => {
    const { w, s, make } = world();
    await s.send("shop");
    w.records.push(helperRec("h1", { createdAt: SENT + 2 }));
    expect((await s.view()).state).toBe("helper");
    const again = make();
    expect(await again.view()).toMatchObject({ state: "helper", area: "shop", repo: "shop", tries: 1 });
    expect(await again.send("shop")).toMatchObject({ ok: true, view: { state: "helper" } });
    expect(w.sends).toHaveLength(1);
  });

  it("a file that is not a record reads as no record", async () => {
    const { s } = world();
    writeFileSync(file, "{ not json");
    expect((await s.view()).state).toBe("ask");
  });

  it("a file that is JSON but not a mission record: ask, one log line", async () => {
    const { w, s } = world();
    writeFileSync(file, JSON.stringify({ v: 1, area: "shop", leadId: LEAD_ID, text: "t", sentAt: "soon", tries: 1 }));
    expect((await s.view()).state).toBe("ask");
    expect((await s.view()).state).toBe("ask");
    expect(w.logs).toHaveLength(1);
    expect(w.logs[0]).toMatch(/not a mission record/);
  });
});

describe("MissionStore: the end of the quiet window (review D)", () => {
  it("a read in the window arms one timer for the rest of the window; at its end the page reads again", async () => {
    const { w, s } = world();
    await s.send("shop");
    const afterSend = w.changes;
    setLead(w, { turnAt: SENT + 1 });
    w.t = SENT + 2_000;
    expect((await s.view()).state).toBe("sent");
    expect(w.timers.live()).toHaveLength(1);
    expect(w.timers.live()[0].ms).toBe(STOP_QUIET_MS);
    // More reads of the same facts: the same one timer, never a second.
    const made = w.timers.all.length;
    w.t += 5_000;
    await s.view();
    await s.view();
    expect(w.timers.all).toHaveLength(made);
    // The end of the window: one change (the page reads the steps again); that read says stopped.
    w.t = SENT + 2_000 + STOP_QUIET_MS;
    w.timers.fire();
    expect(w.changes).toBe(afterSend + 1);
    expect((await s.view()).state).toBe("stopped");
    expect(w.timers.live()).toHaveLength(0);
    expect(w.timers.all).toHaveLength(made);
  });

  it("a timer that ends before the clock says the window is over: one more timer for the rest of it", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.t = SENT + 2_000;
    await s.view();
    w.t = SENT + 2_000 + STOP_QUIET_MS - 500;
    w.timers.fire();
    expect((await s.view()).state).toBe("sent");
    expect(w.timers.live()).toHaveLength(1);
    expect(w.timers.live()[0].ms).toBe(500);
  });

  it("facts that change clear the timer and arm one for the new window; a state that is not stopped clears it", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.t = SENT + 2_000;
    await s.view();
    const first = w.timers.live()[0];
    // The lead took one more turn and ended it.
    w.t += 10_000;
    setLead(w, { turnAt: w.t - 1_000 });
    expect((await s.view()).state).toBe("sent");
    expect(first.live).toBe(false);
    expect(w.timers.live()).toHaveLength(1);
    expect(w.timers.live()[0].ms).toBe(STOP_QUIET_MS);
    // A helper runs: no stopped facts, no timer.
    w.records.push(helperRec("h1", { createdAt: w.t, status: "running" }));
    expect((await s.view()).state).toBe("helper");
    expect(w.timers.live()).toHaveLength(0);
    expect(w.timers.all.filter((t) => t.live).length).toBeLessThanOrEqual(1);
  });

  it("a new send clears the timer", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.t = SENT + 2_000;
    await s.view();
    expect(w.timers.live()).toHaveLength(1);
    const old = w.timers.live()[0];
    // The window ends with no read; the person presses Try again.
    w.t += STOP_QUIET_MS;
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { tries: 2 } });
    expect(old.live).toBe(false);
    // The one timer left is the new send's own (a line the lead does not take: a lost line).
    expect(w.timers.live()).toHaveLength(1);
    expect(w.timers.live()[0].ms).toBe(STOP_QUIET_MS);
  });

  it("the store's own timer is unref'd: it never keeps the server up", async () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation((() => ({ unref })) as unknown as typeof setTimeout);
    try {
      const { w, s } = world({ timer: null });
      await s.send("shop");
      setLead(w, { turnAt: SENT + 1 });
      w.t = SENT + 2_000;
      await s.view();
      expect(spy).toHaveBeenCalledWith(expect.any(Function), STOP_QUIET_MS);
      // Two timers: the send's window (a lost line), then the window of the lead's turn.
      expect(unref).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("MissionStore: a lost line (the lead takes no turn after the send)", () => {
  it("one timer from the send to the end of its window; it fires onChange, the view says stopped, Try again sends tries 2", async () => {
    const { w, s } = world();
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
    const afterSend = w.changes;
    expect(w.timers.live()).toHaveLength(1);
    expect(w.timers.live()[0].ms).toBe(STOP_QUIET_MS);
    // Reads in the window: sent, and the same one timer.
    w.t = SENT + 5_000;
    expect((await s.view()).state).toBe("sent");
    expect(w.timers.all).toHaveLength(1);
    // The end of the window: one change (the page reads the steps again); that read says stopped.
    w.t = SENT + STOP_QUIET_MS;
    w.timers.fire();
    expect(w.changes).toBe(afterSend + 1);
    expect(await s.view()).toMatchObject({ state: "stopped", tries: 1 });
    expect(w.timers.live()).toHaveLength(0);
    // Try again: a second message.
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent", tries: 2 } });
    expect(w.sends).toHaveLength(2);
    expect(onDisk()).toMatchObject({ tries: 2, sentAt: SENT + STOP_QUIET_MS });
  });

  it("a read after the window with no timer of its own (a restart): stopped at once", async () => {
    const { w, s, make } = world();
    await s.send("shop");
    w.t = SENT + STOP_QUIET_MS;
    expect((await make().view()).state).toBe("stopped");
  });

  it("never while the lead starts, runs a turn or waits for a login: sent, no timer", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.t = SENT + STOP_QUIET_MS + 1;
    w.starting = true;
    expect((await s.view()).state).toBe("sent");
    expect(w.timers.live()).toHaveLength(0);
    w.starting = false;
    w.waits = true;
    expect((await s.view()).state).toBe("sent");
    expect(w.timers.live()).toHaveLength(0);
    w.waits = false;
    // The start is asked only when the other facts of a lost line hold.
    const asks = w.startAsks;
    setLead(w, { status: "running" });
    expect((await s.view()).state).toBe("sent");
    expect(w.timers.live()).toHaveLength(0);
    expect(w.startAsks).toBe(asks);
    // Its turn is at rest again with no new turn: stopped at once (the window is from the send).
    setLead(w, { status: "idle" });
    expect((await s.view()).state).toBe("stopped");
  });
});

describe("MissionStore.send: one message per mission", () => {
  it("sends the server's text to the lead and writes the record", async () => {
    const { w, s } = world();
    const r = await s.send("shop");
    expect(r).toMatchObject({ ok: true, view: { state: "sent", area: "shop", repo: "shop", ask: missionAsk("shop"), tries: 1, ticket: null } });
    const text = missionText({ repoPath: join("/work", "shop"), repoName: "shop" });
    expect(text).not.toBeNull();
    expect(w.sends).toEqual([{ id: LEAD_ID, msgId: `mission-1-${SENT.toString(36)}`, text }]);
    expect(w.sends[0].text.startsWith(missionAsk("shop"))).toBe(true);
    expect(onDisk()).toEqual({ v: 1, area: "shop", leadId: LEAD_ID, text, sentAt: SENT, tries: 1 });
    expect(w.changes).toBe(1);
  });

  it("two presses: one message", async () => {
    const { w, s } = world();
    await s.send("shop");
    w.t += 5;
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
    expect(w.sends).toHaveLength(1);
    expect(w.changes).toBe(1);
  });

  it("two presses at the same time (two pages): one message", async () => {
    let open!: () => void;
    const hold = new Promise<void>((done) => { open = done; });
    const { w, s, make } = world({ hold });
    const other = make();
    const a = s.send("shop");
    const b = other.send("shop");
    await w.sent(1);
    open();
    const [ra, rb] = await Promise.all([a, b]);
    expect(w.sends).toHaveLength(1);
    expect(ra).toMatchObject({ ok: true, view: { state: "sent" } });
    expect(rb).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
  });

  it("in state stopped: a second message, tries 2", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.t = SENT + 1_000;
    expect((await s.view()).state).toBe("sent");
    w.t += STOP_QUIET_MS;
    expect((await s.view()).state).toBe("stopped");
    const r = await s.send("shop");
    expect(r).toMatchObject({ ok: true, view: { state: "sent", tries: 2 } });
    expect(w.sends).toHaveLength(2);
    expect(w.sends[1].msgId).toBe(`mission-2-${w.t.toString(36)}`);
    expect(onDisk()).toMatchObject({ tries: 2, sentAt: w.t });
    expect(w.changes).toBe(2);
  });

  it("the stopped facts before the quiet window ends: no second message", async () => {
    const { w, s } = world();
    await s.send("shop");
    setLead(w, { turnAt: SENT + 1 });
    w.t = SENT + 1_000;
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent" } });
    expect(w.sends).toHaveLength(1);
  });

  it("a lead that still starts (409 starting): the server waits and sends one time", async () => {
    const { w, s } = world({ answers: [STARTING, STARTING, OK] });
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
    expect(w.sends).toHaveLength(3);
    expect(new Set(w.sends.map((x) => x.msgId)).size).toBe(1);
    expect(w.sends[0].msgId).toBe(`mission-1-${SENT.toString(36)}`);
    expect(w.slept).toEqual([SEND_GAP_MS, SEND_GAP_MS]);
    expect(w.t).toBe(SENT + 2 * SEND_GAP_MS);
    // sentAt: the time before the first try, not after the waits.
    expect(onDisk()).toMatchObject({ tries: 1, sentAt: SENT });
  });

  it("a lead that never comes up: at most SEND_TRIES tries, no record", async () => {
    const { w, s, make } = world({ answers: Array.from({ length: SEND_TRIES + 5 }, () => STARTING) });
    expect(await s.send("shop")).toEqual({ ok: false, code: 409, error: "Could not send. Try again." });
    expect(w.sends).toHaveLength(SEND_TRIES);
    expect((await s.view()).state).toBe("ask");
    expect(existsSync(file)).toBe(false);
    expect((await make().view()).state).toBe("ask");
  });

  it("a restart while the tries run: the record is on disk before the first try (no second message)", async () => {
    let open!: () => void;
    const { w, s, make } = world({ hold: new Promise<void>((done) => { open = done; }) });
    const r = s.send("shop");
    await w.sent(1);
    expect(onDisk()).toMatchObject({ area: "shop", leadId: LEAD_ID, sentAt: SENT, tries: 1 });
    // The console after a restart (a new store, the same file) reads "sent".
    expect(await make().view()).toMatchObject({ state: "sent", tries: 1 });
    open();
    expect(await r).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
    expect(onDisk()).toMatchObject({ sentAt: SENT, tries: 1 });
    expect(w.sends).toHaveLength(1);
  });

  it("every try fails after Try again: the old record comes back, on disk and in the view", async () => {
    const { w, s, make } = world();
    await s.send("shop");
    const first = onDisk();
    await toStopped(w, s);
    let open!: () => void;
    w.hold = new Promise<void>((done) => { open = done; });
    w.answers.push({ code: 409, body: { reason: "not-live" } });
    const r = s.send("shop");
    await w.sent(2);
    // While the try runs, the new record is the record: a reader gets "sent".
    expect(onDisk()).toMatchObject({ tries: 2, sentAt: w.t });
    expect((await s.view()).state).toBe("sent");
    open();
    expect(await r).toEqual({ ok: false, code: 409, error: "Could not send. Try again." });
    expect(onDisk()).toEqual(first);
    // The quiet window of the old facts holds: "stopped" at once, the person can try again.
    expect(await s.view()).toMatchObject({ state: "stopped", tries: 1 });
    expect((await make().view()).tries).toBe(1);
  });

  it("the write of mission.json fails: the message goes, the record stays in memory, one log line", async () => {
    const { w, s } = world();
    breakWrites();
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
    expect(w.sends).toHaveLength(1);
    expect(w.changes).toBe(1);
    expect(w.logs).toHaveLength(1);
    expect(w.logs[0]).toMatch(/mission\.json/);
    expect(existsSync(file)).toBe(false);
    // A later press sends nothing.
    w.t += 5;
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
    expect(w.sends).toHaveLength(1);
  });

  it("no record: a send only from ask (a console in the old mission reads page)", async () => {
    const { w, s } = world();
    w.records.push(helperRec("h1", { createdAt: 5, status: "idle" }));
    w.items = [item({ id: "q2", kind: "pr", createdAt: 7, status: "withdrawn", lastError: "merged" })];
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "page", tries: 0, ticket: { id: "q2" } } });
    expect(w.sends).toHaveLength(0);
    expect(existsSync(file)).toBe(false);
  });

  it("a 200 with busy (the lead runs a turn): busy in the record; the lead at rest, no helper: stopped", async () => {
    const { w, s, make } = world({ answers: [{ code: 200, body: { delivered: true, busy: true } }] });
    setLead(w, { status: "running", turnAt: SENT - 500 });
    expect(await s.send("shop")).toMatchObject({ ok: true, view: { state: "sent", tries: 1 } });
    expect(w.sends).toHaveLength(1);
    expect(onDisk()).toMatchObject({ sentAt: SENT, tries: 1, busy: true });
    // The turn ends with no new turn and no helper: the facts say stopped, after the quiet window.
    setLead(w, { status: "idle" });
    w.t = SENT + 1_000;
    expect((await s.view()).state).toBe("sent");
    w.t += STOP_QUIET_MS;
    expect((await s.view()).state).toBe("stopped");
    // A restart reads the same record (busy is part of it).
    expect(await make().view()).toMatchObject({ state: "sent", tries: 1 });
  });

  it("any other answer (409 not-live, 404, a throw): no record, ok false", async () => {
    for (const a of [{ code: 409, body: { reason: "not-live" } }, { code: 404, body: { reason: "agent-gone" } }, { code: 400, body: { error: "bad msgId" } }] as InputResult[]) {
      const { w, s } = world({ answers: [a] });
      expect(await s.send("shop")).toEqual({ ok: false, code: 409, error: "Could not send. Try again." });
      expect(w.sends).toHaveLength(1);
      expect(w.changes).toBe(0);
      expect((await s.view()).state).toBe("ask");
      expect(existsSync(file)).toBe(false);
    }
    const { w, make } = world();
    const s = new MissionStore({
      file, workspaceDir: "/work", agents: { list: async () => w.records }, tickets: async () => [], areas: async () => w.areas,
      send: async () => { throw new Error("pipe closed"); }, now: () => w.t, sleep: async () => {}, log: (l) => w.logs.push(l),
    });
    expect(await s.send("shop")).toEqual({ ok: false, code: 409, error: "Could not send. Try again." });
    expect(w.logs.join("\n")).toMatch(/pipe closed/);
    expect((await make().view()).state).toBe("ask");
  });

  it("a lead that waits for a login (or its approval): 409 at once, no message, no record", async () => {
    const { w, s, make } = world();
    w.waits = true;
    expect(await s.send("shop")).toEqual({ ok: false, code: 409, error: SEND_FAILED });
    expect(w.sends).toHaveLength(0);
    expect(w.slept).toEqual([]);
    expect(w.changes).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect((await make().view()).state).toBe("ask");
    // Try again while it waits: refused too, the old record stays.
    w.waits = false;
    await s.send("shop");
    const first = onDisk();
    await toStopped(w, s);
    w.waits = true;
    expect(await s.send("shop")).toEqual({ ok: false, code: 409, error: SEND_FAILED });
    expect(w.sends).toHaveLength(1);
    expect(onDisk()).toEqual(first);
  });

  it("a bad area: 400; an area with no lead or no repo: 404; nothing sent", async () => {
    const { w, s } = world();
    expect(await s.send("Bad Area")).toMatchObject({ ok: false, code: 400 });
    expect(await s.send("api")).toMatchObject({ ok: false, code: 404 });
    w.areas = { shop: { repos: [], leadId: LEAD_ID } };
    expect(await s.send("shop")).toMatchObject({ ok: false, code: 404 });
    w.areas = { shop: { repos: ["shop"], leadId: LEAD_ID } };
    w.records = [];
    expect(await s.send("shop")).toMatchObject({ ok: false, code: 404 });
    expect(w.sends).toHaveLength(0);
  });

  it("a repo path that cannot go in the recipe: 400, nothing sent", async () => {
    const { w, s } = world();
    w.areas = { shop: { repos: ["bad\nname"], leadId: LEAD_ID } };
    expect(await s.send("shop")).toMatchObject({ ok: false, code: 400 });
    expect(w.sends).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ the route

const USER = "user-token";
const HOOK = "hook-token";

async function route(o: { gate?: boolean } = {}) {
  const app = Fastify();
  const agents = { load: async (id: string) => (id === LEAD_ID ? ({ id, hookToken: HOOK, kind: "lead" } as never) : null) };
  const gate = makeGate({
    misconfigured: null, userAuth: "log",
    deps: { devices: { verify: async (t: string) => (t === USER ? { label: "laptop", createdAt: 1, lastUsedAt: 1 } : null) }, agents },
  });
  const { w, s } = world();
  let forgot = 0;
  registerMissionApi(app, { ...(o.gate === false ? {} : { gate }), store: s, forget: () => { forgot++; } });
  await app.ready();
  const post = (headers: Record<string, string>, payload: unknown = { area: "shop" }) => app.inject({ method: "POST", url: "/api/setup/mission", headers, payload: payload as never });
  return { app, w, post, forgot: () => forgot };
}

describe("POST /api/setup/mission: the paired user's alone", () => {
  it("no gate (the chief is off): 403 needs-pairing, nothing sent", async () => {
    const { app, w, post } = await route({ gate: false });
    const r = await post({ [USER_HEADER]: USER });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual(NEEDS_PAIRING);
    expect(w.sends).toHaveLength(0);
    await app.close();
  });

  it("a caller that is not the user (a lead, no device): 403, nothing sent", async () => {
    const { app, w, post } = await route();
    const callers: Record<string, string>[] = [{ [AGENT_HEADER]: LEAD_ID, [AGENT_TOKEN_HEADER]: HOOK }, {}, { [USER_HEADER]: "stolen" }];
    for (const headers of callers) {
      const r = await post(headers);
      expect(r.statusCode).toBe(403);
      expect(r.json().error).toBe(CHIEF_ERR.pairRequired);
    }
    expect(w.sends).toHaveLength(0);
    await app.close();
  });

  it("the user: 200 and the view; the kept steps are dropped", async () => {
    const { app, w, post, forgot } = await route();
    const r = await post({ [USER_HEADER]: USER });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ state: "sent", area: "shop", tries: 1 });
    expect(w.sends).toHaveLength(1);
    expect(forgot()).toBe(1);
    await app.close();
  });

  it("an error of the store: its code and { error }", async () => {
    const { app, w, post, forgot } = await route();
    const bad = await post({ [USER_HEADER]: USER }, { area: "Nope!" });
    expect(bad.statusCode).toBe(400);
    expect(typeof bad.json().error).toBe("string");
    expect((await post({ [USER_HEADER]: USER }, {})).statusCode).toBe(400);
    expect((await post({ [USER_HEADER]: USER }, { area: "api" })).statusCode).toBe(404);
    w.answers.push({ code: 409, body: { reason: "not-live" } });
    const busy = await post({ [USER_HEADER]: USER });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: "Could not send. Try again." });
    expect(forgot()).toBe(0);
    await app.close();
  });
});
