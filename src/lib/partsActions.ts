// src/lib/partsActions.ts — the controller of the action controls of a parts widget (spec widget-parts
// §4). A press opens an inline confirm and sends nothing. Run is off for 600 ms after the press, then
// sends the call one time. One call at a time: while it runs, every control of the widget is off.
// Each part (its key is its slot in the view) keeps the line of its last result until its next press.
// No React here: the clock, the send and the redraw come in from the caller (components/parts/Actions).
import type { ArgValue, Args, FormPart, Tone } from "../../server/widgets/parts";
import { checkFormArgs, WIDGET_CHANGED } from "../../server/widgets/partsAction";
import { escapeBadChars } from "../../server/widgets/partsWords";
import { AGENT_GONE } from "./pages";
import { cleanText } from "./parts";
import { WidgetApiError } from "./widgets";

export const ARM_MS = 600;
export const RESULT_CAP = 120;
export const BUSY_TEXT = "Busy, try again";
export const DONE_TEXT = "Done";
export const RUNNING_TEXT = "Running…";
const TONES: readonly Tone[] = ["ok", "warn", "err", "run", "idle"];

// What the view gives the controls: the agent, the send (with confirmed: true) and the step after a run.
export type ActCtx = {
  agentName: string;
  agentGone: boolean;
  send: (name: string, args: Args) => Promise<unknown>;
  after: () => Promise<void>;
};
// One press: the part (its key), the action and its args.
export type Call = { key: string; name: string; args: Args };
export type ResultLine = { text: string; tone: Tone };
export type ActView = {
  confirm: Call | null;
  armed: boolean;
  busy: boolean;
  off: boolean;
  results: Record<string, ResultLine>;
};
// The values of a form as the fields hold them: a number field holds its text.
export type FormValues = Record<string, string | boolean>;

export type Actions = {
  press(call: Call): void;
  pressForm(key: string, form: FormPart, values: FormValues): void;
  run(): Promise<void>;
  cancel(): void;
  view(): ActView;
  // The time until Run is on; 0 when it is on or when no confirm is open.
  armLeft(): number;
};

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

// The line of a value that a script gave: {text, tone?} gives that text (the tone defaults to ok); any other value gives "Done".
export function resultOf(value: unknown): ResultLine {
  if (isObject(value) && typeof value.text === "string") {
    const text = cleanText(value.text, RESULT_CAP).trim();
    if (text !== "") return { text, tone: TONES.includes(value.tone as Tone) ? (value.tone as Tone) : "ok" };
  }
  return { text: DONE_TEXT, tone: "ok" };
}

// The line of a failed call: 429 busy, 409 the deleted agent (or "the widget changed"), else the first line of the error.
export function errorLine(e: unknown): ResultLine {
  if (e instanceof WidgetApiError && e.status === 429) return { text: BUSY_TEXT, tone: "warn" };
  if (e instanceof WidgetApiError && e.status === 409 && e.message !== WIDGET_CHANGED) return { text: AGENT_GONE, tone: "err" };
  const message = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const first = message.split(/\r?\n|\r/).map((l) => l.trim()).find((l) => l !== "");
  return { text: first === undefined ? "Failed" : cleanText(`Failed: ${first}`, RESULT_CAP), tone: "err" };
}

// A text in quotes as JSON writes it, with each bad character (partsWords.ts: hidden characters, odd
// spaces, quote look-alikes) as a \uXXXX escape, so the person sees that the text has them.
const quoted = (s: string): string => escapeBadChars(JSON.stringify(s));

// One arg value: a short plain word as it is, any other text in quotes, a number or true/false as it is.
function argText(v: ArgValue): string {
  if (typeof v !== "string") return String(v);
  if (/^[\w.-]{1,40}$/.test(v)) return v;
  return quoted(v);
}

export const AGENT_NAME_CAP = 80;
// The agent name: at most 80 characters (the last one "…"), always in quotes, as an arg text.
function agentText(name: string): string {
  const chars = Array.from(name);
  return quoted(chars.length <= AGENT_NAME_CAP ? name : `${chars.slice(0, AGENT_NAME_CAP - 1).join("")}…`);
}

// The question of the confirm: Run "deploy" by "sync-watch" with env=staging, n=2?
export function confirmText(call: Call, agentName: string): string {
  const pairs = Object.entries(call.args).map(([k, v]) => `${k}=${argText(v)}`);
  const args = pairs.length > 0 ? ` with ${pairs.join(", ")}` : "";
  return cleanText(`Run "${call.name}" by ${agentText(agentName)}${args}?`, Number.POSITIVE_INFINITY);
}

// The values of a new form: text empty, a choice its first option, a switch off, a number empty.
export function formDefaults(form: FormPart): FormValues {
  const out: FormValues = {};
  for (const f of form.fields) out[f.name] = f.kind === "switch" ? false : f.kind === "choice" ? (f.options ?? [])[0] ?? "" : "";
  return out;
}

// The args of the form's values, typed by field. An empty or bad number is NaN, so checkFormArgs names it.
export function formArgs(form: FormPart, values: FormValues): Args {
  const defaults = formDefaults(form);
  const out: Args = {};
  for (const f of form.fields) {
    const v = Object.hasOwn(values, f.name) ? values[f.name] : defaults[f.name];
    if (f.kind === "number") out[f.name] = typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
    else if (f.kind === "switch") out[f.name] = v === true;
    else if (f.kind === "choice") out[f.name] = typeof v === "string" && (f.options ?? []).includes(v) ? v : defaults[f.name];
    else out[f.name] = typeof v === "string" ? v : "";
  }
  return out;
}

export function createActions(o: { ctx: ActCtx; now: () => number; onChange: () => void; armMs?: number }): Actions {
  const armMs = o.armMs ?? ARM_MS;
  let confirm: Call | null = null;
  let pressedAt = 0;
  let busy = false;
  // A 409 says the agent is gone: every control stays off from then on, before the page reads it again.
  let gone = false;
  let results: Record<string, ResultLine> = {};

  const off = (): boolean => o.ctx.agentGone || gone;
  const left = (): number => (confirm === null ? 0 : Math.max(0, pressedAt + armMs - o.now()));
  const setResult = (key: string, line: ResultLine | null): void => {
    const next = { ...results };
    if (line === null) delete next[key];
    else next[key] = line;
    results = next;
  };

  const press = (call: Call): void => {
    if (busy || off()) return;
    // A press clears the last line of its own part; a new press replaces an open confirm and arms again.
    setResult(call.key, null);
    confirm = call;
    pressedAt = o.now();
    o.onChange();
  };

  return {
    press,
    // A form press checks the fields first, by the server rule: a problem is the line of the form, and no confirm opens.
    pressForm(key, form, values) {
      if (busy || off()) return;
      const r = checkFormArgs(form, formArgs(form, values));
      if (r.ok) return press({ key, name: form.action, args: r.args });
      confirm = null;
      setResult(key, { text: cleanText(r.error, RESULT_CAP), tone: "err" });
      o.onChange();
    },
    async run() {
      const call = confirm;
      if (call === null || busy || off() || left() > 0) return;
      confirm = null;
      busy = true;
      setResult(call.key, { text: RUNNING_TEXT, tone: "run" });
      o.onChange();
      let line: ResultLine;
      let worked = false;
      try {
        line = resultOf(await o.ctx.send(call.name, call.args));
        worked = true;
      } catch (e) {
        line = errorLine(e);
        if (e instanceof WidgetApiError && e.status === 409) gone = true;
      }
      busy = false;
      setResult(call.key, line);
      o.onChange();
      // One step after a run that worked (the frame reads the widget again). Its failure changes nothing here.
      if (worked) {
        try {
          await o.ctx.after();
        } catch {
          // The result line stays; the widget shows its data on the next read.
        }
      }
    },
    cancel() {
      confirm = null;
      o.onChange();
    },
    view: () => ({ confirm, armed: confirm !== null && left() === 0, busy, off: off(), results }),
    armLeft: left,
  };
}
