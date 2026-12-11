// src/components/SecretAsk.test.ts — a secret ticket on screen: the ask, the name and the note as
// plain text, one value field that is not a sign-in field (hidden, no fill, no offer to keep it),
// Save secret (off while the field is empty) · No, the keys s and n in the Queue only, and no field
// or buttons for a device that only reads.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { SecretAsk, SecretButtons } from "./SecretAsk";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const item = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q1", kind: "question", agentId: "agent-5f2a91c0", createdBy: { agentId: "agent-5f2a91c0", kind: "worker" }, repo: "workspace", area: "workspace",
  title: "Weather key", body: "The digest reads the weather.", blocking: true, status: "open", answerSeq: 0, history: [], createdAt: 1, updatedAt: 1,
  secret: { name: "WEATHER_API_KEY", note: "For the daily digest" }, ...o,
} as QueueItem);
const cls = { b: "b", pri: "pri", key: "key", err: "err", acts: "acts" };
const answer = { readOnly: false, cls, onNo: () => {}, onSave: async () => ({ ok: false as const, status: 0, error: "" }) };
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<kbd[^>]*>(.)<\/kbd>/, " [$1]"));
const inputs = (html: string) => [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]);

describe("the part of a secret ticket", () => {
  it("the ask, the name and the note, the value field, the line on who can use it, then Save secret · No", () => {
    const html = render(createElement(SecretAsk, { item: item(), phone: false, agentTitle: "Daily digest", answer }));
    const text = html.replace(/<[^>]+>/g, "|").split("|").filter((x) => x.trim());
    expect(text).toEqual([
      "Agent ", "Daily digest", " asks for a secret.", "Name", "WEATHER_API_KEY", "Note", "For the daily digest", "Value", "Show",
      "After the save, every agent of this console can use it.", "Save secret", "s", "No", "n",
    ]);
    expect(buttons(html)).toEqual(["Show", "Save secret [s]", "No [n]"]);
    // Save secret is off while the field is empty.
    expect(html).toMatch(/<button type="button" class="b pri" disabled="">Save secret/);
  });

  it("the value field: hidden, empty, not a sign-in field, and no offer to keep it", () => {
    const [field, ...more] = inputs(render(createElement(SecretAsk, { item: item(), phone: false, agentTitle: "A", answer })));
    expect(more).toEqual([]);
    expect(field).toContain('type="password"');
    expect(field).toContain('value=""');
    for (const a of ['autoComplete="off"', 'autoCapitalize="off"', 'autoCorrect="off"', 'spellCheck="false"',
      'data-1p-ignore="true"', 'data-lpignore="true"', 'data-bwignore="true"', 'data-form-type="other"', 'placeholder="Paste the value here"']) {
      expect(field!.toLowerCase(), a).toContain(a.toLowerCase());
    }
    expect(field).not.toMatch(/\bname=/);
  });

  it("the chat card and the phone: no keys; read-only or with no answer part: no field and no buttons", () => {
    expect(buttons(render(createElement(SecretAsk, { item: item(), phone: false, card: true, agentTitle: "A", answer })))).toEqual(["Show", "Save secret", "No"]);
    expect(buttons(render(createElement(SecretAsk, { item: item(), phone: true, agentTitle: "A", answer })))).toEqual(["Show", "Save secret", "No"]);
    // The Queue pane shows the buttons in its own foot.
    expect(buttons(render(createElement(SecretAsk, { item: item(), phone: false, agentTitle: "A", answer, buttons: false })))).toEqual(["Show"]);
    for (const props of [{ answer: { ...answer, readOnly: true } }, {}]) {
      const html = render(createElement(SecretAsk, { item: item(), phone: false, agentTitle: "A", ...props }));
      expect(inputs(html)).toEqual([]);
      expect(buttons(html)).toEqual([]);
      expect(html).toContain("WEATHER_API_KEY");
    }
  });

  it("the foot's buttons: Save secret [s] off while empty, No [n]", () => {
    const html = render(createElement(SecretButtons, { item: item(), cls, keys: true, onNo: () => {} }));
    expect(buttons(html)).toEqual(["Save secret [s]", "No [n]"]);
    expect(html).toMatch(/class="b pri" disabled="">Save secret/);
  });

  it("the agent's words are plain text: no markup comes through", () => {
    const html = render(createElement(SecretAsk, {
      item: item({ secret: { name: "WEATHER_API_KEY", note: "<img src=x onerror=alert(1)>" } }), phone: false, agentTitle: "<i>A</i>", answer,
    }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<i>A</i>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
