// src/components/parts/Line.tsx — the picture of a chart part and of a stats spark: an area with a soft
// light, a line alone, or bars. The newest part is the bright one. The high and the low value stand at the
// right end of two hairlines. The points are [time, value] pairs from history (lib/parts seriesPoints):
// finite numbers only, in time order.
import type { ReactElement } from "react";
import type { ChartForm, Format } from "../../../server/widgets/parts";
import { barValues, formatValue } from "../../lib/parts";
import s from "./parts.module.css";

const W = 1000;
const H = 100;
// The area ends a little under the lowest value, so that value has a body too.
const FOOT = 14;
// With more points than this, straight pieces look the same as a curve.
const CURVE_MAX = 120;

// The decimals of the scale: enough to tell the high value from the low one, 6 at most.
export function scaleDigits(span: number): number {
  if (!(span > 0)) return 0;
  return Math.min(6, Math.max(0, Math.ceil(-Math.log10(span))));
}

const at = (x: number, y: number): string => `${x.toFixed(1)} ${y.toFixed(2)}`;

// The path through the points: a smooth line that never goes over or under two neighbours (monotone cubic).
export function linePath(p: [number, number][]): string {
  const n = p.length;
  if (n > CURVE_MAX) return p.map(([x, y], i) => `${i ? "L" : "M"}${at(x, y)}`).join("");
  const slope = p.slice(1).map(([x, y], i) => (y - p[i][1]) / (x - p[i][0] || 1));
  const tangent = p.map((_, i) => {
    const a = slope[Math.max(0, i - 1)] ?? 0;
    const b = slope[Math.min(n - 2, i)] ?? 0;
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  let d = `M${at(p[0][0], p[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const [x, y] = p[i];
    const [x2, y2] = p[i + 1];
    const h = (x2 - x) / 3;
    d += `C${at(x + h, y + tangent[i] * h)} ${at(x2 - h, y2 - tangent[i + 1] * h)} ${at(x2, y2)}`;
  }
  return d;
}

const pct = (n: number): string => `${Number(n.toFixed(2))}%`;

export function Line(p: {
  points: [number, number][];
  variant: "spark" | "chart";
  form?: ChartForm; // area when there is none
  hours?: number; // the window of the bars
  format?: Format;
  unit?: string;
  times?: [string, string]; // the first and the last time, under the line
}): ReactElement | null {
  const { points, form = "area" } = p;
  if (points.length < 1) return null;
  const bars = form === "bars" ? barValues(points, p.hours ?? 1) : null;
  const values = bars ? bars.filter((v) => v !== null) : points.map(([, v]) => v);
  // Bars stand on zero; a line uses the full height for its own high and low.
  let lo = bars ? 0 : Infinity;
  let hi = bars ? 0 : -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const flat = hi === lo;
  const y = (v: number): number => (flat ? H / 2 : H - ((v - lo) / (hi - lo)) * H);

  // The scale is a number or a percent; a percent counts its span in percent points.
  const format: Format = p.format === "percent" ? "percent" : "number";
  const k = format === "percent" ? 100 : 1;
  const digits = flat ? (Number.isInteger(hi * k) ? 0 : 2) : scaleDigits((hi - lo) * k);
  const text = (v: number): string => formatValue(v, { format, digits }, 0);
  const unit = p.unit === undefined || p.unit === "" ? "" : ` ${p.unit}`;

  return (
    <div className={`${s.line} ${p.variant === "chart" ? s.chart : s.spark}${flat ? ` ${bars ? s.zero : s.flat}` : ""}`}>
      <div className={s.plot}>
        {bars ? <Bars values={bars} y={flat ? () => H : y} /> : <Curve points={points} y={y} fill={form === "area"} />}
      </div>
      <div className={s.scale}>
        <span>{`${text(hi)}${unit}`}</span>
        {!flat && <span>{text(lo)}</span>}
      </div>
      {p.times && (
        <div className={s.times}>
          <span>{p.times[0]}</span>
          <span>{p.times[1]}</span>
        </div>
      )}
    </div>
  );
}

// The line, its light, the area under it, and the point on the last value.
function Curve({ points, y, fill }: { points: [number, number][]; y: (v: number) => number; fill: boolean }): ReactElement {
  const t0 = points[0][0];
  const [t1, last] = points[points.length - 1];
  // Inside the plot (0..W) even for points that are not in time order.
  const x = (t: number): number => (t1 === t0 ? W : Math.min(W, Math.max(0, ((t - t0) / (t1 - t0)) * W)));
  const d = linePath(points.map(([t, v]) => [x(t), y(v)]));
  const svg = (name: string | undefined, path: string, height = H): ReactElement => (
    <svg className={name} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" aria-hidden="true"><path d={path} /></svg>
  );
  return (
    <>
      {fill && svg(s.fill, `${d}L${W} ${H + FOOT}L${x(t0).toFixed(1)} ${H + FOOT}Z`, H + FOOT)}
      {svg(s.glow, d)}
      {svg(undefined, d)}
      <i className={s.end} style={{ top: pct(y(last)) }} />
    </>
  );
}

// One bar per step of the window, from zero, in the middle of its place: 68% of it and BAR_PX at most. The
// last one is the bright one.
const BAR_PX = 40;
function Bars({ values, y }: { values: (number | null)[]; y: (v: number) => number }): ReactElement {
  const step = 100 / values.length;
  return (
    <>
      {values.map((v, i) => v === null ? null : (
        <i
          key={i}
          className={[s.bar, v < 0 ? s.under : "", i === values.length - 1 ? s.now : ""].filter(Boolean).join(" ")}
          style={{ left: `max(${pct(step * (i + 0.16))}, ${pct(step * (i + 0.5))} - ${BAR_PX / 2}px)`, width: `min(${pct(step * 0.68)}, ${BAR_PX}px)`, height: pct(Math.abs(y(v) - y(0))), ...(v < 0 ? { top: pct(y(0)) } : { bottom: pct(H - y(0)) }) }}
        />
      ))}
    </>
  );
}
