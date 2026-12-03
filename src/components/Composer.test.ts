// src/components/Composer.test.ts — the message box: the list of commands, the files before the send
// and the form. The rules are in lib/composerCommands, lib/composerFiles and lib/composerForm.
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { COMPOSER_COMMANDS } from "../lib/composerCommands";
import type { BoxFile } from "../lib/composerFiles";
import { TOUR_LEAD_HINT } from "../lib/stageMove";
import { AgentComposer } from "./Composer";
import { CommandList } from "./ComposerCommands";
import { FileRow } from "./ComposerFiles";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;
const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
const css = { box: read("./Composer.module.css"), files: read("./ComposerFiles.module.css"), commands: read("./ComposerCommands.module.css") };
const src = read("./Composer.tsx");
const words = (html: string) => html.replace(/<[^>]+>/g, "|").split("|").filter(Boolean);

describe("the empty box", () => {
  const draw = (over: Partial<Parameters<typeof AgentComposer>[0]> = {}) => renderToStaticMarkup(createElement(AgentComposer, { agentId: "agent-1", commands: true, ...over }));
  it("says 'Message the agent', and no command that nobody asked for; the tour's line stays", () => {
    expect(draw()).toContain('placeholder="Message the agent"');
    expect(draw()).not.toMatch(/\/compact|\/clear|listbox|aria-controls|aria-activedescendant/);
    expect(draw({ hint: TOUR_LEAD_HINT })).toContain(`placeholder="${TOUR_LEAD_HINT}"`);
  });
  it("the text area is one element for both forms, with the buttons after it; Send is off with nothing to send", () => {
    const html = draw({ attachButton: true, tool: createElement("b", null, "Opus") });
    const at = ['aria-label="Attach an image or a file"', "<textarea", "<b>Opus</b>", 'aria-label="Send"'].map((x) => html.indexOf(x));
    expect(at.every((n) => n > 0)).toBe(true);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*aria-label="Send"/);
    expect(html).not.toContain("data-tall"); // lib/composerForm sets it, not React
    expect(src).not.toContain("data-tall");
  });
});

describe("the list of commands", () => {
  const draw = (index = 0) => renderToStaticMarkup(createElement(CommandList, { id: "x", rows: COMPOSER_COMMANDS, index, onPick: () => {}, onIndex: () => {} }));
  it("is a listbox with each command and its words; the marked row is the active one", () => {
    const html = draw(1);
    expect(html).toMatch(/^<div[^>]* role="listbox"/);
    expect(html).toContain('id="x"');
    expect(html).toContain('aria-label="Commands"');
    expect(words(html)).toEqual(["/compact", "Make the chat shorter", "/clear", "Start an empty chat"]);
    expect(html.match(/role="option"/g)).toHaveLength(2);
    expect(html).toMatch(/id="x-0"[^>]*aria-selected="false"/);
    expect(html).toMatch(/id="x-1"[^>]*aria-selected="true"/);
  });
  it("its rows are 44 px on a phone", () => {
    expect(css.commands).toMatch(/@media \(max-width: 768px\) \{[\s\S]*\.row \{[^}]*min-height: 44px/);
  });
  it("is only for an agent whose program is Claude; not known yet counts as Claude", () => {
    expect(read("./AgentPane.tsx")).toContain("commands={modelPick.claude}");
    expect(read("./ModelPick.tsx")).toContain('claude: (record.runtime ?? "claude") === "claude",');
  });
  it("a key that the list takes goes no further (Esc closes more than one thing of the page)", () => {
    expect(src).toContain("e.nativeEvent.stopImmediatePropagation();");
  });
});

describe("the files of the message", () => {
  const draw = (files: BoxFile[]) => renderToStaticMarkup(createElement(FileRow, { files, onRemove: () => {} }));
  const pic = (over: Partial<BoxFile> = {}): BoxFile => ({ key: "f0", name: "shot.png", picture: true, url: "blob:0", state: "ok", path: "p/1.png", ...over });
  it("no file: no row", () => {
    expect(draw([])).toBe("");
  });
  it("a picture is a square with no path and no name to read; its remove button names it", () => {
    const html = draw([pic()]);
    expect(html).toMatch(/<img[^>]*src="blob:0"[^>]*alt="shot\.png"/);
    expect(words(html)).toEqual([]);
    expect(html).toContain('aria-label="Remove shot.png"');
    expect(html).not.toContain("p/1.png");
    expect(html).not.toContain('role="img"');
  });
  it("while it goes up the square has the spinner, and says it; a picture of before a reload loads", () => {
    expect(draw([pic({ state: "up", path: undefined })])).toContain('role="img" aria-label="Uploading"');
    expect(draw([pic({ state: "up", url: undefined, loading: true })])).toContain('role="img" aria-label="Loading"');
    expect(src).not.toContain("Uploading"); // not two times
  });
  it("another file is a chip with its name; a picture with no bytes too; one that is gone says so", () => {
    expect(words(draw([pic({ name: "Plan.pdf", picture: false, url: undefined })]))).toEqual(["Plan.pdf"]);
    expect(words(draw([pic({ url: undefined })]))).toEqual(["shot.png"]);
    const gone = draw([pic({ url: undefined, state: "gone" })]);
    expect(words(gone)).toEqual(["Picture not available"]);
    expect(gone).toContain('aria-label="Remove shot.png"');
    expect(gone).not.toContain("<img");
  });
  it("a square is 56 px; its remove button is 24 px to see and 44 px to press on a phone", () => {
    expect(css.files).toMatch(/\.pic \{[^}]*width: 56px; height: 56px/);
    expect(css.files).toMatch(/\.remove \{[^}]*width: 24px; height: 24px/);
    expect(css.files).toMatch(/@media \(pointer: coarse\) \{[\s\S]*\.pic \.remove::after \{[^}]*inset: 0 0 -20px -20px/);
  });
});

describe("the form", () => {
  it("the tall form is order and width only: the text first with the whole row", () => {
    expect(css.box).toMatch(/\.field \{[^}]*flex-wrap: wrap/);
    expect(css.box).toMatch(/\.field\[data-tall\] \.input \{[^}]*order: -1;[^}]*flex-basis: 100%/);
    expect(css.box).toMatch(/\.end \{[^}]*margin-left: auto/);
  });
});

describe("the look", () => {
  it("colours through the variables only, and no motion for who wants none", () => {
    for (const [name, c] of Object.entries(css)) expect(c, name).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(css.files).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.wait \{ animation: none; \}/);
    expect(css.commands).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.list \{ animation: none; \}/);
  });
});

describe("the drop on the pane", () => {
  it("says where the file goes, and nothing of a path in the box", () => {
    const pane = read("./AgentPane.tsx");
    expect(pane).toContain("<span>The file goes to the agent.</span>");
    expect(pane).not.toContain("path shows");
    expect(pane).not.toContain("shows its path");
  });
});
