// src/components/QueueFiles.test.ts — the files of a ticket: one row for each file. The row is the
// download button: its name without the type, the true type and the size under it, and one icon.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { kindOf, nameParts, QueueFiles, shortName } from "./QueueFiles";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const item = (files: QueueItem["files"]): QueueItem => ({
  id: "q00000001", kind: "question", status: "open", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" },
  repo: "app-shop", area: "app-shop", title: "The video", body: "The MP4", createdAt: 1, updatedAt: 1, blocking: false, history: [], answerSeq: 0,
  ...(files ? { files } : {}),
}) as QueueItem;
const html = (files: QueueItem["files"]) => renderToStaticMarkup(createElement(QueueFiles, { item: item(files) }));

describe("QueueFiles", () => {
  it("one button for each file: the name, the type and size line, and no word Download on the screen", () => {
    const h = html([{ name: "post.mp4", bytes: 13_107_200 }, { name: "notes.pdf", bytes: 812 }]);
    expect(h).toContain('aria-label="Files"');
    expect(h.match(/<button\b/g)).toHaveLength(2);
    expect(h).toContain('type="button"');
    expect(h).toContain(">post</span>");
    expect(h).toContain(">MP4</span>");
    expect(h).toContain(">12.5 MB</span>");
    expect(h).toContain(">notes</span>");
    expect(h).toContain(">PDF</span>");
    expect(h).toContain(">812 B</span>");
    expect(h).not.toMatch(/>\s*Download\s*</);
    expect(h).not.toMatch(/<a\b/);
  });
  it("the accessible name of a row says download and the full file name", () => {
    const h = html([{ name: "post.mp4", bytes: 13_107_200 }, { name: "invoice.pdf.exe", bytes: 5 }]);
    expect(h).toContain('aria-label="Download post.mp4, 12.5 MB"');
    expect(h).toContain('aria-label="Download invoice.pdf.exe, 5 B"');
    expect(h).toContain('title="invoice.pdf.exe"');
  });
  it("a name with two types shows its true type: the part after the last dot", () => {
    const h = html([{ name: "invoice.pdf.exe", bytes: 5 }]);
    expect(h).toContain(">invoice.pdf</span>");
    expect(h).toContain(">EXE</span>");
    expect(h).not.toContain(">PDF</span>");
  });
  it("a name with no type shows whole, and the line says File", () => {
    const h = html([{ name: "Makefile", bytes: 1 }, { name: ".env", bytes: 1 }]);
    expect(h).toContain(">Makefile</span>");
    expect(h).toContain(">.env</span>");
    expect(h.match(/>File<\/span>/g)).toHaveLength(2);
  });
  it("a name shows as text", () => {
    expect(html([{ name: "<img src=x>.mp4", bytes: 1 }])).not.toMatch(/<img\b/);
  });
  it("shows nothing for an item with no file", () => {
    expect(html(undefined)).toBe("");
    expect(html([])).toBe("");
  });
  it("a long name keeps its start and its end; the full name is in the title", () => {
    const name = "quarterly-report-" + "x".repeat(80) + "-final-version-2.pdf";
    const h = html([{ name, bytes: 1 }]);
    const shown = shortName(nameParts(name).stem);
    expect(h).toContain(`>${shown}</span>`);
    expect(shown.endsWith("final-version-2")).toBe(true);
    expect(h).toContain(`title="${name}"`);
    expect(h).toContain(">PDF</span>");
  });
});

describe("nameParts", () => {
  it("the type is the part after the last dot, in capitals", () => {
    expect(nameParts("post.mp4")).toEqual({ stem: "post", ext: "MP4" });
    expect(nameParts("invoice.pdf.exe")).toEqual({ stem: "invoice.pdf", ext: "EXE" });
    expect(nameParts("a.tar.gz")).toEqual({ stem: "a.tar", ext: "GZ" });
  });
  it("no type: no dot, a dot at the start only, or a part after the dot that is not a type", () => {
    expect(nameParts("Makefile")).toEqual({ stem: "Makefile", ext: "" });
    expect(nameParts(".env")).toEqual({ stem: ".env", ext: "" });
    expect(nameParts("notes.")).toEqual({ stem: "notes.", ext: "" });
    expect(nameParts("v1.2 draft")).toEqual({ stem: "v1.2 draft", ext: "" });
  });
});

describe("kindOf", () => {
  it("a known type gets its kind; any other type is other", () => {
    expect(kindOf("MP4")).toBe("video");
    expect(kindOf("PNG")).toBe("picture");
    expect(kindOf("PDF")).toBe("document");
    expect(kindOf("GZ")).toBe("archive");
    expect(kindOf("JSON")).toBe("text");
    expect(kindOf("EXE")).toBe("other");
    expect(kindOf("")).toBe("other");
  });
});

describe("shortName", () => {
  it("a name of 64 characters or less stays whole", () => {
    expect(shortName("post")).toBe("post");
    expect(shortName("a".repeat(64))).toBe("a".repeat(64));
  });
  it("a longer name: its start, an ellipsis, then its last 20 characters; 64 characters in all", () => {
    const name = "s".repeat(50) + "e".repeat(30);
    const out = shortName(name);
    expect(out).toHaveLength(64);
    expect(out.endsWith("e".repeat(20))).toBe(true);
    expect(out.startsWith("s".repeat(43))).toBe(true);
    expect(out[43]).toBe("…");
  });
});
