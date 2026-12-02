// src/app/pair/page.tsx — the pairing screen of one more device. A paired device pressed "Add a
// device" and shows a code picture; this device opened the address of the picture, so the code
// is in the fragment of the address. The page claims it at once with auto: a console behind the
// ChoiBot door pairs the phone with no press (the phone confirmed on the account site); any other
// console answers "press", and the page shows one button. With no code in the address, the user
// types the code. The name of the new device is its kind ("phone", then "phone-2"…).
//
// The code never goes into a request line: the fragment stays in the browser, this page takes it
// out of the address at once, and the claim sends it in a POST body (server/chief/adddevice.ts).
"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { codeFromHash, deviceKind, pairedDevices } from "../../lib/addDevice";
import { hasUserToken } from "../../lib/chief";
import { pairClaim, PairScreen, type Kind, type LineError, type View } from "./PairScreen";

// After the "added" line, the console opens by itself.
const OPEN_AFTER_MS = 2000;
const openConsole = (): void => window.location.replace("/");

export default function PairPage() {
  const [view, setView] = useState<View>("wait");
  // null until the browser runs the page: then the title has the right noun from the start.
  const [kind, setKind] = useState<Kind | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<LineError | null>(null);
  // React runs an effect two times in development: the code of the link is claimed one time.
  const started = useRef(false);

  // `typed`: the code is from the field, not from the link.
  const claim = async (c: string, label: string, auto: boolean, typed: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    const o = await pairClaim(c, label, { auto, typed });
    setBusy(false);
    setError(o.error);
    if (o.view) setView(o.view);
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const fromLink = codeFromHash(window.location.hash);
    // The code goes out of the address bar and out of the history of this browser.
    if (window.location.hash) history.replaceState(null, "", window.location.pathname + window.location.search);
    const k = deviceKind();
    setKind(k);
    setCode(fromLink);
    void (async () => {
      // A browser with a token that still works needs no second pairing: its code stays unused.
      if (hasUserToken() && (await pairedDevices())) { setView("already"); return; }
      if (!fromLink) { setView("type"); return; }
      await claim(fromLink, k, true, false);
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- one time, at the start

  useEffect(() => {
    if (view !== "added") return;
    const t = setTimeout(openConsole, OPEN_AFTER_MS);
    return () => clearTimeout(t);
  }, [view]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !code.trim() || !kind) return;
    await claim(code, kind, false, view === "type");
  };

  return (
    <PairScreen kind={kind} view={view} error={error} code={code} busy={busy}
      onCode={(c) => { setCode(c); setError(null); }} onSubmit={(e) => void submit(e)} onOpen={openConsole} />
  );
}
