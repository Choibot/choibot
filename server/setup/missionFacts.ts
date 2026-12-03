// server/setup/missionFacts.ts — ONE rule for the first mission of the tour: its lead, the
// helpers of the mission and the tickets of the mission. The step checks of the tour (probes.ts
// leadAgents, answered, tourFacts) and the mission view (mission.ts MissionStore) both read it, so
// the S8 and S9 cards and the step list agree (review B of 96dd852a).
//   the lead     the lead of the tour's area only: the mission record's, else the first area (not
//                removed) with a repo and a lead record
//   a helper     a worker that this lead started. With a mission record: made at or after the
//                send, or a turn of it started at or after the send (after "Try again" the lead
//                can give the ask to a helper of an earlier try). With no record (a console in the
//                old mission): each helper of the lead.
//   a ticket     a pin ticket or a pull request ticket of a helper of the lead (an older helper
//                too), at or after the send when there is a record. A helper's record can be gone
//                (deleted, or purged after its close) while its ticket stays: with a record, a pin
//                ticket of the mission's widget in the mission's area, of an agent with no record,
//                counts. A ticket of the lead itself (or of any lead) never counts. A withdrawn
//                ticket counts only when it has the person's answer, or GitHub merged it.
import { isPersistentKind, type AgentRecord } from "../agents/store.js";
import { leadId as leadIdOf, type Areas } from "../chief/leads/areas.js";
import type { QueueItem } from "../chief/queue/types.js";
import type { MissionRecord } from "./mission.js";
import { MISSION_WIDGET } from "./missionRecipe.js";

// The record id of a lead: "lead-" and an area name (chief/leads/areas.ts AREA_RE, leadId).
export const LEAD_ID = /^lead-[a-z0-9][a-z0-9-]{0,31}$/;

export const live = (a: Areas[string] | undefined): a is Areas[string] => !!a && a.removedAt === undefined;
export const firstRepo = (a: Areas[string] | undefined): string | null => (live(a) ? a.repos[0] ?? null : null);
export const leadOfArea = (area: string, a: Areas[string]): string => a.leadId ?? leadIdOf(area);

// A pin ticket or a pull request ticket. A withdrawn one is no ticket, except a pull request that
// GitHub merged.
export const isMissionTicket = (i: QueueItem): boolean =>
  (i.pin !== undefined || i.kind === "pr") && (i.status !== "withdrawn" || (i.kind === "pr" && i.lastError === "merged"));

// The person's answer: a pull request ticket with an answer, status answered, or that GitHub
// merged; a pin ticket answered Pin or No.
const prAnswered = (i: QueueItem): boolean => !!i.answer || i.status === "answered" || (i.status === "withdrawn" && i.lastError === "merged");
const pinAnswered = (i: QueueItem): boolean => i.answer?.value === "pin" || i.answer?.value === "no";
export const isAnswered = (i: QueueItem): boolean => (i.pin !== undefined ? pinAnswered(i) : i.kind === "pr" && prAnswered(i));

// A ticket of the mission stays one when its helper is gone (the Queue withdraws it as
// "agent-gone" and keeps the answer).
export const countsAsTicket = (i: QueueItem): boolean => isMissionTicket(i) || isAnswered(i);

// The lead of the tour's mission: the record's, else the first area (not removed) that has a repo
// and a lead record.
export function tourLead(rec: MissionRecord | null, areas: Areas, records: Pick<AgentRecord, "id">[]): { area: string; lead: string } | null {
  if (rec) return { area: rec.area, lead: rec.leadId };
  const ids = new Set(records.map((r) => r.id));
  for (const [name, a] of Object.entries(areas)) {
    if (!live(a) || firstRepo(a) === null || !ids.has(leadOfArea(name, a))) continue;
    return { area: name, lead: leadOfArea(name, a) };
  }
  return null;
}

// The area of the tour: the area of its lead, else (no lead record yet: the lead is in the making)
// the first area (not removed) with a repo.
export function tourArea(rec: MissionRecord | null, areas: Areas, records: Pick<AgentRecord, "id">[]): string | null {
  const who = tourLead(rec, areas, records);
  if (who) return who.area;
  for (const [name, a] of Object.entries(areas)) if (firstRepo(a) !== null) return name;
  return null;
}

export type MissionParts = {
  // The helpers of the mission.
  helpers: AgentRecord[];
  // The pin and pull request tickets of the mission, each status.
  items: QueueItem[];
  // The tickets that count (countsAsTicket), the newest first.
  tickets: QueueItem[];
};

export function missionParts(o: { record: MissionRecord | null; lead: string | null; records: AgentRecord[]; items: QueueItem[] }): MissionParts {
  const { record: rec, lead } = o;
  if (lead === null) return { helpers: [], items: [], tickets: [] };
  const sinceSend = (t: number | undefined): boolean => !rec || (t !== undefined && t >= rec.sentAt);
  const leadHelpers = o.records.filter((r) => r.spawnedBy === lead && !isPersistentKind(r.kind));
  const helpers = leadHelpers.filter((r) => sinceSend(r.createdAt) || sinceSend(r.turnAt));
  const ids = new Set(leadHelpers.map((r) => r.id));
  const known = new Set(o.records.map((r) => r.id));
  const items = o.items.filter((i) => i.agentId !== lead && !LEAD_ID.test(i.agentId)
    && (i.pin !== undefined || i.kind === "pr") && sinceSend(i.createdAt)
    && (ids.has(i.agentId) || (!!rec && !known.has(i.agentId) && i.area === rec.area && i.pin?.widget === MISSION_WIDGET)));
  const tickets = items.filter(countsAsTicket).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return { helpers, items, tickets };
}
