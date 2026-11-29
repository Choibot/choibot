// server/setup/rooms.ts — the rooms of the console's tour (design C2), with no node import: the
// page imports this file too (src/lib/tour.ts). The store and its routes are setup/tour.ts.

// The rooms of the console, in the order of the sidebar. usage is the line of the Claude
// sign-in's use; closed is the list of agents that ended.
export const ROOMS = ["setup", "usage", "github", "leads", "agents", "queue", "master", "recurring", "server", "closed"] as const;
export type RoomId = (typeof ROOMS)[number];
export const isRoom = (v: unknown): v is RoomId => typeof v === "string" && (ROOMS as readonly string[]).includes(v);

// One short line at the room, until the user goes in (design C2).
export const HINTS: Partial<Record<RoomId, string>> = {
  github: "Your repos and their pull requests.",
  leads: "Your lead. Tell it what to build.",
  agents: "Helpers work here. Watch any time.",
  queue: "You decide here.",
};

// tour: the console has a tour (the steps are in the tour order). allOpen: no room is closed.
export type TourView = { tour: boolean; allOpen: boolean; rooms: RoomId[]; hints: Partial<Record<RoomId, string>> };

export const ALL_OPEN: TourView = Object.freeze({ tour: false, allOpen: true, rooms: [...ROOMS], hints: {} }) as TourView;
