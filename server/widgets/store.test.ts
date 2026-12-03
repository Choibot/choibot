// server/widgets/store.test.ts — WidgetStore list, read, state, ui and delete.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WidgetStore } from "./store.js";
import { PARTS_CAPS, checkPartsText } from "./parts.js";

let base: string;
let root: string;
let store: WidgetStore;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "widget-store-"));
  root = join(base, "root");
  await mkdir(root);
  store = new WidgetStore(root);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

// A widget folder with exactly these files.
async function folder(agentId: string, wid: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, agentId, wid);
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), body);
  }
  return dir;
}
const widget = (agentId: string, wid: string, files: Record<string, string> = {}): Promise<string> =>
  folder(agentId, wid, { "widget.html": "<p>hi</p>", ...files });
const PARTS_OK = JSON.stringify({ parts: [{ type: "state", from: "state" }] });
const historyLines = async (dir: string) =>
  existsSync(join(dir, "history.jsonl"))
    ? (await readFile(join(dir, "history.jsonl"), "utf8")).split("\n").filter(Boolean)
    : [];

describe("list", () => {
  it("is empty for an agent with no folder and for a malformed agent id", async () => {
    expect(await store.list("a1")).toEqual([]);
    expect(await store.list("..")).toEqual([]);
  });
  it("lists folders with widget.html and a valid id, sorted, with meta and ui applied", async () => {
    await widget("a1", "b", { "meta.json": JSON.stringify({ title: "Beta", order: 2 }) });
    await widget("a1", "a", {
      "meta.json": JSON.stringify({ title: "Alpha", order: 2, width: 300 }),
      "ui.json": JSON.stringify({ width: "wide" }),
    });
    await widget("a1", "c", { "meta.json": JSON.stringify({ order: 1 }) });
    await widget("a1", "Bad.Name");
    await mkdir(join(root, "a1", "nohtml"), { recursive: true });
    const list = await store.list("a1");
    expect(list.map((w) => w.id)).toEqual(["c", "a", "b"]);
    expect(list[1]).toMatchObject({
      id: "a", kind: "html", title: "Alpha", width: "wide", height: 180, chrome: true, autoRefresh: null, order: 2,
      hasRefresh: false, dataMtime: null, status: null,
    });
    expect(typeof list[1].htmlMtime).toBe("number");
    expect(list[0].title).toBe("c");
  });
  it("reports hasRefresh when a refresh file exists", async () => {
    await widget("a1", "w", { refresh: "#!/bin/sh\necho '{}'\n" });
    expect((await store.list("a1"))[0].hasRefresh).toBe(true);
  });
  it("ingests agent-written data.json once, with an agent-mode ok status", async () => {
    const dir = await widget("a1", "w", { "data.json": '{"n":1}' });
    const [w] = await store.list("a1");
    expect(typeof w.dataMtime).toBe("number");
    expect(w.status).toMatchObject({ ok: true, mode: "agent" });
    await store.list("a1");
    expect(await historyLines(dir)).toHaveLength(1);
  });
  it("two parallel scans add the entry once", async () => {
    const dir = await widget("a1", "w", { "data.json": '{"n":1}' });
    await Promise.all([store.list("a1"), store.list("a1"), store.list("a1")]);
    expect(await historyLines(dir)).toHaveLength(1);
  });
  it("info is null for an unknown widget or a bad id", async () => {
    expect(await store.info("a1", "nope")).toBeNull();
    expect(await store.info("a1", "../x")).toBeNull();
  });
});

describe("get", () => {
  it("returns html, data, history and state", async () => {
    await widget("a1", "w", {
      "data.json": '{"n":3}',
      "history.jsonl": '{"at":1,"data":1}\n{"at":2,"data":2}\n',
      "state.json": '{"tab":"x"}',
    });
    expect(await store.get("a1", "w")).toEqual({
      kind: "html", html: "<p>hi</p>", data: { n: 3 }, history: [{ at: 1, data: 1 }, { at: 2, data: 2 }], state: { tab: "x" },
    });
  });
  it("with since: leaves out html and older history", async () => {
    await widget("a1", "w", { "history.jsonl": '{"at":1,"data":1}\n{"at":2,"data":2}\n' });
    const p = await store.get("a1", "w", 1);
    expect(p).toEqual({ data: null, history: [{ at: 2, data: 2 }], state: {} });
  });
  it("is null for an unknown widget and 413 for widget.html over 1 MB", async () => {
    expect(await store.get("a1", "nope")).toBeNull();
    await widget("a1", "big", { "widget.html": "x".repeat(1024 * 1024 + 1) });
    await expect(store.get("a1", "big")).rejects.toMatchObject({ code: 413 });
  });
});

describe("parts widgets", () => {
  it("a folder with only parts.json is a parts widget: htmlMtime is the parts.json mtime, GET sends the checked parts and no html", async () => {
    const dir = await folder("a1", "p", { "parts.json": PARTS_OK, "data.json": '{"state":"ok"}' });
    const [w] = await store.list("a1");
    expect(w).toMatchObject({ id: "p", kind: "parts" });
    expect(w.htmlMtime).toBe((await stat(join(dir, "parts.json"))).mtimeMs);
    expect(await store.info("a1", "p")).toMatchObject({ kind: "parts", htmlMtime: w.htmlMtime });
    const p = await store.get("a1", "p");
    expect(p).toMatchObject({ kind: "parts", data: { state: "ok" }, state: {} });
    expect(p?.parts).toEqual({ ok: true, columns: 1, parts: [{ ok: true, part: { type: "state", from: "state" } }] });
    expect(p && "html" in p).toBe(false);
  });
  it("parts.json wins over widget.html, even when it is wrong: its problem, and no html", async () => {
    const dir = await widget("a1", "p", { "parts.json": "{" });
    const info = await store.info("a1", "p");
    expect(info?.kind).toBe("parts");
    expect(info?.htmlMtime).toBe((await stat(join(dir, "parts.json"))).mtimeMs);
    const p = await store.get("a1", "p");
    expect(p?.kind).toBe("parts");
    expect(p?.parts).toEqual({ ok: false, problem: "parts.json: not JSON" });
    expect(p && "html" in p).toBe(false);
  });
  it("only widget.html: kind html, html as before, no parts", async () => {
    const dir = await widget("a1", "h");
    const info = await store.info("a1", "h");
    expect(info?.kind).toBe("html");
    expect(info?.htmlMtime).toBe((await stat(join(dir, "widget.html"))).mtimeMs);
    const p = await store.get("a1", "h");
    expect(p).toMatchObject({ kind: "html", html: "<p>hi</p>" });
    expect(p && "parts" in p).toBe(false);
  });
  it("a parts.json over 64 KB gives the check's own over-64 KB problem, not a 413", async () => {
    await folder("a1", "big", { "parts.json": "x".repeat(70 * 1024) });
    const p = await store.get("a1", "big");
    expect(p?.parts).toMatchObject({ ok: false, problem: expect.stringMatching(/64 KB/) });
    expect(p?.parts).toEqual(checkPartsText("x".repeat(PARTS_CAPS.bytes + 1)));
  });
  it("with since: no kind, no parts and no html, as for an html widget", async () => {
    await folder("a1", "p", { "parts.json": PARTS_OK, "history.jsonl": '{"at":1,"data":1}\n{"at":2,"data":2}\n' });
    expect(await store.get("a1", "p", 1)).toEqual({ data: null, history: [{ at: 2, data: 2 }], state: {} });
  });
  it("setState, setUi, remove and the refresh script work on a parts-only folder", async () => {
    const dir = await folder("a1", "p", { "parts.json": PARTS_OK, refresh: "#!/bin/sh\necho '{\"n\":1}'\n" });
    await chmod(join(dir, "refresh"), 0o755);
    expect(await store.setState("a1", "p", { tab: "y" })).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "state.json"), "utf8"))).toEqual({ tab: "y" });
    expect(await store.setUi("a1", "p", { width: 400 })).toBe(true);
    expect((await store.info("a1", "p"))?.width).toBe(400);
    const r = await store.refreshScript("a1", "p", base, undefined);
    expect(r).toMatchObject({ data: { n: 1 }, status: { ok: true, mode: "script" } });
    expect(JSON.parse(await readFile(join(dir, "data.json"), "utf8"))).toEqual({ n: 1 });
    expect(await store.remove("a1", "p")).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });
  it("a folder named parts.json: kind parts with the not-readable problem, its own mtime, never the html", async () => {
    const dir = await widget("a1", "p");
    await mkdir(join(dir, "parts.json"));
    const info = await store.info("a1", "p");
    expect(info).toMatchObject({ kind: "parts", htmlMtime: (await lstat(join(dir, "parts.json"))).mtimeMs });
    const p = await store.get("a1", "p");
    expect(p?.kind).toBe("parts");
    expect(p?.parts).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect(p && "html" in p).toBe(false);
  });
  it("a link named parts.json: kind parts with the not-readable problem; the file it points to is never read", async () => {
    const good = join(base, "good-parts.json");
    await writeFile(good, PARTS_OK);
    const dir = await widget("a1", "p");
    await symlink(good, join(dir, "parts.json"));
    const info = await store.info("a1", "p");
    expect(info).toMatchObject({ kind: "parts", htmlMtime: (await lstat(join(dir, "parts.json"))).mtimeMs });
    const p = await store.get("a1", "p");
    expect(p?.parts).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect(p && "html" in p).toBe(false);
    // A link to nowhere: the same.
    const gone = await folder("a1", "q", {});
    await symlink(join(base, "nope.json"), join(gone, "parts.json"));
    expect((await store.info("a1", "q"))?.kind).toBe("parts");
    expect((await store.get("a1", "q"))?.parts).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect((await store.list("a1")).map((w) => [w.id, w.kind])).toEqual([["p", "parts"], ["q", "parts"]]);
  });
  it("parts(): the checked parts.json; its problem for an html widget; null for a bad id or no widget", async () => {
    await folder("a1", "p", { "parts.json": PARTS_OK });
    await widget("a1", "h");
    expect(await store.parts("a1", "p")).toEqual({ ok: true, columns: 1, parts: [{ ok: true, part: { type: "state", from: "state" } }] });
    expect(await store.parts("a1", "h")).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect(await store.parts("a1", "nope")).toBeNull();
    expect(await store.parts("a1", "../p")).toBeNull();
    expect(await store.parts("..", "p")).toBeNull();
  });
  it("a folder with neither file is not a widget: info and get null, writes false", async () => {
    await folder("a1", "none", { "data.json": "{}" });
    expect(await store.info("a1", "none")).toBeNull();
    expect(await store.get("a1", "none")).toBeNull();
    expect(await store.setState("a1", "none", {})).toBe(false);
  });
});

describe("state and ui", () => {
  it("setState writes state.json; over 64 KB is 413; unknown widget is false", async () => {
    const dir = await widget("a1", "w");
    expect(await store.setState("a1", "w", { tab: "y" })).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "state.json"), "utf8"))).toEqual({ tab: "y" });
    await expect(store.setState("a1", "w", "x".repeat(70_000))).rejects.toMatchObject({ code: 413 });
    expect(await store.setState("a1", "nope", {})).toBe(false);
  });
  it("setUi merges into ui.json and the list shows it", async () => {
    await widget("a1", "w", { "meta.json": JSON.stringify({ autoRefresh: 60 }) });
    expect(await store.setUi("a1", "w", { width: 400 })).toBe(true);
    expect(await store.setUi("a1", "w", { autoRefresh: null })).toBe(true);
    const [w] = await store.list("a1");
    expect(w).toMatchObject({ width: 400, autoRefresh: null });
  });
});

describe("remove and removeAgent", () => {
  it("remove deletes the widget folder once", async () => {
    const dir = await widget("a1", "w");
    expect(await store.remove("a1", "w")).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(await store.remove("a1", "w")).toBe(false);
  });
  it("removeAgent removes the agent folder and ignores malformed ids", async () => {
    await widget("a1", "w");
    await writeFile(join(base, "keep.txt"), "keep");
    await store.removeAgent("..");
    await store.removeAgent(".");
    await store.removeAgent("");
    expect(existsSync(root)).toBe(true);
    expect(existsSync(join(base, "keep.txt"))).toBe(true);
    await store.removeAgent("a1");
    expect(existsSync(join(root, "a1"))).toBe(false);
  });

  it("removeAgent keeps the pinned folders", async () => {
    const asked: string[] = [];
    const kept = new WidgetStore(root, { keep: async (id) => { asked.push(id); return new Set(["a"]); } });
    const a = await widget("a1", "a", { "meta.json": "{}", "data.json": "{\"n\":1}", "sub/x.txt": "x" });
    const b = await widget("a1", "b");
    await writeFile(join(root, "a1", "stray.txt"), "s");
    await kept.removeAgent("a1");
    expect(asked).toEqual(["a1"]);
    expect([existsSync(join(a, "widget.html")), existsSync(join(a, "meta.json")), existsSync(join(a, "data.json")), existsSync(join(a, "sub", "x.txt"))]).toEqual([true, true, true, true]);
    expect(existsSync(b)).toBe(false);
    expect(existsSync(join(root, "a1", "stray.txt"))).toBe(false);
    expect(existsSync(join(root, "a1"))).toBe(true);
  });

  it("removeAgent removes the agent folder when nothing is kept", async () => {
    const kept = new WidgetStore(root, { keep: async () => new Set(["other"]) });
    await widget("a1", "a");
    await widget("a1", "b");
    await kept.removeAgent("a1");
    expect(existsSync(join(root, "a1"))).toBe(false);
  });

  it("removeAgent keeps every folder when the keep lookup fails", async () => {
    const kept = new WidgetStore(root, { keep: async () => { throw new Error("unreadable"); } });
    const a = await widget("a1", "a");
    const b = await widget("a1", "b");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await kept.removeAgent("a1");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("a1");
    } finally { warn.mockRestore(); }
    expect([existsSync(a), existsSync(b)]).toEqual([true, true]);
  });
});
