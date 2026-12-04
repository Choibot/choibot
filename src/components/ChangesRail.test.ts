// src/components/ChangesRail.test.ts — the rail has two toggles (Changes, Docs) and no Plan view:
// an old stored rail.view = "plan" is never read, so the rail shows Changes.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesRail } from "./ChangesRail";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

// The tabs group only (the Review button has its own aria-pressed).
const tabs = (html: string) => html.slice(html.indexOf('aria-label="Inspector"'), html.indexOf("</div>", html.indexOf('aria-label="Inspector"')));
const rail = (o: Partial<React.ComponentProps<typeof ChangesRail>> = {}) =>
  renderToStaticMarkup(createElement(ChangesRail, {
    agentId: "a1", status: "idle", onSelectFile: () => {}, reviewing: false, onToggleReview: () => {},
    docs: false, onToggleDocs: () => {}, worktree: "/w", usage: false, ...o,
  }));

afterEach(() => { vi.unstubAllGlobals(); });

describe("ChangesRail tabs", () => {
  it("has no Plan button and no Plan body", () => {
    const html = rail();
    expect(html).not.toMatch(/>\s*Plan\b/);
    expect(html).not.toContain("No plan yet");
    expect(tabs(html).match(/<button/g)).toHaveLength(2);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Changes/);
  });
  it("a stored rail.view = plan is not read: the rail shows Changes", () => {
    const getItem = vi.fn((k: string) => (k === "rail.view" ? "plan" : null));
    vi.stubGlobal("window", { localStorage: { getItem, setItem: vi.fn() } });
    const html = rail();
    expect(getItem).not.toHaveBeenCalledWith("rail.view");
    expect(html).toMatch(/aria-pressed="true"[^>]*>Changes/);
    expect(html).toContain("No changes yet.");
  });
  it("Docs open: Docs is pressed, Changes is not", () => {
    const html = rail({ docs: true });
    expect(html).toMatch(/aria-pressed="false"[^>]*>Changes/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Docs/);
  });
  it("a workspace agent (no worktree): Changes is a plain label, no button", () => {
    const html = rail({ worktree: undefined, workspace: true });
    expect(html).toContain("Changes");
    expect(tabs(html)).not.toContain("<button");
    expect(html).not.toContain(">Docs<");
  });
});
