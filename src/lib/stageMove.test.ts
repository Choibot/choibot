// src/lib/stageMove.test.ts — the tour's stage on a desktop (design C7, T4): the whole page until
// the lead is made, then one move into the sidebar's Set-up row.
import { describe, expect, it, vi } from "vitest";
import type { Lead } from "./agentGroups";
import type { SetupRow } from "./setup";
import { ROOMS_HINT_KEY } from "./tour";
import { MOBILE_QUERY } from "./useIsMobile";
import { ROOMS_HOLD_MS } from "./useRooms";
import {
  SHELL_BOOT, SHELL_HOLD_MS, SHELL_WAIT_ATTR, STAGE_MOVE_ATTR, TOUR_LEAD_HINT, HEADLESS_LEAD_HINT, BOOT_MOBILE_QUERY, BOOT_ROOMS_KEY,
  leadComposerHint, leadToOpen, runMove, stageChange, stageFull, stageKnown,
} from "./stageMove";

const on = { desktop: true, setupHome: true, tourClosed: true, leadsOpen: false, onSetup: true };
const lead = (id: string): Lead => ({ id, area: id.slice(5), status: "running" });

describe("stageFull: the stage is the whole page", () => {
  it("a desktop on the Set-up screen of a tour, while the Leads room is closed", () => {
    expect(stageFull(on)).toBe(true);
  });

  it("not on a console with no tour, or after Open all rooms (every room open): the page of today", () => {
    expect(stageFull({ ...on, tourClosed: false })).toBe(false);
  });

  it("not once the lead is made (the Leads room is open)", () => {
    expect(stageFull({ ...on, leadsOpen: true })).toBe(false);
  });

  it("not on a phone (its Set-up screen is a screen already), not off the Set-up home, not in another room or tab", () => {
    expect(stageFull({ ...on, desktop: false })).toBe(false);
    expect(stageFull({ ...on, setupHome: false })).toBe(false);
    expect(stageFull({ ...on, onSetup: false })).toBe(false);
  });
});

describe("stageKnown: the first frames show the shell only once it stays (lead review G1 of #188)", () => {
  const none = { desktop: true, onSetup: true, homeKnown: false, home: false, roomsKnown: false, tourClosed: false, leadsOpen: false };

  it("a new browser on a new console (no kept view, no answer yet): not known, so no sidebar that goes away again", () => {
    expect(stageKnown(none)).toBe(false);
  });

  it("no tour, or every room open, or the Leads room open: known from the rooms alone (a console of today does not wait for the home answer)", () => {
    expect(stageKnown({ ...none, roomsKnown: true, tourClosed: false })).toBe(true);
    expect(stageKnown({ ...none, roomsKnown: true, tourClosed: true, leadsOpen: true })).toBe(true);
  });

  it("the Set-up page is not the home: known (the shell)", () => {
    expect(stageKnown({ ...none, homeKnown: true, home: false })).toBe(true);
  });

  it("a tour with its Leads room closed: known only with the home answer too (an old install with a tour has no Set-up home)", () => {
    const tour = { ...none, roomsKnown: true, tourClosed: true };
    expect(stageKnown(tour)).toBe(false);
    expect(stageKnown({ ...tour, homeKnown: true, home: true })).toBe(true);
    expect(stageKnown({ ...none, homeKnown: true, home: true })).toBe(false);
  });

  it("a phone, or not the Set-up screen: known (never the whole-page stage)", () => {
    expect(stageKnown({ ...none, desktop: false })).toBe(true);
    expect(stageKnown({ ...none, onSetup: false })).toBe(true);
  });

  it("the shell's own hold (lead review G1b): longer than the rooms' hold (a slow tunnel), shorter than the CSS fallback (3 s)", () => {
    expect(SHELL_HOLD_MS).toBe(2000);
    expect(SHELL_HOLD_MS).toBeGreaterThan(ROOMS_HOLD_MS);
    expect(SHELL_HOLD_MS).toBeLessThan(3000);
  });
});

describe("SHELL_BOOT: the first paint, before the page's code runs (G1)", () => {
  function boot(o: { path?: string; mobile?: boolean; rooms?: unknown; raw?: string; storeThrows?: boolean } = {}) {
    const attrs = new Map<string, string>();
    const store = {
      getItem: (k: string) => {
        if (o.storeThrows) throw new Error("blocked");
        if (k !== ROOMS_HINT_KEY) return null;
        return o.raw ?? (o.rooms === undefined ? null : JSON.stringify(o.rooms));
      },
    };
    const doc = { documentElement: { setAttribute: (k: string, v: string) => attrs.set(k, v) } };
    const media = (q: string) => ({ matches: q === MOBILE_QUERY && o.mobile === true });
    new Function("location", "localStorage", "matchMedia", "document", SHELL_BOOT)({ pathname: o.path ?? "/" }, store, media, doc);
    return attrs.has(SHELL_WAIT_ATTR);
  }
  const tour = { tour: true, allOpen: false, rooms: ["setup"], hints: {} };

  it("the keys and the query are the page's own", () => {
    expect(BOOT_ROOMS_KEY).toBe(ROOMS_HINT_KEY);
    expect(BOOT_MOBILE_QUERY).toBe(MOBILE_QUERY);
  });

  it("no kept view (a new browser): the shell waits for the page's code", () => {
    expect(boot()).toBe(true);
    expect(boot({ raw: "{not json" })).toBe(true);
    expect(boot({ storeThrows: true })).toBe(true);
  });

  it("a kept view of a tour with the Leads room closed: the shell waits (the stage can be the page)", () => {
    expect(boot({ rooms: tour })).toBe(true);
  });

  it("a kept view with no tour, every room open, or the Leads room open: the shell paints at once, as today", () => {
    expect(boot({ rooms: { ...tour, tour: false } })).toBe(false);
    expect(boot({ rooms: { ...tour, allOpen: true } })).toBe(false);
    expect(boot({ rooms: { ...tour, rooms: ["setup", "leads"] } })).toBe(false);
  });

  it("a phone, or another page of the console: never", () => {
    expect(boot({ mobile: true })).toBe(false);
    expect(boot({ path: "/pair" })).toBe(false);
  });
});

describe("leadComposerHint: the next act in the lead's empty thread after the move (lead review G2 of #188)", () => {
  const helper = (state: SetupRow["state"], tour = true): SetupRow =>
    ({ id: "agent", title: "Start a helper", why: "", optional: false, state, text: "No helper yet.", ...(tour ? { tour: true as const } : {}) });

  it("the tour's helper step is open, and the thread is a lead's: one short line in the box", () => {
    expect(leadComposerHint([helper("turn")], "lead-shop")).toBe(TOUR_LEAD_HINT);
    expect(TOUR_LEAD_HINT).toBe("Tell your lead what to build.");
  });

  it("not once the helper step is done, not on the old list (no tour), not for the Coordinator, not with no rows", () => {
    expect(leadComposerHint([helper("done")], "lead-shop")).toBeUndefined();
    expect(leadComposerHint([helper("turn", false)], "lead-shop")).toBeUndefined();
    expect(leadComposerHint([helper("turn")], "coordinator")).toBeUndefined();
    expect(leadComposerHint([], "lead-shop")).toBeUndefined();
  });

  it("a lead with no terminal: the commands that work in its box; the tour's line comes first", () => {
    expect(HEADLESS_LEAD_HINT).toBe("/model /compact /clear work here");
    expect(leadComposerHint([], "lead-shop", true)).toBe(HEADLESS_LEAD_HINT);
    expect(leadComposerHint([helper("done")], "lead-shop", true)).toBe(HEADLESS_LEAD_HINT);
    expect(leadComposerHint([helper("turn")], "lead-shop", true)).toBe(TOUR_LEAD_HINT);
    expect(leadComposerHint([], "lead-shop", false)).toBeUndefined();
    expect(leadComposerHint([], "coordinator", true)).toBeUndefined();
  });
});

describe("stageChange: how the page goes to what it wants", () => {
  it("no change", () => {
    expect(stageChange(true, true, true)).toBe("still");
    expect(stageChange(false, false, true)).toBe("still");
  });

  it("the rooms opened while the user is on the Set-up screen: the move", () => {
    expect(stageChange(true, false, true)).toBe("move");
  });

  it("the user went to Settings or a room, or the page comes to the stage: at once, no motion", () => {
    expect(stageChange(true, false, false)).toBe("now");
    expect(stageChange(false, true, true)).toBe("now");
  });
});

describe("leadToOpen: the lead whose thread the main area shows after the move", () => {
  it("the first lead of the list", async () => {
    expect(await leadToOpen(async () => [lead("lead-shop"), lead("lead-web")])).toEqual(lead("lead-shop"));
  });

  it("no lead (\"Open all rooms\" before the lead step), a failed read, or no answer in time: no lead (the move does not wait)", async () => {
    expect(await leadToOpen(async () => [])).toBeNull();
    expect(await leadToOpen(async () => { throw new Error("down"); })).toBeNull();
    vi.useFakeTimers();
    try {
      const slow = leadToOpen(() => new Promise<Lead[]>(() => {}), 800);
      await vi.advanceTimersByTimeAsync(800);
      expect(await slow).toBeNull();
    } finally { vi.useRealTimers(); }
  });
});

describe("runMove: one view transition, or the change at once", () => {
  function fakeDoc(o: { vt?: boolean } = {}) {
    const marks: string[] = [];
    const attrs = new Map<string, string>();
    let done!: () => void;
    const root = {
      setAttribute: (k: string, v: string) => { attrs.set(k, v); marks.push(`set ${k}`); },
      removeAttribute: (k: string) => { attrs.delete(k); marks.push(`remove ${k}`); },
    };
    const doc = {
      documentElement: root,
      ...(o.vt === false ? {} : {
        startViewTransition(this: unknown, cb: () => void) {
          marks.push(`start (this is the document: ${this === doc}, attr: ${attrs.has(STAGE_MOVE_ATTR)})`);
          cb();
          return { finished: new Promise<void>((r) => { done = r; }) };
        },
      }),
    };
    return { doc, marks, attrs, finish: () => done() };
  }

  it("a browser with view transitions: the mark on the page, the change inside the transition, the mark goes at the end", async () => {
    const f = fakeDoc();
    const change = vi.fn(() => f.marks.push("change"));
    const p = runMove(change, { doc: f.doc, reduced: false });
    expect(f.marks).toEqual([`set ${STAGE_MOVE_ATTR}`, "start (this is the document: true, attr: true)", "change"]);
    f.finish();
    await p;
    expect(f.marks.at(-1)).toBe(`remove ${STAGE_MOVE_ATTR}`);
    expect(f.attrs.size).toBe(0);
  });

  it("a transition that throws before it runs the change: the change still runs, once (lead review G3 of #188)", async () => {
    const f = fakeDoc();
    f.doc.startViewTransition = () => { throw new Error("InvalidStateError"); };
    const change = vi.fn();
    await runMove(change, { doc: f.doc, reduced: false });
    expect(change).toHaveBeenCalledTimes(1);
    expect(f.attrs.size).toBe(0);
  });

  it("a transition that fails after it ran the change: the change does not run again", async () => {
    const f = fakeDoc();
    f.doc.startViewTransition = (cb: () => void) => { cb(); return { finished: Promise.reject(new Error("skipped")) }; };
    const change = vi.fn();
    await runMove(change, { doc: f.doc, reduced: false });
    expect(change).toHaveBeenCalledTimes(1);
    expect(f.attrs.size).toBe(0);
  });

  it("reduced motion, or no view transitions: the change at once, no mark", async () => {
    for (const o of [{ reduced: true, vt: true }, { reduced: false, vt: false }]) {
      const f = fakeDoc({ vt: o.vt });
      const change = vi.fn();
      await runMove(change, { doc: f.doc, reduced: o.reduced });
      expect(change).toHaveBeenCalledTimes(1);
      expect(f.marks).toEqual([]);
    }
  });
});
