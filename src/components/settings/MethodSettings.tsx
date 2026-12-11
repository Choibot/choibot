// src/components/settings/MethodSettings.tsx — Settings > Build method (server/settings/method.ts):
// whether code workers write a spec and a plan before a feature, then make one pull request. One
// press of the switch saves; it applies at the next start of an agent, with no restart.
"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { fetchMethodSetting, saveMethod, type MethodSetting } from "../../lib/method";
import { LOADING, type SectionStatus } from "../../lib/settings";
import { cx as s, ErrorLine, Row, StatusLine, type SectionProps } from "./kit";

type Read = MethodSetting | { error: string } | null;

export function methodStatus(r: Read): SectionStatus {
  if (!r) return LOADING;
  if ("error" in r) return { tone: "err", text: `Cannot read the setting: ${r.error}` };
  return r.on
    ? { tone: "ok", text: "On: spec for a product decision, one pull request" }
    : { tone: "off", text: "Off: workers start on the code at once" };
}

// The row: the name and its help line, the switch on the right.
export function MethodSwitch({ on, disabled, onPress }: { on: boolean; disabled: boolean; onPress: () => void }) {
  const id = useId();
  return (
    <div className={s.list}>
      <Row className={s.rowTall}>
        <div className={s.stack}>
          <span id={`${id}-name`}>Spec first</span>
          <span id={`${id}-help`} className={s.help}>
            Code workers write a spec for a product decision, then make one pull request. Applies from an agent&apos;s next start.
          </span>
        </div>
        <button type="button" role="switch" aria-checked={on} aria-labelledby={`${id}-name`} aria-describedby={`${id}-help`}
          className={s.switch} disabled={disabled} onClick={onPress} />
      </Row>
    </div>
  );
}

export function MethodSettings(_: SectionProps) {
  const [read, setRead] = useState<Read>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setRead(await fetchMethodSetting());
    } catch {
      setRead((p) => (p && !("error" in p) ? p : { error: "the console did not answer" }));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const st = read && !("error" in read) ? read : null;

  const press = async () => {
    if (!st) return;
    setBusy(true); setError("");
    const r = await saveMethod(!st.on);
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setRead({ ...st, on: r.on });
  };

  return (
    <>
      <StatusLine status={methodStatus(read)} />
      {st && <MethodSwitch on={st.on} disabled={busy || !st.canSave} onPress={() => void press()} />}
      <ErrorLine text={error || (st && !st.canSave && st.why ? st.why : "")} />
    </>
  );
}
