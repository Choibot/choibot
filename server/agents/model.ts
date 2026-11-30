// server/agents/model.ts — the model a Claude agent may be told to start on (owner's order of
// 2026-11-26, "cut the token use"; owner's rule r_vu7nl: agents pick per task). The aliases of
// `claude --model` (https://code.claude.com/docs/en/model-config). An agent with no model of its
// own starts on the console's setting (startModel below). The console never writes a login's own
// settings: the --model flag of each start is the console's only means.
import { isPersistentKind } from "./store.js";
import { type AgentModel, settingModel } from "./models.js";

// The pure parts live in models.ts (no import, browser code uses it); re-exported here.
export { AGENT_MODELS, DEFAULT_AGENT_MODEL, isAgentModel, MODEL_REFUSAL, MODEL_SETTING_KEY, settingModel } from "./models.js";
export type { AgentModel } from "./models.js";

// The --model of a Claude agent's start: its own model (from its spawn), else the setting. A lead
// or the fleet master that resumes its session keeps the model the session was saved on (no
// flag; the owner changes it); its fresh start takes the setting. The Coordinator has its own
// fixed model (recovery.ts masterPreset), which this never replaces.
export function startModel(
  rec: { kind?: string; model?: AgentModel }, o: { fresh: boolean },
  env: Record<string, string | undefined> = process.env,
): AgentModel | undefined {
  if (rec.model) return rec.model;
  if (rec.kind === "coordinator") return undefined;
  if (isPersistentKind(rec.kind) && !o.fresh) return undefined;
  return settingModel(env).model;
}
