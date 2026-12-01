// server/chief/messages/rules.test.ts — who may write to whom (the 25 pairs of the spec), the party
// of a record, and canReceive (server/chief/access.ts).
import { describe, expect, it } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { COORDINATOR_ID } from "../../coordinator/paths.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import { leadId } from "../leads/areas.js";
import { canReceive, messageMay, MSG_REFUSED, msgPartyOf, type MsgParty } from "../access.js";

const USER: MsgParty = { kind: "user" };
const MASTER: MsgParty = { kind: "master", id: FLEET_MASTER_ID };
const LEAD: MsgParty = { kind: "lead", id: leadId("console") };
const LEAD2: MsgParty = { kind: "lead", id: leadId("cloud") };
const COORD: MsgParty = { kind: "coordinator", id: COORDINATOR_ID };
// A worker of LEAD (as a sender it reports to LEAD; as a receiver LEAD started it).
const WORKER: MsgParty = { kind: "worker", id: "w1", spawnedBy: LEAD.id };
const WORKER2: MsgParty = { kind: "worker", id: "w2", spawnedBy: LEAD.id };

const OK = { ok: true } as const;
const no = (reason: string) => ({ ok: false, reason });

// The table of the spec, row by row: sender → receiver, the answer.
const TABLE: [number, string, MsgParty, MsgParty, ReturnType<typeof no> | typeof OK][] = [
  [1, "user → user", USER, USER, no(MSG_REFUSED.self)],
  [2, "user → master", USER, MASTER, OK],
  [3, "user → lead", USER, LEAD, OK],
  [4, "user → Coordinator", USER, COORD, OK],
  [5, "user → worker", USER, WORKER, OK],
  [6, "master → user", MASTER, USER, no(MSG_REFUSED.toUser)],
  [7, "master → master", MASTER, MASTER, no(MSG_REFUSED.self)],
  [8, "master → lead", MASTER, LEAD, OK],
  [9, "master → Coordinator", MASTER, COORD, OK],
  [10, "master → worker", MASTER, WORKER, OK],
  [11, "lead → user", LEAD, USER, no(MSG_REFUSED.toUser)],
  [12, "lead → master", LEAD, MASTER, OK],
  [13, "lead → another lead", LEAD, LEAD2, OK],
  [14, "lead → Coordinator", LEAD, COORD, no(MSG_REFUSED.leadToCoordinator)],
  [15, "lead → its own worker", LEAD, WORKER, OK],
  [16, "Coordinator → user", COORD, USER, no(MSG_REFUSED.toUser)],
  [17, "Coordinator → master", COORD, MASTER, OK],
  [18, "Coordinator → lead", COORD, LEAD, OK],
  [19, "Coordinator → Coordinator", COORD, COORD, no(MSG_REFUSED.self)],
  [20, "Coordinator → worker", COORD, WORKER, no(MSG_REFUSED.coordinatorToWorker)],
  [21, "worker → user", WORKER, USER, no(MSG_REFUSED.toUser)],
  [22, "worker → master (the master did not start it)", WORKER, MASTER, no(MSG_REFUSED.workerNotStarter)],
  [23, "worker → its own lead", WORKER, LEAD, OK],
  [24, "worker → Coordinator", WORKER, COORD, no(MSG_REFUSED.workerNotStarter)],
  [25, "worker → another worker", WORKER, WORKER2, no(MSG_REFUSED.workerNotStarter)],
];

describe("messageMay: the 25 pairs", () => {
  it("has each pair of the five kinds once", () => {
    const pairs = new Set(TABLE.map(([, , s, r]) => `${s.kind}>${r.kind}`));
    expect(TABLE.map(([n]) => n)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(pairs.size).toBe(25);
  });

  it.each(TABLE)("%i %s", (_n, _name, sender, receiver, want) => {
    expect(messageMay(sender, receiver)).toEqual(want);
  });
});

describe("messageMay: the sub-cases", () => {
  it("a lead writes to its own worker only", () => {
    expect(messageMay(LEAD, { kind: "worker", id: "w9", spawnedBy: LEAD.id })).toEqual(OK);
    expect(messageMay(LEAD2, WORKER)).toEqual(no(MSG_REFUSED.leadNotOwnWorker));
    expect(messageMay(LEAD, { kind: "worker", id: "w9" })).toEqual(no(MSG_REFUSED.leadNotOwnWorker));
    expect(messageMay(LEAD, { kind: "worker", id: "w9", spawnedBy: FLEET_MASTER_ID })).toEqual(no(MSG_REFUSED.leadNotOwnWorker));
  });

  it("a worker writes to its own lead only", () => {
    expect(messageMay(WORKER, LEAD)).toEqual(OK);
    expect(messageMay(WORKER, LEAD2)).toEqual(no(MSG_REFUSED.workerNotStarter));
    expect(messageMay({ kind: "worker", id: "w9" }, LEAD)).toEqual(no(MSG_REFUSED.workerNotStarter));
  });

  it("a worker writes to the master only when the master started it", () => {
    const mine: MsgParty = { kind: "worker", id: "w9", spawnedBy: FLEET_MASTER_ID };
    expect(messageMay(mine, MASTER)).toEqual(OK);
    expect(messageMay(WORKER, MASTER)).toEqual(no(MSG_REFUSED.workerNotStarter));
    expect(messageMay({ kind: "worker", id: "w9" }, MASTER)).toEqual(no(MSG_REFUSED.workerNotStarter));
    // The master's own worker still does not reach a lead or the Coordinator.
    expect(messageMay(mine, LEAD)).toEqual(no(MSG_REFUSED.workerNotStarter));
    expect(messageMay(mine, COORD)).toEqual(no(MSG_REFUSED.workerNotStarter));
  });

  it("a worker started by another worker does not write to it", () => {
    expect(messageMay({ kind: "worker", id: "w9", spawnedBy: WORKER.id }, WORKER)).toEqual(no(MSG_REFUSED.workerNotStarter));
    expect(messageMay(WORKER, { kind: "worker", id: "w9", spawnedBy: WORKER.id })).toEqual(no(MSG_REFUSED.workerNotStarter));
  });

  it.each([USER, MASTER, LEAD, COORD, WORKER])("each kind cannot write to itself (%o)", (p) => {
    expect(messageMay(p, { ...p })).toEqual(no(MSG_REFUSED.self));
  });

  it("the reason texts are the spec's", () => {
    expect(MSG_REFUSED).toEqual({
      self: "you cannot write to yourself",
      toUser: "write to the user through the queue",
      leadToCoordinator: "a lead reports with leads report; the Coordinator reads the reports",
      leadNotOwnWorker: "a lead writes only to workers it started",
      coordinatorToWorker: "the Coordinator writes to leads and the master, not to workers",
      workerNotStarter: "a worker writes only to the agent that started it",
    });
  });
});

const rec = (o: Partial<AgentRecord> & { id: string }): AgentRecord => ({
  label: o.id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null, hookToken: "t", status: "idle", createdAt: 1, ...o,
});

describe("msgPartyOf", () => {
  it("tells the kinds apart", () => {
    expect(msgPartyOf(rec({ id: FLEET_MASTER_ID, kind: "fleet-master" }))).toEqual({ kind: "master", id: FLEET_MASTER_ID });
    expect(msgPartyOf(rec({ id: LEAD.id, kind: "lead", area: "console" }))).toEqual({ kind: "lead", id: LEAD.id });
    expect(msgPartyOf(rec({ id: COORDINATOR_ID, kind: "coordinator" }))).toEqual({ kind: "coordinator", id: COORDINATOR_ID });
    expect(msgPartyOf(rec({ id: "w1", spawnedBy: LEAD.id }))).toEqual({ kind: "worker", id: "w1", spawnedBy: LEAD.id });
    expect(msgPartyOf(rec({ id: "w2", kind: "issue" }))).toEqual({ kind: "worker", id: "w2" });
  });
});

describe("canReceive", () => {
  const known = { areaKnown: (a: string) => a === "console" };

  it("is false for a closed record", () => {
    expect(canReceive(rec({ id: "w1", closedAt: 5 }), known)).toBe(false);
  });

  it("is false for a removed record", () => {
    expect(canReceive({ ...rec({ id: LEAD.id, kind: "lead", area: "console" }), removedAt: 5 } as AgentRecord, known)).toBe(false);
    expect(canReceive({ ...rec({ id: "w1" }), removedAt: 5 } as AgentRecord, known)).toBe(false);
  });

  it("is false for a lead whose area is not known", () => {
    expect(canReceive(rec({ id: leadId("gone"), kind: "lead", area: "gone" }), known)).toBe(false);
  });

  it("is true otherwise", () => {
    expect(canReceive(rec({ id: LEAD.id, kind: "lead", area: "console" }), known)).toBe(true);
    expect(canReceive(rec({ id: "w1", spawnedBy: LEAD.id }), known)).toBe(true);
    expect(canReceive(rec({ id: FLEET_MASTER_ID, kind: "fleet-master" }), known)).toBe(true);
    expect(canReceive(rec({ id: COORDINATOR_ID, kind: "coordinator" }), known)).toBe(true);
  });
});
