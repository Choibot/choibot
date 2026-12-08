// src/components/settings/ReposSettings.test.ts — a refused "Add repo" of a GitHub address with the
// ChoiBot GitHub app: one line with the links where the person changes the app's repos (the words
// of Set-up's "Pick a repo"), and addRepo gives the page the server's reason.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addRepo } from "../../lib/agents";
import { manageLinks, RefusedLine } from "./ReposSettings";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;
const text = (html: string) => html.replace(/<[^>]+>/g, "");

describe("the refused line of Add repo", () => {
  it("links each account of the app, then another account", () => {
    const links = manageLinks({
      repos: [], capped: false, appUrl: "https://github.com/apps/example-app",
      manage: [{ url: "https://github.com/settings/installations/1", account: "acme" }],
    });
    expect(links).toEqual([
      { url: "https://github.com/settings/installations/1", text: "acme" },
      { url: "https://github.com/apps/example-app", text: "another account" },
    ]);
    const html = renderToStaticMarkup(createElement(RefusedLine, { links }));
    expect(text(html)).toBe("GitHub refused the copy. Change the repos on GitHub: acme · another account");
    expect(html).toContain('href="https://github.com/apps/example-app"');
    expect(html).toContain('role="alert"');
  });
  it("no list of the app: no links", () => {
    expect(manageLinks(null)).toEqual([]);
  });
});

describe("addRepo", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const answer = (status: number, body: unknown) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })));

  it("gives the server's line, its reason and the app flag", async () => {
    answer(400, { error: "GitHub refused the copy. Change the repos on GitHub, then add the repo again.", reason: "auth", app: true });
    expect(await addRepo({ url: "https://github.com/acme/secret" })).toEqual({
      ok: false, error: "GitHub refused the copy. Change the repos on GitHub, then add the repo again.", reason: "auth", app: true,
    });
  });
  it("an answer with no reason stays as before", async () => {
    answer(400, { error: "clone failed: fatal: x" });
    expect(await addRepo({ url: "https://git.example.org/a/b" })).toEqual({ ok: false, error: "clone failed: fatal: x" });
  });
});
