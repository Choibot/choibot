// src/components/QueueBacklog.test.ts — the Backlog in the reading pane: the Later menu of an open
// ticket, the pane of a ticket on hold (answer it, or Back to the Queue) and the pane of a ticket on
// hold whose agent is gone (Give to a lead, Delete…), the thread's line of a ticket on hold, and the
// ideas of the user: the add field, an idea's row in the Backlog group and its pane.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import type { Idea } from "../../server/chief/backlog/ideas";
import { BacklogGroup, Closed, Detail, IdeaField, IdeaPane, IdeaRow } from "./QueueView";
import { endedText, phaseOf } from "./ThreadTicket";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const NOW = 10_000_000;
const OPTS = [{ key: "A", label: "Keep it" }, { key: "B", label: "Drop it" }];
const ticket = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q1", kind: "choice", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "r", area: "x", choice: { options: OPTS },
  title: "Pick one", body: "", createdAt: NOW - 5 * 60_000, updatedAt: NOW, status: "open", blocking: true, history: [], answerSeq: 0, ...o,
});
const HELD = ticket({ status: "snoozed", backlog: { at: NOW - 60_000 } });
const GONE = ticket({ status: "withdrawn", lastError: "agent-gone", closedAt: NOW - 60_000, backlog: { at: NOW - 120_000 } });
const no = (): void => {};
type Extra = { readOnly?: boolean; phone?: boolean; onToQueue?: () => void };
const open = (i: QueueItem, o: Extra = {}): string => renderToStaticMarkup(createElement(Detail, {
  item: i, now: NOW, readOnly: o.readOnly ?? false, userAuth: "log", draft: "", onDraft: no, replyRef: { current: null }, onReplyFocus: no, onReplyBlur: no,
  onZoom: no, diffPath: null, onDiff: no, onPick: no, onAct: no, onSend: no, onOpenAgent: no, ...(o.phone ? { onBack: no } : {}),
  ...(o.onToQueue ? { onToQueue: o.onToQueue } : {}),
}));
const closed = (i: QueueItem, o: { give?: React.ReactNode; onForget?: () => void; readOnly?: boolean } = {}): string => renderToStaticMarkup(createElement(Closed, {
  item: i, now: NOW, readOnly: o.readOnly ?? false, userAuth: "log", canUndo: false, onUndo: no, onDeliver: no, onZoom: no, onOpenAgent: no,
  ...(o.give !== undefined ? { give: o.give } : {}), ...(o.onForget ? { onForget: o.onForget } : {}),
}));
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1].replace(/<kbd.*?<\/kbd>/g, "").replace(/<[^>]*>/g, "").trim());
// The text on the screen (no tags, no attributes).
const shown = (html: string): string => html.replace(/<[^>]*>/g, " ");
const footButtons = (html: string): string[] => buttons(html).filter((b) => b !== "Open agent");

describe("Later: Snooze 1 h or Move to backlog", () => {
  it("an open ticket of an agent has one Later menu in place of the Snooze button", () => {
    const html = open(ticket());
    expect(buttons(html)).toContain("Later");
    expect(buttons(html)).not.toContain("Snooze 1 h");
    expect(html).toMatch(/aria-haspopup="menu"[^>]*>Later/);
  });
  it("a ticket that cannot go on hold (the console's own, a notice) keeps the one Snooze button", () => {
    const deploy = ticket({ kind: "deploy", agentId: "console", choice: undefined, deploy: { commits: [] } as unknown as QueueItem["deploy"] });
    expect(buttons(open(deploy))).toContain("Snooze 1 h");
    expect(buttons(open(deploy))).not.toContain("Later");
  });
  it("read-only: no Later", () => {
    expect(buttons(open(ticket(), { readOnly: true }))).not.toContain("Later");
  });
});

describe("the pane of a ticket on hold", () => {
  it("says On hold one time (in its head), has one Back to the Queue, and keeps its answer controls", () => {
    const html = open(HELD, { onToQueue: no });
    expect(shown(html).match(/On hold/g)).toHaveLength(1);
    expect(html).not.toContain("<b>On hold</b>");
    expect(buttons(html).filter((b) => b === "Back to the Queue")).toHaveLength(1);
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Reply"');
    expect(html).not.toMatch(/Snoozed until|Snooze 1 h|>Later/);
  });
  it("its head says On hold, never Snoozed", () => {
    // The kind is the tag before the line; the line starts with the state.
    const html = open(HELD, { onToQueue: no });
    expect(html).toMatch(/data-q="choice">Choice<\/span><span class="[^"]*" title="On hold · r · agent a1 · 5 min">/);
  });
  it("read-only: On hold one time, and no Back to the Queue", () => {
    const html = open(HELD, { onToQueue: no, readOnly: true });
    expect(shown(html).match(/On hold/g)).toHaveLength(1);
    expect(buttons(html)).not.toContain("Back to the Queue");
  });
});

describe("the pane of a ticket on hold whose agent is gone", () => {
  it("has the Give to a lead slot and Delete…, and no answer", () => {
    const html = closed(GONE, { give: createElement("button", { type: "button" }, "Give to a lead"), onForget: no });
    expect(footButtons(html)).toEqual(["Give to a lead", "Delete…"]);
    expect(html).toContain("Agent gone");
    expect(html).not.toMatch(/Snoozed until/);
  });
  it("read-only: no Delete…", () => {
    expect(footButtons(closed(GONE, { onForget: no, readOnly: true }))).toEqual([]);
  });
  it("a ticket of Done today with no Backlog mark has no Delete…", () => {
    const { backlog: _b, ...plain } = GONE;
    expect(footButtons(closed(plain, { onForget: no }))).toEqual([]);
  });
});

describe("the thread's line of a ticket on hold", () => {
  it("says on hold, never snoozed until", () => {
    expect(phaseOf(HELD, "hold")).toEqual({ word: "on hold", tone: "idle" });
    expect(endedText(HELD, "hold", NOW)).toBe("On hold");
  });
});

const IDEA: Idea = { id: "i00000001", text: "Try a darker list head", at: NOW - 5 * 60_000, updatedAt: NOW - 5 * 60_000 };
const okWrite = async () => ({ ok: true as const });
const ideaPane = (o: { phone?: boolean; give?: React.ReactNode } = {}): string => renderToStaticMarkup(createElement(IdeaPane, {
  idea: IDEA, now: NOW, onSave: okWrite, onDelete: okWrite, ...(o.phone ? { onBack: no } : { onClose: no }), ...(o.give !== undefined ? { give: o.give } : {}),
}));

describe("the ideas of the user", () => {
  it("the add field: one line, Add an idea…, and it stops at 120 signs; no other words", () => {
    const html = renderToStaticMarkup(createElement(IdeaField, { inputRef: { current: null }, onAdd: okWrite, onLeave: no }));
    expect(html.match(/<input/g)).toHaveLength(1);
    expect(html).not.toContain("<textarea");
    expect(html).toContain('placeholder="Add an idea…"');
    expect(html).toContain('maxLength="120"');
    expect(shown(html).trim()).toBe("");
  });
  it("an idea's row: its text, then Idea · its age", () => {
    const html = renderToStaticMarkup(createElement(IdeaRow, { idea: IDEA, now: NOW, selected: false, onOpen: no }));
    expect(shown(html).replace(/\s+/g, " ").trim()).toBe("Try a darker list head Idea · 5 min");
    expect(html).toContain('data-tone="idle"');
    expect(html).toContain('role="button"');
  });
  it("the Backlog group counts the ideas, and shows the tickets first, then the ideas", () => {
    const rows = (t: string) => createElement("i", null, t);
    const html = renderToStaticMarkup(createElement(BacklogGroup, { count: 3, open: true, onToggle: no, ticketRows: rows("T"), ideaRows: rows("I") }));
    expect(shown(html).replace(/\s+/g, " ").trim()).toBe("Backlog 3 T I");
    expect(renderToStaticMarkup(createElement(BacklogGroup, { count: 0, open: true, onToggle: no, ticketRows: null, ideaRows: null }))).toBe("");
  });
  it("an idea's pane: its text to change in place, No agent gets it. one time, Give to a lead and Delete…", () => {
    const html = ideaPane({ give: createElement("button", { type: "button" }, "Give to a lead") });
    expect(html).toContain('aria-label="Idea"');
    expect(html).toMatch(/<textarea[^>]*maxLength="120"[^>]*>Try a darker list head<\/textarea>/);
    expect(shown(html).match(/No agent gets it\./g)).toHaveLength(1);
    expect(buttons(html)).toEqual(["Close", "Give to a lead", "Delete…"]);
  });
  it("its words: Idea, the age, the line, and the buttons; nothing else is promised", () => {
    const html = ideaPane({ give: createElement("button", { type: "button" }, "Give to a lead") });
    const words = shown(html.replace(/<textarea[^>]*>.*?<\/textarea>/, "")).replace(/<kbd.*?<\/kbd>/g, "").replace(/\s+/g, " ").trim();
    expect(words).toBe("Idea · 5 min Close Esc No agent gets it. Give to a lead Delete…");
  });
  it("on a phone: the back control, no Close", () => {
    const html = ideaPane({ phone: true });
    expect(buttons(html)).toEqual(["Queue", "Delete…"]);
    expect(html).toContain('aria-label="Back to the Queue"');
  });
});
