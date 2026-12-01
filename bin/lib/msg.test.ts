import { describe, it, expect } from "vitest";
import { runMsg, type MsgDeps } from "./msg.js";
import { DAY_BYTES, DAY_MESSAGES, OPEN_PER_RECEIVER, PER_MINUTE } from "../../server/chief/messages/api.js";

type Call = { method: string; path: string; search: string; body: any; headers: Record<string, string> };
type Route = (body: any) => { status?: number; body?: unknown; raw?: string };

function world(routes: Record<string, Route>, o: Partial<MsgDeps> = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, search: u.search, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const h = routes[`${method} ${u.pathname}`];
    const r = h ? h(body) : { status: 404, raw: "<!DOCTYPE html><title>404</title>" };
    return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  const deps: Partial<MsgDeps> = {
    fetch: f, readStdin: async () => "", stdinIsTTY: false, stderrIsTTY: false,
    out: (s) => out.push(s), err: (s) => err.push(s),
    env: { HOME: "/nonexistent/msg-test-home", PORT: "4321", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: "p1" },
    flags: {}, readFile: () => null,
    ...o,
  };
  return { calls, out, err, deps };
}

describe("choibot msg send", () => {
  it("sends --to and --text with the agent headers and prints the answer", async () => {
    const w = world({ "POST /api/messages": () => ({ body: { id: "m_1", state: "stored", note: "kept" } }) }, { flags: { to: "w1", text: "hello" } });
    expect(await runMsg("send", [], w.deps)).toBe(0);
    expect(w.calls[0].body).toEqual({ to: "w1", text: "hello" });
    expect(w.calls[0].headers["x-choibot-agent"]).toBe("a1");
    expect(JSON.parse(w.out.join(""))).toEqual({ id: "m_1", state: "stored", note: "kept" });
  });
  it("reads the text from stdin without trimming it", async () => {
    const w = world({ "POST /api/messages": () => ({ status: 202, body: { id: "m_2", state: "waiting", reason: "asleep", note: "n" } }) },
      { flags: { to: "lead" }, readStdin: async () => "line one\n" });
    expect(await runMsg("send", [], w.deps)).toBe(0);
    expect(w.calls[0].body).toEqual({ to: "lead", text: "line one\n" });
    expect(JSON.parse(w.out.join(""))).toEqual({ id: "m_2", state: "waiting", reason: "asleep", note: "n" });
  });
  it.each([
    ["no --to", { text: "t" }, false, ""],
    ["no text on a TTY", { to: "w1" }, true, ""],
    ["empty stdin", { to: "w1" }, false, ""],
  ])("refuses %s with no request", async (_n, flags, tty, stdin) => {
    const w = world({}, { flags: { ...flags }, stdinIsTTY: tty, readStdin: async () => stdin });
    expect(await runMsg("send", [], w.deps)).toBe(1);
    expect(w.calls).toEqual([]);
    expect(w.err.join("")).toContain("give --to and a text");
  });
  it("prints the console's refusal on stderr", async () => {
    const w = world({ "POST /api/messages": () => ({ status: 403, body: { error: "you may not write to that agent" } }) }, { flags: { to: "w9", text: "t" } });
    expect(await runMsg("send", [], w.deps)).toBe(1);
    expect(w.err).toEqual(["you may not write to that agent"]);
  });
  it("says messages are off when the routes are absent", async () => {
    const w = world({}, { flags: { to: "w1", text: "t" } });
    expect(await runMsg("send", [], w.deps)).toBe(1);
    expect(w.err.join("")).toMatch(/messages are off/);
  });
});

describe("choibot msg peers", () => {
  it("prints the array", async () => {
    const peers = [{ id: "w1", title: "t", kind: "worker", runtime: "tmux", state: "idle" }];
    const w = world({ "GET /api/messages/peers": () => ({ body: peers }) });
    expect(await runMsg("peers", [], w.deps)).toBe(0);
    expect(JSON.parse(w.out.join(""))).toEqual(peers);
  });
});

describe("choibot msg log", () => {
  const M = { id: "m_1", at: Date.parse("2026-11-30T10:00:00Z"), from: "a1", to: "w1", state: "read", stateAt: 5, text: "hi" };
  it("maps --with and --n to the query and prints ISO dates, no stateAt", async () => {
    const w = world({ "GET /api/messages": () => ({ body: [M, { ...M, id: "m_2", state: "waiting", reason: "asleep" }] }) }, { flags: { with: "w1", n: "5" } });
    expect(await runMsg("log", [], w.deps)).toBe(0);
    const q = new URLSearchParams(w.calls[0].search);
    expect(q.get("with")).toBe("w1");
    expect(q.get("limit")).toBe("5");
    expect(JSON.parse(w.out.join(""))).toEqual([
      { id: "m_1", at: "2026-11-30T10:00:00.000Z", from: "a1", to: "w1", state: "read", text: "hi" },
      { id: "m_2", at: "2026-11-30T10:00:00.000Z", from: "a1", to: "w1", state: "waiting", text: "hi", reason: "asleep" },
    ]);
  });
  it("sends an empty query when no flags are given", async () => {
    const w = world({ "GET /api/messages": () => ({ body: [] }) });
    expect(await runMsg("log", [], w.deps)).toBe(0);
    expect(w.calls[0].search).toBe("");
    expect(w.calls[0].path).toBe("/api/messages");
  });
});

describe("choibot msg help", () => {
  it.each([undefined, "nope"])("prints help for sub %s", async (sub) => {
    const w = world({});
    expect(await runMsg(sub, [], w.deps)).toBe(2);
    expect(w.out.join("")).toContain("--to <who>");
    expect(w.out.join("")).toContain("at most 30 000 characters; each line counts 2 more (its indent)");
    expect(w.calls).toEqual([]);
  });
  it("names how a sender sees a message's state, and the limits of the API", async () => {
    const w = world({});
    await runMsg(undefined, [], w.deps);
    const help = w.out.join("").replace(/\s+/g, " ");
    expect(help).toContain("each with its state: stored, delivering, delivered, waiting, expired or failed.");
    expect(help).toContain("the console sends no notice when a state changes: read it here");
    expect(help).toContain(`${PER_MINUTE} messages a minute, ${DAY_MESSAGES} messages and ${DAY_BYTES / 1_000_000} MB in 24 h, ${OPEN_PER_RECEIVER} open messages to one receiver`);
  });
});
