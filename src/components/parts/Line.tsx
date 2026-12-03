// src/components/parts/Line.tsx — the line of a chart part and of a stats spark: one SVG path in the ink
// colour, a dot on the last value, the high and the low value at its right end. No fill, no axis.
// The points are [time, value] pairs from history (lib/parts seriesPoints): finite numbers only, in time order.
import type { ReactElement } from "react";
import type { Format } from "../../../server/widgets/parts";
import { formatValue } from "../../lib/parts";
import s from "./parts.module.css";

const W = 1000;
const H = 100;

// The decimals of the scale: enough to tell the high value from the low one, 6 at most.
export function scaleDigits(span: number): number {
  if (!(span > 0)) return 0;
  return Math.min(6, Math.max(0, Math.ceil(-Math.log10(span))));
}

export function Line(p: {
  points: [number, number][];
  variant: "spark" | "chart";
  format?: Format;
  unit?: string;
  times?: [string, string]; // the first and the last time, under the line
}): ReactElement | null {
  const { points } = p;
  if (points.length < 1) return null;
  const t0 = points[0][0];
  const [t1, last] = points[points.length - 1];
  let lo = Infinity;
  let hi = -Infinity;
  for (const [, v] of points) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const flat = hi === lo;
  // Inside the plot (0..W) even for points that are not in time order.
  const x = (t: number): number => (t1 === t0 ? W : Math.min(W, Math.max(0, ((t - t0) / (t1 - t0)) * W)));
  const y = (v: number): number => (flat ? H / 2 : H - ((v - lo) / (hi - lo)) * H);
  const d = points.map(([t, v], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(v).toFixed(2)}`).join(" ");

  // The scale is a number or a percent; a percent counts its span in percent points.
  const format: Format = p.format === "percent" ? "percent" : "number";
  const k = format === "percent" ? 100 : 1;
  const digits = flat ? (Number.isInteger(hi * k) ? 0 : 2) : scaleDigits((hi - lo) * k);
  const text = (v: number): string => formatValue(v, { format, digits }, 0);
  const unit = p.unit === undefined || p.unit === "" ? "" : ` ${p.unit}`;

  return (
    <div className={`${s.line} ${p.variant === "chart" ? s.chart : s.spark}${flat ? ` ${s.flat}` : ""}`}>
      <div className={s.plot}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <path d={d} />
        </svg>
        <i className={s.end} style={{ top: `${Number(y(last).toFixed(2))}%` }} />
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
