// src/components/AllPages.test.ts — the view "All pages": the two groups and their order, the row
// line, the one action of a row, and the 12 limit.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FULL_ERR, type OtherPage, type PageView as Page } from "../lib/pages";
import type { WidgetInfo } from "../lib/widgets";
import { AllPages } from "./AllPages";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const NOW = 1_000_000_000;
const widget = (over: Partial<WidgetInfo> = {}): WidgetInfo => ({
  id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
  hasRefresh: true, htmlMtime: NOW - 60 * 60_000, dataMtime: NOW - 2 * 60_000, kit: null, status: null, ...over,
});
const page = (n: number, over: Partial<Page> = {}): Page => ({
  id: `p00000000${n}`.slice(-10), agentId: "a1", widgetId: `w${n}`, title: `Page ${n}`, agentTitle: "Shop numbers",
  pinnedAt: n, device: "laptop", order: n, agentGone: false, widget: widget({ id: `w${n}` }), ...over,
});
const other = (agentId: string, id: string, title: string, over: Partial<WidgetInfo> = {}): OtherPage =>
  ({ agentId, agentTitle: agentId === "a2" ? "Ads" : "Shop numbers", widget: widget({ id, title, ...over }) });
const view = (list: Page[], others: OtherPage[]) =>
  renderToStaticMarkup(createElement(AllPages, { list, others, now: NOW, onOpen: () => {}, onOpenWidget: () => {} }));
const rowKeys = (html: string) => [...html.matchAll(/data-page-row="([^"]+)"/g)].map((m) => m[1]);
const sections = (html: string) => [...html.matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map((m) => m[1]);

describe("All pages", () => {
  it("the pinned pages in their order, then the widgets that are not pinned in the server's order", () => {
    const html = view([page(2), page(1)], [other("a2", "new", "New"), other("a1", "old", "Old")]);
    expect(sections(html)).toEqual(["Pinned", "Not pinned"]);
    expect(rowKeys(html)).toEqual(["p000000002", "p000000001", "a2/new", "a1/old"]);
  });

  it("a row: the title, the agent, the update time, and one action (Unpin for a pin, Pin for the others)", () => {
    const html = view([page(1)], [other("a2", "ads", "Ad spend", { dataMtime: null, htmlMtime: NOW - 3 * 60 * 60_000 })]);
    expect(html).toContain("Page 1");
    expect(html).toContain(">Shop numbers · updated 2 min ago<");
    expect(html).toContain("Ad spend");
    expect(html).toContain(">Ads · updated 3 h ago<");
    expect(html).not.toContain("by agent");
    expect([...html.matchAll(/>(Pin|Unpin)<\/button>/g)].map((m) => m[1])).toEqual(["Unpin", "Pin"]);
  });

  it("a row of a deleted agent: (deleted) · still updates; its widget gone: (deleted)", () => {
    const html = view([page(1, { agentGone: true }), page(2, { agentGone: true, widget: null })], []);
    expect(html).toContain(">Shop numbers (deleted) · still updates<");
    expect(html).toContain(">Shop numbers (deleted)<");
  });

  it("an age under a minute in seconds, as in the page head", () => {
    const html = view([page(1, { widget: widget({ id: "w1", dataMtime: NOW - 12_000 }) })], []);
    expect(html).toContain(">Shop numbers · updated 12 s ago<");
  });

  it("a widget that is in the pinned list shows only as a pin", () => {
    const html = view([page(1)], [other("a1", "w1", "Page 1"), other("a2", "ads", "Ad spend")]);
    expect(rowKeys(html)).toEqual(["p000000001", "a2/ads"]);
  });

  it("with no pin: only the group of the other widgets", () => {
    const html = view([], [other("a2", "ads", "Ad spend")]);
    expect(sections(html)).toEqual(["Not pinned"]);
  });

  it("with 12 pages, Pin is off and one line says why; Unpin stays on", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => page(i + 1));
    const html = view(twelve, [other("a2", "ads", "Ad spend")]);
    expect(html).toContain(FULL_ERR);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Pin<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Unpin<\/button>/);
  });

  it("with 11 pages, Pin is on and there is no line", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => page(i + 1));
    const html = view(eleven, [other("a2", "ads", "Ad spend")]);
    expect(html).not.toContain(FULL_ERR);
    expect(html).not.toMatch(/disabled=""[^>]*>Pin</);
  });
});
