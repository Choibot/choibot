// src/components/PinPreview.test.ts — a pin ticket in the Queue: the ask line, the live widget in a
// frame with no menu of its own (no Remove, no Pin), a widget that is gone, and the two buttons
// Pin · No with the text of a refusal at them.
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { detailActions } from "../lib/queueDetail";
import { PAGE_POLICY, type WidgetInfo } from "../lib/widgets";
import { NO_WIDGET_TEXT, PinButtonsView, PinFrame, PinPreview, pinHead, wholeHeight } from "./PinPreview";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));
// A frame seen before: the first render draws the frame itself (no "Loading…").
vi.mock("../lib/viewCache", async (orig) => {
  const real = await orig<typeof import("../lib/viewCache")>();
  const seen = { kind: "html", html: "<p>sales</p>", data: null, history: [], state: null };
  return { ...real, agentMemory: () => ({ get: () => seen, set: () => {}, has: () => true, delete: () => {}, deleteWhere: () => {} }) };
});
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const item = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q1", kind: "question", agentId: "agent-5f2a91c0", createdBy: { agentId: "agent-5f2a91c0", kind: "worker" }, repo: "workspace", area: "workspace",
  title: "Keep Shop numbers?", body: "The day's sales, live.", blocking: true, status: "open", answerSeq: 0, history: [], createdAt: 1, updatedAt: 1,
  pin: { widget: "sales" }, ...o,
} as QueueItem);
const widget = (over: Partial<WidgetInfo> = {}): WidgetInfo => ({
  id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
  hasRefresh: true, htmlMtime: 1, dataMtime: Date.now() - 2 * 60_000, kit: null, status: null, ...over,
});
// The document of the frame, as the browser reads it from the srcdoc attribute.
const srcdocOf = (html: string): string => {
  const m = /srcdoc="([^"]*)"/i.exec(html);
  if (!m) throw new Error("no srcdoc");
  return m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
};
const POLICY_META = `<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">`;
const cls = { b: "b", pri: "pri", key: "key", err: "err", acts: "acts" };
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]+)/g)].map((m) => m[1]);

describe("the ask of a pin ticket", () => {
  it("the head line names the agent", () => {
    expect(pinHead("Shop numbers")).toBe('Agent "Shop numbers" asks: pin this page?');
    const html = render(createElement(PinPreview, { item: item(), phone: false, agentTitle: "Shop numbers" }));
    expect(html).toContain(">Agent &quot;Shop numbers&quot; asks: pin this page?<");
  });

  it("the first render: the place of the frame waits at its height; the summary follows", () => {
    const html = render(createElement(PinPreview, { item: item(), phone: true, agentTitle: "Shop numbers" }, createElement("p", null, "The day's sales, live.")));
    expect(html).toContain("data-pin-frame");
    expect(html).toContain(">Loading…<");
    expect(html.indexOf("Loading…")).toBeLessThan(html.indexOf("The day&#x27;s sales, live."));
  });

  it("the live widget: a sandboxed frame at the size of a page, with no menu of its own", () => {
    const html = render(createElement(PinFrame, { agentId: "a1", look: { state: "ok", info: widget() }, visible: true, onChanged: () => {} }));
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("Widget menu");
    expect(html).not.toContain("Remove");
    expect(html).not.toContain("Pin to the sidebar");
  });

  it("the live widget has the page policy, as a page has", () => {
    const html = render(createElement(PinFrame, { agentId: "a1", look: { state: "ok", info: widget() }, visible: true, onChanged: () => {} }));
    expect(srcdocOf(html).startsWith(`${POLICY_META}<script>`)).toBe(true);
  });

  it("a widget that is gone: one quiet line, no frame", () => {
    const html = render(createElement(PinFrame, { agentId: "a1", look: { state: "gone" }, visible: true, onChanged: () => {} }));
    expect(NO_WIDGET_TEXT).toBe("No such widget.");
    expect(html).toContain(">No such widget.<");
    expect(html).not.toContain("<iframe");
  });
});

describe("the height of the frame", () => {
  const frame = (o: Partial<WidgetInfo>, phone = false) => render(createElement(PinFrame, { agentId: "a1", look: { state: "ok", info: widget(o) }, visible: true, phone, onChanged: () => {} }));

  it("a page of parts: the frame follows its content (up to the limit of the CSS)", () => {
    expect(frame({ kind: "parts" })).toMatch(/data-pin-frame="" data-fit=""/);
    expect(frame({ kind: "parts" }, true)).toMatch(/data-pin-frame="" data-fit="" data-phone=""/);
  });

  it("a page of html (a frame with no height of its own) and a wait keep the fixed height", () => {
    expect(frame({ kind: "html" })).not.toContain("data-fit");
    expect(render(createElement(PinFrame, { agentId: "a1", look: { state: "loading" }, visible: true, onChanged: () => {} }))).not.toContain("data-fit");
  });

  it("a page taller than the limit ends at the last whole row or part that fits", () => {
    // The ends of a stat card (88), the head of a table (176) and its rows, from the frame's top.
    const ends = [88, 176, 214, 252, 290, 328, 366, 404, 442, 480, 496];
    expect(wholeHeight(360, ends)).toBe(328);
    expect(wholeHeight(366, ends)).toBe(366);
    // A part of a pixel over the limit still counts as whole; more does not.
    expect(wholeHeight(366, [88, 366.4])).toBe(366.4);
    expect(wholeHeight(366, [88, 367])).toBe(88);
    expect(wholeHeight(500, ends)).toBe(496);
  });

  it("the CSS: a frame with drawn parts has no fixed height, and a limit; a frame that waits keeps 360 px", () => {
    const css = readFileSync(new URL("./PinPreview.module.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const body = (sel: string): string => new RegExp(`(?:^|[},])\\s*${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(?:,[^{]*)?\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    expect(body(".frame")).toMatch(/height:\s*360px/);
    expect(body(".fit:has([data-part])")).toMatch(/height:\s*auto;\s*max-height:\s*clamp\(/);
    expect(body(".phone .fit:has([data-part])")).toMatch(/height:\s*auto;\s*max-height:\s*60vh/);
    // The widget's box can be less high than the frame, and it scrolls in the frame at the limit.
    expect(body(".fit:has([data-part]) > div")).toMatch(/height:\s*auto;\s*min-height:\s*0/);
    // No rule gives a frame of parts another height before its parts are drawn.
    expect(css).not.toMatch(/\.fit\s*[{,]/);
  });

  it("nothing whole fits: the limit stays", () => {
    expect(wholeHeight(360, [400, 800])).toBeNull();
    expect(wholeHeight(360, [])).toBeNull();
  });
});

describe("Pin and No", () => {
  const view = (o: { busy?: boolean; error?: string | null; keys?: boolean; readOnly?: boolean } = {}) => render(createElement(PinButtonsView, {
    actions: detailActions(item(), o.readOnly ?? false), busy: o.busy ?? false, error: o.error ?? null, keys: o.keys ?? true, cls, onAnswer: () => {},
  }));

  it("desktop: Pin then No, with the keys p and n", () => {
    const html = view();
    expect(buttons(html)).toEqual(["Pin", "No"]);
    expect(html).toContain('<kbd class="key">p</kbd>');
    expect(html).toContain('<kbd class="key">n</kbd>');
    expect(html).not.toContain("Snooze");
    expect(html).not.toContain("Withdraw");
  });

  it("a phone: no key hints", () => {
    expect(view({ keys: false })).not.toContain("<kbd");
  });

  it("a refusal: its text shows at the buttons", () => {
    const html = view({ error: "You have 12 pages. Unpin one first." });
    expect(html).toContain('role="alert"');
    expect(html).toContain(">You have 12 pages. Unpin one first.<");
  });

  it("while the answer runs: both buttons wait", () => {
    expect(view({ busy: true }).match(/disabled=""/g)).toHaveLength(2);
  });

  it("read-only: no buttons", () => {
    expect(view({ readOnly: true })).toBe("");
  });
});
