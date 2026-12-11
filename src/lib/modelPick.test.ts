// src/lib/modelPick.test.ts — the model control of an agent: who has it, its texts, the place of its
// menu, and the word that the page shows while the server answers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "./agents";
import { COORDINATOR_ID } from "./coordinator";
import { FLEET_MASTER_ID } from "./queueRow";
import { codexModelList } from "../../server/agents/models";
import {
  canPickModel, menuPlace, modelHead, modelPicks, modelRows, panePick, pickName, shownModel,
  MODEL_NEXT_MESSAGE, MODEL_NEXT_START, MODEL_NOW, PICK_HOLD_MS, type PickAgent,
} from "./modelPick";

type Pane = Parameters<typeof panePick>[0];
const worker = (over: Partial<Pane> = {}): PickAgent => panePick({ id: "agent-1", status: "idle", worker: true, headless: false, record: {}, ...over });
const lead = (over: Partial<Pane> = {}): PickAgent => worker({ id: "lead-shop", worker: false, ...over });

describe("who has the model control", () => {
  const can = (a: PickAgent, word: string | undefined = "opus", paired = true) => canPickModel(a, word, paired);
  it("a worker, a lead and the fleet master have it in a paired browser", () => {
    expect(can(worker())).toBe(true);
    expect(can(worker({ record: { runtime: "claude" as AgentSession["runtime"] } }))).toBe(true);
    expect(can(lead())).toBe(true);
    expect(can(lead({ id: FLEET_MASTER_ID }))).toBe(true);
  });
  it("a stopped, a failed and a waiting agent have it too", () => {
    for (const a of [worker({ status: "done" }), worker({ status: "error" }), worker({ status: "done", record: { waitsLogin: { until: null } } })]) {
      expect(can(a)).toBe(true);
    }
  });
  it("a browser that is not paired has none", () => {
    expect(can(worker(), "opus", false)).toBe(false);
    expect(can(lead(), "opus", false)).toBe(false);
  });
  it("a Codex worker has it, with the names that its account lists as its rows; a change counts from its next message", () => {
    const cx = worker({ record: { runtime: "codex" as AgentSession["runtime"] } });
    expect(cx).toMatchObject({ fixed: false, codex: true });
    expect(worker().codex).toBeUndefined();
    expect(can(cx, "gpt-5.6-luna")).toBe(true);
    // The ids that the real account listed (2026-12-10), as the server sends them.
    const listed = codexModelList(["gpt-6-luna", "gpt-5.6-luna"]);
    const rows = modelRows("gpt-5.6-luna", true, listed);
    expect(rows.map((r) => r.id)).toEqual(["default", "gpt-6-luna", "gpt-5.6-luna"]);
    expect(rows.filter((r) => r.current).map((r) => r.id)).toEqual(["gpt-5.6-luna"]);
    expect(rows[0]).toEqual({ id: "default", label: "Default", current: false });
    expect(rows.slice(1).every((r) => r.label === r.id)).toBe(true);
    expect(modelRows("default", true, listed).filter((r) => r.current).map((r) => r.id)).toEqual(["default"]);
    // No list read yet: "default" only. The worker's own model is a row also when the list does
    // not have it (a typed id, or an id of an older list).
    expect(modelRows("default", true).map((r) => r.id)).toEqual(["default"]);
    expect(modelRows("gpt-6.2-sol", true, listed).map((r) => [r.id, r.current])).toEqual([
      ["default", false], ["gpt-6-luna", false], ["gpt-5.6-luna", false], ["gpt-6.2-sol", true],
    ]);
    expect(modelHead(worker({ status: "running", headless: true, record: { runtime: "codex" as AgentSession["runtime"] } }))).toBe(MODEL_NEXT_MESSAGE);
    expect(modelHead(worker({ status: "running", headless: true }))).toBe(MODEL_NOW);
    // A closed Codex worker and a runtime with no model list: none.
    expect(can(worker({ record: { runtime: "codex" as AgentSession["runtime"], closedAt: 5 } }), "gpt-6.2-sol")).toBe(false);
    expect(can(worker({ record: { runtime: "grok" as AgentSession["runtime"] } }))).toBe(false);
  });
  it("the Coordinator, a closed agent and a removed lead have none", () => {
    expect(can(lead({ id: COORDINATOR_ID }))).toBe(false);
    expect(can(worker({ record: { closedAt: 5 } }))).toBe(false);
    expect(can(lead({ status: "done", headless: true, record: { removedAt: 5 } }))).toBe(false);
  });
  it("no word that the console knows: no control", () => {
    expect(canPickModel(worker(), undefined, true)).toBe(false);
  });
});

describe("the head line of the menu", () => {
  it("the three texts", () => {
    expect([MODEL_NOW, MODEL_NEXT_MESSAGE, MODEL_NEXT_START]).toEqual(["Model", "Model from the next message", "Model from the next start"]);
  });
  it("stopped, failed, or waits for a login: from the next start", () => {
    expect(modelHead(worker({ status: "done" }))).toBe(MODEL_NEXT_START);
    expect(modelHead(worker({ status: "error", headless: true }))).toBe(MODEL_NEXT_START);
    expect(modelHead(worker({ record: { waitsLogin: { until: null } } }))).toBe(MODEL_NEXT_START);
    expect(modelHead(lead({ status: "running", record: { waitsLogin: { until: null } } }))).toBe(MODEL_NEXT_START);
    expect(modelHead(lead({ status: "done" }))).toBe(MODEL_NEXT_START);
  });
  it("a lead or the fleet master with a terminal, in a turn: from the next message", () => {
    expect(modelHead(lead({ status: "running" }))).toBe(MODEL_NEXT_MESSAGE);
    expect(modelHead(lead({ id: FLEET_MASTER_ID, status: "running" }))).toBe(MODEL_NEXT_MESSAGE);
  });
  it("no terminal: \"Model\", also in a turn", () => {
    expect(modelHead(lead({ status: "running", headless: true }))).toBe(MODEL_NOW);
    expect(modelHead(worker({ status: "running", headless: true }))).toBe(MODEL_NOW);
    // The host is not known yet: no claim about the next message.
    expect(modelHead(lead({ status: "running", headless: null }))).toBe(MODEL_NOW);
  });
  it("each idle agent, and a worker with a terminal in a turn: \"Model\"", () => {
    expect(modelHead(worker())).toBe(MODEL_NOW);
    expect(modelHead(lead())).toBe(MODEL_NOW);
    expect(modelHead(worker({ status: "running" }))).toBe(MODEL_NOW);
    // The status is not known yet (the first frame of a pane).
    expect(modelHead(worker({ status: "", headless: null }))).toBe(MODEL_NOW);
  });
});

describe("the rows and the names", () => {
  it("four rows; the model that the agent runs on has the check, a full model name too", () => {
    expect(modelRows("sonnet")).toEqual([
      { id: "fable", label: "Fable", current: false }, { id: "opus", label: "Opus", current: false },
      { id: "sonnet", label: "Sonnet", current: true }, { id: "haiku", label: "Haiku", current: false },
    ]);
    expect(modelRows("claude-opus-4-8").filter((r) => r.current).map((r) => r.id)).toEqual(["opus"]);
    expect(modelRows("other").some((r) => r.current)).toBe(false);
  });
  it("the word on the button, and its name", () => {
    expect(pickName("Order mails", "sonnet")).toBe("Model of Order mails: Sonnet");
    expect(pickName(undefined, "claude-opus-5-5")).toBe("Model of this agent: Opus");
    expect(shownModel("claude-opus")).toBe("Opus");
  });
});

describe("the place of the menu", () => {
  const size = { w: 204, h: 150 };
  it("above the button, right edges together", () => {
    expect(menuPlace({ right: 800, top: 650 }, size, 1000, 6)).toEqual({ left: 596, top: 494 });
  });
  it("it keeps 12 px from each edge of the window", () => {
    expect(menuPlace({ right: 995, top: 650 }, size, 1000, 6).left).toBe(784);
    expect(menuPlace({ right: 150, top: 650 }, size, 1000, 6).left).toBe(12);
    // A phone with its keyboard open: no room for the whole menu above the button.
    expect(menuPlace({ right: 300, top: 120 }, size, 390, 8).top).toBe(12);
  });
});

describe("the word while the server answers", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const flush = () => vi.advanceTimersByTimeAsync(0);
  function setup() {
    const asks: { id: string; model: string; answer: (why: string | null) => void }[] = [];
    const said: unknown[] = [];
    const picks = modelPicks((id, model) => new Promise((answer) => { asks.push({ id, model, answer }); }), (e) => { said.push(e); });
    let told = 0;
    const off = picks.subscribe(() => { told++; });
    return { asks, said, picks, told: () => told, off };
  }

  it("the new word is there at once; a good answer tells the page, and the hold ends", async () => {
    const t = setup();
    const done = t.picks.pick("a1", "haiku");
    expect(t.picks.word("a1")).toBe("haiku");
    expect(t.picks.word("a2")).toBeUndefined();
    expect(t.told()).toBe(1);
    expect(t.said).toEqual([]);
    t.asks[0].answer(null);
    expect(await done).toBeNull();
    expect(t.said).toEqual([{ type: "agent-model", agentId: "a1", model: "haiku" }]);
    // The lists take the word in the same moment: the hold covers a read that was on its way.
    expect(t.picks.word("a1")).toBe("haiku");
    await vi.advanceTimersByTimeAsync(PICK_HOLD_MS);
    expect(t.picks.word("a1")).toBeUndefined();
    expect(t.told()).toBe(2);
    t.off();
  });
  it("a refusal: the word goes back at once, and the line is the answer", async () => {
    const t = setup();
    const done = t.picks.pick("a1", "haiku");
    t.asks[0].answer("The agent works now. Try again when it is idle.");
    expect(await done).toBe("The agent works now. Try again when it is idle.");
    expect(t.picks.word("a1")).toBeUndefined();
    expect(t.said).toEqual([]);
  });
  it("two presses: the last one counts; the refusal of the first is not a line", async () => {
    const t = setup();
    const first = t.picks.pick("a1", "haiku");
    const second = t.picks.pick("a1", "fable");
    t.asks[0].answer("no");
    expect(await first).toBeNull();
    expect(t.picks.word("a1")).toBe("fable");
    t.asks[1].answer(null);
    expect(await second).toBeNull();
    expect(t.picks.word("a1")).toBe("fable");
    await flush();
  });
  it("a first press that goes through under a second one that is refused: the lists have the first word", async () => {
    const t = setup();
    const first = t.picks.pick("a1", "haiku");
    const second = t.picks.pick("a1", "fable");
    t.asks[0].answer(null);
    await first;
    expect(t.said).toEqual([{ type: "agent-model", agentId: "a1", model: "haiku" }]);
    expect(t.picks.word("a1")).toBe("fable");
    t.asks[1].answer("no");
    expect(await second).toBe("no");
    expect(t.picks.word("a1")).toBeUndefined();
  });
});
