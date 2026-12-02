// src/components/setup/PhoneLine.test.ts — the phone step has one line. A step is a title, at
// most one short line and one action. While the card of "Add your phone" is open, the card says
// that line (the account site's frame on a console behind an account site; the card's own line on
// a console with no account site), and the step does not say its own. Both places of the step:
// the card of the stage and the row of the list.
import * as React from "react";
import { createElement, type ReactElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { stepOf } from "../../../server/setup/steps";
import { frameSrc, newCard, nextCard, type CardEvent, type CardState } from "../../lib/phoneCard";
import type { SetupRow } from "../../lib/setup";
import { AddDevice, PhoneCardView } from "../settings/AddDevice";
import { StepAction, StepBody, type SetupNav } from "./SetupList";
import { StageStep } from "./Stage";

vi.mock("../../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const ACCOUNT = "https://app.example.com/";
const CODE = "K7QF-2M9X";
const STEP_LINE = "Scan a code with the phone. 1 minute.";
const CARD_LINE = "Scan this with your phone's camera.";
const NO_CAMERA = `No camera? On your phone, open console.example.com/pair and type ${CODE} Copy`;

const text = (html: string): string => html.replace(/<title>[^<]*<\/title>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const count = (html: string, part: string): number => html.split(part).length - 1;
const walk = (...es: CardEvent[]): CardState => es.reduce((s, e) => nextCard(s, e).s, newCard(false));

const phone = stepOf("phone");
const row: SetupRow = { id: "phone", title: phone.title, why: phone.why, optional: true, state: "optional", text: "No phone yet." };

// The open card of each kind of console, with its picture on the page.
const card = (s: CardState): ReactElement => createElement(PhoneCardView, {
  v: { s, src: s.frame ? frameSrc(ACCOUNT, CODE, 300_000, "dark") : null, until: 300_000, ttlMs: 300_000, address: null, device: null, error: "", back: false },
  what: "phone", place: "setup", theme: "dark", origin: "https://console.example.com", onShowNew: () => {}, onClose: () => {},
});
const HOSTED = walk({ kind: "open" }, { kind: "minted", code: CODE, ttlMs: 300_000, account: ACCOUNT }, { kind: "message", step: "ready" });
const OWN = walk({ kind: "open" }, { kind: "minted", code: CODE, ttlMs: 300_000 });
// The closed card of the step: its one button.
const button = createElement(AddDevice, { auth: "log", what: "phone", place: "setup" });

// The two places of the step. `open`: the card is open.
const places: [string, (open: boolean, action: ReactElement) => string, string][] = [
  ["the card of the stage", (open, action) => renderToStaticMarkup(createElement(StageStep, { row, picked: false, phone: false, card: open, onBack: () => {}, children: action })), `${phone.title} Optional`],
  ["the row of the list", (open, action) => renderToStaticMarkup(createElement(StepBody, { row, card: open, children: action })), ""],
];
const join = (...parts: string[]): string => parts.filter(Boolean).join(" ");

describe.each(places)("the phone step in %s", (_name, draw, head) => {
  it("the card is closed: the title, the line of the step and the one action", () => {
    const html = draw(false, button);
    expect(text(html)).toBe(join(head, STEP_LINE, "Add your phone"));
    expect(count(html, "<button")).toBe(1);
    expect(count(html, "<p")).toBe(1);
  });

  it("the card is open on a console behind an account site: no line of the step, and the one line is in the frame", () => {
    const html = draw(true, card(HOSTED));
    expect(html).not.toContain(STEP_LINE);
    // The console says no line of its own: the frame of the account site has the picture and its one line.
    expect(text(html)).toBe(head);
    expect(count(html, "<p")).toBe(0);
    expect(count(html, "<iframe ")).toBe(1);
  });

  it("the card is open on a console with no account site: no line of the step, and the card's one line", () => {
    const html = draw(true, card(OWN));
    expect(html).not.toContain(STEP_LINE);
    expect(count(text(html), CARD_LINE)).toBe(1);
    // After the picture: the way with no camera and the code, and no other text.
    expect(text(html)).toBe(join(head, CARD_LINE, NO_CAMERA));
    expect(count(html, "<iframe ")).toBe(0);
  });

  it("the card waits for its picture: no line of the step, the state line only", () => {
    const html = draw(true, card(walk({ kind: "open" })));
    expect(text(html)).toBe(join(head, "Getting the picture…"));
  });
});

// The step hears the card: the card's "open" and "closed" go to the place that hides the line of
// the step (the row's state, given to StepBody as `card`).
describe("the phone step gives its card the way to say open and closed", () => {
  it.each([false, true])("stage %s: the action is the card of the phone, with the step's own onCard", (stage) => {
    const onCard = vi.fn();
    const onDone = vi.fn(async () => {});
    const el = StepAction({ row, nav: {} as SetupNav, onDone, stage, onCard }) as ReactElement<Record<string, unknown>>;
    expect(el.type).toBe(AddDevice);
    expect(el.props).toMatchObject({ what: "phone", place: "setup", onAdded: onDone });
    expect(el.props.onOpen).toBe(onCard);
  });
});
