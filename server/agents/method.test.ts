// server/agents/method.test.ts — the build method: the switch and the two prompt texts, with
// the review caps and the reading rules.
import { describe, expect, it } from "vitest";
import { names } from "../names.mjs";
import { BUILD_METHOD_LEAD, FIRST_TASK_DIRECT, SPEC_FIRST_KEY, buildMethodWorker, specFirst } from "./method.js";

const words = (s: string): number => s.split(/\s+/).filter(Boolean).length;
const SKILLS = ["superpowers:brainstorming", "superpowers:writing-plans"];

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

  it("both variants: at most 300 words, one heading, the two skills, the repo folder", () => {
    for (const t of [on, off]) {
      expect(words(t)).toBeLessThanOrEqual(300);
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
  it("both variants: one branch review, a second only after a blocking finding", () => {
    for (const t of [on, off]) {
      expect(t).toContain("Sub-agents: use one for a part that is independent and large enough to repay its start-up reading");
      expect(t).not.toContain("Do the plan with sub-agents");
      expect(t).toContain("Review the whole branch one time before the pull request, in one sub-agent (spec and quality together).");
      expect(t).not.toContain("Review each plan task");
      expect(t).toContain("gets this review on the default model; other work gets it on \"sonnet\"");
      expect(t).toContain("Review again only after a blocking finding: one time, on the fix only. Fix a minor finding with no new review.");
    }
  });
  it("both variants: the reading rules", () => {
    for (const t of [on, off]) {
      expect(t).toContain("Read several files in one turn.");
      expect(t).toContain("After a sub-agent, read its report and its diff one time; do not read the code again.");
      expect(t).toContain('Give a search of more than 5 reads to a helper sub-agent on "haiku" or "sonnet".');
    }
  });
  it("the two variants differ only in the approval sentence", () => {
    expect(off.replace("The user approves it in this conversation.", "X"))
      .toBe(on.replace("The one who gave you the task approves it; with no lead, add a blocking `doc` item with the spec file.", "X"));
  });
});

describe("buildMethodWorker, a repo with no remote", () => {
  it("the branch line with the chief: one branch and one pr item per repo", () => {
    const t = buildMethodWorker({ chief: true, noRemote: true });
    expect(t).toContain("One branch and one `pr` item per repo for the whole task: none per part.");
    expect(t).not.toContain("pull request per repo");
  });
  it("the branch line with no chief: one branch per repo", () => {
    expect(buildMethodWorker({ chief: false, noRemote: true })).toContain("One branch per repo for the whole task: none per part.");
  });
  it("the last review: before the branch is handed over, no pull request words", () => {
    for (const chief of [true, false]) {
      const t = buildMethodWorker({ chief, noRemote: true });
      expect(t).toContain("the whole branch one time before you hand over the branch,");
      expect(t).not.toContain("pull request");
    }
  });
  it("noRemote false or absent: today's text", () => {
    for (const chief of [true, false]) {
      expect(buildMethodWorker({ chief, noRemote: false })).toBe(buildMethodWorker({ chief }));
      expect(buildMethodWorker({ chief })).toContain("One pull request per repo for the whole task: none per part, none on another PR's branch.");
    }
  });
});

describe("BUILD_METHOD_LEAD and FIRST_TASK_DIRECT", () => {
  it("the lead asks for the spec text and approves it itself", () => {
    expect(BUILD_METHOD_LEAD.startsWith("## Build method\n")).toBe(true);
    expect(BUILD_METHOD_LEAD).toContain("sends you the spec text when it writes a spec");
    expect(BUILD_METHOD_LEAD).toContain("Approve the spec yourself");
  });
  it("the lead reads the code itself, starts a reviewer only for safety code, runs the full tests one time", () => {
    expect(words(BUILD_METHOD_LEAD)).toBeLessThanOrEqual(180);
    expect(BUILD_METHOD_LEAD).toContain("Read the code of each pull request yourself.");
    expect(BUILD_METHOD_LEAD).toContain("Start an independent reviewer only for safety code (root parts, secrets and tokens, access walls, money): one read, and a second read only after a blocking finding.");
    expect(BUILD_METHOD_LEAD).toContain("Ask in each brief for one full test run on the last head, with the head sha and the counts in the report.");
    expect(BUILD_METHOD_LEAD).toContain("do not run them again, also for safety code.");
    expect(BUILD_METHOD_LEAD).toContain("Put no extra review rounds in a brief.");
  });
  it("the first task line", () => {
    expect(FIRST_TASK_DIRECT).toBe("This task is small: do it direct, with no spec and no plan.");
  });
});
