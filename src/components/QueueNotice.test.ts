// src/components/QueueNotice.test.ts — a notice in the reading pane (server/chief/queue/notice.ts):
// its title and its text are shown as the signs that the script gave, the foot has one button at a
// time (Done, or Send when there is text), and nothing of an agent's ticket is there: no agent to
// open, no share, no image.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { Closed, Detail } from "./QueueView";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const NOW = 10_000_000;
const SIGNS = "*b* _i_ [x](http://y) <b>x</b> `c` https://example.com";
const SHOWN = "*b* _i_ [x](http://y) &lt;b&gt;x&lt;/b&gt; `c` https://example.com";
const notice = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q1", kind: "question", agentId: "console", createdBy: { agentId: "console", kind: "script" }, repo: "script/notice", area: "script/notice",
  title: SIGNS, body: `${SIGNS}\n${"w".repeat(200)}`, createdAt: NOW - 5 * 60_000, updatedAt: NOW, status: "open", blocking: false, history: [], answerSeq: 0, ...o,
});
const no = (): void => {};
const open = (i: QueueItem, o: { draft?: string; readOnly?: boolean; phone?: boolean } = {}): string => renderToStaticMarkup(createElement(Detail, {
  item: i, now: NOW, readOnly: o.readOnly ?? false, userAuth: "log", draft: o.draft ?? "", onDraft: no, replyRef: { current: null }, onReplyFocus: no, onReplyBlur: no,
  onZoom: no, diffPath: null, onDiff: no, onPick: no, onAct: no, onSend: no, onOpenAgent: no, ...(o.phone ? { onBack: no } : {}),
}));
const closed = (i: QueueItem): string => renderToStaticMarkup(createElement(Closed, {
  item: i, now: NOW, readOnly: false, userAuth: "log", canUndo: false, onUndo: no, onDeliver: no, onZoom: no, onOpenAgent: no,
}));
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1].replace(/<kbd.*?<\/kbd>/g, "").replace(/<[^>]*>/g, "").trim());

const ANSWERED = notice({ status: "answered", answer: { value: "approve", by: "user", via: "tab", at: NOW }, closedAt: NOW });
const WITHDRAWN = notice({ status: "withdrawn", closedAt: NOW });

describe("a notice in the reading pane", () => {
  it("shows its title and its text as plain signs, open and closed: no link, no format", () => {
    for (const html of [open(notice()), open(notice(), { phone: true }), open(notice(), { readOnly: true }), closed(ANSWERED), closed(WITHDRAWN)]) {
      expect(html).toContain(`>${SHOWN}</h2>`);
      expect(html).toContain(`>${SHOWN}\n${"w".repeat(200)}</p>`);
      expect(html).not.toMatch(/<a[ >]|<em>|<strong>|<b>x|<code/);
    }
  });

  it("says what made it in one line, with no repo, no area and no agent to open", () => {
    // The kind is the tag before the line.
    expect(open(notice())).toMatch(/data-q="console">Notice<\/span><span class="[^"]*" title="from a script of this console · 5 min">/);
    expect(closed(ANSWERED)).toMatch(/data-q="console">Notice<\/span><span class="[^"]*" title="Answered · from a script of this console · 5 min">/);
    expect(open(notice())).not.toContain("the console itself");
    expect(buttons(open(notice()) + closed(ANSWERED))).not.toContain("Open agent");
  });

  it("the foot has one button at a time: Done, or Send when there is text", () => {
    expect(buttons(open(notice()))).toEqual(["Snooze 1 h", "Done"]);
    expect(buttons(open(notice(), { draft: "seen" }))).toEqual(["Snooze 1 h", "Send"]);
    expect(buttons(open(notice(), { draft: "  " }))).toEqual(["Snooze 1 h", "Done"]);
    expect(buttons(open(notice(), { phone: true }))).toEqual(["Queue", "Snooze 1 h", "Done"]);
    expect(buttons(open(notice(), { readOnly: true }))).toEqual([]);
  });

  it("takes no image and has no share, open and closed; a question of an agent has both", () => {
    const all = open(notice()) + open(notice(), { draft: "seen" }) + closed(ANSWERED) + closed(WITHDRAWN);
    expect(all).not.toMatch(/type="file"|[Aa]ttach|[Ss]hare/);
    const asked = open(notice({ agentId: "a1", createdBy: { agentId: "a1", kind: "worker" } }));
    expect(asked).toMatch(/[Aa]ttach/);
    expect(buttons(asked)).toContain("Open agent");
  });

  it("the closed ticket says Done or the typed text", () => {
    expect(closed(ANSWERED)).toContain("Done</b>");
    expect(closed(notice({ status: "answered", answer: { value: "reply", text: "I look at it", by: "user", via: "tab", at: NOW } }))).toContain("I look at it</b>");
    expect(closed(WITHDRAWN)).toContain("Withdrawn</b>");
    expect(buttons(closed(ANSWERED))).toEqual([]);
  });
});

it("the page can load notice.ts: its only runtime import is deploy/ticket, with no .js (the bundler maps no .js to a .ts file)", () => {
  const source = readFileSync(join(__dirname, "../../server/chief/queue/notice.ts"), "utf8");
  expect([...source.matchAll(/^import (?!type\b).*from "(.+)";$/gm)].map((m) => m[1])).toEqual(["../deploy/ticket"]);
});
