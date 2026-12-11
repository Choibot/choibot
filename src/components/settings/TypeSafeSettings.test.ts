// src/components/settings/TypeSafeSettings.test.ts — Settings > Add-ons > TypeSafe checks: the status
// line, the one switch with the sentence of what goes to TypeSafe (drawn as static markup), the
// reason when jev is not available, and its place in the list of sections.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { missingSentence, TYPESAFE_SENDS, TypeSafeSwitch, typeSafeStatus } from "./TypeSafeSettings";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const read = (on: boolean, missing: "program" | "key" | null = null) => ({ on, missing, canSave: true, why: null });
const noop = () => {};

describe("Settings > TypeSafe checks status line", () => {
  it("says on or off, says what is not available, and says when it cannot read", () => {
    expect(typeSafeStatus(read(true))).toEqual({ tone: "ok", text: "On: jev checks tickets before they reach you" });
    expect(typeSafeStatus(read(false))).toEqual({ tone: "off", text: "Off: no text goes to TypeSafe" });
    expect(typeSafeStatus(read(false, "program"))).toEqual({ tone: "off", text: "Not available: TypeSafe's jev program is not on your server." });
    expect(typeSafeStatus(read(true, "key"))).toEqual({ tone: "off", text: "Not available: jev on your server has no TypeSafe key." });
    expect(typeSafeStatus({ error: "the console did not answer" })).toEqual({ tone: "err", text: "Cannot read the setting: the console did not answer" });
    expect(typeSafeStatus(null).tone).toBe("load");
    expect(missingSentence(null)).toBeNull();
  });
});

describe("Settings > TypeSafe checks switch", () => {
  const draw = (on: boolean, disabled = false) => renderToStaticMarkup(createElement(TypeSafeSwitch, { on, disabled, onPress: noop }));

  it("is one switch, with the one sentence that says which text goes to TypeSafe", () => {
    const html = draw(false);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*role="switch"[^>]*aria-checked="false"/);
    expect(html).toContain("TypeSafe checks");
    expect(TYPESAFE_SENDS).toBe("Sends text to TypeSafe: for a choice or a question, its title, body and options and your active rules; for each new ticket, its title, body and page text and the titles of the open tickets.");
    expect(html).toContain("for a choice or a question, its title, body and options and your active rules; for each new ticket, its title, body and page text and the titles of the open tickets.");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("Save");
  });
  it("shows on and a disabled switch", () => {
    expect(draw(true)).toContain("aria-checked=\"true\"");
    expect(draw(false, true)).toMatch(/<button[^>]*disabled=""/);
  });
});

describe("Settings > sections", () => {
  it("lists TypeSafe checks in Add-ons, after Sites", async () => {
    const { SETTINGS_SECTIONS } = await import("./sections");
    const ids = SETTINGS_SECTIONS.map((d) => d.id);
    expect(ids.indexOf("typesafe")).toBe(ids.indexOf("sites") + 1);
    expect(SETTINGS_SECTIONS.find((d) => d.id === "typesafe")).toMatchObject({ label: "TypeSafe checks", group: "Add-ons" });
  });
});
