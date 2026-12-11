// src/components/AgentList.test.ts — the sidebar and the rooms of the tour (design C2, C5): a
// console with no tour shows every row as before; a tour shows the rows of its open rooms only,
// with the one-line hint of a new room under its row.
import { existsSync, readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ALL_OPEN, HINTS, type TourView } from "../../server/setup/rooms";
import type { AgentSession } from "../lib/agents";
import type { PageView } from "../lib/pages";
import type { WidgetInfo } from "../lib/widgets";
import { AgentList, type RoomsProp } from "./AgentList";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
// The lead rows and the agent rows come from the server (an effect): a test gives them through groupAgents.
const fake = vi.hoisted(() => ({ leads: [] as { id: string; area: string; status: string; workers?: unknown[] }[], other: [] as unknown[] }));
vi.mock("../lib/agentGroups", async (orig) => {
  const real = await orig<typeof import("../lib/agentGroups")>();
  return {
    ...real,
    groupAgents: (sessions: Parameters<typeof real.groupAgents>[0], leads: Parameters<typeof real.groupAgents>[1]) => {
      const g = real.groupAgents(sessions, leads);
      const out = fake.leads.length ? { ...g, leads: fake.leads.map(({ workers = [], ...lead }) => ({ lead, workers })) } : g;
      return fake.other.length ? { ...out, other: fake.other } : out;
    },
  };
});
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const row = { selected: false, onSelect: () => {} };
const draw = (rooms?: RoomsProp) => renderToStaticMarkup(createElement(AgentList, {
  selected: null, onSelect: () => {},
  setup: { ...row, done: 2, total: 9 },
  queue: { ...row, open: 0, byAgent: {} },
  master: row, github: row,
  recurring: { ...row, needs: null }, server: { ...row, level: null },
  rooms,
}));
const at = (view: TourView, fresh: RoomsProp["fresh"] = []): RoomsProp => ({ view, fresh, changed: () => {} });
const ROWS = ["data-setup-row", "data-queue-row", "data-github-row", "data-recurring-row", "data-server-row", "Fleet master", ">Agents"];

describe("the sidebar rows and the rooms of the tour", () => {
  it("no tour (every console of today, an upgraded console): every row, no hint", () => {
    for (const html of [draw(), draw(at(ALL_OPEN))]) {
      for (const r of ROWS) expect(html).toContain(r);
      expect(html).not.toContain("data-hint");
    }
  });

  it("the start of a tour: the Set-up row alone", () => {
    const html = draw(at({ tour: true, allOpen: false, rooms: ["setup"], hints: {} }));
    expect(html).toContain("data-setup-row");
    for (const r of ROWS.slice(1)) expect(html).not.toContain(r);
  });

  it("a new room: its row, and its one line under it until the user goes in", () => {
    const view: TourView = { tour: true, allOpen: false, rooms: ["setup", "usage", "github"], hints: { github: HINTS.github } };
    const html = draw(at(view));
    expect(html).toContain("data-github-row");
    expect(html).toMatch(/data-github-row[\s\S]*data-hint="github"[^>]*>Your repos and their pull requests\.</);
    expect(html).not.toContain("data-queue-row");
    // Seen: the row stays, the line goes.
    const seen = draw(at({ ...view, hints: {} }));
    expect(seen).toContain("data-github-row");
    expect(seen).not.toContain("data-hint");
  });

  it("the Queue row and its line", () => {
    const html = draw(at({ tour: true, allOpen: false, rooms: ["setup", "github", "queue"], hints: { queue: HINTS.queue } }));
    expect(html).toMatch(/data-queue-row[\s\S]*data-hint="queue"[^>]*>You decide here\.</);
  });

  it("the Work row: under the Queue row, in its room, with the count of the tasks that wait for the user", () => {
    const work = (waits: number, rooms?: RoomsProp) => renderToStaticMarkup(createElement(AgentList, {
      selected: null, onSelect: () => {}, queue: { ...row, open: 0, byAgent: {} }, work: { ...row, waits },
      master: row, github: row, recurring: { ...row, needs: null }, server: { ...row, level: null }, rooms,
    }));
    const html = work(2);
    expect(html).toMatch(/data-queue-row[\s\S]*data-work-row[\s\S]*>Work</);
    expect(html).toMatch(/data-work-row[\s\S]*aria-label="2 tasks wait for you"[^>]*>2</);
    expect(work(1)).toContain('aria-label="1 task waits for you"');
    // Nothing waits: no number.
    expect(work(0)).not.toContain("for you");
    // No row with no data, and none before the Queue room opens.
    expect(draw()).not.toContain("data-work-row");
    expect(work(2, at({ tour: true, allOpen: false, rooms: ["setup", "github"], hints: {} }))).not.toContain("data-work-row");
    expect(work(2, at({ tour: true, allOpen: false, rooms: ["setup", "queue"], hints: {} }))).toContain("data-work-row");
  });

  it("the Usage row: after the Work row, before the Fleet master, in the room of the usage meter", () => {
    const use = (selected: boolean, rooms?: RoomsProp) => renderToStaticMarkup(createElement(AgentList, {
      selected: null, onSelect: () => {}, queue: { ...row, open: 0, byAgent: {} }, work: { ...row, waits: 0 },
      usage: { ...row, selected }, master: row, github: row, recurring: { ...row, needs: null }, server: { ...row, level: null }, rooms,
    }));
    const html = use(false);
    expect(html).toMatch(/data-work-row[\s\S]*data-usage-row[\s\S]*>Usage<[\s\S]*Fleet master/);
    expect(html).not.toMatch(/data-usage-row[^>]*>\s*<button[^>]*aria-current/);
    expect(use(true)).toMatch(/data-usage-row[^>]*>\s*<button[^>]*aria-current="true"/);
    // No row with no data, and none before the room of the usage meter opens.
    expect(draw()).not.toContain("data-usage-row");
    expect(use(false, at({ tour: true, allOpen: false, rooms: ["setup", "queue"], hints: {} }))).not.toContain("data-usage-row");
    expect(use(false, at({ tour: true, allOpen: false, rooms: ["setup", "usage"], hints: {} }))).toContain("data-usage-row");
  });

  it("the Agents room: its heading, and its line under the heading when no worker row shows", () => {
    const closed = draw(at({ tour: true, allOpen: false, rooms: ["setup"], hints: {} }));
    expect(closed).not.toContain("No agents yet.");
    const html = draw(at({ tour: true, allOpen: false, rooms: ["setup", "agents"], hints: { agents: HINTS.agents } }));
    expect(html).toMatch(/>Agents[\s\S]*data-hint="agents"[^>]*>Helpers work here\. Watch any time\.</);
  });

  it("a row that just opened grows in; a row that was there does not", () => {
    const view: TourView = { tour: true, allOpen: false, rooms: ["setup", "github"], hints: { github: HINTS.github } };
    // The class of the CSS module ("_grow_<hash>" in the tests).
    const grow = (html: string) => /class="[^"]*grow[^"]*" data-github-row/.test(html);
    expect(grow(draw(at(view, ["github"])))).toBe(true);
    expect(grow(draw(at(view)))).toBe(false);
  });
});

describe("the Pages group", () => {
  const widget = (over: Partial<WidgetInfo> = {}): WidgetInfo => ({
    id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
    hasRefresh: true, htmlMtime: 1, dataMtime: 2, kit: null, status: null, ...over,
  });
  const page = (over: Partial<PageView> = {}): PageView => ({
    id: "p123456789", agentId: "a1", widgetId: "sales", title: "Sales today", agentTitle: "Shop numbers",
    pinnedAt: 1, device: "laptop", order: 0, agentGone: false, widget: widget(), ...over,
  });
  const two = [page(), page({ id: "p987654321", widgetId: "deploy", title: "Deploy state", order: 1 })];
  const drawPages = (list: PageView[], phone = false, all?: number) => {
    fake.leads = [{ id: "lead-shop", area: "shop", status: "idle" }];
    try {
      return renderToStaticMarkup(createElement(AgentList, {
        selected: null, onSelect: () => {}, phone,
        master: row, recurring: { ...row, needs: null }, server: { ...row, level: null },
        leads: { selected: null, onSelect: () => {} },
        pages: { list, selected: null, onSelect: () => {}, ...(all === undefined ? {} : { all: { count: all, selected: false, onSelect: () => {} } }) },
      }));
    } finally { fake.leads = []; }
  };

  it("no Pages group with no page", () => {
    const html = drawPages([]);
    expect(html).toContain(">Leads<");
    expect(html).not.toContain(">Pages<");
    expect(html).not.toContain("data-page-row");
  });

  it("the Pages group shows above Leads with one row per page", () => {
    const html = drawPages(two);
    expect(html).toContain(">Pages<");
    expect(html.indexOf(">Pages<")).toBeLessThan(html.indexOf(">Leads<"));
    expect(html.indexOf("data-server-row")).toBeLessThan(html.indexOf(">Pages<"));
    expect(html.match(/data-page-row="/g)).toHaveLength(2);
    expect(html).toMatch(/data-page-row="p123456789"[\s\S]*>Sales today</);
    expect(html).toMatch(/data-page-row="p987654321"[\s\S]*>Deploy state</);
    expect(html).not.toContain("The last update failed");
  });

  it("All pages: the last row of the group, with the count", () => {
    const html = drawPages(two, false, 5);
    expect(html).toMatch(/data-all-pages=""[\s\S]*>All pages · 5</);
    expect(html.lastIndexOf("data-page-row")).toBeLessThan(html.indexOf("data-all-pages"));
    expect(html.indexOf("data-all-pages")).toBeLessThan(html.indexOf(">Leads<"));
  });

  it("no pin but a widget: the group shows only the All pages row; no widget: no group", () => {
    const one = drawPages([], false, 1);
    expect(one).toContain(">Pages<");
    expect(one).not.toContain("data-page-row");
    expect(one).toContain(">All pages · 1<");
    const none = drawPages([], false, 0);
    expect(none).not.toContain(">Pages<");
    expect(none).not.toContain("data-all-pages");
  });

  it("a failed page has the red dot", () => {
    const failed = page({ id: "p987654321", title: "Deploy state", widget: widget({ status: { at: 1, ok: false, mode: "script", error: "exit 1" } }) });
    const html = drawPages([page(), failed]);
    expect(html.match(/aria-label="The last update failed"/g)).toHaveLength(1);
    expect(html).toMatch(/data-page-row="p987654321"[\s\S]*data-level="error"[^>]*aria-label="The last update failed"/);
  });

  it("the phone's home list shows the group too", () => {
    const html = drawPages(two, true);
    expect(html).toContain("data-phone");
    expect(html.indexOf(">Pages<")).toBeLessThan(html.indexOf(">Leads<"));
    expect(html.match(/data-page-row="/g)).toHaveLength(2);
  });

  it("a desktop row can be dragged to a new place; a phone row cannot", () => {
    const rows = (html: string) => [...html.matchAll(/<div [^>]*data-page-row="[^"]*"[^>]*>/g)].map((m) => m[0]);
    const desk = rows(drawPages(two));
    expect(desk).toHaveLength(2);
    for (const r of desk) expect(r).toContain('draggable="true"');
    const phone = rows(drawPages(two, true));
    expect(phone).toHaveLength(2);
    for (const r of phone) expect(r).not.toContain("draggable");
  });
});

// The owner (ticket qq61qt1a5): "Just remove worker avatar it's too noisy." An agent's row is its
// plain status dot, then its name, on the desktop and on the phone; a lead keeps its avatar.
describe("an agent's row: the plain status dot, no worker avatar", () => {
  const agent = (over: Partial<AgentSession>): AgentSession => ({ id: "w-run", label: "Pinned pages: the list", status: "running", branch: "feat/x", repo: "r", worktree: "/w", ...over });
  const run = agent({});
  const turn = agent({ id: "w-turn", label: "Plus menu", status: "idle" });
  const limit = agent({ id: "w-limit", label: "Headless runner", status: "idle", stop: { why: "limit", text: "cut", at: 1 } });
  const helper = agent({ id: "w-helper", label: "Landing font", status: "idle", spawnedBy: "lead-shop" });
  const drawAgents = (phone = false) => {
    fake.leads = [{ id: "lead-shop", area: "shop", status: "idle", workers: [helper] }];
    fake.other = [run, turn, limit];
    try {
      return renderToStaticMarkup(createElement(AgentList, {
        selected: "w-turn", onSelect: () => {}, phone, master: row, leads: { selected: null, onSelect: () => {} },
      }));
    } finally { fake.leads = []; fake.other = []; }
  };
  // The markup of one row: from its div to the next agent row (or the end).
  const rowOf = (html: string, id: string) => {
    const at = html.indexOf(`<div data-open-agent="${id}"`);
    expect(at).toBeGreaterThan(-1);
    const next = html.indexOf("<div data-open-agent=", at + 1);
    return html.slice(at, next === -1 ? undefined : next);
  };
  const ROWS = [[run, "running"], [turn, "your turn"], [limit, "stopped at a limit"], [helper, "your turn"]] as const;

  for (const phone of [false, true]) {
    it(`each open row (${phone ? "phone" : "desktop"}, a plain agent and a lead's worker): the dot with its word, then the name; no sprite`, () => {
      const html = drawAgents(phone);
      for (const [a, word] of ROWS) {
        const r = rowOf(html, a.id);
        expect(r).toMatch(new RegExp(`<button[^>]*><span class="[^"]*dotw[^"]*" role="img" title="${word}" aria-label="${word}"><i class="[^"]*"></i></span>`));
        expect(r.match(/role="img"/g)).toHaveLength(1);
        // The row's main button (dot, name, tags): no sprite in it.
        const pick = r.slice(r.indexOf("<button"), r.indexOf("</button>"));
        expect(pick).not.toContain("<svg");
        expect(r).not.toContain("data-worker-robot");
        expect(r).not.toContain("data-size");
        expect(r).toContain(`>${a.label}<`);
      }
      // The lead row keeps its avatar.
      expect(html).toMatch(phone ? /data-lead-row[^]*?data-size="36"[^>]*><svg/ : /data-lead-row[^]*?data-size="24"[^>]*><svg/);
    });
  }

  it("the row keeps its words: the name and the limit tag", () => {
    const r = rowOf(drawAgents(), limit.id);
    expect(r).toContain(">Headless runner<");
    expect(r).toContain(">at a limit<");
  });

  it("the open row and the closed row: StatusDot, the plain 30 px row (no robot row class)", () => {
    const src = readFileSync(new URL("./AgentList.tsx", import.meta.url), "utf8");
    expect(src).toContain("<StatusDot status={agentDot(a)} />");
    expect(src).toContain("<StatusDot status={closedDot(a.status)} />");
    expect(src).not.toMatch(/WorkerRobot|AgentMark|robotRow/);
    expect(src).toMatch(/data-closed-agent=\{a\.id\} className=\{`\$\{s\.row\} \$\{s\.rowClosed\}/);
    const css = readFileSync(new URL("./AgentSidebar.module.css", import.meta.url), "utf8");
    expect(css).not.toContain("robotRow");
    expect(css).toMatch(/\.row \{[^}]*height: 30px;/);
    expect(css).toContain(".leadRow { height: 32px; --av-ring: var(--bg-0); }");
    // The phone's row as before the robot: the 18 px dot column.
    expect(css).toContain(".list[data-phone] .dotw { width: 18px; color: var(--ink-1); }");
  });

  it("a worker's page has no avatar in its header; a lead's page keeps its avatar", () => {
    const page = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
    const worker = page.match(/<AgentPane key=\{agentId\}[^\n]*\/>/);
    expect(worker?.[0]).toBeTruthy();
    expect(worker?.[0]).not.toContain("avatar=");
    expect(page).toContain("avatar={<LeadAvatar area={leadSel.area} size={36} />}");
    expect(page).not.toContain("WorkerRobot");
  });

  it("the worker robot is gone from the code", () => {
    expect(existsSync(new URL("./WorkerRobot.tsx", import.meta.url))).toBe(false);
    const lib = readFileSync(new URL("../lib/leadAvatar.ts", import.meta.url), "utf8");
    expect(lib).not.toMatch(/workerRobot|WORKER_SEED|\bhat\b/i);
  });
});

// The parts of a row never overlap: the name and its words share the room that the clock, the count
// and the actions leave. The CSS holds the rule, and the markup puts each part in its box.
describe("a narrow row: the name first, then the model, and the clock and the count whole", () => {
  const css = readFileSync(new URL("./AgentSidebar.module.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // The declarations of each block with exactly this selector (also the one in a media query).
  const rule = (sel: string): string => {
    const all = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].trim() === sel);
    expect(all.length, sel).toBeGreaterThan(0);
    return all.map((m) => m[2].replace(/\s+/g, " ")).join("");
  };

  it("one line: what has no room wraps to a second line, and that line does not show", () => {
    const line = rule(".line");
    for (const d of ["flex: 1;", "min-width: 0;", "height: 1lh;", "flex-wrap: wrap;", "align-content: flex-start;", "column-gap: inherit;", "overflow: hidden;"]) expect(line).toContain(d);
    expect(rule(".pick")).toContain("overflow: hidden;");
  });

  it("the name gives no fixed width to the row: 8 characters (or all of a shorter name) come first", () => {
    expect(rule(".nm")).toContain("min-width: 0;");
    expect(rule(".line .nm")).toMatch(/flex: 1 1 8ch; max-width: max-content; margin-right: auto;/);
  });

  it("each word of the row gets shorter with …, the state words before the model", () => {
    const tag = rule(".tag");
    for (const d of ["flex: 9999 1 3ch;", "min-width: 0;", "max-width: max-content;", "overflow: hidden;", "text-overflow: ellipsis;", "white-space: nowrap;"]) expect(tag).toContain(d);
    expect(rule(".tag[data-limit]")).toContain("flex-grow: 99;");
  });

  it("the clock, the count and the actions do not shrink", () => {
    for (const sel of [".remind", ".cnt", ".pill", ".acts"]) expect(rule(sel), sel).toContain("flex: none;");
  });

  it("a lead's row and a worker's row: the name and all its words in the line; the clock and the count after the button", () => {
    const worker: AgentSession = { id: "w1", label: "A long name of a worker", status: "idle", branch: "b", repo: "r", worktree: "/w", runModel: "claude-sonnet-5-5", runtime: "codex", stop: { why: "limit", text: "cut", at: 1 } };
    const next = { id: "r1", dueAt: 4 * 3_600_000, text: "look again", count: 1 };
    fake.leads = [{ id: "lead-shop", area: "shop", status: "idle", model: "fable" } as (typeof fake.leads)[number]];
    fake.other = [worker];
    let html = "";
    try {
      html = renderToStaticMarkup(createElement(AgentList, {
        selected: null, onSelect: () => {}, fresh: "w1", master: row, leads: { selected: null, onSelect: () => {} },
        queue: { ...row, open: 2, byAgent: { w1: 1, "lead-shop": 1 } },
        reminders: { byAgent: { w1: next, "lead-shop": { ...next, id: "r2" } }, now: 0, paired: false },
      }));
    } finally { fake.leads = []; fake.other = []; }
    const words = { "data-lead-row=\"lead-shop\"": ["shop", "Fable"], "data-open-agent=\"w1\"": ["A long name of a worker", "Sonnet", "New", "Codex", "at a limit"] };
    for (const [at, want] of Object.entries(words)) {
      const r = html.slice(html.indexOf(at));
      const line = /<span class="[^"]*line[^"]*">((?:<span[^>]*>[^<]*<\/span>)+)<\/span><\/button>/.exec(r);
      expect(line, at).toBeTruthy();
      expect([...line![1].matchAll(/>([^<]+)</g)].map((m) => m[1])).toEqual(want);
      // The next parts of the row, outside the button: the clock, then the count.
      expect(r.slice(line!.index + line![0].length)).toMatch(/^<span class="[^"]*remind[^"]*"[^>]*data-remind="">[\s\S]*?4h<\/span><span class="[^"]*cnt[^"]*"><span class="[^"]*pill[^"]*"[^>]*>1<\/span><\/span>/);
    }
  });

  it("a closed row: the name and its days in the line", () => {
    const src = readFileSync(new URL("./AgentList.tsx", import.meta.url), "utf8");
    expect(src).toMatch(/<StatusDot status=\{closedDot\(a\.status\)\} \/>\s*<span className=\{s\.line\}>\s*<span className=\{s\.nm\}>\{a\.label\}<\/span>\s*\{!held && <span className=\{s\.mt\}[^\n]*\n\s*<\/span>/);
  });
});
