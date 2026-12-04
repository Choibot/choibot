// src/components/WidgetFrame.parts.test.ts — a parts widget in the frame: the console draws the parts
// (no iframe, no srcdoc, no bootstrap), the head always shows and names the agent, cards only where the
// frame is on a page, the head's live age (both kinds), the same head words as a page, the actions of the
// parts (on only with the agent's name and a live agent; the send and the step after a run), and the CSS
// of the parts body (it scrolls; no box in a box on a page).
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement, type ReactElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkParts, NOT_SHOWN } from "../../server/widgets/parts";
import { AGENT_GONE, headLine, type PageView as Page } from "../lib/pages";
import { refreshWidget, WidgetApiError, widgetAction, type WidgetInfo } from "../lib/widgets";
import { PageView } from "./PageView";
import { PartsBoundary, useNow } from "./parts/PartsView";
import { frameBody, partsAct, WidgetFrame } from "./WidgetFrame";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));
// The payload the frame saw last (lib/viewCache): each test sets it, so the first render draws the body.
const mem = vi.hoisted(() => ({ seen: null as unknown }));
vi.mock("../lib/viewCache", async (orig) => {
  const real = await orig<typeof import("../lib/viewCache")>();
  return { ...real, agentMemory: () => ({ get: () => mem.seen, set: () => {}, has: () => true, delete: () => {}, deleteWhere: () => {} }) };
});
// The frame's head ticks with the clock of the parts (useNow): a spy on the real hook.
vi.mock("./parts/PartsView", async (orig) => {
  const real = await orig<typeof import("./parts/PartsView")>();
  return { ...real, useNow: vi.fn(real.useNow) };
});
// The send of an action: a spy, no network. The refresh: a spy on the real call (a test stubs fetch).
vi.mock("../lib/widgets", async (orig) => {
  const real = await orig<typeof import("../lib/widgets")>();
  return { ...real, widgetAction: vi.fn(async () => ({ text: "Restarted" })), refreshWidget: vi.fn(real.refreshWidget) };
});
(globalThis as { React?: unknown }).React = React;

// Vitest names a class of a CSS module "_<name>_<hash>". The tests read the plain names.
const plain = (html: string): string => html.replace(/_([A-Za-z]\w*?)_[0-9a-f]{5,}\b/g, "$1");
const render = (el: ReactElement): string => plain((toMarkup as (el: ReactElement) => string)(el));

const DATA_AT = new Date(2026, 11, 1, 14, 2).getTime();
// The clock of each render: 12 s after the last update (a test can set another time).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DATA_AT + 12_000);
});
afterEach(() => {
  vi.useRealTimers();
});
const info = (over: Partial<WidgetInfo> = {}): WidgetInfo => ({
  id: "ledger", kind: "parts", title: "Ledger sync", width: 360, height: 420, chrome: true, autoRefresh: null, order: 0,
  hasRefresh: false, htmlMtime: 1, dataMtime: DATA_AT, kit: null, status: null, ...over,
});
const partsSeen = {
  kind: "parts",
  parts: checkParts({ layout: { columns: 2 }, parts: [{ type: "stats", items: [{ label: "Processed", from: "processed" }] }] }),
  data: { processed: 1204 }, history: [], state: null,
};
const htmlSeen = { kind: "html", html: "<p>sales</p>", data: null, history: [], state: null };
// A parts widget with actions: two buttons and a state part with one act.
const actsSeen = {
  kind: "parts",
  parts: checkParts({ parts: [
    { type: "buttons", title: "Service", items: [{ label: "Deploy", action: "deploy", args: { env: "staging" } }, { label: "Clear cache", action: "clear" }] },
    { type: "state", title: "Sync", value: "running", acts: [{ label: "Restart", action: "restart" }] },
  ] }),
  data: {}, history: [], state: null,
};
// A page of the widget (PageView): agent "sync-watch".
const page = (over: Partial<Page> = {}): Page => ({
  id: "p123456789", agentId: "a1", widgetId: "ledger", title: "Ledger", agentTitle: "sync-watch",
  pinnedAt: 1, device: "laptop", order: 0, agentGone: false, widget: info(), ...over,
});

type FrameOpts = { info?: WidgetInfo; size?: "box" | "large"; agentName?: string; agentGone?: boolean; paged?: boolean };
function frame(seen: unknown, o: FrameOpts = {}): string {
  mem.seen = seen;
  return render(createElement(WidgetFrame, {
    agentId: "a1", info: o.info ?? info(), size: o.size ?? "box", autoActive: false, onChanged: () => {},
    agentName: o.agentName, agentGone: o.agentGone, head: o.paged ? () => createElement("header", null, "page head") : undefined,
  }));
}
function pageView(seen: unknown, p: Page, phone = false): string {
  mem.seen = seen;
  return render(createElement(PageView, { page: p, phone, onBack: () => {}, onOpenAgent: () => {}, onGone: () => {} }));
}
// The head line as shown: the agent's name span (when given), the deleted mark (when the agent is
// deleted), then the time span right after them.
const headText = (html: string): string | undefined => {
  const m = /(?:<span class="agentName"[^>]*>([^<]*)<\/span>)?(?:<span class="deletedMark"[^>]*>([^<]*)<\/span>)?<span class="updated"[^>]*>([^<]*)<\/span>/.exec(html);
  return m ? `${m[1] ?? ""}${m[2] ?? ""}${m[3]}` : undefined;
};
const classOf = (html: string, tag: string, cls: string): string | undefined =>
  [...html.matchAll(new RegExp(`<${tag} class="([^"]*)"`, "g"))].map((m) => m[1]).find((c) => c.split(" ").includes(cls));

describe("frameBody: what the frame's body draws", () => {
  it("the loaded kind when it is the widget's kind; nothing (wait) before a payload or while the kind changes", () => {
    expect(frameBody("parts", "parts")).toBe("parts");
    expect(frameBody("html", "html")).toBe("html");
    expect(frameBody(null, "parts")).toBeNull();
    expect(frameBody(null, "html")).toBeNull();
    // The folder got parts.json: the old html is not drawn again while the parts load.
    expect(frameBody("html", "parts")).toBeNull();
    expect(frameBody("parts", "html")).toBeNull();
  });
});

describe("a parts widget in the frame", () => {
  it("draws the parts with no iframe, no srcdoc and no bootstrap", () => {
    const html = frame(partsSeen);
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("srcdoc");
    expect(html).not.toContain("<script");
    expect(html).toContain(">Processed<");
    expect(html).toContain(">1,204<");
    expect(classOf(html, "div", "partsWrap")).toBe("frameWrap partsWrap");
  });

  it("the strip box and the strip's large view: one layer; a page: its layers", () => {
    const box = frame(partsSeen);
    expect(classOf(box, "div", "root")).toBe("root bare still");
    expect(box).not.toContain("paged");
    const large = frame(partsSeen, { size: "large" });
    expect(classOf(large, "div", "root")).toBe("root bare still");
    expect(large).not.toContain("paged");
    const page = frame(partsSeen, { size: "large", paged: true });
    expect(classOf(page, "div", "root")).toBe("root page roomy");
    expect(classOf(page, "div", "box")).toContain("paged");
    expect(page).toContain(">page head<");
    expect(page).not.toContain("<iframe");
  });

  it("the head shows also with chrome:false, and names the agent", () => {
    const html = frame(partsSeen, { info: info({ chrome: false }), agentName: "sync-watch" });
    expect(html).toContain("<header");
    expect(html).not.toContain("cornerMenu");
    expect(html).toContain(">Ledger sync<");
    expect(headText(html)).toBe("sync-watch · updated 12 s ago");
    // The name is its own span (it does not give way first), with the time after it. The whole line
    // is the tooltip of each part (a part can be cut).
    expect(html).toContain('<span class="agentName" title="sync-watch · updated 12 s ago">sync-watch</span><span class="updated" title="sync-watch · updated 12 s ago"> · updated 12 s ago</span>');
    expect(html).not.toContain("deletedMark");
  });

  it("the folder got parts.json, the html is still the payload: no iframe, the wait line", () => {
    const html = frame(htmlSeen, { info: info({ kind: "parts" }) });
    expect(html).not.toContain("<iframe");
    expect(html).toContain(">Loading…<");
  });

  it("a wrong file: the fixed line in the body", () => {
    const html = frame({ ...partsSeen, parts: checkParts({ parts: [], extra: 1 }) });
    expect(html).toContain(`>${NOT_SHOWN}<`);
    expect(html).not.toContain("<iframe");
  });
});

describe("an html widget in the frame", () => {
  const html = (o: FrameOpts = {}) => frame(htmlSeen, { ...o, info: info({ kind: "html", ...o.info }) });
  it("still draws its iframe, and the head names the agent", () => {
    const out = html({ agentName: "sync-watch" });
    expect(out).toContain("<iframe");
    expect(out).not.toContain("partsWrap");
    expect(headText(out)).toBe("sync-watch · updated 12 s ago");
  });
  it("chrome:false keeps the corner menu and no head", () => {
    const out = html({ info: info({ kind: "html", chrome: false }), agentName: "sync-watch" });
    expect(out).toContain("cornerMenu");
    expect(out).not.toContain("<header");
    expect(out).not.toContain("sync-watch");
  });
  it("with no agent name the head line is as before", () => {
    expect(html()).toContain(">updated 12 s ago<");
    expect(headText(html())).toBe("updated 12 s ago");
    expect(html()).not.toContain("agentName");
  });
});

describe("the box head of a deleted agent's widget", () => {
  it("says x (deleted) · still updates, in words (a phone shows no tooltip); no age, no tick", () => {
    const tick = vi.mocked(useNow);
    tick.mockClear();
    const html = frame(partsSeen, { agentName: "sync-watch", agentGone: true });
    expect(headText(html)).toBe("sync-watch (deleted) · still updates");
    expect(html).not.toContain("updated 12 s ago");
    expect(tick.mock.calls.filter((c) => c[0] === undefined)).toEqual([[undefined, false]]);
  });
  it("(deleted) is its own span after the name, so it never gives way: only the rest of the line can be cut", () => {
    const html = frame(partsSeen, { agentName: "sync-watch", agentGone: true });
    const line = "sync-watch (deleted) · still updates";
    expect(html).toContain(`<span class="agentName" title="${line}">sync-watch</span><span class="deletedMark" title="${line}"> (deleted)</span><span class="updated" title="${line}"> · still updates</span>`);
    const mark = /<span class="deletedMark"[^>]*>([^<]*)<\/span>/.exec(html)?.[1];
    expect(mark?.trim()).toBe("(deleted)");
    expect(headText(html)).toBe(headLine("sync-watch", "", false, true));
  });
  it("no extra line in the body", () => {
    const html = frame(actsSeen, { agentName: "sync-watch", agentGone: true });
    expect(html).not.toContain("The agent is removed.");
    expect(html).not.toContain(`>${AGENT_GONE}<`);
  });
});

describe("the page head and the box head: one wording", () => {
  const pageLine = (p: Page, phone = false): string | undefined => /<span class="subText">([^<]*)<\/span>/.exec(pageView(partsSeen, p, phone))?.[1];
  it("the same text for the same agent and age (a live agent, a deleted agent; desktop and phone)", () => {
    expect(pageLine(page())).toBe("sync-watch · updated 12 s ago");
    expect(pageLine(page())).toBe(headText(frame(partsSeen, { agentName: "sync-watch" })));
    expect(pageLine(page(), true)).toBe(headText(frame(partsSeen, { agentName: "sync-watch" })));
    expect(pageLine(page({ agentGone: true }))).toBe("sync-watch (deleted) · still updates");
    expect(pageLine(page({ agentGone: true }))).toBe(headText(frame(partsSeen, { agentName: "sync-watch", agentGone: true })));
    vi.setSystemTime(DATA_AT + 6 * 60_000 + 5_000);
    expect(pageLine(page())).toBe("sync-watch · updated 6 min ago");
    expect(pageLine(page())).toBe(headText(frame(partsSeen, { agentName: "sync-watch" })));
  });
  it("a page of a deleted agent whose widget is gone: x (deleted)", () => {
    expect(pageLine(page({ agentGone: true, widget: null }))).toBe("sync-watch (deleted)");
  });
});

describe("the age in the box head: from the widget's last update, live", () => {
  it("the head line has the age at the time of the draw (dataMtime; both kinds)", () => {
    vi.setSystemTime(DATA_AT + 6 * 60_000 + 5_000);
    expect(headText(frame(partsSeen, { agentName: "sync-watch" }))).toBe("sync-watch · updated 6 min ago");
    expect(headText(frame(htmlSeen, { info: info({ kind: "html" }), agentName: "sync-watch" }))).toBe("sync-watch · updated 6 min ago");
    // The same widget a little later: a new age (the tick draws the line again).
    vi.setSystemTime(DATA_AT + 2 * 3_600_000);
    expect(headText(frame(partsSeen, { agentName: "sync-watch" }))).toBe("sync-watch · updated 2 h ago");
  });

  it("the last refresh's time wins over data.json's; no update: the name only", () => {
    const status = { at: DATA_AT + 2_000, ok: true, mode: "script" as const };
    expect(headText(frame(partsSeen, { info: info({ status }), agentName: "sync-watch" }))).toBe("sync-watch · updated 10 s ago");
    expect(headText(frame(partsSeen, { info: info({ dataMtime: null }), agentName: "sync-watch" }))).toBe("sync-watch");
  });

  it("the line ticks (the clock of the parts) while it shows an age; no tick with no time", () => {
    const tick = vi.mocked(useNow);
    tick.mockClear();
    frame(partsSeen, { agentName: "sync-watch" });
    expect(tick).toHaveBeenCalledWith(undefined, true);
    tick.mockClear();
    frame(htmlSeen, { info: info({ kind: "html" }) });
    expect(tick).toHaveBeenCalledWith(undefined, true);
    tick.mockClear();
    frame(partsSeen, { info: info({ dataMtime: null }) });
    expect(tick.mock.calls.filter((c) => c[0] === undefined)).toEqual([[undefined, false]]);
  });
});

// ---- the actions of the parts ----

// The open tags of the buttons of the parts (class btn or act; the head's buttons have other classes).
const partButtons = (html: string): string[] => (html.match(/<button[^>]*>/g) ?? []).filter((t) => /class="(?:btn|act)"/.test(t));

describe("the actions of a parts widget in the frame", () => {
  it("with the agent's name and a live agent, the buttons and the act are on", () => {
    const tags = partButtons(frame(actsSeen, { agentName: "sync-watch" }));
    expect(tags).toHaveLength(3);
    for (const tag of tags) expect(tag).not.toContain("disabled");
  });
  it("with no agent name (the pin preview) every control is off", () => {
    for (const o of [{}, { agentName: "" }, { paged: true }]) {
      const tags = partButtons(frame(actsSeen, o));
      expect(tags).toHaveLength(3);
      for (const tag of tags) expect(tag).toContain("disabled");
    }
  });
  it("with a deleted agent every control is off and says why in its title", () => {
    for (const paged of [false, true]) {
      const tags = partButtons(frame(actsSeen, { agentName: "sync-watch", agentGone: true, paged }));
      expect(tags).toHaveLength(3);
      for (const tag of tags) {
        expect(tag).toContain("disabled");
        expect(tag).toContain(`title="${AGENT_GONE}"`);
      }
    }
  });
  it("a page passes its agent: on for a live agent, off for a deleted agent", () => {
    const live = partButtons(pageView(actsSeen, page()));
    expect(live).toHaveLength(3);
    for (const tag of live) expect(tag).not.toContain("disabled");
    const gone = partButtons(pageView(actsSeen, page({ agentGone: true })));
    expect(gone).toHaveLength(3);
    for (const tag of gone) expect(tag).toContain("disabled");
  });
});

describe("partsAct: the send and the step after a run", () => {
  const base = { agentId: "a1", widgetId: "ledger", hasRefresh: false, agentName: "sync-watch", agentGone: false, reload: () => {} };
  const refresh = vi.mocked(refreshWidget);
  // The server's answer to a refresh with no script and no `confirmed`: 428, and nothing runs.
  const needsConfirm = () => new Response(JSON.stringify({ needsConfirm: true, text: "Ask the agent to refresh?" }), { status: 428 });
  beforeEach(() => { refresh.mockClear(); vi.mocked(widgetAction).mockClear(); });
  afterEach(() => { vi.unstubAllGlobals(); });
  it("no agent name: no actions (the controls are off)", () => {
    expect(partsAct({ ...base, agentName: undefined })).toBeUndefined();
    expect(partsAct({ ...base, agentName: "" })).toBeUndefined();
  });
  it("the agent's name and its state go to the controls", () => {
    expect(partsAct(base)).toMatchObject({ agentName: "sync-watch", agentGone: false });
    expect(partsAct({ ...base, agentGone: true })).toMatchObject({ agentGone: true });
  });
  it("send: the action route of this agent and widget, with confirmed: true", async () => {
    const spy = vi.mocked(widgetAction);
    await expect(partsAct(base)?.send("deploy", { env: "staging" })).resolves.toEqual({ text: "Restarted" });
    expect(spy.mock.calls).toEqual([["a1", "ledger", "deploy", { env: "staging" }, { confirmed: true }]]);
  });
  it("after, with a refresh script: one refresh with no confirmed, then the reload", async () => {
    const steps: string[] = [];
    refresh.mockImplementationOnce(async () => { steps.push("refresh"); return { mode: "script", data: {}, status: {} as never }; });
    await partsAct({ ...base, hasRefresh: true, reload: () => { steps.push("reload"); } })?.after();
    expect(steps).toEqual(["refresh", "reload"]);
    expect(refresh.mock.calls).toEqual([["a1", "ledger", {}]]);
    expect(refresh.mock.calls[0][2]).not.toHaveProperty("confirmed");
  });
  it("the request of the refresh after a run has no confirmed in its body", async () => {
    const fetchSpy = vi.fn(async (_u: string, _init?: RequestInit) => needsConfirm());
    vi.stubGlobal("fetch", fetchSpy);
    await partsAct({ ...base, hasRefresh: true })?.after();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [u, init] = fetchSpy.mock.calls[0];
    expect(u).toBe("/api/agents/a1/widgets/ledger/refresh");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toEqual({});
    expect(body).not.toHaveProperty("confirmed");
  });
  it("a 428 from the refresh after a run: no throw, no notice, no other call, and the reload still runs", async () => {
    const fetchSpy = vi.fn(async () => needsConfirm());
    vi.stubGlobal("fetch", fetchSpy);
    const steps: string[] = [];
    await expect(partsAct({ ...base, hasRefresh: true, reload: () => { steps.push("reload"); } })?.after()).resolves.toBeUndefined();
    expect(steps).toEqual(["reload"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(widgetAction)).not.toHaveBeenCalled();
    // The same with the 428 as the error the console's calls throw.
    refresh.mockRejectedValueOnce(new WidgetApiError(428, "failed (428)", { needsConfirm: true }));
    await expect(partsAct({ ...base, hasRefresh: true, reload: () => { steps.push("reload"); } })?.after()).resolves.toBeUndefined();
    expect(steps).toEqual(["reload", "reload"]);
  });
  it("after, with no refresh script: the reload only", async () => {
    const steps: string[] = [];
    await partsAct({ ...base, reload: () => { steps.push("reload"); } })?.after();
    expect(steps).toEqual(["reload"]);
    expect(refresh).not.toHaveBeenCalled();
  });
  it("a failure in after stays in it: a failed refresh still reloads; a failed reload does not throw", async () => {
    const steps: string[] = [];
    refresh.mockRejectedValueOnce(new Error("refresh failed"));
    const failing = partsAct({ ...base, hasRefresh: true, reload: () => { steps.push("reload"); } });
    await expect(failing?.after()).resolves.toBeUndefined();
    expect(steps).toEqual(["reload"]);
    refresh.mockResolvedValueOnce({ mode: "agent" });
    const badReload = partsAct({ ...base, hasRefresh: true, reload: () => { throw new Error("reload failed"); } });
    await expect(badReload?.after()).resolves.toBeUndefined();
  });
});

// ---- the CSS of the parts body ----

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const strip = read("./WidgetStrip.module.css");
const pageCss = read("./PageView.module.css");
const blocks = (css: string): { sel: string; body: string }[] => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
const rule = (css: string, sel: string): string => blocks(css).filter((b) => b.sel.split(",").some((x) => x.trim() === sel)).map((b) => `${b.body};`).join("\n");
const decl = (block: string, prop: string): string | undefined => new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+?)\\s*(?:;|$)`).exec(block)?.[1];

describe("the CSS of the box head", () => {
  it("the agent's name does not give way first: the time, then the title do; the name takes half of the head at most", () => {
    const name = rule(strip, ".agentName");
    expect(decl(name, "flex")).toBe("none");
    expect(decl(name, "max-width")).toBe("50%");
    expect(decl(name, "text-overflow")).toBe("ellipsis");
    expect(decl(name, "white-space")).toBe("nowrap");
    expect(decl(rule(strip, ".title"), "flex")).toBe("1 1 auto");
    expect(decl(rule(strip, ".updated"), "flex")).toBe("0 100 auto");
  });
  it("the deleted mark never gives way and is not cut; it has the look of the name (no new colour)", () => {
    const mark = rule(strip, ".deletedMark");
    const name = rule(strip, ".agentName");
    expect(decl(mark, "flex")).toBe("none");
    expect(decl(mark, "white-space")).toBe("nowrap");
    expect(decl(mark, "max-width")).toBeUndefined();
    expect(decl(mark, "overflow")).toBeUndefined();
    expect(decl(mark, "color")).toBe(decl(name, "color"));
    expect(decl(mark, "font-size")).toBe(decl(name, "font-size"));
  });
});

describe("the CSS of the parts body", () => {
  it("the body scrolls", () => {
    expect(decl(rule(strip, ".partsWrap"), "overflow")).toBe("auto");
  });
  it("the line of a widget that cannot be shown is in the parts' root (its room), with no rule of its own here", () => {
    const b = new PartsBoundary({ children: null, resetKey: "a", cards: false });
    b.state = { failed: true };
    expect(render(b.render() as ReactElement)).toBe(`<div class="root bare"><p class="note">${NOT_SHOWN}</p></div>`);
    const paged = new PartsBoundary({ children: null, resetKey: "a", cards: true });
    paged.state = { failed: true };
    expect(render(paged.render() as ReactElement)).toBe(`<div class="root page"><p class="note">${NOT_SHOWN}</p></div>`);
    expect(strip).not.toMatch(/\.partsWrap\s*>/);
  });
  it("on a page: no border, no fill, no margin and no room of its own; the view is as tall as the page or more", () => {
    const paged = rule(strip, ".paged .partsWrap");
    expect(decl(paged, "border")).toBe("none");
    expect(decl(paged, "background")).toBe("transparent");
    expect(decl(paged, "margin")).toBe("0");
    expect(decl(paged, "padding")).toBeUndefined();
    expect(decl(paged, "overflow")).toBe("auto");
    expect(decl(paged, "display")).toBe("grid");
    expect(decl(paged, "grid-template-columns")).toBe("minmax(0, 1fr)");
    // After the frame rule of a page, so it wins over its border and margin.
    expect(strip.indexOf(".paged .partsWrap {")).toBeGreaterThan(strip.indexOf(".paged .frameWrap {"));
    // The notice over it goes to the edges too, with its text in line with the header.
    const notice = rule(strip, ".paged .notice:has(+ .partsWrap)");
    expect(decl(notice, "margin")).toBe("0");
    expect(decl(notice, "padding")).toBe("6px 18px");
  });
  it("the room inside the layers: the 18 px left edge of the header, 12 px at the sides under 560 px", () => {
    const page = rule(pageCss, ".page");
    expect(decl(page, "--page-parts-top")).toBe("12px");
    expect(decl(page, "--page-parts-side")).toBe("18px");
    expect(decl(page, "--page-parts-bottom")).toBe("var(--page-gap-bottom)");
    expect(decl(rule(pageCss, ".head"), "padding")).toBe("0 12px 0 18px");
    const narrow = rule(/@media \(max-width: 559px\)\s*\{([\s\S]*?\})\s*\}/.exec(pageCss)?.[1] ?? "", ".page");
    expect(decl(narrow, "--page-parts-side")).toBe("12px");
    expect(decl(narrow, "--page-parts-bottom")).toBe("12px");
    // The old name is gone from each file.
    expect(pageCss + strip).not.toContain("--page-parts-gap");
  });
});
