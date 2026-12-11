// src/components/usage/UsagePage.tsx — the Usage page: how many tokens the agents used in the last
// 7 or 30 days, per day, per area, per model and per work item, and what the TypeSafe checks saved.
// A Tokens / Cost switch shows the same numbers as their cost at the API list prices (an estimate,
// never a bill); the page remembers the choice. The TypeSafe card stays in tokens.
// The numbers come from the server's day roll-up (server/tokens): numbers only, never a text.
// Each bar has two tones: new text (solid) and text read again from the cache (tint).
// Desktop: a 58 px head, the total card, and the other cards in two balanced columns.
// Phone: one column under the phone header.
"use client";
import { useState, type ReactNode } from "react";
import {
  chartTop, dayLabel, dayWords, fm, fmTick, fu, fuTick, trendWords, useTokens,
  type Amount, type AreaRow, type Checks, type Days, type Pair, type UsageReport,
} from "../../lib/tokens";
import { useRemembered, useScrollMemory, viewMemory } from "../../lib/viewCache";
import { LeadAvatar } from "../LeadAvatar";
import { PhoneHeader } from "../PhoneHeader";
import { ArrowDownIcon, ArrowUpIcon, ChevronIcon, DiamondIcon, HubIcon, PersonIcon } from "../SideIcons";
import s from "./Usage.module.css";

// What the numbers show: tokens, or their cost at the API prices.
type View = { cost: boolean; amt: (p: Pair) => Amount; f: (v: number) => string; tick: (v: number) => string };
const TOKENS: View = { cost: false, amt: (p) => p, f: fm, tick: fmTick };
const COST: View = { cost: true, amt: (p) => p.usd, f: fu, tick: fuTick };

const tot = (a: Amount) => a.nw + a.read;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const byView = <T extends Pair>(rows: T[], v: View): T[] => (v.cost ? [...rows].sort((a, b) => tot(b.usd) - tot(a.usd)) : rows);

// The words of the estimate, and of the tokens with no price.
function estimateWords(r: UsageReport): string {
  const rest = r.unpriced > 0 ? ` It does not include ${fm(r.unpriced)} tokens of models with no list price.` : "";
  return `It is an estimate at the API list prices. A subscription has a fixed price.${rest}`;
}

// A bar of two tones. Its length is the share of `max`; inside, new and read again by their size.
function Bar({ a, max }: { a: Amount; max: number }) {
  const w = max > 0 ? (tot(a) / max) * 100 : 0;
  return (
    <span className={s.hb} aria-hidden="true">
      <span className={s.hbi} style={{ width: `${Math.min(100, w).toFixed(2)}%` }}>
        {a.nw > 0 && <i className={s.n} style={{ flexGrow: a.nw }} />}
        {a.read > 0 && <i className={s.r} style={{ flexGrow: a.read }} />}
      </span>
    </span>
  );
}

// The value of a row. In cost: "no price" when all of its tokens are of models with no list price.
const Val = ({ p, v }: { p: Pair; v: View }) =>
  v.cost && p.unpriced > 0 && p.unpriced >= tot(p)
    ? <span className={`${s.val} ${s.none}`}>no price</span>
    : <span className={s.val}>{v.f(tot(v.amt(p)))}</span>;

function DayChart({ r, v }: { r: UsageReport; v: View }) {
  const [pick, setPick] = useState<string | null>(null);
  // In cost, a scale of at least 2 cents: a tick under a cent would read "<$0.01".
  const top = chartTop(Math.max(v.cost ? 0.02 : 0, ...r.perDay.map((d) => tot(v.amt(d)))));
  const many = r.perDay.length > 7;
  return (
    <div className={s.plot}>
      <div className={s.gl} style={{ bottom: "100%" }}><span>{v.tick(top)}</span></div>
      <div className={s.gl} style={{ bottom: "50%" }}><span>{v.tick(top / 2)}</span></div>
      <div className={`${s.gl} ${s.base}`} style={{ bottom: 0 }}><span>{v.cost ? "$0" : "0"}</span></div>
      <ol className={s.cols} data-many={many ? "" : undefined} aria-label={v.cost ? "Cost per day" : "Tokens per day"}>
        {r.perDay.map((d, i) => {
          const words = dayWords(d.day);
          const a = v.amt(d);
          const h = `${((tot(a) / top) * 100).toFixed(2)}%`;
          return (
            <li
              key={d.day} className={s.col} style={{ ["--h" as string]: h }} data-pick={pick === d.day ? "" : undefined}
              aria-label={`${words}: ${v.f(tot(a))} in all, ${v.f(a.nw)} new`}
              onClick={() => setPick((p) => (p === d.day ? null : d.day))}
            >
              <span className={s.bar}>
                {a.read > 0 && <i className={s.r} style={{ flexGrow: a.read }} />}
                {a.nw > 0 && <i className={s.n} style={{ flexGrow: a.nw }} />}
              </span>
              <span className={s.xl} aria-hidden="true">{dayLabel(d.day, i, r.days)}</span>
              <span className={s.tip} aria-hidden="true">
                <b>{words}</b>
                <span>{v.f(tot(a))} in all</span>
                <span><i className={`${s.sw} ${s.n}`} />{v.f(a.nw)} new</span>
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Hero({ r, v }: { r: UsageReport; v: View }) {
  const trend = v.cost ? trendWords(tot(r.usd), r.usdBefore, r.days) : trendWords(r.total, r.before, r.days);
  const a = v.amt(r);
  return (
    <section className={`${s.card} ${s.hero}`} aria-label={v.cost ? "Cost at API prices" : "Tokens used"}>
      <div className={s.sum}>
        <span className={s.lbl}>{v.cost ? "Cost at API prices" : "Tokens used"}</span>
        <span className={s.big}>{v.cost && <em>about</em>}{v.f(tot(a))}</span>
        {trend && (
          <span className={s.trend}>
            {trend.up === true ? <ArrowUpIcon /> : trend.up === false ? <ArrowDownIcon /> : null}{trend.text}
          </span>
        )}
        <div className={s.key}>
          <div className={s.kr}><i className={`${s.sw} ${s.n}`} /><span>New</span><b>{v.f(a.nw)}</b></div>
          <div className={s.kr}><i className={`${s.sw} ${s.r}`} /><span>Read again</span><b>{v.f(a.read)}</b></div>
          <p className={s.note} data-usage-note="">
            {v.cost ? estimateWords(r) : "Read again is text the model saw before. It costs much less than new text."}
          </p>
          {!v.cost && (
            <details className={s.kinds}>
              <summary><ChevronIcon />What counts as new</summary>
              <div className={s.kr}><span>Sent to the model</span><b>{fm(r.split.sent)}</b></div>
              <div className={s.kr}><span>Saved to the cache</span><b>{fm(r.split.cache)}</b></div>
              <div className={s.kr}><span>Written by the model</span><b>{fm(r.split.out)}</b></div>
            </details>
          )}
        </div>
      </div>
      <div className={s.chart}><DayChart r={r} v={v} /></div>
    </section>
  );
}

const FLAT: Record<Exclude<AreaRow["kind"], "area">, { name: string; icon: () => ReactNode }> = {
  master: { name: "Fleet master", icon: () => <DiamondIcon /> },
  coordinator: { name: "Coordinator", icon: () => <HubIcon /> },
  other: { name: "Other agents", icon: () => <PersonIcon /> },
};

function AreaLine({ a, max, v }: { a: AreaRow; max: number; v: View }) {
  if (a.kind !== "area" || !a.area) {
    const f = FLAT[a.kind === "area" ? "other" : a.kind];
    return (
      <div className={s.ar}>
        <span />
        <span className={s.it}>{f.icon()}</span>
        <span className={s.an}>{f.name}</span>
        <Bar a={v.amt(a)} max={max} />
        <Val p={a} v={v} />
      </div>
    );
  }
  const parts: [string, Pair][] = [];
  if (a.lead && tot(a.lead) > 0) parts.push(["Lead", a.lead]);
  if (a.workers && tot(a.workers) > 0) parts.push([plural(a.workers.n, "worker", "workers"), a.workers]);
  if (a.subs && tot(a.subs) > 0) parts.push(["Sub-agents", a.subs]);
  return (
    <details className={s.fold}>
      <summary className={s.ar}>
        <span className={s.chev}><ChevronIcon /></span>
        <LeadAvatar area={a.area} size={24} />
        <span className={s.an}>{a.area}</span>
        <Bar a={v.amt(a)} max={max} />
        <Val p={a} v={v} />
      </summary>
      <div className={s.subs}>
        {parts.map(([name, p]) => (
          <div key={name} className={`${s.ar} ${s.sub}`}>
            <span /><span />
            <span className={s.an}>{name}</span>
            <Bar a={v.amt(p)} max={max} />
            <Val p={p} v={v} />
          </div>
        ))}
      </div>
    </details>
  );
}

function Areas({ r, v }: { r: UsageReport; v: View }) {
  const max = Math.max(0, ...r.areas.map((a) => tot(v.amt(a))));
  return (
    <section className={s.card}>
      <h2 className={s.ct}>Areas</h2>
      {byView(r.areas, v).map((a, i) => <AreaLine key={a.area ?? `${a.kind}-${i}`} a={a} max={max} v={v} />)}
    </section>
  );
}

function Models({ r, v }: { r: UsageReport; v: View }) {
  const max = Math.max(0, ...r.models.map((m) => tot(v.amt(m))));
  return (
    <section className={s.card}>
      <h2 className={s.ct}>Models</h2>
      {byView(r.models, v).map((m) => (
        <div key={m.label} className={s.mr}>
          <span className={s.an}>{m.label}</span>
          <Bar a={v.amt(m)} max={max} />
          <Val p={m} v={v} />
        </div>
      ))}
    </section>
  );
}

function CheckCard({ c }: { c: Checks }) {
  return (
    <section className={s.card} data-usage-checks="">
      <h2 className={s.ct}>TypeSafe checks</h2>
      <div className={s.kv}><span>Wake-ups not needed</span><b>{c.wake}</b></div>
      <div className={s.kv}><span>Tickets sent back to fix</span><b>{c.back}</b></div>
      {c.wake > 0 && c.saved !== null && c.avg !== null && (
        <div className={`${s.kv} ${s.est}`}>
          <span>Tokens saved</span>
          <span className={s.ev}><em>about</em>{fm(c.saved)}</span>
          <span className={s.how}>{plural(c.wake, "wake-up", "wake-ups")} × {fm(c.avg)}, the average size of a wake-up</span>
        </div>
      )}
    </section>
  );
}

// The top work items of the unit: the server sends the top by tokens and the top by cost.
function Items({ r, v }: { r: UsageReport; v: View }) {
  const list = v.cost ? r.costItems : r.items;
  const max = Math.max(0, ...list.map((it) => tot(v.amt(it))));
  return (
    <section className={s.card}>
      <h2 className={s.ct}>Work items</h2>
      {list.map((it, i) => (
        <div key={`${i}-${it.title}`} className={s.wr}>
          <span className={s.wt}>{it.title}</span>
          <span className={s.wa}>{it.area && <><LeadAvatar area={it.area} size={12} />{it.area}</>}</span>
          <Bar a={v.amt(it)} max={max} />
          <Val p={it} v={v} />
        </div>
      ))}
      {r.more > 0 && <div className={s.more}>+{r.more} more</div>}
    </section>
  );
}

// The cards of a report with numbers. Under the total card, the cards flow in two columns that
// the browser balances by their height, in this order: no gap stays between two cards, with one
// area or with many.
export function UsageCards({ r, cost = false }: { r: UsageReport; cost?: boolean }) {
  const v = cost ? COST : TOKENS;
  return (
    <div className={s.grid}>
      <Hero r={r} v={v} />
      <div className={s.flow}>
        <Areas r={r} v={v} />
        <Models r={r} v={v} />
        {r.checks && <CheckCard c={r.checks} />}
        {r.items.length > 0 && <Items r={r} v={v} />}
      </div>
    </div>
  );
}

// What the page shows: the cards, or one line when there is nothing to show yet.
export function UsageBody({ report, why, days, cost = false }: {
  report: UsageReport | null; why: "needs-pairing" | "failed" | null; days: Days; cost?: boolean;
}) {
  const lone = (text: string) => <p className={s.lone} role="status">{text}</p>;
  if (!report) {
    if (why === "needs-pairing") return lone("This page is for a paired device. Add this device in Settings, under Devices.");
    if (why === "failed") return lone("Your server did not answer. The page tries again.");
    return null;
  }
  if (report.state === "first") return lone("The tokens of past work are being counted. The numbers show in a minute or two.");
  if (report.total === 0) return lone(`No tokens were used in the last ${days} days.`);
  return <UsageCards r={report} cost={cost} />;
}

const daysSeen = viewMemory<Days>(1);
const unitSeen = viewMemory<boolean>(1);

export function UsagePage({ onBack }: { onBack?: () => void }) {
  const [days, setDays] = useRemembered<Days>(daysSeen, "days", 7);
  const [cost, setCost] = useRemembered<boolean>(unitSeen, "cost", false);
  const { report, why } = useTokens(days);
  const scroll = useScrollMemory<HTMLDivElement>("usage");
  const seg = (
    <>
      <div className={s.seg} role="group" aria-label="Days shown">
        <button type="button" aria-pressed={days === 7} onClick={() => setDays(7)}>7 days</button>
        <button type="button" aria-pressed={days === 30} onClick={() => setDays(30)}>30 days</button>
      </div>
      <div className={s.seg} role="group" aria-label="Numbers shown">
        <button type="button" aria-pressed={!cost} onClick={() => setCost(false)}>Tokens</button>
        <button type="button" aria-pressed={cost} onClick={() => setCost(true)}>Cost</button>
      </div>
    </>
  );
  return (
    <div className={s.root} data-usage-page="" data-phone={onBack ? "" : undefined}>
      {onBack ? <PhoneHeader onBack={onBack} title="Usage" right={<div className={s.segs}>{seg}</div>} /> : (
        <div className={s.head}>
          <h1 className={s.h1}>Usage</h1>
          {seg}
        </div>
      )}
      <div className={s.body} ref={scroll.ref} onScroll={scroll.onScroll}>
        <UsageBody report={report} why={why} days={days} cost={cost} />
      </div>
    </div>
  );
}
