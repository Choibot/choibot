// src/components/parts/Actions.tsx — the action controls of a parts widget (spec widget-parts §4):
// buttons in the console's secondary look, the acts of a state part as quiet links, and a form. A press
// opens an inline confirm in place of the control row of its part; Run is off for 600 ms, then sends.
// The result line of a part is under its control row until the next press in that part. Its status
// element is there even when it is empty, so a screen reader reads a line that appears in it.
// After Cancel the focus goes back to the control that opened the confirm.
// Every agent text (labels, options, the args of the confirm, the result) is drawn as a clean text node.
// The controller is lib/partsActions; useActions keeps one per view.
"use client";
import { Fragment, useEffect, useReducer, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import { PARTS_CAPS, type ActionRef, type ButtonsPart, type FormField, type FormPart } from "../../../server/widgets/parts";
import { AGENT_GONE } from "../../lib/pages";
import { cleanText } from "../../lib/parts";
import {
  ARM_MS, confirmText, createActions, formDefaults, RESULT_CAP,
  type ActCtx, type ActView, type Call, type FormValues,
} from "../../lib/partsActions";
import s from "./parts.module.css";

// What the parts read: the view of the controller and its acts. `can` is false when the view has no act.
export type ActUi = {
  can: boolean;
  agentName: string;
  view: ActView;
  press: (call: Call) => void;
  pressForm: (key: string, form: FormPart, values: FormValues) => void;
  run: () => void;
  cancel: () => void;
};

const nothing = (): void => {};
// No act: every control is drawn off.
export const NO_UI: ActUi = {
  can: false,
  agentName: "",
  view: { confirm: null, armed: false, busy: false, off: false, results: {} },
  press: nothing,
  pressForm: nothing,
  run: nothing,
  cancel: nothing,
};

// One controller per view. The act of the last draw is read at each call, so a new act (a new agent
// name, a deleted agent) needs no new controller. A timer draws again when Run turns on.
export function useActions(act: ActCtx | undefined, armMs: number = ARM_MS): ActUi {
  const ref = useRef(act);
  ref.current = act;
  const [n, draw] = useReducer((x: number) => x + 1, 0);
  const [ctl] = useState(() =>
    createActions({
      ctx: {
        get agentName() { return ref.current?.agentName ?? ""; },
        get agentGone() { return ref.current?.agentGone ?? false; },
        send: (name, args) => (ref.current ? ref.current.send(name, args) : Promise.reject(new Error("no actions here"))),
        after: () => ref.current?.after() ?? Promise.resolve(),
      },
      now: () => performance.now(),
      onChange: draw,
      armMs,
    }),
  );
  const view = ctl.view();
  // n is in the list: a timer that fires a little early sets the next one.
  useEffect(() => {
    const left = ctl.armLeft();
    if (left <= 0) return;
    const id = setTimeout(draw, left);
    return () => clearTimeout(id);
  }, [ctl, view.confirm, n]);
  if (act === undefined) return NO_UI;
  return {
    can: true,
    agentName: act.agentName,
    view,
    press: ctl.press,
    pressForm: ctl.pressForm,
    run: () => void ctl.run(),
    cancel: ctl.cancel,
  };
}

// ---- shared pieces ----

// Every control of the widget is off with no act, a deleted agent, or a run in flight.
const isOff = (ui: ActUi): boolean => !ui.can || ui.view.off || ui.view.busy;
// A deleted agent: each control says why in its title. No extra line.
const offTitle = (ui: ActUi): string | undefined => (ui.view.off ? AGENT_GONE : undefined);
const label = (text: string): string => cleanText(text, PARTS_CAPS.actionLabel);
const callOf = (key: string, ref: ActionRef): Call => ({ key, name: ref.action, args: { ...ref.args } });

// After Cancel (the link or Escape) the focus goes back to the control that opened the confirm: the
// control row is drawn again, and the ref of that control takes the focus once. A control is known by
// its place in its part; the submit of a form is 0. Run moves no focus: the controls are off while busy.
type Focusable = { focus: (o?: FocusOptions) => void };
export type BackFocus = {
  press: (i: number) => void;
  cancel: (close: () => void) => void;
  ref: (i: number) => (el: Focusable | null) => void;
};
export function backFocus(): BackFocus {
  let pressed = -1;
  let want = -1;
  return {
    press(i) {
      pressed = i;
      want = -1;
    },
    cancel(close) {
      want = pressed;
      close();
    },
    ref: (i) => (el) => {
      if (el === null || want !== i) return;
      want = -1;
      el.focus({ preventScroll: true });
    },
  };
}

function Sep(): ReactElement {
  return <span className={s.sep} aria-hidden="true">·</span>;
}

// The confirm in place of a control row: the question, then Run and Cancel as quiet links. Escape cancels.
// Cancel stays on when the controls are off: to close an open confirm does no harm.
// The question is its own line and can wrap. "Run · Cancel" is always the line under it, on the left
// edge, at every width, and never breaks inside.
function ConfirmLine({ ui, call, onCancel }: { ui: ActUi; call: Call; onCancel: () => void }): ReactElement {
  const ask = useRef<HTMLSpanElement>(null);
  useEffect(() => ask.current?.focus({ preventScroll: true }), []);
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") onCancel();
  };
  return (
    <div className={`${s.ctlRow} ${s.acts}`} onKeyDown={onKey}>
      <span ref={ask} tabIndex={-1} className={s.ask}>
        {confirmText(call, ui.agentName)}
      </span>
      <span className={s.runCancel}>
        <button type="button" className={`${s.act} ${s.go}`} disabled={!ui.view.armed || isOff(ui)} title={offTitle(ui)} onClick={ui.run}>Run</button>
        <Sep />
        <button type="button" className={s.act} onClick={onCancel}>Cancel</button>
      </span>
    </div>
  );
}

// The open confirm of this part, or null.
const confirmOf = (ui: ActUi, key: string): Call | null => (ui.view.confirm?.key === key ? ui.view.confirm : null);

// The line of the last result of this part: a tone dot and the text. With no line the status element
// is there and empty (it takes no space), so a line that appears in it is read out.
function ResultOf({ ui, at }: { ui: ActUi; at: string }): ReactElement {
  const line = ui.view.results[at];
  return (
    <p className={s.result} role="status">
      {line !== undefined && (
        <>
          <i className={`${s.dot} ${s[`t_${line.tone}`]} ${s.resultDot}`} aria-hidden="true" />
          {cleanText(line.text, RESULT_CAP)}
        </>
      )}
    </p>
  );
}

// ---- buttons ----

export function ButtonsBody({ part, ui, slot }: { part: ButtonsPart; ui: ActUi; slot: number }): ReactElement {
  const key = String(slot);
  const [back] = useState(backFocus);
  const open = confirmOf(ui, key);
  const press = (i: number, call: Call): void => {
    back.press(i);
    ui.press(call);
  };
  return (
    <>
      {part.title !== undefined && <div className={s.label}>{cleanText(part.title, PARTS_CAPS.title)}</div>}
      <div className={s.ctlBox}>
        {open ? (
          <ConfirmLine ui={ui} call={open} onCancel={() => back.cancel(ui.cancel)} />
        ) : (
          <div className={s.ctlRow}>
            {part.items.map((item, i) => (
              <button key={i} ref={back.ref(i)} type="button" className={s.btn} disabled={isOff(ui)} title={offTitle(ui)} onClick={() => press(i, callOf(key, item))}>
                {label(item.label)}
              </button>
            ))}
          </div>
        )}
        <ResultOf ui={ui} at={key} />
      </div>
    </>
  );
}

// ---- the acts of a state part, under its state line ----

export function StateActs({ acts, ui, slot }: { acts: ActionRef[]; ui: ActUi; slot: number }): ReactElement | null {
  const [back] = useState(backFocus);
  if (acts.length === 0) return null;
  const key = String(slot);
  const open = confirmOf(ui, key);
  const press = (i: number, call: Call): void => {
    back.press(i);
    ui.press(call);
  };
  return (
    <div className={s.ctlBox}>
      {open ? (
        <ConfirmLine ui={ui} call={open} onCancel={() => back.cancel(ui.cancel)} />
      ) : (
        <div className={`${s.ctlRow} ${s.acts}`}>
          {acts.map((a, i) => (
            <Fragment key={i}>
              {i > 0 && <Sep />}
              <button ref={back.ref(i)} type="button" className={s.act} disabled={isOff(ui)} title={offTitle(ui)} onClick={() => press(i, callOf(key, a))}>
                {label(a.label)}
              </button>
            </Fragment>
          ))}
        </div>
      )}
      <ResultOf ui={ui} at={key} />
    </div>
  );
}

// ---- the form ----

function Field({ f, value, off, set }: { f: FormField; value: string | boolean | undefined; off: boolean; set: (v: string | boolean) => void }): ReactElement {
  const name = cleanText(f.label, PARTS_CAPS.fieldLabel);
  if (f.kind === "switch") {
    return (
      <label className={s.check}>
        <input type="checkbox" checked={value === true} disabled={off} onChange={(e) => set(e.target.checked)} />
        {name}
      </label>
    );
  }
  const text = typeof value === "string" ? value : "";
  let input: ReactElement;
  if (f.kind === "choice") {
    const options = f.options ?? [];
    const at = Math.max(0, options.indexOf(text));
    input = (
      <select className={s.input} value={String(at)} disabled={off} onChange={(e) => set(options[Number(e.target.value)] ?? "")}>
        {options.map((o, i) => <option key={i} value={String(i)}>{cleanText(o, PARTS_CAPS.optionText)}</option>)}
      </select>
    );
  } else if (f.kind === "number") {
    input = <input className={s.input} type="number" inputMode="decimal" step="any" min={f.min} max={f.max} value={text} disabled={off} onChange={(e) => set(e.target.value)} />;
  } else {
    input = <input className={s.input} type="text" maxLength={PARTS_CAPS.fieldText} value={text} disabled={off} onChange={(e) => set(e.target.value)} />;
  }
  return (
    <label className={s.field}>
      <span className={s.fieldLabel}>{name}</span>
      {input}
    </label>
  );
}

export function FormBody({ part, ui, slot }: { part: FormPart; ui: ActUi; slot: number }): ReactElement {
  const key = String(slot);
  const [values, setValues] = useState<FormValues>(() => formDefaults(part));
  const [back] = useState(backFocus);
  const open = confirmOf(ui, key);
  // The fields are off while this form's confirm is open: Run sends the values the question shows.
  const fieldsOff = isOff(ui) || open !== null;
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (isOff(ui) || open !== null) return;
    back.press(0);
    ui.pressForm(key, part, values);
  };
  return (
    <>
      {part.title !== undefined && <div className={s.label}>{cleanText(part.title, PARTS_CAPS.title)}</div>}
      <div className={s.ctlBox}>
        <form className={s.form} onSubmit={submit} noValidate>
          {part.fields.map((f) => (
            <Field key={f.name} f={f} value={values[f.name]} off={fieldsOff} set={(v) => setValues((old) => ({ ...old, [f.name]: v }))} />
          ))}
          {open ? (
            <ConfirmLine ui={ui} call={open} onCancel={() => back.cancel(ui.cancel)} />
          ) : (
            <div className={s.ctlRow}>
              <button ref={back.ref(0)} type="submit" className={s.btn} disabled={isOff(ui)} title={offTitle(ui)}>{label(part.submit)}</button>
            </div>
          )}
        </form>
        <ResultOf ui={ui} at={key} />
      </div>
    </>
  );
}
