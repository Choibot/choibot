// src/components/settings/RulesSettings.test.ts — the "For" choice of Settings > Rules, drawn as static markup.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AddRuleForm, EditRuleForm } from "./RulesSettings";

const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;
const noop = () => {};

describe("Settings > Rules: the For choice", () => {
  it("the add form: placeholder, For with three choices in order, All agents first", () => {
    const html = render(createElement(AddRuleForm, { draft: "", who: "all", busy: false, phone: false, onDraft: noop, onWho: noop, onAdd: noop }));
    expect(html).toContain('placeholder="Write one sentence…"');
    expect(html).toContain(">For<");
    expect([...html.matchAll(/<option[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual(["All agents", "Workers only", "Master and leads"]);
    expect(html).toMatch(/<option value="all" selected="">All agents/);
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/); // blank draft
  });
  it("the add form while busy: the select is disabled too", () => {
    const html = render(createElement(AddRuleForm, { draft: "x", who: "workers", busy: true, phone: false, onDraft: noop, onWho: noop, onAdd: noop }));
    expect(html).toMatch(/<select[^>]*disabled=""/);
    expect(html).toMatch(/<option value="workers" selected="">/);
  });
  it("the edit form opens the text and the For choice of the rule", () => {
    const html = render(createElement(EditRuleForm, { text: "Run the tests before a PR.", who: "master", busy: false, onText: noop, onWho: noop, onSave: noop, onCancel: noop }));
    expect(html).toContain('aria-label="Edit the rule"');
    expect(html).toContain('value="Run the tests before a PR."');
    expect(html).toMatch(/<option value="master" selected="">Master and leads/);
    expect(html).toContain(">Save<");
    expect(html).toContain(">Cancel<");
  });
});
