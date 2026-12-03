import { describe, it, expect } from "vitest";
import { bgLive, bgWorks, bgHasSub, subsWork, bgWord, bgNext, bgOfEvent, CMD_MAX_MS, SUB_MAX_MS, type BgTask } from "./bgWork";

const T0 = 1_000_000;
const t = (kind: BgTask["kind"], id: string = kind, at = T0): BgTask => ({ id, kind, at });
const idle = (...bg: BgTask[]) => ({ status: "idle", bg });

describe("bgHasSub", () => {
  it("is true only for a live sub-agent entry (not a workflow or a command)", () => {
    expect(bgHasSub(idle(t("sub")), T0)).toBe(true);
    expect(bgHasSub(idle(t("flow")), T0)).toBe(false);
    expect(bgHasSub(idle(t("cmd")), T0)).toBe(false);
    expect(bgHasSub(idle(t("sub", "s", T0 - SUB_MAX_MS - 1)), T0)).toBe(false);
  });
});

describe("bgWord", () => {
  it("1 sub, 2 subs", () => {
    expect(bgWord(idle(t("sub")), T0)).toBe("1 sub-agent works");
    expect(bgWord(idle(t("sub", "a"), t("sub", "b")), T0)).toBe("2 sub-agents work");
  });
  it("a sub with a command gives the sub word", () => {
    expect(bgWord(idle(t("cmd"), t("sub")), T0)).toBe("1 sub-agent works");
  });
  it("workflows and commands", () => {
    expect(bgWord(idle(t("flow")), T0)).toBe("A workflow runs");
    expect(bgWord(idle(t("flow", "a"), t("flow", "b")), T0)).toBe("2 workflows run");
    expect(bgWord(idle(t("cmd")), T0)).toBe("A command runs");
    expect(bgWord(idle(t("cmd", "a"), t("cmd", "b")), T0)).toBe("2 commands run");
  });
  it("a command counts 60 minutes", () => {
    expect(bgWord(idle(t("cmd")), T0 + 59 * 60_000)).toBe("A command runs");
    expect(bgWord(idle(t("cmd")), T0 + 60 * 60_000)).toBeNull();
  });
  it("a sub counts 12 hours", () => {
    expect(bgWord(idle(t("sub")), T0 + SUB_MAX_MS - 1)).toBe("1 sub-agent works");
    expect(bgWord(idle(t("sub")), T0 + SUB_MAX_MS)).toBeNull();
  });
  it("null for running, done, and no bg", () => {
    expect(bgWord({ status: "running", bg: [t("sub")] }, T0)).toBeNull();
    expect(bgWord({ status: "done", bg: [t("sub")] }, T0)).toBeNull();
    expect(bgWord({ status: "idle" }, T0)).toBeNull();
    expect(bgWord(idle(), T0)).toBeNull();
  });
});

describe("bgLive, bgWorks, subsWork, bgNext", () => {
  it("keeps only the entries inside their limit", () => {
    const a = idle(t("cmd", "c"), t("sub", "s"));
    expect(bgLive(a, T0 + CMD_MAX_MS).map((x) => x.id)).toEqual(["s"]);
    expect(bgWorks(a, T0 + CMD_MAX_MS)).toBe(true);
    expect(bgWorks({ status: "running", bg: a.bg }, T0)).toBe(false);
  });
  it("subsWork counts a sub or a flow, not a command", () => {
    expect(subsWork(idle(t("cmd")), T0)).toBe(false);
    expect(subsWork(idle(t("flow")), T0)).toBe(true);
    expect(subsWork(idle(t("sub")), T0)).toBe(true);
  });
  it("bgNext is the earliest end of a live entry", () => {
    expect(bgNext(idle(t("sub"), t("cmd", "c", T0 + 5)), T0)).toBe(T0 + 5 + CMD_MAX_MS);
    expect(bgNext(idle(t("sub")), T0)).toBe(T0 + SUB_MAX_MS);
    expect(bgNext(idle(), T0)).toBeNull();
    expect(bgNext({ status: "running", bg: [t("sub")] }, T0)).toBeNull();
  });
});

describe("bgOfEvent", () => {
  const had: BgTask[] = [{ id: "a", kind: "sub", at: 1 }];
  it("takes the list of the event", () => {
    const bg: BgTask[] = [{ id: "b", kind: "cmd", at: 2 }];
    expect(bgOfEvent({ status: "idle", bg }, had)).toBe(bg);
  });
  it("clears the list when the agent ended, and keeps it otherwise", () => {
    expect(bgOfEvent({ status: "done" }, had)).toEqual([]);
    expect(bgOfEvent({ status: "error" }, had)).toEqual([]);
    expect(bgOfEvent({ status: "idle" }, had)).toBe(had);
    expect(bgOfEvent({}, undefined)).toBeUndefined();
  });
});
