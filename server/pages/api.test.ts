// server/pages/api.test.ts — the four routes of the pin list: for the paired person only; a page
// shows its widget and whether its agent is deleted. Made-up folders only.
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../chief/auth.js";
import { makeGate } from "../chief/gate.js";
import { NEEDS_CHIEF } from "../settings/api.js";
import { WidgetStore } from "../widgets/store.js";
import { registerPagesApi } from "./api.js";
import { FULL_ERR, MAX_PAGES, PinStore } from "./store.js";

let base: string;
let app: FastifyInstance;
let agents: SessionStore;
let widgets: WidgetStore;
let pages: PinStore;
let user: Record<string, string>;

const worker = { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" };
const lead = { [AGENT_HEADER]: "lead-app", [AGENT_TOKEN_HEADER]: "tok-lead" };
const master = { [AGENT_HEADER]: "fleet-master", [AGENT_TOKEN_HEADER]: "tok-master" };

function rec(id: string, over: Partial<AgentRecord> = {}): AgentRecord {
  return { id, label: id, repo: "", worktree: base, branch: "", baseBranch: "", sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, cwd: base, ...over };
}

function widget(agentId: string, wid: string, files: Record<string, string> = {}): string {
  const dir = join(widgets.root, agentId, wid);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries({ "widget.html": "<p>hi</p>", ...files })) writeFileSync(join(dir, name), body);
  return dir;
}

const pinOf = async (agentId: string, widgetId: string) => {
  const r = await pages.pin({ agentId, widgetId, title: widgetId, agentTitle: agentId, device: "laptop" });
  if (!r.ok) throw new Error(r.error);
  return r.page;
};

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "pages-api-"));
  agents = new SessionStore(join(base, "agents"));
  pages = new PinStore(join(base, "pages", "pages.json"));
  // As in server/index.ts: a pinned widget folder stays when its agent is deleted.
  widgets = new WidgetStore(join(base, "widgets"), { keep: (id) => pages.pinnedOf(id) });
  const devices = new DeviceStore(join(base, "devices.json"));
  user = { [USER_HEADER]: await devices.add("laptop") };
  const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } });
  await agents.save(rec("a1", { label: "Shop numbers" }));
  await agents.save(rec("lead-app", { kind: "lead", hookToken: "tok-lead" }));
  await agents.save(rec("fleet-master", { kind: "fleet-master", hookToken: "tok-master" }));
  app = Fastify();
  registerPagesApi(app, { gate, pages, agents, widgets });
  await app.ready();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  rmSync(base, { recursive: true, force: true });
});

const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, headers: Record<string, string>, payload?: object) =>
  app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

describe("the pages routes", () => {
  it("each route is for the paired person only", async () => {
    widget("a1", "w1"); widget("a1", "w2");
    const page = await pinOf("a1", "w1");
    const routes: [Parameters<typeof call>[0], string, object?][] = [
      ["GET", "/api/pages"],
      ["GET", "/api/pages/all"],
      ["POST", "/api/pages", { agentId: "a1", widgetId: "w2" }],
      ["PATCH", `/api/pages/${page.id}`, { title: "New" }],
      ["DELETE", `/api/pages/${page.id}`],
    ];
    for (const [method, url, body] of routes) {
      for (const headers of [{}, worker, lead, master, { ...user, ...worker }, { ...user, ...lead }, { ...user, ...master }]) {
        expect((await call(method, url, headers, body)).statusCode, `${method} ${url} ${Object.keys(headers).join(",")}`).toBe(403);
      }
    }
    expect((await pages.list()).map((p) => [p.widgetId, p.title])).toEqual([["w1", "w1"]]);
    for (const [method, url, body] of routes) {
      const res = await call(method, url, user, body);
      expect(res.statusCode, `${method} ${url}`).toBeGreaterThanOrEqual(200);
      expect(res.statusCode, `${method} ${url}`).toBeLessThan(300);
    }
  });

  it("with no gate every route answers 403", async () => {
    const off = Fastify();
    registerPagesApi(off, { pages, agents, widgets });
    await off.ready();
    for (const [method, url] of [["GET", "/api/pages"], ["GET", "/api/pages/all"], ["POST", "/api/pages"], ["PATCH", "/api/pages/p000000000"], ["DELETE", "/api/pages/p000000000"]] as const) {
      const res = await off.inject({ method, url, headers: user, ...(method === "POST" || method === "PATCH" ? { payload: {} } : {}) });
      expect([res.statusCode, res.json()]).toEqual([403, NEEDS_CHIEF]);
    }
    await off.close();
  });

  it("GET all: the widgets that are not pinned, of the workers that are not deleted, newest update first; no script runs", async () => {
    const at = (dir: string, file: string, s: number) => utimesSync(join(dir, file), s, s);
    await agents.save(rec("a2", { label: "Ads" }));
    await agents.save(rec("a3", { label: "Gone" }));
    at(widget("a1", "old"), "widget.html", 1_000);
    const mid = widget("a2", "mid", { "data.json": "{}" });
    at(mid, "widget.html", 1_000); at(mid, "data.json", 2_000);
    at(widget("a2", "new"), "widget.html", 3_000);
    widget("a1", "pinned");
    await pinOf("a1", "pinned");
    widget("lead-app", "lw");
    // A refresh script that would leave a mark if it ran.
    const ran = join(base, "ran");
    widget("a2", "script", { refresh: `#!/bin/sh\ntouch ${ran}\necho '{}'\n` });
    at(join(widgets.root, "a2", "script"), "widget.html", 500);
    // The record of a3 goes: a deleted agent (its folder stays here only for the test).
    at(widget("a3", "kept"), "widget.html", 4_000);
    await agents.delete("a3");
    const res = await call("GET", "/api/pages/all", user);
    expect(res.statusCode).toBe(200);
    const others = res.json().others as { agentId: string; agentTitle: string; widget: { id: string; title: string } }[];
    expect(others.map((o) => `${o.agentTitle}/${o.widget.id}`)).toEqual(["Ads/new", "Ads/mid", "Shop numbers/old", "Ads/script"]);
    expect(Object.keys(others[0]).sort()).toEqual(["agentId", "agentTitle", "widget"]);
    expect(JSON.stringify(others)).not.toContain("<p>hi</p>");
    expect(existsSync(ran)).toBe(false);
  });

  it("POST pins a worker's widget", async () => {
    widget("a1", "sales", { "meta.json": JSON.stringify({ title: "Sales today" }) });
    widget("a1", "plain");
    const res = await call("POST", "/api/pages", user, { agentId: "a1", widgetId: "sales" });
    expect(res.statusCode).toBe(200);
    const page = res.json().page;
    expect(page).toMatchObject({ agentId: "a1", widgetId: "sales", title: "Sales today", agentTitle: "Shop numbers", device: "laptop", order: 0, agentGone: false, widget: { id: "sales", title: "Sales today" } });
    expect((await call("POST", "/api/pages", user, { agentId: "a1", widgetId: "plain" })).json().page).toMatchObject({ title: "plain", order: 1 });
    // The same widget again: the same page.
    expect((await call("POST", "/api/pages", user, { agentId: "a1", widgetId: "sales" })).json().page.id).toBe(page.id);
    expect(await pages.list()).toHaveLength(2);
  });

  it("POST refuses", async () => {
    widget("a1", "w1");
    await agents.save(rec("fleet-master", { kind: "fleet-master" }));
    widget("lead-app", "w1"); widget("fleet-master", "w1"); widget("ghost", "w1");
    const post = (agentId: unknown, widgetId: unknown) => call("POST", "/api/pages", user, { agentId, widgetId });
    expect((await post("ghost", "w1")).statusCode).toBe(404);
    expect((await post("lead-app", "w1")).statusCode).toBe(404);
    expect((await post("fleet-master", "w1")).statusCode).toBe(404);
    expect((await post("a1", "nope")).statusCode).toBe(404);
    for (const [a, w] of [["../a1", "w1"], ["a1", "W1!"], ["a1", 7], [null, "w1"], ["a1", "../w1"]]) expect((await post(a, w)).statusCode).toBe(400);
    expect((await call("POST", "/api/pages", user, { agentId: "a1", widgetId: "w1", title: "x" })).statusCode).toBe(400);
    expect(await pages.list()).toEqual([]);
    for (let i = 0; i < MAX_PAGES; i += 1) { widget("a1", `f${i}`); await pinOf("a1", `f${i}`); }
    const full = await post("a1", "w1");
    expect([full.statusCode, full.json()]).toEqual([409, { error: FULL_ERR }]);
  });

  it("GET lists each page with its widget and agentGone", async () => {
    widget("a1", "w1", { "status.json": JSON.stringify({ last: { at: 5, ok: false, mode: "script", error: "boom" } }) });
    await agents.save(rec("a2", { label: "Old helper" }));
    widget("a2", "w1");
    await agents.save(rec("a3"));
    const gone = widget("a3", "w1");
    const p1 = await pinOf("a1", "w1");
    const p2 = await pages.pin({ agentId: "a2", widgetId: "w1", title: "w1", agentTitle: "Old helper", device: "laptop" });
    const p3 = await pinOf("a3", "w1");
    await agents.delete("a2");
    rmSync(gone, { recursive: true });
    const res = await call("GET", "/api/pages", user);
    expect(res.statusCode).toBe(200);
    const list = res.json().pages;
    expect(list.map((p: { id: string }) => p.id)).toEqual([p1.id, p2.ok && p2.page.id, p3.id]);
    expect(list[0]).toMatchObject({ agentGone: false, agentTitle: "Shop numbers", widget: { id: "w1", status: { ok: false, error: "boom" } } });
    expect(list[1]).toMatchObject({ agentGone: true, agentTitle: "Old helper", widget: { id: "w1" } });
    expect(list[2]).toMatchObject({ agentGone: false, widget: null });
  });

  it("GET: a record file that cannot be read is not a deleted agent; a widget that cannot be read shows no widget", async () => {
    await agents.save(rec("a2", { label: "Ops" }));
    widget("a1", "w1"); widget("a1", "w2"); widget("a2", "w3");
    const p1 = await pinOf("a1", "w1");
    const p2 = await pinOf("a1", "w2");
    const p3 = await pages.pin({ agentId: "a2", widgetId: "w3", title: "w3", agentTitle: "Ops before", device: "laptop" });
    writeFileSync(join(base, "agents", "a2.json"), "{not json");
    const info = widgets.info.bind(widgets);
    vi.spyOn(widgets, "info").mockImplementation(async (a: string, w: string) => { if (w === "w2") throw new Error("EIO"); return info(a, w); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await call("GET", "/api/pages", user);
    expect(res.statusCode).toBe(200);
    const list = res.json().pages as { id: string; agentGone: boolean; agentTitle: string; widget: { id: string } | null }[];
    expect(list.map((p) => [p.id, p.agentGone, p.widget?.id ?? null])).toEqual([[p1.id, false, "w1"], [p2.id, false, null], [p3.ok && p3.page.id, false, "w3"]]);
    // The name stays as stored: the record cannot give a new one.
    expect(list[2].agentTitle).toBe("Ops before");
    expect((await pages.find("a2", "w3"))?.agentTitle).toBe("Ops before");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("DELETE of a page whose record file cannot be read only unpins: every widget folder of the agent stays", async () => {
    await agents.save(rec("a2"));
    const w1 = widget("a2", "w1");
    const w2 = widget("a2", "w2");
    const p1 = await pinOf("a2", "w1");
    writeFileSync(join(base, "agents", "a2.json"), "{not json");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await call("DELETE", `/api/pages/${p1.id}`, user)).statusCode).toBe(200);
    expect(await pages.list()).toEqual([]);
    expect([existsSync(w1), existsSync(w2)]).toEqual([true, true]);
  });

  it("a pin list that cannot be read: GET answers 500, and the delete of an agent keeps every widget folder", async () => {
    const w1 = widget("a1", "w1");
    const w2 = widget("a1", "w2");
    await pinOf("a1", "w1");
    writeFileSync(join(base, "pages", "pages.json"), "{");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await call("GET", "/api/pages", user)).statusCode).toBe(500);
    await widgets.removeAgent("a1");
    expect([existsSync(w1), existsSync(w2)]).toEqual([true, true]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("GET keeps agentTitle up to date", async () => {
    widget("a1", "w1");
    const page = await pinOf("a1", "w1");
    expect(page.agentTitle).toBe("a1");
    expect((await call("GET", "/api/pages", user)).json().pages[0].agentTitle).toBe("Shop numbers");
    expect((await pages.get(page.id))?.agentTitle).toBe("Shop numbers");
    await agents.save(rec("a1", { label: "Shop numbers v2" }));
    expect((await call("GET", "/api/pages", user)).json().pages[0].agentTitle).toBe("Shop numbers v2");
    // A deleted agent keeps the last name.
    await agents.delete("a1");
    expect((await call("GET", "/api/pages", user)).json().pages[0]).toMatchObject({ agentGone: true, agentTitle: "Shop numbers v2" });
  });

  it("PATCH renames and moves; bad title 400; unknown 404", async () => {
    for (const w of ["a", "b", "c"]) widget("a1", w);
    const [a, b, c] = [await pinOf("a1", "a"), await pinOf("a1", "b"), await pinOf("a1", "c")];
    const patch = (id: string, body: object) => call("PATCH", `/api/pages/${id}`, user, body);
    const moved = await patch(c.id, { order: 0 });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().page).toMatchObject({ id: c.id, order: 0, agentGone: false, widget: { id: "c" } });
    expect((await pages.list()).map((p) => p.id)).toEqual([c.id, a.id, b.id]);
    expect((await patch(a.id, { title: "  Sales  " })).json().page).toMatchObject({ title: "Sales", order: 1 });
    for (const body of [{ title: "" }, { title: "   " }, { title: "x".repeat(81) }, { title: "a\nb" }, { title: 5 }, { order: 12 }, { order: -1 }, { order: 1.5 }, { order: "1" }, { foo: 1 }, {}]) {
      expect((await patch(b.id, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await pages.get(b.id))).toMatchObject({ title: "b", order: 2 });
    expect((await patch("p999999999", { title: "x" })).statusCode).toBe(404);
    expect((await patch("nope", { title: "x" })).statusCode).toBe(404);
  });

  it("DELETE unpins; for a deleted agent it also removes the widget folder", async () => {
    const live = widget("a1", "w1");
    await agents.save(rec("a2"));
    const kept = widget("a2", "w1");
    const p1 = await pinOf("a1", "w1");
    const p2 = await pinOf("a2", "w1");
    await agents.delete("a2");
    expect((await call("DELETE", `/api/pages/${p1.id}`, user)).statusCode).toBe(200);
    expect(existsSync(live)).toBe(true);
    expect((await call("DELETE", `/api/pages/${p2.id}`, user)).statusCode).toBe(200);
    expect(existsSync(kept)).toBe(false);
    expect(await pages.list()).toEqual([]);
    expect((await call("DELETE", `/api/pages/${p2.id}`, user)).statusCode).toBe(404);
    expect((await call("DELETE", "/api/pages/nope", user)).statusCode).toBe(404);
  });

  it("DELETE of the pages of a deleted agent: its folder goes with the last page", async () => {
    await agents.save(rec("a2"));
    const w1 = widget("a2", "w1");
    const w2 = widget("a2", "w2");
    const p1 = await pinOf("a2", "w1");
    const p2 = await pinOf("a2", "w2");
    await agents.delete("a2");
    await widgets.removeAgent("a2");
    expect([existsSync(w1), existsSync(w2)]).toEqual([true, true]);
    expect((await call("DELETE", `/api/pages/${p1.id}`, user)).statusCode).toBe(200);
    expect([existsSync(w1), existsSync(w2), existsSync(join(widgets.root, "a2"))]).toEqual([false, true, true]);
    expect((await call("DELETE", `/api/pages/${p2.id}`, user)).statusCode).toBe(200);
    expect(existsSync(join(widgets.root, "a2"))).toBe(false);
  });
});
