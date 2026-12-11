// src/lib/tokens.ts — the Usage page's reads and words: the token report of the server
// (GET /api/usage/tokens, server/tokens/report.ts), the number and cost formats, the day labels
// and the trend line. Numbers only: the report holds no text of any record.
"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Amount, AreaRow, Checks, Pair, UsageReport } from "../../server/tokens/report";
import { chiefFetch } from "./chief";
import { usePoll } from "./useServer";
import { useRemembered, viewMemory } from "./viewCache";

export type { Amount, AreaRow, Checks, Pair, UsageReport };
export type Days = 7 | 30;

// "needs-pairing": the server refused this browser (it is not a paired device).
export type TokensAnswer = { ok: true; report: UsageReport } | { ok: false; why: "needs-pairing" | "failed" };

export async function fetchTokens(days: Days, deps: { fetch?: typeof chiefFetch } = {}): Promise<TokensAnswer> {
  try {
    const res = await (deps.fetch ?? chiefFetch)(`/api/usage/tokens?days=${days}`);
    if (res.status === 403) return { ok: false, why: "needs-pairing" };
    if (!res.ok) return { ok: false, why: "failed" };
    return { ok: true, report: (await res.json()) as UsageReport };
  } catch {
    return { ok: false, why: "failed" };
  }
}

// The numbers change slowly: one read a minute. While the first count runs, one each 5 seconds.
export const TOKENS_POLL_MS = 60_000;
export const FIRST_POLL_MS = 5_000;

const seen = viewMemory<UsageReport | null>(2);

export type TokensState = { report: UsageReport | null; why: Exclude<TokensAnswer, { ok: true }>["why"] | null };

export function useTokens(days: Days): TokensState {
  const [report, setReport] = useRemembered<UsageReport | null>(seen, String(days), null);
  const [why, setWhy] = useState<TokensState["why"]>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const read = useCallback(async () => {
    const a = await fetchTokens(days);
    if (a.ok) setReport(a.report);
    if (live.current) setWhy(a.ok ? null : a.why);
  }, [days, setReport]);
  usePoll(true, report?.state === "first" ? FIRST_POLL_MS : TOKENS_POLL_MS, read);
  return { report, why };
}

// A token count as on the page: "41.6 M", "128 M". Under one million: "195 K", "8.4 K".
export function fm(v: number): string {
  if (v <= 0) return "0";
  const k = v / 1000;
  if (k < 10) return `${k.toFixed(1)} K`;
  if (Math.round(k) < 1000) return `${Math.round(k)} K`;
  const m = v / 1e6;
  return m >= 100 ? `${Math.round(m)} M` : `${m.toFixed(1)} M`;
}

// A cost in USD as on the page: "$0.42", "$38.10", "$1,284", "$2.4 M". Under a cent: "<$0.01".
export function fu(v: number): string {
  if (v <= 0) return "$0";
  if (v < 0.01) return "<$0.01";
  if (v < 100) return `$${v.toFixed(2)}`;
  if (v < 1e6) return `$${Math.round(v).toLocaleString("en-US")}`;
  return `$${(v / 1e6).toFixed(1)} M`;
}

const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A day key ("2026-12-08", UTC) in words: "Tue 8 Dec".
export function dayWords(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${WD[wd]} ${d} ${MO[m - 1]}`;
}

// The label under a column: the weekday for 7 days; for 30 days "8 Dec" on each 7th day, else none.
export function dayLabel(day: string, i: number, days: Days): string {
  const w = dayWords(day);
  if (days === 7) return w.slice(0, 3);
  return i % 7 === 0 ? w.slice(4) : "";
}

// The line under the total. Null: no line (the period before is not all counted, or it is empty).
export function trendWords(total: number, before: number | null, days: Days): { up: boolean | null; text: string } | null {
  if (before === null || before <= 0) return null;
  const pct = Math.round(((total - before) / before) * 100);
  if (pct === 0) return { up: null, text: `The same as the ${days} days before` };
  return { up: pct > 0, text: `${Math.abs(pct)} % ${pct > 0 ? "more" : "less"} than the ${days} days before` };
}

// The top of the day chart's scale: a round number over the highest day (1, 2, 3, 4, 5, 6 or
// 8 × 10^n), so the highest bar fills most of the chart.
export function chartTop(max: number): number {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  for (const f of [1, 2, 3, 4, 5, 6, 8, 10]) if (f * p >= max) return f * p;
  return 10 * p;
}

// A label of the chart's scale: fm with no ".0" ("50 M", "1.5 M"); fu with no ".00" ("$40").
export const fmTick = (v: number): string => fm(v).replace(".0 ", " ");
export const fuTick = (v: number): string => fu(v).replace(/\.00$/, "");
