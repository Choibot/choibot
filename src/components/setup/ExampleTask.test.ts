// src/components/setup/ExampleTask.test.ts — the first-task card shows only in the first-task
// phase of its lead, with the whole example (its last sentence too).
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_TAIL, type NextLine } from "../../../server/setup/next";
import { ExampleTask, exampleDone, forgetExampleTasks, sendExample } from "./ExampleTask";
import { composer } from "../../lib/composer";
import { NextStepContext } from "./NextStepLine";

vi.mock("../../lib/composer", () => ({ composer: vi.fn() }));
vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const line = (o: Partial<NextLine> = {}): NextLine => ({
  step: "agent", phase: "first-task", text: "Give your lead a first task", target: { kind: "lead", area: "app" },
  example: `Write a short README for this repo: what it is for and how to start.\n\n${EXAMPLE_TAIL}`, repo: "app", ...o,
});
const draw = (l: NextLine | null, area?: string) =>
  renderToStaticMarkup(createElement(NextStepContext.Provider, { value: { line: l, view: null, hidden: false, phone: false, go: () => {}, refresh: () => {} } }, createElement(ExampleTask, { area })));

describe("ExampleTask", () => {
  it("shows the whole example with Send and Write my own", () => {
    const html = draw(line(), "app");
    expect(html).toContain("Try this first task");
    expect(html).toContain("Write a short README");
    expect(html).toContain(EXAMPLE_TAIL);
    expect(html).toContain(">Send<");
    expect(html).toContain("Write my own");
  });
  it("shows on the stage (no area given) for the lead of the line", () => { expect(draw(line())).toContain("Try this first task"); });
  it("does not show for another lead, in another phase, or with no line", () => {
    expect(draw(line(), "other")).toBe("");
    expect(draw(line({ phase: "helper-works" }), "app")).toBe("");
    expect(draw(line({ target: { kind: "stage", step: "agent" } }))).toBe("");
    expect(draw(null)).toBe("");
  });
});

describe("sending the example", () => {
  const add = vi.fn();
  beforeEach(() => { forgetExampleTasks(); add.mockReset(); vi.mocked(composer).mockReturnValue({ add } as never); });
  it("queues the whole example for the lead, re-reads, then goes to the lead", () => {
    add.mockReturnValue(true);
    const order: string[] = [];
    expect(sendExample("app", line().example!, { refresh: () => order.push("refresh"), go: () => order.push("go") })).toBe(true);
    expect(add).toHaveBeenCalledWith("lead-app", line().example);
    expect(order).toEqual(["refresh", "go"]);
  });
  it("a second mount after the send shows no card, and a second send queues nothing", () => {
    add.mockReturnValue(true);
    expect(draw(line(), "app")).toContain("Try this first task");
    sendExample("app", line().example!);
    expect(exampleDone("app")).toBe(true);
    expect(draw(line(), "app")).toBe("");
    expect(draw(line())).toBe("");
    sendExample("app", line().example!);
    expect(add).toHaveBeenCalledTimes(1);
  });
  it("a send that cannot be queued keeps the card", () => {
    add.mockReturnValue(false);
    expect(sendExample("app", line().example!)).toBe(false);
    expect(draw(line(), "app")).toContain("Try this first task");
  });
});
