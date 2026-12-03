import { BG_CAP, type BgTask } from "../../src/lib/bgWork.js";
import type { HookPayload } from "./runtimes/types.js";

const KIND: Record<string, BgTask["kind"]> = { subagent: "sub", workflow: "flow" };
// A notification that asks the user: the agent waits for the user, and the next Stop gives the
// list again. (idle_prompt and a Notification with no type, such as the headless host's
// synthetic one at the end of a turn with no Stop, do not change `bg`.)
const ASKS = new Set(["permission_prompt", "worker_permission_prompt", "elicitation_dialog", "agent_needs_input"]);

const same = (a: BgTask[] | undefined, b: BgTask[]) =>
  a !== undefined && a.length === b.length && a.every((t, i) => t.id === b[i]!.id && t.kind === b[i]!.kind && t.at === b[i]!.at);

// The new `bg` of a record after one hook, or undefined when it does not change. `rec` is the
// record as it is now in the record's chain. A lost or late hook is mended by the next Stop,
// which gives the whole list.
export function bgAfterHook(rec: { status: string; bg?: BgTask[] }, body: HookPayload, now: number): BgTask[] | undefined {
  const next = bgFor(rec, body, now);
  return next && !same(rec.bg, next) ? next : undefined;
}

function bgFor(rec: { status: string; bg?: BgTask[] }, body: HookPayload, now: number): BgTask[] | undefined {
  const had = rec.bg ?? [];
  switch (body.hook_event_name) {
    case "Stop": {
      const list = body.background_tasks;
      if (!Array.isArray(list)) return undefined;
      const out: BgTask[] = [];
      for (const e of list as unknown[]) {
        const x = (e ?? {}) as { id?: unknown; type?: unknown; status?: unknown };
        if (x.status !== "running" || typeof x.id !== "string" || !x.id || x.id.length > 64) continue;
        if (out.some((t) => t.id === x.id)) continue;
        out.push({ id: x.id, kind: KIND[String(x.type)] ?? "cmd", at: had.find((t) => t.id === x.id)?.at ?? now });
        if (out.length >= BG_CAP) break;
      }
      return out;
    }
    case "SubagentStart": {
      // In a running turn nothing is added: a sub-agent that the user cuts sends no Stop.
      const id = body.agent_id;
      if (rec.status !== "idle" || typeof id !== "string" || !id || id.length > 64) return undefined;
      if (typeof body.agent_type !== "string" || !body.agent_type) return undefined;
      if (had.some((t) => t.id === id) || had.length >= BG_CAP) return undefined;
      return [...had, { id, kind: "sub", at: now }];
    }
    case "SubagentStop": {
      const id = body.agent_id;
      return typeof id === "string" && had.some((t) => t.id === id) ? had.filter((t) => t.id !== id) : undefined;
    }
    case "SessionStart": return body.source !== "compact" ? [] : undefined;
    case "Notification": return ASKS.has(String(body.notification_type)) ? [] : undefined;
    default: return undefined;
  }
}
