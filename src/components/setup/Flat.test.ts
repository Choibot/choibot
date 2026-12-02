// src/components/setup/Flat.test.ts — one frame, no box in a box: the set-up step card and a block
// of Settings are frames (`data-flat`); a part inside that draws a box (`data-box`) goes flat. A
// part that is a frame on its own (the code panel of Add a device, the Telegram steps, the list of
// a Settings block) carries both: it keeps its box where nothing frames it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { STEPS, type StepStatus } from "../../../server/setup/steps";
import type { SetupAnswer } from "../../lib/setup";
import type { SetupView } from "../../lib/useSetup";
import { newCard, nextCard } from "../../lib/phoneCard";
import { PhoneCardView } from "../settings/AddDevice";
import { Block } from "../settings/kit";
import { WaitsForSignIn } from "../WaitsForSignIn";
import { SetupStage } from "./Stage";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const src = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");
const step = (id: string, state: StepStatus["state"]): StepStatus => {
  const s = STEPS.find((x) => x.id === id)!;
  return { id, title: s.title, why: s.why, optional: s.optional, state, text: `${id} ${state}` } as StepStatus;
};

describe("the flat rule", () => {
  it("a box in a frame has no border, no background and no padding", () => {
    const rule = /\[data-flat\] \[data-box\] \{([^}]*)\}/.exec(src("../../app/globals.css"))?.[1] ?? "";
    for (const want of ["border: 0", "background: none", "box-shadow: none", "padding: 0"]) expect(rule).toContain(want);
  });

  it("the step card of the stage is the frame", () => {
    const answer: SetupAnswer = { steps: [step("install", "done"), step("claude", "todo")], checkedAt: 1, home: true };
    const view: SetupView = { answer, checking: false, failed: false, refresh: async () => {} };
    const html = renderToStaticMarkup(createElement(SetupStage, { setup: view, nav: {} }));
    expect(html).toMatch(/<section [^>]*data-flat=""[^>]*data-step="claude"/);
  });

  it("the list of a Settings block is a frame, and a box where nothing frames it", () => {
    const html = renderToStaticMarkup(createElement(Block, { title: "Bot", children: "x" }));
    expect(html).toMatch(/<div class="[^"]*" data-flat="" data-box="">x<\/div>/);
  });

  it("the code panel of Add a device: a frame with its box, the code with Copy in it", () => {
    // A console with no account site draws the picture and the code itself.
    const s = nextCard(nextCard(newCard(false), { kind: "open" }).s, { kind: "minted", code: "K7QF-2M9X", ttlMs: 300_000 }).s;
    const html = renderToStaticMarkup(createElement(PhoneCardView, {
      v: { s, src: null, until: 300_000, ttlMs: 300_000, address: null, device: null, error: "", back: false },
      what: "phone", place: "setup", theme: "dark", origin: "https://console.example.com", onShowNew: () => {}, onClose: () => {},
    }));
    expect(html).toMatch(/^<div class="[^"]*" data-flat="" data-box=""/);
    expect(html).toMatch(/<output[^>]*>K7QF-2M9X<\/output><button[^>]*aria-label="Copy the code"/);
  });

  it("the wait for a sign-in frames the sign-in card", () => {
    const html = renderToStaticMarkup(createElement(WaitsForSignIn, { who: "Your lead" }));
    expect(html).toMatch(/data-flat=""[^>]*data-part="waits-sign-in"/);
  });

  it("each card of a set-up step carries data-box (none is a box in the frame)", () => {
    const files = ["./GithubStep.tsx", "./RepoStep.tsx", "./FirstAgentStep.tsx", "./FirstPrStep.tsx", "../settings/ClaudeLogin.tsx", "../settings/TelegramConnect.tsx"];
    for (const f of files) {
      const text = src(f);
      const cards = [...text.matchAll(/className=\{c\.(card|facts|ticketBody|confirm)\}( data-box="")?/g)];
      expect(cards.length, f).toBeGreaterThan(0);
      for (const m of cards) expect(m[2], `${f}: ${m[0]}`).toBe(' data-box=""');
    }
  });
});
