// src/components/settings/AddDevice.test.ts — the code panel of a console with an account address:
// the words, the code as text and the time left; a draw opens no tab (only the press does).
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountCodePanel } from "./AddDevice";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const panel = (noTab: boolean) => {
  const onShow = vi.fn();
  const html = renderToStaticMarkup(createElement(AccountCodePanel, {
    account: "https://app.example.com/", code: "K7QF-2M9X", left: 299_000, noTab, noun: "phone", title: "Your phone", onShow, onCancel: () => {},
  }));
  return { html, onShow };
};

afterEach(() => { vi.unstubAllGlobals(); });

describe("the code panel with an account address", () => {
  it("says where the picture is, has the press, the code as text and the time left", () => {
    const t = text(panel(false).html);
    expect(t).toContain("Your phone · Your account page (app.example.com) shows the picture.");
    expect(t).toContain("Show the picture");
    expect(t).toContain("K7QF-2M9X");
    expect(t).toContain("Waiting for the phone · 4:59 left");
    expect(t).not.toContain("One use");
    expect(t).not.toContain("by hand");
  });
  it("names the device in the title: the phone card says Your phone, Settings says A new device", () => {
    const render = (title: string) => text(renderToStaticMarkup(createElement(AccountCodePanel, {
      account: "https://app.example.com/", code: "K7QF-2M9X", left: 299_000, noTab: false, noun: "device", title, onShow: () => {}, onCancel: () => {},
    })));
    expect(render("Your phone")).toContain("Your phone · Your account page (app.example.com) shows the picture.");
    expect(render("A new device")).toContain("A new device · Your account page (app.example.com) shows the picture.");
    expect(render("A new device")).not.toContain("Your phone");
  });
  it("a draw opens no tab", () => {
    const open = vi.fn(() => null);
    vi.stubGlobal("window", { open });
    const { onShow } = panel(false);
    panel(true);
    expect(open).not.toHaveBeenCalled();
    expect(onShow).not.toHaveBeenCalled();
  });
  it("when the tab did not open: the words to add the phone by hand, with the host of the account site", () => {
    const t = text(panel(true).html);
    expect(t).toContain(
      "Or add the phone by hand: 1. On your account page, press 'Add a passkey' and choose your phone. 2. On your phone, open app.example.com, sign in, and press 'Open your console'. 3. Type the code of 'Add a device'.",
    );
    // The code of step 3 stays on the panel.
    expect(t).toContain("K7QF-2M9X");
  });
});
