// src/app/pair/PairScreen.test.ts — the pairing screen of one more device: the claim of the code of
// the link with auto, what the screen shows after the answer, and the lines of the stop screen.
// The request and the browser's store are stand-ins.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ADD_CLAIM_ROUTE, pairWords } from "../../lib/addDevice";
import { USER_TOKEN_KEY } from "../../lib/chief";
import { AGAIN, claimOutcome, ERRORS, pairClaim, PairScreen, type LineError, type View } from "./PairScreen";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const CODE = "K7QF-2M9X";
const w = pairWords("phone");
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const draw = (view: View, error: LineError | null = null): string => renderToStaticMarkup(createElement(PairScreen, {
  kind: "phone", view, error, code: CODE, busy: false, onCode: () => {}, onSubmit: () => {}, onOpen: () => {},
}));

// The console's answer to the claim, and what the page sent and kept.
function answer(status: number, body: unknown) {
  const sent: { url: string; body: unknown }[] = [];
  const kept = new Map<string, string>();
  const fetch = vi.fn(async (url: string, o?: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(o?.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  const deps = { fetch: fetch as unknown as typeof globalThis.fetch, storage: { setItem: (k: string, v: string) => { kept.set(k, v); } } };
  return { sent, kept, deps };
}

describe("the code of the link", () => {
  it("a console behind the door answers 200 to the claim with auto: the screen shows the added line, with nothing to press", async () => {
    const c = answer(200, { token: "token-of-the-test", label: "phone" });
    const o = await pairClaim(CODE, "phone", { auto: true, typed: false }, c.deps);
    expect(c.sent).toEqual([{ url: ADD_CLAIM_ROUTE, body: { code: CODE, label: "phone", auto: true } }]);
    expect([...c.kept.keys()]).toEqual([USER_TOKEN_KEY]);
    expect(o).toEqual({ view: "added", error: null });
    const html = draw(o.view ?? "wait", o.error);
    expect(text(html)).toBe(`${w.title} ${w.done}`);
    expect(html).toContain(`role="status"`);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<form");
  });

  it("any other console answers press: one button, and no token is kept", async () => {
    const c = answer(409, { error: "press" });
    const o = await pairClaim(CODE, "phone", { auto: true, typed: false }, c.deps);
    expect(o).toEqual({ view: "press", error: null });
    expect(c.kept.size).toBe(0);
    const html = draw("press");
    expect(text(html)).toBe(`${w.title} ${w.button}`);
    expect(html.match(/<button/g)).toHaveLength(1);
  });
});

describe("the stop screen", () => {
  it("a code of the link that is gone or spent: the line says to scan the new picture, with nothing to press", () => {
    expect(AGAIN).toBe("Scan the new picture.");
    for (const e of ["gone", "spent"] as const) {
      expect(claimOutcome({ ok: false, error: e }, false)).toEqual({ view: "stop", error: e });
      expect(ERRORS[e].endsWith(` ${AGAIN}`)).toBe(true);
      const html = draw("stop", e);
      expect(text(html)).toBe(`${w.title} ${ERRORS[e]}`);
      expect(html).not.toContain("<button");
      // A typed code that is gone or spent keeps the field: a new code can go in.
      expect(claimOutcome({ ok: false, error: e }, true)).toEqual({ view: null, error: e });
    }
  });
});
