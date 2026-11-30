// bin/lib/cron-model.mjs — the model of a Recurring task that names none: the console's setting
// (Settings → Model, AGENT_MODEL), as server/agents/models.ts settingModel() reads it. Plain JS:
// the cron runner starts with a bare node and cannot import the server's TS.
//
// The unit's EnvironmentFile is the console's .env, the file the setting is written to, and the
// runner reads it at each start. cron-model.test.ts proves parity with the server.

/** AGENT_MODELS of models.ts. */
export const CRON_MODELS = ["fable", "opus", "sonnet", "haiku"];

/** Port of settingModel(): the setting when it is an alias, else the default (opus). */
export function settingModelOf(env) {
  const raw = (env.AGENT_MODEL ?? "").trim();
  return CRON_MODELS.includes(raw) ? raw : "opus";
}

/** The --model of a run: the task's own model, else the setting. */
export function runModel(spec, env) {
  return typeof spec.model === "string" && spec.model !== "" ? spec.model : settingModelOf(env);
}
