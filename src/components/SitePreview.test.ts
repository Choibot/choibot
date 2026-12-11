// src/components/SitePreview.test.ts — "Look at it" (spec 4c): the press (POST /api/sites/:id/preview),
// the words of the bar, the frame of the overlay, and the button on a site ticket and on each row
// of Settings > Sites.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueueItem, SiteTicket } from "../../server/chief/queue/types";
import { LOOK_AT_IT, previewBarWords, previewSite, tabSite, type SiteRow } from "../lib/sites";
import { Detail } from "./QueueView";
import { SiteAsk } from "./SiteAsk";
import { SitePreviewView } from "./SitePreview";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));
// The share parts of a ticket's head show only when the share tool is set (a browser store): here
// a mark stands for each, so the render shows where the Queue puts them.
vi.mock("./QueueShare", () => ({ ShareHead: () => "[share-head]", SharePanel: () => "[share-panel]" }));
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const KEY = "ab".repeat(32);
const URL_OK = `/site-preview/${KEY}/`;
// The words that a person reads in the markup (text nodes and the labels).
const words = (html: string) => [
  ...[...html.matchAll(/>([^<]+)</g)].map((m) => m[1]!),
  ...[...html.matchAll(/(?:aria-label|title)="([^"]*)"/g)].map((m) => m[1]!),
].join(" ").replace(/&quot;/g, '"');
const FORBIDDEN = /sandbox|container|isolated|encrypted|vault|\bsafe\b/i;

describe("the press", () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const stub = (res: Response | (() => never)) => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => (typeof res === "function" ? res() : res));
    globalThis.fetch = f as unknown as typeof fetch;
    return f;
  };

  it("a POST to the site's preview route; the answer is the frame's address", async () => {
    const f = stub(json(200, { url: URL_OK }));
    expect(await previewSite("s00000001")).toEqual({ ok: true, url: URL_OK });
    expect(f.mock.calls[0]![0]).toBe("/api/sites/s00000001/preview");
    expect(f.mock.calls[0]![1]?.method).toBe("POST");
  });

  it("an address of another form is not used; a refusal gives the server's text; no answer", async () => {
    for (const url of [`/site-preview/${KEY}`, `https://x.example/site-preview/${KEY}/`, `/site-preview/${KEY.toUpperCase()}/`, `/api/sites/`, 7, null]) {
      stub(json(200, { url }));
      expect(await previewSite("s00000001"), String(url)).toEqual({ ok: false, error: "The console did not answer" });
    }
    stub(json(404, { error: "No such site." }));
    expect(await previewSite("s00000001")).toEqual({ ok: false, error: "No such site." });
    stub(() => { throw new Error("offline"); });
    expect(await previewSite("s00000001")).toEqual({ ok: false, error: "The console did not answer" });
  });

  it("a bad id is not sent", async () => {
    const f = stub(json(200, { url: URL_OK }));
    expect(await previewSite("../x")).toEqual({ ok: false, error: "This site is not known" });
    expect(await tabSite("../x")).toEqual({ ok: false, error: "This site is not known" });
    expect(f).not.toHaveBeenCalled();
  });

  it("Open in a new tab asks for a tab key (its own route), with the same checks of the answer", async () => {
    const f = stub(json(200, { url: URL_OK }));
    expect(await tabSite("s00000001")).toEqual({ ok: true, url: URL_OK });
    expect(f.mock.calls[0]![0]).toBe("/api/sites/s00000001/tab");
    expect(f.mock.calls[0]![1]?.method).toBe("POST");
    stub(json(200, { url: `https://x.example/site-preview/${KEY}/` }));
    expect(await tabSite("s00000001")).toEqual({ ok: false, error: "The console did not answer" });
    stub(json(403, { error: "Only the person can do this." }));
    expect(await tabSite("s00000001")).toEqual({ ok: false, error: "Only the person can do this." });
  });
});

describe("the overlay", () => {
  const facts = { title: "Landing page", agentName: "Shop front", files: 12 };

  it("the bar: Preview: <title> · by agent \"<name>\" · <n> files", () => {
    expect(previewBarWords(facts)).toEqual({ title: "Preview: Landing page", by: 'by agent "Shop front" · 12 files' });
    expect(previewBarWords({ ...facts, files: 1 }).by).toBe('by agent "Shop front" · 1 file');
  });

  it("the frame: allow-scripts only, no referrer, the folder's index.html; one Close button", () => {
    const html = render(createElement(SitePreviewView, { facts, url: URL_OK, onClose: () => {} }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    const frame = /<iframe[^>]*>/.exec(html)![0];
    expect(frame).toContain('sandbox="allow-scripts"');
    expect(frame).not.toContain("allow-same-origin");
    expect(frame).toMatch(/referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/);
    expect(frame).toContain(`src="${URL_OK}index.html"`);
    expect([...html.matchAll(/<button[^>]*>([^<]+)/g)].map((m) => m[1])).toEqual(["Close"]);
    expect(words(html)).toContain("Preview: Landing page");
    expect(words(html)).toContain('by agent "Shop front" · 12 files');
    expect(words(html)).not.toMatch(FORBIDDEN);
    expect(html).not.toContain("may not show right");
  });

  it("the agent's text is plain text", () => {
    const html = render(createElement(SitePreviewView, { facts: { title: "<b>x</b>", agentName: "<i>A</i>", files: 2 }, url: URL_OK, onClose: () => {} }));
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
  });
});

describe("the button", () => {
  const facts: SiteTicket = { id: "s00000001", files: 12, bytes: 1024, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 };
  const item = { id: "q1", kind: "site", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "workspace", area: "workspace", title: "Landing page", body: "Ready.", blocking: true, status: "open", answerSeq: 0, history: [], createdAt: 1, updatedAt: 1, site: facts } as unknown as QueueItem;
  const cls = { b: "b", pri: "pri", key: "key", err: "err", acts: "acts" };
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]+)/g)].map((m) => m[1]);

  it("on a site ticket: above the answer, for a paired device only", () => {
    const answer = { readOnly: false, cls, onAnswer: () => {} };
    expect(buttons(render(createElement(SiteAsk, { item, phone: false, agentTitle: "Shop front", answer })))).toEqual([LOOK_AT_IT, "Open in a new tab", "Keep", "No"]);
    expect(buttons(render(createElement(SiteAsk, { item, phone: false, agentTitle: "Shop front" })))).toEqual([]);
    expect(LOOK_AT_IT).toBe("Look at it");
  });

  it("on each row of Settings > Sites, before Remove", async () => {
    const { SitesSettings, sitesSeen } = await import("./settings/SitesSettings");
    const row = (id: string, title: string): SiteRow => ({ id, title, agentId: "a1", agentName: "Shop front", created: 1, keptAt: 2, state: "kept", files: 3, bytes: 10 });
    sitesSeen.set("sites", { rows: [row("s00000001", "One"), row("s00000002", "Two")] });
    const html = render(createElement(SitesSettings, { phone: false, go: () => {}, has: () => false } as never));
    expect(buttons(html)).toEqual([LOOK_AT_IT, "Remove", LOOK_AT_IT, "Remove"]);
    expect(html).toContain('aria-label="Look at One"');
    expect(words(html)).not.toMatch(FORBIDDEN);
  });
});

describe("the ticket head of a site ticket", () => {
  const no = (): void => {};
  const site: SiteTicket = { id: "s00000001", files: 12, bytes: 1024, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 };
  const base = { id: "q1", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "workspace", area: "workspace", title: "Landing page", body: "Ready.", blocking: true, status: "open", answerSeq: 0, history: [], createdAt: 1, updatedAt: 1 };
  const open = (i: QueueItem, phone: boolean): string => render(createElement(Detail, {
    item: i, now: 10, readOnly: false, userAuth: "log", draft: "", onDraft: no, replyRef: { current: null }, onReplyFocus: no, onReplyBlur: no,
    onZoom: no, diffPath: null, onDiff: no, onPick: no, onAct: no, onSend: no, onOpenAgent: no, ...(phone ? { onBack: no } : {}),
  } as never));

  it("has no Share (desk and phone); a question of an agent has it", () => {
    for (const phone of [false, true]) {
      const html = open({ ...base, kind: "site", site } as unknown as QueueItem, phone);
      expect(html, `${phone}`).toContain(LOOK_AT_IT);
      expect(html, `${phone}`).not.toMatch(/\[share-|[Ss]hare/);
    }
    for (const phone of [false, true]) {
      const asked = open({ ...base, kind: "question" } as unknown as QueueItem, phone);
      expect(asked, `${phone}`).toContain("[share-head]");
      expect(asked, `${phone}`).toContain("[share-panel]");
    }
  });
});
