// src/components/ModelPick.test.ts — the model control of an agent: its button in the message box, its
// menu, and the plain word on the status line.
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PickAgent } from "../lib/modelPick";
import { AgentComposer } from "./Composer";
import { ModelButton, ModelMenuBody, usePaneModel } from "./ModelPick";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const agent = (over: Partial<PickAgent> = {}): PickAgent =>
  ({ id: "agent-1", fixed: false, status: "idle", waits: false, persistent: false, terminal: true, ...over });
const text = (html: string) => html.replace(/<[^>]+>/g, "|").split("|").filter(Boolean);
const css = readFileSync(new URL("./ModelPick.module.css", import.meta.url), "utf8");

describe("the button", () => {
  const draw = (over: Partial<Parameters<typeof ModelButton>[0]> = {}) =>
    renderToStaticMarkup(createElement(ModelButton, { word: "claude-sonnet", name: "Order mails", phone: false, open: false, onClick: () => {}, ...over }));
  it("has the name of the model and one arrow; a screen reader gets the agent too", () => {
    const html = draw();
    expect(html).toMatch(/^<button type="button"/);
    expect(html).toContain('aria-label="Model of Order mails: Sonnet"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(text(html)).toEqual(["Sonnet"]);
    expect(html.match(/<svg/g)).toHaveLength(1);
    expect(draw({ open: true })).toContain('aria-expanded="true"');
  });
  it("the phone's button is marked: 32 px to see, 44 px to press", () => {
    expect(draw()).not.toContain("data-phone");
    expect(draw({ phone: true })).toContain("data-phone");
    expect(css).toMatch(/\.btn\[data-phone\] \{[^}]*height: 32px/);
    expect(css).toMatch(/\.btn\[data-phone\]::after \{[^}]*inset: -6px 0/);
  });
});

describe("the menu", () => {
  const draw = (a: PickAgent, word = "opus", phone = false) =>
    renderToStaticMarkup(createElement(ModelMenuBody, { agent: a, word, phone, onPick: () => {} }));
  it("the head line and the four rows, and no other text", () => {
    expect(text(draw(agent()))).toEqual(["Model", "Fable", "Opus", "Sonnet", "Haiku"]);
    expect(text(draw(agent({ status: "done" })))[0]).toBe("Model from the next start");
    expect(text(draw(agent({ status: "running", persistent: true })))[0]).toBe("Model from the next message");
  });
  it("the current row has the check", () => {
    const html = draw(agent(), "haiku");
    expect(html).toMatch(/^<div[^>]* role="menu"/);
    expect(html.match(/role="menuitemradio"/g)).toHaveLength(4);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-checked="true"[^>]*><span[^>]*><svg[\s\S]*?<\/svg><\/span>Haiku</);
    expect(html.match(/<svg/g)).toHaveLength(1);
  });
  it("a Codex worker: \"Default\" and the ids that its account lists, with the check at its model", () => {
    const cx = agent({ codex: true });
    const html = renderToStaticMarkup(createElement(ModelMenuBody, { agent: cx, word: "gpt-5.6-luna", phone: false, codexModels: ["default", "gpt-6-luna", "gpt-5.6-luna"], onPick: () => {} }));
    expect(text(html)).toEqual(["Model", "Default", "gpt-6-luna", "gpt-5.6-luna"]);
    expect(html).toMatch(/aria-checked="true"[^>]*><span[^>]*><svg[\s\S]*?<\/svg><\/span>gpt-5.6-luna</);
    // No list read yet: "Default" only.
    expect(text(draw(cx, "default"))).toEqual(["Model", "Default"]);
  });
  it("the phone's menu is marked: its rows are 44 px", () => {
    expect(draw(agent(), "opus", true)).toContain("data-phone");
    expect(draw(agent())).not.toContain("data-phone");
    expect(css).toMatch(/\.menu\[data-phone\] \.item \{[^}]*min-height: 44px/);
  });
});

describe("the message box", () => {
  const draw = (over: Partial<Parameters<typeof AgentComposer>[0]> = {}) => renderToStaticMarkup(createElement(AgentComposer, { agentId: "agent-1", ...over }));
  const tool = createElement("b", { id: "tool" }, "Opus");
  it("has the control in its field, between the text and Send", () => {
    const html = draw({ tool });
    const at = ["<textarea", '<b id="tool">', 'aria-label="Send"'].map((x) => html.indexOf(x));
    expect(at.every((n) => n > 0)).toBe(true);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(html).not.toContain('role="alert"');
  });
  it("the line of a refused change is above the field", () => {
    const html = draw({ tool, toolError: "The agent works now. Try again when it is idle." });
    expect(html).toMatch(/<div class="[^"]*" role="alert">The agent works now\. Try again when it is idle\.<\/div>/);
    expect(html.indexOf('role="alert"')).toBeLessThan(html.indexOf("<textarea"));
  });
});

describe("the pane", () => {
  const pane = (over: Partial<Parameters<typeof usePaneModel>[0]>) => {
    let got: ReturnType<typeof usePaneModel> | undefined;
    const One = () => {
      got = usePaneModel({ agentId: "agent-1", name: "Order mails", model: "opus", account: "choibot", status: "idle", worker: true, headless: false, phone: false, plain: "model", ...over });
      return got.part as React.ReactElement | null;
    };
    const html = renderToStaticMarkup(createElement(One));
    return { html, button: got!.button, refused: got!.refused };
  };
  it("the status line has the model and the login as one plain text; a browser that is not paired has no button", () => {
    for (const phone of [false, true]) {
      const p = pane({ phone });
      expect(p.html).toBe('<span class="model" data-model-tag="" title="Model: opus · Claude account: choibot">Opus · choibot</span>');
      expect(p.button).toBeNull();
      expect(p.refused).toBeNull();
    }
  });
  it("a login and no model that the console knows: the login; nothing at all: no word", () => {
    expect(text(pane({ model: undefined }).html)).toEqual(["choibot"]);
    expect(pane({ model: undefined, account: undefined }).html).toBe("");
  });
  it("AgentPane has the word on both status lines, and the one control in the message box", () => {
    const src = readFileSync(new URL("./AgentPane.tsx", import.meta.url), "utf8");
    expect(src.match(/\{modelPart\}/g)).toHaveLength(2);
    expect(src.match(/modelPick\.button/g)).toHaveLength(1);
    expect(src).toContain("tool={modelPick.button} toolError={modelPick.refused}");
  });
  it("the rows of the list have the plain word, and the page reads the list again after a change", () => {
    const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
    expect(read("./AgentList.tsx")).not.toContain("ModelPick");
    expect(read("../app/page.tsx")).toContain('if (e.type === "agent-model") setAgentReload((n) => n + 1);');
  });
});

describe("the menu has the keyboard and goes away", () => {
  const src = readFileSync(new URL("./ModelPick.tsx", import.meta.url), "utf8");
  it("no key goes on to the page; a press outside closes it; what had the focus gets it back", () => {
    expect(src).toMatch(/const onKeyDown = \(e: ReactKeyboardEvent\) => \{\n[^\n]*\n\s*e\.stopPropagation\(\);/);
    expect(src).toContain('document.addEventListener("pointerdown", onDown, true);');
    expect(src).toMatch(/return \(\) => \{\n\s*giveBack\(\);/);
  });
});

describe("the look", () => {
  it("colours through the variables only, and no motion for who wants none", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.menu \{ animation: none; \}/);
  });
});
