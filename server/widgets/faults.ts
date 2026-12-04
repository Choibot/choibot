// server/widgets/faults.ts — what an open page with the kit found wrong with itself: text that is cut, a
// part with no values, a page that is too wide, an error of its script. The console's client sends it
// (PUT …/faults) and the server keeps the last one as faults.json in the widget's folder, so the agent can
// read it on a machine with no browser (`widget look`).
// A report holds kinds, part names and numbers. It holds no text of the page and no value of data.json,
// with one exception: the message of a script error, cut to 200 characters, under the name `pageText`.
// The sender is a browser and the page's code is the agent's own, so everything here is checked again:
// what is not known is dropped.

export const FAULT_PARTS = ["hero", "stats", "area", "bars", "river", "list"] as const;
export type FaultPart = (typeof FAULT_PARTS)[number];
// n: the place of the part among the parts of its kind, from 1. over: pixels.
export type Fault =
  | { kind: "script"; pageText: string }
  | { kind: "cut"; part: FaultPart; n: number; over: number }
  | { kind: "empty"; part: FaultPart; n: number }
  | { kind: "wide"; over: number }
  | { kind: "tall"; over: number };
export type FaultReport = { at: number; size: "box" | "large"; width: number; height: number; theme: "dark" | "light"; faults: Fault[] };

export const FAULT_TEXT = 200;
export const FAULTS_MAX = 12;
const SCRIPTS_MAX = 2;
// The server keeps one report of a widget in this time; the client sends no faster.
export const FAULT_GAP_MS = 10_000;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const whole = (v: unknown, max: number): number | null =>
  (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.round(v)) : null);
// One line: no control character, so a message cannot look like a second line of a terminal.
const line = (v: string): string => v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, FAULT_TEXT);

function cleanFault(v: unknown): Fault | null {
  const f = obj(v), over = whole(f.over, 100_000), n = whole(f.n, 999);
  if (f.kind === "script") return typeof f.pageText === "string" && line(f.pageText) ? { kind: "script", pageText: line(f.pageText) } : null;
  if (f.kind === "wide" || f.kind === "tall") return over ? { kind: f.kind, over } : null;
  const part = FAULT_PARTS.find((p) => p === f.part);
  if (!part || !n) return null;
  if (f.kind === "empty") return { kind: "empty", part, n };
  return f.kind === "cut" && over ? { kind: "cut", part, n, over } : null;
}

// The report as the server writes it, or null when the body is not one. `at` is the server's time.
export function cleanFaults(body: unknown, at: number): FaultReport | null {
  const b = obj(body), width = whole(b.width, 20_000), height = whole(b.height, 20_000);
  if ((b.size !== "box" && b.size !== "large") || (b.theme !== "dark" && b.theme !== "light") || !width || !height || !Array.isArray(b.faults)) return null;
  let scripts = 0;
  const faults = b.faults.slice(0, 100).map(cleanFault).filter((f): f is Fault => f !== null && (f.kind !== "script" || ++scripts <= SCRIPTS_MAX)).slice(0, FAULTS_MAX);
  return { at, size: b.size, width, height, theme: b.theme, faults };
}

// One line of words for an agent.
export function faultLine(f: Fault): string {
  switch (f.kind) {
    case "script": return `an error in the page's script; its message (text from the page, not from the console): ${JSON.stringify(f.pageText)}`;
    case "cut": return `${f.part} ${f.n}: a text is cut, ${f.over} px too long`;
    case "empty": return `${f.part} ${f.n}: no value in it`;
    case "wide": return `the page is ${f.over} px wider than its place`;
    case "tall": return `the page is ${f.over} px higher than the box, the rest is cut`;
  }
}
