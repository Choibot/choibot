// src/lib/stageMove.ts — the tour's stage on a desktop (design C7, T4). Until the lead is made, the
// Set-up stage is the whole page: no sidebar. When the Leads room opens while the user is on the
// Set-up screen, the stage moves into the sidebar's Set-up row in one move (300 ms), the rest of
// the page fades in, and the main area shows the lead's thread.
//
// The move is a view transition (the browser's own FLIP): the old stage and the new row share one
// name only while the mark STAGE_MOVE_ATTR is on the page (globals.css). With reduced motion, or a
// browser with no view transitions, the page changes at once.

import type { Lead } from "./agentGroups";
import type { SetupRow } from "./setup";

export const STAGE_MOVE_MS = 300;
// The mark on <html> while the move runs (globals.css gives the stage and the row their name).
export const STAGE_MOVE_ATTR = "data-stage-move";
// The most time the move waits for the list of leads: the stage does not stand still for it.
export const LEAD_WAIT_MS = 800;

// The stage is the whole page: a desktop, the Set-up home of a console with a tour, while the tour
// keeps the Leads room closed and the user is on the Set-up screen (no other room or tab open).
// A console with no tour (or after "Open all rooms") has every room open: never.
export function stageFull(o: { desktop: boolean; setupHome: boolean; tourClosed: boolean; leadsOpen: boolean; onSetup: boolean }): boolean {
  return o.desktop && o.setupHome && o.tourClosed && !o.leadsOpen && o.onSetup;
}

// The first frames (lead review G1 of #188). The server's page and the first frames of the code
// know no rooms yet. The shell (the sidebar) shows only once it stays: when this is known, or after
// SHELL_HOLD_MS. Before that, nothing of the shell shows. So a new console never shows a sidebar
// that goes away again.
// Known: a phone or another screen (never the stage); the rooms say no tour, or every room is open,
// or the Leads room is open (the shell: no wait for the home answer); the Set-up page is not the
// home (the shell); or both answers are in (the stage). An old install can have a tour and no
// Set-up home, so a tour alone does not decide.
export function stageKnown(o: {
  desktop: boolean; onSetup: boolean; homeKnown: boolean; home: boolean; roomsKnown: boolean; tourClosed: boolean; leadsOpen: boolean;
}): boolean {
  if (!o.desktop || !o.onSetup) return true;
  if (o.roomsKnown && (!o.tourClosed || o.leadsOpen)) return true;
  if (o.homeKnown && !o.home) return true;
  return o.homeKnown && o.roomsKnown;
}

// The most time the shell waits for the answers, from the page's start (lead review G1b): a hosted
// console answers through a tunnel, often after the rooms' hold (ROOMS_HOLD_MS, 700 ms). A console
// with no tour ends the wait with its rooms' answer. The CSS fallback (globals.css) is at 3 s.
export const SHELL_HOLD_MS = 2000;

// The mark on <html> while the shell waits (globals.css hides [data-shell]). SHELL_BOOT sets it
// before the first paint; the page takes it away once stageKnown (or the hold) says the shell stays.
export const SHELL_WAIT_ATTR = "data-shell-wait";
// The same values as lib/tour ROOMS_HINT_KEY and lib/useIsMobile MOBILE_QUERY (a test checks it).
// The root layout is a server part: it cannot read them from those client files.
export const BOOT_ROOMS_KEY = "choibot.rooms";
export const BOOT_MOBILE_QUERY = "(max-width: 768px)";
// Runs in <head> before the first paint (as the theme's boot). The shell paints at once, as today,
// when the view this browser kept says no tour, every room open, or the Leads room open; on a
// phone; and on any other page. Else it waits for the page's code.
export const SHELL_BOOT = `(function(){try{if(location.pathname!=="/"||matchMedia(${JSON.stringify(BOOT_MOBILE_QUERY)}).matches)return;var v=null;try{v=JSON.parse(localStorage.getItem(${JSON.stringify(BOOT_ROOMS_KEY)})||"null")}catch(e){}if(v&&typeof v==="object"&&(v.tour===false||v.allOpen===true||(Array.isArray(v.rooms)&&v.rooms.indexOf("leads")>=0)))return;document.documentElement.setAttribute(${JSON.stringify(SHELL_WAIT_ATTR)},"")}catch(e){}})();`;

// After the move, the main area is the lead's thread, and it is empty on a new console (lead review
// G2 of #188). While the tour's helper step is open, the lead's message box says the next act.
// Else a lead with no terminal (headless: its row's host) says the commands that work in its box.
export const TOUR_LEAD_HINT = "Tell your lead what to build.";
export const HEADLESS_LEAD_HINT = "/model /compact /clear work here";
export function leadComposerHint(rows: readonly SetupRow[], agentId: string, headless = false): string | undefined {
  if (!agentId.startsWith("lead-")) return undefined;
  const helper = rows.find((r) => r.id === "agent");
  if (helper?.tour === true && helper.state !== "done") return TOUR_LEAD_HINT;
  return headless ? HEADLESS_LEAD_HINT : undefined;
}

// "still": no change. "move": the rooms opened while the user is on the Set-up screen. "now": at
// once (the user went to Settings or to a room, or the page comes to the stage).
export type StageChange = "still" | "now" | "move";
export function stageChange(shown: boolean, wanted: boolean, onSetup: boolean): StageChange {
  if (shown === wanted) return "still";
  return shown && onSetup ? "move" : "now";
}

// The lead whose thread the main area shows after the move: the first lead of the list. None when
// there is no lead ("Open all rooms" before the lead step), or the read fails or is slow. Not from
// the set-up rows: the answer of the rooms can come before the answer of the steps.
export async function leadToOpen(read: () => Promise<Lead[]>, waitMs = LEAD_WAIT_MS): Promise<Lead | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Lead[]>((r) => { timer = setTimeout(() => r([]), waitMs); });
  try {
    const leads = await Promise.race([read(), late]);
    return leads[0] ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type MoveDoc = {
  documentElement: { setAttribute(k: string, v: string): void; removeAttribute(k: string): void };
  startViewTransition?: (cb: () => void) => { finished: Promise<void> };
};

const prefersReduced = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// `change` must update the page at once (flushSync), inside the transition.
export async function runMove(change: () => void, o: { doc?: MoveDoc; reduced?: boolean } = {}): Promise<void> {
  const doc = o.doc ?? (typeof document === "undefined" ? undefined : (document as unknown as MoveDoc));
  if (!doc || typeof doc.startViewTransition !== "function" || (o.reduced ?? prefersReduced())) {
    change();
    return;
  }
  const root = doc.documentElement;
  root.setAttribute(STAGE_MOVE_ATTR, "");
  let ran = false;
  try {
    await doc.startViewTransition(() => { ran = true; change(); }).finished;
  } catch {
    // A transition that throws before it runs the change: the change runs here (lead review G3).
    if (!ran) change();
  } finally {
    root.removeAttribute(STAGE_MOVE_ATTR);
  }
}
