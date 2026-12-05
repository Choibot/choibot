// src/components/StoppedLine.test.ts — the stopped line: once, twice, with and with no Settings press, and its CSS.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
import { StoppedLine } from "./StoppedLine";
import { masterHeadless, stoppedLineKey } from "./MasterView";
import { coordinatorHeadless } from "./CoordinatorPane";
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

describe("StoppedLine", () => {
  it("once: one short line and Start again, no Settings press", () => {
    const html = render(createElement(StoppedLine, { id: "lead-a", stopped: { twice: false }, onSettings: () => {} }));
    expect(html).toContain("It stopped.");
    expect(html).toContain(">Start again<");
    expect(html).not.toContain("Open Settings");
    expect(html.match(/data-part="stopped-line"/g)).toHaveLength(1);
  });
  it("twice: its line, Start again and Open Settings", () => {
    const html = render(createElement(StoppedLine, { id: "lead-a", stopped: { twice: true }, onSettings: () => {} }));
    expect(html).toContain("It stopped two times at its start.");
    expect(html).toContain(">Start again<");
    expect(html).toContain(">Open Settings<");
  });
  it("twice with no onSettings: no Settings press", () => {
    const html = render(createElement(StoppedLine, { id: "lead-a", stopped: { twice: true } }));
    expect(html).toContain(">Start again<");
    expect(html).not.toContain("Open Settings");
  });
  it("the line wraps its buttons for a phone", () => {
    const css = readFileSync(new URL("./StoppedLine.module.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.line \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.acts \{[^}]*flex-wrap: wrap/);
  });
});

describe("the master's stopped line and its pane", () => {
  it("have two keys: the line goes from the page when the status has no stopped", () => {
    expect(stoppedLineKey("fleet-master")).not.toBe("fleet-master");
    expect(stoppedLineKey("lead-a")).not.toBe(stoppedLineKey("fleet-master"));
    const src = readFileSync(new URL("./MasterView.tsx", import.meta.url), "utf8");
    expect(src).toContain("<StoppedLine key={stoppedLineKey(shownId)}");
    expect(src).toMatch(/<AgentPane\s+key=\{shownId\}/);
  });
});

describe("the pane's headless from the status", () => {
  it("master: host headless is true, a terminal or a missing field (older server) is false, not read is null", () => {
    expect(masterHeadless({ host: "headless" })).toBe(true);
    expect(masterHeadless({ host: "terminal" })).toBe(false);
    expect(masterHeadless({})).toBe(false);
    expect(masterHeadless(null)).toBeNull();
  });
  it("Coordinator: the same rule", () => {
    expect(coordinatorHeadless({ host: "headless" })).toBe(true);
    expect(coordinatorHeadless({ host: "terminal" })).toBe(false);
    expect(coordinatorHeadless({})).toBe(false);
    expect(coordinatorHeadless(null)).toBeNull();
  });
});
