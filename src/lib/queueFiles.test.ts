// src/lib/queueFiles.test.ts — the Download control of a ticket's file: one GET of the stored
// bytes, saved under the name the console gives; a refusal is one sentence.
import { describe, expect, it, vi } from "vitest";
import { downloadFile, fileSizeText } from "./queueFiles";

const res = (status: number, body: BodyInit, headers: Record<string, string> = {}) => new Response(body, { status, headers });

describe("downloadFile", () => {
  it("gets file n of the item and saves it under the console's name", async () => {
    const fetch = vi.fn(async () => res(200, new Uint8Array([0, 255, 7]), { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="post.mp4"' }));
    const save = vi.fn();
    expect(await downloadFile("q1/x", 2, { fetch, storage: null, save })).toEqual({ ok: true });
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe("/api/queue/q1%2Fx/files/2");
    const [name, blob] = save.mock.calls[0] as [string, Blob];
    expect(name).toBe("post.mp4");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0, 255, 7]);
  });
  it("no name in the answer: file", async () => {
    const save = vi.fn();
    await downloadFile("q1", 0, { fetch: async () => res(200, "x"), storage: null, save });
    expect(save.mock.calls[0]![0]).toBe("file");
  });
  it("a file that is gone (404): no save, and one plain sentence", async () => {
    const save = vi.fn();
    const r = await downloadFile("q1", 0, { fetch: async () => res(404, JSON.stringify({ error: "not found" }), { "content-type": "application/json" }), storage: null, save });
    expect(r).toEqual({ ok: false, error: "This file is no longer on the server." });
    expect(save).not.toHaveBeenCalled();
  });
  it("another refusal: no save, and the console's sentence; no network: its message", async () => {
    const save = vi.fn();
    const r = await downloadFile("q1", 0, { fetch: async () => res(500, JSON.stringify({ error: "disk read failed" }), { "content-type": "application/json" }), storage: null, save });
    expect(r.ok).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(await downloadFile("q1", 0, { fetch: async () => { throw new Error("offline"); }, storage: null, save })).toEqual({ ok: false, error: "offline" });
  });
  it("with a known length, onProgress gets the part that is done, up to 1; the saved bytes are whole", async () => {
    const bytes = new Uint8Array(1000).map((_, i) => i % 256);
    const body = new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < 1000; i += 250) c.enqueue(bytes.slice(i, i + 250)); c.close(); },
    });
    const save = vi.fn();
    const parts: number[] = [];
    const fetch = async () => res(200, body, { "content-length": "1000", "content-disposition": 'attachment; filename="a.bin"' });
    expect(await downloadFile("q1", 0, { fetch, storage: null, save, onProgress: (p) => parts.push(p) })).toEqual({ ok: true });
    expect(parts).toEqual([0.25, 0.5, 0.75, 1]);
    const blob = (save.mock.calls[0] as [string, Blob])[1];
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });
  it("with no length, no progress call: the bytes still save", async () => {
    const save = vi.fn();
    const parts: number[] = [];
    await downloadFile("q1", 0, { fetch: async () => res(200, "abc"), storage: null, save, onProgress: (p) => parts.push(p) });
    expect(parts).toEqual([]);
    expect(await (save.mock.calls[0] as [string, Blob])[1].text()).toBe("abc");
  });
});

describe("fileSizeText", () => {
  it("B, KB and MB", () => {
    expect(fileSizeText(0)).toBe("0 B");
    expect(fileSizeText(812)).toBe("812 B");
    expect(fileSizeText(3482)).toBe("3.4 KB");
    expect(fileSizeText(50 * 1024 * 1024)).toBe("50.0 MB");
  });
});
