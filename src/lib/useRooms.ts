// src/lib/useRooms.ts — the rooms of the console that the page shows (design C2–C5). One use, in
// the page: the sidebar, the phone's home list and the footer read it.
// The view of the last load is kept in this browser (lib/tour.ts readRoomsHint, lead review F6 of
// #186): the first frame shows it, and the sidebar does not wait. With no kept view, before the
// first answer the page shows every room (`known` false): a console of today never loses a room by
// error, and the sidebar waits for the answer (AgentList `settled`, at most its hold). The first
// answer of the server replaces a kept view; later answers merge (a room never closes). A read
// with no answer keeps what the page knows.
// The view is read again when the page opens, when the tab comes back, on each new step list
// (each read of the steps opens the rooms of its done steps on the server), and on the "tour"
// event (the sidebar's stream, AgentList `rooms.changed`; on the phone's Set-up screen, the page's).
"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ALL_OPEN, fetchTour, mergeTour, newRooms, openAllRooms, readRoomsHint, seeRoom, takeAnswer, wantsSeen, withAllOpen, withSeen, writeRoomsHint,
  type RoomId, type TourView,
} from "./tour";
import { useRemembered, viewMemory } from "./viewCache";

const seen = viewMemory<TourView | null>(1);

// How long a new row is marked as new: its grow-in (200 ms) plays once, not on each new mount.
const FRESH_MS = 1_000;
// With no answer and no kept view, a control that waits for the rooms (the "+" of a new agent)
// shows after this hold, as the sidebar's rows do (AgentList HOLD_MS).
export const ROOMS_HOLD_MS = 700;

export type Rooms = {
  view: TourView;
  // The server answered once on this page, or this browser kept the view of its last load.
  known: boolean;
  // known, or the hold is over: a control that waits for the rooms shows.
  ready: boolean;
  // The rooms that opened a moment ago: their rows grow in.
  fresh: readonly RoomId[];
  open: (room: RoomId) => boolean;
  // The user went into a room (a closed room opens; its hint goes).
  see: (room: RoomId | null) => void;
  openAll: () => void;
  refresh: () => void;
};

export function useRooms(o: { stepsAt?: number } = {}): Rooms {
  const [held, setHeld] = useRemembered<TourView | null>(seen, "rooms", null);
  const [fresh, setFresh] = useState<readonly RoomId[]>([]);
  const cur = useRef(held);
  cur.current = held;
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const freshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(freshTimer.current), []);
  // The view came from this browser's storage, and the server has not answered yet.
  const fromHint = useRef(false);
  useLayoutEffect(() => {
    if (cur.current !== null) return;
    const hint = readRoomsHint();
    if (!hint) return;
    fromHint.current = true;
    cur.current = hint;
    setHeld(hint);
  }, [setHeld]);
  useEffect(() => { if (held) writeRoomsHint(held); }, [held]);
  const [holdOver, setHoldOver] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setHoldOver(true), ROOMS_HOLD_MS);
    return () => clearTimeout(t);
  }, []);

  // server: an answer of the server (not the page's own change).
  const take = useCallback((next: TourView, server = true) => {
    const prev = cur.current;
    const view = server ? takeAnswer(prev, next, fromHint.current) : mergeTour(prev, next);
    if (server) fromHint.current = false;
    const added = newRooms(prev, view);
    cur.current = view;
    setHeld(view);
    if (added.length > 0 && live.current) {
      setFresh(added);
      clearTimeout(freshTimer.current);
      freshTimer.current = setTimeout(() => { if (live.current) setFresh([]); }, FRESH_MS);
    }
  }, [setHeld]);

  const refresh = useCallback(() => {
    void fetchTour().then((v) => { if (v) take(v); });
  }, [take]);

  useEffect(() => {
    refresh();
    const onShow = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, [refresh]);

  // A new step list: the server took its done steps (setup/api.ts onSteps).
  const { stepsAt } = o;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (stepsAt !== undefined && !(cur.current?.allOpen ?? false)) refresh();
  }, [stepsAt, refresh]);

  const see = useCallback((room: RoomId | null) => {
    const v = cur.current;
    if (!v || !wantsSeen(v, room)) return;
    take(withSeen(v, room), false);
    void seeRoom(room).then((n) => { if (n) take(n); });
  }, [take]);

  const openAll = useCallback(() => {
    const v = cur.current;
    if (!v || v.allOpen) return;
    take(withAllOpen(v), false);
    void openAllRooms().then((n) => { if (n) take(n); });
  }, [take]);

  const view = held ?? ALL_OPEN;
  const open = useCallback((room: RoomId) => view.allOpen || view.rooms.includes(room), [view]);
  return { view, known: held !== null, ready: held !== null || holdOver, fresh, open, see, openAll, refresh };
}
