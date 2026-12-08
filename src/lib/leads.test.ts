import { describe, it, expect, vi } from "vitest";
import { fetchLeads, fetchLeadsState, leadChoices, leadLooks, noTerminalLeads, removeLead, reportAge, restoreLead, type LeadRow } from "./leads";

const deps = (res: Response) => ({ fetch: vi.fn(async () => res) as unknown as typeof fetch, storage: null });

describe("leadChoices: the leads of Give to a lead", () => {
  it("each area with a lead, in the list order; the label is the area, as in the sidebar", () => {
    const rows: LeadRow[] = [
      { area: "app", repos: ["app"], leadId: "lead-app", status: "idle" },
      { area: "notes", repos: [], leadId: "lead-notes", status: "idle", role: { id: "writer", name: "Writer" } },
      { area: "spare", repos: ["spare"], leadId: null, status: null },
    ];
    expect(leadChoices(rows)).toEqual([{ area: "app", label: "app" }, { area: "notes", label: "notes" }]);
  });
  it("two leads with one role give two different rows", () => {
    const role = { id: "research", name: "Research" };
    expect(leadChoices([
      { area: "notes", repos: [], leadId: "lead-notes", role },
      { area: "docs", repos: [], leadId: "lead-docs", role },
    ])).toEqual([{ area: "notes", label: "notes" }, { area: "docs", label: "docs" }]);
  });
});

describe("fetchLeads", () => {
  it("maps 404 to []", async () => {
    expect(await fetchLeads(deps(new Response("", { status: 404 })))).toEqual([]);
  });
  it("maps 200 to rows", async () => {
    const rows = [{ area: "app-shop", repos: ["app-shop"], leadId: "lead-app-shop", status: "idle", reportAt: 5 }];
    expect(await fetchLeads(deps(new Response(JSON.stringify(rows), { status: 200 })))).toEqual(rows);
  });
  it("throws on other errors", async () => {
    await expect(fetchLeads(deps(new Response("", { status: 500 })))).rejects.toThrow("leads: 500");
  });
});

describe("fetchLeadsState", () => {
  it("flags a 404 as missing so the poll can stop", async () => {
    expect(await fetchLeadsState(deps(new Response("", { status: 404 })))).toEqual({ rows: [], missing: true });
    expect(await fetchLeadsState(deps(new Response("[]", { status: 200 })))).toEqual({ rows: [], missing: false });
  });
});

describe("noTerminalLeads", () => {
  it("not known before a read; each read says if a lead may run with no terminal: the switch header, or a row with that host", async () => {
    vi.resetModules();
    expect((await import("./leads")).noTerminalLeads()).toBeNull();
    const res = (body: string, h?: Record<string, string>) => new Response(body, { status: 200, ...(h ? { headers: h } : {}) });
    await fetchLeadsState(deps(res("[]", { "x-leads-no-terminal": "1" })));
    expect(noTerminalLeads()).toBe(true);
    await fetchLeadsState(deps(res("[]")));
    expect(noTerminalLeads()).toBe(false);
    await fetchLeadsState(deps(res(JSON.stringify([{ area: "app", repos: [], leadId: "lead-app", status: "idle", host: "headless" }]))));
    expect(noTerminalLeads()).toBe(true);
    // No leads route: no lead runs with no terminal.
    await fetchLeadsState(deps(new Response("", { status: 404 })));
    expect(noTerminalLeads()).toBe(false);
    // A failed read changes nothing.
    await fetchLeadsState(deps(res("[]", { "x-leads-no-terminal": "1" })));
    await expect(fetchLeadsState(deps(new Response("", { status: 500 })))).rejects.toThrow();
    expect(noTerminalLeads()).toBe(true);
  });
});

describe("reportAge", () => {
  it("formats the age", () => {
    expect(reportAge(null)).toBe("no report");
    expect(reportAge(0, 1000)).toBe("no report");
    expect(reportAge(1000, 31_000)).toBe("30s ago");
    expect(reportAge(1000, 301_000)).toBe("5m ago");
    expect(reportAge(1000, 7_201_000)).toBe("2h ago");
  });
});

describe("leadLooks", () => {
  it("every read of the leads notes the areas that have a lead, each with its avatar pick", async () => {
    const rows = [
      { area: "app-shop", repos: [], leadId: "lead-app-shop", status: "idle", avatar: 4 },
      { area: "console", repos: [], leadId: "lead-console", status: "running" },
      { area: "docs", repos: [], leadId: null, status: null, avatar: 2 },
      { area: "bad", repos: [], leadId: "lead-bad", status: "idle", avatar: 99 },
    ];
    await fetchLeadsState(deps(new Response(JSON.stringify(rows), { status: 200 })));
    expect([...leadLooks()]).toEqual([["app-shop", 4], ["console", 0], ["bad", 0]]);
    // The same map while nothing changed (a subscriber does not render again).
    const before = leadLooks();
    await fetchLeadsState(deps(new Response(JSON.stringify(rows), { status: 200 })));
    expect(leadLooks()).toBe(before);
    await fetchLeadsState(deps(new Response("", { status: 404 })));
    expect(leadLooks().size).toBe(0);
  });
});

describe("removeLead and restoreLead", () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  it("a 409 is a refusal with the server's line; other failures are not", async () => {
    const line = "Not now. 1 worker runs. Stop the worker first.";
    expect(await removeLead("app", deps(json(409, { error: line })))).toEqual({ ok: false, error: line, refused: true });
    expect(await removeLead("app", deps(json(500, { error: "internal error" })))).toEqual({ ok: false, error: "internal error" });
    expect(await restoreLead("app", deps(json(404, { error: "no removed lead has this name" }))))
      .toEqual({ ok: false, error: "no removed lead has this name" });
    expect(await removeLead("app", deps(json(200, { ok: true })))).toEqual({ ok: true });
  });
  it("a remove gives the workers that did not close; a body of another form gives none", async () => {
    expect(await removeLead("app", deps(json(200, { ok: true, left: ["w9", "w10"] })))).toEqual({ ok: true, left: ["w9", "w10"] });
    expect(await removeLead("app", deps(json(200, { ok: true, left: "w9" })))).toEqual({ ok: true });
    expect(await removeLead("app", deps(json(200, { ok: true, left: [] })))).toEqual({ ok: true });
    expect(await removeLead("app", deps(new Response("not json", { status: 200 })))).toEqual({ ok: true });
  });
});
