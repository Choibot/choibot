// src/components/WaitsForSignIn.test.ts — the wait card has a way back when the screen gives one.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
import { WaitsForSignIn } from "./WaitsForSignIn";
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

describe("WaitsForSignIn back press", () => {
  it("shows a Back press only when onBack is given", () => {
    expect(render(createElement(WaitsForSignIn, { who: "Your lead", onBack: () => {} }))).toContain('aria-label="Back"');
    expect(render(createElement(WaitsForSignIn, { who: "Your lead" }))).not.toContain('aria-label="Back"');
  });
  it("one root holds the Back press and then the card", () => {
    const html = render(createElement(WaitsForSignIn, { who: "Your lead", onBack: () => {} }));
    expect(html.startsWith('<div class="')).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    const back = html.indexOf('aria-label="Back"');
    const card = html.indexOf('data-part="waits-sign-in"');
    expect(back).toBeGreaterThan(0);
    expect(card).toBeGreaterThan(back);
    expect(html.match(/data-part="waits-sign-in"/g)).toHaveLength(1);
  });
  it("the card and the back keep their content size, and the phone gutter is 16 px", () => {
    const css = readFileSync(new URL("./WaitsForSignIn.module.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.wait \{\s*flex: none;/);
    expect(css).toMatch(/\.back \{\s*flex: none;/);
    expect(css).toMatch(/@media \(max-width: 768px\) \{\s*\.wait \{[^}]*margin: 8px 16px 16px/);
  });
  it("the root scrolls inside a bounded pane and the card is a steady width", () => {
    const css = readFileSync(new URL("./WaitsForSignIn.module.css", import.meta.url), "utf8");
    const root = css.match(/\.root \{[^}]*\}/)?.[0] ?? "";
    expect(root).toContain("overflow-y: auto");
    expect(root).toContain("min-height: 0");
    expect(root).toContain("max-height: 100%");
    expect(css).toMatch(/\.wait \{\s*flex: none;\s*width: 100%;/);
    expect(css).toMatch(/\.wait \{ width: auto; margin: 8px 16px 16px/);
  });
});
