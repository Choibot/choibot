// src/components/AgentList.test.ts — the sidebar and the rooms of the tour (design C2, C5): a
// console with no tour shows every row as before; a tour shows the rows of its open rooms only,
// with the one-line hint of a new room under its row.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ALL_OPEN, HINTS, type TourView } from "../../server/setup/rooms";
import { AgentList, type RoomsProp } from "./AgentList";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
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
