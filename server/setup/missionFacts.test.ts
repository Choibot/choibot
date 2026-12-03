// server/setup/missionFacts.test.ts — one rule for the mission's helper and ticket: the step checks
// of the tour (probes.ts → steps.ts) and the mission view (mission.ts) read the same made-up facts
// and agree. S8 is done exactly when the view says "page"; S9 is open only with a ticket to show.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import type { Areas } from "../chief/leads/areas.js";
import type { QueueItem } from "../chief/queue/types.js";
import { MissionStore, STOP_QUIET_MS, type MissionRecord, type MissionState, type MissionView } from "./mission.js";
import { MISSION_WIDGET } from "./missionRecipe.js";
import { consoleProbes } from "./probes.js";
import { HELPER_NONE, HELPER_PAGE, HELPER_PR, HELPER_WAITS, HELPER_WORKS, MISSION_STOPPED, TOUR_STEPS, missionLine, type Outcome, type Probes } from "./steps.js";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "setup-mission-facts-")); file = join(dir, "mission.json"); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const SENT = 100_000;
const LEAD = "lead-shop";
const REC: MissionRecord = { v: 1, area: "shop", leadId: LEAD, text: "Make me a page", sentAt: SENT, tries: 1 };
const BASE = { label: "", repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null, hookToken: "t" };
const leadRec = (o: Partial<AgentRecord> = {}): AgentRecord => ({ ...BASE, id: LEAD, kind: "lead", area: "shop", status: "idle", createdAt: 1, ...o });
const helperRec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({ ...BASE, id, label: "Page", repo: "/work/shop", spawnedBy: LEAD, status: "running", createdAt: SENT + 2, ...o });
const item = (o: Partial<QueueItem>): QueueItem => ({
  id: "q1", kind: "question", agentId: "h1", createdBy: { agentId: "h1", kind: "worker" }, repo: "shop", area: "shop",
  title: "Pin your first page?", body: "", createdAt: SENT + 3, updatedAt: 0, status: "open", blocking: false, history: [], answerSeq: 0, ...o,
});
const pin = (o: Partial<QueueItem> = {}): QueueItem => item({ pin: { widget: MISSION_WIDGET }, ...o });
const answered = (value: string): Partial<QueueItem> => ({ status: "answered", answer: { value, by: "user", via: "tab", at: SENT + 9 } });

type World = { record: MissionRecord | null; records: AgentRecord[]; items: QueueItem[]; now?: number };

// The probes and the mission store of one console, on the same facts.
function consoleOf(w: World) {
  if (w.record) writeFileSync(file, JSON.stringify(w.record));
  const areas: Areas = { shop: { repos: ["shop"], leadId: LEAD } };
  const store = new MissionStore({
    file, workspaceDir: "/work",
    agents: { list: async () => w.records },
    tickets: async () => w.items,
    areas: async () => areas,
    send: async () => ({ code: 200, body: { delivered: true } }),
    now: () => w.now ?? SENT + 100_000, log: () => {},
  });
  const probes = consoleProbes({
    env: {}, agents: { list: async () => w.records, exists: async (id) => w.records.some((r) => r.id === id) },
    chief: { problem: null, devices: { list: async () => [] }, queue: { list: async () => w.items } },
    areas: { read: async () => areas },
    bot: async () => ({ ok: true as const, username: "b", name: "B" }),
    mission: store,
  });
  return { store, probes };
}

const check = (id: "agent" | "merge", p: Partial<Probes>): Promise<Outcome> => TOUR_STEPS.find((s) => s.id === id)!.check(p as Probes);
const textOf = (o: Outcome): string => (o.done ? o.note : o.reason);

async function read(w: World): Promise<{ s8: Outcome; s9: Outcome; view: MissionView; ticket: { id: string } | null }> {
  const { store, probes } = consoleOf(w);
  const s8 = await check("agent", probes);
  const s9 = await check("merge", probes);
  const view = await store.view();
  const ticket = (await probes.tourFacts()).ticket;
  return { s8, s9, view, ticket };
}

type Row = { name: string; world: World; s8: boolean; s9: boolean; state?: MissionState; text?: string };
const ROWS: Row[] = [
  {
    name: "1. no record + a pull request ticket of a helper (the old mission)",
    world: { record: null, records: [leadRec(), helperRec("h1", { createdAt: 5, status: "idle" })], items: [item({ kind: "pr", createdAt: 6 })] },
    s8: true, s9: false, state: "page", text: HELPER_PR,
  },
  {
    name: "2. a record + a helper only",
    world: { record: REC, records: [leadRec(), helperRec("h1")], items: [] },
    s8: false, s9: false, state: "helper", text: HELPER_WORKS,
  },
  {
    name: "3. a record + a pin ticket of the helper",
    world: { record: REC, records: [leadRec(), helperRec("h1", { status: "idle" })], items: [pin()] },
    s8: true, s9: false, state: "page", text: HELPER_PAGE,
  },
  {
    name: "4. a record + a pin ticket of a helper with no record (deleted or purged)",
    world: { record: REC, records: [leadRec()], items: [pin({ agentId: "gone" })] },
    s8: true, s9: false, state: "page", text: HELPER_PAGE,
  },
  {
    name: "5. a record + a ticket of the lead itself",
    world: { record: REC, records: [leadRec({ turnAt: SENT + 1 })], items: [pin({ agentId: LEAD }), item({ id: "q2", agentId: LEAD, kind: "pr" })] },
    s8: false, s9: false,
  },
  {
    name: "6. a record + a helper made before the send with a later turn, and its pin ticket",
    world: { record: REC, records: [leadRec(), helperRec("h1", { createdAt: SENT - 10, turnAt: SENT + 5, status: "idle" })], items: [pin({ createdAt: SENT + 6 })] },
    s8: true, s9: false, state: "page", text: HELPER_PAGE,
  },
  {
    name: "6b. a record + a helper and a pin ticket from before the send",
    world: { record: REC, records: [leadRec({ turnAt: SENT + 1 }), helperRec("h1", { createdAt: SENT - 10, status: "idle" })], items: [pin({ createdAt: SENT - 5 })] },
    s8: false, s9: false,
  },
  {
    name: "7. a withdrawn pin ticket (its helper is gone, no answer)",
    world: { record: REC, records: [leadRec(), helperRec("h1", { status: "idle" })], items: [pin({ status: "withdrawn", lastError: "agent-gone" })] },
    s8: false, s9: false,
  },
  {
    name: "8. a pin ticket answered \"no\"",
    world: { record: REC, records: [leadRec(), helperRec("h1", { status: "idle" })], items: [pin(answered("no"))] },
    s8: true, s9: true, state: "page", text: HELPER_PAGE,
  },
  {
    name: "9. an answered pin ticket whose helper is purged (withdrawn, the answer stays)",
    world: { record: REC, records: [leadRec()], items: [pin({ agentId: "gone", ...answered("pin"), status: "withdrawn", lastError: "agent-gone" })] },
    s8: true, s9: true, state: "page", text: HELPER_PAGE,
  },
];

describe("one rule for the mission's helper and ticket (the checks and the view agree)", () => {
  for (const row of ROWS) {
    it(row.name, async () => {
      const { s8, s9, view, ticket } = await read(row.world);
      // The two readers agree.
      expect(s8.done, "S8 done ⇔ the view says page").toBe(view.state === "page");
      if (s8.done && !s9.done) {
        expect(view.ticket, "S9 open: the card has a ticket").not.toBeNull();
        expect(ticket, "S9 open: the next line has a ticket").not.toBeNull();
      }
      // The values of the row.
      expect(s8.done).toBe(row.s8);
      expect(s9.done).toBe(row.s9);
      if (row.state) expect(view.state).toBe(row.state);
      if (row.text) expect(textOf(s8)).toBe(row.text);
      if (!row.s8) expect(view.ticket).toBeNull();
    });
  }
});

describe("the S8 line follows the mission view (a record)", () => {
  it("the line of each state, and none for ask and page", () => {
    expect(missionLine("helper")).toBe(HELPER_WORKS);
    expect(missionLine("sent")).toBe(HELPER_NONE);
    expect(missionLine("waits")).toBe(HELPER_WAITS);
    expect(missionLine("stopped")).toBe(MISSION_STOPPED);
    expect(MISSION_STOPPED).toBe("Your lead stopped with no page.");
    expect(missionLine("ask")).toBeNull();
    expect(missionLine("page")).toBeNull();
  });

  it("a helper at rest inside the quiet window: the card shows helper, the line never says stopped", async () => {
    const w: World = { record: REC, records: [leadRec({ turnAt: SENT + 1 }), helperRec("h1", { status: "idle" })], items: [] };
    const { s8, view } = await read(w);
    expect(view.state).toBe("helper");
    expect(textOf(s8)).toBe(HELPER_WORKS);
    expect(textOf(s8)).not.toMatch(/stopped/);
  });

  it("the lead at rest with no helper: sent in the window (no helper yet), then stopped", async () => {
    const w: World = { record: REC, records: [leadRec({ turnAt: SENT + 1 })], items: [], now: SENT + 1_000 };
    const { store, probes } = consoleOf(w);
    expect(textOf(await check("agent", probes))).toBe(HELPER_NONE);
    expect((await store.view()).state).toBe("sent");
    w.now = SENT + 1_000 + STOP_QUIET_MS;
    expect(textOf(await check("agent", consoleOf(w).probes))).not.toBe(MISSION_STOPPED); // a new store: a new window
    expect(textOf(await check("agent", probes))).toBe(MISSION_STOPPED);
    expect((await store.view()).state).toBe("stopped");
  });

  it("a helper that waits for a login: the waits line", async () => {
    const w: World = { record: REC, records: [leadRec(), helperRec("h1", { status: "idle", waitsLogin: { until: null, prompt: "" } })], items: [] };
    const { s8, view } = await read(w);
    expect(view.state).toBe("waits");
    expect(textOf(s8)).toBe(HELPER_WAITS);
  });
});
