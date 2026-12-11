// server/tokens/report.ts — the numbers of the Usage page for 7 or 30 days, from the day roll-up
// (rollup.ts). Numbers and names of the console only (areas, models, work item titles): never a
// text of a record.
//
// New = new input + cache write + output. Read again = cache read. Each row also has its cost at
// the API list prices (prices.ts): an estimate in USD, never a bill. A model with no price adds
// no cost; each row counts its tokens in `unpriced`.
import { costOf, PRICES_READ } from "./prices.js";
import { dayOf, type FileEntry, type RollupState } from "./rollup.js";
import { HIGH, type Part } from "./reader.js";

const DAY_MS = 86_400_000;

export type Amount = { nw: number; read: number };
// Tokens, their cost in USD (usd), and the tokens of a model with no price (unpriced).
export type Pair = Amount & { usd: Amount; unpriced: number };
export type AreaRow = Pair & {
  kind: "area" | "master" | "coordinator" | "other";
  area?: string;
  lead?: Pair;
  workers?: Pair & { n: number };
  subs?: Pair;
};
export type Checks = { wake: number; back: number; avg: number | null; saved: number | null };
export type UsageReport = {
  state: "first" | "ready";
  days: 7 | 30;
  today: string;
  total: number;
  before: number | null;   // the total of the period before, when the roll-up has all of it
  nw: number;
  read: number;
  usd: Amount;              // the cost of the period at the API list prices
  usdBefore: number | null; // the cost of the period before, when `before` is known
  unpriced: number;         // the tokens of the period of a model with no price (no cost)
  pricesRead: string;       // the day the prices were read from the vendors' pages
  split: { sent: number; cache: number; out: number };
  perDay: (Pair & { day: string })[];
  areas: AreaRow[];
  models: (Pair & { label: string })[];
  items: (Pair & { area?: string; title: string })[];      // the top work items by tokens
  costItems: (Pair & { area?: string; title: string })[];  // the top work items by cost
  more: number;
  checks: Checks | null;
};
export type ReportOpts = {
  days: 7 | 30;
  now: number;
  checks: { wake: number; back: number };
  checksOn: boolean;
};

export const ITEMS_TOP = 5;

const zero = (): Pair => ({ nw: 0, read: 0, usd: { nw: 0, read: 0 }, unpriced: 0 });
const addPart = (to: Pair, p: Part, c: [number, number] | null): void => {
  to.nw += p[0] + p[1] + p[3]; to.read += p[2];
  if (c) { to.usd.nw += c[0]; to.usd.read += c[1]; } else to.unpriced += p[0] + p[1] + p[2] + p[3];
};
const sum = (p: Amount): number => p.nw + p.read;
// A cost to the hundredth of a cent: no long fractions in the answer.
const cents = (v: number): number => Math.round(v * 1e4) / 1e4;
const fix = <T extends Pair>(p: T): T => { p.usd = { nw: cents(p.usd.nw), read: cents(p.usd.read) }; return p; };
const byValue = <T extends Pair>(a: T, b: T): number => sum(b) - sum(a);
const byCost = <T extends Pair>(a: T, b: T): number => sum(b.usd) - sum(a.usd) || byValue(a, b);

// "claude-opus-5-5" → "Opus 5.5"; "claude-3-5-sonnet-…" → "Sonnet 3.5"; other names stay.
export function modelLabel(key: string): string {
  if (key === "other") return "Other";
  if (key === "codex") return "Codex";
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  let m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(key);
  if (m) return `${cap(m[1])} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
  m = /^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)(?:-\d{8})?$/.exec(key);
  if (m) return `${cap(m[3])} ${m[1]}${m[2] ? `.${m[2]}` : ""}`;
  return key;
}

function emptyReport(o: ReportOpts, today: string, state: "first" | "ready"): UsageReport {
  return {
    state, days: o.days, today, total: 0, before: null, nw: 0, read: 0,
    usd: { nw: 0, read: 0 }, usdBefore: null, unpriced: 0, pricesRead: PRICES_READ,
    split: { sent: 0, cache: 0, out: 0 }, perDay: [], areas: [], models: [], items: [], costItems: [], more: 0, checks: null,
  };
}

export function buildReport(st: RollupState | null, o: ReportOpts): UsageReport {
  const today = dayOf(o.now);
  if (!st || !st.firstDone) return emptyReport(o, today, "first");
  const r = emptyReport(o, today, "ready");
  const first = dayOf(o.now - (o.days - 1) * DAY_MS);
  const beforeFirst = dayOf(o.now - (2 * o.days - 1) * DAY_MS);
  const perDay = new Map<string, Pair & { day: string }>();
  for (let i = o.days - 1; i >= 0; i--) {
    const day = dayOf(o.now - i * DAY_MS);
    perDay.set(day, { day, ...zero() });
  }

  type Area = { lead: Pair; workers: Pair; who: Set<string>; subs: Pair };
  const areas = new Map<string, Area>();
  const flat = { master: zero(), coordinator: zero(), other: zero() };
  const models = new Map<string, Pair>();
  const items = new Map<string, Pair & { area?: string; title: string }>();
  const all = zero();
  let before = 0;
  let usdBefore = 0;
  let wakeTokens = 0;
  let wakePrompts = 0;

  const areaOf = (name: string): Area => {
    let a = areas.get(name);
    if (!a) { a = { lead: zero(), workers: zero(), who: new Set(), subs: zero() }; areas.set(name, a); }
    return a;
  };

  for (const e of Object.values(st.files) as FileEntry[]) {
    const own = e.o;
    const info = own.agent ? st.agents[own.agent] : undefined;
    const itemKey = info?.it;
    for (const [day, keys] of Object.entries(e.d)) {
      if (day < beforeFirst || day > today) continue;
      for (const [key, p] of Object.entries(keys)) {
        if (key === "p") {
          if (day >= first && (own.kind === "lead" || own.kind === "coordinator")) wakePrompts += p[5];
          continue;
        }
        const tokens = p[0] + p[1] + p[2] + p[3];
        const high = key.endsWith(HIGH);
        const model = key.slice(2, high ? -HIGH.length : undefined);
        const c = costOf(model, high, p);
        if (day < first) { before += tokens; if (c) usdBefore += c[0] + c[1]; continue; }
        const sub = key.startsWith("s|");
        const pd = perDay.get(day);
        if (pd) addPart(pd, p, c);
        r.split.sent += p[0]; r.split.cache += p[1]; r.split.out += p[3];
        addPart(all, p, c);

        const label = modelLabel(model);
        const mp = models.get(label) ?? zero();
        addPart(mp, p, c);
        models.set(label, mp);

        if (!sub && (own.kind === "lead" || own.kind === "coordinator")) wakeTokens += tokens;

        if ((own.kind === "lead" || own.kind === "worker") && own.area) {
          const a = areaOf(own.area);
          if (sub) addPart(a.subs, p, c);
          else if (own.kind === "lead") addPart(a.lead, p, c);
          else { addPart(a.workers, p, c); if (own.agent) a.who.add(own.agent); }
        } else if (own.kind === "master" || own.kind === "coordinator") {
          addPart(flat[own.kind], p, c);
        } else {
          addPart(flat.other, p, c);
        }

        if (itemKey && own.kind !== "lead") {
          let it = items.get(itemKey);
          if (!it) {
            const area = itemKey.slice(0, itemKey.indexOf("/"));
            it = { ...(area ? { area } : {}), title: info?.ti ?? "", ...zero() };
            items.set(itemKey, it);
          }
          addPart(it, p, c);
        }
      }
    }
  }

  r.nw = all.nw; r.read = all.read; r.usd = fix(all).usd; r.unpriced = all.unpriced;
  r.total = r.nw + r.read;
  r.before = st.from !== undefined && st.from <= beforeFirst ? before : null;
  r.usdBefore = r.before === null ? null : cents(usdBefore);
  r.perDay = [...perDay.values()].map(fix);

  const rows: AreaRow[] = [];
  for (const [area, a] of areas) {
    const row: AreaRow = { kind: "area", area, ...zero() };
    for (const part of [a.lead, a.workers, a.subs]) {
      row.nw += part.nw; row.read += part.read; row.unpriced += part.unpriced;
      row.usd.nw += part.usd.nw; row.usd.read += part.usd.read;
    }
    if (sum(row) === 0) continue;
    if (sum(a.lead) > 0) row.lead = fix(a.lead);
    if (sum(a.workers) > 0) row.workers = fix({ ...a.workers, n: a.who.size });
    if (sum(a.subs) > 0) row.subs = fix(a.subs);
    rows.push(fix(row));
  }
  for (const kind of ["master", "coordinator", "other"] as const) {
    if (sum(flat[kind]) > 0) rows.push(fix({ kind, ...flat[kind] }));
  }
  r.areas = rows.sort(byValue);
  r.models = [...models].map(([label, p]) => fix({ label, ...p })).filter((m) => sum(m) > 0).sort(byValue);

  const list = [...items.values()].filter((it) => sum(it) > 0 && it.title).map(fix);
  r.items = [...list].sort(byValue).slice(0, ITEMS_TOP);
  r.costItems = [...list].sort(byCost).slice(0, ITEMS_TOP);
  r.more = Math.max(0, list.length - ITEMS_TOP);

  if (o.checksOn || o.checks.wake + o.checks.back > 0) {
    const avg = wakePrompts > 0 ? Math.round(wakeTokens / wakePrompts) : null;
    r.checks = { wake: o.checks.wake, back: o.checks.back, avg, saved: avg === null ? null : avg * o.checks.wake };
  }
  return r;
}
