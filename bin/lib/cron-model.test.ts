// bin/lib/cron-model.test.ts — the runner's default model (cron-model.mjs) is the console's
// (server/agents/models.ts settingModel): the same setting gives the same model.
import { describe, expect, it } from "vitest";
import { AGENT_MODELS, settingModel } from "../../server/agents/models.js";
import { CRON_MODELS, runModel, settingModelOf } from "./cron-model.mjs";

describe("the runner's default model is the console's", () => {
  it("the runner knows the same models as the console", () => {
    expect([...CRON_MODELS]).toEqual([...AGENT_MODELS]);
  });
  it.each([{}, { AGENT_MODEL: "" }, { AGENT_MODEL: "haiku" }, { AGENT_MODEL: " sonnet " }, { AGENT_MODEL: "gpt" }, { AGENT_MODEL: "Opus" }, { AGENT_MODEL: "fable" }])(
    "the setting %j gives the same model",
    (env) => expect(settingModelOf(env)).toBe(settingModel(env).model),
  );
});

describe("runModel", () => {
  it("the task's own model, else the setting", () => {
    expect(runModel({ model: "claude-sonnet-4-5" }, { AGENT_MODEL: "haiku" })).toBe("claude-sonnet-4-5");
    expect(runModel({ model: null }, { AGENT_MODEL: "haiku" })).toBe("haiku");
    expect(runModel({}, {})).toBe("opus");
    expect(runModel({ model: "" }, { AGENT_MODEL: "sonnet" })).toBe("sonnet");
  });
});
