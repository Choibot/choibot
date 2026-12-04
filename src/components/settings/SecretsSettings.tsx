// src/components/settings/SecretsSettings.tsx — Settings, "Secrets": the secrets that agents,
// recurring tasks and widget scripts use by name (server/secrets/api.ts). The list shows names,
// notes and the last use; never a value. A value goes to the server one time, from a password
// field that React does not control: no state, prop or attribute ever holds it, and the field is
// gone from the page after a Save. The list, Add, Replace and Delete all need a paired device (the
// server's USER gate).
"use client";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { getChiefState, hasUserToken, subscribeChiefState } from "../../lib/chief";
import { addSecret, changedText, cleanName, deleteSecret, deleteWords, fetchSecrets, replaceSecret, usedText, writeState, type SecretRow } from "../../lib/secrets";
import { secretsStatus, type Read } from "../../lib/settings";
import { useRemembered, viewMemory } from "../../lib/viewCache";
import { Block, cx as s, Empty, ErrorLine, Field, Form, Note, Row, StatusLine, type SectionProps } from "./kit";

// = server/secrets/rules.ts (the name is 2-63 characters; the note at most 120).
const NAME_MAX = 63;
const NOTE_MAX = 120;
// The second press of Delete must come in this time.
const ASK_MS = 4000;

// The list seen last (lib/viewCache): the page opens on it and reads again. (The render test
// puts a list in it.)
export const secretsSeen = viewMemory<Read<SecretRow>>(1);

// The open form: Add (at the top of the list), or Replace of one secret (in place of its row).
type Open = null | { kind: "add" } | { kind: "replace"; name: string };

// The phone layout (a third line with the last use and the buttons) is CSS only (.phoneBody).
export function SecretsSettings(_: SectionProps) {
  const [read, setRead] = useRemembered(secretsSeen, "secrets", null);
  const load = useCallback(async () => {
    const next = await fetchSecrets();
    // A failed read keeps the list seen before.
    setRead((prev) => (next && "error" in next && prev && "rows" in prev ? prev : next));
  }, [setRead]);
  useEffect(() => { void load(); }, [load]);

  // The pairing state of this browser (read after the first frame: no localStorage on the server).
  const [pair, setPair] = useState({ token: false, refused: false });
  useEffect(() => {
    const sync = () => setPair({ token: hasUserToken(), refused: getChiefState().pairRequired });
    sync();
    return subscribeChiefState(sync);
  }, []);
  const { canWrite, pairLine } = writeState(read, pair.token, pair.refused);

  const [open, setOpen] = useState<Open>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const adding = open?.kind === "add";
  const close = () => { setOpen(null); setErr(""); };

  const remove = async (name: string) => {
    setBusy(true); setErr("");
    const r = await deleteSecret(name);
    setBusy(false);
    if (!r.ok) setErr(r.error);
    await load();
  };

  const rows = read && "rows" in read ? read.rows : [];
  const now = Date.now();
  const showList = adding || rows.length > 0 || (read !== null && !("error" in read));
  // An error of a form shows in the form; an error of Delete under the list.
  const listErr = open ? "" : err;

  return (
    <div className={s.secrets}>
      <StatusLine status={secretsStatus(read)} right={!adding && (
        <button type="button" className={s.btn} disabled={!canWrite || busy} onClick={() => { setErr(""); setOpen({ kind: "add" }); }}>Add secret</button>
      )} />
      {showList && (
        <Block>
          {adding && (
            <SecretForm key="add" busy={busy} canWrite={canWrite} err={err} onCancel={close}
              onSave={async (p) => {
                setBusy(true); setErr("");
                const r = await addSecret({ name: p.name, value: p.value ?? "", note: p.note });
                setBusy(false);
                if (!r.ok) { setErr(r.error); return false; }
                close(); await load();
                return true;
              }} />
          )}
          {/* The status line already says "No secrets". */}
          {rows.length === 0 && !adding && <Empty>Add one, and your agents can use it by its name.</Empty>}
          {rows.map((r) => (open?.kind === "replace" && open.name === r.name ? (
            <SecretForm key={r.name} replace={r} busy={busy} canWrite={canWrite} err={err} onCancel={close}
              onSave={async (p) => {
                const parts = { ...(p.value ? { value: p.value } : {}), ...(p.note !== r.note ? { note: p.note } : {}) };
                // Nothing new: nothing to send.
                if (parts.value === undefined && parts.note === undefined) { close(); return true; }
                setBusy(true); setErr("");
                const res = await replaceSecret(r.name, parts);
                setBusy(false);
                if (!res.ok) { setErr(res.error); return false; }
                close(); await load();
                return true;
              }} />
          ) : (
            <Row key={r.name} className={`${s.rowTall} ${s.secretRow}${r.note ? "" : ` ${s.secretBare}`}`} title={changedText(r.changedAt, r.changedBy)}>
              <div className={s.stack}>
                <span className={`${s.mono} ${s.secretName}`}>{r.name}</span>
                {r.note && <span className={s.help}>{r.note}</span>}
              </div>
              <div className={s.secretTail}>
                <span className={s.used}>{usedText(r.usedAt, r.usedByLabel, now)}</span>
                <span className={s.secretActs}>
                  <button type="button" className={`${s.btn} ${s.quiet}`} disabled={!canWrite || busy} aria-label={`Replace ${r.name}`}
                    onClick={() => { setErr(""); setOpen({ kind: "replace", name: r.name }); }}>Replace</button>
                  <DeleteButton name={r.name} disabled={!canWrite || busy} onDelete={() => void remove(r.name)} />
                </span>
              </div>
            </Row>
          )))}
        </Block>
      )}
      <ErrorLine text={listErr} />
      {/* Said once: not when the page head says it, and not under an error that says it. */}
      {pairLine && !err && <Note>Pair a device to add secrets</Note>}
      <Note>An agent that can use a secret can also read it and can send it out.</Note>
    </div>
  );
}

// The form of Add (Name, Value, Note) or of Replace (the name as text, Value, Note). The value is
// read from the field one time, at Save; the field is cleared on Cancel and after a Save that
// worked, and keeps what was typed after an error (the person can correct the name).
function SecretForm({ replace, busy, canWrite, err, onSave, onCancel }: {
  replace?: SecretRow; busy: boolean; canWrite: boolean; err: string;
  onSave: (p: { name: string; value: string | undefined; note: string }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [note, setNote] = useState(replace?.note ?? "");
  const valueRef = useRef<HTMLInputElement>(null);

  // Capitals as the person types; a character that a name cannot have does not appear. The caret
  // stays after the same character (the field's text is set here, so React does not move it).
  const onName = (e: ChangeEvent<HTMLInputElement>) => {
    const el = e.target;
    const caret = cleanName(el.value.slice(0, el.selectionStart ?? el.value.length)).length;
    const next = cleanName(el.value);
    if (el.value !== next) { el.value = next; el.setSelectionRange(caret, caret); }
    setName(next);
  };
  const cancel = () => {
    if (valueRef.current) valueRef.current.value = "";
    onCancel();
  };
  const submit = async () => {
    const field = valueRef.current;
    if (!field || busy) return;
    const ok = await onSave({ name, value: field.value || undefined, note: note.trim() });
    if (ok) field.value = "";
  };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") cancel(); };

  return (
    <Form label={replace ? "Replace secret" : "Add secret"} onSubmit={() => void submit()}>
      {replace ? <span className={`${s.mono} ${s.secretName}`}>{replace.name}</span> : (
        <Field label="Name">
          <input className={`${s.input} ${s.monoInput}`} value={name} autoFocus disabled={busy} maxLength={NAME_MAX}
            autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false}
            onChange={onName} onKeyDown={esc} />
        </Field>
      )}
      <Field label="Value">
        {/* Not a sign-in field: no fill and no offer to keep it, by the browser or by a password manager. */}
        <input ref={valueRef} className={s.input} defaultValue="" type="password" autoComplete="off" spellCheck={false}
          data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other"
          autoFocus={!!replace} disabled={busy} onKeyDown={esc} />
      </Field>
      <Field label="Note">
        <input className={s.input} value={note} disabled={busy} maxLength={NOTE_MAX} placeholder="What it is for"
          onChange={(e) => setNote(e.target.value)} onKeyDown={esc} />
      </Field>
      <div className={s.actions}>
        <button type="submit" className={`${s.btn} ${s.primary}`} disabled={busy || !canWrite || (!replace && !name)}>
          {replace ? "Replace" : "Add secret"}
        </button>
        <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={cancel}>Cancel</button>
      </div>
      <ErrorLine text={err} />
    </Form>
  );
}

// Delete in two presses, no dialog: the first press asks ("Delete HELIUS_RPC_URL"), the second
// deletes. A press elsewhere, a move of the focus or 4 s puts it back.
function DeleteButton({ name, disabled, onDelete }: { name: string; disabled: boolean; onDelete: () => void }) {
  const [asking, setAsking] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const words = deleteWords(name, asking);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), ASK_MS);
    const away = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setAsking(false); };
    document.addEventListener("pointerdown", away, true);
    return () => { clearTimeout(t); document.removeEventListener("pointerdown", away, true); };
  }, [asking]);
  return (
    <button ref={ref} type="button" className={`${s.btn} ${asking ? s.danger : s.quiet}`} disabled={disabled}
      aria-label={words.label} onBlur={() => setAsking(false)}
      onClick={() => { if (asking) { setAsking(false); onDelete(); } else setAsking(true); }}>
      {words.text}
    </button>
  );
}
