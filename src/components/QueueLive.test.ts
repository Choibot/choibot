// src/components/QueueLive.test.ts — a live example on a ticket: one line in the open pane with
// "Open in a new tab" (SitePreview.tsx OpenSiteTab). It is never an answer: the options and the
// foot stay as they are. The person only: none read-only, none on a closed ticket.
// Also the body of a ticket with a page: the page holds the text, in the open and the closed pane.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { Closed, Detail } from "./QueueView";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const NOW = 10_000_000;
const OPTS = [{ key: "A", label: "Keep it" }, { key: "B", label: "Drop it" }];
const ticket = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q1", kind: "choice", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "r", area: "x", choice: { options: OPTS },
  title: "Pick one", body: "Two looks.", createdAt: NOW - 5 * 60_000, updatedAt: NOW, status: "open", blocking: true, history: [], answerSeq: 0,
  live: { id: "s00000001", files: 12 }, ...o,
});
const no = (): void => {};
const open = (i: QueueItem, readOnly = false): string => renderToStaticMarkup(createElement(Detail, {
  item: i, now: NOW, readOnly, userAuth: "log", draft: "", onDraft: no, replyRef: { current: null }, onReplyFocus: no, onReplyBlur: no,
  onZoom: no, diffPath: null, onDiff: no, onPick: no, onAct: no, onSend: no, onOpenAgent: no,
}));
const closed = (i: QueueItem): string => renderToStaticMarkup(createElement(Closed, {
  item: i, now: NOW, readOnly: false, userAuth: "log", canUndo: false, onUndo: no, onDeliver: no, onZoom: no, onOpenAgent: no,
}));
const line = (html: string): string | null => {
  const m = /<div [^>]*data-queue-live="">(.*?)<\/div>/.exec(html);
  return m ? m[1]!.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]*>/g, "|").replace(/\|+/g, "|").replace(/^\||\|$/g, "") : null;
};

describe("a live example", () => {
  it("one line: the word, the count and Open in a new tab, a plain button (never an answer)", () => {
    const html = open(ticket());
    expect(line(html)).toBe("Live example|12 files|Open in a new tab");
    expect(html).toMatch(/<div [^>]*data-queue-live=""><span[^>]*>Live example<\/span><span[^>]*>12 files<\/span><button type="button"[^>]*>Open in a new tab/);
    expect(line(open(ticket({ live: { id: "s00000001", files: 1 } })))).toBe("Live example|1 file|Open in a new tab");
    // The answers are the ticket's own: the options are there, and the line is not one of them.
    expect(html.indexOf('data-queue-live=""')).toBeLessThan(html.indexOf('role="radiogroup"'));
    expect(/role="radiogroup".*Open in a new tab/.test(html)).toBe(false);
  });
  it("none read-only, none on a closed ticket, none with no live example", () => {
    expect(line(open(ticket(), true))).toBeNull();
    expect(line(closed(ticket({ status: "answered", answer: { value: "A", by: "user", via: "tab", at: NOW } })))).toBeNull();
    expect(line(open(ticket({ live: undefined })))).toBeNull();
  });
});

describe("a ticket with a page", () => {
  // The body is markdown, drawn in the browser only: here its block stands for it.
  const BODY = /class="_md_[^"]*"/;
  const paged = (o: Partial<QueueItem> = {}) => ticket({ live: undefined, html: { bytes: 40, height: 300 }, ...o } as Partial<QueueItem>);
  const answered = { status: "answered", answer: { value: "A", by: "user", via: "tab", at: NOW } } as Partial<QueueItem>;
  it("the body does not show a second time: not in the open pane, not in the closed pane", () => {
    const o = open(paged());
    expect(o).toContain('data-queue-rich=""');
    expect(o).not.toMatch(BODY);
    const c = closed(paged(answered));
    expect(c).toContain('data-queue-rich=""');
    expect(c).not.toMatch(BODY);
  });
  it("with no page, the body shows in both panes", () => {
    expect(open(paged({ html: undefined }))).toMatch(BODY);
    expect(closed(paged({ html: undefined, ...answered }))).toMatch(BODY);
  });
});
