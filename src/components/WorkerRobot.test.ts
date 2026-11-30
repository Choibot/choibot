// src/components/WorkerRobot.test.ts — a worker's robot: crisp svg, status dot with its word, stable paths.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkerRobot } from "./WorkerRobot";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

describe("WorkerRobot", () => {
  it("renders a 24 px crisp svg with no label as aria-hidden", () => {
    const html = renderToStaticMarkup(createElement(WorkerRobot, { id: "agent-1" }));
    for (const s of ['width="24"', 'height="24"', 'viewBox="0 0 12 12"', 'shape-rendering="crispEdges"', 'aria-hidden="true"', 'data-worker-robot="agent-1"']) expect(html).toContain(s);
  });
  it("size 12 and 36", () => {
    for (const size of [12, 36] as const) {
      const html = renderToStaticMarkup(createElement(WorkerRobot, { id: "agent-1", size }));
      expect(html).toContain(`width="${size}"`);
      expect(html).toContain(`height="${size}"`);
    }
  });
  it("the status dot has the word as title and aria-label, role img", () => {
    const html = renderToStaticMarkup(createElement(WorkerRobot, { id: "agent-1", status: { dot: "err", word: "stopped at a limit" } }));
    expect(html).toContain('role="img" title="stopped at a limit" aria-label="stopped at a limit"');
  });
  it("the same id gives the same paths in two renders", () => {
    const a = renderToStaticMarkup(createElement(WorkerRobot, { id: "agent-7" }));
    expect(renderToStaticMarkup(createElement(WorkerRobot, { id: "agent-7" }))).toBe(a);
  });
});
