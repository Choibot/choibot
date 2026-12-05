// src/lib/leadHost.test.ts — the ⋯ items of a lead's pane for its host, the move and the log.
import { describe, expect, it } from "vitest";
import { LOG_EMPTY, LOG_READ_ERR, MOVED, MOVE_IDLE_TEXT, SET_NEXT_START, fetchAgentLog, heldReason, leadActions, moveLead, moveLine, notMoved } from "./leadHost";
import { onReadLeadsNow, readLeadsNow } from "./useLiveLead";

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("leadActions: what the ⋯ menu offers, from the row and the pane's status only", () => {
  it("an agent with no terminal: its log only (the way back to terminals is in Settings)", () => {
    expect(leadActions({ headless: true, running: false })).toEqual([{ key: "log", label: "Show its log" }]);
    expect(leadActions({ headless: true, running: true })).toEqual([{ key: "log", label: "Show its log" }]);
    expect(leadActions({ headless: true })).toEqual([{ key: "log", label: "Show its log" }]);
    // The row never offers the move to no terminal for such a lead; the page adds none.
    expect(leadActions({ headless: true, running: false, noTerminal: {} }).map((a) => a.key)).toEqual(["log"]);
    expect(MOVE_IDLE_TEXT).toBe("Possible when the lead is idle.");
  });
  it("the master and the Coordinator pass no noTerminal: in a terminal no item, with no terminal the log", () => {
    expect(leadActions({ headless: false })).toEqual([]);
    expect(leadActions({ headless: true }).map((a) => a.key)).toEqual(["log"]);
  });

  it("a lead in a terminal: the move to no terminal only as the row gives it (no rule of the page)", () => {
    expect(leadActions({ headless: false, running: false })).toEqual([]);
    expect(leadActions({ headless: false, running: false, noTerminal: {} })).toEqual([{ key: "to-headless", label: "Run with no terminal" }]);
    const why = "Leads of the second account keep their terminal for now.";
    expect(leadActions({ headless: false, running: false, noTerminal: { why } })).toEqual([{ key: "to-headless", label: "Run with no terminal", disabled: true, title: why }]);
  });
  it("heldReason: an item that cannot run gives its reason for the status line (a tap starts no move)", () => {
    const why = "Leads of the second account keep their terminal for now.";
    expect(leadActions({ headless: false, running: false, noTerminal: { why } }).map(heldReason)).toEqual([why]);
    expect(leadActions({ headless: true, running: true }).map(heldReason)).toEqual([null]);
    expect(leadActions({ headless: false, running: false, noTerminal: {} }).map(heldReason)).toEqual([null]);
  });
});

describe("moveLead and notMoved", () => {
  it("POSTs the target; moved (now, or set for the next start), else the server's reason", async () => {
    const seen: Array<[string, string | undefined]> = [];
    const ok = (async (url: string, init?: RequestInit) => { seen.push([url, init?.body as string | undefined]); return answer(200, { ok: true }); }) as typeof globalThis.fetch;
    expect(await moveLead("lead-a", "terminal", { fetch: ok, storage: null })).toEqual({ ok: true, next: false });
    expect(seen).toEqual([["/api/agents/lead-a/host", JSON.stringify({ to: "terminal" })]]);
    const next = (async () => answer(200, { ok: true, next: true })) as typeof globalThis.fetch;
    expect(await moveLead("lead-a", "terminal", { fetch: next, storage: null })).toEqual({ ok: true, next: true });
    const busy = (async () => answer(409, { error: "Possible when the lead is idle." })) as typeof globalThis.fetch;
    expect(await moveLead("lead-a", "headless", { fetch: busy, storage: null })).toEqual({ ok: false, why: "Possible when the lead is idle." });
    const bare = (async () => answer(500, null)) as typeof globalThis.fetch;
    expect(await moveLead("lead-a", "headless", { fetch: bare, storage: null })).toEqual({ ok: false, why: "The console answered HTTP 500." });
    const down = (async () => { throw new Error("offline"); }) as typeof globalThis.fetch;
    expect(await moveLead("lead-a", "headless", { fetch: down, storage: null })).toEqual({ ok: false, why: "The console did not answer." });
  });

  it("moveLine: the status line after a move: the refusal, one line for a lead that does not live, \"Moved.\" for a move now (M4)", () => {
    expect(moveLine({ ok: false, why: MOVE_IDLE_TEXT })).toEqual({ ok: false, line: notMoved(MOVE_IDLE_TEXT) });
    expect(moveLine({ ok: true, next: true })).toEqual({ ok: true, line: SET_NEXT_START });
    expect(SET_NEXT_START).toBe("Set for its next start.");
    expect(moveLine({ ok: true, next: false })).toEqual({ ok: true, line: MOVED });
    expect(MOVED).toBe("Moved.");
  });

  it("the pane shows the move's line on its status line, a set one with no error tone; each answer of a move reads the leads at once (M4)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../components/AgentPane.tsx", import.meta.url), "utf8");
    expect(src).toContain("const m = moveLine(r);");
    expect(src).toContain("show(\"move\", m.ok, m.line);");
    expect(src).toContain("show(\"move\", m.ok, m.line);\n      readLeadsNow();");
    expect(src).toContain("const setLine = flash && flash.ok && flash.what === \"move\" ? flash.why ?? null : null;");
    // Each open lead pane's reader takes the read now (useLiveLead), and a closed one no more.
    const live = readFileSync(new URL("./useLiveLead.ts", import.meta.url), "utf8");
    expect(live).toContain("const off = onReadLeadsNow(load);");
    const reads: string[] = [];
    const offA = onReadLeadsNow(() => reads.push("a"));
    const offB = onReadLeadsNow(() => reads.push("b"));
    readLeadsNow();
    offA();
    readLeadsNow();
    offB();
    readLeadsNow();
    expect(reads).toEqual(["a", "b", "b"]);
  });

  // The item "Run with no terminal" stays on for an idle lead (the row cannot follow the server's
  // 5 s / 10 s idle windows). A tap in such a window: the 409 reason, one line at the item.
  it("a move held by the server's idle rule: its reason is one line on the pane's status line, cut at its end", async () => {
    const { readFileSync } = await import("node:fs");
    const busy = (async () => answer(409, { error: MOVE_IDLE_TEXT })) as typeof globalThis.fetch;
    const m = moveLine(await moveLead("lead-a", "headless", { fetch: busy, storage: null }));
    expect(m).toEqual({ ok: false, line: "Not moved: Possible when the lead is idle." });
    expect(m?.line).not.toMatch(/[\r\n\u2028\u2029]/);
    const src = readFileSync(new URL("../components/AgentPane.tsx", import.meta.url), "utf8");
    expect(src).toContain("show(\"move\", m.ok, m.line);");
    expect(src).toContain("stopWhy ? <span className={s.state} data-tone=\"err\" data-why=\"\" title={stopWhy} role=\"status\">{stopWhy}</span>");
    expect(src).toContain(": flash.ok ? setLine : stopWhy ?? \"Not stopped\";");
    const css = readFileSync(new URL("../components/AgentPane.module.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.meta \{[^}]*white-space: nowrap;/);
    expect(css).toContain(".state[data-why] { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }");
  });

  it("the status line's text", () => {
    expect(notMoved("Possible when the lead is idle.")).toBe("Not moved: Possible when the lead is idle.");
  });
});

describe("fetchAgentLog", () => {
  it("the lines; none for no folder; the page's sentence for any other answer", async () => {
    const seen: string[] = [];
    const ok = (async (url: string) => { seen.push(url); return answer(200, { lines: ["a", "b"] }); }) as typeof globalThis.fetch;
    expect(await fetchAgentLog("lead-a", { fetch: ok, storage: null })).toEqual({ lines: ["a", "b"] });
    expect(seen).toEqual(["/api/agents/lead-a/log"]);
    const none = (async () => answer(404, { error: "not found" })) as typeof globalThis.fetch;
    expect(await fetchAgentLog("lead-a", { fetch: none, storage: null })).toEqual({ lines: [] });
    for (const f of [
      (async () => answer(500, { error: "The log could not be read." })),
      (async () => answer(200, { lines: "x" })),
      (async () => { throw new Error("offline"); }),
    ]) expect(await fetchAgentLog("lead-a", { fetch: f as typeof globalThis.fetch, storage: null })).toEqual({ error: LOG_READ_ERR });
    expect([LOG_EMPTY, LOG_READ_ERR]).toEqual(["No log lines yet.", "The log could not be read."]);
  });
});
