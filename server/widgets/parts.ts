// server/widgets/parts.ts — the parts.json check for widget parts (spec: widget-parts §2 and "Look B").
// An agent writes parts.json (a layout of fixed parts) and data.json (values); the console draws them.
// The server and the Next client both import this file, so its only runtime imports are zod and the
// word rules (partsWords.ts, also shared): no node: imports, no Buffer, no ".js" runtime imports.
//
// A wrong file gives one problem. Each part is checked on its own: a wrong part gives a slot with its
// problem and the other parts stay. Every object is strict: an unknown field is refused.
import { z } from "zod";
import { consoleVerb, hasBadChar, mixedScript, secretWord } from "./partsWords";

export const PARTS_CAPS = {
  bytes: 65536,
  parts: 24,
  columns: 4,
  span: 4,
  stateText: 80,
  statsItems: 4,
  label: 40,
  unit: 8,
  digits: 6,
  hours: 168,
  chartPoints: 500,
  tableColumns: 6,
  tableRows: 50,
  cell: 80,
  kvRows: 12,
  text: 300,
  title: 40,
  // Actions (spec §4): buttons, state acts and a form.
  buttons: 3,
  actionLabel: 24,
  acts: 2,
  argsKeys: 8,
  argText: 100,
  argsBytes: 2048,
  formFields: 6,
  options: 12,
  optionText: 40,
  fieldLabel: 40,
  fieldText: 200,
} as const;

// Every file problem starts with this.
const FILE_PREFIX = "parts.json: ";
// The file problem of a parts.json over the byte cap. The store gives it too, when its capped read refuses the file.
export const PARTS_TOO_BIG = `${FILE_PREFIX}over ${PARTS_CAPS.bytes / 1024} KB`;

export const NOT_SHOWN = "This widget cannot be shown.";
export const PART_NOT_SHOWN = "This part cannot be shown.";

export type Tone = "ok" | "warn" | "err" | "run" | "idle";
export type Format = "number" | "percent" | "age" | "time";
export type ValueObject = { text?: string; at?: number | string; tone?: Tone; href?: string; since?: number | string };
export type Value = string | number | ValueObject;
export type StatsItem = { label: string; from?: string; value?: Value; unit?: string; digits?: number; format?: Format; spark?: number };
export type TableColumn = { key: string; label?: string; align?: "left" | "right"; format?: Format; bar?: boolean };
export const CHART_FORMS = ["area", "bars", "line"] as const;
export type ChartForm = (typeof CHART_FORMS)[number];
export type KvItem = { label: string; from?: string; value?: Value; format?: Format };
export type ArgValue = string | number | boolean;
export type Args = Record<string, ArgValue>;
// A press of a button or a state act runs `action` (a file in actions/) with these literal args.
export type ActionRef = { label: string; action: string; args?: Args };
export type FormField = {
  name: string;
  label: string;
  kind: "text" | "number" | "choice" | "switch";
  options?: string[];
  min?: number;
  max?: number;
};
export type StatePart = { type: "state"; span?: number; title?: string; from?: string; value?: Value; acts?: ActionRef[] };
export type ButtonsPart = { type: "buttons"; span?: number; title?: string; items: ActionRef[] };
export type FormPart = { type: "form"; span?: number; title?: string; action: string; submit: string; fields: FormField[] };
export type Part =
  | StatePart
  | { type: "stats"; span?: number; items: StatsItem[] }
  | { type: "chart"; span?: number; from: string; hours: number; title?: string; unit?: string; form?: ChartForm }
  | { type: "table"; span?: number; from: string; columns: TableColumn[]; title?: string }
  | { type: "kv"; span?: number; title?: string; items?: KvItem[]; from?: string }
  | { type: "text"; span?: number; from?: string; value?: Value; style?: "title" | "body" }
  | ButtonsPart
  | FormPart;
export type PartSlot = { ok: true; part: Part } | { ok: false; problem: string; span: number };
export type CheckedParts = { ok: true; columns: number; parts: PartSlot[] } | { ok: false; problem: string };

// ---- from paths ----

const FROM_DEPTH = 4;
const SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DIGITS_RE = /^[0-9]+$/;
const INDEX_RE = /^(0|[1-9][0-9]{0,2})$/; // 0-999, no leading zero
const PROTO_NAMES = new Set(["__proto__", "constructor", "prototype"]);

// One segment: a name ([A-Za-z0-9_-]{1,64}) or an index 0-999; never a prototype name.
export function isSegment(s: unknown): s is string {
  return typeof s === "string" && SEGMENT_RE.test(s) && (!DIGITS_RE.test(s) || INDEX_RE.test(s)) && !PROTO_NAMES.has(s);
}

// Segments joined by ".", at most 4.
export function isFromPath(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const segments = s.split(".");
  return segments.length <= FROM_DEPTH && segments.every(isSegment);
}

// Reads own properties only. An index reads an array element (or the own key of the same text on an
// object); a name on an array reads nothing. undefined when the path breaks the grammar or is missing.
export function readFrom(data: unknown, path: string): unknown {
  if (!isFromPath(path)) return undefined;
  let at: unknown = data;
  for (const segment of path.split(".")) {
    if (at === null || typeof at !== "object") return undefined;
    if (Array.isArray(at) && !INDEX_RE.test(segment)) return undefined;
    if (!Object.hasOwn(at, segment)) return undefined;
    at = (at as Record<string, unknown>)[segment];
  }
  return at;
}

// ---- action names and args (spec §4) ----

// The widget-id rule (WIDGET_ID_RE in paths.ts), copied here because paths.ts imports node:path, which
// the client cannot load. A test keeps the two the same.
export const ACTION_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

// An action name: the name of a file in actions/, by the widget-id rule.
export function isActionName(s: unknown): s is string {
  return typeof s === "string" && ACTION_NAME_RE.test(s);
}

// The problem of a text with a bad character (partsWords.ts).
export const BAD_CHAR_TEXT = "has a hidden character, an odd space or a quote look-alike";

// The args rule of a button or a state act: a flat object of at most 8 keys (the segment rule), each
// value text (max 100, no bad character: partsWords.ts), a finite number or a boolean, at most 2048 bytes
// as JSON. The problem, or null.
export function argsProblem(args: unknown): string | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "not an object";
  const keys = Object.keys(args);
  if (keys.length > PARTS_CAPS.argsKeys) return `more than ${PARTS_CAPS.argsKeys} keys`;
  for (const key of keys) {
    // A key that breaks the rule is not shown: it can hold control or bidi characters.
    if (!isSegment(key)) return "a key is not valid";
    const v = (args as Record<string, unknown>)[key];
    if (typeof v === "string") {
      if (v.length > PARTS_CAPS.argText) return `${key}: over ${PARTS_CAPS.argText} characters`;
      if (hasBadChar(v)) return `${key}: ${BAD_CHAR_TEXT}`;
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) return `${key}: not a finite number`;
    } else if (typeof v !== "boolean") {
      return `${key}: not text, a number or true/false`;
    }
  }
  if (new TextEncoder().encode(JSON.stringify(args)).length > PARTS_CAPS.argsBytes) return `over ${PARTS_CAPS.argsBytes} bytes`;
  return null;
}

// ---- schemas ----

const HREF_MAX = 2048;
// The ECMAScript date-time forms that every browser reads the same way: a date alone (UTC), or a date
// and time with a zone (Z or +hh:mm). A time with no zone is refused: each viewer would read it in
// their own zone. The fraction has 1-3 digits.
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

function isHttpsLink(s: string): boolean {
  if (!s.startsWith("https://")) return false;
  try {
    return new URL(s).protocol === "https:";
  } catch {
    return false;
  }
}

const isIsoTime = (s: string) => ISO_TIME_RE.test(s) && Number.isFinite(Date.parse(s));

// The message of a union whose branches all failed on the type.
const unionText = (message: string): z.ZodErrorMap => (issue, ctx) =>
  issue.code === "invalid_union" ? { message } : { message: ctx.defaultError };

const oneOf = <U extends string, T extends [U, ...U[]]>(options: T) => z.enum(options, { message: `not one of ${options.join(", ")}` });

const text = (max: number) => z.string().max(max);
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const fromPath = z.string().refine(isFromPath, "not a valid path");
const tone = oneOf(["ok", "warn", "err", "run", "idle"]);
const format = oneOf(["number", "percent", "age", "time"]);

const TIME_TEXT = "not an ms number or ISO time";
const time = z.union([z.number().finite(), z.string().refine(isIsoTime, TIME_TEXT)], { errorMap: unionText(TIME_TEXT) });

const valueObject = z
  .object({
    text: text(PARTS_CAPS.text).optional(),
    at: time.optional(),
    tone: tone.optional(),
    href: text(HREF_MAX).refine(isHttpsLink, "not an https link").optional(),
    since: time.optional(),
  })
  .strict();

const value = z.union([text(PARTS_CAPS.text), z.number().finite(), valueObject], {
  errorMap: unionText("not text, a number or an object"),
});

// Exactly one of two fields.
const exactlyOne =
  (a: string, b: string) =>
  (o: Record<string, unknown>, ctx: z.RefinementCtx): void => {
    const hasA = o[a] !== undefined;
    const hasB = o[b] !== undefined;
    if (hasA && hasB) ctx.addIssue({ code: "custom", message: `use ${a} or ${b}, not both` });
    else if (!hasA && !hasB) ctx.addIssue({ code: "custom", message: `needs ${a} or ${b}` });
  };

const span = int(1, PARTS_CAPS.span).optional();
const title = text(PARTS_CAPS.title).min(1).optional();
const label = text(PARTS_CAPS.label).min(1);

const statsItem = z
  .object({
    label,
    from: fromPath.optional(),
    value: value.optional(),
    unit: text(PARTS_CAPS.unit).optional(),
    digits: int(0, PARTS_CAPS.digits).optional(),
    format: format.optional(),
    spark: int(1, PARTS_CAPS.hours).optional(),
  })
  .strict()
  .superRefine(exactlyOne("from", "value"));

const tableColumn = z
  .object({
    key: z.string().refine(isSegment, "not a valid key"),
    label: text(PARTS_CAPS.label).optional(),
    align: oneOf(["left", "right"]).optional(),
    format: format.optional(),
    bar: z.boolean().optional(),
  })
  .strict();

const kvItem = z
  .object({ label, from: fromPath.optional(), value: value.optional(), format: format.optional() })
  .strict()
  .superRefine(exactlyOne("from", "value"));

// ---- action parts: buttons, state acts and a form ----

// A rule that gives a problem text (or null) as a refinement.
const ruleOf =
  <T>(problem: (v: T) => string | null) =>
  (v: T, ctx: z.RefinementCtx): void => {
    const p = problem(v);
    if (p !== null) ctx.addIssue({ code: "custom", message: p });
  };

const verbProblem = (s: string): string | null => {
  const verb = consoleVerb(s);
  return verb === null ? null : `the console uses the word "${verb}"`;
};
// A label on a control: no console verb and no word that mixes scripts (partsWords.ts).
const controlLabelProblem = (s: string): string | null => verbProblem(s) ?? (mixedScript(s) ? "a word mixes scripts" : null);
const secretProblem = (s: string): string | null => {
  const word = secretWord(s);
  return word === null ? null : `a form cannot ask for a secret ("${word}")`;
};

const actionName = z.string().refine(isActionName, "not a valid action name").superRefine(ruleOf(verbProblem));
// The title of a part with actions (buttons, a form, a state with acts): no console verb.
const actionTitle = title.superRefine(ruleOf((s: string | undefined) => (s === undefined ? null : verbProblem(s))));
const actionLabel = text(PARTS_CAPS.actionLabel).min(1).superRefine(ruleOf(controlLabelProblem));
// The part keeps the args object as written; argsProblem checks it.
const args = z.custom<Args>().superRefine(ruleOf(argsProblem));

const actionRef = z.object({ label: actionLabel, action: actionName, args: args.optional() }).strict();

// A field name is an args key (the segment rule); a form never asks for a secret.
const formField = z
  .object({
    name: z.string().refine(isSegment, "not a valid key").superRefine(ruleOf(secretProblem)),
    label: text(PARTS_CAPS.fieldLabel).min(1).superRefine(ruleOf((s: string) => controlLabelProblem(s) ?? secretProblem(s))),
    kind: oneOf(["text", "number", "choice", "switch"]),
    options: z
      .array(text(PARTS_CAPS.optionText).min(1).refine((s) => !hasBadChar(s), BAD_CHAR_TEXT))
      .min(1)
      .max(PARTS_CAPS.options)
      .optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const wrong = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (f.kind === "choice" && f.options === undefined) wrong("options", "needed for kind choice");
    if (f.kind !== "choice" && f.options !== undefined) wrong("options", "only with kind choice");
    if (f.kind !== "number") for (const k of ["min", "max"] as const) if (f[k] !== undefined) wrong(k, "only with kind number");
    if (f.min !== undefined && f.max !== undefined && f.min > f.max) wrong("min", "over max");
  });

const buttonsPart = z
  .object({ type: z.literal("buttons"), span, title: actionTitle, items: z.array(actionRef).min(1).max(PARTS_CAPS.buttons) })
  .strict();

const formPart = z
  .object({
    type: z.literal("form"),
    span,
    title: actionTitle,
    action: actionName,
    submit: actionLabel,
    fields: z.array(formField).min(1).max(PARTS_CAPS.formFields),
  })
  .strict()
  .superRefine((part, ctx) => {
    const seen = new Set<string>();
    part.fields.forEach((f, i) => {
      if (seen.has(f.name)) ctx.addIssue({ code: "custom", path: ["fields", i, "name"], message: "used twice" });
      seen.add(f.name);
    });
  });

const statePart = z
  .object({
    type: z.literal("state"),
    span,
    title,
    from: fromPath.optional(),
    value: value.optional(),
    acts: z.array(actionRef).max(PARTS_CAPS.acts).optional(),
  })
  .strict()
  .superRefine(exactlyOne("from", "value"))
  // A state with acts is a part with actions: its title has no console verb. With no acts the title is free.
  .superRefine((part, ctx) => {
    if ((part.acts?.length ?? 0) === 0 || part.title === undefined) return;
    const p = verbProblem(part.title);
    if (p !== null) ctx.addIssue({ code: "custom", path: ["title"], message: p });
  });

// A spark reads history: one item only, and only with from.
const statsPart = z
  .object({ type: z.literal("stats"), span, items: z.array(statsItem).min(1).max(PARTS_CAPS.statsItems) })
  .strict()
  .superRefine((part, ctx) => {
    part.items.forEach((item, i) => {
      if (item.spark === undefined) return;
      const path = ["items", i, "spark"];
      if (part.items.length !== 1) ctx.addIssue({ code: "custom", path, message: "only in a stats part with 1 item" });
      else if (item.from === undefined) ctx.addIssue({ code: "custom", path, message: "needs from, not value" });
    });
  });

const chartPart = z
  .object({
    type: z.literal("chart"),
    span,
    from: fromPath,
    hours: int(1, PARTS_CAPS.hours),
    title,
    unit: text(PARTS_CAPS.unit).optional(),
    form: oneOf([...CHART_FORMS]).optional(),
  })
  .strict();

const tablePart = z
  .object({ type: z.literal("table"), span, from: fromPath, columns: z.array(tableColumn).min(1).max(PARTS_CAPS.tableColumns), title })
  .strict();

const kvPart = z
  .object({ type: z.literal("kv"), span, title, items: z.array(kvItem).min(1).max(PARTS_CAPS.kvRows).optional(), from: fromPath.optional() })
  .strict()
  .superRefine(exactlyOne("items", "from"));

const textPart = z
  .object({ type: z.literal("text"), span, from: fromPath.optional(), value: value.optional(), style: oneOf(["title", "body"]).optional() })
  .strict()
  .superRefine(exactlyOne("from", "value"));

const PART_SCHEMAS: Record<Part["type"], z.ZodType<Part, z.ZodTypeDef, unknown>> = {
  state: statePart,
  stats: statsPart,
  chart: chartPart,
  table: tablePart,
  kv: kvPart,
  text: textPart,
  buttons: buttonsPart,
  form: formPart,
};
const PART_TYPES = Object.keys(PART_SCHEMAS).join(", ");

const fileSchema = z
  .object({
    layout: z.object({ columns: int(1, PARTS_CAPS.columns) }).strict().optional(),
    parts: z.array(z.unknown()).max(PARTS_CAPS.parts),
  })
  .strict();

// ---- problem texts ----

const TYPE_WORDS: Record<string, string> = {
  string: "not text",
  number: "not a number",
  integer: "not a whole number",
  object: "not an object",
  array: "not a list",
};

type Found = { path: (string | number)[]; reason: string };

function explain(issue: z.ZodIssue): Found {
  const found = (reason: string): Found => ({ path: issue.path, reason });
  switch (issue.code) {
    case "invalid_union": {
      // The branch that matched the type tells the real problem; when none did, the union's text.
      for (const branch of issue.unionErrors) {
        const first = branch.issues[0];
        if (first && !(first.code === "invalid_type" && first.path.length === issue.path.length)) return explain(first);
      }
      return found(issue.message);
    }
    case "unrecognized_keys":
      // A name from the file is shown only when it fits the segment rule: no control or bidi characters.
      return found(isSegment(issue.keys[0]) ? `unknown field "${issue.keys[0]}"` : "unknown field");
    case "invalid_type":
      if (issue.received === "undefined") return found("missing");
      return found(TYPE_WORDS[issue.expected] ?? issue.message);
    case "too_big":
      if (issue.type === "string") return found(`over ${issue.maximum} characters`);
      if (issue.type === "array") return found(`more than ${issue.maximum} items`);
      return found(`over ${issue.maximum}`);
    case "too_small":
      // Every string and list minimum in these schemas is 1, so too small means empty.
      if (issue.type === "string" || issue.type === "array") return found("empty");
      return found(`under ${issue.minimum}`);
    case "not_finite":
      return found("not a finite number");
    default:
      return found(issue.message);
  }
}

function issueText(issue: z.ZodIssue): string {
  const { path, reason } = explain(issue);
  return path.length ? `${path.join(".")}: ${reason}` : reason;
}

// ---- checks ----

const fileWrong = (reason: string): CheckedParts => ({ ok: false, problem: `${FILE_PREFIX}${reason}` });

function checkPart(raw: unknown, n: number, columns: number): PartSlot {
  const isObject = raw !== null && typeof raw === "object" && !Array.isArray(raw);
  const ownSpan = isObject ? (raw as Record<string, unknown>).span : undefined;
  const slotSpan = Number.isInteger(ownSpan) && (ownSpan as number) >= 1 && (ownSpan as number) <= columns ? (ownSpan as number) : 1;
  const wrong = (type: string, reason: string): PartSlot => ({ ok: false, problem: `part ${n} (${type}): ${reason}`, span: slotSpan });

  if (!isObject) return wrong("?", "not an object");
  const type = (raw as Record<string, unknown>).type;
  if (type === undefined) return wrong("?", "type: missing");
  if (typeof type !== "string" || !Object.hasOwn(PART_SCHEMAS, type)) return wrong("?", `type: not one of ${PART_TYPES}`);

  const known = type as Part["type"];
  const parsed = PART_SCHEMAS[known].safeParse(raw);
  if (!parsed.success) return wrong(known, issueText(parsed.error.issues[0]));
  const part = parsed.data;
  if (part.span !== undefined && part.span > columns) return wrong(known, `span: over layout.columns (${columns})`);
  return { ok: true, part };
}

// Checks a parsed parts.json value.
export function checkParts(raw: unknown): CheckedParts {
  const file = fileSchema.safeParse(raw);
  if (!file.success) return fileWrong(issueText(file.error.issues[0]));
  const columns = file.data.layout?.columns ?? 1;
  return { ok: true, columns, parts: file.data.parts.map((part, i) => checkPart(part, i + 1, columns)) };
}

// Checks the text of parts.json; null = the file is missing or cannot be read.
export function checkPartsText(text: string | null): CheckedParts {
  if (text === null) return fileWrong("missing or not readable");
  // Each UTF-16 unit takes at least one UTF-8 byte, so a string longer than the cap is over without encoding it.
  if (text.length > PARTS_CAPS.bytes || new TextEncoder().encode(text).length > PARTS_CAPS.bytes) {
    return { ok: false, problem: PARTS_TOO_BIG };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fileWrong("not JSON");
  }
  return checkParts(raw);
}

// The action names that the ok slots declare (buttons, state acts, forms), each one time, in order.
export function declaredActions(c: CheckedParts): string[] {
  if (!c.ok) return [];
  const names = new Set<string>();
  for (const slot of c.parts) {
    if (!slot.ok) continue;
    const part = slot.part;
    if (part.type === "buttons") for (const a of part.items) names.add(a.action);
    else if (part.type === "state") for (const a of part.acts ?? []) names.add(a.action);
    else if (part.type === "form") names.add(part.action);
  }
  return [...names];
}

// The file problem, else the first part problem, else null.
export function firstProblem(c: CheckedParts): string | null {
  if (!c.ok) return c.problem;
  for (const slot of c.parts) if (!slot.ok) return slot.problem;
  return null;
}
