// src/components/SecretAsk.tsx — a secret ticket (an agent asks the person for a secret): the ask,
// the name and the note as the agent wrote them, one value field, the line on who can use it, then
// Save secret · No. When the name is in use (Settings > Secrets), the ticket says so before the
// save, and the button is Replace secret. The same part in the Queue (desktop and phone) and in the
// ticket card in the chat.
//
// The value field is not controlled by React: no state, prop, attribute, draft or storage holds the
// value. It is read one time, at the save, and goes in the body of one POST (lib/secretAsk
// postSecret). The field is emptied after the save and when the ticket leaves the screen. Only the
// person answers, and only here in the console. Every string is plain text (React text nodes).
"use client";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import {
  bindSecretField, inUseLine, pressSecretSave, REPLACE_SECRET_LABEL, SAVE_SECRET_LABEL, saveFromField, SECRET_PLACEHOLDER, SECRET_SHARE_LINE,
  secretAskLine, useFieldFacts, type SecretFieldLink, type SecretSave,
} from "../lib/secretAsk";
import { fetchSecrets, type SecretRow } from "../lib/secrets";
import { usePinAnswer } from "../lib/useQueueRun";
import { shortId, useAgentTitle, type PinCls } from "./PinPreview";
import { KeyIcon, LockIcon, PersonIcon } from "./SideIcons";
import s from "./SecretAsk.module.css";

// The name's row of Settings > Secrets, read one time, and again after a refusal. Null: the name
// is not in use, or the read failed (the server still refuses an add of a name in use; the ticket
// then reads again and shows Replace secret).
function useNameRow(name: string, enabled: boolean): [SecretRow | null, () => void] {
  const [row, setRow] = useState<SecretRow | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled || !name) return;
    let live = true;
    void fetchSecrets().then((r) => { if (live && r && "rows" in r) setRow(r.rows.find((x) => x.name === name) ?? null); });
    return () => { live = false; };
  }, [name, enabled, tick]);
  return [row, () => setTick((n) => n + 1)];
}

// What the person can do. Absent: a device that is not paired (no field, no buttons).
export type SecretAnswer = {
  readOnly: boolean; cls: PinCls;
  // `byPointer`: a press of the pointer (a view with a shift guard checks it).
  onNo: (byPointer: boolean) => void;
  onSave: (value: string, replace: boolean) => Promise<SecretSave>;
  // A press of Save secret: through the view's own guard, as No (absent: straight to the field).
  onPress?: (byPointer: boolean) => void;
};

// Save secret (Replace secret) · No, busy while the answer runs. A press of Save goes to the
// ticket's field (pressSecretSave), which holds the value. `keys`: show s and n. `errors`: the
// text of a refusal shows here (false: the view shows it in its own place).
export function SecretButtons({ item, cls, keys, phone = false, errors = true, onNo, onPress }: {
  item: QueueItem; cls: PinCls; keys: boolean; phone?: boolean; errors?: boolean; onNo: (byPointer: boolean) => void;
  onPress?: (byPointer: boolean) => void;
}) {
  const { busy, error } = usePinAnswer(item.id);
  const { filled, inUse } = useFieldFacts(item.id);
  return (
    <div className={`${s.answer} ${phone ? s.phoneAnswer : ""}`} data-secret-buttons="">
      <div className={`${cls.acts} ${s.btns}`} role="group" aria-label="Answer">
        <button type="button" className={`${cls.b} ${cls.pri}`} disabled={busy || !filled} onClick={(e: MouseEvent) => { if (onPress) onPress(e.detail !== 0); else pressSecretSave(item.id); }}>
          {inUse ? REPLACE_SECRET_LABEL : SAVE_SECRET_LABEL}{keys ? <kbd className={cls.key}>s</kbd> : null}
        </button>
        <button type="button" className={cls.b} disabled={busy} onClick={(e: MouseEvent) => onNo(e.detail !== 0)}>
          No{keys ? <kbd className={cls.key}>n</kbd> : null}
        </button>
      </div>
      {errors && error && <span className={`${cls.err} ${s.err}`} role="alert">{error}</span>}
    </div>
  );
}

export function SecretAsk({ item, phone, card = false, agentTitle, answer, buttons = true }: {
  item: QueueItem; phone: boolean; agentTitle?: string;
  /** The ticket card in the chat: no keys, the buttons at the left, the refusal in the card's own line. */
  card?: boolean;
  answer?: SecretAnswer;
  /** false: the pane shows the buttons in its own foot (SecretButtons), as for any other ticket. */
  buttons?: boolean;
}) {
  const name = item.secret?.name ?? "";
  const note = item.secret?.note ?? "";
  const fetched = useAgentTitle(item.agentId, agentTitle !== undefined);
  const line = secretAskLine(agentTitle ?? fetched ?? shortId(item.agentId));
  const canWrite = !!answer && !answer.readOnly;
  const [row, reread] = useNameRow(name, canWrite);
  const inUse = row !== null;
  const { busy } = usePinAnswer(item.id);
  const fieldId = useId();
  const ref = useRef<HTMLInputElement>(null);
  const [shown, setShown] = useState(false);

  // The save: the value is read from the field here, one time.
  const save = useRef<() => void>(() => {});
  save.current = () => {
    const el = ref.current;
    if (!el || !answer || answer.readOnly || busy) return;
    void saveFromField(el, inUse, answer.onSave).then((r) => {
      if (r === "empty") return;
      if (r.ok) {
        link.current?.set({ filled: false });
        setShown(false);
      } else if (!r.item) {
        // The name came in use (or left it) since the read: read again; the button follows.
        reread();
      }
    });
  };
  const id = item.id;
  const link = useRef<SecretFieldLink | null>(null);
  useEffect(() => {
    if (!canWrite) return undefined;
    const l = bindSecretField(id, () => save.current());
    link.current = l;
    return () => { l.end(); if (link.current === l) link.current = null; };
  }, [id, canWrite]);
  useEffect(() => { if (canWrite) link.current?.set({ inUse }); }, [id, canWrite, inUse]);
  // The value goes with the field: nothing keeps it when the ticket leaves the screen.
  useEffect(() => {
    const el = ref.current;
    return () => { if (el) el.value = ""; };
  }, [canWrite]);

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Enter") { e.preventDefault(); save.current(); }
    else if (e.key === "Escape") { e.preventDefault(); e.currentTarget.blur(); }
  };

  return (
    <div className={[s.secret, phone ? s.phone : "", card ? s.card : ""].filter(Boolean).join(" ")} data-secret-ask="">
      <p className={s.ask}><span className={s.icon}><KeyIcon /></span><span>{line.before}<b>{line.name}</b>{line.after}</span></p>
      <dl className={s.rows}>
        <div className={s.row}><dt>Name</dt><dd className={s.mono}>{name}</dd></div>
        {note && <div className={s.row}><dt>Note</dt><dd>{note}</dd></div>}
        {canWrite && (
          <div className={s.row}>
            <dt><label htmlFor={fieldId}>Value</label></dt>
            <dd>
              <div className={s.field}>
                <span className={s.icon}><LockIcon /></span>
                {/* Not a sign-in field: no fill and no offer to keep it, by the browser or by a password manager. */}
                <input
                  ref={ref} id={fieldId} className={s.input} type={shown ? "text" : "password"} defaultValue=""
                  autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other" data-secret-value=""
                  placeholder={SECRET_PLACEHOLDER} disabled={busy}
                  onInput={(e) => link.current?.set({ filled: e.currentTarget.value !== "" })} onKeyDown={onKey}
                />
                <button type="button" className={s.show} aria-pressed={shown} aria-controls={fieldId} onClick={() => setShown((v) => !v)}>
                  {shown ? "Hide" : "Show"}
                </button>
              </div>
            </dd>
          </div>
        )}
      </dl>
      {canWrite && row && <p className={s.inUse} data-secret-in-use=""><i className={s.dot} aria-hidden />{inUseLine(row, Date.now())}</p>}
      <p className={s.share}><span className={s.icon}><PersonIcon /></span>{SECRET_SHARE_LINE}</p>
      {answer && canWrite && buttons && (
        <SecretButtons item={item} cls={answer.cls} keys={!phone && !card} phone={phone} errors={!card} onNo={answer.onNo} {...(answer.onPress ? { onPress: answer.onPress } : {})} />
      )}
    </div>
  );
}
