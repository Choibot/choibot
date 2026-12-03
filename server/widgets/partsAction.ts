// server/widgets/partsAction.ts — the server checks of one action call of a parts widget (spec
// widget-parts §4). The server runs actions/<name> only when the name is declared in an ok slot of
// parts.json, the call is confirmed, and the args match the declaration. The script gets the args from
// parts.json (buttons, state acts) or the checked form fields, never the raw body.args.
// The client imports checkFormArgs too, so the only import is ./parts: no node: and no ".js" imports.
import { isActionName, PARTS_CAPS, type ActionRef, type ArgValue, type Args, type CheckedParts, type FormField, type FormPart } from "./parts";

export const BAD_NAME = "bad action name";
export const NEEDS_CONFIRM = "needs a confirm";
export const NOT_DECLARED = "not declared";
export const ARGS_DIFFER = "args do not match parts.json";
// A confirmed call (from a parts view) to a widget that is no longer a parts widget (409).
export const WIDGET_CHANGED = "the widget changed";

export type FormCheck = { ok: true; args: Args } | { ok: false; error: string };
export type PartsActionCheck = { ok: true; name: string; args: Args } | { ok: false; code: 400 | 428; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

// The problem of one form field value, or null.
function fieldProblem(f: FormField, v: unknown): string | null {
  switch (f.kind) {
    // text: a string of at most 200 characters.
    case "text":
      if (typeof v !== "string") return "not text";
      return v.length > PARTS_CAPS.fieldText ? `over ${PARTS_CAPS.fieldText} characters` : null;
    // number: finite, and inside min..max when they are set.
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) return "not a number";
      if (f.min !== undefined && v < f.min) return `under ${f.min}`;
      return f.max !== undefined && v > f.max ? `over ${f.max}` : null;
    // choice: exactly one of the options.
    case "choice":
      return typeof v === "string" && (f.options ?? []).includes(v) ? null : "not one of the options";
    // switch: true or false.
    case "switch":
      return typeof v === "boolean" ? null : "not true or false";
    // Any other kind is refused.
    default:
      return "not a known kind";
  }
}

// The form's fields, typed and checked; the args are built field by field. No args counts as {}.
export function checkFormArgs(form: FormPart, args: unknown): FormCheck {
  const sent = args === undefined ? {} : args;
  if (!isObject(sent)) return { ok: false, error: "args: not an object" };
  const wrong = (error: string): FormCheck => ({ ok: false, error });
  const names = new Set(form.fields.map((f) => f.name));
  // Only the declared fields. A sent key that is not a field is never shown.
  for (const key of Object.keys(sent)) if (!names.has(key)) return wrong("unknown field");
  const out: Args = {};
  // A problem names the field by its label: the person sees it in the result line.
  for (const f of form.fields) {
    // Every field is required.
    if (!Object.hasOwn(sent, f.name)) return wrong(`${f.label}: missing`);
    const problem = fieldProblem(f, sent[f.name]);
    if (problem !== null) return wrong(`${f.label}: ${problem}`);
    out[f.name] = sent[f.name] as ArgValue;
  }
  return { ok: true, args: out };
}

// The same keys and the same values (===) as the declaration. No args in parts.json counts as {}.
function sameArgs(declared: Args, sent: unknown): boolean {
  if (!isObject(sent)) return false;
  const keys = Object.keys(declared);
  return keys.length === Object.keys(sent).length && keys.every((k) => Object.hasOwn(sent, k) && sent[k] === declared[k]);
}

// What the ok slots declare under one name: button items and state acts, and forms. A wrong slot declares nothing.
function declarations(parts: CheckedParts, name: string): { refs: ActionRef[]; forms: FormPart[] } {
  const refs: ActionRef[] = [];
  const forms: FormPart[] = [];
  if (!parts.ok) return { refs, forms };
  for (const slot of parts.parts) {
    if (!slot.ok) continue;
    const part = slot.part;
    if (part.type === "buttons") refs.push(...part.items.filter((a) => a.action === name));
    else if (part.type === "state") refs.push(...(part.acts ?? []).filter((a) => a.action === name));
    else if (part.type === "form" && part.action === name) forms.push(part);
  }
  return { refs, forms };
}

// One call, checked in this order: name, confirm, declared, args. Each declaration is matched on its own.
export function checkPartsAction(input: { parts: CheckedParts; body: Record<string, unknown> }): PartsActionCheck {
  const { parts, body } = input;
  // The name of a file in actions/, by the widget-id rule.
  if (!isActionName(body.name)) return { ok: false, code: 400, error: BAD_NAME };
  // The console sends confirmed: true only after the person presses Run.
  if (body.confirmed !== true) return { ok: false, code: 428, error: NEEDS_CONFIRM };
  // Declared in an ok slot of parts.json (a wrong file or a wrong part declares nothing).
  const { refs, forms } = declarations(parts, body.name);
  if (refs.length === 0 && forms.length === 0) return { ok: false, code: 400, error: NOT_DECLARED };
  const sent = body.args === undefined ? {} : body.args;
  // A button or a state act: the sent args equal its args; the script gets a copy of the declared ones.
  for (const ref of refs) if (sameArgs(ref.args ?? {}, sent)) return { ok: true, name: body.name, args: { ...ref.args } };
  // A form: the checked fields.
  let formError: string | null = null;
  for (const form of forms) {
    const r = checkFormArgs(form, sent);
    if (r.ok) return { ok: true, name: body.name, args: r.args };
    formError ??= r.error;
  }
  return { ok: false, code: 400, error: formError ?? ARGS_DIFFER };
}
