// server/agents/models.ts — the pure part of the model list: the aliases of `claude --model`
// (https://code.claude.com/docs/en/model-config) and the console's setting. No import on purpose:
// browser code uses this file too.
export const AGENT_MODELS = ["fable", "opus", "sonnet", "haiku"] as const;
export type AgentModel = (typeof AGENT_MODELS)[number];

export const isAgentModel = (v: unknown): v is AgentModel =>
  typeof v === "string" && (AGENT_MODELS as readonly string[]).includes(v);

// The word of a model's full name ("claude-sonnet-5-5" → "sonnet", "claude-opus-5-5[1m]" → "opus"),
// as the program gives it in its stream. Null: a name with none of the words.
export const modelWord = (name: string): AgentModel | null =>
  AGENT_MODELS.find((m) => name.toLowerCase().split(/[^a-z0-9]+/).includes(m)) ?? null;

export const MODEL_REFUSAL = `model must be one of ${AGENT_MODELS.join(", ")}`;

// The console's setting for the model of an agent that has none of its own (owner's answer on
// 2026-11-26: "opus seems good, only fable if necessary for hard task. make it a setting
// also"). In .env; Settings > Model changes it at once (server/settings/model.ts).
export const MODEL_SETTING_KEY = "AGENT_MODEL";
export const DEFAULT_AGENT_MODEL: AgentModel = "opus";

// The setting's model, and the raw value when it is set but not an alias (the model is then the
// default, and the boot log says so).
export function settingModel(env: Record<string, string | undefined> = process.env): { model: AgentModel; wrong: string | null } {
  const raw = (env[MODEL_SETTING_KEY] ?? "").trim();
  if (isAgentModel(raw)) return { model: raw, wrong: null };
  return { model: DEFAULT_AGENT_MODEL, wrong: raw === "" ? null : raw };
}
