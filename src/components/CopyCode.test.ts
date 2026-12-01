// src/components/CopyCode.test.ts — the code to carry to another page or app: Copy writes the
// exact code, says "Copied" for 2 s, and with no clipboard selects the code and says the keys.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COPIED_MS, COPY_NAME, CopyCode, copyCode, copyKeys, copyPress, copyWord, type CopySay } from "./CopyCode";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const css = readFileSync(fileURLToPath(new URL("./CopyCode.module.css", import.meta.url)), "utf8");
const el = {} as Node;

afterEach(() => { vi.useRealTimers(); });

describe("copyCode", () => {
  it("writes the code to the clipboard as it shows, with the dash", async () => {
    const writeText = vi.fn(async () => {});
    const select = vi.fn();
    expect(await copyCode("K7QF-2M9X", el, { clipboard: { writeText }, select })).toBe("copied");
    expect(writeText).toHaveBeenCalledWith("K7QF-2M9X");
    expect(select).not.toHaveBeenCalled();
  });

  it("with no clipboard: the code is selected, and the answer is the keys", async () => {
    const select = vi.fn();
    expect(await copyCode("K7QF-2M9X", el, { clipboard: null, select })).toBe("keys");
    expect(select).toHaveBeenCalledWith(el);
  });

  it("a refusal of the browser is the same as no clipboard", async () => {
    const select = vi.fn();
    const writeText = vi.fn(async () => { throw new Error("NotAllowedError"); });
    expect(await copyCode("K7QF-2M9X", el, { clipboard: { writeText }, select })).toBe("keys");
    expect(select).toHaveBeenCalledWith(el);
  });
});

describe("copyPress", () => {
  it("says Copied, then Copy again after 2 s", async () => {
    vi.useFakeTimers();
    const said: CopySay[] = [];
    const ctl = copyPress((s) => said.push(s), { clipboard: { writeText: async () => {} } });
    await ctl.press("K7QF-2M9X", el);
    expect(said).toEqual(["copied"]);
    vi.advanceTimersByTime(COPIED_MS - 1);
    expect(said).toEqual(["copied"]);
    vi.advanceTimersByTime(1);
    expect(said).toEqual(["copied", "copy"]);
    expect(COPIED_MS).toBe(2000);
  });

  it("with no clipboard it stays on the keys (no timer)", async () => {
    vi.useFakeTimers();
    const said: CopySay[] = [];
    const ctl = copyPress((s) => said.push(s), { clipboard: null, select: () => {} });
    await ctl.press("K7QF-2M9X", el);
    vi.advanceTimersByTime(10_000);
    expect(said).toEqual(["keys"]);
  });

  it("stop: no Copy comes after a new code or an unmount", async () => {
    vi.useFakeTimers();
    const said: CopySay[] = [];
    const ctl = copyPress((s) => said.push(s), { clipboard: { writeText: async () => {} } });
    await ctl.press("K7QF-2M9X", el);
    ctl.stop();
    vi.advanceTimersByTime(COPIED_MS);
    expect(said).toEqual(["copied"]);
  });
});

describe("the words", () => {
  it("Copy, Copied, and the keys of the device", () => {
    expect(copyWord("copy")).toBe("Copy");
    expect(copyWord("copied")).toBe("Copied");
    expect(copyWord("keys", "Press Ctrl+C")).toBe("Press Ctrl+C");
    expect(copyKeys({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" })).toBe("Press Ctrl+C");
    expect(copyKeys({ platform: "Linux x86_64", userAgent: "" })).toBe("Press Ctrl+C");
    expect(copyKeys({ platform: "MacIntel", userAgent: "" })).toBe("Press ⌘C");
    expect(copyKeys({ platform: "", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" })).toBe("Press ⌘C");
  });
});

describe("CopyCode", () => {
  it("shows the code on its own, and a Copy button with a name", () => {
    const html = renderToStaticMarkup(createElement(CopyCode, { code: "K7QF-2M9X" }));
    expect(html).toMatch(/<output[^>]*aria-label="One-time code"[^>]*>K7QF-2M9X<\/output>/);
    expect(html).toMatch(new RegExp(`<button[^>]*aria-label="${COPY_NAME}"[^>]*>Copy</button>`));
    expect(COPY_NAME).toBe("Copy the code");
    expect(html).not.toContain("data-long");
  });

  it("a long message breaks before the code, never inside it", () => {
    const html = renderToStaticMarkup(createElement(CopyCode, { code: "/start@acme_bot K7QF-2M9X", name: "Message to send", long: true }));
    expect(html).toMatch(/aria-label="Message to send"[^>]*data-long=""/);
    expect(html).toMatch(/\/start@acme_bot <span class="[^"]*">K7QF-2M9X<\/span>/);
  });

  it("the code is large mono, selectable as a whole, with no box of its own", () => {
    const code = /\.code \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(code).toContain("font-family: var(--font-mono)");
    expect(code).toMatch(/font-size: (2[89]|3[0-2])px/);
    expect(code).toMatch(/letter-spacing: 0\.\d+em/);
    expect(code).toContain("color: var(--ink-0)");
    expect(code).toContain("user-select: all");
    expect(code).not.toMatch(/border|background|padding/);
    // On a phone the button goes under the code: the line wraps, nothing scrolls sideways.
    expect(/\.line \{([^}]*)\}/.exec(css)?.[1]).toContain("flex-wrap: wrap");
  });
});
