// src/components/setup/ExampleTask.test.ts — the ask of the card S8: the bubble and Send; busy and
// error; no state of its own (two mounts draw the same).
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SEND_FAILED } from "../../lib/mission";
import { ExampleTask } from "./ExampleTask";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const ASK = "Make a page for shop: what it is for and how to start.\n\nGive it to one helper.";
const draw = (o: { busy?: boolean; error?: boolean } = {}) =>
  renderToStaticMarkup(createElement(ExampleTask, { ask: ASK, busy: false, error: false, onSend: () => {}, ...o }));

describe("ExampleTask", () => {
  it("the whole ask in a bubble, and Send", () => {
    const html = draw();
    expect(html).toContain("Make a page for shop");
    expect(html).toContain("Give it to one helper.");
    expect(html).toMatch(/<button[^>]*data-mission-send=""[^>]*>Send<\/button>/);
    expect(html).not.toContain("Write my own");
    expect(html).not.toContain("Try this first task");
    expect(html).not.toMatch(/disabled/);
  });

  it("busy: Sending… and the button cannot be pressed", () => {
    expect(draw({ busy: true })).toMatch(/<button[^>]*disabled=""[^>]*>Sending…<\/button>/);
  });

  it("an error: the one line, and Send again", () => {
    expect(SEND_FAILED).toBe("Could not send. Try again.");
    const html = draw({ error: true });
    expect(html).toContain(SEND_FAILED);
    expect(html).toContain(">Send</button>");
  });

  it("no state of its own: two mounts draw the same, and it draws as a plain call (no hook)", () => {
    expect(draw()).toBe(draw());
    // A hook outside a render throws: a plain call goes through only with no hook.
    const props = { ask: ASK, busy: false, error: true, onSend: () => {} };
    expect(() => ExampleTask(props)).not.toThrow();
    expect(renderToStaticMarkup(ExampleTask(props))).toBe(draw({ error: true }));
  });
});
