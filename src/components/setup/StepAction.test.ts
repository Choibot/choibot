// src/components/setup/StepAction.test.ts — the part of a step for a sign-in: a read that failed
// gets Check again and no sign-in form (design B5); the tour's lead card asks for the lead's own
// sign-in in its card (design C1, two sign-ins); the tour's cards of the first mission (S8, S9)
// replace the helper card and the first task.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  CLAUDE_UNCHECKED, HELPER_NONE, HELPER_PR, HELPER_WAITS, LEAD_NEEDS_CLAUDE, LEAD_NONE, MERGE_WAITS, PERSISTENT_NOT_READY, SIGNIN_UNCHECKED, TOUR_STEPS,
  stepOf, type StepId,
} from "../../../server/setup/steps";
import type { SetupRow } from "../../lib/setup";
import type { MissionView } from "../../../server/setup/mission";
import { LEAD_IN_LEADS, StepAction } from "./SetupList";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const row = (id: StepId, text: string, tour = false, state: SetupRow["state"] = "turn"): SetupRow => {
  const s = tour ? TOUR_STEPS.find((x) => x.id === id)! : stepOf(id);
  return { id, title: s.title, why: s.why, optional: s.optional === true, state, text, ...(tour ? { tour: true as const } : {}) };
};
const draw = (r: SetupRow, stage = false) =>
  renderToStaticMarkup(createElement(StepAction, { row: r, nav: { go: () => {} }, onDone: async () => {}, stage }));
const signInForm = /Log in|Sign in|code/i;

describe("a sign-in that could not be checked", () => {
  it("the Claude row: Check again, no sign-in form; the stage says the line, the list row has it already", () => {
    const list = draw(row("claude", CLAUDE_UNCHECKED));
    expect(list).toContain("Check again");
    expect(list).not.toMatch(signInForm);
    expect(list).not.toContain(CLAUDE_UNCHECKED);
    const stage = draw(row("claude", CLAUDE_UNCHECKED), true);
    expect(stage).toContain(CLAUDE_UNCHECKED);
    expect(stage).toContain("Check again");
    expect(stage).not.toMatch(/sign in on the page of Claude/);
  });

  it("a known sign-out still gets the sign-in", () => {
    expect(draw(row("claude", "Claude is not logged in on your server."))).toMatch(/sign in on the page of Claude/);
  });

  it("the row of the second sign-in and the lead card: Check again", () => {
    for (const r of [row("persistent", SIGNIN_UNCHECKED), row("lead", SIGNIN_UNCHECKED, true)]) {
      const html = draw(r, true);
      expect(html).toContain("Check again");
      expect(html).not.toContain("second sign-in");
    }
  });
});

describe("the lead card of the tour (two sign-ins)", () => {
  it("after the lead: one line and the lead's own sign-in, in the card", () => {
    const html = draw(row("lead", LEAD_NEEDS_CLAUDE, true), true);
    expect(html).toContain(LEAD_NEEDS_CLAUDE);
    expect(html).not.toContain("Open Leads");
    expect(html).not.toContain("Check again");
  });

  it("a server not ready for the sign-in gets the fix; no lead yet gets the one press", () => {
    expect(draw(row("lead", PERSISTENT_NOT_READY, true))).toContain("Strong protection is set up");
    const html = draw(row("lead", LEAD_NONE, true));
    expect(html).toContain("Make my lead");
    expect(html).not.toContain("Open Leads");
  });

  it("the lead is made: one line that names the room (no link to its thread)", () => {
    const html = draw(row("lead", "1 lead at work", true, "done"), true);
    expect(LEAD_IN_LEADS).toBe("Your lead is in Leads.");
    expect(html).toContain(LEAD_IN_LEADS);
    expect(html).not.toContain("Make a lead");
    expect(html).not.toMatch(/thread/i);
  });
});

describe("the tour's page card (S8): the first mission, not the old helper card", () => {
  const mission = (state: MissionView["state"]): MissionView => ({ state, area: "shop", repo: "o/shop", ask: "Make a page for shop.", tries: 1, ticket: null });
  const agent = (text: string, m?: MissionView, state: SetupRow["state"] = "turn", stage = true) =>
    draw({ ...row("agent", text, true, state), ...(m ? { mission: m } : {}) }, stage);
  const esc = (s: string) => s.replace(/'/g, "&#x27;");

  it("no mission read yet: the row's own line, no button, no old words", () => {
    for (const text of [HELPER_NONE, HELPER_WAITS]) {
      const html = agent(text);
      expect(html).toContain(esc(text));
      expect(html).not.toContain("<button");
      expect(html).not.toMatch(/Tell your lead|Watch it under your lead|Reading the state of the login/);
    }
  });

  it("each state: its card (data-mission-state)", () => {
    expect(agent(HELPER_NONE, mission("ask"))).toContain('data-mission-state="ask"');
    expect(agent(HELPER_NONE, mission("ask"))).toContain(">Send</button>");
    expect(agent(HELPER_NONE, mission("helper"))).toContain('data-mission-state="helper"');
    expect(agent(HELPER_WAITS, mission("waits"))).toContain(esc(HELPER_WAITS));
  });

  it("done with a page: the marks, all done", () => {
    const html = agent("Your page is ready.", { ...mission("page"), ticket: { id: "q1", kind: "pin", agentId: "a1", widget: "w1" } }, "done");
    expect(html).toContain('data-mission-state="page"');
    expect(html.match(/data-done=""/g)).toHaveLength(3);
    expect(html).not.toContain("<button");
  });

  it("done with a pull request: the row's line, never the mark Page ready", () => {
    const pr = { ...mission("page"), ticket: { id: "q2", kind: "pr" as const, agentId: "a1" } };
    for (const m of [{ ...mission("page"), state: "helper" as const }, pr, mission("page")]) {
      const html = agent(HELPER_PR, m, "done");
      expect(html).toContain(HELPER_PR);
      expect(html).not.toContain("data-mission-state");
      expect(html).not.toContain("Page ready");
    }
  });

  it("the list file has no timer: the card of the mission reads the steps (MissionStep)", () => {
    const src = readFileSync(fileURLToPath(new URL("./SetupList.tsx", import.meta.url)), "utf8");
    expect(src).not.toMatch(/HELPER_POLL_MS|setInterval|ExampleTask/);
  });

  it("the console's old list keeps its first agent card", () => {
    const html = draw(row("agent", "No agent yet."), true);
    expect(html).not.toContain(LEAD_IN_LEADS);
    expect(html).not.toContain("data-mission-state");
  });
});

describe("the tour's pin card (S9): never the old first task", () => {
  it("a tour merge row: the pin card, with no mission its line", () => {
    const html = draw(row("merge", MERGE_WAITS, true), true);
    expect(html).toContain(esc2(MERGE_WAITS));
    expect(html).not.toContain("Start the first task again");
  });
  it("the console's old list keeps its first task card", () => {
    expect(draw(row("merge", "No pull request yet."), true)).not.toContain("data-pin-step");
  });
});
const esc2 = (s: string) => s.replace(/'/g, "&#x27;");
