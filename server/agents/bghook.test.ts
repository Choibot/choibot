import { describe, it, expect } from "vitest";
import { bgAfterHook } from "./bghook.js";
import { BG_CAP, type BgTask } from "../../src/lib/bgWork.js";
import type { HookPayload } from "./runtimes/types.js";

type Rec = { status: string; bg?: BgTask[] };
const run = (rec: Rec, body: HookPayload, now = 1000) => bgAfterHook(rec, body, now);
const task = (id: string, type = "subagent", status = "running") => ({ id, type, status });
const stop = (...list: unknown[]): HookPayload => ({ hook_event_name: "Stop", background_tasks: list });

describe("bgAfterHook: the captured order", () => {
  it("follows a turn with a sub-agent and a shell command", () => {
    let rec: Rec = { status: "idle" };
    const apply = (body: HookPayload, now: number, status?: string) => {
      if (status) rec = { ...rec, status };
      const next = bgAfterHook(rec, body, now);
      if (next) rec = { ...rec, bg: next };
      return next;
    };
    expect(apply({ hook_event_name: "SessionStart", source: "startup" }, 1)).toEqual([]);
    apply({ hook_event_name: "UserPromptSubmit" }, 2, "running");
    expect(apply({ hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "general-purpose" }, 3)).toBeUndefined();
    expect(apply(stop(task("a1"), task("c1", "shell")), 10, "idle")).toEqual([
      { id: "a1", kind: "sub", at: 10 }, { id: "c1", kind: "cmd", at: 10 },
    ]);
    expect(apply({ hook_event_name: "SubagentStop", agent_id: "a1" }, 20)).toEqual([{ id: "c1", kind: "cmd", at: 10 }]);
    apply({ hook_event_name: "UserPromptSubmit" }, 21, "running");
    expect(apply(stop(task("c1", "shell")), 30, "idle")).toBeUndefined(); // c1 keeps its `at`: same list
    expect(rec.bg).toEqual([{ id: "c1", kind: "cmd", at: 10 }]);
    apply({ hook_event_name: "UserPromptSubmit" }, 31, "running");
    expect(apply(stop(), 40, "idle")).toEqual([]);
  });
});

describe("bgAfterHook: Stop", () => {
  it("maps types: subagent, workflow, other", () => {
    expect(run({ status: "running" }, stop(task("a"), task("w", "workflow"), task("s", "shell"), task("m", "monitor")))!.map((t) => t.kind))
      .toEqual(["sub", "flow", "cmd", "cmd"]);
  });
  it("keeps only running entries", () => {
    expect(run({ status: "running" }, stop(task("a", "subagent", "completed"), task("b")))!.map((t) => t.id)).toEqual(["b"]);
  });
  it("no array: no change", () => {
    expect(run({ status: "running", bg: [{ id: "a", kind: "sub", at: 1 }] }, { hook_event_name: "Stop" })).toBeUndefined();
    expect(run({ status: "running" }, { hook_event_name: "Stop", background_tasks: "x" } as HookPayload)).toBeUndefined();
  });
  it("a first Stop with an empty list sets [] on a record with no bg", () => {
    expect(run({ status: "running" }, stop())).toEqual([]);
  });
  it("drops junk: no id, long id, non-object, repeated id", () => {
    const list = [{ type: "subagent", status: "running" }, task("x".repeat(200)), null, 5, task("ok"), task("ok")];
    expect(run({ status: "idle" }, stop(...list))).toEqual([{ id: "ok", kind: "sub", at: 1000 }]);
  });
  it("cuts the list at the cap", () => {
    const list = Array.from({ length: 80 }, (_, i) => task(`id${i}`));
    expect(run({ status: "idle" }, stop(...list))).toHaveLength(BG_CAP);
  });
  it("a Stop that gives an entry that is gone from the list removes it (the truth wins)", () => {
    expect(run({ status: "idle", bg: [{ id: "a", kind: "sub", at: 1 }] }, stop())).toEqual([]);
  });
});

describe("bgAfterHook: SubagentStart and SubagentStop", () => {
  const start = (id: unknown, type: unknown = "general-purpose"): HookPayload => ({ hook_event_name: "SubagentStart", agent_id: id as string, agent_type: type as string });
  it("adds in idle; nothing in running", () => {
    expect(run({ status: "idle", bg: [] }, start("a"))).toEqual([{ id: "a", kind: "sub", at: 1000 }]);
    expect(run({ status: "running", bg: [] }, start("a"))).toBeUndefined();
    expect(run({ status: "done" }, start("a"))).toBeUndefined();
  });
  it("needs an id and a type; no repeat; cap", () => {
    expect(run({ status: "idle" }, start(undefined))).toBeUndefined();
    expect(run({ status: "idle" }, start("a", ""))).toBeUndefined();
    expect(run({ status: "idle" }, start("a", null))).toBeUndefined();
    expect(run({ status: "idle" }, start("x".repeat(65)))).toBeUndefined();
    expect(run({ status: "idle", bg: [{ id: "a", kind: "sub", at: 1 }] }, start("a"))).toBeUndefined();
    const full = Array.from({ length: BG_CAP }, (_, i) => ({ id: `i${i}`, kind: "sub" as const, at: 1 }));
    expect(run({ status: "idle", bg: full }, start("new"))).toBeUndefined();
  });
  it("SubagentStop removes the entry; no entry: no change; SubagentStop before Stop is harmless", () => {
    const bg: BgTask[] = [{ id: "a", kind: "sub", at: 1 }, { id: "c", kind: "cmd", at: 1 }];
    expect(run({ status: "idle", bg }, { hook_event_name: "SubagentStop", agent_id: "a" })).toEqual([bg[1]]);
    expect(run({ status: "idle", bg }, { hook_event_name: "SubagentStop", agent_id: "zz" })).toBeUndefined();
    expect(run({ status: "running" }, { hook_event_name: "SubagentStop", agent_id: "a" })).toBeUndefined();
  });
});

describe("bgAfterHook: SessionStart, Notification, others", () => {
  const bg: BgTask[] = [{ id: "a", kind: "sub", at: 1 }];
  it("SessionStart clears, except compact", () => {
    expect(run({ status: "idle", bg }, { hook_event_name: "SessionStart", source: "resume" })).toEqual([]);
    expect(run({ status: "idle", bg }, { hook_event_name: "SessionStart", source: "clear" })).toEqual([]);
    expect(run({ status: "idle", bg }, { hook_event_name: "SessionStart", source: "compact" })).toBeUndefined();
    expect(run({ status: "idle", bg: [] }, { hook_event_name: "SessionStart", source: "startup" })).toBeUndefined();
  });
  it("a Notification that asks the user clears", () => {
    for (const t of ["permission_prompt", "worker_permission_prompt", "elicitation_dialog", "agent_needs_input"]) {
      expect(run({ status: "idle", bg }, { hook_event_name: "Notification", notification_type: t })).toEqual([]);
    }
  });
  it("idle_prompt and a Notification with no type (the headless synthetic one) change nothing", () => {
    expect(run({ status: "idle", bg }, { hook_event_name: "Notification", notification_type: "idle_prompt" })).toBeUndefined();
    expect(run({ status: "idle", bg }, { hook_event_name: "Notification" })).toBeUndefined();
  });
  it("the other events change nothing", () => {
    expect(run({ status: "idle", bg }, { hook_event_name: "UserPromptSubmit" })).toBeUndefined();
    expect(run({ status: "idle", bg }, {})).toBeUndefined();
  });
});
