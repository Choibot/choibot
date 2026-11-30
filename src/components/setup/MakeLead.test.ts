// src/components/setup/MakeLead.test.ts — the lead card does not post with no repo.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
import { MakeLeadView, NO_REPO_LINE, makeLeadFor } from "./SetupList";
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

describe("MakeLead", () => {
  it("posts nothing with no repo", async () => {
    const save = vi.fn(async () => ({ ok: true as const }));
    expect(await makeLeadFor(null, save)).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
  it("posts the repo's area and the repo with a repo", async () => {
    const save = vi.fn(async () => ({ ok: true as const }));
    expect(await makeLeadFor("shop", save)).toEqual({ ok: true });
    expect(save).toHaveBeenCalledWith("shop", ["shop"]);
  });
  it("with no repo: the quiet line, a disabled press and Try again", () => {
    const html = render(createElement(MakeLeadView, { repo: null, busy: false, error: null, onMake: () => {}, onRetry: () => {} }));
    expect(html).toContain(NO_REPO_LINE);
    expect(html).not.toContain("Its repo");
    expect(html).toContain("Try again");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Make my lead/);
  });
  it("with a repo: no line, press enabled", () => {
    const html = render(createElement(MakeLeadView, { repo: "shop", busy: false, error: null, onMake: () => {}, onRetry: () => {} }));
    expect(html).not.toContain(NO_REPO_LINE);
    expect(html).toContain("Its repo: shop.");
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });
});
