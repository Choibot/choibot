import { describe, expect, it } from "vitest";
import * as store from "../../server/pages/store";
import * as widgetsApi from "../../server/widgets/api";
import { AGENT_GONE, UNPIN_FIRST, FULL_ERR, MAX_PAGES, NAME_ERR, PAGE_ID_RE, PagesOff, TITLE_MAX, allCount, byLine, headLine, headParts, keepLine, othersOf, shownOf, updatedAt, type OtherPage, dragLeaveRow, dragOverRow, dropOnRow, dropSide, listPages, moveTo, pageFailed, pageName, pageOf, patchPage, pinPage, updatedAgo, type PageDrag, type PageView } from "./pages";
import type { WidgetInfo } from "./widgets";

const widget = (over: Partial<WidgetInfo> = {}): WidgetInfo => ({
  id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
  hasRefresh: true, htmlMtime: 1, dataMtime: 2, kit: null, status: null, ...over,
});
const page = (over: Partial<PageView> = {}): PageView => ({
  id: "p123456789", agentId: "a1", widgetId: "sales", title: "Sales today", agentTitle: "Shop numbers",
  pinnedAt: 1, device: "laptop", order: 0, agentGone: false, widget: widget(), ...over,
});
const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const deps = (r: Response) => ({ fetch: async () => r, storage: null });

describe("the constants", () => {
  it("are the server's own", () => {
    expect(MAX_PAGES).toBe(store.MAX_PAGES);
    expect(PAGE_ID_RE.source).toBe(store.PAGE_ID_RE.source);
    expect(FULL_ERR).toBe(store.FULL_ERR);
    expect(TITLE_MAX).toBe(store.TITLE_MAX);
    expect(NAME_ERR).toBe(store.NAME_ERR);
    expect(AGENT_GONE).toBe(widgetsApi.AGENT_GONE);
    expect(UNPIN_FIRST).toBe(widgetsApi.UNPIN_FIRST);
  });
});

describe("pageName", () => {
  it("gives the same answer as the server's pageTitle", () => {
    for (const v of ["Sales", "  Sales today  ", "", "   ", "x".repeat(80), "x".repeat(81), " ".repeat(5) + "x".repeat(80), "a\tb", "a\nb", "a\u007fb", "Ünïcode · ok"]) {
      expect(pageName(v)).toBe(store.pageTitle(v));
    }
  });
});

describe("byLine: the line under a page's title", () => {
  it("a live agent: the console's name of the agent, then the age of the last update", () => {
    expect(byLine(page(), "12 s ago")).toBe("Shop numbers · updated 12 s ago");
    expect(byLine(page(), "2 min ago")).toBe("Shop numbers · updated 2 min ago");
  });
  it("a live agent that was asked for new data: asked agent…", () => {
    expect(byLine(page(), "12 s ago", true)).toBe("Shop numbers · asked agent…");
  });
  it("a live agent with no update yet: its name only", () => {
    expect(byLine(page(), null)).toBe("Shop numbers");
    expect(byLine(page(), "")).toBe("Shop numbers");
  });
  it("a deleted agent: its last name, (deleted), and that the page still updates; never asked", () => {
    expect(byLine(page({ agentGone: true }), "12 s ago")).toBe("Shop numbers (deleted) · still updates");
    expect(byLine(page({ agentGone: true }), null)).toBe("Shop numbers (deleted) · still updates");
    expect(byLine(page({ agentGone: true }), "12 s ago", true)).toBe("Shop numbers (deleted) · still updates");
  });
  it("a deleted agent whose widget is gone: no update part", () => {
    expect(byLine(page({ agentGone: true, widget: null }), null)).toBe("Shop numbers (deleted)");
    expect(byLine(page({ agentGone: true, widget: null }), "12 s ago", true)).toBe("Shop numbers (deleted)");
  });
  it("the old words are gone", () => {
    expect(byLine(page(), "12 s ago")).not.toContain("by agent");
    expect(byLine(page({ agentGone: true }), null)).not.toContain('"');
  });
});

describe("headLine: the line of the box head after the title (the words of byLine)", () => {
  it("the agent's name first, then the update", () => {
    expect(headLine("sync-watch", "12 s ago", false)).toBe("sync-watch · updated 12 s ago");
    expect(headLine("sync-watch", "6 min ago", false)).toBe("sync-watch · updated 6 min ago");
  });
  it("asked agent…, no update yet, no name", () => {
    expect(headLine("sync-watch", "6 min ago", true)).toBe("sync-watch · asked agent…");
    expect(headLine("sync-watch", "", false)).toBe("sync-watch");
    expect(headLine(undefined, "6 min ago", false)).toBe("updated 6 min ago");
    expect(headLine("", "6 min ago", false)).toBe("updated 6 min ago");
    expect(headLine(undefined, "", false)).toBe("");
  });
  it("a deleted agent: (deleted) · still updates, with no age and never asked", () => {
    expect(headLine("sync-watch", "6 min ago", false, true)).toBe("sync-watch (deleted) · still updates");
    expect(headLine("sync-watch", "", true, true)).toBe("sync-watch (deleted) · still updates");
  });
  it("the same words as the page head for the same agent and age", () => {
    for (const [gone, asked, updated] of [[false, false, "12 s ago"], [false, true, "12 s ago"], [false, false, ""], [true, false, "12 s ago"], [true, true, ""]] as const) {
      expect(headLine("Shop numbers", updated, asked, gone)).toBe(byLine(page({ agentGone: gone }), updated, asked));
    }
  });
});

describe("headParts: the head line in three parts for the drawing (name, the deleted mark, the rest)", () => {
  it("the mark is (deleted) only with a name and a deleted agent", () => {
    expect(headParts("sync-watch", "12 s ago", false, true)).toEqual({ name: "sync-watch", mark: " (deleted)", rest: " · still updates" });
    expect(headParts("sync-watch", "12 s ago", false)).toEqual({ name: "sync-watch", mark: "", rest: " · updated 12 s ago" });
    expect(headParts("sync-watch", "", true)).toEqual({ name: "sync-watch", mark: "", rest: " · asked agent…" });
    expect(headParts("sync-watch", "", false)).toEqual({ name: "sync-watch", mark: "", rest: "" });
    expect(headParts(undefined, "12 s ago", false)).toEqual({ name: "", mark: "", rest: "updated 12 s ago" });
    expect(headParts(undefined, "", false, true)).toEqual({ name: "", mark: "", rest: "still updates" });
    expect(headParts("sync-watch", "", false, true).mark.trim()).toBe("(deleted)");
  });
  it("the three parts read headLine's words exactly (one wording)", () => {
    for (const name of ["sync-watch", "", undefined]) {
      for (const [gone, asked, updated] of [[false, false, "12 s ago"], [false, true, "12 s ago"], [false, false, ""], [true, false, "12 s ago"], [true, true, ""]] as const) {
        const p = headParts(name, updated, asked, gone);
        expect(p.name + p.mark + p.rest).toBe(headLine(name, updated, asked, gone));
      }
    }
  });
});

describe("updatedAgo: the age of the last update, in the age format of the parts", () => {
  const at = 1_000_000_000_000;
  it("the age (lib/parts ageText) and \"ago\"", () => {
    expect(updatedAgo(at, at)).toBe("0 s ago");
    expect(updatedAgo(at, at + 12_000)).toBe("12 s ago");
    expect(updatedAgo(at, at + 6 * 60_000 + 5_000)).toBe("6 min ago");
    expect(updatedAgo(at, at + 3 * 3_600_000)).toBe("3 h ago");
    expect(updatedAgo(at, at + 2 * 86_400_000)).toBe("2 d ago");
  });
  it("a time in the future is 0 s; no time gives nothing", () => {
    expect(updatedAgo(at + 60_000, at)).toBe("0 s ago");
    expect(updatedAgo(null, at)).toBe("");
    expect(updatedAgo(undefined, at)).toBe("");
    expect(updatedAgo(Number.NaN, at)).toBe("");
  });
});

describe("the All pages list", () => {
  const other = (agentId: string, id: string, over: Partial<WidgetInfo> = {}): OtherPage => ({ agentId, agentTitle: agentId, widget: widget({ id, ...over }) });
  it("updatedAt: the time of the data, else of the page", () => {
    expect(updatedAt(widget({ htmlMtime: 1, dataMtime: 5 }))).toBe(5);
    expect(updatedAt(widget({ htmlMtime: 1, dataMtime: null }))).toBe(1);
  });
  it("a widget in the pinned list is not counted again in the other list", () => {
    const list = [page({ agentId: "a1", widgetId: "sales" })];
    const others = [other("a1", "sales"), other("a2", "ads")];
    expect(othersOf(list, others).map((o) => o.widget.id)).toEqual(["ads"]);
    expect(allCount(list, others)).toBe(2);
    expect(allCount([], [])).toBe(0);
  });
  it("shownOf: the list, a page, a widget that is not pinned (as its page once it is pinned), or null", () => {
    const p = page({ id: "p123456789", agentId: "a1", widgetId: "sales" });
    const o = other("a2", "ads");
    expect(shownOf({ kind: "all" }, [], [])).toEqual({ kind: "all" });
    expect(shownOf({ kind: "page", id: "p123456789" }, [p], [])).toEqual({ kind: "page", page: p });
    expect(shownOf({ kind: "page", id: "p000000000" }, [p], [])).toBeNull();
    expect(shownOf({ kind: "widget", agentId: "a2", widgetId: "ads" }, [p], [o])).toEqual({ kind: "widget", other: o });
    expect(shownOf({ kind: "widget", agentId: "a1", widgetId: "sales" }, [p], [other("a1", "sales")])).toEqual({ kind: "page", page: p });
    expect(shownOf({ kind: "widget", agentId: "a2", widgetId: "gone" }, [p], [o])).toBeNull();
  });
});

describe("keepLine", () => {
  it("names the pages of the agent that stay after its delete", () => {
    const list = [page(), page({ id: "p223456789", widgetId: "top" }), page({ id: "p323456789", agentId: "a2" })];
    expect(keepLine(list, "a1")).toBe("Its 2 pages stay and keep their updates.");
    expect(keepLine(list, "a2")).toBe("Its 1 page stays and keeps its updates.");
    expect(keepLine(list, "a3")).toBeNull();
    expect(keepLine([], "a1")).toBeNull();
  });
});

describe("pageFailed", () => {
  it("true only when the last update of the widget failed", () => {
    expect(pageFailed(page({ widget: widget({ status: { at: 1, ok: false, mode: "script", error: "exit 1" } }) }))).toBe(true);
    expect(pageFailed(page({ widget: widget({ status: { at: 1, ok: true, mode: "script" } }) }))).toBe(false);
    expect(pageFailed(page({ widget: widget({ status: null }) }))).toBe(false);
    expect(pageFailed(page({ widget: null }))).toBe(false);
  });
});

describe("pageOf", () => {
  it("finds the page of one widget of one agent", () => {
    const a = page();
    const b = page({ id: "p987654321", widgetId: "deploy" });
    expect(pageOf([a, b], "a1", "deploy")).toBe(b);
    expect(pageOf([a, b], "a2", "sales")).toBeUndefined();
    expect(pageOf([], "a1", "sales")).toBeUndefined();
  });
});

describe("moveTo", () => {
  const list = ["a", "b", "c", "d"].map((id) => ({ id }));
  const ids = (l: { id: string }[]) => l.map((p) => p.id).join("");
  it("puts the page at the index; the others move to make room", () => {
    expect(ids(moveTo(list, "c", 0))).toBe("cabd");
    expect(ids(moveTo(list, "a", 2))).toBe("bcad");
    expect(ids(moveTo(list, "b", 3))).toBe("acdb");
    expect(ids(list)).toBe("abcd");
  });
  it("an unknown id, or a page already at the index: the same list", () => {
    expect(moveTo(list, "x", 0)).toBe(list);
    expect(moveTo(list, "b", 1)).toBe(list);
  });
  it("clamps the index to the list", () => {
    expect(ids(moveTo(list, "a", 11))).toBe("bcda");
    expect(ids(moveTo(list, "d", -1))).toBe("dabc");
  });
});

describe("the routes", () => {
  it("listPages gives the list", async () => {
    expect(await listPages(deps(res(200, { pages: [page()] })))).toEqual([page()]);
  });
  it("listPages throws PagesOff when the console has no chief", async () => {
    await expect(listPages(deps(res(403, { error: "needs-chief", text: "Actions need a paired device" })))).rejects.toBeInstanceOf(PagesOff);
  });
  it("listPages throws the server's text on any other refusal", async () => {
    await expect(listPages(deps(res(500, { error: "boom" })))).rejects.toThrow("boom");
  });
  it("pinPage gives the page, or throws the server's text", async () => {
    expect(await pinPage("a1", "sales", deps(res(200, { page: page() })))).toEqual(page());
    await expect(pinPage("a1", "sales", deps(res(409, { error: FULL_ERR })))).rejects.toThrow(FULL_ERR);
  });
});

describe("the drag of a page row", () => {
  const drag = (id: string, over: number | null = null): PageDrag => ({ id, over });
  it("takes a dragover only during a page drag, and marks the row under the pointer", () => {
    expect(dragOverRow(null, 1)).toEqual({ take: false, next: null });
    expect(dragOverRow(drag("b"), 2)).toEqual({ take: true, next: drag("b", 2) });
    const d = drag("b", 2);
    expect(dragOverRow(d, 2).next).toBe(d);
  });
  it("clears the mark when the pointer leaves that row", () => {
    expect(dragLeaveRow(drag("b", 2), 2)).toEqual(drag("b"));
    const d = drag("b", 3);
    expect(dragLeaveRow(d, 2)).toBe(d);
    expect(dragLeaveRow(null, 2)).toBeNull();
  });
  it("a drop sends the dragged page and the index of the row under the pointer", () => {
    expect(dropOnRow(drag("b", 3), 3)).toEqual({ id: "b", index: 3 });
    expect(dropOnRow(null, 3)).toBeNull();
  });
  it("shows the line above a row when the page comes from below it, else under it", () => {
    const list = ["a", "b", "c", "d"].map((id) => ({ id }));
    expect(dropSide(list, drag("c", 0), 0)).toBe("before");
    expect(dropSide(list, drag("a", 2), 2)).toBe("after");
    expect(dropSide(list, drag("b", 1), 1)).toBeUndefined();
    expect(dropSide(list, drag("a", 2), 3)).toBeUndefined();
    expect(dropSide(list, drag("x", 2), 2)).toBeUndefined();
    expect(dropSide(list, null, 2)).toBeUndefined();
  });
});

describe("patchPage", () => {
  it("sends the given signal with the request", async () => {
    const signal = new AbortController().signal;
    let seen: RequestInit | undefined;
    const fetch = async (_i: RequestInfo | URL, o?: RequestInit) => { seen = o; return res(200, { page: page() }); };
    await patchPage("p000000001", { order: 0 }, { fetch, storage: null, signal });
    expect(seen?.signal).toBe(signal);
  });
});
