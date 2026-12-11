// server/chief/queue/pageTab.test.ts — "Open in a new tab" for a ticket's page: each limit of the
// Queue's frame holds in the tab (pageTab.ts). A tiny Fastify app with the real gate and a store of
// one item in a temp dir.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RICH_CSP } from "../../../src/lib/richTicket.js";
import { allowedWithoutDevice } from "../../frontproxy.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../auth.js";
import { makeGate } from "../gate.js";
import {
  isPageTabRequest, PAGE_TAB_CSP, PAGE_TAB_KEY_HEX, PAGE_TAB_MAX_KEYS, PAGE_TAB_MISS, PAGE_TAB_ROUTE, PAGE_TAB_TTL_MS,
  PageTabKeys, registerPageTab,
} from "./pageTab.js";
import type { QueueItem } from "./types.js";

const PAGE = `<style>.x{color:var(--ink-0)}</style><h2 class="x">Plan</h2><p><a href="https://example.com/a">the doc</a></p>`;
const ITEM = { id: "q0page001", kind: "question", title: "Plan <b>&</b> page", body: "b", html: { bytes: PAGE.length } } as unknown as QueueItem;
const PLAIN = { id: "q0plain01", kind: "question", title: "Plain", body: "b" } as unknown as QueueItem;
const KEY_URL = /^\/page-tab\/[0-9a-f]{64}$/;

let dir: string;
let app: FastifyInstance;
let keys: PageTabKeys;
let clock: number;
let user: Record<string, string>;
let gate: ReturnType<typeof makeGate>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "page-tab-"));
  writeFileSync(join(dir, "q0page001.html"), PAGE);
  const devices = new DeviceStore(join(dir, "devices.json"));
  user = { [USER_HEADER]: await devices.add("laptop") };
  const agents = { load: async (id: string) => (id === "a1" ? { id, hookToken: "tok-a1", kind: "worker" } as never : null) };
  gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } });
  clock = 1_000_000;
  keys = new PageTabKeys({ now: () => clock });
  app = Fastify();
  // An app hook that adds a cookie and a header to every answer: the tab's answers drop both.
  app.addHook("onSend", async (_req, reply, payload) => { reply.header("set-cookie", "s=1"); reply.header("x-other", "1"); return payload; });
  const items: Record<string, QueueItem> = { [ITEM.id]: ITEM, [PLAIN.id]: PLAIN };
  registerPageTab(app, { gate, keys, store: { get: async (id: string) => items[id] ?? null, pagePath: (id: string) => join(dir, `${id}.html`) } });
});
afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

const press = (id = ITEM.id, headers: Record<string, string> = user, payload: unknown = { theme: "dark" }) =>
  app.inject({ method: "POST", url: `/api/queue/${id}/page/tab`, headers, payload: payload as object });
const tabUrl = async (theme: "light" | "dark" = "dark"): Promise<string> => {
  const res = await press(ITEM.id, user, { theme });
  expect(res.statusCode).toBe(200);
  const url = (res.json() as { url: string }).url;
  expect(url).toMatch(KEY_URL);
  return url;
};
const open = (url: string, method: "GET" | "HEAD" | "POST" = "GET") => app.inject({ method, url });

const HEADERS = {
  "content-security-policy": PAGE_TAB_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
};
// A HEAD answer has no body (HTTP); its status and headers are the miss's.
const expectMiss = (res: Awaited<ReturnType<typeof open>>, head = false) => {
  expect(res.statusCode).toBe(404);
  expect(res.payload).toBe(head ? "" : PAGE_TAB_MISS);
  expect(res.headers).toMatchObject({ ...HEADERS, "content-type": "text/plain; charset=utf-8" });
  expect(res.headers["set-cookie"]).toBeUndefined();
  expect(res.headers["x-other"]).toBeUndefined();
};

describe("the policy of the tab", () => {
  it("is an empty sandbox (opaque origin, no script, no form, no popup) plus the frame's own policy (no request) and no frame", () => {
    const parts = PAGE_TAB_CSP.split(";").map((p) => p.trim());
    expect(parts[0]).toBe("sandbox");
    expect(PAGE_TAB_CSP).not.toMatch(/allow-/);
    expect(PAGE_TAB_CSP).toContain(RICH_CSP);
    expect(parts).toContain("default-src 'none'");
    expect(parts).toContain("form-action 'none'");
    expect(parts).toContain("frame-ancestors 'none'");
    expect(parts.filter((p) => p.startsWith("connect-src") || p.startsWith("script-src"))).toEqual([]);
  });
});

describe("the press: POST /api/queue/:id/page/tab", () => {
  it("is the person's only: no device and an agent are refused, and no key is made", async () => {
    expect((await press(ITEM.id, {})).statusCode).toBe(403);
    expect((await press(ITEM.id, { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" })).statusCode).toBe(403);
    expect((await press(ITEM.id, { [USER_HEADER]: "not-a-device" })).statusCode).toBe(403);
    expect(keys.size()).toBe(0);
  });
  it("takes the theme only: another value is refused; HTML in the body never reaches the tab", async () => {
    expect((await press(ITEM.id, user, { theme: "blue" })).statusCode).toBe(400);
    expect((await press(ITEM.id, user, {})).statusCode).toBe(400);
    const res = await press(ITEM.id, user, { theme: "light", html: "<script>alert(1)</script>", css: "x" });
    const doc = (await open((res.json() as { url: string }).url)).payload;
    expect(doc).not.toContain("<script");
    expect(doc).toContain("color-scheme:light");
  });
  it("404 for an item with no page and an unknown item; a stored copy that someone changed is checked again: 422, no key", async () => {
    expect((await press(PLAIN.id)).statusCode).toBe(404);
    expect((await press("q0zzzzzzz")).statusCode).toBe(404);
    writeFileSync(join(dir, "q0page001.html"), `<p>x</p><script>parent.postMessage("x","*")</script>`);
    const res = await press();
    expect(res.statusCode).toBe(422);
    expect(res.payload).not.toContain("script>");
    expect(keys.size()).toBe(0);
  });
  it("a read error goes to the queue routes' error step (api.ts guard): its answer, no key", async () => {
    const seen: string[] = [];
    const other = Fastify();
    // The page's path is a folder: the read fails with an error that is not "no such file".
    registerPageTab(other, {
      gate, keys, store: { get: async () => ITEM, pagePath: () => dir },
      guard: (fn) => async (req, reply) => {
        try { return await fn(req, reply); } catch (e) { seen.push((e as NodeJS.ErrnoException).code ?? "?"); return reply.code(500).send({ error: "internal" }); }
      },
    });
    const res = await other.inject({ method: "POST", url: `/api/queue/${ITEM.id}/page/tab`, headers: user, payload: { theme: "dark" } });
    await other.close();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "internal" });
    expect(seen).toEqual(["EISDIR"]);
    expect(keys.size()).toBe(0);
  });
});

describe("the tab: GET /page-tab/<key>", () => {
  it("is the checked page in the frame's two pages, with the policy as a header and no cookie", async () => {
    const res = await open(await tabUrl());
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ ...HEADERS, "content-type": "text/html; charset=utf-8" });
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["x-other"]).toBeUndefined();
    const doc = res.payload;
    // The frame's policy is the first thing of the head; the agent's page is in an empty sandbox.
    expect(doc.startsWith(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${RICH_CSP}">`)).toBe(true);
    expect(doc).toContain('<iframe sandbox="" srcdoc="');
    expect(doc).not.toContain("<script");
    // The stored copy, checked again: the link is text and its address.
    expect(doc).toContain("<span data-link=&quot;&quot;>the doc</span>");
    expect(doc).not.toContain("href=");
    // The ticket's title names the tab, as text.
    expect(doc).toContain("<title>Plan &lt;b&gt;&amp;&lt;/b&gt; page</title>");
  });
  it("is one use: the second visit is the miss", async () => {
    const url = await tabUrl();
    expect((await open(url)).statusCode).toBe(200);
    expectMiss(await open(url));
  });
  it("a HEAD never takes the key", async () => {
    const url = await tabUrl();
    expectMiss(await open(url, "HEAD"), true);
    expect((await open(url)).statusCode).toBe(200);
  });
  it("ends after its time", async () => {
    const url = await tabUrl();
    clock += PAGE_TAB_TTL_MS;
    expectMiss(await open(url));
  });
  it("keeps at most PAGE_TAB_MAX_KEYS keys: a new key past the cap ends the oldest", async () => {
    const first = await tabUrl();
    for (let i = 0; i < PAGE_TAB_MAX_KEYS; i++) await tabUrl();
    expect(keys.size()).toBe(PAGE_TAB_MAX_KEYS);
    expectMiss(await open(first));
  });
  it("every other address and method is the same miss, and takes no key", async () => {
    const url = await tabUrl();
    const key = url.slice("/page-tab/".length);
    for (const other of [
      `/page-tab/${key.toUpperCase()}`, `/page-tab/${key.slice(1)}`, `/page-tab/${key}0`, `/page-tab/${key}/`, `/page-tab/${key}?x=1`,
      `/page-tab/${key}/index.html`, `/page-tab/${"0".repeat(PAGE_TAB_KEY_HEX)}`, "/page-tab/", "/page-tab/x",
    ]) expectMiss(await open(other));
    expectMiss(await open(url, "POST"));
    expect((await open(url)).statusCode).toBe(200);
  });
});

describe("the gates", () => {
  it("a new tab (no device) reaches the tab's GET only", () => {
    const url = `/page-tab/${"a".repeat(64)}`;
    expect(isPageTabRequest("GET", url)).toBe(true);
    expect(allowedWithoutDevice("GET", url, PAGE_TAB_ROUTE, "/*", false)).toBe(true);
    expect(allowedWithoutDevice("HEAD", url, PAGE_TAB_ROUTE, "/*", false)).toBe(false);
    expect(allowedWithoutDevice("POST", url, PAGE_TAB_ROUTE, "/*", false)).toBe(false);
    expect(allowedWithoutDevice("GET", `${url}?x`, PAGE_TAB_ROUTE, "/*", false)).toBe(false);
    expect(allowedWithoutDevice("GET", url, "/api/queue/:id/page/tab", "/*", false)).toBe(false);
    expect(allowedWithoutDevice("GET", url, PAGE_TAB_ROUTE, "/*", true)).toBe(false);
    expect(allowedWithoutDevice("POST", "/api/queue/q0page001/page/tab", "/api/queue/:id/page/tab", "/*", false)).toBe(false);
  });
  it("the keys: a wrong key of the right form finds nothing; a key is taken one time", () => {
    const k = new PageTabKeys();
    const key = k.mint("doc");
    expect(k.take("f".repeat(64))).toBeNull();
    expect(k.take(key)).toBe("doc");
    expect(k.take(key)).toBeNull();
  });
});
