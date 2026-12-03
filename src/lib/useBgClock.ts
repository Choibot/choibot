// src/lib/useBgClock.ts — renders again when the next background entry of the list passes its
// limit (bgNext): the row then says "your turn" with no new event. One timer for the whole list.
"use client";
import { useEffect, useState } from "react";
import { bgNext, type BgHolder } from "./bgWork";

// setTimeout cannot wait longer than 2^31 ms; the limits are shorter, but keep the guard.
const MAX_WAIT_MS = 2 ** 31 - 1;

export function useBgClock(list: BgHolder[]): void {
  const [, tick] = useState(0);
  const now = Date.now();
  const ends = list.map((a) => bgNext(a, now)).filter((n): n is number => n !== null);
  const next = ends.length ? Math.min(...ends) : null;
  useEffect(() => {
    if (next === null) return;
    const t = setTimeout(() => tick((n) => n + 1), Math.min(Math.max(next - Date.now(), 0) + 50, MAX_WAIT_MS));
    return () => clearTimeout(t);
  }, [next]);
}
