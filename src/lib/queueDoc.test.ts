// src/lib/queueDoc.test.ts — the Download control of a doc ticket: one GET of the stored text, saved
// under the name the console gives; a refusal is one sentence.
import { describe, expect, it, vi } from "vitest";
import { docWaitHeight, downloadDoc, readDocText } from "./queueDoc";

const res = (status: number, body: BodyInit, headers: Record<string, string> = {}) => new Response(body, { status, headers });

describe("downloadDoc", () => {
  it("gets the item's document and saves it under the console's name", async () => {
    const fetch = vi.fn(async () => res(200, "# Plan", { "content-type": "text/markdown; charset=utf-8", "content-disposition": 'attachment; filename="plan.md"' }));
    const save = vi.fn();
    expect(await downloadDoc("q1/x", { fetch, storage: null, save })).toEqual({ ok: true });
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe("/api/queue/q1%2Fx/doc");
    expect(save).toHaveBeenCalledTimes(1);
    const [name, blob] = save.mock.calls[0] as [string, Blob];
    expect(name).toBe("plan.md");
    expect(await blob.text()).toBe("# Plan");
  });
  it("no name in the answer: document.md", async () => {
    const save = vi.fn();
    await downloadDoc("q1", { fetch: async () => res(200, "x"), storage: null, save });
    expect(save.mock.calls[0]![0]).toBe("document.md");
  });
  it("a refusal: no save, and the console's sentence", async () => {
    const save = vi.fn();
    const r = await downloadDoc("q1", { fetch: async () => res(404, JSON.stringify({ error: "this ticket has no document" }), { "content-type": "application/json" }), storage: null, save });
    expect(r).toEqual({ ok: false, error: "this ticket has no document" });
    expect(save).not.toHaveBeenCalled();
    expect(await downloadDoc("q1", { fetch: async () => { throw new Error("offline"); }, storage: null, save })).toEqual({ ok: false, error: "offline" });
  });
});

describe("readDocText: the text of a doc ticket, fetched when the ticket opens", () => {
  it("gets the stored text from the doc route", async () => {
    const fetch = vi.fn(async () => res(200, "# Plan\n\nÜber", { "content-type": "text/markdown; charset=utf-8" }));
    expect(await readDocText("q1/x", { fetch, storage: null })).toEqual({ ok: true, text: "# Plan\n\nÜber" });
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe("/api/queue/q1%2Fx/doc");
  });
  it("a refusal or no answer: one sentence, no text", async () => {
    const gone = await readDocText("q1", { fetch: async () => res(404, JSON.stringify({ error: "not found" }), { "content-type": "application/json" }), storage: null });
    expect(gone).toEqual({ ok: false, error: "The document cannot be shown: not found" });
    expect(await readDocText("q1", { fetch: async () => { throw new Error("offline"); }, storage: null })).toEqual({ ok: false, error: "The document cannot be shown: offline" });
  });
});

describe("docWaitHeight: the room the text keeps while it loads", () => {
  it("grows with the size of the document, from 48 px to 360 px", () => {
    expect(docWaitHeight(0)).toBe(48);
    expect(docWaitHeight(10)).toBe(48);
    expect(docWaitHeight(400)).toBeGreaterThan(48);
    expect(docWaitHeight(400)).toBeLessThan(docWaitHeight(1_000));
    expect(docWaitHeight(300 * 1024)).toBe(360);
  });
});
