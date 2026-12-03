// src/components/WidgetFrame.test.ts — the words of the Pin item and of the notice under a frame's
// header: the Pin item in each state, the refusal at 12 pages, the refusal of Remove for a pinned
// widget, and the line of a deleted agent. Also the document of a frame with a policy and with none
// (the strip).
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { pinStateOf, type PageView as Page } from "../lib/pages";
import type { WidgetInfo } from "../lib/widgets";
import { FrameNotice, PinItem, pinRefusal, removeRefusal, replyNotice, WidgetFrame } from "./WidgetFrame";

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

const page = (n: number): Page => ({
  id: `p${String(n).padStart(9, "0")}`, agentId: "a1", widgetId: `w${n}`, title: `Page ${n}`, agentTitle: "Shop numbers",
  pinnedAt: 1, device: "laptop", order: n, agentGone: false, widget: null,
});
const item = (state: "off" | "pinned" | "full") => renderToStaticMarkup(createElement(PinItem, { state, onPin: () => {}, onUnpin: () => {} }));
const notice = (text: string) => renderToStaticMarkup(createElement(FrameNotice, { text }));

describe("the Pin item of a widget", () => {
  it("off: Pin to the sidebar; pinned: Pinned · Unpin", () => {
    expect(item("off")).toBe('<button type="button" role="menuitem">Pin to the sidebar</button>');
    expect(item("pinned")).toBe('<button type="button" role="menuitem">Pinned · Unpin</button>');
    expect(pinRefusal("off")).toBeNull();
    expect(pinRefusal("pinned")).toBeNull();
  });

  it("at 12 pages: the item still says Pin, and the press shows the refusal under the header", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => page(i + 1));
    const state = pinStateOf(twelve, "a1", "sales");
    expect(state).toBe("full");
    expect(item(state)).toContain(">Pin to the sidebar<");
    const text = pinRefusal(state);
    expect(text).toBe("You have 12 pages. Unpin one first.");
    expect(notice(text ?? "")).toContain(">You have 12 pages. Unpin one first.<");
  });

  it("a widget that has a page is pinned, also at 12 pages; under 12 pages it is off", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => page(i + 1));
    expect(pinStateOf(twelve, "a1", "w3")).toBe("pinned");
    expect(pinStateOf(twelve.slice(0, 11), "a1", "sales")).toBe("off");
    expect(pinStateOf([], "a1", "sales")).toBe("off");
  });
});

describe("the Remove item of a widget", () => {
  it("a pinned widget: the press shows the refusal at once, with no confirm", () => {
    const text = removeRefusal("pinned");
    expect(text).toBe("Unpin this page first.");
    expect(notice(text ?? "")).toContain(">Unpin this page first.<");
  });

  it("a widget that is not pinned, also at 12 pages or with no Pin item: the confirm comes", () => {
    expect(removeRefusal("off")).toBeNull();
    expect(removeRefusal("full")).toBeNull();
    expect(removeRefusal(undefined)).toBeNull();
  });
});

describe("the notice of a deleted agent", () => {
  it("a refused call of a page whose agent is deleted shows its line under the header", () => {
    const text = replyNotice({ ok: false, error: "The agent of this page is deleted." });
    expect(text).toBe("The agent of this page is deleted.");
    expect(notice(text ?? "")).toContain(">The agent of this page is deleted.<");
  });

  it("any other reply shows no line", () => {
    expect(replyNotice({ ok: true })).toBeNull();
    expect(replyNotice({ ok: false, error: "No such widget." })).toBeNull();
  });
});

describe("the document of a frame", () => {
  const info: WidgetInfo = {
    id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
    hasRefresh: true, htmlMtime: 1, dataMtime: 2, status: null,
  };
  const frame = (policy?: string) => renderToStaticMarkup(createElement(WidgetFrame, {
    agentId: "a1", info, size: "box", autoActive: false, onChanged: () => {}, policy,
  }));
  const srcdoc = (html: string) => /srcdoc="([^"]*)"/i.exec(html)?.[1] ?? "";
  it("a policy goes first, before the bootstrap", () => {
    expect(srcdoc(frame("default-src 'none'"))).toMatch(/^&lt;meta http-equiv=&quot;Content-Security-Policy&quot; content=&quot;default-src &#x27;none&#x27;&quot;&gt;&lt;script&gt;/);
  });
  it("with no policy (the strip): the widget's own html after the bootstrap, nothing more", () => {
    const doc = srcdoc(frame());
    expect(doc).toMatch(/^&lt;script&gt;/);
    expect(doc).toMatch(/&lt;\/script&gt;&lt;p&gt;sales&lt;\/p&gt;$/);
    expect(doc).not.toContain("Content-Security-Policy");
  });
});
