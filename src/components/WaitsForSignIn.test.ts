// src/components/WaitsForSignIn.test.ts — the wait card has a way back when the screen gives one.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
import { WaitsForSignIn, waitCard } from "./WaitsForSignIn";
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

describe("the wait card with the one sign-in", () => {
  it("waitCard: one sign-in: its line, Sign in, the default login; else today's approval and the second sign-in", () => {
    expect(waitCard("Your lead", true)).toEqual({ head: "Waits for your Claude sign-in", line: "Your lead starts by itself after your Claude sign-in.", press: "Sign in", account: "default" });
    expect(waitCard("Your lead", false)).toEqual({ head: "Waits for its sign-in", line: "Your lead needs one more approval. Same plan.", press: "Approve", account: "persistent" });
  });

  it("draws the line and Sign in, and no Approve; also for a wait for a signed-out login", () => {
    for (const login of [false, true]) {
      const html = render(createElement(WaitsForSignIn, { who: "The fleet master", keep: true, login, one: true }));
      expect(html).toContain("The fleet master starts by itself after your Claude sign-in.");
      expect(html).toContain(">Sign in<");
      expect(html).toContain("Waits for your Claude sign-in");
      expect(html).not.toContain("Approve");
      expect(html).not.toContain("log in again");
      expect(html).toContain("Keep it for the fleet master");
    }
  });

  it("with no word of the one sign-in (the first frame, an older server): today's card", () => {
    const html = render(createElement(WaitsForSignIn, { who: "Your lead" }));
    expect(html).toContain("Your lead needs one more approval. Same plan.");
    expect(html).toContain(">Approve<");
    expect(html).not.toContain("after your Claude sign-in");
  });
});
