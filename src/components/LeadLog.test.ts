// src/components/LeadLog.test.ts — the log panel of a lead with no terminal: its lines as text.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { LeadLogBody } from "./LeadLog";

const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

describe("LeadLogBody", () => {
  it("the page's sentences: no lines yet, a read that failed", () => {
    expect(render(createElement(LeadLogBody, { log: { lines: [] } }))).toContain("No log lines yet.");
    expect(render(createElement(LeadLogBody, { log: { error: "The log could not be read." } }))).toContain("The log could not be read.");
    expect(render(createElement(LeadLogBody, { log: null }))).toContain("Loading…");
  });

  it("each line as text in a row of its own, never as markup", () => {
    const html = render(createElement(LeadLogBody, { log: { lines: ["<b>bold</b>", "a & b", "plain"] } }));
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).toContain("a &amp; b");
    expect(html.match(/data-log-line=""/g)).toHaveLength(3);
  });

  it("the panel's file has no raw HTML", () => {
    const src = readFileSync(new URL("./LeadLog.tsx", import.meta.url), "utf8");
    expect(src).not.toContain("dangerouslySetInnerHTML");
  });
});
