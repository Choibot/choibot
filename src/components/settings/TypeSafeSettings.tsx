// src/components/settings/TypeSafeSettings.tsx — Settings > Add-ons > TypeSafe checks
// (server/settings/typesafe.ts): one switch, off by default. When it is on, the console asks jev
// whether an active rule settles a choice or a question before it wakes an agent, and checks each
// new ticket before it reaches you. The help line says which text goes to TypeSafe.
"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { computerWord } from "../../lib/edition";
import { LOADING, type SectionStatus } from "../../lib/settings";
import { fetchTypeSafeSetting, saveTypeSafe, type TypeSafeSetting } from "../../lib/typesafe";
import { cx as s, ErrorLine, Row, StatusLine, type SectionProps } from "./kit";

type Read = TypeSafeSetting | { error: string } | null;

// The one sentence of what leaves the machine when the switch is on.
export const TYPESAFE_SENDS =
  "Sends text to TypeSafe: for a choice or a question, its title, body and options and your active rules; for each new ticket, its title, body and page text and the titles of the open tickets.";

export function missingSentence(missing: TypeSafeSetting["missing"]): string | null {
  if (missing === "program") return `Not available: TypeSafe's jev program is not on ${computerWord()}.`;
  if (missing === "key") return `Not available: jev on ${computerWord()} has no TypeSafe key.`;
  return null;
}

export function typeSafeStatus(r: Read): SectionStatus {
  if (!r) return LOADING;
  if ("error" in r) return { tone: "err", text: `Cannot read the setting: ${r.error}` };
  const no = missingSentence(r.missing);
  // An on switch with jev gone: the checks do nothing, and the console works as with the switch off.
  if (no) return { tone: "off", text: no };
  return r.on
    ? { tone: "ok", text: "On: jev checks tickets before they reach you" }
    : { tone: "off", text: "Off: no text goes to TypeSafe" };
}

// The row: the name and its help line, the switch on the right.
export function TypeSafeSwitch({ on, disabled, onPress }: { on: boolean; disabled: boolean; onPress: () => void }) {
  const id = useId();
  return (
    <div className={s.list}>
      <Row className={s.rowTall}>
        <div className={s.stack}>
          <span id={`${id}-name`}>TypeSafe checks</span>
          <span id={`${id}-help`} className={s.help}>{TYPESAFE_SENDS}</span>
        </div>
        <button type="button" role="switch" aria-checked={on} aria-labelledby={`${id}-name`} aria-describedby={`${id}-help`}
          className={s.switch} disabled={disabled} onClick={onPress} />
      </Row>
    </div>
  );
}

export function TypeSafeSettings(_: SectionProps) {
  const [read, setRead] = useState<Read>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setRead(await fetchTypeSafeSetting());
    } catch {
      setRead((p) => (p && !("error" in p) ? p : { error: "the console did not answer" }));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const st = read && !("error" in read) ? read : null;

  const press = async () => {
    if (!st) return;
    setBusy(true); setError("");
    const r = await saveTypeSafe(!st.on);
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setRead({ ...st, on: r.on });
  };

  // With no jev, the switch cannot turn on; a switch that is on can still turn off.
  const unavailable = !!st && st.missing !== null;
  return (
    <>
      <StatusLine status={typeSafeStatus(read)} />
      {st && (
        <TypeSafeSwitch on={st.on} disabled={busy || !st.canSave || (unavailable && !st.on)}
          onPress={() => void press()} />
      )}
      <ErrorLine text={error || (st && !st.canSave && st.why ? st.why : "")} />
    </>
  );
}
