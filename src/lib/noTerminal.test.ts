// src/lib/noTerminal.test.ts — the client of Settings > Agents with no terminal: what it sends and
// how a refusal becomes a sentence.
import { describe, expect, it } from "vitest";
import { fetchNoTerminal, turnOffNoTerminal, turnOnNoTerminal } from "./noTerminal";

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fixed = (status: number, body: unknown) => (async () => answer(status, body)) as typeof globalThis.fetch;
const turnOn = (status: number, body: unknown) => turnOnNoTerminal({ fetch: fixed(status, body), storage: null, onUnpaired: () => {} });

describe("lib/noTerminal", () => {
  it("reads GET /api/settings/no-terminal", async () => {
    const seen: string[] = [];
    const st = { on: false, ready: true, why: null, canSave: true };
    const fetch = (async (url: string) => { seen.push(url); return answer(200, st); }) as typeof globalThis.fetch;
    expect(await fetchNoTerminal({ fetch, storage: null })).toEqual(st);
    expect(seen).toEqual(["/api/settings/no-terminal"]);
    await expect(fetchNoTerminal({ fetch: fixed(500, {}), storage: null })).rejects.toThrow("HTTP 500");
  });

  it("posts { on: true } and gives the restart and the start time of the console that took the save", async () => {
    let sent: { url: string; init?: RequestInit } | undefined;
    const fetch = (async (url: string, init?: RequestInit) => { sent = { url, init }; return answer(200, { ok: true, restarting: true, bootAt: 1234 }); }) as typeof globalThis.fetch;
    expect(await turnOnNoTerminal({ fetch, storage: null })).toEqual({ ok: true, restarting: true, bootAt: 1234 });
    expect(sent?.url).toBe("/api/settings/no-terminal");
    expect(sent?.init?.method).toBe("POST");
    expect(JSON.parse(String(sent?.init?.body))).toEqual({ on: true });
    expect(await turnOn(200, { ok: true, restarting: false })).toEqual({ ok: true, restarting: false, bootAt: null });
    expect(await turnOn(200, { ok: true, restarting: true, bootAt: "1234" })).toEqual({ ok: true, restarting: true, bootAt: null });
  });

  it("posts { on: false } for Use terminals, and passes waits on", async () => {
    let body = "";
    const fetch = (async (_u: string, init?: RequestInit) => { body = String(init?.body); return answer(200, { ok: true, restarting: true, bootAt: 5, waits: true }); }) as typeof globalThis.fetch;
    expect(await turnOffNoTerminal({ fetch, storage: null })).toEqual({ ok: true, restarting: true, bootAt: 5, waits: true });
    expect(JSON.parse(body)).toEqual({ on: false });
  });

  it("turns a refusal into a sentence, never a code word", async () => {
    const pair = await turnOn(403, { error: "pair-required", userAuth: "log" });
    expect(!pair.ok && pair.error).toMatch(/^Turning this on needs a paired device/);
    const needsChief = "Actions need a paired device: turn on the chief (CHIEF_ENABLED=1) first";
    expect(await turnOn(403, { error: "needs-chief", text: needsChief })).toEqual({ ok: false, error: needsChief });
    const busy = "Another save is running. Try again in a moment.";
    expect(await turnOn(409, { error: busy })).toEqual({ ok: false, error: busy });
    const noGate = "Saving needs a paired device: the chief of staff is off";
    expect(await turnOn(409, { error: noGate })).toEqual({ ok: false, error: noGate });
    const notWritten = "Not saved: the settings file of your server could not be written.";
    expect(await turnOn(500, { error: notWritten })).toEqual({ ok: false, error: notWritten });
    // Code words and no body: the HTTP status only.
    expect(await turnOn(404, { error: "not found" })).toEqual({ ok: false, error: "The console answered HTTP 404." });
    expect(await turnOn(401, { error: "pair-required" })).toEqual({ ok: false, error: "The console answered HTTP 401." });
    expect(await turnOn(403, { error: "needs-chief" })).toEqual({ ok: false, error: "The console answered HTTP 403." });
    expect(await turnOn(500, null)).toEqual({ ok: false, error: "The console answered HTTP 500." });
    const down = (async () => { throw new TypeError("fetch failed"); }) as typeof globalThis.fetch;
    expect(await turnOnNoTerminal({ fetch: down, storage: null })).toEqual({ ok: false, error: "The console did not answer." });
  });
});
