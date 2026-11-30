// server/pages/store.test.ts — the pin list: one private file, at most 12 pages, one page per
// widget, a dense order. Made-up folders only.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WidgetStore } from "../widgets/store.js";
import { BAD_ID_ERR, FULL_ERR, MAX_PAGES, PAGE_ID_RE, PinStore } from "./store.js";

let dir: string;
let file: string;
let n: number;
let store: PinStore;
const NOW = 1_764_000_000_000;
const pin = (widgetId: string, agentId = "a1") => store.pin({ agentId, widgetId, title: `T ${widgetId}`, agentTitle: "Shop numbers", device: "laptop" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pages-store-"));
  file = join(dir, "pages", "pages.json");
  n = 0;
  store = new PinStore(file, { now: () => NOW, newId: () => `p${String(n++).padStart(9, "0")}` });
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("the pin list", () => {
  it("pins a widget and lists it with order 0", async () => {
    const r = await pin("sales");
    expect(r).toEqual({ ok: true, created: true, page: { id: "p000000000", agentId: "a1", widgetId: "sales", title: "T sales", agentTitle: "Shop numbers", pinnedAt: NOW, device: "laptop", order: 0 } });
    expect(await store.list()).toEqual([r.ok && r.page]);
    expect(await store.get("p000000000")).toMatchObject({ widgetId: "sales" });
    expect(await store.find("a1", "sales")).toMatchObject({ id: "p000000000" });
    expect([await store.isPinned("a1", "sales"), await store.isPinned("a1", "other"), await store.get("p999999999")]).toEqual([true, false, null]);
  });

  it("a pin with an agent id or a widget id that is not valid is refused, and nothing is written", async () => {
    for (const [agentId, widgetId] of [["../a1", "sales"], ["", "sales"], ["a1", "../sales"], ["a1", "Sales Today"], ["a1", ""]]) {
      expect(await pin(widgetId, agentId)).toEqual({ ok: false, code: 400, error: BAD_ID_ERR });
    }
    expect(existsSync(file)).toBe(false);
    await pin("sales");
    const before = readFileSync(file, "utf8");
    expect(await pin("../x")).toEqual({ ok: false, code: 400, error: BAD_ID_ERR });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("the same widget again gives the same page", async () => {
    await pin("sales");
    const again = await pin("sales");
    expect(again).toMatchObject({ ok: true, created: false, page: { id: "p000000000" } });
    expect(await store.list()).toHaveLength(1);
  });

  it("the 13th pin is refused", async () => {
    for (let i = 0; i < MAX_PAGES; i += 1) expect((await pin(`w${i}`)).ok).toBe(true);
    expect(await pin("w12")).toEqual({ ok: false, code: 409, error: FULL_ERR });
    expect(FULL_ERR).toBe("You have 12 pages. Unpin one first.");
    // A widget that is pinned already still answers with its page.
    expect(await pin("w3")).toMatchObject({ ok: true, created: false });
    expect(await store.list()).toHaveLength(12);
  });

  it("makes an id of the page pattern, a new one when it clashes", async () => {
    const real = new PinStore(join(dir, "real.json"));
    const r = await real.pin({ agentId: "a1", widgetId: "w", title: "W", agentTitle: "A", device: "d" });
    expect(r.ok && PAGE_ID_RE.test(r.page.id)).toBe(true);
    const ids = ["pclash0000", "pclash0000", "pfresh0000"];
    const clash = new PinStore(join(dir, "clash.json"), { newId: () => ids.shift() as string });
    await clash.pin({ agentId: "a1", widgetId: "w1", title: "W", agentTitle: "A", device: "d" });
    const second = await clash.pin({ agentId: "a1", widgetId: "w2", title: "W", agentTitle: "A", device: "d" });
    expect(second.ok && second.page.id).toBe("pfresh0000");
  });

  it("a widget title is cleaned for the list: no control character, at most 80 characters", async () => {
    const r = await store.pin({ agentId: "a1", widgetId: "w", title: ` A\nB\u0007 ${"x".repeat(100)}`, agentTitle: "A", device: "d" });
    expect(r.ok && r.page.title).toBe(`A B  ${"x".repeat(75)}`);
    const empty = await store.pin({ agentId: "a1", widgetId: "w2", title: "\n ", agentTitle: "A", device: "d" });
    expect(empty.ok && empty.page.title).toBe("w2");
  });

  it("patch renames and moves", async () => {
    const [a, b, c] = [await pin("a"), await pin("b"), await pin("c")].map((r) => (r.ok ? r.page.id : ""));
    expect(await store.patch(a, { title: "  Sales today  " })).toMatchObject({ id: a, title: "Sales today" });
    expect(await store.patch(c, { order: 0 })).toMatchObject({ id: c, order: 0 });
    expect((await store.list()).map((p) => [p.id, p.order])).toEqual([[c, 0], [a, 1], [b, 2]]);
    // A target past the end moves it last.
    await store.patch(c, { order: 11 });
    expect((await store.list()).map((p) => [p.id, p.order])).toEqual([[a, 0], [b, 1], [c, 2]]);
    expect(await store.patch("p999999999", { title: "x" })).toBeNull();
  });

  it("patch refuses a bad title", async () => {
    const r = await pin("a");
    const id = r.ok ? r.page.id : "";
    for (const title of ["", "   ", "x".repeat(81), "a\u0000b", "tab\there", "del\u007f"]) {
      await expect(store.patch(id, { title })).rejects.toThrow();
    }
    expect((await store.get(id))?.title).toBe("T a");
  });

  it("setAgentTitle changes every page of the agent, and writes nothing when it is the same", async () => {
    await pin("a"); await pin("b"); await pin("c", "a2");
    const before = statSync(file).mtimeMs;
    await store.setAgentTitle("a1", "Shop numbers");
    expect(statSync(file).mtimeMs).toBe(before);
    await store.setAgentTitle("a1", "Shop numbers v2");
    expect((await store.list()).map((p) => p.agentTitle)).toEqual(["Shop numbers v2", "Shop numbers v2", "Shop numbers"]);
  });

  it("unpin removes it; pinnedOf names the kept widgets", async () => {
    const [a, b] = [await pin("a"), await pin("b")].map((r) => (r.ok ? r.page.id : ""));
    await pin("c", "a2");
    expect([...(await store.pinnedOf("a1"))].sort()).toEqual(["a", "b"]);
    expect(await store.unpin(a)).toMatchObject({ id: a, widgetId: "a" });
    expect(await store.unpin(a)).toBeNull();
    expect([...(await store.pinnedOf("a1"))]).toEqual(["b"]);
    expect((await store.list()).map((p) => [p.id, p.order])).toEqual([[b, 0], [expect.any(String), 1]]);
    expect(await store.pinnedOf("nobody")).toEqual(new Set());
  });

  it("the file is private (0600, folder 0700)", async () => {
    await pin("a");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "pages")).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ v: 1, pages: [{ widgetId: "a" }] });
  });

  it("a missing file is an empty list", async () => {
    expect(await store.list()).toEqual([]);
    expect(await store.pinnedOf("a1")).toEqual(new Set());
  });

  // A record of a bad shape is never dropped: the next write would remove it for good, and its
  // folder would leave the keep set of the widgets.
  it("a record of a bad shape is an error: list, pinnedOf and a pin throw, and the file stays as it is", async () => {
    mkdirSync(join(dir, "pages"), { recursive: true });
    const good = { id: "p000000001", agentId: "a1", widgetId: "w", title: "W", agentTitle: "A", pinnedAt: 1, device: "d", order: 0 };
    for (const bad of [{ id: "../x", agentId: "a1", widgetId: "w" }, { ...good, id: "p000000002", widgetId: "../w" }, { ...good, id: "p000000002", order: "1" }, null, "x"]) {
      const body = JSON.stringify({ v: 1, pages: [good, bad] });
      writeFileSync(file, body);
      await expect(store.list(), body).rejects.toThrow(/pin list/);
      await expect(store.pinnedOf("a1"), body).rejects.toThrow(/pin list/);
      await expect(pin("a"), body).rejects.toThrow(/pin list/);
      expect(readFileSync(file, "utf8")).toBe(body);
    }
  });

  it("a record of a bad shape: the delete of an agent keeps every widget folder", async () => {
    const widgets = new WidgetStore(join(dir, "widgets"), { keep: (id) => store.pinnedOf(id) });
    const folders = ["w1", "w2"].map((w) => {
      const d = join(widgets.root, "a1", w);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "widget.html"), "<p>hi</p>");
      return d;
    });
    mkdirSync(join(dir, "pages"), { recursive: true });
    writeFileSync(file, JSON.stringify({ v: 1, pages: [{ id: "p000000001", agentId: "a1", widgetId: "w1", title: "W", agentTitle: "A", pinnedAt: 1, device: "d", order: 0 }, { id: "p000000002", agentId: "a1" }] }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await widgets.removeAgent("a1");
    expect(folders.map((d) => existsSync(d))).toEqual([true, true]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  // The keep set of the widgets comes from this list: a file that cannot be read must never read
  // as "no page" (the delete of an agent would then remove its kept folders).
  it("a file that is not JSON, or not of the form { pages: [...] }, is an error, never an empty list", async () => {
    mkdirSync(join(dir, "pages"), { recursive: true });
    for (const body of ["{", "", "null", "[]", "\"x\"", JSON.stringify({ v: 1 }), JSON.stringify({ v: 1, pages: {} })]) {
      writeFileSync(file, body);
      await expect(store.list(), body).rejects.toThrow(/pin list/);
      await expect(store.pinnedOf("a1"), body).rejects.toThrow(/pin list/);
      await expect(pin("a"), body).rejects.toThrow(/pin list/);
      expect(readFileSync(file, "utf8")).toBe(body);
    }
  });
});
