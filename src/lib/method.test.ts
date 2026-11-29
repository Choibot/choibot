// src/lib/method.test.ts — the client of Settings > Build method: what it sends and how a refusal
// becomes a sentence.
import { describe, expect, it } from "vitest";
import { fetchMethodSetting, saveMethod } from "./method";

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("lib/method", () => {
  it("reads GET /api/settings/method", async () => {
    const seen: string[] = [];
    const fetch = (async (url: string) => { seen.push(url); return answer(200, { on: true, canSave: false, why: "busy" }); }) as typeof globalThis.fetch;
    expect(await fetchMethodSetting({ fetch, storage: null })).toEqual({ on: true, canSave: false, why: "busy" });
    expect(seen).toEqual(["/api/settings/method"]);
    const down = (async () => answer(500, {})) as typeof globalThis.fetch;
    await expect(fetchMethodSetting({ fetch: down, storage: null })).rejects.toThrow("HTTP 500");
  });

  it("posts { on } and gives the saved value", async () => {
    let sent: RequestInit | undefined;
    const fetch = (async (_: string, init?: RequestInit) => { sent = init; return answer(200, { ok: true, on: false }); }) as typeof globalThis.fetch;
    expect(await saveMethod(false, { fetch, storage: null })).toEqual({ ok: true, on: false });
    expect(sent?.method).toBe("POST");
    expect(JSON.parse(String(sent?.body))).toEqual({ on: false });
  });

  it("turns a refusal into a sentence", async () => {
    const pair = (async () => answer(403, { error: "pair-required", userAuth: "log" })) as typeof globalThis.fetch;
    const r = await saveMethod(true, { fetch: pair, storage: null });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/^Build method needs a paired device/);
    const busy = (async () => answer(409, { error: "Another save is under way." })) as typeof globalThis.fetch;
    expect(await saveMethod(true, { fetch: busy, storage: null })).toEqual({ ok: false, error: "Another save is under way." });
    const bare = (async () => answer(500, null)) as typeof globalThis.fetch;
    expect(await saveMethod(true, { fetch: bare, storage: null })).toEqual({ ok: false, error: "The console answered HTTP 500." });
  });
});
