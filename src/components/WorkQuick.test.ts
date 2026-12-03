// src/components/WorkQuick.test.ts — the frame of the quick view: the dim layer only in a sheet, the
// panel inert while closed, the head with only "Work" and the close button, and the children in the body.
import * as React from "react";
import { createElement } from "react";
import { readFileSync } from "node:fs";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkQuick } from "./WorkQuick";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const frame = (o: { open?: boolean; mode?: "side" | "sheet"; animate?: boolean } = {}) =>
  renderToStaticMarkup(createElement(WorkQuick, {
    open: o.open ?? true, mode: o.mode ?? "side", animate: o.animate ?? false,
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
  it("the head is only the word 'Work' and the close button: no count, no wait words", () => {
    for (const html of [frame(), frame({ mode: "sheet" }), frame({ open: false })]) {
      const head = html.slice(html.indexOf("<aside"), html.indexOf("Row content"));
      expect(head).toContain(">Work<");
      expect(head.indexOf(">Work<")).toBeLessThan(head.indexOf('aria-label="Close the quick view"'));
      // The visible text of the head is "Work" alone.
      expect(head.replace(/<[^>]*>/g, "").trim()).toBe("Work");
      expect(head).not.toContain("data-wait");
      expect(head).not.toContain("for you");
      expect(head).not.toMatch(/>\d+</);
    }
  });
  it("css: tokens only, the list ground is the canvas, the head text edge is 22 px, no wait rules", () => {
    const css = readFileSync(new URL("./WorkQuick.module.css", import.meta.url), "utf8");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\b(rgb|hsl)a?\(/);
    expect(css).toMatch(/\.panel \{[^}]*background: var\(--canvas\)/);
    expect(css).toMatch(/\.head \{[^}]*padding: 0 8px 0 22px/);
    expect(css).not.toMatch(/\.(wait|wdot)\b/);
  });
  it("the head has the close button; the children render; the mode and animate marks", () => {
    const html = frame();
    expect(html).toContain('aria-label="Close the quick view"');
    expect(html).toContain('aria-label="Quick view of the work list"');
    expect(html).toContain("Row content");
    expect(frame({ mode: "sheet", animate: true })).toContain('data-mode="sheet"');
    expect(frame({ animate: true })).toContain("data-animate");
    expect(frame({ animate: false })).not.toContain("data-animate");
  });
  it("own words for the title, the region and the close button", () => {
    const html = renderToStaticMarkup(createElement(WorkQuick, {
      open: true, mode: "side", animate: false, title: "Sub-agents", label: "Sub-agents", closeLabel: "Close the sub-agents",
      onClose: () => {}, panelRef: { current: null }, children: null,
    }));
    expect(html).toContain(">Sub-agents<");
    expect(html).toContain('aria-label="Sub-agents"');
    expect(html).toContain('aria-label="Close the sub-agents"');
    expect(html).not.toContain("Quick view");
  });
  it("a ticket that waits: one blue dot, on the Work tab label only; the quick view button keeps its words", () => {
    const pane = readFileSync(new URL("./AgentPane.tsx", import.meta.url), "utf8");
    expect(pane.match(/data-wait-dot/g)).toHaveLength(1);
    expect(pane).toMatch(/Work\{waiting > 0 && <span className=\{s\.waitDot\} data-wait-dot="" aria-hidden \/>\}/);
    expect(pane).toContain("><FilesIcon /></button>");
    expect(pane).toContain('"Quick view of the work list: a ticket waits for you"');
    expect(pane).toContain("Show the quick view of the work list. A ticket waits for you.");
    const css = readFileSync(new URL("./AgentPane.module.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.segWord > \.waitDot \{/);
    expect(css).not.toMatch(/\.files > \.waitDot/);
  });
});
