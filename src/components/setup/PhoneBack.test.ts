// src/components/setup/PhoneBack.test.ts — the way back from the account page of "Add your phone"
// (lib/phoneBack): the set-up page puts the phone step on its stage, and the list of Settings >
// Set-up opens its phone row. No press is made for the person, so the step starts no new code.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STEPS, type StepStatus } from "../../../server/setup/steps";
import { markPhoneBack } from "../../lib/phoneBack";
import type { SetupAnswer } from "../../lib/setup";
import type { SetupView } from "../../lib/useSetup";
import { SetupList } from "./SetupList";
import { SetupStage } from "./Stage";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const step = (id: string, state: StepStatus["state"]): StepStatus => {
  const s = STEPS.find((x) => x.id === id)!;
  return { id, title: s.title, why: s.why, optional: s.optional, state, text: `${id} ${state}` } as StepStatus;
};
const answer = (states: Record<string, StepStatus["state"]>): SetupView =>
  ({ answer: { steps: Object.entries(states).map(([id, s]) => step(id, s)), checkedAt: 1, home: true } as SetupAnswer, checking: false, failed: false, refresh: async () => {} });
const stage = (v: SetupView) => renderToStaticMarkup(createElement(SetupStage, { setup: v, nav: {} }));
const list = (v: SetupView) => renderToStaticMarkup(createElement(SetupList, { setup: v, nav: {}, counted: true }));

const DONE = { install: "done", claude: "done", access: "done", pair: "done", github: "done", repo: "done", agent: "done", merge: "done" } as const;
const OPEN = { install: "done", claude: "done", access: "todo", pair: "blocked", github: "blocked", repo: "blocked", agent: "blocked", merge: "blocked" } as const;
const REST = { telegram: "todo", lead: "blocked" } as const;
const rowOpen = (html: string, id: string): boolean => new RegExp(`data-step="${id}"><button[^>]*aria-expanded="true"`).test(html);

afterEach(() => markPhoneBack(null));

describe("the way back from the account page", () => {
  it("the set-up page: the phone step is on the stage", () => {
    for (const phone of ["todo", "done"] as const) {
      const v = answer({ ...DONE, phone, ...REST });
      // With no mark: the end card, as on each load of the page.
      expect(stage(v), phone).toContain("data-end=\"\"");
      markPhoneBack("setup");
      const html = stage(v);
      expect(html, phone).toContain(`data-step="phone" data-state="${phone === "done" ? "done" : "optional"}"`);
      expect(html, phone).not.toContain("data-end=\"\"");
      // The step is there by a pick, not as the step to do now: "Back" gives the stage back.
      expect(html, phone).toContain(">Back</button>");
      markPhoneBack(null);
    }
    // Also while a required step is open (the phone step from the fold "All steps").
    markPhoneBack("setup");
    const early = stage(answer({ ...OPEN, phone: "todo", ...REST }));
    expect(early).toContain(`data-step="phone" data-state="optional"`);
    expect(early).not.toContain(`data-step="access" data-state="turn"`);
  });

  it("the set-up page: a way back to Settings changes nothing on the stage", () => {
    markPhoneBack("settings");
    const html = stage(answer({ ...OPEN, phone: "todo", ...REST }));
    expect(html).toContain(`data-step="access" data-state="turn"`);
    expect(html).not.toContain(`data-step="phone" data-state=`);
  });

  it("the list of Settings > Set-up: the phone row is open", () => {
    for (const phone of ["todo", "done"] as const) {
      const v = answer({ ...DONE, phone, ...REST });
      expect(rowOpen(list(v), "phone"), phone).toBe(false);
      markPhoneBack("setup");
      const html = list(v);
      expect(rowOpen(html, "phone"), phone).toBe(true);
      // One row is open, as with a press on it.
      expect([...html.matchAll(/aria-expanded="true"/g)], phone).toHaveLength(1);
      markPhoneBack(null);
    }
    // A way back to Settings > Devices leaves the list as it is: the step to do now is open.
    markPhoneBack("settings");
    const other = list(answer({ ...OPEN, phone: "todo", ...REST }));
    expect(rowOpen(other, "phone")).toBe(false);
    expect(rowOpen(other, "access")).toBe(true);
  });
});
