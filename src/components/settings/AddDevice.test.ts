// src/components/settings/AddDevice.test.ts — the card of "Add your phone" as markup: the frame of
// the account site with its exact attributes, the wait line until the frame says "ready", the
// console's own picture on a console with no account site, the end, and the stop after 3 pictures.
// Each state comes from the steps of lib/phoneCard, as the card gets it.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FRAME_HEIGHT, frameSrc, newCard, nextCard, type CardEvent, type CardState } from "../../lib/phoneCard";
import type { CardView } from "../../lib/phoneCardRun";
import { frameMessage, leftWords, PhoneCardView, PhoneFrame } from "./AddDevice";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const ACCOUNT = "https://app.example.com/";
const CODE = "K7QF-2M9X";
const SRC = frameSrc(ACCOUNT, CODE, 300_000, "dark");
const text = (html: string): string => html.replace(/<title>[^<]*<\/title>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const attr = (s: string): string => s.replace(/&/g, "&amp;");

const walk = (...es: CardEvent[]): CardState => es.reduce((s, e) => nextCard(s, e).s, newCard(false));
const open: CardEvent = { kind: "open" };
// A console behind the account site: the code's answer has the account address.
const hosted: CardEvent = { kind: "minted", code: CODE, ttlMs: 300_000, account: ACCOUNT };
// A console with no account site.
const own: CardEvent = { kind: "minted", code: CODE, ttlMs: 300_000 };
const says = (step: "ready" | "opened" | "approved" | "expired" | "page"): CardEvent => ({ kind: "message", step });

const view = (s: CardState, o: Partial<CardView> = {}): CardView =>
  ({ s, src: s.frame ? SRC : null, until: 300_000, ttlMs: 300_000, address: null, device: null, error: "", back: false, ...o });
type Draw = { what?: "device" | "phone"; place?: "setup" | "settings"; theme?: "dark" | "light"; frameHeight?: number | null };
const draw = (v: CardView, o: Draw = {}): string => renderToStaticMarkup(createElement(PhoneCardView, {
  v, what: "phone", place: "setup", theme: "dark", origin: "https://console.example.com", onShowNew: () => {}, onClose: () => {}, ...o,
}));
const frames = (html: string): string[] => html.match(/<iframe[^>]*>/g) ?? [];

describe("the frame of the account site", () => {
  it("the iframe has exactly this sandbox, allow (publickey-credentials-get only) and referrerpolicy", () => {
    const html = renderToStaticMarkup(createElement(PhoneFrame, { src: SRC, height: FRAME_HEIGHT.picture, title: "Add your phone", theme: "dark" }));
    expect(html).toBe(
      `<iframe src="${attr(SRC)}" title="Add your phone" sandbox="allow-scripts allow-same-origin" allow="publickey-credentials-get" ` +
      `referrerPolicy="no-referrer" style="border:0;width:100%;height:300px;display:block;color-scheme:dark"></iframe>`,
    );
    // No other attribute: no allow-forms, allow-popups, allow-top-navigation or allow-modals, and one feature only.
    expect([...html.matchAll(/ ([A-Za-z-]+)=/g)].map((m) => m[1].toLowerCase())).toEqual(["src", "title", "sandbox", "allow", "referrerpolicy", "style"]);
  });

  it("the card's frame is that iframe, with the height of its step", () => {
    const picture = walk(open, hosted, says("ready"));
    const tall = (s: CardState, frameHeight?: number | null) => /height:(\d+)px/.exec(frames(draw(view(s), { frameHeight }))[0])?.[1];
    expect(frames(draw(view(picture)))).toEqual([
      `<iframe src="${attr(SRC)}" title="Add your phone" sandbox="allow-scripts allow-same-origin" allow="publickey-credentials-get" ` +
      `referrerPolicy="no-referrer" style="border:0;width:100%;height:300px;display:block;color-scheme:dark">`,
    ]);
    expect(tall(picture)).toBe("300");
    expect(tall(nextCard(picture, says("opened")).s)).toBe("133");
    // The height that the frame said comes first; none: the step's height.
    expect(tall(nextCard(picture, says("opened")).s, 206)).toBe("206");
    expect(tall(nextCard(picture, says("opened")).s, null)).toBe("133");
    expect(tall(walk(open, hosted, says("ready"), says("opened"), says("approved")))).toBe("33");
  });

  it("StateLine 'Getting the picture…' until ready", () => {
    // The code request is on its way: the line, and no frame yet.
    const asked = draw(view(walk(open)));
    expect(asked).toMatch(/data-part="state-line"><i [^>]*><\/i><span role="status">Getting the picture…<\/span>/);
    expect(frames(asked)).toHaveLength(0);
    // The frame is mounted and said nothing: the line shows, the frame is on the page with no place.
    const waits = draw(view(walk(open, hosted)));
    expect(text(waits)).toBe("Getting the picture…");
    expect(frames(waits)).toHaveLength(1);
    expect(waits).not.toContain("data-shown");
    // "ready": the frame has the place of the line.
    const ready = draw(view(walk(open, hosted, says("ready"))));
    expect(ready).not.toContain("Getting the picture…");
    expect(ready).toMatch(/<div class="[^"]*" data-shown=""><iframe /);
    expect(frames(ready)).toEqual(frames(waits));
  });

  it("a theme change keeps the frame's address: only the colour scheme of the element follows", () => {
    const v = view(walk(open, hosted, says("ready")));
    const dark = frames(draw(v, { theme: "dark" }))[0], light = frames(draw(v, { theme: "light" }))[0];
    expect(light).toContain(`src="${attr(SRC)}"`);
    expect(light).toContain("color-scheme:light");
    expect(light.replace("color-scheme:light", "color-scheme:dark")).toBe(dark);
  });

  it("a closed step draws nothing: no frame, no picture, no line", () => {
    const closed = nextCard(walk(open, hosted, says("ready")), { kind: "close" }).s;
    expect(draw(view(closed))).toBe("");
  });
});

describe("the words of the card", () => {
  it("hosted has no no-camera line; self-hosted has it with the code and Copy", () => {
    for (const s of [walk(open, hosted), walk(open, hosted, says("ready")), walk(open, hosted, says("ready"), says("opened"))]) {
      const html = draw(view(s));
      expect(html, s.at).not.toContain("No camera?");
      expect(html, s.at).not.toContain("/pair");
      // The code is in the frame's address only: the console shows no code as text.
      expect(text(html), s.at).not.toContain(CODE);
      expect(html, s.at).not.toContain("data-copy-code");
    }
    const html = draw(view(walk(open, own)));
    expect(text(html)).toContain("No camera? On your phone, open console.example.com/pair and type K7QF-2M9X Copy");
    expect(html).toMatch(/<output[^>]*>K7QF-2M9X<\/output><button[^>]*aria-label="Copy the code"/);
  });

  it("self-hosted draws the picture with no press", () => {
    const html = draw(view(walk(open, own)));
    expect(html).toContain("<title>Code picture for the new device</title>");
    expect(text(html)).toMatch(/^Scan this with your phone's camera\. No camera\?/);
    expect(frames(html)).toHaveLength(0);
    // One button, Copy: nothing to press for the picture.
    expect((html.match(/<button/g) ?? [])).toHaveLength(1);
    expect(html).not.toContain("Show the picture");
    // The bar of the time left runs for the life of the code.
    expect(html).toMatch(/<i style="animation-duration:300000ms"><\/i>/);
  });

  it("the bar of the time left says the time to a screen reader, and the page shows no number", () => {
    vi.useFakeTimers();
    try {
      // 1 second of the 5 minutes is gone.
      vi.setSystemTime(1_000);
      const html = draw(view(walk(open, own)));
      expect(html).toMatch(/<div class="[^"]*" role="progressbar" aria-label="Time left for this picture" aria-valuemin="0" aria-valuemax="300" aria-valuenow="299" aria-valuetext="4:59 left"><i style="animation-duration:300000ms"><\/i><\/div>/);
      expect(text(html)).not.toMatch(/left|\d:\d\d/);
    } finally {
      vi.useRealTimers();
    }
    expect([300_000, 299_001, 299_000, 60_000, 59_000, 400, 0, -5].map(leftWords))
      .toEqual(["5:00 left", "5:00 left", "4:59 left", "1:00 left", "0:59 left", "0:01 left", "0:00 left", "0:00 left"]);
  });

  it("Settings says the same noun in its two lines: the phone", () => {
    const html = draw(view(walk(open, own)), { what: "device", place: "settings" });
    expect(text(html)).toBe("Scan this with your phone's camera. No camera? On your phone, open console.example.com/pair and type K7QF-2M9X Copy Cancel");
  });

  it("the end says Your phone is added. and Remove it any time in Settings.", () => {
    for (const first of [hosted, own]) {
      const html = draw(view(walk(open, first, { kind: "added" }), { device: { label: "phone", createdAt: 1 } }));
      expect(text(html)).toBe("Your phone is added. Remove it any time in Settings.");
      expect(html).toMatch(/role="status"><i [^>]*data-tone="ok"[^>]*><\/i>Your phone is added\.<\/p>/);
      expect(frames(html)).toHaveLength(0);
    }
  });

  it("Settings names the device that came in; the phone step says Your phone", () => {
    const end = (label: string, what: "device" | "phone") =>
      text(draw(view(walk(open, own, { kind: "added" }), { device: { label, createdAt: 1 } }), { what, place: "settings" }));
    expect(end("computer", "device")).toBe("Your computer is added. Remove it any time in Settings. Done");
    expect(end("kitchen-ipad", "device")).toBe("Your device is added. Remove it any time in Settings. Done");
    expect(end("phone-2", "device")).toBe("Your phone is added. Remove it any time in Settings. Done");
    expect(end("kitchen-ipad", "phone")).toBe("Your phone is added. Remove it any time in Settings. Done");
  });

  it("after 3 pictures: The picture stopped. and Show a new picture", () => {
    const end: CardEvent = { kind: "codeEnd" };
    for (const first of [hosted, own]) {
      const two = walk(open, first, end, first, end, first);
      expect(two.pictures).toBe(3);
      expect(text(draw(view(two)))).not.toContain("The picture stopped.");
      const html = draw(view(nextCard(two, end).s));
      expect(text(html)).toBe("The picture stopped. Show a new picture");
      expect(html).toMatch(/<button type="button"[^>]*>Show a new picture<\/button>/);
      expect(frames(html)).toHaveLength(0);
    }
    // The frame said that the picture stopped.
    const stopped = walk(open, hosted, says("ready"), { kind: "message", step: "ended", why: "stopped" });
    expect(text(draw(view(stopped)))).toBe("The picture stopped. Show a new picture");
  });

  it("a wrong number: the line shows with the new picture, not with the wait line", () => {
    const wrong = walk(open, hosted, says("ready"), says("opened"), { kind: "message", step: "ended", why: "wrong-number" });
    expect(text(draw(view(wrong)))).toBe("Getting the picture…");
    const next = draw(view(walk(open, hosted, says("ready"), says("opened"), { kind: "message", step: "ended", why: "wrong-number" }, hosted, says("ready"))));
    expect(text(next)).toBe("The number was not right. Scan the new picture.");
    expect(frames(next)).toHaveLength(1);
    // "It is not my phone" gives a new picture with no line about a number.
    const notMine = walk(open, hosted, says("ready"), says("opened"), { kind: "message", step: "ended", why: "not-mine" });
    expect(text(draw(view(notMine)))).toBe("Getting the picture…");
  });

  it("no code came: the reason and Show a new picture", () => {
    const html = draw(view(walk(open, { kind: "mintFailed" }), { error: "The console did not answer" }));
    expect(html).toContain(`role="alert">The console did not answer</p>`);
    expect(text(html)).toBe("The console did not answer Show a new picture");
  });

  it("the way through the account page: the wait line, then the look for the phone after the way back", () => {
    const b = walk(open, hosted, { kind: "readyTimeout" });
    expect(b.at).toBe("b");
    expect(text(draw(view(b)))).toBe("Getting the picture…");
    const back = nextCard(newCard(false), { kind: "back" }).s;
    const html = draw(view(back, { back: true }));
    expect(text(html)).toBe("Looking for your phone… · Show a new picture");
    expect(frames(html)).toHaveLength(0);
  });

  it("the card closes from its own line in Settings; the set-up step has its own way out", () => {
    const s = walk(open, own);
    expect(draw(view(s), { place: "settings" })).toMatch(/<button type="button"[^>]*>Cancel<\/button>/);
    expect(draw(view(s), { place: "setup" })).not.toContain("Cancel");
  });

  it("a code for the private address of the server says so in the one line above the picture, with the way for this computer", () => {
    const html = draw(view(walk(open, own), { address: "https://box.tail1234.ts.net" }));
    expect(html).toContain(`data-add="code"`);
    expect(html).toContain(`data-private=""`);
    // One line takes the place of the lead line; the no-camera line comes after the picture.
    expect(text(html)).toMatch(/^Scan this with your phone's camera\. It opens your server's private address, box\.tail1234\.ts\.net \. No camera\?/);
    expect(html.match(/Scan this/g)).toHaveLength(1);
    expect(html).toMatch(/<a [^>]*href="https:\/\/box\.tail1234\.ts\.net\/pair#code=K7QF-2M9X"[^>]*data-add-open=""[^>]*>box\.tail1234\.ts\.net<\/a>\./);
    expect(text(html)).toContain("open box.tail1234.ts.net/pair and type");
  });
});

// The card hears the frame through the messages of the page (AddDevice gives each one to
// frameMessage with the card's state and the frame element that is on the page now).
describe("a message of the page, for the card", () => {
  const ORIGIN = new URL(ACCOUNT).origin;
  // The window of the frame that is on the page now, and another window.
  const now = { name: "frame" };
  const other = { name: "other" };
  const card = walk(open, hosted);
  const ready = { step: "ready" };

  it("from the account site and from the frame that is on the page now: accepted", () => {
    expect(card.frame).toBe(true);
    expect(frameMessage(card, { origin: ORIGIN, source: now, data: ready }, { contentWindow: now })).toEqual({ step: "ready" });
    expect(frameMessage(card, { origin: ORIGIN, source: now, data: { step: "ended", why: "stopped" } }, { contentWindow: now })).toEqual({ step: "ended", why: "stopped" });
  });

  it("from the account site, but not from the frame that is on the page now: dropped", () => {
    expect(frameMessage(card, { origin: ORIGIN, source: other, data: ready }, { contentWindow: now })).toBeNull();
    // The window of a frame that is gone: the page has a new frame now.
    expect(frameMessage(card, { origin: ORIGIN, source: now, data: ready }, { contentWindow: other })).toBeNull();
    expect(frameMessage(card, { origin: ORIGIN, source: null, data: ready }, { contentWindow: now })).toBeNull();
    // No frame element on the page.
    expect(frameMessage(card, { origin: ORIGIN, source: now, data: ready }, null)).toBeNull();
    expect(frameMessage(card, { origin: ORIGIN, source: null, data: ready }, { contentWindow: null })).toBeNull();
  });

  it("from another origin: dropped", () => {
    for (const origin of ["https://console.example.com", "http://app.example.com", "https://app.example.com:8443", "https://app.example.com.example.net", "null", ""]) {
      expect(frameMessage(card, { origin, source: now, data: ready }, { contentWindow: now }), origin).toBeNull();
    }
  });

  it("a card with no frame of the account site hears no message", () => {
    // A console with no account site, and a card that is closed.
    for (const s of [walk(open, own), nextCard(card, { kind: "close" }).s, newCard(false)]) {
      expect(frameMessage(s, { origin: ORIGIN, source: now, data: ready }, { contentWindow: now })).toBeNull();
    }
  });
});
