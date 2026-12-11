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

// The models of a Codex worker (`codex exec -m <id>`). "default": no -m, the tool's own default.
// The ids of the menu are per account: the ones that its plan lists (models_cache.json of its
// Codex folder, read by the turn runner's status mode; codexModelList). A fixed list does not
// fit: the real run of 2026-12-10 refused 5 of the 6 ids of the vendor's model page.
// A typed id of the same form is taken too (isCodexModel): the tool refuses a model that it does
// not know, at the turn.
export const CODEX_DEFAULT_MODEL = "default";
// As the runner's MODEL_RE (turn-runner.cjs).
const CODEX_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const isCodexModel = (v: unknown): v is string => typeof v === "string" && CODEX_MODEL_RE.test(v);
const CODEX_MODELS_MAX = 32;
// The menu of a Codex worker: "default" first, then each id of the list once.
export function codexModelList(ids: unknown): string[] {
  const list = [CODEX_DEFAULT_MODEL];
  if (!Array.isArray(ids)) return list;
  for (const id of ids) {
    if (list.length > CODEX_MODELS_MAX) break;
    if (isCodexModel(id) && !list.includes(id)) list.push(id);
  }
  return list;
}
export const CODEX_MODEL_REFUSAL = "model must be a Codex model name (letters, digits, '.', '_', ':' or '-')";
