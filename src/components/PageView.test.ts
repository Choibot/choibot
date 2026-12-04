// src/components/PageView.test.ts — the header of a pinned page and its ⋯ menu: a live agent, a
// deleted agent (no "Open the agent"), and a page whose widget is gone (only Unpin). Also the end
// of a rename, and the ask before the Unpin of a page whose agent is deleted.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FULL_ERR, type OtherPage, type PageView as Page } from "../lib/pages";
import { PAGE_POLICY, type WidgetInfo } from "../lib/widgets";
import { DELETE_ASK, DeleteAsk, GONE_TEXT, nameEnd, PageMenu, PageView } from "./PageView";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));
// A frame seen before: the first render draws the frame itself (no "Loading…").
vi.mock("../lib/viewCache", async (orig) => {
  const real = await orig<typeof import("../lib/viewCache")>();
  const seen = { kind: "html", html: "<p>sales</p>", data: null, history: [], state: null };
  return { ...real, agentMemory: () => ({ get: () => seen, set: () => {}, has: () => true, delete: () => {}, deleteWhere: () => {} }) };
});
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const widget = (over: Partial<WidgetInfo> = {}): WidgetInfo => ({
  id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
  hasRefresh: true, htmlMtime: 1, dataMtime: Date.now() - 2 * 60_000, kit: null, status: null, ...over,
});
const page = (over: Partial<Page> = {}): Page => ({
  id: "p123456789", agentId: "a1", widgetId: "sales", title: "Sales today", agentTitle: "Shop numbers",
  pinnedAt: 1, device: "laptop", order: 0, agentGone: false, widget: widget(), ...over,
});
const view = (p: Page, phone = false) => renderToStaticMarkup(createElement(PageView, { page: p, phone, onBack: () => {}, onOpenAgent: () => {}, onGone: () => {} }));
const menu = (p: Page) => renderToStaticMarkup(createElement(PageMenu, { page: p, onRename: () => {}, onOpenAgent: () => {}, onUnpin: () => {} }));
// The document of the frame, as the browser reads it from the srcdoc attribute.
const srcdocOf = (html: string): string => {
  const m = /srcdoc="([^"]*)"/i.exec(html);
  if (!m) throw new Error("no srcdoc");
  return m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
};
const POLICY_META = `<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">`;
const items = (html: string) => [...html.matchAll(/role="menuitem"[^>]*>([^<]+)</g)].map((m) => m[1]);

describe("the header of a page", () => {
  it("a live agent: the title, the agent's name and the time of the update, ⟳ and ⋯", () => {
    const html = view(page());
    expect(html).toContain(">Sales today<");
    expect(html).toContain(">Shop numbers · updated 2 min ago<");
    expect(html).not.toContain("by agent");
    expect(html).toContain('aria-label="Refresh"');
    expect(html).toContain('aria-label="Page menu"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(items(menu(page()))).toEqual(["Rename", "Open the agent", "Unpin"]);
  });

  it("the frame of a page has the page policy before the widget", () => {
    expect(srcdocOf(view(page())).startsWith(`${POLICY_META}<script>`)).toBe(true);
    expect(srcdocOf(view(page())).endsWith("</script><p>sales</p>")).toBe(true);
  });

  it("a deleted agent: (deleted) · still updates, and no Open the agent in the menu", () => {
    const p = page({ agentGone: true });
    const html = view(p);
    expect(html).toContain(">Shop numbers (deleted) · still updates<");
    expect(view(p, true)).toContain(">Shop numbers (deleted) · still updates<");
    expect(html).not.toContain("updated 2 min ago");
    const m = menu(p);
    expect(m).not.toContain("Open the agent");
    expect(items(m)).toEqual(["Rename", "Unpin"]);
  });

  it("a gone widget: one line in the body, and only Unpin", () => {
    for (const p of [page({ widget: null, agentGone: true }), page({ widget: null })]) {
      const html = view(p);
      expect(html).toContain(">Sales today<");
      expect(html).toContain(GONE_TEXT);
      expect(GONE_TEXT).toBe("The widget of this page is gone.");
      expect(html).not.toContain("<iframe");
      expect(html).not.toContain('aria-label="Refresh"');
      expect(items(menu(p))).toEqual(["Unpin"]);
    }
  });

  it("the phone: the same header with the back arrow", () => {
    const html = view(page(), true);
    expect(html).toContain('aria-label="Back"');
    expect(html).toContain(">Sales today<");
    expect(html).toContain(">Shop numbers · updated 2 min ago<");
    expect(view(page())).not.toContain('aria-label="Back"');
  });
});

describe("the end of a rename", () => {
  it("Enter or a blur saves a changed, valid name (trimmed)", () => {
    for (const by of ["enter", "blur"] as const) {
      expect(nameEnd("  Sales this week ", "Sales today", by)).toEqual({ kind: "save", title: "Sales this week" });
    }
  });

  it("the same name closes with no save", () => {
    for (const by of ["enter", "blur"] as const) expect(nameEnd(" Sales today ", "Sales today", by)).toEqual({ kind: "close" });
  });

  it("an empty name: a blur closes quietly, Enter shows the error and keeps the input", () => {
    expect(nameEnd("   ", "Sales today", "blur")).toEqual({ kind: "close" });
    expect(nameEnd("   ", "Sales today", "enter")).toEqual({ kind: "error" });
  });

  it("a refused name keeps the input with its text on Enter and on a blur", () => {
    for (const by of ["enter", "blur"] as const) {
      expect(nameEnd("Sales\ttoday", "Sales today", by)).toEqual({ kind: "error" });
      expect(nameEnd("x".repeat(81), "Sales today", by)).toEqual({ kind: "error" });
    }
  });
});

describe("the ask before the Unpin of a page whose agent is deleted", () => {
  it("one line, then Delete and Keep", () => {
    const html = renderToStaticMarkup(createElement(DeleteAsk, { onDelete: () => {}, onKeep: () => {} }));
    expect(DELETE_ASK).toBe("Unpin and delete this page? Its agent is deleted.");
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain(">Unpin and delete this page? Its agent is deleted.<");
    expect([...html.matchAll(/<button[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual(["Delete", "Keep"]);
  });
});

describe("a widget that is not pinned (from All pages)", () => {
  const other = (over: Partial<WidgetInfo> = {}): OtherPage => ({ agentId: "a2", agentTitle: "Ads", widget: widget({ id: "ads", title: "Ad spend", ...over }) });
  const open = (o: OtherPage, full = false, phone = false) =>
    renderToStaticMarkup(createElement(PageView, { other: o, full, phone, onBack: () => {}, onOpenAgent: () => {}, onGone: () => {} }));

  it("opens at full size with the page's frame policy and sandbox, and Pin in the header", () => {
    const html = open(other());
    expect(html).toContain("Ad spend");
    expect(html).toContain(">Ads · updated 2 min ago<");
    expect(html).toMatch(/<button[^>]*>Pin<\/button>/);
    expect(html).not.toContain(FULL_ERR);
    expect(srcdocOf(html)).toContain(POLICY_META);
    expect(html).toMatch(/<iframe[^>]*sandbox="allow-scripts"/);
    expect(html).toContain('data-other-page="a2/ads"');
  });

  it("with 12 pages, Pin is off and one line says why", () => {
    const html = open(other(), true);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Pin<\/button>/);
    expect(html).toContain(FULL_ERR);
  });

  it("the phone has the same Pin and the same policy", () => {
    const html = open(other(), false, true);
    expect(html).toMatch(/<button[^>]*>Pin<\/button>/);
    expect(srcdocOf(html)).toContain(POLICY_META);
  });
});
