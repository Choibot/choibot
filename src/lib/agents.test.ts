// src/lib/agents.test.ts
import { describe, it, expect, vi } from "vitest";

const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
async function run(r: Response) {
  vi.resetModules();
  vi.doMock("./chief", async () => ({ ...(await vi.importActual<typeof import("./chief")>("./chief")), chiefFetch: async () => r }));
  const m = await import("./agents");
  return m.mergeAgent("a1");
}

describe("mergeAgent refusal sentences", () => {
  it("403 pair-required (telegram) gives the pairing sentence", async () => {
    expect(await run(res(403, { error: "pair-required", userAuth: "telegram" })))
      .toEqual({ ok: false, message: "Merge needs a paired device — send /pair <label> in the Master topic" });
  });
  it("403 pair-required (log) gives the box sentence", async () => {
    expect(await run(res(403, { error: "pair-required", userAuth: "log" })))
      .toEqual({ ok: false, message: "Merge needs a paired device. On a paired device: Settings, Devices, “Add a device”. With no paired device: run `pnpm choibot brain pair <label>` on your server" });
  });
  it("503 gives the misconfigured text", async () => {
    expect(await run(res(503, { error: "chief-misconfigured" })))
      .toEqual({ ok: false, message: "Chief misconfigured — see `pnpm choibot doctor`" });
  });
  it("409 keeps today's message", async () => {
    expect(await run(res(409, {}))).toEqual({ ok: false, message: "agent still live — stop it first" });
  });
});

describe("setAgentModel", () => {
  const pick = async (answer: () => Promise<Response>) => {
    vi.resetModules();
    const asks: { url: string; init?: RequestInit }[] = [];
    vi.doMock("./chief", async () => ({
      ...(await vi.importActual<typeof import("./chief")>("./chief")),
      chiefFetch: async (url: string, init?: RequestInit) => { asks.push({ url, init }); return answer(); },
    }));
    const m = await import("./agents");
    return { why: await m.setAgentModel("a1", "haiku"), asks };
  };
  it("asks the server; a good answer is null", async () => {
    const { why, asks } = await pick(async () => res(200, { id: "a1", model: "haiku" }));
    expect(why).toBeNull();
    expect(asks[0].url).toBe("/api/agents/a1/model");
    expect(asks[0].init?.method).toBe("POST");
    expect(JSON.parse(String(asks[0].init?.body))).toEqual({ model: "haiku" });
  });
  it("a refusal is the server's line; a browser that is not paired gets the pairing sentence", async () => {
    expect((await pick(async () => res(409, { error: "The agent works now. Try again when it is idle." }))).why).toBe("The agent works now. Try again when it is idle.");
    expect((await pick(async () => res(403, { error: "pair-required", userAuth: "telegram" }))).why).toMatch(/^Changing the model needs a paired device/);
  });
  it("no line of the console (a crash, a server of before this route, no network): one plain sentence", async () => {
    const plain = "The model did not change. Try again.";
    expect((await pick(async () => res(500, { statusCode: 500, error: "Internal Server Error", message: "x" }))).why).toBe(plain);
    expect((await pick(async () => new Response("<html>", { status: 502 }))).why).toBe(plain);
    expect((await pick(async () => { throw new Error("offline"); })).why).toBe(plain);
  });
});

describe("the model tag of a row and a header", () => {
  it("uses the model of the last start, else the record's model, else none", async () => {
    const { agentModel } = await import("./agents");
    expect(agentModel({ runModel: "opus", model: "sonnet" })).toBe("opus");
    expect(agentModel({ model: "sonnet" })).toBe("sonnet");
    expect(agentModel({})).toBeUndefined();
  });
  it("rowModel: no tag for a Codex worker on the default of its sign-in; a pick keeps its name", async () => {
    const { rowModel } = await import("./agents");
    expect(rowModel({ runtime: "codex" })).toBeUndefined();
    expect(rowModel({ runtime: "codex", model: "gpt-6.2-astra" })).toBe("gpt-6.2-astra");
    expect(rowModel({ runModel: "opus" })).toBe("opus");
  });
  it("the row's tag is the model word only; the login is not the default one", async () => {
    const { modelWord, loginOf } = await import("./agents");
    expect(modelWord("opus")).toBe("Opus");
    expect(modelWord("claude-opus-5-5")).toBe("Opus");
    expect(modelWord("gpt-6.2-astra")).toBe("gpt-6.2-astra");
    expect(modelWord(undefined)).toBeUndefined();
    expect(loginOf("choibot")).toBe("choibot");
    expect(loginOf("default")).toBeUndefined();
    expect(loginOf("")).toBeUndefined();
    expect(loginOf(undefined)).toBeUndefined();
  });
  it("shows the model and the login; no tag when the console cannot know either", async () => {
    const { modelTag } = await import("./agents");
    expect(modelTag("opus", "choibot")).toEqual({ text: "Opus · choibot", title: "Model: opus · Claude account: choibot" });
    expect(modelTag("opus", "login-2")).toEqual({ text: "Opus · Account 2", title: "Model: opus · Claude account: Account 2" });
    expect(modelTag("claude-sonnet-5-5", "default")).toEqual({ text: "Sonnet", title: "Model: claude-sonnet-5-5" });
    expect(modelTag(undefined, "choibot")).toEqual({ text: "choibot", title: "Claude account: choibot" });
    expect(modelTag(undefined, "default")).toBeNull();
    expect(modelTag(undefined)).toBeNull();
  });
});
