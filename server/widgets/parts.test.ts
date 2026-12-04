import { describe, it, expect } from "vitest";
import {
  PARTS_CAPS,
  NOT_SHOWN,
  PART_NOT_SHOWN,
  isFromPath,
  isSegment,
  readFrom,
  checkParts,
  checkPartsText,
  firstProblem,
  argsProblem,
  BAD_CHAR_TEXT,
  isActionName,
  ACTION_NAME_RE,
  declaredActions,
  type CheckedParts,
  type PartSlot,
} from "./parts.js";
import { WIDGET_ID_RE } from "./paths.js";

// The B2 example of the spec ("Look B").
const B_EXAMPLE = {
  layout: { columns: 4 },
  parts: [
    { type: "state", from: "state", acts: [{ label: "Restart", action: "restart" }] },
    { type: "stats", items: [{ label: "Processed", from: "processed" }] },
    { type: "stats", items: [{ label: "Skipped", from: "skipped" }] },
    { type: "stats", items: [{ label: "Failed", from: "failed" }] },
    { type: "stats", span: 2, items: [{ label: "Balance, last 6 h", from: "balance", unit: "USD", digits: 2, spark: 6 }] },
    { type: "state", span: 2, from: "pr" },
    {
      type: "table",
      span: 4,
      title: "Readings",
      from: "readings",
      columns: [
        { key: "name" },
        { key: "value", label: "Value", align: "right" },
        { key: "at", label: "Age", format: "age" },
      ],
    },
  ],
};

function ok(c: CheckedParts): Extract<CheckedParts, { ok: true }> {
  if (!c.ok) throw new Error(`file wrong: ${c.problem}`);
  return c;
}

// One part in a file (with an optional layout); returns its slot.
function slot(part: unknown, layout?: unknown): PartSlot {
  const raw = layout === undefined ? { parts: [part] } : { layout, parts: [part] };
  return ok(checkParts(raw)).parts[0];
}

function problemOf(part: unknown, layout?: unknown): string {
  const s = slot(part, layout);
  if (s.ok) throw new Error("part was accepted");
  return s.problem;
}

function fileProblem(raw: unknown): string {
  const c = checkParts(raw);
  if (c.ok) throw new Error("file was accepted");
  return c.problem;
}

const stat = (item: Record<string, unknown>) => ({ type: "stats", items: [item] });

describe("constants", () => {
  it("has the spec's caps and fixed lines", () => {
    expect(PARTS_CAPS).toEqual({
      bytes: 65536, parts: 24, columns: 4, span: 4, stateText: 80, statsItems: 4, label: 40, unit: 8, digits: 6,
      hours: 168, chartPoints: 500, tableColumns: 6, tableRows: 50, cell: 80, kvRows: 12, text: 300, title: 40,
      buttons: 3, actionLabel: 24, acts: 2, argsKeys: 8, argText: 100, argsBytes: 2048, formFields: 6, options: 12,
      optionText: 40, fieldLabel: 40, fieldText: 200,
    });
    expect(NOT_SHOWN).toBe("This widget cannot be shown.");
    expect(PART_NOT_SHOWN).toBe("This part cannot be shown.");
  });
});

describe("from grammar", () => {
  it("accepts names and indexes, up to 4 segments", () => {
    for (const good of ["a", "a.b.0.c", "A_b-9", "x".repeat(64), "0", "999", "a.10.b"]) {
      expect(isFromPath(good)).toBe(true);
    }
  });
  it("refuses the proto names, depth 5, empty or bad segments, bad indexes and non-strings", () => {
    for (const bad of [
      "__proto__", "a.constructor", "prototype", "a.b.c.d.e", "a..b", "a b", "1000", "01", "x".repeat(65),
      "", ".a", "a.", "a/b", "a.b.__proto__", 5, null, undefined,
    ]) {
      expect(isFromPath(bad)).toBe(false);
    }
  });
  it("isSegment is the one-segment rule", () => {
    for (const good of ["name", "0", "999", "a-b_C"]) expect(isSegment(good)).toBe(true);
    for (const bad of ["a.b", "", "1000", "01", "__proto__", "constructor", "prototype", "a b", "x".repeat(65), 0]) {
      expect(isSegment(bad)).toBe(false);
    }
  });
});

describe("readFrom", () => {
  it("reads nested objects and array elements", () => {
    expect(readFrom({ a: [{ b: 2 }] }, "a.0.b")).toBe(2);
    expect(readFrom({ a: { b: { c: { d: "x" } } } }, "a.b.c.d")).toBe("x");
    expect(readFrom([7, 8], "1")).toBe(8);
  });
  it("an index on a plain object reads the own key of the same text", () => {
    expect(readFrom({ a: { 0: 5 } }, "a.0")).toBe(5);
  });
  it("gives undefined for a missing element, a name on an array and a step into a non-object", () => {
    expect(readFrom({ a: [1] }, "a.3")).toBeUndefined();
    expect(readFrom({ a: [1] }, "a.length")).toBeUndefined();
    expect(readFrom({ a: 1 }, "a.b")).toBeUndefined();
    expect(readFrom({ a: null }, "a.b")).toBeUndefined();
    expect(readFrom("abc", "length")).toBeUndefined();
    expect(readFrom(undefined, "a")).toBeUndefined();
  });
  it("reads own properties only", () => {
    expect(readFrom(Object.create({ x: 1 }), "x")).toBeUndefined();
    expect(readFrom({}, "toString")).toBeUndefined();
    expect(readFrom({}, "hasOwnProperty")).toBeUndefined();
  });
  it("gives undefined for a path that breaks the grammar", () => {
    expect(readFrom({ constructor: 1 }, "constructor")).toBeUndefined();
    expect(readFrom({ a: { b: { c: { d: { e: 1 } } } } }, "a.b.c.d.e")).toBeUndefined();
    expect(readFrom({ "01": 1 }, "01")).toBeUndefined();
  });
});

describe("unknown fields", () => {
  it("refuses an unknown field on a part, names it, and keeps the other parts", () => {
    const c = ok(checkParts({ parts: [stat({ label: "A", value: 1 }), { ...stat({ label: "B", value: 2 }), color: "red" }] }));
    expect(c.parts[0].ok).toBe(true);
    expect(c.parts[1].ok).toBe(false);
    expect(firstProblem(c)).toBe('part 2 (stats): unknown field "color"');
  });
  it("refuses an unknown field in an item, a column and a value object", () => {
    expect(problemOf(stat({ label: "A", value: 1, color: "red" }))).toBe('part 1 (stats): items.0: unknown field "color"');
    expect(problemOf({ type: "table", from: "t", columns: [{ key: "a", width: 3 }] })).toMatch(/columns\.0: unknown field "width"/);
    expect(problemOf({ type: "state", value: { text: "x", color: "red" } })).toMatch(/value: unknown field "color"/);
  });
  it("refuses a __proto__ key from JSON", () => {
    const c = ok(checkPartsText('{"parts":[{"type":"text","value":"x","__proto__":{"span":1}}]}'));
    expect(firstProblem(c)).toBe("part 1 (text): unknown field");
  });
  it("names an unknown field only when it fits the segment rule", () => {
    const key = "a\nb\u202ec";
    const c = ok(checkPartsText(JSON.stringify({ parts: [{ type: "text", value: "x", [key]: 1 }] })));
    const problem = firstProblem(c) ?? "";
    expect(problem).toBe("part 1 (text): unknown field");
    expect(problem).not.toMatch(/[\n\u202e]/);
    expect(fileProblem({ parts: [], ["x".repeat(65)]: 1 })).toBe("parts.json: unknown field");
  });
  it("refuses a top-level field other than layout and parts", () => {
    expect(fileProblem({ style: {}, parts: [] })).toBe('parts.json: unknown field "style"');
  });
});

describe("file caps and shape", () => {
  it("refuses a text over 64 KB, counted in bytes", () => {
    const base = '{"parts":[]}';
    expect(checkPartsText(base + " ".repeat(65536 - base.length)).ok).toBe(true);
    const over = checkPartsText(base + " ".repeat(65537 - base.length));
    expect(over).toEqual({ ok: false, problem: "parts.json: over 64 KB" });
    // 40 000 characters, 80 000 bytes.
    const wide = checkPartsText(`{"parts":[{"type":"text","value":"${"é".repeat(40000)}"}]}`);
    expect(wide.ok ? "" : wide.problem).toMatch(/64 KB/);
  });
  it("refuses more than 24 parts and accepts 24", () => {
    const parts = (n: number) => Array.from({ length: n }, () => ({ type: "text", value: "x" }));
    expect(ok(checkParts({ parts: parts(24) })).parts).toHaveLength(24);
    expect(fileProblem({ parts: parts(25) })).toMatch(/^parts\.json: parts: /);
  });
  it("refuses a missing file, a text that is not JSON and a value that is not an object", () => {
    expect(checkPartsText(null)).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect(checkPartsText("nope")).toEqual({ ok: false, problem: "parts.json: not JSON" });
    for (const text of ["[]", "null", '"nope"', "5"]) {
      expect(checkPartsText(text)).toEqual({ ok: false, problem: "parts.json: not an object" });
    }
    expect(fileProblem(null)).toBe("parts.json: not an object");
    expect(fileProblem([])).toBe("parts.json: not an object");
  });
  it("refuses a missing parts list or one that is not a list", () => {
    expect(fileProblem({})).toBe("parts.json: parts: missing");
    expect(fileProblem({ parts: {} })).toBe("parts.json: parts: not a list");
  });
  it("accepts an empty parts list with 1 column", () => {
    expect(checkParts({ parts: [] })).toEqual({ ok: true, columns: 1, parts: [] });
  });
});

describe("layout and span (Look B)", () => {
  it("refuses a layout with columns out of 1-4, another field or the wrong shape", () => {
    expect(fileProblem({ layout: { columns: 5 }, parts: [] })).toBe("parts.json: layout.columns: over 4");
    expect(fileProblem({ layout: { columns: 0 }, parts: [] })).toBe("parts.json: layout.columns: under 1");
    expect(fileProblem({ layout: { columns: 1.5 }, parts: [] })).toMatch(/layout\.columns: /);
    expect(fileProblem({ layout: { columns: 2, gap: 1 }, parts: [] })).toBe('parts.json: layout: unknown field "gap"');
    expect(fileProblem({ layout: {}, parts: [] })).toBe("parts.json: layout.columns: missing");
    expect(fileProblem({ layout: null, parts: [] })).toBe("parts.json: layout: not an object");
  });
  it("gives the layout's columns", () => {
    expect(ok(checkParts({ layout: { columns: 3 }, parts: [] })).columns).toBe(3);
  });
  it("refuses a span over the columns (no layout = 1 column)", () => {
    expect(problemOf({ type: "text", value: "x", span: 2 })).toBe("part 1 (text): span: over layout.columns (1)");
    expect(problemOf({ type: "text", value: "x", span: 3 }, { columns: 2 })).toMatch(/^part 1 \(text\): span: /);
  });
  it("accepts span 4 in 4 columns and refuses a span that is not an integer 1-4", () => {
    expect(slot({ type: "text", value: "x", span: 4 }, { columns: 4 }).ok).toBe(true);
    for (const span of [0, 5, 1.5, "2", null]) {
      expect(problemOf({ type: "text", value: "x", span }, { columns: 4 })).toMatch(/span: /);
    }
  });
  it("a wrong part keeps its own span when it fits, else 1", () => {
    expect(slot({ type: "text", span: 3 }, { columns: 4 })).toMatchObject({ ok: false, span: 3 });
    expect(slot({ type: "text", value: "x", span: 3 }, { columns: 2 })).toMatchObject({ ok: false, span: 1 });
    expect(slot({ type: "nope", span: 9 }, { columns: 4 })).toMatchObject({ ok: false, span: 1 });
    expect(slot(5, { columns: 4 })).toMatchObject({ ok: false, span: 1 });
  });
  it("a spark needs a stats part with 1 item and from, and 1-168 hours", () => {
    const two = { type: "stats", items: [{ label: "A", from: "a", spark: 6 }, { label: "B", from: "b" }] };
    expect(problemOf(two)).toBe("part 1 (stats): items.0.spark: only in a stats part with 1 item");
    expect(problemOf(stat({ label: "A", value: 5, spark: 6 }))).toBe("part 1 (stats): items.0.spark: needs from, not value");
    expect(problemOf(stat({ label: "A", from: "a", spark: 169 }))).toBe("part 1 (stats): items.0.spark: over 168");
    expect(problemOf(stat({ label: "A", from: "a", spark: 0 }))).toMatch(/items\.0\.spark: /);
    expect(problemOf(stat({ label: "A", from: "a", spark: 1.5 }))).toMatch(/items\.0\.spark: /);
    expect(slot(stat({ label: "A", from: "a", spark: 6 })).ok).toBe(true);
  });
});

describe("part types", () => {
  it("refuses an unknown type and names the known ones", () => {
    expect(problemOf({ type: "button", items: [{ label: "Go", action: "go" }] })).toBe(
      "part 1 (?): type: not one of state, stats, chart, table, kv, text, buttons, form",
    );
  });
  it("refuses a missing type, a type that is not text, and prototype names as types", () => {
    expect(problemOf({ value: "x" })).toBe("part 1 (?): type: missing");
    expect(problemOf({ type: 5 })).toMatch(/^part 1 \(\?\): type: /);
    for (const type of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(problemOf({ type, value: "x" })).toMatch(/^part 1 \(\?\): type: not one of /);
    }
  });
  it("refuses a part that is not an object", () => {
    for (const p of [5, "text", null, [{ type: "text", value: "x" }]]) {
      expect(problemOf(p)).toBe("part 1 (?): not an object");
    }
  });
});

describe("from and value", () => {
  it("state, text, a stats item and a kv item need one of from and value", () => {
    expect(problemOf({ type: "state" })).toBe("part 1 (state): needs from or value");
    expect(problemOf({ type: "state", from: "s", value: "x" })).toBe("part 1 (state): use from or value, not both");
    expect(problemOf({ type: "text" })).toBe("part 1 (text): needs from or value");
    expect(problemOf({ type: "text", from: "s", value: "x" })).toBe("part 1 (text): use from or value, not both");
    expect(problemOf(stat({ label: "A" }))).toBe("part 1 (stats): items.0: needs from or value");
    expect(problemOf(stat({ label: "A", from: "a", value: 1 }))).toBe("part 1 (stats): items.0: use from or value, not both");
    expect(problemOf({ type: "kv", items: [{ label: "A" }] })).toBe("part 1 (kv): items.0: needs from or value");
    expect(problemOf({ type: "kv", items: [{ label: "A", from: "a", value: 1 }] })).toBe(
      "part 1 (kv): items.0: use from or value, not both",
    );
  });
  it("chart and table need from", () => {
    expect(problemOf({ type: "chart", hours: 6 })).toBe("part 1 (chart): from: missing");
    expect(problemOf({ type: "table", columns: [{ key: "a" }] })).toBe("part 1 (table): from: missing");
  });
  it("kv needs one of items and from", () => {
    expect(problemOf({ type: "kv" })).toBe("part 1 (kv): needs items or from");
    expect(problemOf({ type: "kv", from: "o", items: [{ label: "A", value: 1 }] })).toBe("part 1 (kv): use items or from, not both");
    expect(slot({ type: "kv", from: "o" }).ok).toBe(true);
    expect(slot({ type: "kv", title: "Info", items: [{ label: "A", value: 1, format: "number" }] }).ok).toBe(true);
  });
  it("refuses a from that breaks the grammar and a table key that is not one segment", () => {
    expect(problemOf({ type: "state", from: "a..b" })).toBe("part 1 (state): from: not a valid path");
    expect(problemOf({ type: "chart", from: "__proto__", hours: 1 })).toBe("part 1 (chart): from: not a valid path");
    expect(problemOf({ type: "table", from: "t", columns: [{ key: "a.b" }] })).toBe("part 1 (table): columns.0.key: not a valid key");
  });
});

describe("caps", () => {
  it("stats has 1-4 items", () => {
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `L${i}`, value: i }));
    expect(problemOf({ type: "stats", items: [] })).toBe("part 1 (stats): items: empty");
    expect(problemOf({ type: "stats", items: items(5) })).toBe("part 1 (stats): items: more than 4 items");
    expect(slot({ type: "stats", items: items(4) }).ok).toBe(true);
  });
  it("a label, a title and kv items are not empty", () => {
    expect(problemOf(stat({ label: "", value: 1 }))).toBe("part 1 (stats): items.0.label: empty");
    expect(problemOf({ type: "kv", items: [{ label: "", value: 1 }] })).toBe("part 1 (kv): items.0.label: empty");
    for (const part of [
      { type: "state", value: "x", title: "" },
      { type: "chart", from: "c", hours: 1, title: "" },
      { type: "table", from: "t", columns: [{ key: "a" }], title: "" },
      { type: "kv", from: "o", title: "" },
    ]) {
      expect(problemOf(part)).toBe(`part 1 (${part.type}): title: empty`);
    }
    expect(problemOf({ type: "kv", items: [] })).toBe("part 1 (kv): items: empty");
  });
  it("label and title up to 40, unit up to 8", () => {
    expect(problemOf(stat({ label: "x".repeat(41), value: 1 }))).toBe("part 1 (stats): items.0.label: over 40 characters");
    expect(slot(stat({ label: "x".repeat(40), value: 1, unit: "x".repeat(8) })).ok).toBe(true);
    expect(problemOf(stat({ label: "A", value: 1, unit: "x".repeat(9) }))).toBe("part 1 (stats): items.0.unit: over 8 characters");
    expect(problemOf({ type: "state", value: "x", title: "x".repeat(41) })).toBe("part 1 (state): title: over 40 characters");
    expect(problemOf({ type: "table", from: "t", columns: [{ key: "a", label: "x".repeat(41) }] })).toMatch(/columns\.0\.label: over 40/);
  });
  it("digits is an integer 0-6", () => {
    expect(slot(stat({ label: "A", value: 1, digits: 0 })).ok).toBe(true);
    expect(slot(stat({ label: "A", value: 1, digits: 6 })).ok).toBe(true);
    expect(problemOf(stat({ label: "A", value: 1, digits: 7 }))).toBe("part 1 (stats): items.0.digits: over 6");
    expect(problemOf(stat({ label: "A", value: 1, digits: 1.5 }))).toBe("part 1 (stats): items.0.digits: not a whole number");
    expect(problemOf(stat({ label: "A", value: 1, digits: -1 }))).toBe("part 1 (stats): items.0.digits: under 0");
  });
  it("chart form is one of the three; a table column can have a bar", () => {
    for (const form of ["area", "bars", "line"]) expect(slot({ type: "chart", from: "c", hours: 6, form }).ok).toBe(true);
    expect(problemOf({ type: "chart", from: "c", hours: 6, form: "pie" })).toBe("part 1 (chart): form: not one of area, bars, line");
    expect(slot({ type: "table", from: "t", columns: [{ key: "a", bar: true }] }).ok).toBe(true);
    expect(problemOf({ type: "table", from: "t", columns: [{ key: "a", bar: "yes" }] })).toMatch(/^part 1 \(table\): columns\.0\.bar: /);
  });

  it("chart hours is an integer 1-168", () => {
    expect(slot({ type: "chart", from: "c", hours: 168, title: "T", unit: "USD" }).ok).toBe(true);
    expect(problemOf({ type: "chart", from: "c", hours: 169 })).toBe("part 1 (chart): hours: over 168");
    expect(problemOf({ type: "chart", from: "c", hours: 0 })).toBe("part 1 (chart): hours: under 1");
    expect(problemOf({ type: "chart", from: "c" })).toBe("part 1 (chart): hours: missing");
  });
  it("table has 1-6 columns", () => {
    const cols = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${i}` }));
    expect(slot({ type: "table", from: "t", columns: cols(6) }).ok).toBe(true);
    expect(problemOf({ type: "table", from: "t", columns: cols(7) })).toBe("part 1 (table): columns: more than 6 items");
    expect(problemOf({ type: "table", from: "t", columns: [] })).toBe("part 1 (table): columns: empty");
  });
  it("kv has up to 12 items", () => {
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `L${i}`, value: i }));
    expect(slot({ type: "kv", items: items(12) }).ok).toBe(true);
    expect(problemOf({ type: "kv", items: items(13) })).toBe("part 1 (kv): items: more than 12 items");
  });
  it("a string value and the text of a value object up to 300, an href up to 2048", () => {
    expect(slot({ type: "text", value: "x".repeat(300) }).ok).toBe(true);
    expect(problemOf({ type: "text", value: "x".repeat(301) })).toBe("part 1 (text): value: over 300 characters");
    expect(problemOf({ type: "state", value: { text: "x".repeat(301) } })).toBe("part 1 (state): value.text: over 300 characters");
    const href = (n: number) => "https://a.example/" + "x".repeat(n - 18);
    expect(slot({ type: "state", value: { text: "PR", href: href(2048) } }).ok).toBe(true);
    expect(problemOf({ type: "state", value: { text: "PR", href: href(2049) } })).toBe("part 1 (state): value.href: over 2048 characters");
  });
});

describe("values", () => {
  it("accepts a string, a number and a full value object", () => {
    expect(slot({ type: "text", value: 42, style: "title" }).ok).toBe(true);
    const v = { text: "Running", tone: "run", href: "https://github.com/o/r/pull/1", at: 1764600000000, since: "2026-12-01T09:12:00Z" };
    expect(slot({ type: "state", title: "Job", value: v }).ok).toBe(true);
    expect(slot({ type: "state", value: { at: "2026-12-01T09:12:00.123+01:00" } }).ok).toBe(true);
  });
  it("a time in an ISO string needs a zone and at most 3 digits of fraction; a date alone is fine", () => {
    for (const at of ["2026-12-01", "2026-12-01T09:12Z", "2026-12-01T09:12:00-05:00", "2026-12-01T09:12:00.1Z"]) {
      expect(slot({ type: "state", value: { text: "x", at } }).ok).toBe(true);
    }
    for (const at of ["2026-12-01T09:12:00.123456", "2026-12-01T09:12", "2026-12-01T09:12:00", "2026-12-01T09:12:00.1234Z"]) {
      expect(problemOf({ type: "state", value: { text: "x", at } })).toBe("part 1 (state): value.at: not an ms number or ISO time");
    }
  });
  it("refuses a literal number value that is not finite", () => {
    const c = ok(checkPartsText('{"parts":[{"type":"text","value":1e999},{"type":"stats","items":[{"label":"A","value":-1e999}]}]}'));
    expect(c.parts.map((s) => (s.ok ? "ok" : s.problem))).toEqual([
      "part 1 (text): value: not a finite number",
      "part 2 (stats): items.0.value: not a finite number",
    ]);
  });
  it("refuses a value of another type", () => {
    for (const value of [true, null, [1]]) {
      expect(problemOf({ type: "text", value })).toBe("part 1 (text): value: not text, a number or an object");
    }
  });
  it("refuses a tone, a format, an align and a style out of their lists", () => {
    expect(problemOf({ type: "state", value: { tone: "red" } })).toBe("part 1 (state): value.tone: not one of ok, warn, err, run, idle");
    expect(problemOf({ type: "state", value: { tone: 5 } })).toBe("part 1 (state): value.tone: not one of ok, warn, err, run, idle");
    expect(problemOf(stat({ label: "A", value: 1, format: "money" }))).toBe(
      "part 1 (stats): items.0.format: not one of number, percent, age, time",
    );
    expect(problemOf({ type: "table", from: "t", columns: [{ key: "a", align: "center" }] })).toBe(
      "part 1 (table): columns.0.align: not one of left, right",
    );
    expect(problemOf({ type: "text", value: "x", style: "huge" })).toBe("part 1 (text): style: not one of title, body");
  });
  it("href is https only", () => {
    for (const href of ["http://a.example/", "javascript:alert(1)", "//a.example/x", "https//x", " https://a.example/"]) {
      expect(problemOf({ type: "state", value: { text: "x", href } })).toBe("part 1 (state): value.href: not an https link");
    }
  });
  it("at and since are an ms number or an ISO time", () => {
    for (const at of ["yesterday", "2026-13-45", "2026-12-01 09:12", true, 1e999]) {
      expect(problemOf({ type: "state", value: { text: "x", at } })).toMatch(/^part 1 \(state\): value\.at: /);
    }
    expect(problemOf({ type: "state", value: { text: "x", since: "soon" } })).toBe(
      "part 1 (state): value.since: not an ms number or ISO time",
    );
  });
  it("refuses a field of the wrong type with a plain reason", () => {
    expect(problemOf({ type: "state", from: 5 })).toBe("part 1 (state): from: not text");
    expect(problemOf({ type: "stats", items: {} })).toBe("part 1 (stats): items: not a list");
    expect(problemOf({ type: "stats", items: [5] })).toBe("part 1 (stats): items.0: not an object");
  });
});

describe("the B example", () => {
  it("is accepted: 4 columns, 7 slots, all ok, parts kept as written", () => {
    const c = ok(checkPartsText(JSON.stringify(B_EXAMPLE)));
    expect(c.columns).toBe(4);
    expect(c.parts).toHaveLength(7);
    expect(c.parts.every((s) => s.ok)).toBe(true);
    expect(c.parts.map((s) => (s.ok ? s.part : null))).toEqual(B_EXAMPLE.parts);
    expect(firstProblem(c)).toBeNull();
  });
});

describe("firstProblem", () => {
  it("gives the file problem, else the first wrong part, else null", () => {
    expect(firstProblem(checkPartsText("nope"))).toBe("parts.json: not JSON");
    const c = checkParts({
      parts: [
        { type: "text", value: "ok" },
        stat({ label: "x".repeat(41), value: 1 }),
        { type: "chart", from: "c" },
      ],
    });
    expect(firstProblem(c)).toBe("part 2 (stats): items.0.label: over 40 characters");
    expect(firstProblem(checkParts({ parts: [{ type: "text", value: "ok" }] }))).toBeNull();
  });
});

// ---- actions: buttons, form and state acts ----

const btn = (item: Record<string, unknown>) => ({ type: "buttons", items: [item] });
const field = (f: Record<string, unknown>) => ({ type: "form", action: "deploy", submit: "Deploy", fields: [f] });

describe("action names", () => {
  it("follow the widget-id rule", () => {
    for (const name of ["restart", "a", "deploy-staging", "clear_cache", "x".repeat(48), "0go", "Restart", "a.b", "-x", "x".repeat(49), "", "a b"]) {
      expect(isActionName(name), name).toBe(WIDGET_ID_RE.test(name));
    }
    expect(isActionName(5)).toBe(false);
  });
  it("the copied regex is the one of paths.ts", () => {
    expect(ACTION_NAME_RE.source).toBe(WIDGET_ID_RE.source);
    expect(ACTION_NAME_RE.flags).toBe(WIDGET_ID_RE.flags);
  });
});

describe("buttons", () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `Run ${i}`, action: `run-${i}` }));
  it("has 1-3 items", () => {
    for (const n of [1, 2, 3]) expect(slot({ type: "buttons", items: items(n) }).ok).toBe(true);
    expect(problemOf({ type: "buttons", items: [] })).toBe("part 1 (buttons): items: empty");
    expect(problemOf({ type: "buttons", items: items(4) })).toBe("part 1 (buttons): items: more than 3 items");
    expect(problemOf({ type: "buttons" })).toBe("part 1 (buttons): items: missing");
  });
  it("takes a title, a span and args", () => {
    const part = { type: "buttons", title: "Tools", span: 2, items: [{ label: "Deploy", action: "deploy", args: { env: "staging", n: 2, dry: true } }] };
    expect(slot(part, { columns: 2 })).toEqual({ ok: true, part });
  });
  it("a label is 1-24 characters", () => {
    expect(slot(btn({ label: "x".repeat(24), action: "go" })).ok).toBe(true);
    expect(problemOf(btn({ label: "x".repeat(25), action: "go" }))).toBe("part 1 (buttons): items.0.label: over 24 characters");
    expect(problemOf(btn({ label: "", action: "go" }))).toBe("part 1 (buttons): items.0.label: empty");
  });
  it("refuses a console verb in a label and names the word", () => {
    expect(problemOf(btn({ label: "Merge", action: "go" }))).toBe('part 1 (buttons): items.0.label: the console uses the word "merge"');
    expect(problemOf(btn({ label: "Sign in", action: "go" }))).toBe('part 1 (buttons): items.0.label: the console uses the word "sign in"');
  });
  it("refuses a label with a word that mixes scripts", () => {
    expect(problemOf(btn({ label: "Rеstart", action: "go" }))).toBe("part 1 (buttons): items.0.label: a word mixes scripts");
  });
  it("an action follows the widget-id rule and has no console verb", () => {
    for (const action of ["Restart", "a.b", "../x", "", "x".repeat(49)]) {
      expect(problemOf(btn({ label: "Go", action }))).toBe("part 1 (buttons): items.0.action: not a valid action name");
    }
    expect(problemOf(btn({ label: "Go" }))).toBe("part 1 (buttons): items.0.action: missing");
    expect(problemOf(btn({ label: "Go", action: "approve-pr" }))).toBe('part 1 (buttons): items.0.action: the console uses the word "approve"');
  });
  it("refuses an unknown field in an item", () => {
    expect(problemOf(btn({ label: "Go", action: "go", style: "primary" }))).toBe('part 1 (buttons): items.0: unknown field "style"');
  });
  it("refuses args that break the args rule, with the path", () => {
    expect(problemOf(btn({ label: "Go", action: "go", args: { a: { b: 1 } } }))).toBe(
      "part 1 (buttons): items.0.args: a: not text, a number or true/false",
    );
    expect(problemOf(btn({ label: "Go", action: "go", args: [1] }))).toBe("part 1 (buttons): items.0.args: not an object");
  });
});

describe("argsProblem", () => {
  const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
  it("accepts a flat object of text, numbers and booleans", () => {
    expect(argsProblem({})).toBeNull();
    expect(argsProblem({ env: "staging", n: -2.5, dry: false })).toBeNull();
  });
  it("has at most 8 keys", () => {
    expect(argsProblem(keys(8))).toBeNull();
    expect(argsProblem(keys(9))).toBe("more than 8 keys");
  });
  it("each key follows the segment rule", () => {
    expect(argsProblem({ "a.b": 1 })).toBe("a key is not valid");
    expect(argsProblem(JSON.parse('{"__proto__": 1}'))).toBe("a key is not valid");
    expect(argsProblem({ constructor: 1 })).toBe("a key is not valid");
    expect(argsProblem({ "": 1 })).toBe("a key is not valid");
  });
  it("text is up to 100 characters", () => {
    expect(argsProblem({ s: "x".repeat(100) })).toBeNull();
    expect(argsProblem({ s: "x".repeat(101) })).toBe("s: over 100 characters");
  });
  it("refuses a nested object, a list, null and a number that is not finite", () => {
    expect(argsProblem({ o: { a: 1 } })).toBe("o: not text, a number or true/false");
    expect(argsProblem({ l: [1] })).toBe("l: not text, a number or true/false");
    expect(argsProblem({ z: null })).toBe("z: not text, a number or true/false");
    expect(argsProblem({ n: Infinity })).toBe("n: not a finite number");
    expect(argsProblem({ n: Number.NaN })).toBe("n: not a finite number");
  });
  it("is at most 2048 bytes as JSON", () => {
    // 8 values of 100 characters that take 3 bytes each in UTF-8: about 2.4 KB.
    const wide = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "再".repeat(100)]));
    expect(argsProblem(wide)).toBe("over 2048 bytes");
    const ascii = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "x".repeat(100)]));
    expect(argsProblem(ascii)).toBeNull();
  });
  it("refuses a value that is not an object", () => {
    for (const v of [null, [], "a", 1, true, undefined]) expect(argsProblem(v)).toBe("not an object");
  });
  it("refuses text with a bad character: hidden, an odd space or a quote look-alike", () => {
    const tag = String.fromCodePoint(0xe0041);
    for (const v of ["a\u202eb", "a\nb", "a\u00a0b", "a\u3000b", "soft\u00adhyphen", "x\ufe0f", `x${tag}`, "say \u201chi\u201d", "x\uff02", "x\u02ba"]) {
      expect(argsProblem({ s: v }), JSON.stringify(v)).toBe(`s: ${BAD_CHAR_TEXT}`);
    }
    expect(argsProblem({ s: 'two words, say "hi", it\u2019s caf\u00e9' })).toBeNull();
  });
});

describe("form", () => {
  const fields = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `f${i}`, label: `Field ${i}`, kind: "text" }));
  it("has 1-6 fields", () => {
    for (const n of [1, 6]) expect(slot({ type: "form", action: "deploy", submit: "Deploy", fields: fields(n) }).ok).toBe(true);
    expect(problemOf({ type: "form", action: "deploy", submit: "Deploy", fields: fields(7) })).toBe("part 1 (form): fields: more than 6 items");
    expect(problemOf({ type: "form", action: "deploy", submit: "Deploy", fields: [] })).toBe("part 1 (form): fields: empty");
  });
  it("accepts each kind with its own fields", () => {
    const part = {
      type: "form",
      title: "Deploy",
      action: "deploy",
      submit: "Deploy",
      fields: [
        { name: "env", label: "Environment", kind: "choice", options: ["staging", "Approve"] },
        { name: "note", label: "Note", kind: "text" },
        { name: "n", label: "Count", kind: "number", min: 1, max: 1 },
        { name: "dry", label: "Dry run", kind: "switch" },
      ],
    };
    expect(slot(part)).toEqual({ ok: true, part });
  });
  it("needs action, submit and fields", () => {
    expect(problemOf({ type: "form", submit: "Go", fields: fields(1) })).toBe("part 1 (form): action: missing");
    expect(problemOf({ type: "form", action: "go", fields: fields(1) })).toBe("part 1 (form): submit: missing");
    expect(problemOf({ type: "form", action: "go", submit: "Go" })).toBe("part 1 (form): fields: missing");
    expect(problemOf({ type: "form", action: "Go!", submit: "Go", fields: fields(1) })).toBe("part 1 (form): action: not a valid action name");
  });
  it("refuses a secret word in a field name or label", () => {
    expect(problemOf(field({ name: "token", label: "Value", kind: "text" }))).toBe(
      'part 1 (form): fields.0.name: a form cannot ask for a secret ("token")',
    );
    expect(problemOf(field({ name: "v", label: "Your password", kind: "text" }))).toBe(
      'part 1 (form): fields.0.label: a form cannot ask for a secret ("password")',
    );
    expect(problemOf(field({ name: "apiKey", label: "Value", kind: "text" }))).toMatch(/fields\.0\.name: .*"api key"/);
  });
  it("a field name follows the segment rule", () => {
    for (const name of ["a.b", "__proto__", "", "a b"]) {
      expect(problemOf(field({ name, label: "Value", kind: "text" }))).toBe("part 1 (form): fields.0.name: not a valid key");
    }
  });
  it("refuses a name used twice", () => {
    const part = { type: "form", action: "go", submit: "Go", fields: [{ name: "a", label: "A", kind: "text" }, { name: "a", label: "B", kind: "switch" }] };
    expect(problemOf(part)).toBe("part 1 (form): fields.1.name: used twice");
  });
  it("options only with kind choice: 1-12, each 1-40 characters", () => {
    const opts = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);
    expect(slot(field({ name: "c", label: "C", kind: "choice", options: opts(12) })).ok).toBe(true);
    expect(problemOf(field({ name: "c", label: "C", kind: "choice", options: opts(13) }))).toBe("part 1 (form): fields.0.options: more than 12 items");
    expect(problemOf(field({ name: "c", label: "C", kind: "choice", options: [] }))).toBe("part 1 (form): fields.0.options: empty");
    expect(problemOf(field({ name: "c", label: "C", kind: "choice" }))).toBe("part 1 (form): fields.0.options: needed for kind choice");
    expect(problemOf(field({ name: "c", label: "C", kind: "choice", options: ["x".repeat(41)] }))).toBe(
      "part 1 (form): fields.0.options.0: over 40 characters",
    );
    expect(problemOf(field({ name: "c", label: "C", kind: "choice", options: [""] }))).toBe("part 1 (form): fields.0.options.0: empty");
    expect(problemOf(field({ name: "c", label: "C", kind: "text", options: ["a"] }))).toBe("part 1 (form): fields.0.options: only with kind choice");
  });
  it("refuses an option with a bad character: hidden, an odd space or a quote look-alike", () => {
    for (const o of ["prod\u200b", "a\u00a0b", "\u201cprod\u201d", "x\u2028y"]) {
      expect(problemOf(field({ name: "c", label: "C", kind: "choice", options: ["staging", o] })), JSON.stringify(o)).toBe(
        `part 1 (form): fields.0.options.1: ${BAD_CHAR_TEXT}`,
      );
    }
    expect(slot(field({ name: "c", label: "C", kind: "choice", options: ["two words", "it\u2019s", "caf\u00e9"] })).ok).toBe(true);
  });
  it("min and max only with kind number, finite, and min not over max", () => {
    expect(slot(field({ name: "n", label: "N", kind: "number", min: 0, max: 10 })).ok).toBe(true);
    expect(slot(field({ name: "n", label: "N", kind: "number" })).ok).toBe(true);
    expect(problemOf(field({ name: "n", label: "N", kind: "text", min: 0 }))).toBe("part 1 (form): fields.0.min: only with kind number");
    expect(problemOf(field({ name: "n", label: "N", kind: "switch", max: 1 }))).toBe("part 1 (form): fields.0.max: only with kind number");
    expect(problemOf(field({ name: "n", label: "N", kind: "number", min: 5, max: 4 }))).toBe("part 1 (form): fields.0.min: over max");
    const c = ok(checkPartsText('{"parts":[{"type":"form","action":"go","submit":"Go","fields":[{"name":"n","label":"N","kind":"number","max":1e999}]}]}'));
    expect(firstProblem(c)).toBe("part 1 (form): fields.0.max: not a finite number");
  });
  it("refuses a kind out of the list", () => {
    expect(problemOf(field({ name: "p", label: "P", kind: "password" }))).toBe(
      "part 1 (form): fields.0.kind: not one of text, number, choice, switch",
    );
  });
  it("refuses a console verb in the submit label and in a field label, not in an option", () => {
    expect(problemOf({ type: "form", action: "go", submit: "Pay", fields: fields(1) })).toBe('part 1 (form): submit: the console uses the word "pay"');
    expect(problemOf({ type: "form", action: "go", submit: "x".repeat(25), fields: fields(1) })).toBe("part 1 (form): submit: over 24 characters");
    expect(problemOf(field({ name: "c", label: "Confirm", kind: "switch" }))).toBe('part 1 (form): fields.0.label: the console uses the word "confirm"');
    expect(problemOf(field({ name: "c", label: "x".repeat(41), kind: "switch" }))).toBe("part 1 (form): fields.0.label: over 40 characters");
    expect(slot(field({ name: "c", label: "Mode", kind: "choice", options: ["Merge", "Share"] })).ok).toBe(true);
  });
  it("refuses an unknown field on a form field", () => {
    expect(problemOf(field({ name: "c", label: "C", kind: "text", value: "x" }))).toBe('part 1 (form): fields.0: unknown field "value"');
  });
});

describe("state acts", () => {
  const acts = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `Act ${i}`, action: `act-${i}` }));
  it("has 0-2 acts", () => {
    for (const n of [0, 1, 2]) expect(slot({ type: "state", from: "state", acts: acts(n) }).ok).toBe(true);
    expect(problemOf({ type: "state", from: "state", acts: acts(3) })).toBe("part 1 (state): acts: more than 2 items");
  });
  it("an act follows the button rules", () => {
    expect(problemOf({ type: "state", from: "state", acts: [{ label: "Share", action: "go" }] })).toBe(
      'part 1 (state): acts.0.label: the console uses the word "share"',
    );
    expect(problemOf({ type: "state", from: "state", acts: [{ label: "Go", action: "pin-it" }] })).toBe(
      'part 1 (state): acts.0.action: the console uses the word "pin"',
    );
    expect(slot({ type: "state", value: "x", acts: [{ label: "Restart", action: "restart", args: { hard: true } }] }).ok).toBe(true);
  });
});

describe("the title of a part with actions", () => {
  const act = [{ label: "Go", action: "go" }];
  it("has no console verb: buttons, a form and a state with acts", () => {
    expect(problemOf({ type: "buttons", title: "Approvals", items: act })).toBe('part 1 (buttons): title: the console uses the word "approve"');
    expect(problemOf({ type: "form", title: "Payment", action: "go", submit: "Go", fields: [{ name: "n", label: "N", kind: "text" }] })).toBe(
      'part 1 (form): title: the console uses the word "pay"',
    );
    expect(problemOf({ type: "state", title: "Merge queue", value: "x", acts: act })).toBe('part 1 (state): title: the console uses the word "merge"');
  });
  it("a state with no acts keeps a free title", () => {
    expect(slot({ type: "state", title: "Merge queue", value: "x" }).ok).toBe(true);
    expect(slot({ type: "state", title: "Payments", value: "x", acts: [] }).ok).toBe(true);
  });
  it("other titles pass", () => {
    expect(slot({ type: "buttons", title: "Service", items: act }).ok).toBe(true);
    expect(slot({ type: "state", title: "Worker", value: "x", acts: act }).ok).toBe(true);
  });
});

describe("declaredActions", () => {
  const field = { name: "n", label: "N", kind: "text" };
  it("lists the actions of the ok slots in part order, each one time", () => {
    const c = checkParts({
      parts: [
        { type: "buttons", items: [{ label: "B", action: "b" }, { label: "A", action: "a" }] },
        { type: "state", value: "Running", acts: [{ label: "C", action: "c" }, { label: "A again", action: "a" }] },
        { type: "buttons", items: [{ label: "Merge", action: "wrong" }] }, // a wrong slot: not counted
        { type: "form", action: "d", submit: "Go", fields: [field] },
        { type: "form", action: "b", submit: "Go", fields: [field] },
        { type: "state", value: "Idle" },
      ],
    });
    expect(declaredActions(c)).toEqual(["b", "a", "c", "d"]);
  });
  it("is empty for a file problem and for parts with no action", () => {
    expect(declaredActions(checkParts([]))).toEqual([]);
    expect(declaredActions(checkParts({ parts: [{ type: "text", value: "Hi", style: "body" }] }))).toEqual([]);
  });
});

describe("checkParts with action parts", () => {
  it("a good buttons part is an ok slot; a wrong one is its own wrong slot, the others stay", () => {
    const c = ok(checkParts({
      parts: [
        { type: "text", value: "hi" },
        btn({ label: "Restart", action: "restart" }),
        btn({ label: "Merge", action: "merge-it" }),
        { type: "state", from: "state", acts: [{ label: "Restart", action: "restart" }] },
        field({ name: "env", label: "Env", kind: "choice", options: ["a", "b"] }),
      ],
    }));
    expect(c.parts.map((s) => s.ok)).toEqual([true, true, false, true, true]);
    expect(firstProblem(c)).toBe('part 3 (buttons): items.0.label: the console uses the word "merge"');
  });
});
