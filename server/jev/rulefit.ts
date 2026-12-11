// server/jev/rulefit.ts — check A of the TypeSafe checks (w194): before a worker's choice or question
// ticket wakes the Coordinator and the worker's lead with a `queue <id> <kind> <repo>` line, jev is asked
// whether an active rule settles the ticket. The lines exist so that a reader can recommend an answer
// from a confirmed rule; a sure "no rule settles it" (p < RULE_FIT_DROP_BELOW) drops both lines. A not
// sure answer, and every failure, keeps them (the owner's pick: a ticket that a rule settles can lose its
// recommendation; a wake is never lost to a failure).
// Sent to TypeSafe (masked, jev.ts): the ticket's kind, title, body and options, and the active rules
// whose scope fits it. No call, and no line, when no active rule fits.
import { isPersistentAgentId } from "../chief/kinds.js";
import type { Rule } from "../chief/brain/store.js";
import type { QueueItem } from "../chief/queue/types.js";
import { masterMayAnswer, ruleCanMatch } from "../master/quiet.js";
import { jevBatch, NOT_SURE_LOW, type JevRunner } from "./jev.js";

export const RULE_FIT_DROP_BELOW = NOT_SURE_LOW;
export const RULES_MAX = 150;
// The wording of the w193 brainstorm (68 made-up tickets: 0 wrong sure answers).
export const RULE_FIT_QUESTION = "Does one rule in `rules` settle `ticket`: does it say which option to pick or what to answer?"
  + " Answer no when a rule only shares words with the ticket but does not settle its question.";

export type RuleFitDeps = {
  queue: { get(id: string): Promise<QueueItem | null> };
  rules: { active(): Promise<Rule[]> };
  // The switch is on and jev can run (jev.ts jevReady), read at each item.
  ready: () => boolean;
  run?: JevRunner;
  timeoutMs?: number;
  now?: () => number;
  log?: (s: string) => void;
  // One wake-up found not needed (the Usage page counts them: tokens/checks.ts).
  count?: () => void;
};

// The EventQueue's ruleCheck: true = the item's lines go (as before the checks); false = jev is sure no
// active rule settles it, or none fits it at all.
export function jevRuleFit(d: RuleFitDeps): (itemId: string) => Promise<boolean> {
  const log = d.log ?? ((s: string) => console.warn(s));
  const now = d.now ?? Date.now;
  return async (itemId) => {
    if (!d.ready()) return true;
    try {
      const item = await d.queue.get(itemId);
      // A lead's or a master's own item gets no line anyway (events.ts, quiet.ts): no call.
      if (!item || !masterMayAnswer(item.kind) || isPersistentAgentId(item.agentId)) return true;
      const rules = (await d.rules.active()).filter((r) => ruleCanMatch(r, item)).slice(0, RULES_MAX);
      if (rules.length === 0) {
        log(`[jev] rule check ${itemId}: no active rule fits: no line`);
        d.count?.();
        return false;
      }
      const options = Object.fromEntries((item.choice?.options ?? []).map((o) => [o.key, o.detail ? `${o.label} — ${o.detail}` : o.label]));
      const state = {
        rules: Object.fromEntries(rules.map((r) => [r.id, r.text])),
        ticket: { kind: item.kind, title: item.title, body: item.body, ...(Object.keys(options).length ? { options } : {}) },
      };
      const t0 = now();
      const a = await jevBatch(state, { fit: { type: "noul", instructions: RULE_FIT_QUESTION } }, { run: d.run, timeoutMs: d.timeoutMs });
      const ms = now() - t0;
      const p = a?.fit?.noul;
      if (p === undefined) {
        log(`[jev] rule check ${itemId}: no answer (${ms} ms): the line goes`);
        return true;
      }
      const pass = p >= RULE_FIT_DROP_BELOW;
      log(`[jev] rule check ${itemId}: p=${p.toFixed(2)} ${pass ? "the line goes" : "no line"} (${rules.length} rules, ${ms} ms)`);
      if (!pass) d.count?.();
      return pass;
    } catch (e) {
      log(`[jev] rule check ${itemId} failed (the line goes): ${e instanceof Error ? e.message : String(e)}`);
      return true;
    }
  };
}
