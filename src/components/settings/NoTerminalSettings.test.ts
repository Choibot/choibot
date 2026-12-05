// src/components/settings/NoTerminalSettings.test.ts — Settings > Agents with no terminal: the
// drawn text of each state, the press sequence (pressTurnOn) with its deps, and the place of the
// section in the list.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { NoTerminalBody, noTerminalView, pressTurnOn, type Phase, type PressDeps, type Read } from "./NoTerminalSettings";
import { turnOnNoTerminal, type NoTerminalSetting, type TurnOnResult } from "../../lib/noTerminal";

// The list of sections reaches the console's fonts (next/font, which runs only in the app's build).
vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const OFF = { on: false, ready: true, why: null, canSave: true };
const ON = { on: true, ready: false, why: null, canSave: false };
const HELPER_OLD = "Your server's helper is too old for agents with no terminal. Update it first.";
const SAVED_WAITS = "Saved. It is used after the next restart of the console.";
const notSaved = (why: string) => ({ on: false, ready: false, why, canSave: false });
// Saved, not used yet: the console can restart itself (AGAIN), or it cannot (WAITS).
const AGAIN = { on: false, ready: true, why: null, canSave: true, saved: true };
const WAITS = { on: false, ready: true, why: SAVED_WAITS, canSave: false, saved: true };

// The section as drawn: the status text, the row's line, the button and the error line.
const unescape = (t: string) => t.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function drawn(r: Read, phase: Phase = "idle", error = "", pressed: "on" | "off" = "on") {
  const html = renderToStaticMarkup(createElement(NoTerminalBody, { view: noTerminalView(r, phase, error, pressed), onPress: () => {} }));
  const pick = (re: RegExp) => { const m = html.match(re); return m ? unescape(m[1]) : null; };
  const btn = html.match(/<button([^>]*)>([^<]*)<\/button>/);
  return {
    html,
    status: pick(/<p[^>]*role="status"[^>]*>.*?<span>([^<]*)<\/span><\/p>/),
    line: pick(/<span[^>]*role="status"[^>]*>([^<]*)<\/span>/),
    button: btn ? { label: btn[2], disabled: /disabled=""/.test(btn[1]) } : null,
    labels: [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => `${m[2]}${/disabled=""/.test(m[1]) ? " (disabled)" : ""}`),
    error: pick(/<p[^>]*role="alert"[^>]*>([^<]*)<\/p>/),
    buttons: (html.match(/<button/g) ?? []).length,
  };
}

describe("Settings > Agents with no terminal: the drawn state", () => {
  it("not on, can save: a name, the help line and one free Turn on", () => {
    const d = drawn(OFF);
    expect(d).toMatchObject({
      status: "Off",
      line: "You read and answer them in the thread.",
      button: { label: "Turn on", disabled: false },
      error: null,
      buttons: 1,
    });
    expect(d.html).toContain(">Agents work in the background<");
    expect(d.html).toMatch(/<button[^>]*type="button"/);
  });

  it("not on, cannot save: the server's sentence and a disabled button", () => {
    expect(drawn(notSaved(HELPER_OLD))).toMatchObject({ line: HELPER_OLD, button: { label: "Turn on", disabled: true } });
    // Saved, and the console cannot restart itself (or a restart is pending): no press.
    expect(drawn(WAITS)).toMatchObject({ status: "Off", line: SAVED_WAITS, button: { label: "Turn on", disabled: true } });
  });

  it("saved, not used yet, and the console can restart itself: Off, one short line, a free Restart now", () => {
    expect(drawn(AGAIN)).toMatchObject({
      status: "Off", line: "Saved. The console must start again.", button: { label: "Restart now", disabled: false }, error: null, buttons: 1,
    });
    expect(drawn(AGAIN, "busy")).toMatchObject({ line: "Saved. The console must start again.", button: { label: "Restarting…", disabled: true } });
    expect(drawn(AGAIN, "restarting")).toMatchObject({ status: "Restarting…", line: "The console restarts now.", button: { label: "Restarting…", disabled: true } });
    expect(drawn(AGAIN, "late")).toMatchObject({ button: { label: "Restart now", disabled: true } });
    const busy = "Another save is running. Try again in a moment.";
    expect(drawn(AGAIN, "idle", busy)).toMatchObject({ button: { label: "Restart now", disabled: false }, error: busy });
  });

  it("pressed: the button is busy, the line stays, no error", () => {
    expect(drawn(OFF, "busy", "Another save is running. Try again in a moment.")).toMatchObject({
      line: "You read and answer them in the thread.",
      button: { label: "Turning on…", disabled: true },
      error: null,
    });
  });

  it("restarting: the console restarts now, the button stays busy", () => {
    expect(drawn(OFF, "restarting")).toMatchObject({
      status: "Restarting…", line: "The console restarts now.", button: { label: "Turning on…", disabled: true },
    });
  });

  it("on: the on line and no button", () => {
    expect(drawn(ON)).toMatchObject({ status: "On", line: "New agents start with no terminal.", button: null, buttons: 0 });
  });

  it("on with a hold: the sentence, no button; not a sentence: the default line", () => {
    const hold = "New agents start in a terminal until the helper is updated.";
    expect(drawn({ ...ON, why: hold })).toMatchObject({ status: "On", line: hold, button: null, buttons: 0 });
    expect(drawn({ ...ON, why: "pair-required" })).toMatchObject({ status: "On", line: "New agents start with no terminal.", buttons: 0 });
  });

  it("some on: Partly on, the some line and Turn on; a cannot-save sentence; saved first", () => {
    const SOME = { on: false, ready: true, why: null, canSave: true, some: true };
    expect(drawn(SOME)).toMatchObject({
      status: "Partly on", line: "Some agents already work in the background.", button: { label: "Turn on", disabled: false }, buttons: 1,
    });
    expect(drawn({ ...SOME, canSave: false, why: HELPER_OLD })).toMatchObject({ status: "Partly on", line: HELPER_OLD, button: { label: "Turn on", disabled: true } });
    expect(drawn({ ...SOME, saved: true })).toMatchObject({ status: "Partly on", line: "Saved. The console must start again.", button: { label: "Restart now", disabled: false } });
  });

  it("on: with a headless key on, Use terminals is the one button; not on: Turn on and Use terminals", () => {
    expect(drawn({ ...ON, any: true, canOff: true })).toMatchObject({ status: "On", line: "New agents start with no terminal.", labels: ["Use terminals"] });
    expect(drawn({ ...ON, any: true, canOff: false })).toMatchObject({ labels: ["Use terminals (disabled)"] });
    const PART = { on: false, ready: true, why: null, canSave: true, some: true, any: true, canOff: true };
    expect(drawn(PART)).toMatchObject({ status: "Partly on", labels: ["Turn on", "Use terminals"] });
    // No headless key on: Turn on alone.
    expect(drawn({ ...OFF, any: false, canOff: false })).toMatchObject({ labels: ["Turn on"] });
    // The way back is saved and not used yet: Restart now in its place.
    expect(drawn({ ...ON, any: true, canOff: true, savedOff: true })).toMatchObject({ line: "Saved. The console must start again.", labels: ["Restart now"] });
  });

  it("a press: the pressed button shows its busy label, both are disabled", () => {
    const PART = { on: false, ready: true, why: null, canSave: true, some: true, any: true, canOff: true };
    expect(drawn(PART, "busy", "", "off")).toMatchObject({ labels: ["Turn on (disabled)", "Switching… (disabled)"] });
    expect(drawn(PART, "busy", "", "on")).toMatchObject({ labels: ["Turning on… (disabled)", "Use terminals (disabled)"] });
  });

  it("waiting for idle agents: one line, no press", () => {
    expect(drawn(OFF, "waiting")).toMatchObject({ status: "Restarting…", line: "The console restarts when your agents are idle.", labels: ["Turning on… (disabled)"] });
    expect(drawn({ ...ON, any: true, canOff: true, waits: true })).toMatchObject({ line: "The console restarts when your agents are idle.", labels: ["Use terminals (disabled)"] });
  });

  it("a refusal: its sentence in the error line, the button free again", () => {
    const busy = "Another save is running. Try again in a moment.";
    expect(drawn(OFF, "idle", busy)).toMatchObject({ button: { label: "Turn on", disabled: false }, error: busy });
  });

  it("not back: the reload line and a disabled button", () => {
    expect(drawn(OFF, "late")).toMatchObject({
      status: "The console is not back yet",
      line: "The console is not back yet. Reload the page in a moment.",
      button: { label: "Turn on", disabled: true },
    });
  });

  it("not read yet, or not readable: the status line only", () => {
    expect(drawn(null)).toMatchObject({ status: "Checking…", line: null, buttons: 0 });
    expect(drawn({ error: "the console answered HTTP 500" })).toMatchObject({
      status: "Cannot read the setting: the console answered HTTP 500", line: null, buttons: 0,
    });
  });
});

describe("Settings > Agents with no terminal: the press (pressTurnOn)", () => {
  // Deps that write each call to a log.
  function deps(save: TurnOnResult, o: { back?: boolean; load?: () => Promise<NoTerminalSetting> } = {}) {
    const log: string[] = [];
    const d: PressDeps = {
      save: async () => { log.push("save"); return save; },
      wait: async (bootAt, waits) => { log.push(`wait ${bootAt}${waits ? " no limit" : ""}`); return o.back ?? true; },
      load: async () => { log.push("load"); return o.load ? o.load() : ON; },
      step: (p) => { log.push(`step ${p}`); },
    };
    return { d, log };
  }

  it("a save with a restart: waits on the bootAt of the save's answer, then reads again", async () => {
    const { d, log } = deps({ ok: true, restarting: true, bootAt: 1234 });
    const end = await pressTurnOn(d);
    expect(log).toEqual(["save", "step restarting", "wait 1234", "load"]);
    expect(end).toEqual({ phase: "idle", error: "", read: ON });
    expect(drawn(end.read!, end.phase, end.error)).toMatchObject({ status: "On", line: "New agents start with no terminal.", buttons: 0 });
  });

  it("a save with no restart: no wait, a new read; Restart now when the console can restart itself", async () => {
    const { d, log } = deps({ ok: true, restarting: false, bootAt: null }, { load: async () => WAITS });
    const end = await pressTurnOn(d);
    expect(log).toEqual(["save", "load"]);
    expect(drawn(end.read!, end.phase, end.error)).toMatchObject({ line: SAVED_WAITS, button: { label: "Turn on", disabled: true } });
    // A restart that did not start (the schedule failed): the read gives the press again.
    const { d: d2 } = deps({ ok: true, restarting: false, bootAt: null }, { load: async () => AGAIN });
    const end2 = await pressTurnOn(d2);
    expect(drawn(end2.read!, end2.phase, end2.error)).toMatchObject({ line: "Saved. The console must start again.", button: { label: "Restart now", disabled: false } });
  });

  it("Restart now: the same POST { on: true }, the wait on the answer's bootAt, then a new read", async () => {
    const log: string[] = [];
    const fetch = (async (input: string, init?: RequestInit) => {
      log.push(`${init?.method ?? "GET"} ${input} ${String(init?.body ?? "")}`);
      return new Response(JSON.stringify({ ok: true, restarting: true, bootAt: 1234 }), { status: 200 });
    }) as typeof globalThis.fetch;
    const end = await pressTurnOn({
      save: () => turnOnNoTerminal({ fetch, storage: null }),
      wait: async (bootAt) => { log.push(`wait ${bootAt}`); return true; },
      load: async () => { log.push("load"); return ON; },
      step: (p) => { log.push(`step ${p}`); },
    });
    expect(log).toEqual(['POST /api/settings/no-terminal {"on":true}', "step restarting", "wait 1234", "load"]);
    expect(end).toEqual({ phase: "idle", error: "", read: ON });
  });

  it("a save that waits for idle agents: the waiting step, then the wait on the bootAt", async () => {
    const { d, log } = deps({ ok: true, restarting: true, bootAt: 99, waits: true });
    await pressTurnOn(d);
    // With no time limit: the restart comes when the agents are idle.
    expect(log).toEqual(["save", "step waiting", "wait 99 no limit", "load"]);
  });

  it("a restart with no bootAt in the answer: no wait, the reload line", async () => {
    const { d, log } = deps({ ok: true, restarting: true, bootAt: null });
    const end = await pressTurnOn(d);
    expect(log).toEqual(["save"]);
    expect(end).toEqual({ phase: "late", error: "" });
    expect(drawn(OFF, end.phase)).toMatchObject({ line: "The console is not back yet. Reload the page in a moment.", button: { disabled: true } });
  });

  it("not back after the wait: the reload line, no read", async () => {
    const { d, log } = deps({ ok: true, restarting: true, bootAt: 1234 }, { back: false });
    expect(await pressTurnOn(d)).toEqual({ phase: "late", error: "" });
    expect(log).toEqual(["save", "step restarting", "wait 1234"]);
  });

  it("a refusal: idle with the error and a free button, no wait, no read", async () => {
    const busy = "Another save is running. Try again in a moment.";
    const { d, log } = deps({ ok: false, error: busy });
    const end = await pressTurnOn(d);
    expect(log).toEqual(["save"]);
    expect(end).toEqual({ phase: "idle", error: busy });
    expect(drawn(OFF, end.phase, end.error)).toMatchObject({ button: { label: "Turn on", disabled: false }, error: busy });
  });

  it("a read that fails after the wait: the error state, never the old read with Turn on", async () => {
    const { d } = deps({ ok: true, restarting: true, bootAt: 1234 }, { load: async () => { throw new Error("HTTP 502"); } });
    const end = await pressTurnOn(d);
    expect(end).toEqual({ phase: "idle", error: "", read: { error: "the console answered HTTP 502" } });
    expect(drawn(end.read!, end.phase, end.error)).toMatchObject({ status: "Cannot read the setting: the console answered HTTP 502", buttons: 0 });
    const { d: d2 } = deps({ ok: true, restarting: true, bootAt: 1234 }, { load: async () => { throw new TypeError("fetch failed"); } });
    expect((await pressTurnOn(d2)).read).toEqual({ error: "the console did not answer" });
  });
});

describe("Settings > sections", () => {
  it("lists Agents with no terminal in Agents, right after Build method", async () => {
    const { SETTINGS_SECTIONS } = await import("./sections");
    const ids = SETTINGS_SECTIONS.map((d) => d.id);
    expect(ids.indexOf("no-terminal")).toBe(ids.indexOf("method") + 1);
    expect(SETTINGS_SECTIONS.find((d) => d.id === "no-terminal")).toMatchObject({ label: "Agents with no terminal", group: "Agents" });
  });
});
