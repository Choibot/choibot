// src/components/ChangesRail.test.ts — the rail has two toggles (Changes, Docs) and no Plan view:
// an old stored rail.view = "plan" is never read, so the rail shows Changes.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changedFilesMemory } from "../lib/agents";
import { ChangesRail } from "./ChangesRail";
import { WorkFile, WorkFileText } from "./WorkFile";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

// The tabs group only (the Review button has its own aria-pressed).
const tabs = (html: string) => html.slice(html.indexOf('aria-label="Inspector"'), html.indexOf("</div>", html.indexOf('aria-label="Inspector"')));
const rail = (o: Partial<React.ComponentProps<typeof ChangesRail>> = {}) =>
  renderToStaticMarkup(createElement(ChangesRail, {
    agentId: "a1", status: "idle", onSelectFile: () => {}, reviewing: false, onToggleReview: () => {},
    docs: false, onToggleDocs: () => {}, worktree: "/w", usage: false, ...o,
  }));

afterEach(() => { vi.unstubAllGlobals(); });

describe("ChangesRail tabs", () => {
  it("has no Plan button and no Plan body", () => {
    const html = rail();
    expect(html).not.toMatch(/>\s*Plan\b/);
    expect(html).not.toContain("No plan yet");
    expect(tabs(html).match(/<button/g)).toHaveLength(2);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Changes/);
  });
  it("a stored rail.view = plan is not read: the rail shows Changes", () => {
    const getItem = vi.fn((k: string) => (k === "rail.view" ? "plan" : null));
    vi.stubGlobal("window", { localStorage: { getItem, setItem: vi.fn() } });
    const html = rail();
    expect(getItem).not.toHaveBeenCalledWith("rail.view");
    expect(html).toMatch(/aria-pressed="true"[^>]*>Changes/);
    expect(html).toContain("No changes yet.");
  });
  it("Docs open: Docs is pressed, Changes is not", () => {
    const html = rail({ docs: true });
    expect(html).toMatch(/aria-pressed="false"[^>]*>Changes/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Docs/);
  });
  it("a workspace agent (no worktree): Changes is a plain label, no button", () => {
    const html = rail({ worktree: undefined, workspace: true });
    expect(html).toContain("Changes");
    expect(tabs(html)).not.toContain("<button");
    expect(html).not.toContain(">Docs<");
  });
});

// A role lead's worker works in a folder with no git: the panel is the list of its files.
describe("ChangesRail of a worker in a work folder", () => {
  const GIT_WORDS = /\b(chang\w*|docs|review|editor|branch|uncommitted|committed|untracked|discard|worktree|repo|PR)\b/i;
  // What a person reads or hears: the text, the titles and the labels (no class name).
  const words = (html: string) => html.replace(/\sclass="[^"]*"/g, "");
  const folder = (o: Partial<React.ComponentProps<typeof ChangesRail>> = {}) => rail({ workFolder: true, workspace: true, onOpenEditor: () => {}, ...o });
  afterEach(() => { changedFilesMemory.delete("f1"); changedFilesMemory.delete("f2"); });

  it("lists the files under Files, with no git words and no button but the files", () => {
    changedFilesMemory.set("f1", ["report.md", "sources/one.md"].map((rel) => ({ rel, path: `/w/${rel}`, status: "untracked" as const, state: "untracked" as const })));
    const html = folder({ agentId: "f1", activeFile: "report.md" });
    expect(tabs(html)).toContain("Files");
    expect(tabs(html)).not.toContain("<button");
    expect(html).toContain(">report.md<");
    expect(html).toContain(">one.md<");
    expect(html).toMatch(/aria-current="true"[^>]*title="report.md"/);
    expect(words(html)).not.toMatch(GIT_WORDS);
    expect(html.match(/<li/g)).toHaveLength(2);
  });
  it("no file yet", () => {
    changedFilesMemory.set("f2", []);
    const html = folder({ agentId: "f2" });
    expect(html).toContain("No files yet.");
    expect(words(html)).not.toMatch(GIT_WORDS);
  });
});

describe("WorkFile: one file of a work folder", () => {
  const text = (o: Partial<React.ComponentProps<typeof WorkFileText>>) => renderToStaticMarkup(createElement(WorkFileText, { rel: "notes.txt", doc: null, failed: false, ...o }));
  it("the head names the file; Close only where the owner gives it", () => {
    const el = (onClose?: () => void) => renderToStaticMarkup(createElement(WorkFile, { root: "/w", rel: "sources/one.md", onClose }));
    expect(el()).toContain("sources/one.md");
    expect(el()).not.toContain("<button");
    expect(el(() => {})).toMatch(/<button[^>]*>Close</);
  });
  it("shows plain text as text, and says it when there is no text to show", () => {
    expect(text({ doc: { content: "a <b> c", size: 7 } })).toContain("a &lt;b&gt; c");
    expect(text({ doc: { binary: true, size: 9 } })).toContain("This file has no text to show.");
    expect(text({ doc: { tooLarge: true, size: 9 } })).toContain("This file is too large to show here.");
    expect(text({ failed: true })).toContain("This file could not be read.");
  });
});
