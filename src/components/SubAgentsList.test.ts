// src/components/SubAgentsList.test.ts — the markup of the sub-agents list: two groups, one dot and
// one short line for a row, "Earlier", the empty and the error lines.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
// The steps view pulls in the page font; a closed row never draws it.
vi.mock("./ThreadView", () => ({ SubBody: () => null }));
import { SubAgentsList } from "./SubAgents";
import type { SubagentState } from "../lib/thread";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const sub = (id: string, over: Partial<SubagentState> = {}): SubagentState => ({ id, description: id, agentType: "t", state: "done", last: 1, ...over });
const list = (o: Partial<React.ComponentProps<typeof SubAgentsList>> = {}) =>
  renderToStaticMarkup(createElement(SubAgentsList, {
    agentId: "a1", rows: [], ready: true, error: false, earlier: false, loadingMore: false, skew: 0,
    onEarlier: () => {}, onRetry: () => {}, ...o,
  }));

describe("SubAgentsList", () => {
  it("two groups with a heading, each only when it has a row", () => {
    const both = list({ rows: [sub("r", { state: "running", start: 1 }), sub("d", { start: 0, end: 60_000 })] });
    expect(both).toContain(">Working<");
    expect(both).toContain(">Done<");
    expect(both.indexOf(">Working<")).toBeLessThan(both.indexOf(">Done<"));
    const onlyDone = list({ rows: [sub("d")] });
    expect(onlyDone).not.toContain(">Working<");
    expect(onlyDone).toContain(">Done<");
  });
  it("a row: the title, one short line, one dot, closed; no title says Sub-agent", () => {
    const html = list({ rows: [sub("d", { description: "Read the store", start: 0, end: 6 * 60_000 }), sub("n", { description: "" })] });
    expect(html).toContain(">Read the store<");
    expect(html).toContain("Done in 6 min");
    expect(html).toContain(">Sub-agent<");
    expect(html).toContain('aria-expanded="false"');
    expect(html.match(/data-dot=/g)).toHaveLength(2);
  });
  it("the state is the dot word of the Work cards; a running one with no facts says Working", () => {
    const html = list({ rows: [sub("r", { state: "running", start: undefined }), sub("d"), sub("x", { state: "stopped" })] });
    expect([...html.matchAll(/data-dot="(\w+)"/g)].map((m) => m[1])).toEqual(["runs", "done", "held"]);
    expect(html.match(/>Working</g)).toHaveLength(2);
  });
  it("empty, error and loading lines", () => {
    expect(list()).toContain("No sub-agent yet.");
    expect(list({ ready: false })).not.toContain("No sub-agent yet.");
    const err = list({ error: true, ready: false });
    expect(err).toContain("Try again");
    expect(err).not.toContain("No sub-agent yet.");
    // With a row, an error shows no line and no button.
    expect(list({ error: true, rows: [sub("d")] })).not.toContain("Try again");
  });
  it("Earlier only when asked, and its busy word", () => {
    expect(list({ rows: [sub("d")] })).not.toContain("Earlier");
    expect(list({ rows: [sub("d")], earlier: true })).toContain(">Earlier<");
    expect(list({ rows: [sub("d")], earlier: true, loadingMore: true })).toContain("Loading…");
  });
});
