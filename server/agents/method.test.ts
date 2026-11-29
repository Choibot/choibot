// server/agents/method.test.ts — the build method: the switch and the two prompt texts.
import { describe, expect, it } from "vitest";
import { names } from "../names.mjs";
import { BUILD_METHOD_LEAD, FIRST_TASK_DIRECT, SPEC_FIRST_KEY, buildMethodWorker, specFirst } from "./method.js";

const words = (s: string): number => s.split(/\s+/).filter(Boolean).length;
const SKILLS = ["superpowers:brainstorming", "superpowers:writing-plans", "superpowers:subagent-driven-development"];

describe("specFirst", () => {
  it("is on unless the key is \"0\"", () => {
    expect(SPEC_FIRST_KEY).toBe("AGENT_SPEC_FIRST");
    expect(specFirst({})).toBe(true);
    expect(specFirst({ AGENT_SPEC_FIRST: "0" })).toBe(false);
    expect(specFirst({ AGENT_SPEC_FIRST: "1" })).toBe(true);
    expect(specFirst({ AGENT_SPEC_FIRST: "" })).toBe(true);
  });
});

describe("buildMethodWorker", () => {
  const on = buildMethodWorker({ chief: true });
  const off = buildMethodWorker({ chief: false });

  it("both variants: at most 120 words, one heading, the three skills, the repo folder", () => {
    for (const t of [on, off]) {
      expect(words(t)).toBeLessThanOrEqual(120);
      expect(t.startsWith("## Build method\n")).toBe(true);
      for (const s of SKILLS) expect(t).toContain(s);
      expect(t).toContain(`\`${names().repoFolder}/specs/\``);
      expect(t).toContain(`\`${names().repoFolder}/plans/\``);
    }
  });
  it("chief on: the one who gave the task approves; with no lead, a blocking doc item", () => {
    expect(on).toContain("The one who gave you the task approves it; with no lead, add a blocking `doc` item with the spec file.");
  });
  it("chief off: the user approves in this conversation, no doc item", () => {
    expect(off).toContain("The user approves it in this conversation.");
    expect(off).not.toContain("`doc`");
  });
  it("the two variants differ only in the approval sentence", () => {
    expect(off.replace("The user approves it in this conversation.", "X"))
      .toBe(on.replace("The one who gave you the task approves it; with no lead, add a blocking `doc` item with the spec file.", "X"));
  });
});

describe("BUILD_METHOD_LEAD and FIRST_TASK_DIRECT", () => {
  it("the lead asks for the spec text and approves it itself", () => {
    expect(BUILD_METHOD_LEAD.startsWith("## Build method\n")).toBe(true);
    expect(BUILD_METHOD_LEAD).toContain("send you the spec text");
    expect(BUILD_METHOD_LEAD).toContain("Approve the spec yourself");
  });
  it("the first task line", () => {
    expect(FIRST_TASK_DIRECT).toBe("This task is small: do it direct, with no spec and no plan.");
  });
});
