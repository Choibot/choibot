// server/chief/leads/remove.ts — remove a lead and bring it back (Settings → Leads). The user
// alone does this (the routes in api.ts call gateUser; no list of access.ts names them).
//
// A removal stops the lead and closes its idle workers. It keeps the area entry, the lead's
// record, its folder and its report: a restore within REMOVED_KEEP_MS (areas.ts) starts the
// same lead again. Each step of a removal can run again: a removal that stops half way (a
// crash) completes when the user presses Remove again.
//
// Both run under the area's lock (arealock.ts), as the purge and the start of a lead do. Each
// sends one leads-changed event when it is done, so each open page reads the leads again.
import { randomUUID } from "node:crypto";
import { closeAgent, type CloseDeps } from "../../agents/closed.js";
import { hostOf, type AgentHost } from "../../agents/host.js";
import type { AgentRecord, SessionStore } from "../../agents/store.js";
import type { AgentEvent, LeadsEvent } from "../../events.js";
import type { EventQueue } from "../../master/events.js";
import type { QueueItem } from "../queue/types.js";
import { isOpenReminder, type ReminderStore } from "../remind/store.js";
import { withAreaLock } from "./arealock.js";
import { AREA_RE, leadId as leadIdOf, type AreaStore } from "./areas.js";
import { waitsForUser } from "./close.js";
import { subsWork } from "../../../src/lib/bgWork.js";
import type { LeadRuntimes } from "./lead.js";

export type RemovalCounts = { idle: number; running: number; openItems: number };

export type RemoveDeps = {
  areas: Pick<AreaStore, "read" | "removed" | "markRemoved" | "clearRemoved">;
  store: Pick<SessionStore, "load" | "list" | "patch">;
  queue: { list(): Promise<QueueItem[]> };
  reminders: Pick<ReminderStore, "mutateAll">;
  runtimes: Pick<LeadRuntimes, "stop" | "ensure">;
  // The terminal: the host of an agent that no other host owns (agents/host.ts hostOf).
  terminals: Pick<AgentHost, "has" | "kill">;
  // The exit handler's set (index.ts quietExits): the end of the lead's session adds no event.
  quiet: Set<string>;
  emit: (e: AgentEvent | LeadsEvent) => void;
  events: Pick<EventQueue, "addLead">;
  ensureLead: (area: string) => Promise<string>;
  now?: () => number;
};

type Fail<C extends number> = { ok: false; code: C; error: string };
const NOT_LIVE = "no lead has this name";
const NOT_REMOVED = "no removed lead has this name";

const workers = (n: number): string => (n === 1 ? "1 worker runs" : `${n} workers run`);
const tickets = (n: number): string => (n === 1 ? "1 ticket of this lead is open" : `${n} tickets of this lead are open`);
const stopThem = (n: number): string => (n === 1 ? "Stop the worker" : "Stop the workers");
const answerThem = (n: number): string => (n === 1 ? "answer the ticket" : "answer the tickets");

// Why a removal cannot go on now, or null: a worker of the lead runs, or a ticket of the lead or
// of one of its workers waits for the user.
export function refusalLine(c: Pick<RemovalCounts, "running" | "openItems">): string | null {
  const { running, openItems } = c;
  if (running > 0 && openItems > 0) {
    return `Not now. ${workers(running)} and ${tickets(openItems)}. ${stopThem(running)} and ${answerThem(openItems)} first.`;
  }
  if (running > 0) return `Not now. ${workers(running)}. ${stopThem(running)} first.`;
  if (openItems > 0) {
    const a = answerThem(openItems);
    return `Not now. ${tickets(openItems)}. ${a[0].toUpperCase()}${a.slice(1)} first.`;
  }
  return null;
}

// The workers that the lead spawned, closed ones too.
const workersOf = (list: AgentRecord[], lead: string): AgentRecord[] => list.filter((r) => r.spawnedBy === lead);

async function countFor(d: RemoveDeps, lead: string): Promise<{ counts: RemovalCounts; idle: AgentRecord[] }> {
  const all = workersOf(await d.store.list(), lead);
  const open = all.filter((w) => w.closedAt === undefined);
  const idle = open.filter((w) => w.status !== "running" && !subsWork(w));
  const ids = new Set([lead, ...all.map((w) => w.id)]);
  const openItems = (await d.queue.list()).filter((i) => waitsForUser(i) && ids.has(i.agentId)).length;
  return { counts: { idle: idle.length, running: open.length - idle.length, openItems }, idle };
}

const isLive = async (d: RemoveDeps, area: string): Promise<boolean> =>
  AREA_RE.test(area) && Object.hasOwn(await d.areas.read(), area);

// The counts for the dialog of the removal; null when the area is not a live lead.
export async function removalCounts(d: RemoveDeps, area: string): Promise<RemovalCounts | null> {
  if (!(await isLive(d, area))) return null;
  return (await countFor(d, leadIdOf(area))).counts;
}

// closed: the workers that were closed. left: the open workers that could not be closed (the
// caller names them to the user).
export type Removed = { ok: true; closed: string[]; left: string[] };

export async function removeLead(d: RemoveDeps, area: string): Promise<Removed | Fail<404 | 409>> {
  if (!AREA_RE.test(area)) return { ok: false, code: 404, error: NOT_LIVE };
  const out = await withAreaLock(area, () => removeNow(d, area));
  if (out.ok) d.emit({ type: "leads-changed" });
  return out;
}

async function removeNow(d: RemoveDeps, area: string): Promise<Removed | Fail<404 | 409>> {
  const now = (d.now ?? Date.now)();
  const lead = leadIdOf(area);
  // A live area, or a removed one (a repeat after a crash). No entry at all: nothing changes.
  const marked = (await d.areas.removed()).find((a) => a.area === area);
  if (marked?.homeLeftAt !== undefined) return { ok: false, code: 404, error: NOT_LIVE };
  if (!marked && !(await isLive(d, area))) return { ok: false, code: 404, error: NOT_LIVE };
  // 1. Count again: the page's counts can be old.
  const { counts, idle } = await countFor(d, lead);
  const refusal = refusalLine(counts);
  if (refusal) return { ok: false, code: 409, error: refusal };
  // One time for the record and the area: the area mark's own, else now. Not the record's: after
  // a stop between steps 2 and 3, a later Remove would give the area an old time, and the delete
  // would come with no keep time.
  const rec = await d.store.load(lead);
  const at = marked?.removedAt ?? now;
  // 2. One patch: a record with closedAt and status "done" never starts at boot, and the new
  // token makes the old one fail at once (a removal during a turn is allowed).
  if (rec) {
    await d.store.patch(lead, { removedAt: at, closedAt: rec.closedAt ?? now, status: "done", hookToken: randomUUID() });
  }
  // 3. The area. An entry that is gone, with no record: nothing to remove.
  if (!(await d.areas.markRemoved(area, at)) && !rec) return { ok: false, code: 404, error: NOT_LIVE };
  // 4-5. Stop the runtime, then end the session. The kill runs always: it also ends a session
  // that lives but is not attached here (terminal.ts kill). The quiet id only for an attached
  // one: only then an exit event comes and takes it (the exit handler adds no event).
  d.runtimes.stop(lead);
  const t = hostOf(lead) ?? d.terminals;
  if (t.has(lead)) d.quiet.add(lead);
  t.kill(lead);
  // 6. Close the idle workers.
  const closed: string[] = [];
  const close: CloseDeps = { store: d.store, kill: (id) => (hostOf(id) ?? d.terminals).kill(id), emit: d.emit };
  for (const w of idle) if ((await closeAgent(close, w.id)) === "closed") closed.push(w.id);
  // 6b. The workers again: a lead in a turn can start one after the count of step 1. Each new
  // open one is closed; one that cannot be closed is named in the result.
  const counted = new Set(idle.map((w) => w.id));
  const left: string[] = [];
  for (const w of workersOf(await d.store.list(), lead)) {
    if (w.closedAt !== undefined || counted.has(w.id)) continue;
    const out = await closeAgent(close, w.id).catch(() => "failed" as const);
    if (out === "closed") closed.push(w.id);
    else if (out !== "not-found") left.push(w.id);
  }
  // 7. Cancel the open reminders of the workers (closed ones too). The lead's own stay.
  const ids = new Set(workersOf(await d.store.list(), lead).map((w) => w.id));
  await d.reminders.mutateAll((list) => {
    let changed = false;
    const next = list.map((r) => {
      if (!ids.has(r.agentId) || !isOpenReminder(r)) return r;
      changed = true;
      return { ...r, state: "cancelled" as const, cancelledAt: now, cancelledBy: "user", updatedAt: now };
    });
    return changed ? next : null;
  });
  // 8. One line for the master's digest.
  d.events.addLead("lead-removed", area, lead);
  return { ok: true, closed, left };
}

// The start (ensureLead) runs after the lock is released: it takes the same lock (lead.ts).
export async function restoreLead(d: RemoveDeps, area: string): Promise<{ ok: true; id: string } | Fail<404>> {
  if (!AREA_RE.test(area)) return { ok: false, code: 404, error: NOT_REMOVED };
  const lead = leadIdOf(area);
  if (!(await withAreaLock(area, () => clearNow(d, area)))) return { ok: false, code: 404, error: NOT_REMOVED };
  const id = await d.ensureLead(area);
  d.events.addLead("lead-back", area, lead);
  d.emit({ type: "leads-changed" });
  return { ok: true, id };
}

// The marks go and the runtime is made. False: no removed entry that can come back; nothing
// changes.
async function clearNow(d: RemoveDeps, area: string): Promise<boolean> {
  if (!(await d.areas.removed()).some((a) => a.area === area && a.homeLeftAt === undefined)) return false;
  const lead = leadIdOf(area);
  const rec = await d.store.load(lead);
  // The record first, then the area: a restore that stops between the two can run again (the
  // area is still removed, so no start path starts the lead). One patch: both marks go (JSON
  // drops an undefined value).
  if (rec) await d.store.patch(lead, { removedAt: undefined, closedAt: undefined });
  if (!(await d.areas.clearRemoved(area))) {
    // The area did not come back: the record gets its marks again.
    if (rec) await d.store.patch(lead, { removedAt: rec.removedAt, closedAt: rec.closedAt });
    return false;
  }
  // The runtime first, so the lead's inbox exists before its first event (as POST /api/leads).
  d.runtimes.ensure(lead, { starting: true, recordExists: !!rec });
  return true;
}
