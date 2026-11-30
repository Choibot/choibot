// src/components/setup/StepAction.test.ts — the part of a step for a sign-in: a read that failed
// gets Check again and no sign-in form (design B5); the tour's lead card asks for the lead's own
// sign-in in its card (design C1, two sign-ins).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  CLAUDE_UNCHECKED, HELPER_NONE, HELPER_PR, HELPER_STOPPED, HELPER_WAITS, LEAD_NEEDS_CLAUDE, LEAD_NONE, PERSISTENT_NOT_READY, SIGNIN_UNCHECKED, TOUR_STEPS,
  stepOf, type StepId,
} from "../../../server/setup/steps";
import type { SetupRow } from "../../lib/setup";
import { HELPER_AT_WORK, LEAD_IN_LEADS, StepAction, TELL_LEAD, TELL_LEAD_AGAIN } from "./SetupList";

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
    expect(html).not.toContain("starts helpers");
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

describe("the tour's helper card: the lead starts the helper, the page does not", () => {
  const helper = (text: string, stage = true, state: SetupRow["state"] = "turn") => draw(row("agent", text, true, state), stage);
  const esc = (s: string) => s.replace(/'/g, "&#x27;");
  // Lead review F3 of #186: the lead gets no order to start a helper (chief/leads/lead.ts starts
  // it with no first message; its system prompt has no such order). The user tells it: the card
  // says that step, in one short line, and names the room.
  it("no helper yet: the user's next step in one short line; no start, no thread link", () => {
    expect(TELL_LEAD).toBe("Tell your lead what to build. It is in Leads.");
    for (const stage of [true, false]) {
      const html = helper(HELPER_NONE, stage);
      expect(html).toContain(TELL_LEAD);
      expect(html).not.toContain(esc(HELPER_NONE));
      expect(html).not.toMatch(/\bstart\b|thread|terminal/i);
      expect(html).not.toMatch(signInForm);
    }
  });

  it("a helper that stopped with no pull request: the stage says so in the same line; the list row has it in its sub", () => {
    expect(TELL_LEAD_AGAIN).toBe("Your helper stopped. Tell your lead in Leads.");
    expect(helper(HELPER_STOPPED)).toContain(TELL_LEAD_AGAIN);
    const list = helper(HELPER_STOPPED, false);
    expect(list).toContain(TELL_LEAD);
    expect(list).not.toContain(esc(HELPER_STOPPED));
  });

  it("the helper works: where to watch it (under its lead, in Leads: not in Agents)", () => {
    expect(HELPER_AT_WORK).toBe("Your helper works. Watch it under your lead.");
    expect(helper("1 helper at work", true, "done")).toContain(HELPER_AT_WORK);
    expect(helper("1 helper at work", true, "done")).not.toContain("in Agents");
  });

  it("done with a pull request and no helper at work (also a lead that did the task alone): no word of a helper at work", () => {
    expect(HELPER_PR).toBe("The helper sent its change.");
    for (const stage of [true, false]) {
      const html = helper(HELPER_PR, stage, "done");
      expect(html).toContain(HELPER_PR);
      expect(html).not.toContain(HELPER_AT_WORK);
    }
  });

  it("no card of the helper reads the steps on a timer (the server sends the \"tour\" event)", () => {
    const src = readFileSync(fileURLToPath(new URL("./SetupList.tsx", import.meta.url)), "utf8");
    expect(src).not.toMatch(/HELPER_POLL_MS|setInterval/);
  });

  it("a helper that waits for the Claude login: the sign-in of the helpers, in the card", () => {
    const html = helper(HELPER_WAITS);
    expect(html).toContain(esc(HELPER_WAITS));
    expect(html).toContain("Reading the state of the login");
    expect(html).not.toContain(LEAD_IN_LEADS);
  });

  it("the console's old list keeps its first agent card", () => {
    const html = draw(row("agent", "No agent yet."), true);
    expect(html).not.toContain(LEAD_IN_LEADS);
  });
});
