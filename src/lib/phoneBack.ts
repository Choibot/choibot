// src/lib/phoneBack.ts — the person came back from the account page of "Add your phone" (the way
// through the account page, lib/phoneCard `wayB`). The start page sets the mark when it gets one
// of the two addresses of the way back (lib/hashRoute: #setup=phone, #settings=devices). The
// set-up views read it and open their phone step; the card of that place reads it, opens with no
// new code (lib/phoneCard event "back"), and takes the mark away. One mark for the page, in
// memory only: a new load of the page has none.
import { useSyncExternalStore } from "react";

// Where the person came back to: the set-up step of the phone, or Settings > Devices.
export type PhoneBackAt = "setup" | "settings";

let at: PhoneBackAt | null = null;
const subs = new Set<() => void>();
const sub = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const phoneBack = (): PhoneBackAt | null => at;

// null: the card of that place took the mark.
export function markPhoneBack(next: PhoneBackAt | null): void {
  if (at === next) return;
  at = next;
  for (const f of [...subs]) f();
}

export const usePhoneBack = (): PhoneBackAt | null => useSyncExternalStore(sub, phoneBack, phoneBack);

// The way back to the set-up step (#setup=phone) waits for the one answer on the set-up home
// (lib/useSetup `useSetupHome`): the steps are on the Set-up page ("stage") while that page is the
// home, else in Settings > Set-up ("settings"). `moved`: the person went to another view after
// the address came; then the view stays where it is ("drop").
export function setupBackWay(o: { answered: boolean; home: boolean; moved: boolean }): "wait" | "stage" | "settings" | "drop" {
  if (o.moved) return "drop";
  if (!o.answered) return "wait";
  return o.home ? "stage" : "settings";
}
