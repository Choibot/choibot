// src/components/setup/LocalRepo.test.ts — the second way of the "Connect GitHub" card in Set-up:
// a repo on the server with no GitHub. The quiet link in the card's one state line, the card of
// the second way (name field, main button, the link back), the done card (only "Connect GitHub"),
// and where the link shows (the set-up list's mount only, never the GitHub section of Settings,
// never after the login, never when the repo is made).
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SetupRow } from "../../lib/setup";
import { StateLine } from "../StateLine";
import { GithubStep } from "./GithubStep";
import { BACK_LINK, localLink, localTitle, LocalRepo, offersLocalRepo } from "./LocalRepo";
import { StepAction } from "./SetupList";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const done = async () => {};
const back = () => {};
const row = (o: Partial<SetupRow> = {}): SetupRow => ({
  id: "github", title: "Connect GitHub", why: "w", optional: false, state: "turn", text: "GitHub is not connected.", ...o,
});
const COMMIT_LINE = "Commits get the name ChoiBot.";

describe("the words of the second way", () => {
  it("are fixed", () => {
    expect(localLink()).toBe("No GitHub? Keep the code on your server");
    expect(localTitle()).toBe("Keep the code on your server");
    expect(BACK_LINK).toBe("Use GitHub");
  });
});

describe("LocalRepo: the card of the second way", () => {
  it("has a name field with my-project, the main button and a state line with the link back", () => {
    const html = renderToStaticMarkup(createElement(LocalRepo, { onDone: done, onBack: back }));
    expect(html).toMatch(/<input[^>]*value="my-project"/);
    expect(html).toMatch(/<button type="submit" class="[^"]*primary[^"]*"[^>]*>Make the repo<\/button>/);
    expect(html).toMatch(/data-part="state-line"[^]*<button[^>]*>Use GitHub<\/button>/);
    expect(html.indexOf("Make the repo")).toBeLessThan(html.indexOf(BACK_LINK));
    // No small print, no warning, and no "·" before the lone link.
    expect(html).not.toContain(COMMIT_LINE);
    expect(html).not.toContain("data-tone");
    expect(html).not.toContain("·");
    // The head of the card says the title (StepHead), not a line of the part.
    expect(html).not.toContain(localTitle());
  });

  it("a git too old for it: the server's line with the link back, no field and no button", () => {
    const LINE = "Your server's git is too old for a repo with no GitHub. It needs git 2.38 or newer.";
    const html = renderToStaticMarkup(createElement(LocalRepo, { gitTooOld: LINE, onDone: done, onBack: back }));
    expect(html).toContain("Your server&#x27;s git is too old for a repo with no GitHub. It needs git 2.38 or newer.");
    expect(html).toContain(BACK_LINK);
    expect(html).not.toMatch(/<input|<form|type="submit"/);
  });
});

describe("the GitHub card: one state line under the action with the quiet link", () => {
  it("the one card of the ChoiBot app in Set-up: the link under the action, no warning", () => {
    const html = renderToStaticMarkup(createElement(GithubStep, { row: row({ app: true, part: "github", commitName: true }), onDone: done, localRepo: true }));
    expect(html).toMatch(/data-part="state-line"[^]*<button[^>]*>No GitHub\? Keep the code on your server<\/button>/);
    expect(html.indexOf("Asking GitHub for a code")).toBeLessThan(html.indexOf(localLink()));
    expect(html).not.toContain("data-tone");
    expect(html).not.toContain("Make the repo");
  });

  it("the plain gh card: the link also while it reads the login", () => {
    const html = renderToStaticMarkup(createElement(GithubStep, { row: row({ commitName: true }), onDone: done, localRepo: true }));
    expect(html).toContain("Reading the state of the login");
    expect(html).toContain(localLink());
    expect(html.indexOf("Reading the state of the login")).toBeLessThan(html.indexOf(localLink()));
    expect(html).not.toContain("Make the repo");
  });

  it("the set-up list's mount offers it (the same list in Settings → Set-up)", () => {
    const html = renderToStaticMarkup(createElement(StepAction, { row: row({ app: true, part: "github", commitName: true }), nav: { go: () => {} }, onDone: done }));
    expect(html).toContain(localLink());
  });

  it("only where the mount offers it; not on a row with no fact, not in the confirm of the commit name", () => {
    expect(renderToStaticMarkup(createElement(GithubStep, { row: row({ app: true, commitName: true }), onDone: done }))).not.toContain(localLink());
    expect(renderToStaticMarkup(createElement(GithubStep, { row: row({ commitName: true }), onDone: done }))).not.toContain(localLink());
    expect(renderToStaticMarkup(createElement(GithubStep, { row: row({ app: true, commitName: false }), onDone: done, place: "settings" }))).not.toContain(localLink());
    expect(renderToStaticMarkup(createElement(GithubStep, { row: row({ app: true }), onDone: done, localRepo: true }))).not.toContain(localLink());
    const named = row({ app: true, commitName: false, text: "GitHub is connected as ana. Your server has no name and e-mail for commits yet." });
    expect(renderToStaticMarkup(createElement(GithubStep, { row: named, onDone: done, localRepo: true }))).not.toContain(localLink());
  });

  it("the rule: the offer, the row with the fact, no commit-name confirm, the login not done, no repo made", () => {
    const r = row({ commitName: true });
    expect(offersLocalRepo(r, true, null)).toBe(true);
    expect(offersLocalRepo(r, true, { state: "idle" })).toBe(true);
    expect(offersLocalRepo(r, true, { state: "failed", reason: "no-gh" } as never)).toBe(true);
    expect(offersLocalRepo(r, true, { state: "done" } as never)).toBe(false);
    expect(offersLocalRepo(r, false, null)).toBe(false);
    expect(offersLocalRepo(row(), true, null)).toBe(false);
    expect(offersLocalRepo(row({ commitName: false, text: "Your commits get the name ChoiBot. Use your GitHub name and e-mail for commits." }), true, null)).toBe(false);
    expect(offersLocalRepo(row({ commitName: true, state: "done", local: "my-project" }), true, null)).toBe(false);
  });
});

describe("a done step with a repo on the server (opened again)", () => {
  const made = { state: "done" as const, local: "my-project", commitName: true, why: "No GitHub. Your code is in my-project on your server." };
  it("step 5: only the quiet link Connect GitHub; no second Make the repo", () => {
    for (const r of [row(made), row({ ...made, app: true })]) {
      const html = renderToStaticMarkup(createElement(StepAction, { row: r, nav: { go: () => {} }, onDone: done, stage: true }));
      expect(html).toMatch(/^<div><button type="button" class="[^"]*link[^"]*">Connect GitHub<\/button><\/div>$/);
      expect(html).not.toContain("Make the repo");
      expect(html).not.toContain(localLink());
      expect(html).not.toContain("Asking GitHub");
    }
  });

  it("step 6: no list, no search field, no GitHub line", () => {
    const repo = { ...row(), id: "repo" as const, title: "Pick a repo", state: "done" as const, local: "my-project", text: "my-project", why: "Your repo: my-project, on your server." };
    expect(renderToStaticMarkup(createElement(StepAction, { row: repo, nav: { go: () => {} }, onDone: done, stage: true }))).toBe("");
  });
});

describe("StateLine", () => {
  it("with no text and no mark: only the links, and no · before the first", () => {
    const html = renderToStaticMarkup(createElement(StateLine, { acts: [{ label: "A" }, { label: "B" }] }));
    expect(html).not.toContain('role="status"');
    expect(html.match(/·/g)?.length).toBe(1);
    expect(html.indexOf(">A<")).toBeLessThan(html.indexOf("·"));
  });

  it("with a text: the text, then · before each link", () => {
    const html = renderToStaticMarkup(createElement(StateLine, { tone: "warn", text: "No.", acts: [{ label: "A" }] }));
    expect(html).toContain('<span role="status">No.</span>');
    expect(html.match(/·/g)?.length).toBe(1);
    expect(html.indexOf("No.")).toBeLessThan(html.indexOf("·"));
  });
});
