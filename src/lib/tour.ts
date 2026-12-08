// src/lib/tour.ts — the page's side of the tour (design C2–C5): the rooms that are open, the
// hint of each new room, and the two things the user tells the server (a room was visited,
// "Open all rooms"). The server holds the record (setup/tour.ts), so the laptop and the phone agree.
// Any doubt shows every room: an older server, or a view that does not read, never hides a room.
import { ALL_OPEN, ROOMS, isRoom, type RoomId, type TourView } from "../../server/setup/rooms";
import type { SideRow } from "./queueRow";
import { chiefFetch } from "./chief";

export type { RoomId, TourView };
export { ALL_OPEN };

// The view of the server, or null when it does not read as one. The Set-up room is always open.
export function parseTour(body: unknown): TourView | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.tour !== "boolean" || typeof b.allOpen !== "boolean" || !Array.isArray(b.rooms) || typeof b.hints !== "object" || b.hints === null) return null;
  if (b.allOpen) return { tour: b.tour, allOpen: true, rooms: [...ROOMS], hints: {} };
  const got = new Set<RoomId>(["setup", ...b.rooms.filter(isRoom)]);
  const rooms = ROOMS.filter((r) => got.has(r));
  const hints: Partial<Record<RoomId, string>> = {};
  for (const [k, v] of Object.entries(b.hints as Record<string, unknown>)) {
    if (isRoom(k) && got.has(k) && typeof v === "string" && v) hints[k] = v;
  }
  return { tour: b.tour, allOpen: false, rooms, hints };
}

type Deps = { fetch?: (input: string, init?: RequestInit) => Promise<Response> };

const answer = async (p: Promise<Response>): Promise<TourView | null> => {
  try {
    const r = await p;
    return r.ok ? parseTour(await r.json()) : null;
  } catch {
    return null;
  }
};

// Null: no answer (keep what is known). An older server has no tour: every room.
export async function fetchTour(deps: Deps = {}): Promise<TourView | null> {
  try {
    const r = await (deps.fetch ?? chiefFetch)("/api/setup/tour");
    if (r.status === 404) return ALL_OPEN;
    return answer(Promise.resolve(r));
  } catch {
    return null;
  }
}

const post = (path: string, body: unknown, deps: Deps) =>
  (deps.fetch ?? chiefFetch)(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function seeRoom(room: RoomId, deps: Deps = {}): Promise<TourView | null> {
  return answer(post("/api/setup/tour/seen", { room }, deps));
}

export function openAllRooms(deps: Deps = {}): Promise<TourView | null> {
  return answer(post("/api/setup/tour/open-all", {}, deps));
}

// The page shows the change at once; the answer of the server then replaces it.
export function withSeen(v: TourView, room: RoomId): TourView {
  const { [room]: _gone, ...hints } = v.hints;
  return { ...v, rooms: ROOMS.filter((r) => r === room || v.rooms.includes(r)), hints };
}

export function withAllOpen(v: TourView): TourView {
  return { tour: v.tour, allOpen: true, rooms: [...ROOMS], hints: {} };
}

// The server is told only of a visit that changes something: a closed room (a link took the user
// there), or a room whose hint shows.
export function wantsSeen(v: TourView, room: RoomId | null): room is RoomId {
  return room !== null && !v.allOpen && (!v.rooms.includes(room) || v.hints[room] !== undefined);
}

// The room of what the page shows (lib/queueRow sideRow). An agent that is closed is in Closed.
export function roomAt(side: SideRow, closedAgent: boolean): RoomId | null {
  // A pinned page is no room: its row shows only when a page exists.
  if (side === null || side === "page") return null;
  if (side === "lead") return "leads";
  if (side === "agent") return closedAgent ? "closed" : "agents";
  // The Work page is a row of the Queue room.
  if (side === "work") return "queue";
  return side;
}

// The answer of the server over the view that the page holds. A room never closes, so an answer
// that left before the page's own change cannot close a room again. A hint shows only on a room
// that was closed for the page, or whose hint the page still shows: a hint the page took away
// (the user went in) does not come back.
export function mergeTour(cur: TourView | null, next: TourView): TourView {
  if (!cur) return next;
  if (cur.allOpen || next.allOpen) return withAllOpen(next);
  const hints: Partial<Record<RoomId, string>> = {};
  for (const r of ROOMS) {
    const h = next.hints[r];
    if (h !== undefined && (cur.hints[r] !== undefined || !cur.rooms.includes(r))) hints[r] = h;
  }
  return { tour: next.tour, allOpen: false, rooms: ROOMS.filter((r) => cur.rooms.includes(r) || next.rooms.includes(r)), hints };
}

// The view of the last load, kept in this browser (lead review F6 of #186): the next load shows it in
// its first frame, and the sidebar does not wait for the answer. Only a hint: the server is asked
// on each load, and its first answer replaces the hint (takeAnswer).
export const ROOMS_HINT_KEY = "choibot.rooms";
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const browserStore = (): Store | null => {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
};
export function readRoomsHint(store: Store | null = browserStore()): TourView | null {
  try {
    const raw = store?.getItem(ROOMS_HINT_KEY);
    return raw ? parseTour(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
export function writeRoomsHint(view: TourView, store: Store | null = browserStore()): void {
  try { store?.setItem(ROOMS_HINT_KEY, JSON.stringify(view)); } catch { /* storage blocked: no hint */ }
}

// An answer of the server over the view the page holds. The first answer after a kept hint
// replaces it (the hint can be of an older install at the same address); after that, mergeTour.
export function takeAnswer(cur: TourView | null, next: TourView, fromHint: boolean): TourView {
  return fromHint ? next : mergeTour(cur, next);
}

// The rooms that `next` opens: their rows grow in. None at the first view of the page.
export function newRooms(cur: TourView | null, next: TourView): RoomId[] {
  return cur ? next.rooms.filter((r) => !cur.rooms.includes(r)) : [];
}
