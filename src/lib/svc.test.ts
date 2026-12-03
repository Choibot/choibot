// src/lib/svc.test.ts — the requests of the services, the words of a refusal, and one press at a time.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SvcView } from "../../server/svc/manager";
import { createPress, fetchServiceLogs, fetchServices, inOrder, isDown, notNow, pressService, startProposal } from "./svc";

type Call = { url: string; method: string; body: unknown };
function server(answer: (c: Call) => [number, unknown]): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const c = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined };
    calls.push(c);
    const [status, body] = answer(c);
    return new Response(body === undefined ? "no json" : JSON.stringify(body), { status });
  });
  return calls;
}
afterEach(() => { vi.unstubAllGlobals(); });

describe("isDown", () => {
  it("is true for a service of the list that does not run", () => {
    const list = (state: SvcView["state"]) => ({
      services: [{ name: "web", state, restarts: 0, memoryMb: 1, argv: [], dataDir: "/d" }], proposals: [], needsUpdate: false, basic: false,
    });
    expect((["running", "starting", "stopped", "failed", "still-running"] as const).map((s) => isDown(list(s), "web"))).toEqual([false, false, true, true, true]);
    expect(isDown(list("stopped"), "feed")).toBe(false);
    expect(isDown(list("stopped"), undefined)).toBe(false);
  });
});

describe("the requests", () => {
  it("an id and a name are one part of the path", async () => {
    const calls = server(() => [200, { ok: true }]);
    await startProposal("a/b", "f".repeat(64));
    await notNow("a?b");
    await pressService("a#b", "start-again");
    await fetchServiceLogs("../x");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/svc/proposals/a%2Fb/start", "POST /api/svc/proposals/a%3Fb/not-now",
      "POST /api/svc/services/a%23b/start-again", "GET /api/svc/services/..%2Fx/logs",
    ]);
    expect(calls[0].body).toEqual({ sha256: "f".repeat(64) });
  });

  it("a read that fails or has another shape is null", async () => {
    server(() => [500, { error: "x" }]);
    expect(await fetchServices()).toBeNull();
    expect(await fetchServiceLogs("web")).toBeNull();
    server(() => [200, { services: "x" }]);
    expect(await fetchServices()).toBeNull();
    expect(await fetchServiceLogs("web")).toBeNull();
    vi.stubGlobal("fetch", async () => { throw new Error("down"); });
    expect(await fetchServices()).toBeNull();
    expect(await fetchServiceLogs("web")).toBeNull();
  });
});

describe("the words of a refusal", () => {
  const said = async (status: number, body: unknown) => {
    server(() => [status, body]);
    const r = await pressService("web", "stop");
    return r.ok ? "ok" : r.error;
  };
  it("one line for each code, the server's line for the rest", async () => {
    expect(await said(409, { error: "CHANGED" })).toBe("The files changed. Look at the ticket again.");
    expect(await said(409, { error: "NEEDS_UPDATE" })).toBe("Needs an update: the helper of your server is too old.");
    expect(await said(409, { error: "FULL" })).toBe("You have 5 services. Remove one first.");
    expect(await said(409, { error: "STATE" })).toBe("It changed a moment ago. Look at it again.");
    expect(await said(409, { error: "STILL_RUNS" })).toBe("Some of its processes still run. Stop it first.");
    expect(await said(409, { error: "NO_FILES" })).toBe("Its files are gone. Remove it.");
    expect(await said(404, { error: "no such service" })).toBe("no such service");
    expect(await said(409, { error: "constructor" })).toBe("constructor");
    expect(await said(502, undefined)).toBe("HTTP 502");
  });
  it("a device that is not paired reads how to pair it", async () => {
    expect(await said(403, { error: "pair-required", userAuth: "log" })).toContain("needs a paired device");
  });
  it("Remove gives the folder that stays", async () => {
    server(() => [200, { dataDir: "/data/web" }]);
    expect(await pressService("web", "remove")).toEqual({ ok: true, dataDir: "/data/web" });
  });
});

describe("createPress", () => {
  it("one press at a time; a done press holds the buttons, a refused one gives them back", async () => {
    const press = createPress();
    let runs = 0;
    const run = (ok: boolean) => async () => { runs += 1; return ok ? { ok: true as const } : { ok: false as const, error: "no" }; };
    const first = press.go("start", run(false));
    await press.go("start", run(true));
    expect(runs).toBe(1);
    await first;
    expect(press.view()).toEqual({ busy: null, error: "no" });
    await press.go("start", run(true));
    expect(press.view()).toEqual({ busy: "start", error: null });
    await press.go("not-now", run(true));
    expect(runs).toBe(2);
  });
});

describe("inOrder", () => {
  it("drops the late answer of an older read", async () => {
    const take = inOrder();
    let late: (v: string) => void = () => {};
    const old = take(new Promise<string>((res) => { late = res; }));
    expect(await take(Promise.resolve("new"))).toBe("new");
    late("old");
    expect(await old).toBeNull();
    expect(await take(Promise.resolve(null))).toBeNull();
    expect(await take(Promise.resolve("next"))).toBe("next");
  });
});
