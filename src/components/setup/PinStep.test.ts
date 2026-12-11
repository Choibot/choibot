// src/components/setup/PinStep.test.ts — the card S9 of the tour: the live page and ONE button
// "Pin"; after a Pin "It is in Pages." and "Open my page"; the answer "no" says nothing of a pin; a
// pull request ticket gets the merge card, never the old first task; no ticket: the card of S8; a
// refused Pin: its line and a read of the steps.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MissionState, MissionTicket, MissionView } from "../../../server/setup/mission";
import type { QueueItem } from "../../../server/chief/queue/types";
import { HELPER_WAITS, MERGE_WAITS, TOUR_STEPS } from "../../../server/setup/steps";
import { OPEN_PAGE, PIN, PINNED_LINE } from "../../lib/mission";
import type { SetupRow } from "../../lib/setup";
import type { QueueResult } from "../../lib/queue";
import { makeQueueRun, pinAnswerState } from "../../lib/useQueueRun";
import { PinGoView, PinStep, pressPin } from "./PinStep";
import type { SetupNav } from "./SetupList";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const ticket = (o: Partial<MissionTicket> = {}): MissionTicket => ({ id: "q1", kind: "pin", agentId: "a1", widget: "w1", ...o });
const mission = (t: MissionTicket | null): MissionView => ({ state: "page", area: "shop", repo: "o/shop", ask: "Make a page.", tries: 1, ticket: t });
const mergeRow = (m?: MissionView, done = false): SetupRow => {
  const s = TOUR_STEPS.find((x) => x.id === "merge")!;
  return { id: "merge", title: s.title, why: s.why, optional: false, state: done ? "done" : "turn", text: done ? "Answered" : MERGE_WAITS, tour: true, ...(m ? { mission: m } : {}) };
};
const nav: SetupNav = { go: () => {}, onOpenPage: () => {} };
const draw = (m?: MissionView, n: SetupNav = nav, o: { done?: boolean; phone?: boolean } = {}) =>
  render(createElement(PinStep, { row: mergeRow(m, o.done), nav: n, onDone: async () => {}, phone: o.phone }));
const buttons = (html: string) => html.match(/<button[^>]*>[^<]*<\/button>/g) ?? [];
const esc = (s: string) => s.replace(/'/g, "&#x27;");

describe("PinStep", () => {
  it("pin: the page's frame and ONE button, Pin; no No", () => {
    const html = draw(mission(ticket()));
    expect(html).toContain('data-pin-step="pin"');
    expect(buttons(html)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`<button[^>]*data-pin-go=""[^>]*>${PIN}</button>`));
    expect(html).not.toMatch(/>No</);
    expect(html).not.toContain("pinned");
  });

  it("answered pin: It is in Pages. and Open my page", () => {
    const html = draw(mission(ticket({ answer: "pin" })));
    expect(html).toContain('data-pin-step="pinned"');
    expect(html).toContain(PINNED_LINE);
    expect(buttons(html)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`<button[^>]*data-pin-open=""[^>]*>${OPEN_PAGE}</button>`));
    expect(html).not.toContain("data-pin-go");
  });

  it("a done row from All steps, pinned: the pinned line, no Open my page (the end card has it)", () => {
    const html = draw(mission(ticket({ answer: "pin" })), nav, { done: true });
    expect(html).toContain(PINNED_LINE);
    expect(html).not.toContain("data-pin-open");
    expect(buttons(html)).toHaveLength(0);
  });

  it("no way to open a page: no Open my page", () => {
    const html = draw(mission(ticket({ answer: "pin" })), { go: () => {} });
    expect(html).toContain(PINNED_LINE);
    expect(html).not.toContain("data-pin-open");
  });

  it("the answer no: the row's line only, nothing of a pin; never an empty card", () => {
    for (const done of [false, true]) {
      const html = draw(mission(ticket({ answer: "no" })), nav, { done });
      expect(html).toContain(done ? "Answered" : esc(MERGE_WAITS));
      expect(html).not.toMatch(/pinned|In Pages/i);
      expect(buttons(html)).toHaveLength(0);
    }
  });

  it("a pull request ticket: the merge card, never the old first task", () => {
    const html = draw(mission(ticket({ kind: "pr", widget: undefined })));
    expect(html).toContain('data-pin-step="pr"');
    expect(html).not.toContain("Start the first task again");
    expect(html).not.toContain("data-pin-go");
  });

  it("no ticket: the card of S8 in its state (the marks, the login, Send, Try again)", () => {
    const at = (state: MissionState) => draw({ ...mission(null), state });
    const helper = at("helper");
    expect(helper).toContain('data-mission-state="helper"');
    for (const mark of ["Sent", "Helper started", "Page ready"]) expect(helper).toContain(mark);
    expect(buttons(helper)).toHaveLength(0);
    const waits = at("waits");
    expect(waits).toContain(esc(HELPER_WAITS));
    expect(waits).toContain("Reading the state of the sign-in");
    expect(at("ask")).toContain(">Send</button>");
    expect(at("stopped")).toContain(">Try again</button>");
  });

  it("no ticket on a done row: its line", () => {
    const html = draw({ ...mission(null), state: "page" }, nav, { done: true });
    expect(html).toContain("Answered");
    expect(html).not.toContain("data-mission-state");
  });

  it("a phone stage: the page's frame has the phone size; a computer: not", () => {
    expect(draw(mission(ticket()), nav, { phone: true })).toMatch(/data-pin-frame="" data-phone=""/);
    expect(draw(mission(ticket()))).not.toMatch(/data-pin-frame="" data-phone/);
  });

  it("no mission read: the row's line, never the old first task", () => {
    const html = draw(undefined);
    expect(html).toContain(esc(MERGE_WAITS));
    expect(html).not.toContain("Start the first task again");
    expect(buttons(html)).toHaveLength(0);
  });
});

describe("a refused Pin", () => {
  const fake = (r: QueueResult) => makeQueueRun(
    { current: { dispatch: () => {}, now: () => 0, refresh: () => {} } },
    { answer: async () => r, stamp: () => {}, reload: () => {} },
  );

  it("a 409 (answered elsewhere): no pinned, its line at the button, and one read of the steps", async () => {
    const run = fake({ ok: false, status: 409, error: "This ticket was answered.", item: { id: "q409" } as QueueItem });
    const onPinned = vi.fn(), reread = vi.fn(async () => {});
    expect(await pressPin({ id: "q409", pin: run.pin, onPinned, reread })).toBe(false);
    expect(onPinned).not.toHaveBeenCalled();
    expect(reread).toHaveBeenCalledTimes(1);
    expect(pinAnswerState("q409")).toEqual({ busy: false, error: "This ticket was answered." });
  });

  it("a refusal with no text: the status as its line; a read of the steps", async () => {
    const run = fake({ ok: false, status: 500 });
    const reread = vi.fn(async () => {});
    expect(await pressPin({ id: "q500", pin: run.pin, onPinned: () => {}, reread })).toBe(false);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(pinAnswerState("q500").error).toBe("HTTP 500");
  });

  it("the server takes it: pinned at once, then one read", async () => {
    const run = fake({ ok: true, item: { id: "qok" } as QueueItem });
    const order: string[] = [];
    expect(await pressPin({ id: "qok", pin: run.pin, onPinned: () => order.push("pinned"), reread: async () => { order.push("read"); } })).toBe(true);
    expect(order).toEqual(["pinned", "read"]);
    expect(pinAnswerState("qok")).toEqual({ busy: false, error: null });
  });

  it("the line of a refusal shows above Pin (role alert); Pin stays", () => {
    const html = render(createElement(PinGoView, { frame: null, busy: false, error: "Your pages list is full.", onPin: () => {} }));
    expect(html).toMatch(/role="alert"[^>]*>Your pages list is full\.</);
    expect(html).toMatch(new RegExp(`<button[^>]*data-pin-go=""[^>]*>${PIN}</button>`));
    expect(render(createElement(PinGoView, { frame: null, busy: false, error: null, onPin: () => {} }))).not.toContain("role=\"alert\"");
  });
});
