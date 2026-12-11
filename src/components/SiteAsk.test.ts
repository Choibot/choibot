// src/components/SiteAsk.test.ts — a site ticket in the Queue: the lines of the card in order, the
// buttons ("Look at it", "Open in a new tab", then Keep · No or Replace · No for a new version),
// none read-only, and the agent's text as plain text.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { QueueItem, SiteTicket } from "../../server/chief/queue/types";
import { SiteAsk, siteAskLines } from "./SiteAsk";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const facts: SiteTicket = {
  id: "s00000001", files: 12, bytes: 340 * 1024, names: ["index.html", "style.css", "app.js"], pictures: 9, fonts: 0,
  warnings: [{ file: "about.html", kind: "email" }], checks: 1, topLinks: 0,
};
const item = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q1", kind: "site", agentId: "agent-5f2a91c0", createdBy: { agentId: "agent-5f2a91c0", kind: "worker" }, repo: "workspace", area: "workspace",
  title: "Landing page", body: "The new landing page, ready to look at.", blocking: true, status: "open", answerSeq: 0, history: [], createdAt: 1, updatedAt: 1,
  site: facts, ...o,
} as QueueItem);
const cls = { b: "b", pri: "pri", key: "key", err: "err", acts: "acts" };
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]+)/g)].map((m) => m[1]);
const texts = (html: string) => [...html.matchAll(/<(?:h2|p)[^>]*>([^<]*)</g)].map((m) => m[1]!.replace(/&quot;/g, '"').replace(/&#x27;/g, "'"));

describe("the card of a site ticket", () => {
  it("the lines of the card, in order, each one time: a first version has the ticket's own title and text", () => {
    const html = render(createElement(SiteAsk, { item: item(), phone: false, agentTitle: "Shop front" }));
    expect(texts(html)).toEqual([
      "Landing page",
      "The new landing page, ready to look at.",
      "12 files · 340 KB · index.html, style.css, app.js, 9 pictures",
      "1 thing to check before you share: an e-mail address in about.html",
    ]);
    // No empty line for a ticket with no text.
    expect(texts(render(createElement(SiteAsk, { item: item({ body: " " }), phone: false, agentTitle: "Shop front" })))[1]).toBe("12 files · 340 KB · index.html, style.css, app.js, 9 pictures");
    // A new version keeps the line that names the kept site, then the ask.
    const next = item({ site: { ...facts, replaces: "s00000002", replacesTitle: "Shop" } });
    expect(texts(render(createElement(SiteAsk, { item: next, phone: false, agentTitle: "Shop front" }))).slice(0, 2)).toEqual([
      'New version of site "Shop"',
      "Landing page: the new landing page, ready to look at.",
    ]);
  });

  it("a new version of a kept site names that site; links from the top get their own line", () => {
    const lines = siteAskLines(item({ site: { ...facts, replaces: "s00000002", replacesTitle: "Shop", warnings: [{ file: "index.html", kind: "top-links" }], checks: 0, topLinks: 1 } }), "Shop front");
    expect(lines).toMatchObject({
      head: 'New version of site "Shop"', checks: null,
      topLinks: "This site uses links from the top (/…) in index.html. Build it with relative links.",
    });
    expect(siteAskLines(item({ site: undefined }), "x")).toBeNull();
  });

  it("a new version of a site that is shared now: one line in place of the line of the things to check", () => {
    const next = (o: Partial<SiteTicket> = {}) => item({ site: { ...facts, replaces: "s00000002", replacesTitle: "Shop", ...o } });
    expect(siteAskLines(next(), "A", true)?.checks).toBe("This site is shared: Replace stops the sharing. 1 thing to check: an e-mail address in about.html");
    expect(siteAskLines(next({ warnings: [], checks: 0 }), "A", true)?.checks).toBe("This site is shared: the link will open the new version.");
    expect(siteAskLines(next(), "A", false)?.checks).toBe("1 thing to check before you share: an e-mail address in about.html");
    expect(siteAskLines(next({ warnings: [], checks: 0 }), "A", false)?.checks).toBeNull();
    // Not a new version: the site is not shared yet, the usual line.
    expect(siteAskLines(item(), "A", true)?.checks).toBe("1 thing to check before you share: an e-mail address in about.html");
    const shown = texts(render(createElement(SiteAsk, { item: next(), phone: false, agentTitle: "A" })));
    expect(shown.filter((l) => l.includes("to check"))).toHaveLength(1);
  });

  it("Look at it, Open in a new tab, Keep · No; Replace · No for a new version; no buttons read-only or with no answer part", () => {
    const answer = { readOnly: false, cls, onAnswer: () => {} };
    expect(buttons(render(createElement(SiteAsk, { item: item(), phone: false, agentTitle: "A", answer })))).toEqual(["Look at it", "Open in a new tab", "Keep", "No"]);
    const next = item({ site: { ...facts, replaces: "s00000002" } });
    expect(buttons(render(createElement(SiteAsk, { item: next, phone: false, agentTitle: "A", answer })))).toEqual(["Look at it", "Open in a new tab", "Replace", "No"]);
    expect(buttons(render(createElement(SiteAsk, { item: item(), phone: false, agentTitle: "A", answer: { ...answer, readOnly: true } })))).toEqual([]);
    expect(buttons(render(createElement(SiteAsk, { item: item(), phone: false, agentTitle: "A" })))).toEqual([]);
  });

  it("the agent's text is plain text: no markup comes through", () => {
    const html = render(createElement(SiteAsk, { item: item({ title: "<b>x</b>", body: "<img src=x onerror=alert(1)>" }), phone: false, agentTitle: "<i>A</i>" }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
  });
});
