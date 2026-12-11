import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { runService, type ServiceDeps } from "./service.js";
import { runRemind } from "./remind.js";

type Call = { method: string; path: string; rawUrl: string; body: any };
type Route = (body: any) => { status?: number; body?: unknown };

function world(routes: Record<string, Route>, o: Partial<ServiceDeps> = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, rawUrl: String(url), body });
    const h = routes[`${method} ${u.pathname}`];
    const r = h ? h(body) : { status: 404, body: { error: "no route" } };
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  const deps: Partial<ServiceDeps> = {
    fetch: f, readStdin: async () => "", stdinIsTTY: false, stderrIsTTY: false,
    out: (s) => out.push(s), err: (s) => err.push(s),
    env: { HOME: "/nonexistent/service-test-home", PORT: "4321", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: "p1" },
    flags: {}, readFile: () => null,
    ...o,
  };
  return { calls, out, err, deps };
}

const PROPOSAL = { "POST /api/svc/proposals": () => ({ body: { id: "p1", ticketId: "t1" } }) };

describe("choibot service add / update", () => {
  it("sends the proposal with argv after --, flags of the program untouched, --dir absolute", async () => {
    const w = world(PROPOSAL);
    const code = await runService(["add", "web", "--dir", "site", "--about", "a small site", "--memory", "128"], ["node", "server.js", "--port", "8080"], w.deps);
    expect(code).toBe(0);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0].body).toEqual({
      name: "web", dir: resolve(process.cwd(), "site"), about: "a small site",
      argv: ["node", "server.js", "--port", "8080"], settings: {}, memoryMb: 128, update: false,
    });
    expect(JSON.parse(w.out.join(""))).toEqual({ id: "p1", ticketId: "t1" });
  });
  it("update sends update:true", async () => {
    const w = world(PROPOSAL);
    expect(await runService(["update", "web", "--dir", "/srv/x", "--about", "a"], ["run"], w.deps)).toBe(0);
    expect(w.calls[0].body.update).toBe(true);
    expect(w.calls[0].body.dir).toBe("/srv/x");
    expect("memoryMb" in w.calls[0].body).toBe(false);
  });
  it("keeps two --setting flags, splits at the first =", async () => {
    const w = world(PROPOSAL);
    await runService(["add", "web", "--dir", "/d", "--about", "a", "--setting", "A=1", "--setting", "URL=http://h/?q=1&r=2"], ["run"], w.deps);
    expect(w.calls[0].body.settings).toEqual({ A: "1", URL: "http://h/?q=1&r=2" });
  });
  it("sends every setting key as written, so the server can refuse it", async () => {
    const w = world(PROPOSAL);
    await runService(["add", "web", "--dir", "/d", "--about", "a", "--setting", "__proto__=x"], ["run"], w.deps);
    expect(Object.entries(w.calls[0].body.settings)).toEqual([["__proto__", "x"]]);
    expect(await runService(["add", "web", "--dir", "/d", "--about", "a", "--setting", "__proto__=x", "--setting", "__proto__=y"], ["run"], w.deps)).toBe(1);
    expect(w.calls).toHaveLength(1);
  });
  it("a --setting after -- belongs to the program", async () => {
    const w = world(PROPOSAL);
    await runService(["add", "web", "--dir", "/d", "--about", "a"], ["run", "--setting", "A=1"], w.deps);
    expect(w.calls[0].body.argv).toEqual(["run", "--setting", "A=1"]);
    expect(w.calls[0].body.settings).toEqual({});
  });
  it.each(["--help", "-h"])("%s prints the help and sends nothing", async (word) => {
    const w = world(PROPOSAL);
    expect(await runService([word], [], w.deps)).toBe(0);
    expect(w.out.join("\n")).toContain("service add <name>");
    expect(w.calls).toHaveLength(0);
  });
  it("accepts an empty value after =", async () => {
    const w = world(PROPOSAL);
    await runService(["add", "web", "--dir", "/d", "--about", "a", "--setting", "A="], ["run"], w.deps);
    expect(w.calls[0].body.settings).toEqual({ A: "" });
  });
  it("keeps a second -- and flag-like words in the tail", async () => {
    const w = world(PROPOSAL);
    await runService(["add", "web", "--dir", "/d", "--about", "a"], ["run", "--", "--dir", "x", "--about"], w.deps);
    expect(w.calls[0].body.argv).toEqual(["run", "--", "--dir", "x", "--about"]);
  });
  it.each([
    ["empty tail", ["add", "web", "--dir", "/d", "--about", "a"], [], "after --"],
    ["no dir", ["add", "web", "--about", "a"], ["r"], "--dir"],
    ["no about", ["add", "web", "--dir", "/d"], ["r"], "--about"],
    ["no name", ["add", "--dir", "/d", "--about", "a"], ["r"], "usage"],
    ["setting without =", ["add", "web", "--dir", "/d", "--about", "a", "--setting", "A"], ["r"], "K=V"],
    ["same key twice", ["add", "web", "--dir", "/d", "--about", "a", "--setting", "A=1", "--setting", "A=2"], ["r"], "twice"],
    ["memory zero", ["add", "web", "--dir", "/d", "--about", "a", "--memory", "0"], ["r"], "--memory"],
    ["memory text", ["add", "web", "--dir", "/d", "--about", "a", "--memory", "1.5"], ["r"], "--memory"],
    ["memory negative", ["add", "web", "--dir", "/d", "--about", "a", "--memory", "-5"], ["r"], "--memory"],
    ["unknown flag", ["add", "web", "--dir", "/d", "--about", "a", "--force"], ["r"], "unknown flag"],
    ["flag without value", ["add", "web", "--dir"], ["r"], "needs a value"],
    ["extra word", ["add", "web", "more", "--dir", "/d", "--about", "a"], ["r"], "usage"],
  ])("refuses %s with no request", async (_n, raw, tail, why) => {
    const w = world(PROPOSAL);
    expect(await runService(raw, tail, w.deps)).toBe(1);
    expect(w.calls).toEqual([]);
    expect(w.err).toHaveLength(1);
    expect(w.err[0]).toContain(why);
  });
  it("prints a 4xx answer as one line and exits 1", async () => {
    const w = world({ "POST /api/svc/proposals": () => ({ status: 409, body: { error: "too-many-open" } }) });
    expect(await runService(["add", "web", "--dir", "/d", "--about", "a"], ["r"], w.deps)).toBe(1);
    expect(w.err).toEqual(["too-many-open"]);
    expect(w.out).toEqual([]);
  });
  it("gives the same message as remind when the address is missing", async () => {
    const env = { HOME: "/nonexistent/service-test-home", CHIEF_TEST: "1", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: "p1" };
    const a = world(PROPOSAL, { env });
    const b = world({}, { env, flags: { in: "1h", text: "t" } });
    expect(await runService(["add", "web", "--dir", "/d", "--about", "a"], ["r"], a.deps)).toBe(1);
    expect(await runRemind("add", [], b.deps)).toBe(1);
    expect(a.calls).toEqual([]);
    expect(a.err).toEqual(b.err);
    expect(a.err[0]).toContain("requires PORT");
  });
  it("gives the same message as remind when the identity is refused", async () => {
    const env = { HOME: "/nonexistent/service-test-home", PORT: "4321" };
    const refuse = { status: 401, body: { error: "needs an identity" } };
    const a = world({ "POST /api/svc/proposals": () => refuse }, { env });
    const b = world({ "POST /api/reminders": () => refuse }, { env, flags: { in: "1h", text: "t" } });
    expect(await runService(["add", "web", "--dir", "/d", "--about", "a"], ["r"], a.deps)).toBe(1);
    expect(await runRemind("add", [], b.deps)).toBe(1);
    expect(a.err).toEqual(b.err);
  });
});

describe("choibot service read verbs", () => {
  it("status prints the view as JSON", async () => {
    const w = world({ "GET /api/svc/services/web": () => ({ body: { name: "web", state: "running" } }) });
    expect(await runService(["status", "web"], [], w.deps)).toBe(0);
    expect(w.out.join("")).toBe(JSON.stringify({ name: "web", state: "running" }, null, 2));
  });
  it("list prints the answer as JSON", async () => {
    const w = world({ "GET /api/svc/services": () => ({ body: { services: [{ name: "web" }] } }) });
    expect(await runService(["list"], [], w.deps)).toBe(0);
    expect(JSON.parse(w.out.join(""))).toEqual({ services: [{ name: "web" }] });
  });
  it("logs prints the lines, one per line", async () => {
    const w = world({ "GET /api/svc/services/web/logs": () => ({ body: { lines: ["one", "two"] } }) });
    expect(await runService(["logs", "web"], [], w.deps)).toBe(0);
    expect(w.out).toEqual(["one", "two"]);
  });
  it("logs with no lines prints nothing", async () => {
    const w = world({ "GET /api/svc/services/web/logs": () => ({ body: { lines: [] } }) });
    expect(await runService(["logs", "web"], [], w.deps)).toBe(0);
    expect(w.out).toEqual([]);
  });
  it("encodes an odd name so it cannot change the path", async () => {
    const w = world({});
    await runService(["status", "a/../b?x=1#y"], [], w.deps);
    expect(w.calls[0].rawUrl).toContain("/api/svc/services/" + encodeURIComponent("a/../b?x=1#y"));
    expect(w.calls[0].path.split("/").length).toBe(5);
    await runService(["logs", "../x"], [], w.deps);
    expect(w.calls[1].rawUrl).toContain("/api/svc/services/" + encodeURIComponent("../x") + "/logs");
  });
  it("a 4xx answer on status is one stderr line", async () => {
    const w = world({ "GET /api/svc/services/web": () => ({ status: 404, body: { error: "no such service" } }) });
    expect(await runService(["status", "web"], [], w.deps)).toBe(1);
    expect(w.err).toEqual(["no such service"]);
  });
  it.each([["status"], ["logs"]])("%s needs a name", async (verb) => {
    const w = world({});
    expect(await runService([verb], [], w.deps)).toBe(1);
    expect(w.calls).toEqual([]);
    expect(w.err[0]).toContain("usage");
  });
});

describe("choibot service restart (D2)", () => {
  const R = "POST /api/svc/services/web/agent-restart";
  it("asks the console's agent route and prints one line", async () => {
    const w = world({ [R]: () => ({ body: { ok: true } }) });
    expect(await runService(["restart", "web"], [], w.deps)).toBe(0);
    expect(w.calls.map((c) => `${c.method} ${c.path}`)).toEqual([R]);
    expect(w.out).toEqual(["restarted web"]);
  });
  it("a refusal of the console is one stderr line and exit 1", async () => {
    for (const [status, error] of [[409, "the service does not run; only the person starts it, on the Server page"], [429, "an agent restarts a service at most once in 10 minutes"]] as const) {
      const w = world({ [R]: () => ({ status, body: { error } }) });
      expect(await runService(["restart", "web"], [], w.deps)).toBe(1);
      expect([w.out, w.err]).toEqual([[], [error]]);
    }
  });
  it("needs one name, and encodes it", async () => {
    for (const raw of [["restart"], ["restart", "a", "b"], ["restart", "--all"]]) {
      const w = world({});
      expect(await runService(raw, [], w.deps)).toBe(1);
      expect(w.calls).toEqual([]);
      expect(w.err[0]).toContain("usage");
    }
    const w = world({});
    await runService(["restart", "../x"], [], w.deps);
    expect(w.calls[0].rawUrl).toContain("/api/svc/services/" + encodeURIComponent("../x") + "/agent-restart");
  });
});

describe("choibot service refused verbs (R1)", () => {
  it.each(["start", "stop", "remove", "start-again", "not-now", "delete", "anything"])("%s is an unknown verb", async (verb) => {
    const w = world({});
    expect(await runService([verb, "web"], [], w.deps)).toBe(1);
    expect(w.calls).toEqual([]);
    expect(w.err).toEqual([`unknown verb: ${verb}`]);
  });
  it("no verb prints the help", async () => {
    const w = world({});
    expect(await runService([], [], w.deps)).toBe(2);
    expect(w.out.join("")).toContain("service add");
    expect(w.calls).toEqual([]);
  });
});
