// src/components/QueueDoc.test.ts — the document of a doc ticket: the renderer's rules (tables
// render; raw HTML is text; no image loads; a link is its text and its address and never a
// javascript: or data: link) and the block's one Download control.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { renderDocMarkdown } from "../lib/markdown";
import { docWaitHeight } from "../lib/queueDoc";
import { QueueDoc } from "./QueueDoc";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const r = (src: string) => renderDocMarkdown(src);
const ANCHORS = /<a\b[^>]*>/g;
const hrefs = (html: string) => [...html.matchAll(/<a\b[^>]*href="([^"]*)"/g)].map((m) => m[1]);

describe("renderDocMarkdown", () => {
  it("headings, lists, code and quotes render; headings get no id", () => {
    const html = r("# Plan\n\n## Steps\n\n1. one\n2. two\n\n- a\n- b\n\n> said\n\n```ts\nconst x = 1;\n```\n\n`code` and **bold**");
    expect(html).toContain("<h1>Plan</h1>");
    expect(html).toContain("<h2>Steps</h2>");
    expect(html).toMatch(/<ol>\s*<li>one<\/li>/);
    expect(html).toContain("<blockquote>");
    expect(html).toContain('<pre><code class="hljs">');
    expect(html).toContain("<code>code</code> and <strong>bold</strong>");
    expect(html).not.toMatch(/ id=/);
  });
  it("a table renders, in a box that scrolls sideways; its cell alignment stays", () => {
    const html = r("| Name | Count |\n|:-----|------:|\n| a | 1 |\n| b | 2 |\n");
    expect(html).toContain("<div data-table><table>");
    expect(html).toMatch(/<th align="left">Name<\/th>\s*<th align="right">Count<\/th>/);
    expect(html).toMatch(/<td align="left">b<\/td>\s*<td align="right">2<\/td>/);
  });
  it("raw HTML shows as text: a script, an image with a handler, a frame, a style, a form", () => {
    const src = [
      "<script>alert(1)</script>",
      "",
      'Inline <img src="https://evil.example/p.png" onerror="alert(2)"> and <b onclick="x()">b</b>.',
      "",
      '<iframe src="https://evil.example/"></iframe>',
      "",
      "<style>body{display:none}</style>",
      "",
      '<form action="https://evil.example/"><input name="q"></form>',
    ].join("\n");
    const html = r(src);
    expect(html).not.toMatch(/<(script|img|iframe|style|form|input|b)\b/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=\"https://evil.example/p.png\" onerror=\"alert(2)\"&gt;");
    expect(html).toContain("&lt;iframe");
  });
  it("no image is loaded: an image is its alt text and its address", () => {
    const html = r('![The chart](https://example.com/chart.png "title") and ![](https://example.com/x.png) and ![d](data:image/png;base64,AAAA)');
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(ANCHORS);
    expect(html).toContain('<span data-image="">[image: The chart]</span> <span class="link-addr">https://example.com/chart.png</span>');
    expect(html).toContain('<span data-image="">[image]</span> <span class="link-addr">https://example.com/x.png</span>');
    expect(html).toContain('<span data-image="">[image: d]</span> <span class="link-addr">data:image/png;base64,AAAA</span>');
  });
  it("a link is its text and its address; a bare address shows once", () => {
    const html = r("See [the docs](https://example.com/docs) or <https://example.com/a>, mail [us](mailto:a@example.com).");
    expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">the docs</a> <span class="link-addr">https://example.com/docs</span>');
    expect(html).toContain('<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>,');
    expect(html).toContain('<a href="mailto:a@example.com" target="_blank" rel="noopener noreferrer">us</a> <span class="link-addr">mailto:a@example.com</span>');
  });
  it("a javascript:, data:, vbscript: or file: link is never a link: its text and its address as text", () => {
    const inputs = [
      "[x](javascript:alert(1))",
      "[x](JaVaScRiPt:alert(1))",
      "[x](<javascript:alert(1)>)",
      "[x](&#x6A;avascript:alert(1))",
      "[x](java%0Ascript:alert(1))",
      "[x](data:text/html;base64,PHNjcmlwdD4=)",
      "[x](vbscript:msgbox(1))",
      "[x](file:///etc/passwd)",
      "[x](//evil.example/)",
      "[x][r]\n\n[r]: javascript:alert(1)",
      "<javascript:alert(1)>",
    ];
    for (const src of inputs) {
      const html = r(src);
      expect(html, src).not.toMatch(ANCHORS);
      expect(html, src).not.toMatch(/href=/);
    }
    expect(r("[x](javascript:alert(1))")).toBe('<p><span data-link="">x</span> <span class="link-addr">javascript:alert(1)</span></p>\n');
    expect(r("[x](data:text/html;base64,PHNjcmlwdD4=)")).toContain('<span class="link-addr">data:text/html;base64,PHNjcmlwdD4=</span>');
  });
  it("every link of the page is http, https or mailto", () => {
    const html = r("[a](https://a.example) [b](http://b.example) [c](mailto:c@example.com) [d](javascript:d) [e](ftp://e.example) [f](/local) [g](#top)");
    expect(hrefs(html)).toEqual(["https://a.example", "http://b.example", "mailto:c@example.com"]);
  });
  it("an address is escaped, and a very long one is cut", () => {
    const html = r(`[x](https://example.com/?a="><script>) [y](https://example.com/${"a".repeat(400)})`);
    expect(html).not.toMatch(/<script/);
    const addr = [...html.matchAll(/<span class="link-addr">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(addr[1]!.length).toBeLessThanOrEqual(201);
    expect(addr[1]!.endsWith("…")).toBe(true);
  });
  it("links: false (a shared file): no anchor at all, each link is its text and its address", () => {
    const html = renderDocMarkdown("[the docs](https://example.com/docs) and <https://example.com/a>", { links: false });
    expect(html).not.toMatch(ANCHORS);
    expect(html).toBe('<p><span data-link="">the docs</span> <span class="link-addr">https://example.com/docs</span> and <span data-link="">https://example.com/a</span></p>\n');
  });
  it("a task list shows its boxes as text, with no form control", () => {
    const html = r("- [x] done\n- [ ] open\n");
    expect(html).not.toMatch(/<input/);
    expect(html).toContain("☑ done");
    expect(html).toContain("☐ open");
  });
  it("10 000 headings render in under 2 s", () => {
    const src = Array.from({ length: 10_000 }, (_, n) => `# Heading ${n}`).join("\n\n");
    const t0 = performance.now();
    const html = r(src);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(html.match(/<h1>/g)).toHaveLength(10_000);
  });
  it("a long line, deep nesting and a long run of marks render, in under 2 s", () => {
    const inputs = ["a".repeat(300 * 1024), `${">".repeat(5000)} deep`, "*".repeat(100_000), `${"[".repeat(20_000)}x${"]".repeat(20_000)}`, "| a |\n|---|\n" + "| b |\n".repeat(20_000)];
    for (const src of inputs) {
      const t0 = performance.now();
      expect(typeof r(src)).toBe("string");
      expect(performance.now() - t0, src.slice(0, 20)).toBeLessThan(2000);
    }
  });
});

const item = (doc: { name: string; bytes: number } | undefined): QueueItem => ({
  id: "q00000001", kind: "doc", status: "open", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" },
  repo: "app-shop", area: "app-shop", title: "Notes", body: "Read it", createdAt: 1, updatedAt: 1, blocking: false, history: [], answerSeq: 0,
  ...(doc ? { doc } : {}),
}) as QueueItem;

describe("QueueDoc", () => {
  it("shows the file's name and one Download control", () => {
    const html = renderToStaticMarkup(createElement(QueueDoc, { item: item({ name: "plan.md", bytes: 6 }) }));
    expect(html).toContain("plan.md");
    expect(html.match(/>Download</g)).toHaveLength(1);
    expect(html.match(/<(a|button)\b/g)).toHaveLength(1);
  });
  it("before the text comes: a quiet block that keeps the room of the text (no jump), and no text", () => {
    const html = renderToStaticMarkup(createElement(QueueDoc, { item: item({ name: "plan.md", bytes: 8_000 }) }));
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain(`height:${docWaitHeight(8_000)}px`);
  });
  it("shows nothing for an item with no document", () => {
    expect(renderToStaticMarkup(createElement(QueueDoc, { item: item(undefined) }))).toBe("");
  });
});
