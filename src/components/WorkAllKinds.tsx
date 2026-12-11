// src/components/WorkAllKinds.tsx — the dialogs of an added kind on the Work page: new and remove.
// A kind name is written by the user or by a lead: it shows as plain text.
"use client";
import { useRef, useState } from "react";
import { Dialog } from "./WorkAllParts";
import { KIND_NAME_MAX, kindNameError, type OwnKind } from "../lib/allWork";
import s from "./WorkAll.module.css";

// A new kind: one field, one press. `onSave` gives null when the kind is saved (the page closes the
// dialog), else the sentence to show.
export function KindDialog({ kinds, onClose, onSave }: { kinds: readonly OwnKind[]; onClose(): void; onSave(name: string): Promise<string | null> }) {
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submit = async () => {
    if (busy) return;
    const bad = kindNameError(name, kinds);
    if (bad) { setErr(bad); input.current?.focus(); return; }
    setBusy(true);
    const fail = await onSave(name);
    if (fail !== null) { setBusy(false); setErr(fail); }
  };
  return (
    <Dialog label="New kind" onClose={onClose} onSubmit={() => void submit()}>
      <h2>New kind</h2>
      <p>All leads see it and can give it to their tasks.</p>
      <label className={s.ff}>
        <span>Kind</span>
        <input ref={input} name="name" value={name} maxLength={KIND_NAME_MAX} placeholder="For example: Sales" onChange={(e) => { setName(e.target.value); setErr(""); }} />
      </label>
      <span className={s.err} role="status">{err}</span>
      <div className={s.dacts}>
        <button type="button" className={s.btn} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${s.btn} ${s.pri}`} disabled={busy}>Add the kind</button>
      </div>
    </Dialog>
  );
}

// Remove an added kind: the page asks first, and says what goes with it.
export function RemoveKindDialog({ kind, onClose, onRemove }: { kind: OwnKind; onClose(): void; onRemove(): Promise<string | null> }) {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    const fail = await onRemove();
    if (fail !== null) { setBusy(false); setErr(fail); }
  };
  return (
    <Dialog label="Remove the kind" onClose={onClose} onSubmit={() => void submit()}>
      <h2>Remove “{kind.name}”?</h2>
      <p>Its tasks get no kind. Nothing else changes.</p>
      <span className={s.err} role="status">{err}</span>
      <div className={s.dacts}>
        <button type="button" className={s.btn} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${s.btn} ${s.pri}`} disabled={busy}>Remove the kind</button>
      </div>
    </Dialog>
  );
}
