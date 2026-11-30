// src/lib/useLiveLead.test.ts — the open lead takes its wait facts from the live row, not from
// the snapshot that opened it; and the lead view carries the first-task card once.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Lead } from "./agentGroups";
import type { LeadRow } from "./leads";
import { agentsCenter } from "./queueRow";
import { COORDINATOR_ID } from "./coordinator";
import { liveLead, readsLive } from "./useLiveLead";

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
  it("keeps the snapshot until a row of that lead is known", () => {
    const s = snap({ waits: true });
    expect(liveLead(s, null)).toBe(s);
    expect(liveLead(s, [row({ leadId: "lead-other" })])).toBe(s);
  });
});

it("reads no rows for the Coordinator or for no lead", () => {
  expect([readsLive(snap()), readsLive(snap({ id: COORDINATOR_ID })), readsLive(null)]).toEqual([true, false, false]);
});

describe("the lead view", () => {
  it("is one center at a time: the lead pane and the master view never share a screen", () => {
    expect(agentsCenter({ agentId: null, leadId: "lead-app", masterOpen: true, queueOpen: false, queueShown: true })).toBe("lead");
  });
  it("leadPane passes the first-task card above the composer, one time in page.tsx", () => {
    const src = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
    expect(src.match(/<ExampleTask /g)).toHaveLength(1);
    expect(src).toContain("aboveComposer={<ExampleTask area={leadSel.area} />}");
  });
});
