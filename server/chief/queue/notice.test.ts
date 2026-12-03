// The input of a notice (notice.ts): plain text of a script, checked and cleaned in one place.
import { describe, expect, it } from "vitest";
import { NOTICE_LIMITS, parseNotice } from "./notice.js";

const ok = (o: Record<string, unknown>) => {
  const r = parseNotice(o);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const no = (o: unknown): string => {
  const r = parseNotice(o);
  return r.ok ? "taken" : r.error;
};
const IN = { title: "Backup failed", body: "The disk is full." };

describe("parseNotice", () => {
  it("takes a title and a body, and the two fixed words of a ticket", () => {
    expect(ok(IN)).toEqual(IN);
    expect(ok({ ...IN, kind: "question", blocking: false })).toEqual(IN);
  });

  it("names the key that it does not know", () => {
    expect(no({ ...IN, html: { file: "x.html" } })).toBe("html is not a key of a notice: use title and body");
    expect(no({ ...IN, options: [] })).toBe("options is not a key of a notice: use title and body");
    // A key of any length or content is one short, clean piece of text in the answer.
    expect(no({ ...IN, [`a\n${"b".repeat(300)}`]: 1 })).toBe(`a ${"b".repeat(38)} is not a key of a notice: use title and body`);
    expect(no({ ...IN, ["​"]: 1 })).toBe("an unknown key is not a key of a notice: use title and body");
  });

  it("refuses each other kind, a ticket that blocks, and what is not an object", () => {
    expect(no({ ...IN, kind: "pr" })).toBe("kind must be question");
    expect(no({ ...IN, kind: null })).toBe("kind must be question");
    expect(no({ ...IN, blocking: true })).toBe("blocking must be false");
    expect(no({ ...IN, blocking: "false" })).toBe("blocking must be false");
    for (const v of [undefined, null, "x", 3, [IN]]) expect(no(v)).toBe("a notice is an object with title and body");
  });

  it("the title: one line of 1 to 80 characters", () => {
    expect(ok({ ...IN, title: "  Backup failed \n" }).title).toBe("Backup failed");
    expect(ok({ ...IN, title: "x".repeat(NOTICE_LIMITS.title) }).title).toHaveLength(80);
    for (const title of ["x".repeat(81), "", "  \n ", "​", undefined, 7]) {
      expect(no({ ...IN, title }), JSON.stringify(title)).toBe("title must be 1 to 80 characters");
    }
    for (const title of ["a\nb", "a\r\nb", "a b"]) expect(no({ ...IN, title }), JSON.stringify(title)).toBe("title must be one line");
  });

  it("the title has a letter or a digit that a person sees", () => {
    // Letters that show nothing (four fillers), a blank of a dot script, and signs alone.
    for (const title of ["\u115f", "\u1160\u3164", "\uffa0 \uffa0", "\u2800\u2800", "---", "!?", "\u{1f600}", "\u0301"]) {
      expect(no({ ...IN, title }), JSON.stringify(title)).toBe("title must have a letter or a digit");
    }
    for (const title of ["7", "\u65e5\u672c", "\u{1f600} Disk", "\ud55c\uae00", "--- a ---"]) expect(ok({ ...IN, title }).title).toBe(title);
  });

  it("of the marks on one letter 4 stay, so that a line keeps its height", () => {
    const tall = `a${"\u0301".repeat(60)}b${"\u0336\u0489".repeat(30)}`;
    const cut = `a${"\u0301".repeat(4)}b${"\u0336\u0489".repeat(2)}`;
    expect(ok({ title: tall, body: `${tall}\n${tall}` })).toEqual({ title: cut, body: `${cut}\n${cut}` });
    // A character between two marks that nobody sees does not join them to a longer run.
    expect(ok({ ...IN, title: `a${"\u0301\u200b".repeat(60)}` }).title).toBe(`a${"\u0301".repeat(4)}`);
    const words = "e\u0301a\u0308\u0323 \u0e17\u0e35\u0e48 \u0928\u093f";
    expect(ok({ title: words, body: words })).toEqual({ title: words, body: words });
  });

  it("the body: 1 to 500 characters and at most 6 lines", () => {
    expect(ok({ ...IN, body: "x".repeat(NOTICE_LIMITS.body) }).body).toHaveLength(500);
    expect(ok({ ...IN, body: "1\n2\n3\n4\n5\n6\n\n \n" }).body).toBe("1\n2\n3\n4\n5\n6");
    for (const body of ["x".repeat(501), "", " \n\n ", "\u0000", undefined, {}]) {
      expect(no({ ...IN, body }), JSON.stringify(body)).toBe("body must be 1 to 500 characters");
    }
    for (const sep of ["\n", "\r\n", " ", " "]) {
      expect(no({ ...IN, body: ["1", "2", "3", "4", "5", "6", "7"].join(sep) }), JSON.stringify(sep)).toBe("body must be at most 6 lines");
    }
  });

  it("takes out characters that a person does not see, before it counts", () => {
    expect(ok({ title: "A‮B​C﻿D\u0007E\u009bF", body: "one  \r\ntwo⁦⁩\ta\u0000b ‍\n" })).toEqual({ title: "ABCDEF", body: "one\ntwo ab" });
    // Each kind of line end is one; a half of a pair (no character) goes out.
    expect(ok({ title: "x\ud800y", body: "one\rtwo\vthree\ffour\u0085five\udc00" })).toEqual({ title: "xy", body: "one\ntwo\nthree\nfour\nfive" });
    expect(no({ ...IN, title: "a\rb" })).toBe("title must be one line");
    expect(ok({ ...IN, title: `${"​".repeat(500)}x` }).title).toBe("x");
    // Signs of a format stay as they are: the readers show plain text.
    const plain = "*b* _i_ [x](http://y) <b>x</b> `c` & é 日本 😀";
    expect(ok({ title: plain, body: plain })).toEqual({ title: plain, body: plain });
  });
});
