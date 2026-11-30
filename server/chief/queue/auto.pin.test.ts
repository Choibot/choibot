// A pin ticket (server/pages) is never auto-answered: the kind check refuses it on its own, even
// if the user-only check (check 9, mocked away here) and every other check would pass.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import type { Caller } from "../auth.js";
import { harness, patch, raw, reset } from "./actions.fixture.js";
import { AuditLog, AutoAnswer, PIN_NEVER_AUTO } from "./auto.js";
import type { AuthMode } from "./eligibility.js";
import type { NewItem } from "./store.js";

vi.mock("./actions.js", async (orig) => ({ ...(await orig<typeof import("./actions.js")>()), userAnswersOnly: vi.fn(async () => false) }));

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "chief-auto-pin-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const NOW = 50_000_000;
const MASTER: Caller = { level: "master", agentHeaders: true, agentId: FLEET_MASTER_ID, kind: "fleet-master" };
const worker: AgentRecord = { id: "a1", label: "a1", repo: "/r", worktree: "/w", branch: "b", baseBranch: "main",
  sessionId: null, hookToken: "t", status: "idle", createdAt: 1 };
const pinQ: NewItem = { agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app-shop", area: "app-shop",
  title: "Keep Shop numbers?", body: "b", blocking: true, kind: "question", pin: { widget: "sales" } };

describe("a pin ticket is never auto-answered", () => {
  it.each(["weak", "hardened"] as const)("firstFailure refuses it in %s mode, with a matching rule and a recommend", async (mode: AuthMode) => {
    const h = harness(root, () => NOW);
    const audit = new AuditLog(join(root, "audit", "auto.jsonl"));
    const auto = new AutoAnswer({
      store: h.store, rules: h.rules, agents: { load: async (id) => (id === "a1" ? worker : null) }, audit, deliverer: h.kicker,
      mode: () => mode, threshold: 0.5, undoMs: 600_000, onAuto: () => {}, now: () => NOW, log: h.log,
    });
    const { rule } = await h.rules.add({ text: "keep sales pages", state: "active", kind: "decision", source: { origin: "panel" },
      scope: { area: "app-shop", repo: "app-shop", audience: "all" } });
    await h.rules.confirm(rule.id, { via: "telegram" });
    for (const withRec of [false, true]) {
      const { id } = await h.store.add({ ...pinQ, title: `t${withRec}` });
      // A hand-written recommend that the answer follows (an empty text; parseRecommend never stores one).
      if (withRec) await patch(h, id, (it) => ({ ...it, recommend: { value: "", why: "w", ruleIds: [rule.id], by: FLEET_MASTER_ID, at: NOW } }));
      const before = raw(h, id);
      reset(h);
      const r = await auto.apply(id, { value: "pin", auto: true, ruleIds: [rule.id], confidence: 0.99 }, MASTER);
      expect(r).toMatchObject({ code: 200, downgraded: PIN_NEVER_AUTO });
      expect(raw(h, id)).toBe(before);
      expect(h.kicks).toEqual([]);
    }
  });
});
