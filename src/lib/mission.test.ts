// src/lib/mission.test.ts — the rules of the tour's cards S7, S8 and S9: the marks of each state,
// the part of each state, the read on a timer, the part of the pin step, "Skip", and the head.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionState, MissionTicket, MissionView } from "../../server/setup/mission";
import { readFileSync } from "node:fs";
import { SEND_FAILED as SERVER_SEND_FAILED } from "../../server/setup/missionRecipe";
import { LEAD_MAKES_PAGE } from "../../server/setup/next";
import { HELPER_WAITS, MERGE_TITLE_PR, MISSION_STOPPED as SERVER_STOPPED, TOUR_STEPS, type StepId } from "../../server/setup/steps";
import {
  MISSION_MARKS, MISSION_POLL_MS, MISSION_RUN_TITLE, MISSION_STOPPED, OPEN_ALL, PINNED_TITLE, SEND_FAILED, SKIP,
  doneMarks, missionCard, missionClock, missionMarks, missionPolls, pinCard, pinnedTicket, rowHead, skipLabel, stageHead, stageLink,
} from "./mission";
import type { SetupRow } from "./setup";

const STATES: MissionState[] = ["ask", "sent", "helper", "waits", "page", "stopped"];
const mission = (state: MissionState, ticket: MissionTicket | null = null): MissionView =>
  ({ state, area: "shop", repo: "shop", ask: "Make a page", tries: 1, ticket });
const row = (id: StepId, o: Partial<SetupRow> = {}): SetupRow => {
  const s = TOUR_STEPS.find((x) => x.id === id)!;
  return { id, title: s.title, why: s.why, optional: s.optional === true, state: "turn", text: "x", tour: true, ...o };
};
const pin = (o: Partial<MissionTicket> = {}): MissionTicket => ({ id: "q1", kind: "pin", agentId: "a1", widget: "w1", ...o });

describe("the marks of S8", () => {
  it("three marks; a state marks the ones done and the first one not done", () => {
    expect(MISSION_MARKS).toEqual(["Sent", "Helper started", "Page ready"]);
    const done = (s: MissionState) => missionMarks(s).filter((m) => m.done).length;
    expect(STATES.map(done)).toEqual([0, 1, 2, 2, 3, 0]);
    expect(missionMarks("sent").map((m) => m.now)).toEqual([false, true, false]);
    expect(missionMarks("waits").map((m) => m.now)).toEqual([false, false, true]);
    // All done: no mark pulses.
    expect(missionMarks("page").some((m) => m.now)).toBe(false);
  });
});

describe("the part of S8", () => {
  it("ask: the ask; stopped: the stop; the rest: the marks, and a helper that waits has its one line", () => {
    expect(missionCard(mission("ask"))).toEqual({ kind: "ask" });
    expect(missionCard(mission("stopped"))).toEqual({ kind: "stopped" });
    for (const s of ["sent", "helper", "page"] as const) expect(missionCard(mission(s))).toEqual({ kind: "run", line: null });
    expect(missionCard(mission("waits"))).toEqual({ kind: "run", line: HELPER_WAITS });
  });

  it("reads on a timer only while the lead works", () => {
    expect(MISSION_POLL_MS).toBe(15_000);
    expect(STATES.filter(missionPolls)).toEqual(["sent", "helper", "waits"]);
  });

  it("the line of the stop is the server's", () => {
    expect(MISSION_STOPPED).toBe(SERVER_STOPPED);
  });

  it("the head of the run and the line of a failed send are the server's words, written one time", () => {
    expect(MISSION_RUN_TITLE).toBe(LEAD_MAKES_PAGE);
    expect(SEND_FAILED).toBe(SERVER_SEND_FAILED);
    const src = readFileSync(new URL("./mission.ts", import.meta.url), "utf8");
    expect(src).not.toContain(`"${LEAD_MAKES_PAGE}"`);
    expect(src).not.toContain(`"${SERVER_SEND_FAILED}"`);
  });

  it("a done row: the marks only for a page; a pull request or no ticket: the row's line", () => {
    expect(doneMarks(row("agent", { state: "done", mission: mission("page", pin()) }))).toBe(true);
    expect(doneMarks(row("agent", { state: "done", mission: mission("page", pin({ kind: "pr" })) }))).toBe(false);
    expect(doneMarks(row("agent", { state: "done", mission: mission("page") }))).toBe(false);
    expect(doneMarks(row("agent", { state: "done", mission: mission("helper") }))).toBe(false);
    expect(doneMarks(row("agent", { state: "done" }))).toBe(false);
  });
});

describe("the timer of S8 (missionClock)", () => {
  afterEach(() => { vi.useRealTimers(); });
  const clock = (visible = true) => {
    vi.useFakeTimers();
    const read = vi.fn();
    return { read, c: missionClock(read, () => visible) };
  };

  it("one timer in sent, helper and waits: a read every 15 s, none before", () => {
    for (const s of ["sent", "helper", "waits"] as const) {
      const { read, c } = clock();
      c.set(s);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(MISSION_POLL_MS - 1);
      expect(read).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(read).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(MISSION_POLL_MS);
      expect(read).toHaveBeenCalledTimes(2);
      c.stop();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("no timer in ask, page, stopped, or with no mission", () => {
    for (const s of ["ask", "page", "stopped", null] as const) {
      const { read, c } = clock();
      c.set(s);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(MISSION_POLL_MS * 3);
      expect(read).not.toHaveBeenCalled();
      vi.useRealTimers();
    }
  });

  it("one timer from sent to helper to waits; a change to page or stopped clears it", () => {
    const { read, c } = clock();
    c.set("sent");
    c.set("helper");
    c.set("waits");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(MISSION_POLL_MS);
    expect(read).toHaveBeenCalledTimes(1);
    c.set("page");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(MISSION_POLL_MS * 2);
    expect(read).toHaveBeenCalledTimes(1);
    c.set("stopped");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a hidden page: the timer runs and reads nothing", () => {
    const { read, c } = clock(false);
    c.set("helper");
    vi.advanceTimersByTime(MISSION_POLL_MS * 2);
    expect(read).not.toHaveBeenCalled();
    c.stop();
  });
});

describe("the part of S9", () => {
  it("no ticket: the card of S8; a pull request: the merge card; a pin: its one button; Pin: pinned; another answer: no pinned word", () => {
    expect(pinCard(null)).toBe("mission");
    expect(pinCard(pin({ kind: "pr" }))).toBe("pr");
    expect(pinCard(pin())).toBe("pin");
    expect(pinCard(pin(), true)).toBe("pinned");
    expect(pinCard(pin({ answer: "pin" }))).toBe("pinned");
    expect(pinCard(pin({ answer: "no" }))).toBe("answered");
  });

  it("the end card's page: only a pin of the tour that was pinned, with its widget", () => {
    expect(pinnedTicket([row("merge", { state: "done", mission: mission("page", pin({ answer: "pin" })) })])).toMatchObject({ agentId: "a1", widget: "w1" });
    expect(pinnedTicket([row("merge", { state: "done", mission: mission("page", pin({ answer: "no" })) })])).toBeNull();
    expect(pinnedTicket([row("merge", { state: "done", mission: mission("page", pin({ answer: "pin", widget: undefined })) })])).toBeNull();
    expect(pinnedTicket([row("merge", { state: "done", mission: mission("page", pin({ kind: "pr", answer: "merged" })) })])).toBeNull();
    expect(pinnedTicket([row("merge", { state: "done" })])).toBeNull();
  });
});

describe("Skip", () => {
  it("only on the tour's cards lead, agent and merge", () => {
    for (const id of ["lead", "agent", "merge"] as const) expect(skipLabel({ kind: "step", row: row(id), picked: false })).toBe(SKIP);
    for (const id of ["claude", "github", "phone"] as const) expect(skipLabel({ kind: "step", row: row(id), picked: false })).toBe(OPEN_ALL);
    const { tour: _t, ...old } = row("agent");
    expect(skipLabel({ kind: "step", row: old, picked: false })).toBe(OPEN_ALL);
    expect(skipLabel({ kind: "end" })).toBe(OPEN_ALL);
    expect(skipLabel({ kind: "checking" })).toBe(OPEN_ALL);
  });

  it("the stage in the sidebar (its foot has Open all rooms): Skip only", () => {
    for (const id of ["lead", "agent", "merge"] as const) {
      expect(stageLink({ kind: "step", row: row(id), picked: false }, true)).toBe(SKIP);
      expect(stageLink({ kind: "step", row: row(id), picked: false })).toBe(SKIP);
    }
    expect(stageLink({ kind: "step", row: row("phone"), picked: false }, true)).toBeNull();
    expect(stageLink({ kind: "end" }, true)).toBeNull();
    expect(stageLink({ kind: "end" })).toBe(OPEN_ALL);
  });
});

describe("the head of a tour card, from the row (the first frame has it)", () => {
  it("the lead: its title and no line (the card's line names the repo)", () => {
    expect(rowHead(row("lead"))).toEqual({ title: "Make your lead", why: null });
  });

  it("the ask and the stop: the step's title; while the lead works: the run title", () => {
    expect(rowHead(row("agent", { mission: mission("ask") }))).toEqual({ title: "Ask your lead for a page", why: null });
    expect(rowHead(row("agent", { mission: mission("stopped") }))).toEqual({ title: "Ask your lead for a page", why: null });
    for (const s of ["sent", "helper", "waits"] as const) expect(rowHead(row("agent", { mission: mission(s) }))).toEqual({ title: MISSION_RUN_TITLE, why: null });
  });

  it("the pin step: the pin keeps its title; a pull request: its title; pinned: the pinned title; no ticket: the head of S8", () => {
    expect(rowHead(row("merge", { mission: mission("page", pin()) }))).toEqual({ title: "Pin your first page", why: null });
    expect(rowHead(row("merge", { mission: mission("page", pin({ kind: "pr" })) }))).toEqual({ title: MERGE_TITLE_PR, why: null });
    expect(rowHead(row("merge", { mission: mission("page", pin({ answer: "pin" })) }))).toEqual({ title: PINNED_TITLE, why: null });
    for (const s of ["sent", "helper", "waits"] as const) expect(rowHead(row("merge", { mission: mission(s) }))).toEqual({ title: MISSION_RUN_TITLE, why: null });
    for (const s of ["ask", "stopped"] as const) expect(rowHead(row("merge", { mission: mission(s) }))).toEqual({ title: "Ask your lead for a page", why: null });
  });

  it("the stage's done S9 (from All steps): pinned: the pinned title; else the step's title; never the step's line", () => {
    const done = (m?: MissionView) => row("merge", { state: "done", text: "Answered", ...(m ? { mission: m } : {}) });
    expect(stageHead(done(mission("page", pin({ answer: "pin" }))))).toEqual({ title: PINNED_TITLE, why: null });
    expect(stageHead(done(mission("page", pin({ answer: "no" }))))).toEqual({ title: "Pin your first page", why: null });
    expect(stageHead(done(mission("page", pin({ kind: "pr", answer: "merged" }))))).toEqual({ title: MERGE_TITLE_PR, why: null });
    expect(stageHead(done())).toEqual({ title: "Pin your first page", why: null });
    // The list keeps the step's title for a done row; a turn row: rowHead.
    expect(rowHead(done(mission("page", pin({ answer: "pin" }))))).toBeNull();
    expect(stageHead(row("merge", { mission: mission("page", pin()) }))).toEqual(rowHead(row("merge", { mission: mission("page", pin()) })));
    expect(stageHead(row("lead", { state: "done" }))).toBeNull();
  });

  it("no change: a row of the old list, a row with no mission, a done row, another step", () => {
    const { tour: _t, ...old } = row("lead");
    expect(rowHead(old)).toBeNull();
    expect(rowHead(row("agent"))).toBeNull();
    expect(rowHead(row("lead", { state: "done" }))).toBeNull();
    expect(rowHead(row("github"))).toBeNull();
  });
});
