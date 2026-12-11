// src/components/setup/MissionStep.test.ts — the card S8 of the tour in each state of the first
// mission: its texts, its one button (Send in ask, Try again in stopped, none while the lead works),
// and the hook data-mission-state; the login of a helper that waits; a failed send. The timer:
// lib/mission.test.ts (missionClock).
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MissionState, MissionView } from "../../../server/setup/mission";
import { HELPER_NONE, HELPER_WAITS, TOUR_STEPS } from "../../../server/setup/steps";
import { MISSION_STOPPED, SEND_FAILED, TRY_AGAIN } from "../../lib/mission";
import type { SetupRow } from "../../lib/setup";
import { MissionBody, MissionMarks, MissionStep, sendOnce } from "./MissionStep";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const ASK = "Make a page for shop: what it is for and how to start.";
const view = (state: MissionState, o: Partial<MissionView> = {}): MissionView => ({ state, area: "shop", repo: "o/shop", ask: ASK, tries: 1, ticket: null, ...o });
const agentRow = (m?: MissionView, text = HELPER_NONE): SetupRow => {
  const s = TOUR_STEPS.find((x) => x.id === "agent")!;
  return { id: "agent", title: s.title, why: s.why, optional: false, state: "turn", text, tour: true, ...(m ? { mission: m } : {}) };
};
const draw = (m?: MissionView, text?: string) => render(createElement(MissionStep, { row: agentRow(m, text), onDone: async () => {} }));
const buttons = (html: string) => html.match(/<button[^>]*>[^<]*<\/button>/g) ?? [];
const esc = (s: string) => s.replace(/'/g, "&#x27;");

describe("MissionStep", () => {
  it("ask: the ask in a bubble and one button, Send", () => {
    const html = draw(view("ask"));
    expect(html).toContain('data-mission-state="ask"');
    expect(html).toContain(ASK);
    expect(buttons(html)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*data-mission-send=""[^>]*>Send<\/button>/);
    expect(html).not.toContain(SEND_FAILED);
    expect(html).not.toContain("Write my own");
  });

  it("sent, helper, waits: the marks and no button", () => {
    for (const state of ["sent", "helper", "waits"] as const) {
      const html = draw(view(state));
      expect(html).toContain(`data-mission-state="${state}"`);
      for (const mark of ["Sent", "Helper started", "Page ready"]) expect(html).toContain(mark);
      expect(buttons(html)).toHaveLength(0);
      expect(html).not.toContain("data-mission-send");
    }
  });

  it("the marks: a done mark has the green dot, the first mark that is not done pulses", () => {
    const sent = render(createElement(MissionMarks, { state: "sent" }));
    expect(sent.match(/data-done=""/g)).toHaveLength(1);
    expect(sent.match(/data-now=""/g)).toHaveLength(1);
    expect(sent.indexOf("data-now")).toBeGreaterThan(sent.indexOf("Sent"));
    expect(sent.indexOf("data-now")).toBeLessThan(sent.indexOf("Helper started"));
    const helper = render(createElement(MissionMarks, { state: "helper" }));
    expect(helper.match(/data-done=""/g)).toHaveLength(2);
    expect(helper.match(/data-now=""/g)).toHaveLength(1);
    const page = render(createElement(MissionMarks, { state: "page" }));
    expect(page.match(/data-done=""/g)).toHaveLength(3);
    expect(page).not.toContain("data-now");
  });

  it("waits: the line of the login; sent and helper have no line", () => {
    expect(draw(view("waits"))).toContain(esc(HELPER_WAITS));
    expect(draw(view("helper"))).not.toContain(esc(HELPER_WAITS));
    expect(draw(view("sent"))).not.toContain(esc(HELPER_WAITS));
  });

  it("stopped: the one line and one button, Try again", () => {
    const html = draw(view("stopped"));
    expect(html).toContain('data-mission-state="stopped"');
    expect(html).toContain(MISSION_STOPPED);
    expect(buttons(html)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`<button[^>]*data-mission-send=""[^>]*>${TRY_AGAIN}</button>`));
    expect(html).not.toContain(">Send</button>");
  });

  it("Send only in ask; Try again only in stopped", () => {
    for (const state of ["ask", "sent", "helper", "waits", "page", "stopped"] as const) {
      const html = draw(view(state));
      expect(html.includes(">Send</button>")).toBe(state === "ask");
      expect(html.includes(`>${TRY_AGAIN}</button>`)).toBe(state === "stopped");
    }
  });

  it("no mission read, or an ask with no words: the row's line and no button", () => {
    for (const html of [draw(undefined), draw(view("ask", { ask: null }))]) {
      expect(html).toContain(HELPER_NONE);
      expect(buttons(html)).toHaveLength(0);
    }
  });

  it("the marks: a status for a screen reader; each done mark says done to it", () => {
    const html = render(createElement(MissionMarks, { state: "helper" }));
    expect(html).toMatch(/<ul[^>]*role="status"/);
    expect(html.match(/> done<\/span>/g)).toHaveLength(2);
    expect(render(createElement(MissionMarks, { state: "ask" }))).not.toContain(" done</span>");
  });

  it("waits: the login of Claude under the line (the one action); no other state has it", () => {
    const LOGIN = "Reading the state of the sign-in";
    const html = draw(view("waits"), HELPER_WAITS);
    expect(html.indexOf(LOGIN)).toBeGreaterThan(html.indexOf(esc(HELPER_WAITS)));
    for (const state of ["ask", "sent", "helper", "page", "stopped"] as const) expect(draw(view(state))).not.toContain(LOGIN);
  });
});

describe("a send of the mission", () => {
  const body = (state: MissionState, failed: boolean, busy = false) =>
    render(createElement(MissionBody, { row: agentRow(view(state)), view: view(state), busy, failed, onSend: () => {}, onDone: async () => {} }));

  it("a failed send: the one line, and the button again (ask: Send; stopped: Try again)", () => {
    const ask = body("ask", true);
    expect(ask).toMatch(/role="alert"[^>]*>Could not send\. Try again\.</);
    expect(ask).toContain(">Send</button>");
    const stopped = body("stopped", true);
    expect(stopped).toMatch(/role="alert"[^>]*>Could not send\. Try again\.</);
    expect(stopped).toContain(`>${TRY_AGAIN}</button>`);
    for (const s of ["ask", "stopped"] as const) expect(body(s, false)).not.toContain(SEND_FAILED);
  });

  it("busy: Sending… and the button cannot be pressed", () => {
    expect(body("stopped", false, true)).toMatch(/<button[^>]*disabled=""[^>]*>Sending…<\/button>/);
  });

  it("the post fails: false, no answer shown, no read", async () => {
    const onPosted = vi.fn(), reread = vi.fn(async () => {});
    expect(await sendOnce("shop", { post: async () => { throw new Error("HTTP 500"); }, onPosted, reread })).toBe(false);
    expect(onPosted).not.toHaveBeenCalled();
    expect(reread).not.toHaveBeenCalled();
  });

  it("the post goes through: true, the server's answer shows, one read of the steps", async () => {
    const onPosted = vi.fn(), reread = vi.fn(async () => {});
    const v = view("sent");
    const post = vi.fn(async () => v);
    expect(await sendOnce("shop", { post, onPosted, reread })).toBe(true);
    expect(post).toHaveBeenCalledWith("shop");
    expect(onPosted).toHaveBeenCalledWith(v);
    expect(reread).toHaveBeenCalledTimes(1);
  });

  it("a read that fails after a send is no failed send", async () => {
    expect(await sendOnce("shop", { post: async () => view("sent"), onPosted: () => {}, reread: async () => { throw new Error("down"); } })).toBe(true);
  });
});
