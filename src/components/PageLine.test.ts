// src/components/PageLine.test.ts — the line under a page's title: the text of lib/pages byLine, and a
// draw each second only while it shows an age.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { byLine, updatedAgo, type PageView as Page } from "../lib/pages";
import type { WidgetInfo } from "../lib/widgets";
import { PageLine } from "./PageLine";
import { useNow } from "./parts/PartsView";

// The clock of the line: a spy on the real hook.
vi.mock("./parts/PartsView", async (orig) => {
  const real = await orig<typeof import("./parts/PartsView")>();
  return { ...real, useNow: vi.fn(real.useNow) };
});
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const NOW = 1_000_000_000;
const widget: WidgetInfo = {
  id: "sales", kind: "parts", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
  hasRefresh: false, htmlMtime: NOW - 60 * 60_000, dataMtime: NOW - 12_000, kit: null, status: null,
};
type Shown = Pick<Page, "agentTitle" | "agentGone" | "widget">;
const live: Shown = { agentTitle: "Shop numbers", agentGone: false, widget };
const line = (page: Shown, lastAt: number | null, asked = false, now: number | undefined = NOW): string =>
  render(createElement(PageLine, { page, lastAt, asked, now }));

describe("PageLine", () => {
  it("the same text as byLine: an age, no update yet, asked, a deleted agent, a widget that is gone", () => {
    const cases: [Shown, number | null, boolean][] = [
      [live, NOW - 12_000, false],
      [live, NOW - 6 * 60_000, false],
      [live, null, false],
      [live, NOW - 12_000, true],
      [{ ...live, agentGone: true }, NOW - 12_000, false],
      [{ ...live, agentGone: true, widget: null }, null, false],
      [{ ...live, widget: null }, null, false],
    ];
    for (const [page, lastAt, asked] of cases) {
      expect(line(page, lastAt, asked)).toBe(byLine(page, page.widget ? updatedAgo(lastAt, NOW) : null, asked));
    }
    expect(line(live, NOW - 12_000)).toBe("Shop numbers · updated 12 s ago");
  });
  it("draws again each second only while it shows an age", () => {
    const tick = vi.mocked(useNow);
    const ticks = (page: Shown, lastAt: number | null, asked = false): boolean[] => {
      tick.mockClear();
      line(page, lastAt, asked, undefined);
      return tick.mock.calls.map((c) => c[1]);
    };
    expect(ticks(live, NOW - 12_000)).toEqual([true]);
    expect(ticks(live, null)).toEqual([false]);
    expect(ticks(live, NOW - 12_000, true)).toEqual([false]);
    expect(ticks({ ...live, agentGone: true }, NOW - 12_000)).toEqual([false]);
    expect(ticks({ ...live, widget: null }, null)).toEqual([false]);
  });
});
