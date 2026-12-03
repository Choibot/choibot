// src/components/server/Services.test.ts — the Services part of the Server page: the words of each
// state, the buttons that fit it, and what each button asks of the server. The runner has no DOM: the
// view is drawn to a string, and a press calls the onClick of the button with that text.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProposalView, SvcView } from "../../../server/svc/manager";
import { createDesk, type SvcList } from "../../lib/svc";
import { ServicesView } from "./Services";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const NOW = new Date(2026, 11, 2, 12, 0).getTime();
const today = (h: number, m: number) => new Date(2026, 11, 2, h, m).toISOString();
const DAY_BEFORE = new Date(2026, 10, 30, 9, 12).toISOString();
const svc = (over: Partial<SvcView>): SvcView => ({
  name: "web", state: "running", since: today(9, 12), restarts: 0, memoryMb: 256, argv: ["node", "server.mjs"], dataDir: "/data/web", ...over,
});
const listOf = (services: SvcView[], proposals: ProposalView[] = [], needsUpdate = false): SvcList => ({ services, proposals, needsUpdate, basic: false });

// The part with its desk and a server that answers from `list`.
function part(start: SvcList, answer: (path: string) => [number, unknown] = () => [200, {}]) {
  const calls: string[] = [];
  const tickets: string[] = [];
  const at = { list: start, next: start, lines: null as string[] | null };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const [status, body] = answer(url);
    return new Response(JSON.stringify(body), { status });
  });
  const desk = createDesk(async () => { at.list = at.next; });
  const view = () => createElement(ServicesView, {
    list: at.list, now: NOW, lines: at.lines, desk, state: desk.view(), onOpenTicket: (id: string) => { tickets.push(id); },
  });
  return { at, calls, tickets, desk, view };
}

type El = React.ReactElement<Record<string, unknown>>;
// Every host element of a view, in order (the view and the kit's parts have no hooks).
function hosts(node: unknown): El[] {
  if (Array.isArray(node)) return node.flatMap(hosts);
  if (!React.isValidElement(node)) return [];
  const el = node as El;
  if (typeof el.type === "function") return hosts((el.type as (p: unknown) => unknown)(el.props));
  return [...(typeof el.type === "string" ? [el] : []), ...hosts(el.props.children)];
}
const words = (el: React.ReactElement): string => renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const buttons = (view: React.ReactElement): string[] => hosts(view).filter((e) => e.type === "button").map(words);
async function press(view: React.ReactElement, label: string): Promise<void> {
  const b = hosts(view).find((e) => e.type === "button" && words(e) === label);
  if (!b) throw new Error(`no button "${label}" in: ${buttons(view).join(" | ")}`);
  if (b.props.disabled) throw new Error(`"${label}" is off`);
  await (b.props.onClick as () => unknown)();
}
const settle = () => new Promise((res) => { setTimeout(res, 0); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("the rows", () => {
  const row = (v: Partial<SvcView>) => buttons(part(listOf([svc(v)])).view())[0];

  it("no service: one line says what a service is", () => {
    const p = part(listOf([]));
    expect(words(p.view())).toBe("Services No services yet. A service keeps running: when it ends, it starts again.");
    expect(buttons(p.view())).toEqual([]);
  });

  it("the words of each state", () => {
    expect(row({})).toBe("web Running · since 09:12");
    expect(row({ restarts: 1 })).toBe("web Running · since 09:12 · 1 restart");
    expect(row({ restarts: 2, since: DAY_BEFORE })).toBe("web Running · since 30 Nov · 2 restarts");
    expect(row({ state: "starting", since: undefined })).toBe("web Starting");
    expect(row({ state: "stopped", stoppedAt: DAY_BEFORE })).toBe("web Stopped by you · 30 Nov");
    // Its Start failed: the person pressed no Stop.
    expect(row({ state: "stopped" })).toBe("web Not started");
    expect(row({ state: "failed", failed: { reason: "start-limit", at: today(9, 40) } })).toBe("web Failed · 09:40");
    // The time of the failure comes with the watcher's next look.
    expect(row({ state: "failed", failed: { reason: "start-limit" } })).toBe("web Failed");
    expect(row({ state: "still-running" })).toBe("web Still running");
  });

  it("an update that is not complete does not read as running, and Restart is there", () => {
    for (const state of ["running", "starting"] as const) {
      const p = part(listOf([svc({ state, unfinished: true })]));
      expect(buttons(p.view()), state).toEqual(["web Update not complete. Press Restart."]);
      expect(words(p.view()), state).not.toContain("Running");
      p.desk.toggle("web");
      expect(buttons(p.view()), state).toEqual(["web Update not complete. Press Restart.", "Restart", "Stop", "Remove"]);
    }
  });

  it("R15: after a crash the service runs or starts again; only the person's Stop reads as stopped", () => {
    for (const state of ["running", "starting", "failed", "still-running"] as const) {
      const said = row({ state, restarts: 3, stoppedAt: DAY_BEFORE, failed: { reason: "exit", code: 1 } });
      expect(said, state).not.toContain("Stopped");
    }
    expect(row({ state: "running", restarts: 3 })).toContain("Running");
    expect(row({ state: "starting", restarts: 3 })).toContain("Starting");
  });

  it("a proposal of a new service is a row that opens its ticket; an update is a link in the open service", async () => {
    const p = part(listOf([svc({})], [
      { id: "p1", name: "feed", ticketId: "q1", update: false }, { id: "p2", name: "web", ticketId: "q2", update: true },
    ]));
    expect(buttons(p.view())).toEqual(["web Running · since 09:12", "feed Waiting for you"]);
    await press(p.view(), "feed Waiting for you");
    p.desk.toggle("web");
    await press(p.view(), "Update waits for you");
    expect(p.tickets).toEqual(["q1", "q2"]);
    expect(p.calls).toEqual([]);
  });

  it("an old helper: one line for the part, and Start again is off", () => {
    const p = part(listOf([svc({ state: "stopped" })], [], true));
    p.desk.toggle("web");
    expect(words(p.view()).split("Needs an update: the helper of your server is too old.")).toHaveLength(2);
    const again = hosts(p.view()).find((e) => e.type === "button" && words(e) === "Start again");
    expect(again?.props.disabled).toBe(true);
  });
});

describe("the open service", () => {
  it("the state in full and the buttons that fit it", () => {
    const open = (v: Partial<SvcView>) => { const p = part(listOf([svc(v)])); p.desk.toggle("web"); return buttons(p.view()); };
    expect(open({})).toEqual(["web Running · since 09:12", "Restart", "Stop", "Remove"]);
    expect(open({ state: "starting" })).toEqual(["web Starting", "Restart", "Stop", "Remove"]);
    expect(open({ state: "failed", failed: { reason: "start-limit", at: today(9, 40) } })).toEqual(["web Failed: It stopped 5 times in 10 minutes", "Start again", "Remove"]);
    expect(open({ state: "stopped", stoppedAt: DAY_BEFORE })).toEqual(["web Stopped by you · 30 Nov", "Start again", "Remove"]);
    expect(open({ state: "still-running" })).toEqual(["web Still running: some processes did not end", "Stop", "Remove"]);
  });

  it("one service is open at a time, and a second press closes it", () => {
    const p = part(listOf([svc({}), svc({ name: "feed" })]));
    const opened = () => hosts(p.view()).filter((e) => e.props["aria-expanded"] === true).map(words);
    p.desk.toggle("web");
    expect(opened()).toEqual(["web Running · since 09:12"]);
    p.desk.toggle("feed");
    expect(opened()).toEqual(["feed Running · since 09:12"]);
    p.desk.toggle("feed");
    expect(opened()).toEqual([]);
  });

  it("the last lines are text: no link, no markup, no hidden mark", () => {
    const p = part(listOf([svc({})]));
    p.desk.toggle("web");
    expect(words(p.view())).not.toContain("Last lines");
    p.at.lines = ["[x](https://e.example) **b** ‮", "<b>hi</b>\u0007"];
    const html = renderToStaticMarkup(p.view());
    expect(html).toContain("[x](https://e.example) **b** \n&lt;b&gt;hi&lt;/b&gt;</pre>");
    expect(words(p.view())).toContain("Last lines");
    expect(html).not.toMatch(/<a |<strong|<b>|[‮\u0007]/);
  });

  it("each button calls its route", async () => {
    const p = part(listOf([svc({})]));
    p.desk.toggle("web");
    await press(p.view(), "Restart");
    await press(p.view(), "Stop");
    p.at.list = p.at.next = listOf([svc({ state: "stopped" })]);
    await press(p.view(), "Start again");
    expect(p.calls).toEqual(["POST /api/svc/services/web/restart", "POST /api/svc/services/web/stop", "POST /api/svc/services/web/start-again"]);
  });

  it("a second press in the same moment sends nothing", async () => {
    const p = part(listOf([svc({})]));
    p.desk.toggle("web");
    const view = p.view();
    await Promise.all([press(view, "Restart"), press(view, "Restart"), press(view, "Stop")]);
    await settle();
    expect(p.calls).toEqual(["POST /api/svc/services/web/restart"]);
  });

  it("a refused press says why, and the buttons stay", async () => {
    const p = part(listOf([svc({})]), () => [409, { error: "STATE" }]);
    p.desk.toggle("web");
    await press(p.view(), "Stop");
    expect(words(p.view())).toContain("It changed a moment ago. Look at it again.");
    expect(buttons(p.view())).toEqual(["web Running · since 09:12", "Restart", "Stop", "Remove"]);
  });
});

describe("Remove", () => {
  it("asks once, in the place of the buttons; Cancel takes the question back", async () => {
    const p = part(listOf([svc({})]));
    p.desk.toggle("web");
    await press(p.view(), "Remove");
    expect(p.calls).toEqual([]);
    expect(words(p.view())).toContain("Remove web? Its data stays in /data/web.");
    expect(buttons(p.view())).toEqual(["web Running · since 09:12", "Remove", "Cancel"]);
    await press(p.view(), "Cancel");
    expect(buttons(p.view())).toEqual(["web Running · since 09:12", "Restart", "Stop", "Remove"]);
  });

  it("the service goes from the list, and its line stays until the next press", async () => {
    const p = part(listOf([svc({}), svc({ name: "feed" })]), () => [200, { dataDir: "/data/web" }]);
    p.desk.toggle("web");
    await press(p.view(), "Remove");
    p.at.next = listOf([svc({ name: "feed" })]);
    await press(p.view(), "Remove");
    expect(p.calls).toEqual(["POST /api/svc/services/web/remove"]);
    expect(buttons(p.view())).toEqual(["feed Running · since 09:12"]);
    expect(words(p.view())).toContain("Removed. Its data stays in /data/web.");
    await press(p.view(), "feed Running · since 09:12");
    expect(words(p.view())).not.toContain("Removed.");
  });

  it("a refused Remove gives the buttons back with the reason", async () => {
    const p = part(listOf([svc({})]), () => [409, { error: "STATE" }]);
    p.desk.toggle("web");
    await press(p.view(), "Remove");
    p.at.next = listOf([svc({ state: "still-running" })]);
    await press(p.view(), "Remove");
    expect(buttons(p.view())).toEqual(["web Still running: some processes did not end", "Stop", "Remove"]);
    expect(words(p.view())).toContain("It changed a moment ago. Look at it again.");
  });
});
