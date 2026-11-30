// server/pages/pin.test.ts — the two steps of a pin ticket: the agent's ask, checked when the ticket
// is made, and the person's Pin, which keeps the widget as a page. Made-up folders only.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { AGENT_GONE } from "../widgets/api.js";
import { WidgetStore } from "../widgets/store.js";
import { ALREADY_PAGE, NO_WIDGET, pinAnswer, pinAskCheck } from "./pin.js";
import { FULL_ERR, MAX_PAGES, PinStore } from "./store.js";

let base: string;
let agents: SessionStore;
let widgets: WidgetStore;
let pages: PinStore;

const rec = (id: string, over: Partial<AgentRecord> = {}): AgentRecord =>
  ({ id, label: id, repo: "", worktree: base, branch: "", baseBranch: "", sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...over });
function widget(agentId: string, wid: string, title?: string): void {
  const dir = join(widgets.root, agentId, wid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "widget.html"), "<p>hi</p>");
  if (title) writeFileSync(join(dir, "meta.json"), JSON.stringify({ title }));
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "pages-pin-"));
  agents = new SessionStore(join(base, "agents"));
  pages = new PinStore(join(base, "pages", "pages.json"));
  widgets = new WidgetStore(join(base, "widgets"), { keep: (id) => pages.pinnedOf(id) });
  await agents.save(rec("a1", { label: "Shop numbers" }));
  await agents.save(rec("lead-app", { kind: "lead" }));
  widget("a1", "sales", "Sales today");
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe("pinAskCheck: when an agent asks", () => {
  const check = () => pinAskCheck({ agents, widgets, pages });
  it("a widget of the agent's own that is not a page → no reason", async () => {
    expect(await check()("a1", "sales")).toBeNull();
  });
  it("a widget the agent does not have → the reason names it", async () => {
    expect(NO_WIDGET("nope")).toBe('no widget "nope" in your widget folder');
    expect(await check()("a1", "nope")).toBe(NO_WIDGET("nope"));
    // A lead, the master or the Coordinator has no widgets, even with a folder of that name.
    widget("lead-app", "sales");
    expect(await check()("lead-app", "sales")).toBe(NO_WIDGET("sales"));
    expect(await check()("a-gone", "sales")).toBe(NO_WIDGET("sales"));
  });
  it("a widget that is a page already → ALREADY_PAGE", async () => {
    expect(ALREADY_PAGE).toBe("This widget is already a page.");
    await pages.pin({ agentId: "a1", widgetId: "sales", title: "Sales today", agentTitle: "Shop numbers", device: "laptop" });
    expect(await check()("a1", "sales")).toBe(ALREADY_PAGE);
  });
  it("a pin list that cannot be read throws (no ticket)", async () => {
    mkdirSync(join(base, "pages"), { recursive: true });
    writeFileSync(join(base, "pages", "pages.json"), "{not json");
    await expect(check()("a1", "sales")).rejects.toThrow();
  });
});

describe("pinAnswer: when the person taps Pin", () => {
  const answer = () => pinAnswer({ agents, widgets, pages });
  it("keeps the widget as a page with its title, its agent's name and the device", async () => {
    expect(await answer()("a1", "sales", "laptop")).toEqual({ ok: true });
    expect(await pages.list()).toEqual([expect.objectContaining({ agentId: "a1", widgetId: "sales", title: "Sales today", agentTitle: "Shop numbers", device: "laptop" })]);
  });
  it("a page that exists already is a pin all the same (no second page)", async () => {
    await answer()("a1", "sales", "laptop");
    expect(await answer()("a1", "sales", "phone")).toEqual({ ok: true });
    expect(await pages.list()).toHaveLength(1);
  });
  it("the agent deleted → 409 AGENT_GONE; the widget gone → 404; nothing pinned", async () => {
    expect(await answer()("a-gone", "sales", "laptop")).toEqual({ ok: false, code: 409, error: AGENT_GONE });
    widget("lead-app", "sales");
    expect(await answer()("lead-app", "sales", "laptop")).toEqual({ ok: false, code: 404, error: "No such widget." });
    expect(await answer()("a1", "nope", "laptop")).toEqual({ ok: false, code: 404, error: "No such widget." });
    expect(await pages.list()).toEqual([]);
  });
  it("a record file that cannot be read is not a deleted agent: the Pin throws (no answer), nothing pinned", async () => {
    writeFileSync(join(base, "agents", "a1.json"), "{not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(answer()("a1", "sales", "laptop")).rejects.toThrow(/cannot be read/);
    expect(await pages.list()).toEqual([]);
    warn.mockRestore();
  });
  it("a full list → 409 FULL_ERR", async () => {
    for (let i = 0; i < MAX_PAGES; i += 1) {
      widget("a1", `w${i}`);
      expect(await answer()("a1", `w${i}`, "laptop")).toEqual({ ok: true });
    }
    expect(await answer()("a1", "sales", "laptop")).toEqual({ ok: false, code: 409, error: FULL_ERR });
  });
});
