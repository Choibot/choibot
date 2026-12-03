// server/setup/tour.ts — the tour of a new console (design C2–C5): the console starts with the
// Set-up room alone, and each step of the tour order opens the rooms that it makes useful.
//   GET  /api/setup/tour            USER: the rooms that are open, and the hint of each new room
//                                   (it reads the steps first, for at most STEPS_WAIT_MS). A device
//                                   that is not paired: the rooms as they are, read only
//   POST /api/setup/tour/seen       USER: { room } the user went into a room (a closed room opens)
//   POST /api/setup/tour/open-all   USER: every room at once (the tour order of the steps stays)
// The record is tour.json in the data folder. It is written once at the first read, and then
// only when a room opens, a hint is seen, the user opens all rooms, or the tour ends (one time).
// A room never closes, and the end of the tour stays.
// An existing console never gets a tour (C5): a console with an agent record or with its first
// pull request merged gets every room at the first read, and keeps its old step list. Any doubt
// (a check that fails, a file that does not read) gives every room: never a tour by error.
// An agent, a lead, the fleet master and the Coordinator cannot change the user's view: they get
// pair-required on every route (as gateUser, chief/gate.ts), and the routes are in no allow-list
// of chief/access.ts. The writes are gateUser.
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { AgentRecord } from "../agents/store.js";
import { atomicWrite, onChain } from "../chief/files.js";
import { gateRoute, gateUser, pairRequired, type ChiefGate } from "../chief/gate.js";
import { NEEDS_PAIRING } from "./actions.js";
import { makesStale } from "./api.js";
import { ALL_OPEN, HINTS, ROOMS, isRoom, type RoomId, type TourView } from "./rooms.js";
import type { StepId, StepStatus } from "./steps.js";
import { bgWorks } from "../../src/lib/bgWork.js";

export { ALL_OPEN, HINTS, ROOMS, type RoomId, type TourView } from "./rooms.js";

// The step of the tour order that opens a room. Agents also opens when a helper of a lead exists,
// the Queue opens by its own rule (observe), and the end of step "merge" (the pin) opens every room.
const OPENS: [StepId, RoomId][] = [["claude", "usage"], ["github", "github"], ["lead", "leads"], ["agent", "agents"]];

// from "upgrade": the console existed before the tour (C5). It has every room and the old list.
// ended: the time a read of the steps first saw the tour's last step ("merge") done. Written one
// time, never taken away: the facts of S8 and S9 expire (a closed ticket and a closed helper record
// are deleted, a lead can be removed), the end of the tour does not. A file from before has none:
// not ended, until the next read that sees the step done.
export type TourRecord = { v: 1; startedAt: number; opened: RoomId[]; seen: RoomId[]; allOpen: boolean; from?: "upgrade"; ended?: number };

const roomList = (v: unknown): v is RoomId[] => Array.isArray(v) && v.every(isRoom);
function isRecord(v: unknown): v is TourRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return r.v === 1 && typeof r.startedAt === "number" && roomList(r.opened) && roomList(r.seen)
    && typeof r.allOpen === "boolean" && (r.from === undefined || r.from === "upgrade")
    && (r.ended === undefined || typeof r.ended === "number");
}

// off: no tour on this console. broken: the file does not read as a record (kept for the life
// of the process; the file stays as it is). rec: the record. all: every room for this read only
// (a check failed): the next read decides again.
type State = { k: "off" } | { k: "broken" } | { k: "all" } | { k: "rec"; rec: TourRecord };

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class TourStore {
  private state: State | null = null;
  private deciding: Promise<State> | null = null;
  // The file did not read once: the log has its line (each read tries again, with no new line).
  private unreadLogged = false;
  private readonly now: () => number;
  private readonly log: (s: string) => void;

  constructor(private readonly d: {
    // The path of tour.json.
    file: string;
    // This console can have a tour (tourEligible): a new install where leads run.
    eligible: boolean;
    // The console has work from before the tour: an agent record of any kind, or the first pull
    // request merged. Asked once, when there is no file.
    existing: () => Promise<boolean>;
    // A ticket waits for the user's answer in the Queue: a pull request ticket or a pin ticket.
    ticketWaits: () => Promise<boolean>;
    // A helper that a lead started exists (setup/probes.ts isLeadHelper).
    helperExists: () => Promise<boolean>;
    now?: () => number;
    log?: (s: string) => void;
    // A write after the first one (a room opened, a hint seen, all rooms open).
    onChange?: () => void;
  }) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((s: string) => console.warn(s));
  }

  // The rooms for the page.
  async view(): Promise<TourView> {
    const s = await this.load();
    if (s.k !== "rec") return ALL_OPEN;
    const { rec } = s;
    const tour = rec.from !== "upgrade";
    if (rec.allOpen) return { tour, allOpen: true, rooms: [...ROOMS], hints: {} };
    const opened = new Set(rec.opened);
    const hints: Partial<Record<RoomId, string>> = {};
    for (const r of ROOMS) if (opened.has(r) && !rec.seen.includes(r) && HINTS[r]) hints[r] = HINTS[r];
    return { tour, allOpen: false, rooms: ROOMS.filter((r) => opened.has(r)), hints };
  }

  // The step list is in the tour order (setup/api.ts registerSetupApi `tour`).
  async order(): Promise<boolean> {
    return (await this.view()).tour;
  }

  // A new read of the step list: open the rooms of its done steps. The first read that sees step
  // "merge" done writes the end of the tour (`ended`), also after Open all rooms.
  async observe(steps: StepStatus[]): Promise<void> {
    const s = await this.load();
    if (s.k !== "rec" || s.rec.from === "upgrade") return;
    const state = (id: StepId) => steps.find((st) => st.id === id)?.state;
    const end = state("merge") === "done";
    const add = new Set<RoomId>();
    if (!s.rec.allOpen) {
      if (end) ROOMS.forEach((r) => add.add(r));
      for (const [step, room] of OPENS) if (state(step) === "done") add.add(room);
      // Agents: the lead is there and its first helper exists (before the helper's ticket).
      if (state("lead") === "done" && !add.has("agents") && !s.rec.opened.includes("agents")) {
        try { if (await this.d.helperExists()) add.add("agents"); } catch (e) { this.log(`[tour] the read of the helpers failed: ${msg(e)}`); }
      }
      // The Queue: the pin step is the step to do now, and its ticket waits in the Queue.
      if (state("merge") === "todo" && !s.rec.opened.includes("queue")) {
        try { if (await this.d.ticketWaits()) add.add("queue"); } catch (e) { this.log(`[tour] the read of the Queue failed: ${msg(e)}`); }
      }
    }
    await this.change((rec) => {
      const opened = ROOMS.filter((r) => rec.opened.includes(r) || add.has(r));
      const ended = rec.ended ?? (end ? this.now() : undefined);
      if (opened.length === rec.opened.length && ended === rec.ended) return null;
      return { ...rec, opened, ...(ended !== undefined ? { ended } : {}) };
    });
  }

  // The tour has ended: its end is on record (observe). No tour, or a console from before the
  // tour: false.
  async ended(): Promise<boolean> {
    const s = await this.load();
    return s.k === "rec" && s.rec.from !== "upgrade" && s.rec.ended !== undefined;
  }

  // The user went into a room. A room that is closed opens (a link of the Queue, a typed address).
  async seen(room: RoomId): Promise<void> {
    await this.change((rec) => {
      if (rec.allOpen || (rec.opened.includes(room) && rec.seen.includes(room))) return null;
      return {
        ...rec,
        opened: ROOMS.filter((r) => rec.opened.includes(r) || r === room),
        seen: rec.seen.includes(room) ? rec.seen : [...rec.seen, room],
      };
    });
  }

  async openAll(): Promise<void> {
    await this.change((rec) => (rec.allOpen ? null : { ...rec, allOpen: true }));
  }

  // One write of the record, after every earlier write of this file. fn gives null: no change.
  private async change(fn: (rec: TourRecord) => TourRecord | null): Promise<void> {
    if ((await this.load()).k !== "rec") return;
    const wrote = await onChain(this.d.file, async () => {
      const s = this.state;
      if (s?.k !== "rec") return false;
      const next = fn(s.rec);
      if (!next) return false;
      await atomicWrite(this.d.file, JSON.stringify(next, null, 2));
      this.state = { k: "rec", rec: next };
      return true;
    });
    if (wrote) this.d.onChange?.();
  }

  // The state, decided once. Callers that come while it is decided share that run.
  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    if (!this.d.eligible) return Promise.resolve((this.state = { k: "off" }));
    this.deciding ??= onChain(this.d.file, () => this.decide()).finally(() => { this.deciding = null; });
    return this.deciding;
  }

  private async decide(): Promise<State> {
    if (this.state) return this.state;
    let text: string | null = null;
    try { text = await readFile(this.d.file, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        if (!this.unreadLogged) this.log(`[tour] tour.json did not read, every room is open: ${msg(e)}`);
        this.unreadLogged = true;
        return { k: "all" };
      }
    }
    if (text !== null) {
      let rec: unknown = null;
      try { rec = JSON.parse(text); } catch { /* checked below */ }
      if (isRecord(rec)) return (this.state = { k: "rec", rec });
      this.log("[tour] tour.json is not a tour record, every room is open (the file stays as it is)");
      return (this.state = { k: "broken" });
    }
    // No file: the first read on this console.
    let existing: boolean;
    try { existing = await this.d.existing(); } catch (e) {
      this.log(`[tour] the check of this console's work failed, every room is open for now: ${msg(e)}`);
      return { k: "all" };
    }
    const rec: TourRecord = existing
      ? { v: 1, startedAt: this.now(), opened: [], seen: [], allOpen: true, from: "upgrade" }
      : { v: 1, startedAt: this.now(), opened: ["setup"], seen: [], allOpen: false };
    try { await atomicWrite(this.d.file, JSON.stringify(rec, null, 2)); } catch (e) {
      this.log(`[tour] tour.json was not written, every room is open for now: ${msg(e)}`);
      return { k: "all" };
    }
    return (this.state = { k: "rec", rec });
  }
}

// The tour is on (lead review F7: T3, with its own helper card in the page, SetupList
// TourHelperStep). Only a new install where leads run gets it: the lead is its first step. Every
// other console keeps the old list.
export const TOUR_LIVE = true;

export function tourEligible(d: { live: boolean; newInstall: boolean; chiefOk: boolean; leadsRun: boolean }): boolean {
  return d.live && d.newInstall && d.chiefOk && d.leadsRun;
}

const BAD_ROOM = { error: "bad-room", text: "That room is not a room of the console." };

// How long the read of the rooms waits for the read of the steps. The sidebar holds its rows for
// this answer (AgentList HOLD_MS): a slow check must not show every room first. A read that takes
// longer goes on, and a room that it opens comes by the "tour" event (TourStore onChange).
export const STEPS_WAIT_MS = 300;

export function registerTourApi(app: FastifyInstance, d: {
  // The chief of staff's gate. None (the chief is off): no pairing, so no tour and no write.
  gate?: ChiefGate;
  store: TourStore;
  // A read of the step list (setup/api.ts read): it opens the rooms of the done steps.
  steps: () => Promise<unknown>;
  stepsWaitMs?: number;
  log?: (s: string) => void;
}): void {
  const log = d.log ?? ((s: string) => console.warn(s));
  const wait = d.stepsWaitMs ?? STEPS_WAIT_MS;

  app.get("/api/setup/tour", async (req, reply) => {
    if (!d.gate) return ALL_OPEN;
    if (!gateRoute(d.gate, reply)) return reply;
    const caller = await d.gate.caller(req);
    // A device that is not paired yet shows the console with basic protection (a Telegram-mode
    // console, or a second device after the first-run lock). A refusal would give it every room,
    // and the rooms would close after its pairing (lead review F1 of #186). It gets the rooms as
    // they are: no read of the steps (no probe, no GitHub call for a caller with no device), no
    // write. With strong protection it never comes here: chief/access.ts answers 401 and the page
    // opens its pairing screen. A request with agent headers is an agent's: pair-required.
    if (caller.level === "none" && !caller.agentHeaders) return d.store.view();
    if (caller.level !== "user") return pairRequired(d.gate, reply);
    if ((await d.store.view()).allOpen) return d.store.view();
    const read = Promise.resolve().then(d.steps).catch((e: unknown) => { log(`[tour] the read of the steps failed: ${msg(e)}`); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([read, new Promise<void>((done) => { timer = setTimeout(done, wait); })]);
    clearTimeout(timer);
    return d.store.view();
  });

  app.post("/api/setup/tour/open-all", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_PAIRING);
    if (!(await gateUser(d.gate, req, reply))) return reply;
    await d.store.openAll();
    return d.store.view();
  });

  app.post("/api/setup/tour/seen", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_PAIRING);
    if (!(await gateUser(d.gate, req, reply))) return reply;
    const body = req.body as Record<string, unknown> | null | undefined;
    if (typeof body !== "object" || body === null || Object.keys(body).length !== 1 || !isRoom(body.room)) return reply.code(400).send(BAD_ROOM);
    await d.store.seen(body.room);
    return d.store.view();
  });
}

// ------------------------------------------------------------------ the watch

// The events that can open the room of the next step come from agents and from the Queue, not
// from the page (lead review F4 of #186): a lead's helper starts, waits for the login, stops, or
// its pull request ticket comes. On such an event the watch forgets the kept steps and reads them
// once: observe() opens the room, and its "tour" event reaches the page in a second or two, also
// while the user is in another room. A read whose steps changed but opened no room (the helper
// waits for the login) sends "tour" too, so the page reads its card again. One read per burst,
// at most one per WATCH_GAP_MS. No read while every room is open, or on a console with no tour.
//   agent events of a helper that a lead started: while the Agents room is closed, each one. While
//     the Agents room is open and step "agent" is not done, only an event that changes the
//     helper's card (helperCard: made, closed or removed, its status, its login wait; review E):
//     the hook sends agent-status on each prompt, stop and notification, and those change no card.
//     A helper whose record is gone reads once. Once step "agent" is done: none.
//   agent events of the lead of a first mission in state "sent" (missionLead): an event that
//     changes its status or its turn time (no event comes at the end of its turn; the read starts
//     the mission's quiet window, setup/mission.ts, and its timer moves the card to "stopped").
//   a pull request ticket or a pin ticket (setup/api.ts makesStale): while a room is closed (the
//     Queue opens, the end of the pin step opens every room)
export const WATCH_DELAY_MS = 500;
export const WATCH_GAP_MS = 5_000;

type Watched = { type: string; agentId?: string; item?: { kind?: string; pin?: unknown } };
type StepsRead = { steps: StepStatus[] };
const AGENT_EVENTS = new Set(["agent-status", "agent-bg", "agent-closed", "agent-reopened"]);

// An agent between two turns with background work counts as running (the steps read it the same).
const cardStatus = (r: AgentRecord): string => (bgWorks(r) ? "running" : r.status);

// What the S8 card reads of one helper. The watch compares it from event to event.
export type HelperCard = { status: string; closed: boolean; removed: boolean; waits: boolean };
export function helperCard(r: AgentRecord): HelperCard {
  return { status: cardStatus(r), closed: r.closedAt !== undefined, removed: r.removedAt !== undefined, waits: r.waitsLogin !== undefined };
}
const cardKey = (c: HelperCard): string => JSON.stringify([c.status, c.closed, c.removed, c.waits]);
// What the watch compares of the first mission's lead.
export type LeadCard = { status: string; turnAt: number | null };
export function leadCard(r: AgentRecord): LeadCard {
  return { status: cardStatus(r), turnAt: r.turnAt ?? null };
}
const stepsKey = (a: StepsRead | null): string => (a ? JSON.stringify(a.steps.map((s) => [s.id, s.state, s.text])) : "");
// Step "agent" is done in the kept answer (none kept: not known, so it counts as not done).
const agentDone = (a: StepsRead | null): boolean => a?.steps.find((s) => s.id === "agent")?.state === "done";

export function watchTour(d: {
  store: TourStore;
  // The card of the agent when it is a helper that a lead started (setup/probes.ts isLeadHelper),
  // else null (no helper, or no record).
  helper: (agentId: string) => Promise<HelperCard | null>;
  // The card of the agent when it is the lead of a first mission in state "sent", else null.
  missionLead?: (agentId: string) => Promise<LeadCard | null>;
  // setup/api.ts registerSetupApi: forget the kept steps, read them (onSteps opens the rooms), and
  // the answer that is kept.
  forget: () => void;
  read: () => Promise<StepsRead>;
  last: () => StepsRead | null;
  // The "tour" event: the page reads the rooms and the steps again.
  emit: () => void;
  delayMs?: number;
  gapMs?: number;
  log?: (s: string) => void;
}): (e: Watched) => void {
  const delay = d.delayMs ?? WATCH_DELAY_MS;
  const gap = d.gapMs ?? WATCH_GAP_MS;
  const log = d.log ?? ((s: string) => console.warn(s));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastRun = Number.NEGATIVE_INFINITY;
  let running = false;
  let again = false;
  // The last card of each helper the watch saw.
  const seen = new Map<string, string>();
  // The last card of the mission's lead the watch saw.
  const leads = new Map<string, string>();

  const run = async (): Promise<void> => {
    timer = undefined;
    if (running) { again = true; return; }
    running = true;
    lastRun = Date.now();
    try {
      const before = stepsKey(d.last());
      const rooms = (await d.store.view()).rooms.length;
      d.forget();
      const after = await d.read();
      // A room that opened sent its own event (TourStore onChange).
      if (stepsKey(after) !== before && (await d.store.view()).rooms.length === rooms) d.emit();
    } catch (e) {
      log(`[tour] the read of the steps after an event failed: ${msg(e)}`);
    } finally {
      running = false;
      if (again) { again = false; schedule(); }
    }
  };
  const schedule = (): void => {
    if (timer) return;
    timer = setTimeout(() => void run(), Math.max(delay, lastRun + gap - Date.now()));
    timer.unref?.();
  };

  return (e) => {
    const agent = AGENT_EVENTS.has(e.type) && typeof e.agentId === "string" ? e.agentId : null;
    if (agent === null && !makesStale(e)) return;
    void (async () => {
      const v = await d.store.view();
      if (!v.tour || v.allOpen) return;
      if (agent !== null) {
        const open = v.rooms.includes("agents");
        if (open && agentDone(d.last())) return;
        const card = await d.helper(agent);
        const lead = card === null ? await d.missionLead?.(agent) : null;
        if (lead) {
          const key = JSON.stringify([lead.status, lead.turnAt]);
          if (leads.get(agent) === key) return;
          leads.set(agent, key);
        } else if (card === null) {
          // No helper (or its record is gone): a helper the watch saw reads once, while Agents is open.
          const known = seen.delete(agent);
          if (!open || !known) return;
        } else {
          const key = cardKey(card);
          const same = seen.get(agent) === key;
          seen.set(agent, key);
          if (open && same) return;
        }
      }
      schedule();
    })().catch((err: unknown) => log(`[tour] the watch failed: ${msg(err)}`));
  };
}
