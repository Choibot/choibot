// server/jev/rulefit.test.ts — check A of the TypeSafe checks: the rule check before the queue line
// of a choice or a question wakes the Coordinator and the lead. A fake jev only (made-up tickets and
// rules). The EventQueue part pins that a pending check holds only its own item's lines.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import type { Rule } from "../chief/brain/store.js";
import type { QueueItem } from "../chief/queue/types.js";
import { EventHub } from "../events.js";
import { EventQueue } from "../master/events.js";
import type { JevRunner } from "./jev.js";
import { jevRuleFit, RULE_FIT_QUESTION, RULES_MAX } from "./rulefit.js";

const A = "1a2b3c4d-0000-0000-0000-000000000001";
const W = "9c0d1e2f-0000-0000-0000-000000000003"; // a worker of lead-app-shop
const flush = () => new Promise((r) => setImmediate(r));

const rule = (o: Partial<Rule> = {}): Rule => ({
  id: "r_1", text: "Pick the plan with the lower monthly cost.", scope: { area: "*" }, kind: "preference", source: { origin: "panel" },
  state: "active", confidence: 0.9, hits: 0, strikes: 0, createdAt: 1, ...o,
} as Rule);
const item = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q00000001", kind: "choice", agentId: A, createdBy: { agentId: A, kind: "worker" }, repo: "app-shop", area: "app-shop",
  title: "Which plan for the demo shop?", body: "Plan A costs 10 a month, plan B costs 25 a month.", createdAt: 1, updatedAt: 1,
  status: "open", blocking: true, history: [], answerSeq: 0,
  choice: { options: [{ key: "A", label: "Plan A", detail: "10 a month" }, { key: "B", label: "Plan B" }] }, ...o,
});

function fit(o: { items?: QueueItem[]; rules?: Rule[]; ready?: boolean; run?: JevRunner } = {}) {
  const logs: string[] = [];
  const sent: unknown[] = [];
  const items = new Map((o.items ?? [item()]).map((i) => [i.id, i]));
  const run: JevRunner = o.run ?? (async () => { throw new Error("no answer set"); });
  const spy: JevRunner = async (args, ms) => { sent.push(JSON.parse(readFileSync(args[1]!, "utf8"))); return run(args, ms); };
  let t = 0;
  const check = jevRuleFit({
    queue: { get: async (id) => items.get(id) ?? null },
    rules: { active: async () => (o.rules ?? [rule()]).filter((r) => r.state === "active") },
    ready: () => o.ready ?? true, run: spy, now: () => (t += 50), log: (s) => logs.push(s),
  });
  return { check, logs, sent };
}
const answer = (noul: number): JevRunner => async () => JSON.stringify({ answers: { fit: { noul } } });

describe("jevRuleFit", () => {
  it("with the switch off or jev not ready: the line goes, and no call", async () => {
    const f = fit({ ready: false, run: answer(0.01) });
    expect(await f.check("q00000001")).toBe(true);
    expect(f.sent).toHaveLength(0);
  });
  it("sends the ticket's kind, title, body and options and the fitting active rules, with the brainstorm's question", async () => {
    const rules = [rule(), rule({ id: "r_2", text: "Never deploy on a Friday.", scope: { area: "indexer" } }), rule({ id: "r_3", state: "candidate" } as Partial<Rule>)];
    const f = fit({ rules, run: answer(0.93) });
    expect(await f.check("q00000001")).toBe(true);
    expect(f.sent).toEqual([{
      state: {
        rules: { r_1: "Pick the plan with the lower monthly cost." },
        ticket: { kind: "choice", title: "Which plan for the demo shop?", body: "Plan A costs 10 a month, plan B costs 25 a month.", options: { A: "Plan A — 10 a month", B: "Plan B" } },
      },
      questions: { fit: { type: "noul", instructions: RULE_FIT_QUESTION } },
    }]);
    expect(f.logs).toEqual(["[jev] rule check q00000001: p=0.93 the line goes (1 rules, 50 ms)"]);
  });
  it("drops the line only on a sure no (p < 0.2); not sure and yes keep it", async () => {
    expect(await fit({ run: answer(0.19) }).check("q00000001")).toBe(false);
    expect(await fit({ run: answer(0.2) }).check("q00000001")).toBe(true);
    expect(await fit({ run: answer(0.55) }).check("q00000001")).toBe(true);
    expect(await fit({ run: answer(0.99) }).check("q00000001")).toBe(true);
  });
  it("fails open: an error, the time limit, bad JSON or no answer keep the line", async () => {
    const boom: JevRunner = async () => { throw new Error("timeout"); };
    expect(await fit({ run: boom }).check("q00000001")).toBe(true);
    expect(await fit({ run: async () => "nope" }).check("q00000001")).toBe(true);
    expect(await fit({ run: async () => JSON.stringify({ answers: {} }) }).check("q00000001")).toBe(true);
    const broken = jevRuleFit({ queue: { get: async () => { throw new Error("disk"); } }, rules: { active: async () => [] }, ready: () => true, log: () => {} });
    expect(await broken("q00000001")).toBe(true);
  });
  it("counts each wake-up it finds not needed, one per ticket (the Usage page)", async () => {
    let n = 0;
    const mkCheck = (rules: Rule[], run: JevRunner) => jevRuleFit({
      queue: { get: async () => item() }, rules: { active: async () => rules }, ready: () => true,
      run, log: () => {}, count: () => { n++; },
    });
    await mkCheck([rule()], answer(0.1))("q00000001");
    await mkCheck([rule({ scope: { area: "indexer" } })], answer(0.99))("q00000001");
    await mkCheck([rule()], answer(0.5))("q00000001");
    await mkCheck([rule()], async () => { throw new Error("timeout"); })("q00000001");
    expect(n).toBe(2);
  });
  it("no active rule fits the ticket: no line, and no call", async () => {
    const f = fit({ rules: [rule({ scope: { area: "indexer" } })], run: answer(0.99) });
    expect(await f.check("q00000001")).toBe(false);
    expect(f.sent).toHaveLength(0);
    expect(f.logs).toEqual(["[jev] rule check q00000001: no active rule fits: no line"]);
  });
  it("a pr, a preview, a lead's own item or a gone item: the line goes, no call", async () => {
    const items = [item({ id: "q0000000p", kind: "pr", choice: undefined }), item({ id: "q0000000l", agentId: "lead-app-shop" })];
    const f = fit({ items, run: answer(0.01) });
    expect(await f.check("q0000000p")).toBe(true);
    expect(await f.check("q0000000l")).toBe(true);
    expect(await f.check("q0000000x")).toBe(true);
    expect(f.sent).toHaveLength(0);
  });
  it("sends at most RULES_MAX rules", async () => {
    const rules = Array.from({ length: RULES_MAX + 5 }, (_, i) => rule({ id: `r_${i}` }));
    const f = fit({ rules, run: answer(0.5) });
    await f.check("q00000001");
    expect(Object.keys((f.sent[0] as { state: { rules: object } }).state.rules)).toHaveLength(RULES_MAX);
  });
});

// The fleet EventQueue with a rule check (index.ts) and the lead copy (leads).
function events(check: (id: string) => Promise<boolean>, o: { quiet?: boolean } = {}) {
  const hub = new EventHub();
  const recs: Record<string, Partial<AgentRecord>> = {
    [A]: { id: A, repo: "/ws/app-shop" },
    [W]: { id: W, repo: "/ws/app-shop", spawnedBy: "lead-app-shop" },
    "lead-app-shop": { id: "lead-app-shop", kind: "lead", area: "app-shop", repo: "" },
  };
  const agents = { load: async (id: string) => (recs[id] as AgentRecord) ?? null };
  const issues = { list: async () => [] };
  const acted = { recent: () => false };
  const lead = new EventQueue({ hub, agents, issues, acted, accept: async (r) => r.spawnedBy === "lead-app-shop" });
  const q = new EventQueue({
    hub, agents, issues, acted, log: () => {},
    accept: async (r) => r.spawnedBy !== "lead-app-shop",
    leads: { get: (id) => (id === "lead-app-shop" ? lead : undefined) },
    ruleCheck: check,
    ...(o.quiet ? { quiet: { userPresent: () => false, queueEcho: async () => true } } : {}),
  });
  return { q, lead };
}
function gate() {
  const waits = new Map<string, (v: boolean) => void>();
  const calls: string[] = [];
  const check = (id: string) => { calls.push(id); return new Promise<boolean>((r) => waits.set(id, r)); };
  return { check, calls, release: (id: string, v: boolean) => waits.get(id)!(v) };
}

describe("EventQueue with the rule check: a pending check holds only its own item's lines", () => {
  for (const quiet of [false, true]) {
    it(`other events and other queue lines go in at once${quiet ? " (with the quiet policy)" : ""}`, async () => {
      const g = gate();
      const { q, lead } = events(g.check, { quiet });
      const held = q.addQueue("q0000000c", "choice", "app-shop", W);     // its check hangs
      q.add({ agentId: A, repo: "app-shop", kind: "errored" });
      await q.addQueue("q0000000p", "pr", "app-shop", W);                  // no check for a pr
      expect(g.calls).toEqual(["q0000000c"]);
      const other = q.addQueue("q0000000q", "question", "app-shop", A);   // a second check
      g.release("q0000000q", true);
      await other;
      const d = q.digest()!;
      expect(d).toContain("errored");
      expect(d).toContain(quiet ? "q0000000q" : "queue q0000000p pr app-shop");
      expect(d).toContain("queue q0000000q question app-shop");
      expect(d).not.toContain("q0000000c");
      expect(lead.digest()).toBe("[events] queue q0000000p pr app-shop");
      // The check says yes: its line and the lead's copy come now, after the others.
      g.release("q0000000c", true);
      await held;
      expect(q.digest()).toContain("queue q0000000c choice app-shop");
      expect(lead.digest()).toBe("[events] queue q0000000p pr app-shop · queue q0000000c choice app-shop");
    });
  }
  it("a sure no drops the line and the lead's copy; a rejected check passes both", async () => {
    const g = gate();
    const { q, lead } = events(g.check);
    const dropped = q.addQueue("q0000000c", "choice", "app-shop", W);
    g.release("q0000000c", false);
    await dropped;
    expect(q.digest()).toBeNull();
    expect(lead.digest()).toBeNull();
    const r = events(async () => { throw new Error("x"); });
    await r.q.addQueue("q0000000c", "choice", "app-shop", W);
    expect(r.q.digest()).toBe("[events] queue q0000000c choice app-shop");
    expect(r.lead.digest()).toBe("[events] queue q0000000c choice app-shop");
  });
  it("a pr, preview or doc item never waits for the check", async () => {
    const g = gate();
    const { q } = events(g.check);
    await q.addQueue("q0000000p", "pr", "app-shop", A);
    await q.addQueue("q0000000v", "preview", "app-shop", A);
    await q.addQueue("q0000000o", "doc", "app-shop", A);
    expect(g.calls).toEqual([]);
    expect(q.digest()).toBe("[events] queue q0000000p pr app-shop · queue q0000000v preview app-shop · queue q0000000o doc app-shop");
    await flush();
  });
});
