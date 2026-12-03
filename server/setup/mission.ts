// server/setup/mission.ts — the first mission of the tour: the person asks a lead for a page.
//   POST /api/setup/mission   USER: { area } the server builds the text (missionRecipe.ts) and
//                             sends it to the lead of the area one time
// The view of the mission rides on GET /api/setup/steps (setup/api.ts `mission`).
// The record is mission.json in the data folder: { area, leadId, text, sentAt, tries, busy? }. It
// holds only what cannot be read fresh. The state is made on each read from the agent records and
// the Queue: ask (no record), sent, helper, waits (a helper waits for a Claude login), page (a pin
// ticket or a pull request ticket of a helper) and stopped. "stopped" comes from facts (lead
// decision 2), with one rule of time: a lost line (the lead at rest, no turn of it and no helper
// since the send) is "stopped" STOP_QUIET_MS after the send. A quiet window in memory keeps a
// helper that is idle between two turns from a flash of "stopped"; at the end of a window one
// timer tells the page to read again (onChange), so "stopped" shows with no other event.
// Which helper and which ticket are the mission's: missionFacts.ts (the step checks read the same
// rule).
// One message per mission: the send runs on the write chain of the file, from "ask" (no record)
// or "stopped" only. The record goes on disk before the first try, so a restart in the tries reads
// "sent", not "ask"; when every try fails, the old record comes back. A failed write keeps the
// record in memory: a second press, a second tab or a race sends nothing.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { InputResult } from "../agents/composer.js";
import type { AgentRecord } from "../agents/store.js";
import { atomicWrite, onChain, readJson } from "../chief/files.js";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { AREA_RE, type Areas } from "../chief/leads/areas.js";
import type { QueueItem } from "../chief/queue/types.js";
import { bgWorks, type BgHolder } from "../../src/lib/bgWork.js";
import { NEEDS_PAIRING } from "./actions.js";
import { firstRepo, leadOfArea, missionParts, tourArea, tourLead } from "./missionFacts.js";
import { SEND_FAILED, missionAsk, missionText } from "./missionRecipe.js";

export { isMissionTicket } from "./missionFacts.js";

// busy: the lead ran a turn at the send (the composer's 200 `busy`): it took the line inside that
// turn, with no new turn start.
export type MissionRecord = { v: 1; area: string; leadId: string; text: string; sentAt: number; tries: number; busy?: true };
export type MissionState = "ask" | "sent" | "helper" | "waits" | "page" | "stopped";
// answer: the person's answer of the ticket (pin, no, a merge), or "merged" for a pull request
// that GitHub merged.
export type MissionTicket = { id: string; kind: "pin" | "pr"; agentId: string; widget?: string; answer?: string };
export type MissionView = { state: MissionState; area: string | null; repo: string | null; ask: string | null; tries: number; ticket: MissionTicket | null };
// lead.starting: the lead cannot take a line now because it starts (ComposerGate.starting).
// lead.waits: the lead waits for a login or its approval (index.ts waitsForLogin).
// now: the time of the read; with none, no lost line.
export type MissionFacts = {
  record: MissionRecord | null;
  lead: (Pick<AgentRecord, "status" | "bg" | "turnAt" | "closedAt" | "removedAt"> & { starting?: true; waits?: true }) | null;
  helpers: Pick<AgentRecord, "id" | "status" | "bg" | "closedAt" | "waitsLogin" | "createdAt">[];
  ticket: MissionTicket | null;
  now?: number;
};

// How long the stopped facts must hold, on each read, before the view says "stopped".
export const STOP_QUIET_MS = 20_000;
// A lead that still starts (the composer's 409 "starting"): the send tries again after a gap.
export const SEND_TRIES = 20;
export const SEND_GAP_MS = 1_000;

// In a turn, or between two turns with background work (its sub-agents, a command).
const atWork = (a: BgHolder, now?: number): boolean => a.status === "running" || bgWorks(a, now);

// Every open helper is at rest, and the lead is gone or idle after the message came in (a helper
// exists, a turn of the lead started at or after the send, or the lead took the line inside the
// turn it ran at the send).
function stoppedFacts(f: MissionFacts, rec: MissionRecord): boolean {
  const open = f.helpers.filter((h) => h.closedAt === undefined);
  if (open.some((h) => atWork(h, f.now) || h.waitsLogin !== undefined)) return false;
  const lead = f.lead;
  if (!lead || lead.closedAt !== undefined || lead.removedAt !== undefined) return true;
  const lineIn = f.helpers.length > 0 || (lead.turnAt ?? Number.NEGATIVE_INFINITY) >= rec.sentAt || rec.busy === true;
  return !atWork(lead, f.now) && lineIn;
}

// A lost line: no sign that the lead took the message (no busy mark, no turn of the lead at or
// after the send, no helper), and nothing holds the lead (it is idle: not running, not starting,
// not waiting for a login). The ms left until "stopped" (STOP_QUIET_MS after the send; 0 or less:
// now), or null when the facts do not hold.
export function lostLineLeft(f: MissionFacts): number | null {
  const rec = f.record;
  const lead = f.lead;
  if (!rec || f.now === undefined || rec.busy === true || f.helpers.length > 0) return null;
  if (!lead || lead.closedAt !== undefined || lead.removedAt !== undefined) return null;
  if (lead.status !== "idle" || lead.starting === true || lead.waits === true) return null;
  if ((lead.turnAt ?? Number.NEGATIVE_INFINITY) >= rec.sentAt) return null;
  return rec.sentAt + STOP_QUIET_MS - f.now;
}

// The state of the facts. Pure: the time is only the read's `now` (a lost line).
export function missionState(f: MissionFacts): MissionState {
  if (f.ticket) return "page";
  if (!f.record) return "ask";
  const open = f.helpers.filter((h) => h.closedAt === undefined);
  if (open.some((h) => h.waitsLogin !== undefined) && !open.some((h) => atWork(h, f.now))) return "waits";
  if (stoppedFacts(f, f.record)) return "stopped";
  const lost = lostLineLeft(f);
  if (lost !== null && lost <= 0) return "stopped";
  return f.helpers.length > 0 ? "helper" : "sent";
}

export type MissionDeps = {
  // The path of mission.json.
  file: string;
  // The work folder: a repo of an area is the folder of its name in it.
  workspaceDir: string;
  agents: { list(): Promise<AgentRecord[]> };
  tickets: () => Promise<QueueItem[]>;
  areas: () => Promise<Areas>;
  // The line to the lead (index.ts: ComposerGate.input).
  send: (leadId: string, msgId: string, text: string) => Promise<InputResult>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  // A new record, or the end of a quiet window (the page reads the steps again: the "tour" event).
  onChange?: () => void;
  log?: (line: string) => void;
  // The timer of the end of the quiet window. Absent: setTimeout, unref'd.
  timer?: MissionTimer;
  // The lead waits for a login or its approval (index.ts waitsForLogin): no send, no lost line.
  leadWaits?: (leadId: string) => boolean;
  // The lead cannot take a line now because it starts (index.ts ComposerGate.starting): no lost
  // line. Asked only when the other facts of a lost line hold.
  leadStarting?: (leadId: string) => Promise<boolean>;
};

export type MissionTimer = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
const OWN_TIMER: MissionTimer = {
  set: (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

type SendResult = { ok: true; view: MissionView } | { ok: false; code: 400 | 404 | 409; error: string };

function isRecord(v: unknown): v is MissionRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return r.v === 1 && typeof r.area === "string" && AREA_RE.test(r.area) && typeof r.leadId === "string" && typeof r.text === "string"
    && typeof r.sentAt === "number" && Number.isFinite(r.sentAt) && typeof r.tries === "number" && Number.isInteger(r.tries) && r.tries >= 1
    && (r.busy === undefined || r.busy === true);
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const ticketOf = (i: QueueItem): MissionTicket => {
  const answer = i.answer?.value ?? (i.lastError === "merged" ? "merged" : undefined);
  return {
    id: i.id, kind: i.pin ? "pin" : "pr", agentId: i.agentId,
    ...(i.pin ? { widget: i.pin.widget } : {}),
    ...(answer !== undefined ? { answer } : {}),
  };
};

type Read = { facts: MissionFacts; area: string | null; repo: string | null; key: string };

export class MissionStore {
  // undefined: not read yet. The file is read once; this store is its only writer.
  private rec: MissionRecord | null | undefined;
  // The stopped facts of the last read and since when they hold (reset when the facts change).
  private quiet: { key: string; since: number } | null = null;
  // The one timer of the end of the quiet window, for the facts of key.
  private wake: { key: string; handle: unknown } | null = null;
  private readonly timer: MissionTimer;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (s: string) => void;

  constructor(private readonly d: MissionDeps) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.log = d.log ?? ((s: string) => console.warn(s));
    this.timer = d.timer ?? OWN_TIMER;
  }

  // The state of the last view (none before one): the watch of the tour reads it (tour.ts).
  private last: MissionState | null = null;
  lastState(): MissionState | null {
    return this.last;
  }

  async view(): Promise<MissionView> {
    const rec = await this.record();
    const t = this.now();
    const r = await this.read(rec, t);
    let state = missionState(r.facts);
    // A lost line has its own window, from the send: no second window after it.
    const lost = lostLineLeft(r.facts);
    if (state === "stopped" && lost === null) {
      if (this.quiet?.key !== r.key) this.quiet = { key: r.key, since: t };
      const left = STOP_QUIET_MS - (t - this.quiet.since);
      if (left > 0) {
        state = r.facts.helpers.length > 0 ? "helper" : "sent";
        this.arm(r.key, left);
      } else {
        this.disarm();
      }
    } else if (lost !== null && lost > 0) {
      // The end of the lost line's window: one timer, so "stopped" shows with no other event.
      this.quiet = null;
      this.arm(r.key, lost);
    } else {
      this.quiet = null;
      this.disarm();
    }
    this.last = state;
    return { state, area: r.area, repo: r.repo, ask: r.repo !== null ? missionAsk(r.repo) : null, tries: rec?.tries ?? 0, ticket: r.facts.ticket };
  }

  // The mission record (the step probes read the same one: probes.ts).
  current(): Promise<MissionRecord | null> {
    return this.record();
  }

  // The tour's area (missionFacts.ts tourArea): the step "Make your lead" reads its making state.
  async area(): Promise<string | null> {
    const [rec, records, areas] = await Promise.all([this.record(), this.d.agents.list(), this.d.areas()]);
    return tourArea(rec, areas, records);
  }

  // One timer for the stopped facts of key: at the end of the window the page reads again, and
  // that read says "stopped". The same facts keep their timer; new facts get a new one.
  private arm(key: string, ms: number): void {
    if (this.wake?.key === key) return;
    this.disarm();
    const wake: { key: string; handle: unknown } = { key, handle: null };
    wake.handle = this.timer.set(() => {
      if (this.wake === wake) this.wake = null;
      this.d.onChange?.();
    }, ms);
    this.wake = wake;
  }

  private disarm(): void {
    if (!this.wake) return;
    this.timer.clear(this.wake.handle);
    this.wake = null;
  }

  async send(area: string): Promise<SendResult> {
    if (!AREA_RE.test(area)) return { ok: false, code: 400, error: "That is not an area of this console." };
    return onChain(this.d.file, async (): Promise<SendResult> => {
      const areas = await this.d.areas();
      const entry = Object.hasOwn(areas, area) ? areas[area] : undefined;
      const repo = firstRepo(entry);
      const lead = entry ? leadOfArea(area, entry) : null;
      if (!entry || !lead || repo === null || !(await this.d.agents.list()).some((r) => r.id === lead)) {
        return { ok: false, code: 404, error: "This area has no lead with a repo." };
      }
      const rec = await this.record();
      // No record: a send from "ask" only (a console in the old mission reads "page"). A record: a
      // send from "stopped" only.
      const view = await this.view();
      if (view.state !== (rec ? "stopped" : "ask")) return { ok: true, view };
      // A lead that waits for a login or its approval takes no line: no try, no record.
      if (this.d.leadWaits?.(lead) === true) return { ok: false, code: 409, error: SEND_FAILED };
      const text = missionText({ repoPath: join(this.d.workspaceDir, repo), repoName: repo });
      if (text === null) return { ok: false, code: 400, error: "The repo's folder cannot go in the mission." };
      const tries = (rec?.tries ?? 0) + 1;
      const at = this.now();
      const msgId = `mission-${tries}-${at.toString(36)}`;
      // The record before the first try: a restart in the tries reads "sent", never a second
      // "ask". A reader in the tries reads "sent" too.
      const quiet = this.quiet;
      let next: MissionRecord = { v: 1, area, leadId: lead, text, sentAt: at, tries };
      this.rec = next;
      const wrote = await this.write(next);
      let sent = false;
      let busy = false;
      for (let i = 0; i < SEND_TRIES; i++) {
        let res: InputResult;
        try { res = await this.d.send(lead, msgId, text); } catch (e) {
          this.log(`[mission] the message to ${lead} failed: ${msg(e)}`);
          break;
        }
        if (res.code === 200) { sent = true; busy = "busy" in res.body && res.body.busy === true; break; }
        if (res.code === 409 && res.body.reason === "starting" && i < SEND_TRIES - 1) { await this.sleep(SEND_GAP_MS); continue; }
        this.log(`[mission] the message to ${lead} was not taken: ${res.code} ${JSON.stringify(res.body)}`);
        break;
      }
      if (!sent) {
        // No message went: the old record and its quiet window come back (no file when there was none).
        this.rec = rec;
        this.quiet = quiet;
        if (wrote) await this.putBack(rec);
        return { ok: false, code: 409, error: SEND_FAILED };
      }
      if (busy) {
        next = { ...next, busy: true };
        this.rec = next;
        await this.write(next);
      }
      this.quiet = null;
      this.disarm();
      this.d.onChange?.();
      return { ok: true, view: await this.view() };
    });
  }

  // A failed write keeps the record in memory (this store is the file's only writer): the
  // message counts for this run of the server. False when the file was not written.
  private async write(r: MissionRecord): Promise<boolean> {
    try {
      await atomicWrite(this.d.file, JSON.stringify(r, null, 2));
      return true;
    } catch (e) {
      this.log(`[mission] mission.json was not written (the record stays in memory): ${msg(e)}`);
      return false;
    }
  }

  private async putBack(old: MissionRecord | null): Promise<void> {
    try {
      if (old) await atomicWrite(this.d.file, JSON.stringify(old, null, 2));
      else await rm(this.d.file, { force: true });
    } catch (e) {
      this.log(`[mission] the old mission.json was not put back: ${msg(e)}`);
    }
  }

  private async record(): Promise<MissionRecord | null> {
    if (this.rec !== undefined) return this.rec;
    const v = await readJson<unknown>(this.d.file);
    if (v !== null && !isRecord(v)) this.log("[mission] mission.json is not a mission record: it reads as none");
    this.rec = isRecord(v) ? v : null;
    return this.rec;
  }

  // The facts of one read, by the one rule of the mission (missionFacts.ts): the lead, the helpers
  // of the mission and its ticket.
  private async read(rec: MissionRecord | null, now: number): Promise<Read> {
    const [records, areas] = await Promise.all([this.d.agents.list(), this.d.areas()]);
    const who = tourLead(rec, areas, records);
    const area = who?.area ?? null;
    const lead = who?.lead ?? null;
    const repo = area !== null && Object.hasOwn(areas, area) ? firstRepo(areas[area]) : null;
    const leadRec = lead !== null ? records.find((r) => r.id === lead) ?? null : null;
    const parts = missionParts({ record: rec, lead, records, items: lead !== null ? await this.d.tickets() : [] });
    const helperRecs = parts.helpers;
    // The ticket with the person's first answer stays the mission's ticket: a later ticket of the
    // lead's helpers does not take its place. With no answer yet: the newest ticket.
    const all = parts.tickets.map(ticketOf);
    const ticket = [...all].reverse().find((t) => t.answer !== undefined) ?? all[0] ?? null;
    const waits = leadRec !== null && this.d.leadWaits?.(leadRec.id) === true;
    const facts: MissionFacts = {
      record: rec,
      lead: leadRec && {
        status: leadRec.status,
        ...(leadRec.bg ? { bg: leadRec.bg } : {}),
        ...(leadRec.turnAt !== undefined ? { turnAt: leadRec.turnAt } : {}),
        ...(leadRec.closedAt !== undefined ? { closedAt: leadRec.closedAt } : {}),
        ...(leadRec.removedAt !== undefined ? { removedAt: leadRec.removedAt } : {}),
        ...(waits ? { waits: true as const } : {}),
      },
      helpers: helperRecs.map((r) => ({
        id: r.id, status: r.status, createdAt: r.createdAt,
        ...(r.bg ? { bg: r.bg } : {}),
        ...(r.closedAt !== undefined ? { closedAt: r.closedAt } : {}),
        ...(r.waitsLogin !== undefined ? { waitsLogin: r.waitsLogin } : {}),
      })),
      ticket,
      now,
    };
    // The start of the lead only when it decides a lost line (it may ask the host).
    const starting = facts.lead && lostLineLeft(facts) !== null && this.d.leadStarting
      ? await this.d.leadStarting(leadRec!.id).catch(() => false) : false;
    if (starting && facts.lead) facts.lead = { ...facts.lead, starting: true };
    // The facts of the quiet window: a new turn of the lead or of a helper changes them too. The
    // lead's start and login wait are not in it: they hold a lost line, not the stopped facts.
    const key = JSON.stringify([
      rec?.sentAt, rec?.tries, rec?.busy,
      leadRec ? [leadRec.status, leadRec.turnAt, leadRec.closedAt, leadRec.removedAt] : null,
      helperRecs.map((r) => [r.id, r.status, r.turnAt, r.closedAt, r.waitsLogin !== undefined]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ]);
    return { facts, area, repo, key };
  }
}

export function registerMissionApi(app: FastifyInstance, d: {
  // The chief of staff's gate. None (the chief is off): no pairing, so no send.
  gate?: ChiefGate;
  store: MissionStore;
  // A send changed what the steps read: the kept answer of the step list is dropped.
  forget?: () => void;
}): void {
  app.post("/api/setup/mission", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_PAIRING);
    if (!(await gateUser(d.gate, req, reply))) return reply;
    const body = req.body as Record<string, unknown> | null | undefined;
    const area = typeof body === "object" && body !== null && typeof body.area === "string" ? body.area : "";
    const r = await d.store.send(area);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    d.forget?.();
    return r.view;
  });
}
