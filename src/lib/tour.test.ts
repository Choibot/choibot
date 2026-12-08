// src/lib/tour.test.ts — the page's side of the tour: the rooms it shows, and when it tells the server.
import { describe, expect, it, vi } from "vitest";
import { ALL_OPEN, ROOMS } from "../../server/setup/rooms";
import { ROOMS_HINT_KEY, fetchTour, mergeTour, newRooms, openAllRooms, parseTour, readRoomsHint, roomAt, seeRoom, takeAnswer, wantsSeen, withAllOpen, withSeen, writeRoomsHint, type TourView } from "./tour";

const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const start: TourView = { tour: true, allOpen: false, rooms: ["setup", "github"], hints: { github: "Your repos and their pull requests." } };

describe("parseTour", () => {
  it("keeps the rooms and the hints of the server, in the order of the sidebar", () => {
    expect(parseTour({ ...start, rooms: ["github", "setup"] })).toEqual(start);
  });

  it("an answer that does not read as a view: null (the page keeps what it knows)", () => {
    for (const b of [null, "x", {}, { tour: true, allOpen: false }, { tour: true, allOpen: false, rooms: "setup", hints: {} }]) expect(parseTour(b)).toBeNull();
  });

  it("a room it does not know is left out; a hint of a closed room or of no room is left out", () => {
    expect(parseTour({ ...start, rooms: ["setup", "attic"], hints: { github: "x", attic: "y" } })).toEqual({ tour: true, allOpen: false, rooms: ["setup"], hints: {} });
  });

  it("allOpen: every room, whatever the list says", () => {
    expect(parseTour({ tour: false, allOpen: true, rooms: [], hints: {} })).toEqual(ALL_OPEN);
  });

  it("the Set-up room is always open (the way out of a fault)", () => {
    expect(parseTour({ tour: true, allOpen: false, rooms: [], hints: {} })!.rooms).toEqual(["setup"]);
  });
});

describe("fetchTour", () => {
  it("reads GET /api/setup/tour", async () => {
    const fetch = vi.fn(async () => res(200, start));
    expect(await fetchTour({ fetch })).toEqual(start);
    expect(fetch).toHaveBeenCalledWith("/api/setup/tour");
  });

  it("an older server (404): every room, as before", async () => {
    expect(await fetchTour({ fetch: async () => res(404, {}) })).toEqual(ALL_OPEN);
  });

  it("no answer (an error, a refusal, a network fault): null", async () => {
    expect(await fetchTour({ fetch: async () => res(500, {}) })).toBeNull();
    expect(await fetchTour({ fetch: async () => res(403, { error: "user-only" }) })).toBeNull();
    expect(await fetchTour({ fetch: async () => { throw new Error("down"); } })).toBeNull();
  });
});

describe("seeRoom and openAllRooms", () => {
  it("POST the room the user went into; the answer is the new view", async () => {
    const next = { ...start, hints: {} };
    const fetch = vi.fn(async (_i: string, _o?: RequestInit) => res(200, next));
    expect(await seeRoom("github", { fetch })).toEqual(next);
    expect(fetch.mock.calls[0][0]).toBe("/api/setup/tour/seen");
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST", body: JSON.stringify({ room: "github" }) });
    expect(new Headers(fetch.mock.calls[0][1]!.headers).get("content-type")).toBe("application/json");
  });

  it("POST open-all; the answer is the new view", async () => {
    const fetch = vi.fn(async (_i: string, _o?: RequestInit) => res(200, { tour: true, allOpen: true, rooms: [...ROOMS], hints: {} }));
    expect((await openAllRooms({ fetch }))!.allOpen).toBe(true);
    expect(fetch.mock.calls[0][0]).toBe("/api/setup/tour/open-all");
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST" });
  });

  it("a refusal or a fault: null", async () => {
    expect(await seeRoom("github", { fetch: async () => res(403, {}) })).toBeNull();
    expect(await openAllRooms({ fetch: async () => { throw new Error("down"); } })).toBeNull();
  });
});

describe("the view in the page, before the answer of the server", () => {
  it("withSeen: the room opens and its hint goes", () => {
    expect(withSeen(start, "github")).toEqual({ ...start, hints: {} });
    expect(withSeen(start, "queue")).toEqual({ ...start, rooms: ["setup", "github", "queue"] });
  });

  it("withAllOpen: every room, no hint; the tour mark stays", () => {
    expect(withAllOpen(start)).toEqual({ tour: true, allOpen: true, rooms: [...ROOMS], hints: {} });
  });

  it("wantsSeen: only a closed room or a room with its hint, and never when every room is open", () => {
    expect(wantsSeen(start, "github")).toBe(true);
    expect(wantsSeen(start, "queue")).toBe(true);
    expect(wantsSeen(start, "setup")).toBe(false);
    expect(wantsSeen(ALL_OPEN, "queue")).toBe(false);
    expect(wantsSeen(start, null)).toBe(false);
  });
});

describe("roomAt: the room of what the page shows", () => {
  it("each sidebar row is its room", () => {
    expect(roomAt("github", false)).toBe("github");
    expect(roomAt("recurring", false)).toBe("recurring");
    expect(roomAt("server", false)).toBe("server");
    expect(roomAt("queue", false)).toBe("queue");
    // The Work page is a row of the Queue room.
    expect(roomAt("work", false)).toBe("queue");
    expect(roomAt("master", false)).toBe("master");
    expect(roomAt("lead", false)).toBe("leads");
  });

  it("an agent: Agents, or Closed when the agent is closed", () => {
    expect(roomAt("agent", false)).toBe("agents");
    expect(roomAt("agent", true)).toBe("closed");
  });

  it("nothing open, or Settings: no room", () => {
    expect(roomAt(null, false)).toBeNull();
  });

  it("a pinned page: no room (its row shows only when a page exists)", () => {
    expect(roomAt("page", false)).toBeNull();
  });
});

describe("mergeTour: the answer of the server over the view of the page", () => {
  it("no view yet: the answer", () => {
    expect(mergeTour(null, start)).toEqual(start);
  });

  it("a room never closes: an older answer does not take away a room the page opened", () => {
    const opened = withSeen(start, "queue");
    expect(mergeTour(opened, start).rooms).toEqual(["setup", "github", "queue"]);
  });

  it("a hint the page took away (the room was seen) does not come back with an older answer", () => {
    expect(mergeTour(withSeen(start, "github"), start).hints).toEqual({});
  });

  it("a hint of a room that the answer opens shows", () => {
    const next: TourView = { ...start, rooms: ["setup", "github", "leads"], hints: { ...start.hints, leads: "Your lead. Tell it what to build." } };
    expect(mergeTour(start, next)).toEqual(next);
  });

  it("every room open, on either side: every room", () => {
    expect(mergeTour(withAllOpen(start), start).allOpen).toBe(true);
    expect(mergeTour(start, withAllOpen(start)).allOpen).toBe(true);
  });
});

describe("newRooms: the rows that grow in", () => {
  it("the rooms the answer adds; none at the first answer", () => {
    expect(newRooms(null, start)).toEqual([]);
    expect(newRooms(start, withSeen(start, "queue"))).toEqual(["queue"]);
    expect(newRooms(start, start)).toEqual([]);
  });
});

// Lead review F6 of #186: the sidebar waited for the tour's answer (up to its hold) on every load.
// The last view is kept in this browser: the next load shows it in its first frame, with no hold.
describe("the rooms of the last load, kept in this browser", () => {
  const mem = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };

  it("a console with no tour: every room in the first frame of the next load", () => {
    const st = mem();
    writeRoomsHint(ALL_OPEN, st);
    expect(readRoomsHint(st)).toEqual(ALL_OPEN);
  });

  it("a tour console: its rooms and hints", () => {
    const st = mem();
    writeRoomsHint(start, st);
    expect(st.m.has(ROOMS_HINT_KEY)).toBe(true);
    expect(readRoomsHint(st)).toEqual(start);
  });

  it("nothing kept, a broken value, or storage that throws: no hint (the page asks and holds as today)", () => {
    expect(readRoomsHint(mem())).toBeNull();
    const bad = mem(); bad.setItem(ROOMS_HINT_KEY, "{x");
    expect(readRoomsHint(bad)).toBeNull();
    const boom = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => {} };
    expect(readRoomsHint(boom)).toBeNull();
    expect(() => writeRoomsHint(start, boom)).not.toThrow();
    expect(readRoomsHint(null)).toBeNull();
  });

  it("the server's first answer replaces the kept view (a new install at the same address); later answers merge", () => {
    const kept: TourView = ALL_OPEN;
    const answer: TourView = { tour: true, allOpen: false, rooms: ["setup"], hints: {} };
    expect(takeAnswer(kept, answer, true)).toEqual(answer);
    expect(takeAnswer(start, answer, false)).toEqual(mergeTour(start, answer));
    expect(takeAnswer(null, answer, false)).toEqual(answer);
  });
});
