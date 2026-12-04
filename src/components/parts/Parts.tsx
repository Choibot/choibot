// src/components/parts/Parts.tsx — the widget parts in the console look (look B): state, stats,
// chart, table, kv and text; the action parts (buttons, a form, the acts of a state part) come from
// ./Actions. A part reads its values from data.json (`from`) or from the layout
// (`value`); lib/parts turns each value into a view (text, tone, safe link). Every agent value is drawn
// as a React text node. A missing value shows the empty state of its part.
import type { CSSProperties, ReactElement } from "react";
import { isSegment, PARTS_CAPS, readFrom, type Format, type Part, type StatsItem, type TableColumn, type Tone, type Value } from "../../../server/widgets/parts";
import { cleanText, formatValue, keptColumns, seriesPoints, valueView, type LinkView, type ValueView } from "../../lib/parts";
import type { HistoryEntry } from "../../lib/widgets";
import { ButtonsBody, FormBody, NO_UI, StateActs, type ActUi } from "./Actions";
import { Line } from "./Line";
import s from "./parts.module.css";

export const NO_ROWS = "No rows yet";
export const NO_HISTORY = "No history yet";

// What a part reads: data.json, the history of data.json, and the clock; the action parts also the
// act ui of the view (none: their controls are off).
export type PartCtx = { data: unknown; history: HistoryEntry[]; now: number; act?: ActUi };
type Of<T extends Part["type"]> = Extract<Part, { type: T }>;

const pick = (o: { from?: string; value?: Value }, data: unknown): unknown => (o.from !== undefined ? readFrom(data, o.from) : o.value);
const timeText = (ms: number): string => formatValue(ms, { format: "time" }, 0);

// ---- shared pieces ----

function Label({ text, cap }: { text: string; cap: number }): ReactElement {
  return <div className={s.label}>{cleanText(text, cap)}</div>;
}

function Dot({ tone, place }: { tone: Tone; place: string }): ReactElement {
  return <i className={`${s.dot} ${s[`t_${tone}`]} ${place}`} aria-hidden="true" />;
}

// The text of a value: a link in a new tab when its address is safe, else plain text.
function ValueText({ view }: { view: ValueView }): ReactElement {
  if (!view.link) return <>{view.text}</>;
  return (
    <a className={s.link} href={view.link.href} target="_blank" rel="noopener noreferrer">
      {view.text}
    </a>
  );
}

// Where a link goes: the host and the path (no query), then a drawn mark.
function Address({ link, line }: { link: LinkView; line?: boolean }): ReactElement {
  const text = link.path === "/" ? link.host : link.host + link.path;
  const mark = (
    <svg className={s.arrow} viewBox="0 0 12 12" aria-hidden="true">
      <path d="M4 2.5h5.5V8M9.5 2.5 3 9" />
    </svg>
  );
  if (line) return <div className={s.addr}>{text}{mark}</div>;
  return <span className={`${s.addr} ${s.inlineAddr}`}>{text}{mark}</span>;
}

// A value inside a line (a table cell, a kv value, a text): the dot, the text, the address after it.
function InlineValue({ view }: { view: ValueView }): ReactElement {
  return (
    <>
      {view.tone && <Dot tone={view.tone} place={s.inlineDot} />}
      <ValueText view={view} />
      {view.link && <Address link={view.link} />}
    </>
  );
}

// ---- state ----

// slot: the place of the part in the view, the key of its confirm and of its result line.
export function StatePart({ part, ctx, slot = 0 }: { part: Of<"state">; ctx: PartCtx; slot?: number }): ReactElement {
  const view = valueView(pick(part, ctx.data), { cap: PARTS_CAPS.stateText }, ctx.now);
  const since = view.since === null ? "" : ` since ${timeText(view.since)}`;
  return (
    <>
      {part.title !== undefined && <Label text={part.title} cap={PARTS_CAPS.title} />}
      <div className={s.state}>
        {view.tone && <Dot tone={view.tone} place={s.stateDot} />}
        <span className={s.stateText}>{view.link ? <><ValueText view={view} />{since}</> : `${view.text}${since}`}</span>
      </div>
      {view.link && <Address link={view.link} line />}
      {part.acts !== undefined && <StateActs acts={part.acts} ui={ctx.act ?? NO_UI} slot={slot} />}
    </>
  );
}

// ---- stats ----

// A character that a font draws in its own colours: an emoji, a flag, a digit in a key.
const PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;

function Stat({ item, ctx }: { item: StatsItem; ctx: PartCtx }): ReactElement {
  const view = valueView(pick(item, ctx.data), { format: item.format, digits: item.digits, cap: PARTS_CAPS.cell }, ctx.now);
  const unit = item.unit === undefined ? "" : cleanText(item.unit, PARTS_CAPS.unit);
  const points = item.spark !== undefined && item.from !== undefined ? seriesPoints(ctx.history, item.from, item.spark, ctx.now).points : [];
  // --n and --u: the characters of the number and of its unit. The CSS sizes the number from them, so no
  // digit is cut.
  const fit = { "--n": Math.max(1, Array.from(view.text).length), "--u": unit === "" ? 0 : Array.from(unit).length + 1 } as CSSProperties;
  return (
    <div className={s.stat}>
      <Label text={item.label} cap={PARTS_CAPS.label} />
      <div className={s.numline}>
        <span className={s.num} style={fit}><span className={PICTURE.test(view.text) ? `${s.digits} ${s.plain}` : s.digits}>{view.text}</span></span>
        {unit !== "" && <span className={s.unit}>{unit}</span>}
      </div>
      {points.length > 0 && <Line points={points} variant="spark" format={item.format} />}
    </div>
  );
}

export function StatsPart({ part, ctx }: { part: Of<"stats">; ctx: PartCtx }): ReactElement {
  const kind = part.items.length > 1 ? s.multi : part.items[0]?.spark !== undefined ? s.sparked : s.single;
  return (
    <div className={`${s.stats} ${kind}`}>
      {part.items.map((item, i) => <Stat key={i} item={item} ctx={ctx} />)}
    </div>
  );
}

// ---- chart ----

export function ChartPart({ part, ctx }: { part: Of<"chart">; ctx: PartCtx }): ReactElement {
  const { points, first } = seriesPoints(ctx.history, part.from, part.hours, ctx.now);
  const unit = part.unit === undefined ? undefined : cleanText(part.unit, PARTS_CAPS.unit);
  return (
    <>
      {part.title !== undefined && <Label text={part.title} cap={PARTS_CAPS.title} />}
      {first === null
        ? <p className={s.empty}>{NO_HISTORY}</p>
        : <Line points={points} variant="chart" form={part.form} hours={part.hours} unit={unit} times={[timeText(first), timeText(points[points.length - 1][0])]} />}
    </>
  );
}

// ---- table ----

// A number with its bar: the part of the highest value of the column, in a groove. --k: the characters of
// the longest number, so the grooves of all rows have one length.
function BarValue({ view, share, chars }: { view: ValueView; share: number; chars: number }): ReactElement {
  return (
    <span className={s.barValue} style={{ "--k": chars } as CSSProperties}>
      <span className={s.groove} aria-hidden="true">{share > 0 && <i style={{ width: `${Math.round(share * 1000) / 10}%` }} />}</span>
      <span><InlineValue view={view} /></span>
    </span>
  );
}

export function TablePart({ part, ctx }: { part: Of<"table">; ctx: PartCtx }): ReactElement {
  const raw = readFrom(ctx.data, part.from);
  const rows: unknown[] = Array.isArray(raw) ? raw : [];
  const shown = rows.slice(0, PARTS_CAPS.tableRows);
  const more = rows.length - shown.length;
  // A column with a value format or a bar is right-aligned; `align` in the file wins, but not for a bar.
  // The head cell follows its column.
  const right = (col: TableColumn): boolean => !!col.bar || (col.align ? col.align === "right" : col.format !== undefined);
  const label = (col: { label?: string }): string => (col.label === undefined ? "" : cleanText(col.label, PARTS_CAPS.label));
  const views = shown.map((row) => part.columns.map((col) => valueView(readFrom(row, col.key), { format: col.format, cap: PARTS_CAPS.cell }, ctx.now)));
  // A short text column keeps one line; a longer text column takes the wrap (lib/parts keptColumns).
  const keep = keptColumns(part.columns.map((col, c) => ({ right: right(col), lens: [label(col), ...views.map((v) => v[c].text)].map((x) => [...x].length) })));
  // The highest value of each bar column; null: the column has no bar.
  const num = (row: unknown, col: TableColumn): number => {
    const v = readFrom(row, col.key);
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  };
  const tops = part.columns.map((col) => (col.bar ? shown.reduce<number>((top, row) => Math.max(top, num(row, col)), 0) : null));
  const chars = (c: number): number => views.reduce((n, row) => Math.max(n, [...row[c].text].length), 1);
  const share = (r: number, c: number): number => (tops[c] ? Math.max(0, num(shown[r], part.columns[c])) / tops[c] : 0);
  const cls = (col: TableColumn, c: number): string | undefined =>
    [right(col) ? s.right : "", col.format === "age" ? s.age : "", keep[c] ? s.keep : "", col.bar ? s.barCol : ""].filter(Boolean).join(" ") || undefined;
  return (
    <>
      {part.title !== undefined && <Label text={part.title} cap={PARTS_CAPS.title} />}
      {rows.length === 0 ? <p className={s.empty}>{NO_ROWS}</p> : (
        <>
          <div className={part.columns.length > 3 ? `${s.tableWrap} ${s.wide}` : s.tableWrap}>
            <table className={s.table}>
              <thead>
                <tr>
                  {part.columns.map((col, c) => (
                    <th key={c} className={right(col) ? s.right : keep[c] ? s.keep : undefined}>{label(col)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {views.map((row, r) => (
                  <tr key={r}>
                    {part.columns.map((col, c) => (
                      <td key={c} className={cls(col, c)}>
                        {col.bar ? <BarValue view={row[c]} share={share(r, c)} chars={chars(c)} /> : <InlineValue view={row[c]} />}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {more > 0 && <p className={s.more}>{`+${more} more`}</p>}
        </>
      )}
    </>
  );
}

// ---- kv ----

type KvRow = { label: string; value: unknown; format?: Format };

function kvRows(part: Of<"kv">, data: unknown): KvRow[] {
  if (part.items) return part.items.map((item) => ({ label: item.label, value: pick(item, data), format: item.format }));
  const from = part.from === undefined ? undefined : readFrom(data, part.from);
  if (from === null || typeof from !== "object" || Array.isArray(from)) return [];
  // The object's own keys that fit the segment rule, in the object's order.
  return Object.keys(from).filter(isSegment).map((key) => ({ label: key, value: (from as Record<string, unknown>)[key] }));
}

export function KvPart({ part, ctx }: { part: Of<"kv">; ctx: PartCtx }): ReactElement {
  const rows = kvRows(part, ctx.data);
  const shown = rows.slice(0, PARTS_CAPS.kvRows);
  const more = rows.length - shown.length;
  return (
    <>
      {part.title !== undefined && <Label text={part.title} cap={PARTS_CAPS.title} />}
      {rows.length === 0 ? <p className={s.empty}>{NO_ROWS}</p> : (
        <dl className={s.kv}>
          {shown.map((row, i) => (
            <div key={i} className={s.kvRow}>
              <dt>{cleanText(row.label, PARTS_CAPS.label)}</dt>
              <dd><InlineValue view={valueView(row.value, { format: row.format, cap: PARTS_CAPS.cell }, ctx.now)} /></dd>
            </div>
          ))}
        </dl>
      )}
      {more > 0 && <p className={s.more}>{`+${more} more`}</p>}
    </>
  );
}

// ---- text ----

export function TextPart({ part, ctx }: { part: Of<"text">; ctx: PartCtx }): ReactElement {
  const view = valueView(pick(part, ctx.data), { cap: PARTS_CAPS.text }, ctx.now);
  return <p className={part.style === "title" ? s.textTitle : s.textBody}><InlineValue view={view} /></p>;
}

// ---- one part by its type ----

export function PartBody({ part, ctx, slot = 0 }: { part: Part; ctx: PartCtx; slot?: number }): ReactElement {
  switch (part.type) {
    case "state": return <StatePart part={part} ctx={ctx} slot={slot} />;
    case "stats": return <StatsPart part={part} ctx={ctx} />;
    case "chart": return <ChartPart part={part} ctx={ctx} />;
    case "table": return <TablePart part={part} ctx={ctx} />;
    case "kv": return <KvPart part={part} ctx={ctx} />;
    case "text": return <TextPart part={part} ctx={ctx} />;
    case "buttons": return <ButtonsBody part={part} ui={ctx.act ?? NO_UI} slot={slot} />;
    // key: a new form (a new part in this slot) starts with its own defaults.
    case "form": return <FormBody key={JSON.stringify(part)} part={part} ui={ctx.act ?? NO_UI} slot={slot} />;
  }
}
