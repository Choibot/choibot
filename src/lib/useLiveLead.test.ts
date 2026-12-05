// src/lib/useLiveLead.test.ts — the open lead takes its wait facts from the live row, not from
// the snapshot that opened it; and the lead view has no example card above its box (the tour's
// card S8 sends the first ask from the stage).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Lead } from "./agentGroups";
import type { LeadRow } from "./leads";
import { agentsCenter } from "./queueRow";
import { COORDINATOR_ID } from "./coordinator";
import { leadHeadless, liveLead, readsLive } from "./useLiveLead";

const snap = (o: Partial<Lead> = {}): Lead => ({ id: "lead-app", area: "app", status: "", ...o });
const row = (o: Partial<LeadRow> = {}): LeadRow => ({ area: "app", repos: ["app"], leadId: "lead-app", status: "running", ...o });

describe("liveLead", () => {
  it("shows the wait of the live row for a snapshot that has none (the next line's go)", () => {
    expect(liveLead(snap(), [row({ waits: true, waitsLogin: true })])).toMatchObject({ waits: true, waitsLogin: true, status: "running" });
    expect(liveLead(snap(), [row({ waits: true })]).waitsLogin).toBeUndefined();
  });
  it("drops the wait of the snapshot when the live row has none (the sign-in is done)", () => {
    const l = liveLead(snap({ waits: true, waitsLogin: true }), [row()]);
    expect(l.waits).toBeUndefined();
    expect(l.waitsLogin).toBeUndefined();
  });
  it("the host and the move to no terminal come from the live row; a row without them drops them", () => {
    expect(liveLead(snap(), [row({ host: "headless" })])).toMatchObject({ host: "headless" });
    expect(liveLead(snap(), [row({ noTerminal: { why: "x" } })])).toMatchObject({ noTerminal: { why: "x" } });
    const moved = liveLead(snap({ host: "headless", noTerminal: {} }), [row()]);
    expect(moved.host).toBeUndefined();
    expect(moved.noTerminal).toBeUndefined();
  });
  it("keeps the snapshot until a good read; a good read with no row of that lead: its host is known, none (M5)", () => {
    const s = snap({ waits: true });
    expect(liveLead(s, null)).toBe(s);
    expect(liveLead(snap({ waits: true, host: "headless", noTerminal: {} }), [row({ leadId: "lead-other" })]))
      .toEqual({ ...s, hostKnown: true });
  });
  it("leadHeadless: not known (null: no terminal mounts) until a good read, then the row's host", () => {
    expect(leadHeadless(liveLead(snap(), null))).toBeNull();
    expect(leadHeadless(liveLead(snap(), [row()]))).toBe(false);
    expect(leadHeadless(liveLead(snap(), [row({ host: "headless" })]))).toBe(true);
  });
  it("leadHeadless: a good read with no row of the lead (a lead opened from a ticket as lead-<area>, M5) mounts its terminal (false), not null", () => {
    expect(leadHeadless(liveLead(snap(), []), true)).toBe(false);
    expect(leadHeadless(liveLead(snap({ host: "headless" }), [row({ leadId: "lead-other" })]), true)).toBe(false);
    expect(leadHeadless(liveLead(snap(), null), true)).toBeNull();
  });
  it("leadHeadless: with no lead that may run with no terminal (the switch is off), a snapshot mounts its terminal at once", () => {
    expect(leadHeadless(snap(), false)).toBe(false);
    expect(leadHeadless(snap(), null)).toBeNull();
    expect(leadHeadless(snap(), true)).toBeNull();
    // The live row still decides.
    expect(leadHeadless(liveLead(snap(), [row({ host: "headless" })]), false)).toBe(true);
    expect(leadHeadless(liveLead(snap(), [row()]), true)).toBe(false);
  });
});

it("reads no rows for the Coordinator or for no lead", () => {
  expect([readsLive(snap()), readsLive(snap({ id: COORDINATOR_ID })), readsLive(null)]).toEqual([true, false, false]);
});

describe("the lead view", () => {
  it("is one center at a time: the lead pane and the master view never share a screen", () => {
    expect(agentsCenter({ agentId: null, leadId: "lead-app", masterOpen: true, queueOpen: false, queueShown: true })).toBe("lead");
  });
  it("the lead's page has no example card above its box (page.tsx and MasterView), and the pane no slot for one", () => {
    const page = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
    const master = readFileSync(new URL("../components/MasterView.tsx", import.meta.url), "utf8");
    for (const src of [page, master]) expect(src).not.toContain("ExampleTask");
    expect(readFileSync(new URL("../components/AgentPane.tsx", import.meta.url), "utf8")).not.toContain("aboveComposer");
  });
  it("the lead pane's host is not known until the live row: page.tsx passes leadHeadless, MasterView null for no row", () => {
    expect(readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8")).toContain("headless={leadHeadless(leadSel)}");
    expect(readFileSync(new URL("../components/MasterView.tsx", import.meta.url), "utf8"))
      .toContain('headless={openLead ? (shownLead ? shownLead.host === "headless" : null) : masterHeadless(status)}');
  });
});
