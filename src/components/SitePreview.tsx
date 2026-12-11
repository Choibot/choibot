// src/components/SitePreview.tsx — "Look at it" (spec 4c): a button on a site ticket and on each row
// of Settings > Sites. A press asks the console for a preview key (lib/sites previewSite) and opens
// the copy in a frame over the whole window. The bar: "Preview: <title>", "by agent "<name>" · <n>
// files", Close. Escape or Close shuts it; the focus goes back to the button.
//
// The frame: sandbox="allow-scripts" (no allow-same-origin: the page has no origin of its own),
// no referrer, the folder's index.html. The server sends the same policy with every file
// (server/sites/serve.ts). While the preview is open, no key reaches the page under it (the Queue's
// keys, for one). Every string here is plain text: the title and the name are the agent's.
// "Open in a new tab" (OpenSiteTab): a tab key (lib/sites tabSite), not the preview key. The server
// sends the frame's sandbox (allow-scripts, no origin of its own) and adds no fetch and no outside
// file: files of the console's own host and data: only, no fetch, no form, no frame
// (server/sites/serve.ts SITE_TAB_CSP). The key lives 5 minutes and its page opens one time. The tab has no opener and no
// referrer (lib/newTab.ts).
"use client";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
// @ts-expect-error The repo has no types for react-dom. The one function used is typed below.
import { createPortal as toPortal } from "react-dom";
import { startNewTab, TAB_BLOCKED } from "../lib/newTab";
import { LOOK_AT_IT, previewBarWords, previewSite, tabSite, type PreviewFacts } from "../lib/sites";
import { ExternalIcon } from "./SideIcons";
import s from "./SitePreview.module.css";

const createPortal = toPortal as (node: ReactNode, to: Element) => ReactNode;

// The overlay's markup (pure: the tests render it).
export function SitePreviewView({ facts, url, onClose, closeRef, frameRef }: {
  facts: PreviewFacts; url: string; onClose: () => void;
  closeRef?: Ref<HTMLButtonElement>; frameRef?: Ref<HTMLIFrameElement>;
}) {
  const words = previewBarWords(facts);
  return (
    <div className={s.overlay} role="dialog" aria-modal="true" aria-label={words.title} data-site-preview="">
      <div className={s.bar}>
        <span className={s.title}>{words.title}</span>
        <span className={s.by}>{words.by}</span>
        <button ref={closeRef} type="button" className={s.close} onClick={onClose}>Close</button>
      </div>
      <iframe ref={frameRef} className={s.frame} title={words.title} sandbox="allow-scripts" referrerPolicy="no-referrer" src={`${url}index.html`} />
    </div>
  );
}

// The overlay, on top of the page (document.body). Every key stops at the window while it is open:
// Escape closes, Tab goes between Close and the frame. A focus that leaves the overlay comes back
// to Close.
function SitePreview({ facts, url, onClose }: { facts: PreviewFacts; url: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const shut = useRef(onClose);
  shut.current = onClose;
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); shut.current(); return; }
      if (e.key === "Tab") {
        e.preventDefault();
        if (document.activeElement === closeRef.current) frameRef.current?.focus();
        else closeRef.current?.focus();
      }
    };
    const onFocus = (e: FocusEvent) => {
      const box = closeRef.current?.closest("[data-site-preview]");
      if (box && e.target instanceof Node && !box.contains(e.target)) closeRef.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", stop, true);
    window.addEventListener("keypress", stop, true);
    document.addEventListener("focusin", onFocus, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", stop, true);
      window.removeEventListener("keypress", stop, true);
      document.removeEventListener("focusin", onFocus, true);
    };
  }, []);
  return createPortal(<SitePreviewView facts={facts} url={url} onClose={onClose} closeRef={closeRef} frameRef={frameRef} />, document.body);
}
const stop = (e: Event) => e.stopPropagation();

// The button and its preview. `label`: the button's name for a screen reader. A refusal shows in
// `onError` when given (Settings has one error line), else next to the button.
export function LookAtIt({ siteId, facts, className, errClass, label, onError }: {
  siteId: string; facts: PreviewFacts; className: string; errClass?: string; label?: string; onError?: (text: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLButtonElement>(null);
  const open = async () => {
    setBusy(true); setError(""); onError?.("");
    const r = await previewSite(siteId);
    setBusy(false);
    if (r.ok) setUrl(r.url);
    else if (onError) onError(r.error);
    else setError(r.error);
  };
  const close = () => { setUrl(null); ref.current?.focus(); };
  return (
    <>
      <button ref={ref} type="button" className={className} disabled={busy} aria-label={label} onClick={() => void open()}>{LOOK_AT_IT}</button>
      {error && <span className={errClass} role="alert">{error}</span>}
      {url && <SitePreview facts={facts} url={url} onClose={close} />}
    </>
  );
}

export function OpenSiteTab({ siteId, className, errClass, label = "Open in a new tab" }: {
  siteId: string; className: string; errClass?: string; label?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The tab opens in the press (lib/newTab.ts); it goes to the copy when the key comes.
  const open = async () => {
    setError("");
    const tab = startNewTab();
    if (!tab) { setError(TAB_BLOCKED); return; }
    setBusy(true);
    const r = await tabSite(siteId);
    setBusy(false);
    if (!r.ok) { tab.close(); setError(r.error); }
    else if (!tab.go(r.url)) setError("The copy did not open in a new tab. Try again.");
  };
  return (
    <>
      <button type="button" className={className} disabled={busy} title="Opens the copy in a new tab, with the limits of the preview: no fetch and no outside files" onClick={() => void open()}>{label}<ExternalIcon size={10} /></button>
      {error && <span className={errClass} role="alert">{error}</span>}
    </>
  );
}
