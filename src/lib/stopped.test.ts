// src/lib/stopped.test.ts — the words of the stopped line and "Start again".
import { describe, expect, it } from "vitest";
import { STARTING, STOPPED_ONCE, STOPPED_TWICE, startAgain, stoppedText } from "./stopped";

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("stoppedText", () => {
  it("one stop, two stops at the start", () => {
    expect(stoppedText({ twice: false })).toBe("It stopped.");
    expect(stoppedText({ twice: true })).toBe("It stopped two times at its start.");
    expect([STOPPED_ONCE, STOPPED_TWICE, STARTING]).toEqual(["It stopped.", "It stopped two times at its start.", "Starting…"]);
  });
});

describe("startAgain", () => {
  it("POSTs the resume route; 200 and 202 (already live) are good", async () => {
    const seen: Array<[string, string | undefined]> = [];
    const f = (async (url: string, init?: RequestInit) => { seen.push([url, init?.method]); return answer(202, { ok: true }); }) as typeof globalThis.fetch;
    expect(await startAgain("lead-a", { fetch: f, storage: null })).toEqual({ ok: true });
    expect(seen).toEqual([["/api/agents/lead-a/resume", "POST"]]);
  });
  it("a refusal gives its sentence: the server's error, the pair sentence, HTTP status, no answer", async () => {
    const no = (async () => answer(409, { error: "It is not stopped." })) as typeof globalThis.fetch;
    expect(await startAgain("lead-a", { fetch: no, storage: null })).toEqual({ ok: false, why: "It is not stopped." });
    const pair = (async () => answer(403, { error: "pair-required", userAuth: "log" })) as typeof globalThis.fetch;
    const r = await startAgain("lead-a", { fetch: pair, storage: null });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.why).toContain("Starting an agent needs a paired device");
    const bare = (async () => answer(500, null)) as typeof globalThis.fetch;
    expect(await startAgain("lead-a", { fetch: bare, storage: null })).toEqual({ ok: false, why: "The console answered HTTP 500." });
    const down = (async () => { throw new Error("offline"); }) as typeof globalThis.fetch;
    expect(await startAgain("lead-a", { fetch: down, storage: null })).toEqual({ ok: false, why: "The console did not answer." });
  });
});
