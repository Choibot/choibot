// src/components/settings/MethodSettings.test.ts — Settings > Build method: the status line, the
// switch (drawn as static markup) and its place in the list of sections.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MethodSwitch, methodStatus } from "./MethodSettings";

// The list of sections reaches the console's fonts (next/font, which runs only in the app's build).
vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const read = (on: boolean) => ({ on, canSave: true, why: null });
const noop = () => {};

describe("Settings > Build method status line", () => {
  it("says on or off, and says when it cannot read", () => {
    expect(methodStatus(read(true))).toEqual({ tone: "ok", text: "On: spec for a product decision, one pull request" });
    expect(methodStatus(read(false))).toEqual({ tone: "off", text: "Off: workers start on the code at once" });
    expect(methodStatus({ error: "the console did not answer" })).toEqual({ tone: "err", text: "Cannot read the setting: the console did not answer" });
    expect(methodStatus(null).tone).toBe("load");
  });
});

describe("Settings > Build method switch", () => {
  const draw = (on: boolean, disabled = false) => renderToStaticMarkup(createElement(MethodSwitch, { on, disabled, onPress: noop }));

  it("is one switch named Spec first, with its help line, and no Save button", () => {
    const html = draw(true);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*role="switch"[^>]*aria-checked="true"/);
    expect(html).toContain("Spec first");
    expect(html).toContain("Code workers write a spec for a product decision, then make one pull request. Applies from an agent&#x27;s next start.");
    expect(html).not.toContain("Save");
    expect(html).not.toContain("type=\"checkbox\"");
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it("shows off and a disabled switch", () => {
    expect(draw(false)).toContain("aria-checked=\"false\"");
    expect(draw(false)).not.toContain("disabled");
    expect(draw(false, true)).toMatch(/<button[^>]*disabled=""/);
  });
});

describe("Settings > sections", () => {
  it("lists Build method in Agents, right after Model", async () => {
    const { SETTINGS_SECTIONS } = await import("./sections");
    const ids = SETTINGS_SECTIONS.map((d) => d.id);
    expect(ids).toContain("method");
    expect(ids.indexOf("method")).toBe(ids.indexOf("model") + 1);
    expect(SETTINGS_SECTIONS.find((d) => d.id === "method")).toMatchObject({ label: "Build method", group: "Agents" });
  });
});
