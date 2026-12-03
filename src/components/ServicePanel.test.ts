// src/components/ServicePanel.test.ts — the block of the service ticket: what Start runs, the agent's
// words as plain text, and its two buttons. The runner has no DOM: the view is drawn to a string, and
// a press calls the onClick of the button with that text.
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import type { ServiceTicketInfo } from "../../server/svc/ticket";
import { createPress } from "../lib/svc";
import { ServicePanel, ServicePanelView } from "./ServicePanel";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
// The test runner compiles JSX to React.createElement (the app's bundler does not need the name).
(globalThis as { React?: unknown }).React = React;

const SHA = "a".repeat(64);
const START: ServiceTicketInfo = {
  what: "start", name: "web", proposalId: "p1", sha256: SHA, update: false, argv: ["node", "server.mjs", "--port", "8080"], memoryMb: 256,
  about: "A small web page", files: { count: 2, bytes: 4096, list: ["server.mjs", "page.html"] }, keyFiles: [], settings: [["MODE", "live"]],
};
const item = (service: ServiceTicketInfo, over: Partial<QueueItem> = {}): QueueItem => ({
  id: "q00000001", kind: "service", status: "open", agentId: "console", createdBy: { agentId: "console", kind: "console" },
  repo: "services", area: "services", title: "x", body: "", createdAt: 1, updatedAt: 1, blocking: false, history: [], answerSeq: 0, service, ...over,
}) as QueueItem;

function panel(it: QueueItem, o: { readOnly?: boolean; needsUpdate?: boolean; down?: boolean; answer?: [number, unknown] } = {}) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    const [status, body] = o.answer ?? [200, { ok: true }];
    return new Response(JSON.stringify(body), { status });
  });
  const press = createPress();
  const view = () => createElement(ServicePanelView, {
    item: it, readOnly: o.readOnly ?? false, userAuth: "log" as const, needsUpdate: o.needsUpdate ?? false, down: o.down ?? false, state: press.view(), go: press.go,
  });
  return { calls, view };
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
const buttons = (view: React.ReactElement): El[] => hosts(view).filter((e) => e.type === "button");
const press = (view: React.ReactElement, label: string): unknown => {
  const b = buttons(view).find((e) => words(e) === label);
  if (!b) throw new Error(`no button "${label}"`);
  return (b.props.onClick as () => unknown)();
};
const settle = () => new Promise((res) => { setTimeout(res, 0); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("the start ticket", () => {
  it("the command, one line, the buttons, and the rest in a closed fold", () => {
    const { view } = panel(item(START));
    expect(words(view())).toBe(
      "node server.mjs --port 8080 256 MB · 1 setting · it and your agents can read each other's files and keys Start Not now "
      + "Details A small web page 2 files, 4 KB server.mjs page.html Settings, not secret MODE=live Internet: yes, like your agents "
      + "Start fixes the files. The program can still read and run what it downloads or writes.",
    );
    const fold = hosts(view()).find((e) => e.type === "details");
    expect(fold?.props.open).toBeFalsy();
  });

  // The first element of the type: the command is the first <pre>, the line under it the first <p>.
  // Its text, with each space as it is.
  const first = (type: "pre" | "p", over: Partial<ServiceTicketInfo>): string =>
    renderToStaticMarkup(hosts(panel(item({ ...START, ...over })).view()).find((e) => e.type === type)!)
      .replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&#x27;/g, "'");

  it("the line under the command counts the settings and the files that look like a key, only when there are some", () => {
    const end = "it and your agents can read each other's files and keys";
    expect(first("p", { settings: [], keyFiles: [] })).toBe(`256 MB · ${end}`);
    expect(first("p", { settings: [["A", "1"], ["B", "2"], ["C", "3"]], keyFiles: [".env"] })).toBe(`256 MB · 3 settings · 1 file looks like a key · ${end}`);
    expect(first("p", { settings: [], keyFiles: [".env", "id.pem"] })).toBe(`256 MB · 2 files look like a key · ${end}`);
    expect(first("p", { settings: [], keyFiles: Array.from({ length: 100 }, (_, i) => `${i}.pem`) })).toBe(`256 MB · 100+ files look like a key · ${end}`);
  });

  it("the command is alone in its block: an argument with a space is in quotes, and each space stays", () => {
    expect(first("pre", { argv: ["sh", "-c", "a  b", ""] })).toBe('sh -c "a  b" ""');
    expect(first("pre", { argv: ["echo", "x · 1 MB"] })).toBe('echo "x · 1 MB"');
  });

  it("the block of the command wraps and shows all of a long command (no height limit, after the limit of .code)", () => {
    const css = readFileSync(new URL("./ServicePanel.module.css", import.meta.url), "utf8");
    expect(css).toMatch(/\n\.wrap \{ white-space: pre-wrap; overflow-wrap: anywhere; \}/);
    expect(css.indexOf("\n.command { max-height: none;")).toBeGreaterThan(css.indexOf("\n.code {"));
  });

  it("the list of the files says how many more there are", () => {
    const list = Array.from({ length: 100 }, (_, i) => `f${i}`);
    const { view } = panel(item({ ...START, files: { count: 1234, bytes: 10, list } }));
    expect(words(view())).toContain("f98 f99 and 1134 more Settings");
    expect(words(panel(item({ ...START, files: { count: 100, bytes: 10, list } })).view())).not.toContain("more");
  });

  it("the keys it found, one file, and basic protection", () => {
    const { view } = panel(item({ ...START, files: { count: 1, bytes: 10, list: [".env"] }, keyFiles: [".env", "id.pem"], settings: [], about: "", basic: true }));
    const said = words(view());
    expect(said).toContain("Details 1 file, 10 bytes .env Looks like a key: .env, id.pem Internet: yes");
    expect(said).toContain("On basic protection your agents can also start programs on their own.");
  });

  it("R13: the agent's words are text: no link, no markup, no hidden mark", () => {
    const dirty = "[x](https://e.example) **b** ‮\u0007<b>hi</b>";
    const html = renderToStaticMarkup(panel(item({
      ...START, argv: ["node", dirty], about: dirty, files: { count: 1, bytes: 1, list: [`**${dirty}**.md`] }, keyFiles: [dirty], settings: [["K", dirty]],
    })).view());
    expect(html.match(/\[x\]\(https:\/\/e\.example\) \*\*b\*\* &lt;b&gt;hi&lt;\/b&gt;/g)).toHaveLength(5);
    expect(html).not.toMatch(/<a |<strong|<b>|[‮\u0007]/);
  });

  it("Start sends the files of the ticket on the screen, and a double press sends one request", async () => {
    const p = panel(item(START));
    const view = p.view();
    press(view, "Start");
    press(view, "Start");
    press(view, "Not now");
    await settle();
    expect(p.calls).toEqual([{ url: "/api/svc/proposals/p1/start", body: { sha256: SHA } }]);
    // The ticket closes with the queue's next event: until then a press does nothing.
    expect(buttons(p.view()).every((b) => b.props.disabled === true)).toBe(true);
  });

  it("Not now calls its route", async () => {
    const p = panel(item(START));
    await press(p.view(), "Not now");
    expect(p.calls.map((c) => c.url)).toEqual(["/api/svc/proposals/p1/not-now"]);
  });

  it("the files changed: the line says it, and the buttons stay", async () => {
    const p = panel(item(START), { answer: [409, { error: "CHANGED" }] });
    press(p.view(), "Start");
    await settle();
    expect(words(p.view())).toContain("The files changed. Look at the ticket again.");
    expect(buttons(p.view()).map((b) => [words(b), b.props.disabled])).toEqual([["Start", false], ["Not now", false]]);
  });

  it("an update: the button says Update", () => {
    const up = item({ ...START, update: true });
    expect(buttons(panel(up).view()).map(words)).toEqual(["Update", "Not now"]);
    // A service that does not run: the press also starts it.
    expect(buttons(panel(up, { down: true }).view()).map(words)).toEqual(["Update and start", "Not now"]);
    expect(words(panel(up, { down: true, readOnly: true }).view())).toContain("Update and start needs a paired device");
    // The first Start of a service is only a Start.
    expect(buttons(panel(item(START), { down: true }).view()).map(words)).toEqual(["Start", "Not now"]);
  });

  it("an old helper: Start is off with the reason; Not now works", () => {
    const { view } = panel(item(START), { needsUpdate: true });
    expect(buttons(view()).map((b) => b.props.disabled)).toEqual([true, false]);
    expect(words(view())).toContain("Needs an update: the helper of your server is too old.");
  });

  it("a device that is not paired has no button; a closed ticket has none and asks nothing", () => {
    const ro = panel(item(START), { readOnly: true }).view();
    expect(buttons(ro)).toEqual([]);
    expect(words(ro)).toContain("Start needs a paired device");
    const closed = panel(item(START, { status: "withdrawn", lastError: "closed: started" })).view();
    expect(buttons(closed)).toEqual([]);
    expect(words(closed)).not.toContain("paired device");
  });

  it("the panel draws with its own state, and nothing for a ticket of another kind", () => {
    const draw = (it: QueueItem) => renderToStaticMarkup(createElement(ServicePanel, { item: it, readOnly: false, userAuth: "log" }));
    expect(draw(item(START))).toContain("Start");
    expect(draw({ ...item(START), service: undefined })).toBe("");
  });
});

describe("the failed ticket", () => {
  const FAILED: ServiceTicketInfo = { what: "failed", name: "web", reason: "It stopped 5 times in 10 minutes" };

  it("the reason and the way to the service; no log line and no button", () => {
    const { view } = panel(item(FAILED));
    expect(words(view())).toBe("It stopped 5 times in 10 minutes Open the service");
    expect(hosts(view()).filter((e) => e.type === "a").map((e) => e.props.href)).toEqual(["/#service=web"]);
    expect(buttons(view())).toEqual([]);
    expect(hosts(view()).some((e) => e.type === "pre")).toBe(false);
  });

  it("a closed one keeps the reason and has no link", () => {
    expect(words(panel(item(FAILED, { status: "withdrawn", lastError: "closed: started again" })).view())).toBe("It stopped 5 times in 10 minutes");
  });
});
