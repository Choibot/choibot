// src/components/SentFiles.test.ts — the files of a sent message in its bubble: the picture in a fixed
// place, the chip of another file, and the words for a picture that is not there any more.
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldMedia } from "../lib/heldMedia";
import { splitSent } from "../lib/sentFiles";
import { uploadSrc } from "../lib/upload";
import { AuthedImg } from "./AuthedImg";
import { SentFiles } from "./SentFiles";
import { MessageRow } from "./ThreadView";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const ID = "agent-1";
const pic = (n: number) => `.choibot/uploads/screenshot-1-${n}.png`;
const PDF = ".choibot/uploads/file-1-9.pdf";
const words = (html: string) => html.replace(/<[^>]+>/g, "|").split("|").filter(Boolean);
const draw = (text: string) => renderToStaticMarkup(createElement(SentFiles, { agentId: ID, files: splitSent(text, ID).files }));
const css = readFileSync(new URL("./SentFiles.module.css", import.meta.url), "utf8");
const settle = () => new Promise((r) => setTimeout(r, 20));

afterEach(() => { vi.unstubAllGlobals(); });

describe("the files of a message", () => {
  it("a picture: one image with its words, and no path on the page", () => {
    const html = draw(`Look ${pic(0)}`);
    expect(html.match(/<img/g)).toHaveLength(1);
    expect(html).toContain('alt="Sent picture"');
    expect(words(html)).toEqual([]);
    expect(html).not.toContain("uploads/");
  });
  it("another file: a chip with its kind, and the path as its title", () => {
    const html = draw(`Read ${PDF} .choibot/uploads/file-1-8.txt`);
    expect(words(html)).toEqual(["PDF file", "TXT file"]);
    expect(html).toContain(`title="${PDF}"`);
    expect(html).not.toContain("<img");
  });
  it("more than one picture: each says its number", () => {
    const alts = [...draw(`a ${pic(0)} ${PDF} ${pic(1)}`).matchAll(/alt="([^"]*)"/g)].map((m) => m[1]);
    expect(alts).toEqual(["Sent picture 1 of 2", "Sent picture 2 of 2"]);
  });
  it("two pictures are marked: each has a place of one width, so no line breaks anew when they come", () => {
    expect(draw(`a ${pic(0)}`)).not.toContain("data-many");
    expect(draw(`a ${pic(0)} ${PDF} ${pic(1)}`)).toContain("data-many");
    expect(css).toMatch(/\[data-many\] \.pic \{[^}]*width: 120px/);
  });
  it("the place is 120 px high while the picture loads, and when it is there or not there", () => {
    expect(css).toMatch(/\.pic \{[^}]*\bheight: 120px[^}]*max-width: 100%/);
    expect(css).toMatch(/\.gone \{[^}]*\bheight: 120px/);
    expect(css).toMatch(/\.pic:not\(\[src\]\) \{ width: 120px; opacity: 0; \}/);
  });
  it("colours through the variables only", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });
});

describe("a picture that the server does not give", () => {
  it("the place says it, with the path as its title; the other users of AuthedImg keep the <img>", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (u: string) => { asked.push(u); return new Response("{}", { status: 404 }); });
    const src = uploadSrc(ID, "screenshot-1-5.png");
    const drop = heldMedia.use(src, () => {});
    await settle();
    expect(asked).toEqual([src]);
    const html = draw(`Look ${pic(5)}`);
    expect(words(html)).toEqual(["Picture not available"]);
    expect(html).toContain(`title="${pic(5)}"`);
    expect(html).not.toContain("<img");
    expect(renderToStaticMarkup(createElement(AuthedImg, { src, alt: "x", held: true }))).toMatch(/^<img src="data:,"/);
    expect(renderToStaticMarkup(createElement(AuthedImg, { src, alt: "x" }))).toBe('<img alt="x"/>');
    drop();
  });
  it("a picture that was on the page a moment ago is in the first draw of the next row", async () => {
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }));
    const drop = heldMedia.use(uploadSrc(ID, "screenshot-1-6.png"), () => {});
    await settle();
    expect(draw(`Look ${pic(6)}`)).toMatch(/<img src="blob:[^"]+"/);
    drop();
  });
});

describe("the bubble", () => {
  type Row = Parameters<typeof MessageRow>[0];
  const row = (text: string, over: Partial<Row> = {}, m: object = {}) =>
    renderToStaticMarkup(createElement(MessageRow, { m: { kind: "user", id: "m1", ts: 0, text, ...m } as Row["m"], agentId: ID, onToggle: () => {}, ...over }));

  it("the user's message: its text with no path, and the files below it in the same bubble", () => {
    const html = row(`Look at this ${pic(0)} ${PDF}`);
    expect(words(html)).toEqual(["Look at this", "PDF file"]);
    expect(html.indexOf("Look at this")).toBeLessThan(html.indexOf("<img"));
    expect(html).toMatch(/<\/div><\/div>$/);
  });
  it("an outbox row shows the same as the entry that takes its place", () => {
    const text = `Look at this ${pic(0)}`;
    const item = { kind: "user", id: "o:1", ts: 0, text } as Row["m"];
    const inner = (html: string) => html.replace(/^<div[^>]*>/, "");
    expect(inner(row(text, { out: { key: "o:1", item, state: "sent" } }))).toBe(inner(row(text)));
  });
  it("only pictures: no empty line for the text", () => {
    expect(row(pic(0)).match(/class="[^"]*plain/g)).toBeNull();
    expect(row(`x ${pic(0)}`).match(/class="[^"]*plain/g)).toHaveLength(1);
  });
  it("a message of another source, and a chat with no agent id: the text as it is", () => {
    const text = `Answer ${pic(0)}`;
    for (const via of ["queue", "shell", "events", "reminder"]) expect(row(text, {}, { via })).toContain(text);
    expect(row(text, { agentId: undefined })).toContain(text);
    expect(row(text, { agentId: undefined })).not.toContain("<img");
  });
  it("a command with a picture: the picture too, and the name of the command stays", () => {
    const html = row(`/compact ${pic(0)}`, {}, { via: "command" });
    expect(html.match(/<img/g)).toHaveLength(1);
    expect(words(html)).toEqual(["command", "/compact"]);
  });
  it("Show all counts the text with no paths", () => {
    const paths = Array.from({ length: 13 }, (_, n) => pic(n));
    expect(row(`Look\n${paths.join("\n")}`)).not.toContain("Show all");
    expect(row(`${"x".repeat(890)} ${paths[0]}`)).not.toContain("Show all");
    expect(row(`${"x".repeat(901)} ${paths[0]}`)).toContain("Show all");
  });
});
