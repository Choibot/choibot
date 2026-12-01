"use client";
// src/lib/useOneSignIn.ts — the one sign-in of this server (GET /api/accounts `oneSignIn`), for a
// part that has no list of logins of its own (the wait card, Settings, Leads). Read one time when
// the part opens. The last answer is the first frame of the next part. Null: not read yet, an
// older server, or the switch is off: then the part is today's.
import { useEffect } from "react";
import { fetchAccountsState, type OneSignInState } from "./accounts";
import { useRemembered, viewMemory } from "./viewCache";

const seen = viewMemory<OneSignInState | null>(1);

export function useOneSignIn(): OneSignInState | null {
  const [st, setSt] = useRemembered(seen, "one", null);
  useEffect(() => {
    let live = true;
    void fetchAccountsState().then((v) => { if (live) setSt(v.oneSignIn ?? null); }).catch(() => {});
    return () => { live = false; };
  }, [setSt]);
  return st;
}
