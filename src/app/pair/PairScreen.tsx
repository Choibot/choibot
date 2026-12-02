// src/app/pair/PairScreen.tsx — the pairing screen of one more device (page.tsx), with no state
// and no effect: its lines, what the screen shows after each answer of a claim, one claim, and the
// markup of each view. page.tsx holds the state and the effects; a test can draw this part.
import type { FormEvent } from "react";
import { BrandMark } from "../../components/BrandMark";
import { claimAddDevice, pairWords, type AddClaimError, type deviceKind } from "../../lib/addDevice";
import { DISPLAY_NAME } from "../../../server/brand";
import s from "../first-run/page.module.css";

// "press" is not a line: it shows the button. The page has no name field, so a "name" answer
// shows as "failed".
export type LineError = Exclude<AddClaimError, "press" | "name">;
// Any paired device can show the new picture: the line does not say which one.
export const AGAIN = "Scan the new picture.";
export const ERRORS: Record<LineError, string> = {
  wrong: "This code is not correct. Check it and try again.",
  gone: `This code does not work now. It was used, or it is older than 5 minutes. ${AGAIN}`,
  spent: `Too many wrong codes, so this code stopped. ${AGAIN}`,
  storage: "This browser cannot keep the pairing. Open this page in Safari or Chrome, not inside another app.",
  failed: "The pairing did not work. Try again.",
  off: "This console does not pair a device with a code from a paired device.",
};
// After these answers a new press of the same code cannot work: the line shows with no button.
// (A typed code that is gone or spent keeps the field: a new code can go in.)
const DEAD_LINK: ReadonlySet<LineError> = new Set(["gone", "spent", "off", "storage"]);
const DEAD_ALWAYS: ReadonlySet<LineError> = new Set(["off", "storage"]);

// wait: the title only (the paired check, or the first claim of the code of the link). press: the
// console asked for a press, one button claims the code of the link. type: no code in the link,
// the field and the button. stop: a line, and nothing to press. added: the claim worked.
// already: this browser was paired before it came here.
export type View = "wait" | "press" | "type" | "stop" | "added" | "already";
export type Kind = ReturnType<typeof deviceKind>;

// What the screen shows after one answer. view null: the view stays (a typed code that failed).
export type ClaimOutcome = { view: View | null; error: LineError | null };

// `typed`: the code is from the field, not from the link.
export function claimOutcome(r: Awaited<ReturnType<typeof claimAddDevice>>, typed: boolean): ClaimOutcome {
  if (r.ok) return { view: "added", error: null };
  if (r.error === "press") return { view: "press", error: null };
  const e: LineError = r.error === "name" ? "failed" : r.error;
  // A code of the link that is not correct goes into the field, so it can be checked.
  if (e === "wrong") return { view: "type", error: e };
  if (DEAD_ALWAYS.has(e) || (!typed && DEAD_LINK.has(e))) return { view: "stop", error: e };
  // failed: a new press can work.
  return { view: typed ? null : "press", error: e };
}

// One claim of a code. `auto`: the code of the link (a console behind the door pairs with no
// press). `deps`: what a test puts in place of the request and the browser's store.
export async function pairClaim(
  code: string, label: string, o: { auto: boolean; typed: boolean }, deps?: Parameters<typeof claimAddDevice>[2],
): Promise<ClaimOutcome> {
  return claimOutcome(await claimAddDevice(code, label, deps, { auto: o.auto }), o.typed);
}

// The screen of each view. `kind`: null until the browser runs the page (then the title has the
// right noun from the start).
export function PairScreen({ kind, view, error, code, busy, onCode, onSubmit, onOpen }: {
  kind: Kind | null; view: View; error: LineError | null; code: string; busy: boolean;
  onCode: (code: string) => void; onSubmit: (e: FormEvent) => void; onOpen: () => void;
}) {
  const w = kind ? pairWords(kind) : null;
  return (
    <main className={s.screen}>
      <div className={s.card}>
        <div className={s.head}>
          <BrandMark size={36} />
          {w && <h1 className={s.title}>{w.title}</h1>}
        </div>
        {!w || view === "wait" ? null : view === "added" || view === "already" ? (
          <div className={s.form}>
            <p className={s.done} role="status">
              <i className={s.dot} aria-hidden />
              {view === "already" ? "This device is paired already." : w.done}
            </p>
            {view === "already" && <button type="button" className={s.btn} onClick={onOpen} autoFocus>Open {DISPLAY_NAME}</button>}
          </div>
        ) : view === "stop" ? (
          <div className={s.form}>
            {error && <p id="pair-error" className={s.err} role="alert">{ERRORS[error]}</p>}
          </div>
        ) : (
          <form className={s.form} onSubmit={onSubmit} aria-label={w.button}>
            {view === "type" && (
              <label className={s.field}>
                <span className={s.label}>Code from the paired device</span>
                <input
                  className={s.input} value={code} placeholder="XXXX-XXXX" maxLength={24}
                  autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} enterKeyHint="go"
                  aria-invalid={error === "wrong" ? true : undefined} aria-describedby={error ? "pair-error" : undefined}
                  onChange={(e) => onCode(e.target.value)}
                />
              </label>
            )}
            {error && <p id="pair-error" className={s.err} role="alert">{ERRORS[error]}</p>}
            <button type="submit" className={s.btn} disabled={busy || !code.trim()}>{w.button}</button>
          </form>
        )}
      </div>
    </main>
  );
}
