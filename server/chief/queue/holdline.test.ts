import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InputResult, InternalOpts } from "../../agents/composer.js";
import type { AgentRecord } from "../../agents/store.js";
import type { Surface } from "../../master/inbox.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import { backLineText, holdLineText, HoldLines } from "./holdline.js";
import { QueueStore, type NewItem } from "./store.js";
import type { QueueItem } from "./types.js";

let root: string;
let clock: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chief-holdline-"));
  clock = 9_000_000;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const W = "a1";
const ticket = (agentId: string): NewItem => ({
  kind: "question", agentId, createdBy: { agentId, kind: agentId === FLEET_MASTER_ID ? "fleet-master" : "worker" },
  repo: "app-shop", area: "app-shop", title: "How?", body: "b", blocking: true,
});
const record = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/r", worktree: "/w", branch: "b", baseBranch: "main",
  sessionId: null, hookToken: "t", status: "idle", createdAt: 1, ...o,
});
const OK: InputResult = { code: 200, body: { delivered: true } };
const MSG_ID_RE = /^[\w-]{8,64}$/;

type Push = { text: string; surface: Surface | null; opts: { msgId?: string; timeoutMs?: number }; resolve: () => void; reject: (e: Error) => void };

function setup(o: {
  records?: AgentRecord[];
  input?: () => Promise<InputResult>;
  push?: () => Promise<void>;
} = {}) {
  const store = new QueueStore(join(root, "queue"), { now: () => clock, log: () => {} });
  // The item lock depth, to see that the line goes out under the lock.
  let held = 0;
  const withItem = store.withItem.bind(store);
  store.withItem = (id, fn) => withItem(id, async () => { held++; try { return await fn(); } finally { held--; } });
  const records = new Map((o.records ?? [record(W), record(FLEET_MASTER_ID, { kind: "fleet-master" })]).map((r) => [r.id, r]));
  const inputs: { agentId: string; msgId: string; text: string; opts: InternalOpts | undefined; held: number }[] = [];
  const pushes: (Push & { held: number })[] = [];
  const logs: string[] = [];
  const lines = new HoldLines({
    store,
    agents: { load: async (id) => records.get(id) ?? null },
    composer: {
      inputInternal: async (agentId, m, opts) => {
        inputs.push({ agentId, ...m, opts, held });
        return o.input ? o.input() : OK;
      },
    },
    inbox: {
      pushConsole: (text, surface, opts = {}) => {
        const p = o.push ? o.push() : new Promise<void>((resolve, reject) => { pushes.push({ text, surface, opts, resolve, reject, held }); });
        if (o.push) pushes.push({ text, surface, opts, resolve: () => {}, reject: () => {}, held });
        return p;
      },
    },
    log: (s) => logs.push(s),
  });
  return { store, records, inputs, pushes, logs, lines };
}

async function patch(s: QueueStore, id: string, f: (it: QueueItem) => QueueItem): Promise<void> {
  await s.withItem(id, async () => { await s.write(f((await s.get(id))!)); });
}
const onHoldNow = (it: QueueItem): QueueItem => ({ ...it, status: "snoozed", backlog: { at: clock } });

describe("the agent line of a hold or a back", () => {
  it("the texts", () => {
    expect(holdLineText("q12345678")).toBe(
      "[queue q12345678] on hold: the user put this ticket on hold. Do not wait for it. Keep it open: the user answers it later. Go on with other work, or finish.",
    );
    expect(backLineText("q12345678")).toBe("[queue q12345678] back: the ticket is back in the Queue.");
  });

  it("hold: the exact line goes one time to a live worker, under the item lock, with no resume and a fresh msgId", async () => {
    const s = setup();
    const { id } = await s.store.add(ticket(W));
    await patch(s.store, id, onHoldNow);
    await s.lines.send(id, "hold");
    expect(s.inputs).toEqual([{ agentId: W, msgId: expect.stringMatching(MSG_ID_RE), text: holdLineText(id), opts: { noResume: true }, held: 1 }]);
    expect(s.pushes).toEqual([]);
    // A second hold of the same ticket gets its own msgId (the gate drops a msgId it saw).
    await s.lines.send(id, "hold");
    expect(s.inputs).toHaveLength(2);
    expect(s.inputs[1]!.msgId).not.toBe(s.inputs[0]!.msgId);
    expect(s.inputs[1]!.msgId).toMatch(MSG_ID_RE);
  });

  it("a lead gets the line too", async () => {
    const s = setup({ records: [record("lead-app", { kind: "lead" })] });
    const { id } = await s.store.add(ticket("lead-app"));
    await patch(s.store, id, onHoldNow);
    await s.lines.send(id, "hold");
    expect(s.inputs.map((i) => [i.agentId, i.text])).toEqual([["lead-app", holdLineText(id)]]);
  });

  it("back: the back line goes to the worker", async () => {
    const s = setup();
    const { id } = await s.store.add(ticket(W));
    await s.lines.send(id, "back");
    expect(s.inputs.map((i) => [i.agentId, i.text, i.opts])).toEqual([[W, backLineText(id), { noResume: true }]]);
  });

  it("a closed worker gets no line and no resume; a worker with no record gets none either; both are logged", async () => {
    const s = setup({ records: [record(W, { closedAt: clock - 1 })] });
    const a = (await s.store.add(ticket(W))).id;
    await patch(s.store, a, onHoldNow);
    await s.lines.send(a, "hold");
    const b = (await s.store.add(ticket("gone"))).id;
    await patch(s.store, b, onHoldNow);
    await s.lines.send(b, "hold");
    expect(s.inputs).toEqual([]);
    expect(s.logs).toHaveLength(2);
    expect(s.logs[0]).toContain(a);
    expect(s.logs[1]).toContain(b);
  });

  it("the fleet master gets the line through pushConsole (tab surface, a fresh msgId), not the composer", async () => {
    const s = setup();
    const { id } = await s.store.add(ticket(FLEET_MASTER_ID));
    await patch(s.store, id, onHoldNow);
    await s.lines.send(id, "hold");
    expect(s.inputs).toEqual([]);
    expect(s.pushes.map((p) => ({ text: p.text, surface: p.surface, held: p.held }))).toEqual([{ text: holdLineText(id), surface: "tab", held: 1 }]);
    expect(s.pushes[0]!.opts.msgId).toMatch(MSG_ID_RE);
    // The send does not wait for the master to take the line.
    await s.lines.send(id, "back");
    expect(s.pushes).toHaveLength(1); // still on hold: no back line
  });

  it("the master's back line; no master record: no push, logged", async () => {
    const s = setup();
    const { id } = await s.store.add(ticket(FLEET_MASTER_ID));
    await s.lines.send(id, "back");
    expect(s.pushes.map((p) => p.text)).toEqual([backLineText(id)]);
    s.records.delete(FLEET_MASTER_ID);
    await s.lines.send(id, "back");
    expect(s.pushes).toHaveLength(1);
    expect(s.logs.join("\n")).toContain(id);
  });

  it("a master push that is cancelled or times out is logged, never unhandled", async () => {
    const s = setup({ push: async () => { throw new Error("cancelled"); } });
    const { id } = await s.store.add(ticket(FLEET_MASTER_ID));
    await s.lines.send(id, "back");
    await new Promise((r) => setImmediate(r));
    expect(s.logs.join("\n")).toContain("cancelled");
  });

  it("no line when the ticket moved on before the line went out (an answer after the hold, a hold after the back)", async () => {
    const s = setup();
    const a = (await s.store.add(ticket(W))).id; // open: not on hold any more
    await s.lines.send(a, "hold");
    const b = (await s.store.add(ticket(W))).id;
    await patch(s.store, b, onHoldNow); // on hold again: not back
    await s.lines.send(b, "back");
    const c = (await s.store.add(ticket(W))).id;
    await patch(s.store, c, (it) => ({ ...it, status: "answered" }));
    await s.lines.send(c, "back");
    await s.lines.send("q00000000", "hold"); // no such ticket
    expect(s.inputs).toEqual([]);
  });

  it("a paste that fails or throws is logged; the send never rejects", async () => {
    let n = 0;
    const s = setup({ input: async () => { n++; if (n === 1) return { code: 409, body: { reason: "not-live" } }; throw new Error("pty gone"); } });
    const { id } = await s.store.add(ticket(W));
    await s.lines.send(id, "back");
    await expect(s.lines.send(id, "back")).resolves.toBeUndefined();
    expect(s.inputs).toHaveLength(2);
    expect(s.logs.join("\n")).toContain("not-live");
    expect(s.logs.join("\n")).toContain("pty gone");
  });
});
