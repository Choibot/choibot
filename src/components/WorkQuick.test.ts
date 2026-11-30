// src/components/WorkQuick.test.ts — the frame of the quick view: the dim layer only in a sheet, the
// panel inert while closed, the head with the count, and the children in the body.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkQuick } from "./WorkQuick";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const frame = (o: { open?: boolean; mode?: "side" | "sheet"; count?: number; animate?: boolean } = {}) =>
  renderToStaticMarkup(createElement(WorkQuick, {
    open: o.open ?? true, mode: o.mode ?? "side", count: o.count ?? 3, animate: o.animate ?? false,
    onClose: () => {}, panelRef: { current: null }, children: createElement("p", null, "Row content"),
  }));

describe("WorkQuick", () => {
  it("a sheet has a dim layer; a side panel has none", () => {
    expect(frame({ mode: "sheet" })).toContain('aria-hidden="true"');
    expect(frame({ mode: "sheet" }).split("<div").length).toBeGreaterThan(frame({ mode: "side" }).split("<div").length);
    expect(frame({ mode: "side" })).not.toMatch(/class="[^"]*dim/);
  });
  it("a closed panel is inert and not marked open; an open one is neither", () => {
    const closed = frame({ open: false });
    expect(closed).toContain("inert");
    expect(closed).not.toContain("data-open");
    const open = frame({ open: true });
    expect(open).not.toContain("inert");
    expect(open).toContain("data-open");
  });
  it("the head shows the count and the close button; the children render", () => {
    const html = frame({ count: 7 });
    expect(html).toContain(">Work<");
    expect(html).toContain(">7<");
    expect(html).toContain('aria-label="Close the quick view"');
    expect(html).toContain('aria-label="Quick view of the work list"');
    expect(html).toContain("Row content");
  });
  it("shows no count when the list is empty, and sets the mode and animate marks", () => {
    expect(frame({ count: 0 })).not.toMatch(/>0</);
    expect(frame({ mode: "sheet", animate: true })).toContain('data-mode="sheet"');
    expect(frame({ animate: true })).toContain("data-animate");
    expect(frame({ animate: false })).not.toContain("data-animate");
  });
});
