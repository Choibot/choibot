import { describe, it, expect } from "vitest";
import { runWork, type WorkDeps } from "./work.js";

type Call = { method: string; path: string; body: any; headers: Record<string, string> };

function world(routes: Record<string, (body: any) => { status?: number; body?: unknown }>, o: Partial<WorkDeps> = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const h = routes[`${method} ${u.pathname}`];
    const r = h ? h(body) : { status: 404, body: { error: "not found" } };
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  const deps: Partial<WorkDeps> = {
    fetch: f, readStdin: async () => "", stdinIsTTY: false, stderrIsTTY: true,
    out: (s) => out.push(s), err: (s) => err.push(s),
    env: { HOME: "/nonexistent/work-test-home", PORT: "4321", CHOIBOT_AGENT_ID: "lead-console", CHOIBOT_AGENT_PASS: "p1", CHOIBOT_USER_TOKEN: "ut" },
    flags: {}, readFile: () => null,
    ...o,
  };
  return { calls, out, err, deps };
}
const item = { id: "w7", title: "t" };
const view = {
  area: "console", count: 1, waits: [], sort: [], next: [], done: [], notWork: [],
  work: [{ id: "w2", title: "Build it", origin: "lead", group: "work", order: 1, line: "SECRET ticket title", facts: "PR #5", lateDays: 0, links: { tickets: [], agents: [], prs: [] }, openWorkers: 0 }],
};

describe("choibot work", () => {
  it("list prints the text of the lead's own list", async () => {
    const w = world({ "GET /api/lead-work": () => ({ body: { text: "Your work list" } }) });
    expect(await runWork("list", [], w.deps)).toBe(0);
    expect(w.out).toEqual(["Your work list"]);
    expect(w.calls[0]!.headers["x-choibot-agent"]).toBe("lead-console");
  });
  it("list --area prints the text of the view, --json prints the view", async () => {
    const r = { "GET /api/work/console": () => ({ body: view }) };
    const a = world(r, { flags: { area: "console" } });
    expect(await runWork("list", [], a.deps)).toBe(0);
    expect(a.out[0]).toContain("- w2 Build it · PR #5");
    expect(a.out[0]).not.toContain("SECRET");
    const b = world(r, { flags: { area: "console", json: true } });
    await runWork("list", [], b.deps);
    expect(JSON.parse(b.out.join(""))).toEqual(view);
  });
  it("--json without --area and a bare --area are errors", async () => {
    const a = world({}, { flags: { json: true } });
    expect(await runWork("list", [], a.deps)).toBe(1);
    expect(a.err).toEqual(["--json needs --area <area>"]);
    const b = world({}, { flags: { area: true } });
    expect(await runWork("list", [], b.deps)).toBe(1);
    expect(a.calls.length + b.calls.length).toBe(0);
  });
  it("add sends the stdin JSON and prints only the id", async () => {
    const w = world({ "POST /api/lead-work/items": () => ({ body: { item } }) }, { readStdin: async () => '{"title":"t","from":"q1a2b3c4d"}' });
    expect(await runWork("add", [], w.deps)).toBe(0);
    expect(w.calls[0]!.body).toEqual({ title: "t", from: "q1a2b3c4d" });
    expect(w.out).toEqual(["w7"]);
  });
  it("set sends the stdin JSON to the item", async () => {
    const w = world({ "POST /api/lead-work/items/w4": () => ({ body: { item: { id: "w4" } } }) }, { readStdin: async () => '{"note":"n"}' });
    expect(await runWork("set", ["w4"], w.deps)).toBe(0);
    expect(w.calls[0]!.body).toEqual({ note: "n" });
    expect(w.out).toEqual(["w4"]);
    expect(await runWork("set", [], world({}).deps)).toBe(1);
  });
  it("add and set pass kind and goal as they are; null clears", async () => {
    const w = world({
      "POST /api/lead-work/items": () => ({ body: { item } }),
      "POST /api/lead-work/items/w4": () => ({ body: { item: { id: "w4" } } }),
    }, { readStdin: async () => '{"title":"t","kind":"bug","goal":"g2"}' });
    expect(await runWork("add", [], w.deps)).toBe(0);
    expect(w.calls[0]!.body).toEqual({ title: "t", kind: "bug", goal: "g2" });
    const s = world({ "POST /api/lead-work/items/w4": () => ({ body: { item: { id: "w4" } } }) }, { readStdin: async () => '{"kind":null,"goal":null}' });
    expect(await runWork("set", ["w4"], s.deps)).toBe(0);
    expect(s.calls[0]!.body).toEqual({ kind: null, goal: null });
  });
  it("a refused label prints the server's line on stderr with exit 1", async () => {
    const line = 'goal must be one of: g1 "Sign-up in one minute", g3 "Fewer bugs"';
    const w = world({ "POST /api/lead-work/items/w4": () => ({ status: 400, body: { error: line } }) }, { readStdin: async () => '{"goal":"g9"}' });
    expect(await runWork("set", ["w4"], w.deps)).toBe(1);
    expect(w.err).toEqual([line]);
    expect(w.out).toEqual([]);
  });
  it("goals prints one goal per line, or a plain line with none", async () => {
    const goals = [{ id: "g1", name: "Sign-up in one minute", madeAt: 1 }, { id: "g3", name: "Fewer bugs", madeAt: 2 }];
    const w = world({ "GET /api/lead-work/goals": () => ({ body: { goals } }) });
    expect(await runWork("goals", [], w.deps)).toBe(0);
    expect(w.out).toEqual(["g1  Sign-up in one minute\ng3  Fewer bugs"]);
    expect(w.calls[0]!.headers["x-choibot-agent"]).toBe("lead-console");
    const n = world({ "GET /api/lead-work/goals": () => ({ body: { goals: [] } }) });
    expect(await runWork("goals", [], n.deps)).toBe(0);
    expect(n.out).toEqual(["There is no goal yet: only the user makes one."]);
  });
  it("kinds prints the built-in kinds, then one added kind per line; kinds add sends the name and prints the id", async () => {
    const kinds = [{ id: "k1", name: "Sales", color: 1, madeAt: 1 }, { id: "k4", name: "Two\nlines", color: 2, madeAt: 2 }];
    const builtIn = ["feature", "bug", "infra", "chore", "marketing", "research", "design", "admin"];
    const w = world({ "GET /api/lead-work/kinds": () => ({ body: { builtIn, kinds } }) });
    expect(await runWork("kinds", [], w.deps)).toBe(0);
    expect(w.out).toEqual(["built in: feature, bug, infra, chore, marketing, research, design, admin\nk1  Sales\nk4  Two lines"]);
    expect(w.calls[0]!.headers["x-choibot-agent"]).toBe("lead-console");
    const n = world({ "GET /api/lead-work/kinds": () => ({ body: { builtIn, kinds: [] } }) });
    expect(await runWork("kinds", [], n.deps)).toBe(0);
    expect(n.out[0]).toMatch(/\nno added kind yet$/);
    const a = world({ "POST /api/lead-work/kinds": () => ({ body: { kind: { id: "k5", name: "Sales", color: 1, madeAt: 3 } } }) }, { readStdin: async () => '{"name":"Sales"}' });
    expect(await runWork("kinds", ["add"], a.deps)).toBe(0);
    expect(a.calls[0]!.body).toEqual({ name: "Sales" });
    expect(a.out).toEqual(["k5"]);
    const r = world({ "POST /api/lead-work/kinds": () => ({ status: 400, body: { error: "there is a kind with this name" } }) }, { readStdin: async () => '{"name":"Bug"}' });
    expect(await runWork("kinds", ["add"], r.deps)).toBe(1);
    expect(r.err).toEqual(["there is a kind with this name"]);
    const u = world({});
    expect(await runWork("kinds", ["remove"], u.deps)).toBe(1);
    expect(u.err[0]).toMatch(/^usage: \S+ work kinds \[add\]$/);
    expect(u.calls).toEqual([]);
  });
  it("the help names goals, kind and goal", async () => {
    const h = world({});
    expect(await runWork("help", [], h.deps)).toBe(2);
    expect(h.out[0]).toContain("goals  ");
    expect(h.out[0]).toContain('"kind"?, "goal"?');
    expect(h.out[0]).toContain("kind: feature, bug, infra, chore, marketing, research, design or admin, or an added kind (its id or its name).");
    expect(h.out[0]).toContain("kinds add  ");
  });
  it("link needs an id and a ref", async () => {
    const w = world({ "POST /api/lead-work/items/w4/link": () => ({ body: { item } }) });
    expect(await runWork("link", ["w4"], w.deps)).toBe(1);
    expect(w.err[0]).toMatch(/^usage: \S+ work link <id> <ref>$/);
    expect(w.calls).toEqual([]);
    expect(await runWork("link", ["w4", "q1a2b3c4d"], w.deps)).toBe(0);
    expect(w.calls[0]!.body).toEqual({ ref: "q1a2b3c4d" });
  });
  it("done takes an optional line", async () => {
    const w = world({ "POST /api/lead-work/items/w4/done": () => ({ body: { item } }) });
    expect(await runWork("done", ["w4"], w.deps)).toBe(0);
    expect(w.calls[0]!.body).toEqual({});
    await runWork("done", ["w4", "merged", "and shipped"], w.deps);
    expect(w.calls[1]!.body).toEqual({ line: "merged and shipped" });
  });
  it("drop with no line is an error and sends nothing", async () => {
    const w = world({ "POST /api/lead-work/items/w4/drop": () => ({ body: { item } }) });
    expect(await runWork("drop", ["w4"], w.deps)).toBe(1);
    expect(w.err).toEqual(["a drop needs a line"]);
    expect(w.calls).toEqual([]);
    expect(await runWork("drop", ["w4", "not needed"], w.deps)).toBe(0);
    expect(w.calls[0]!.body).toEqual({ line: "not needed" });
  });
  it("dismiss needs a ticket and a line", async () => {
    const w = world({ "POST /api/lead-work/dismiss/q1a2b3c4d": () => ({ body: { ok: true } }) });
    expect(await runWork("dismiss", ["q1a2b3c4d"], w.deps)).toBe(1);
    expect(w.err).toEqual(["a dismiss needs a line"]);
    expect(await runWork("dismiss", ["q1a2b3c4d", "no work in it"], w.deps)).toBe(0);
    expect(w.calls[0]!.body).toEqual({ line: "no work in it" });
  });
  it("never sends the user token and never calls a user route", async () => {
    const w = world({ "POST /api/lead-work/items": () => ({ body: { item } }), "GET /api/lead-work": () => ({ body: { text: "x" } }) }, { readStdin: async () => '{"title":"t"}' });
    await runWork("add", [], w.deps);
    await runWork("list", [], w.deps);
    for (const c of w.calls) expect(Object.keys(c.headers)).not.toContain("x-choibot-user");
  });
  it("a route error goes to stderr with exit 1; an unknown sub prints the help", async () => {
    const w = world({ "POST /api/lead-work/items/w9/drop": () => ({ status: 400, body: { error: "no item w9" } }) });
    expect(await runWork("drop", ["w9", "x"], w.deps)).toBe(1);
    expect(w.err).toEqual(["no item w9"]);
    const h = world({});
    expect(await runWork(undefined, [], h.deps)).toBe(2);
    expect(h.out[0]).toContain("work");
  });
});
