// src/components/setup/MakeLead.test.ts — the lead card (S7) does not post with no repo; it is busy
// while the press runs or the server makes the lead; a failed make shows one line and Try again.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LEAD_LATE, leadCardState, MAKE_LEAD_LINE, MakeLeadView, MAKING_LEAD, NO_REPO_LINE, makeLeadFor, runMakeLead } from "./SetupList";
const render = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;
const view = (o: { busy?: boolean; error?: string | null }) =>
  render(createElement(MakeLeadView, { repo: "shop", busy: false, error: null, onMake: () => {}, onRetry: () => {}, ...o }));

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
    expect(html).not.toContain("plans the work");
    expect(html).toContain("Try again");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Make my lead/);
  });
  it("with a repo: the one line that names it, press enabled", () => {
    const html = render(createElement(MakeLeadView, { repo: "shop", busy: false, error: null, onMake: () => {}, onRetry: () => {} }));
    expect(html).not.toContain(NO_REPO_LINE);
    expect(MAKE_LEAD_LINE("shop")).toBe("It plans the work for shop and starts helpers.");
    expect(html).toContain("It plans the work for shop and starts helpers.");
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });
  it("busy: the button cannot be pressed, and the line under it says what runs, one time", () => {
    const html = view({ busy: true });
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Make my lead</);
    expect(html.split(MAKING_LEAD)).toHaveLength(2);
    expect(html.indexOf("</button>")).toBeLessThan(html.indexOf(MAKING_LEAD));
  });
  it("a failure: one line under the button, and the button comes back", () => {
    const html = view({ error: "The console did not answer" });
    expect(html.split("The console did not answer")).toHaveLength(2);
    expect(html).not.toContain(MAKING_LEAD);
    expect(html).toMatch(/<button[^>]*>Try again</);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });
});

describe("leadCardState", () => {
  it("busy while the press runs, or while the server makes the lead", () => {
    expect(leadCardState({ inFlight: true, saveError: null })).toEqual({ busy: true, error: null });
    expect(leadCardState({ inFlight: false, saveError: null, making: { busy: true, failed: false } })).toEqual({ busy: true, error: null });
    expect(leadCardState({ inFlight: false, saveError: null, making: { busy: false, failed: false } })).toEqual({ busy: false, error: null });
    expect(leadCardState({ inFlight: false, saveError: null })).toEqual({ busy: false, error: null });
  });
  it("the late line only after a refused press or a failed make on the server", () => {
    expect(LEAD_LATE).toBe("Your lead does not show yet.");
    expect(leadCardState({ inFlight: false, saveError: null, making: { busy: false, failed: true } })).toEqual({ busy: false, error: LEAD_LATE });
    expect(leadCardState({ inFlight: false, saveError: "The console did not answer", making: { busy: false, failed: true } }).error).toBe("The console did not answer");
    // A failed make shows "Try again" on the button.
    const html = view(leadCardState({ inFlight: false, saveError: null, making: { busy: false, failed: true } }));
    expect(html).toContain(LEAD_LATE);
    expect(html).toMatch(/<button[^>]*>Try again</);
  });
  it("no clock in the card: the 30 s rule is gone", () => {
    const src = readFileSync(fileURLToPath(new URL("./SetupList.tsx", import.meta.url)), "utf8");
    expect(src).not.toMatch(/LEAD_SHOW_MS|LEAD_READ_MS/);
  });
});

describe("runMakeLead", () => {
  const ok = async () => ({ ok: true as const });

  it("a save that went through: one read of the steps, and no line", async () => {
    const reread = vi.fn(async () => {});
    expect(await runMakeLead({ repo: "shop", save: ok, reread, gone: () => false })).toBeNull();
    expect(reread).toHaveBeenCalledTimes(1);
  });
  it("a failed read does not give a line", async () => {
    const reread = vi.fn(async () => { throw new Error("no answer"); });
    expect(await runMakeLead({ repo: "shop", save: ok, reread, gone: () => false })).toBeNull();
    expect(reread).toHaveBeenCalledTimes(1);
  });
  it("the user opened another step while the make ran: no read from the old card", async () => {
    const reread = vi.fn(async () => {});
    expect(await runMakeLead({ repo: "shop", save: ok, reread, gone: () => true })).toBeNull();
    expect(reread).not.toHaveBeenCalled();
  });
  it("a refused make: its line, and no read", async () => {
    const reread = vi.fn(async () => {});
    const save = async () => ({ ok: false as const, error: "The console did not answer" });
    expect(await runMakeLead({ repo: "shop", save, reread, gone: () => false })).toBe("The console did not answer");
    expect(reread).not.toHaveBeenCalled();
  });
  it("no repo: nothing runs", async () => {
    const save = vi.fn(ok);
    expect(await runMakeLead({ repo: null, save, reread: async () => {}, gone: () => false })).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
});
