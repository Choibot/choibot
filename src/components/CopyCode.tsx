// src/components/CopyCode.tsx — a one-time code that the person carries to another page or app
// (GitHub, Telegram, a phone): the code large, on its own line, and "Copy" next to it. A press
// copies the code as it shows. With no clipboard (a page on http, a refusal of the browser), the
// code is selected and the button says which keys copy it. A click on the code selects all of it.
// Not for a code that the person pastes INTO a page of the console.
"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { cx as k } from "./settings/kit";
import s from "./CopyCode.module.css";

/** How long the button says "Copied". */
export const COPIED_MS = 2000;
export const COPY_NAME = "Copy the code";

/** "copy": the button waits; "copied": the clipboard has the code; "keys": the code is selected. */
export type CopySay = "copy" | "copied" | "keys";

type Clip = { writeText: (text: string) => Promise<void> };
export type CopyDeps = { clipboard?: Clip | null; select?: (el: Node | null) => void };

/** The keys that copy a selection on this device. */
export function copyKeys(nav: { platform?: string; userAgent?: string } | undefined = globalThis.navigator): string {
  return /Mac|iPhone|iPad|iPod/.test(`${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`) ? "Press ⌘C" : "Press Ctrl+C";
}

/** The words of the button. */
export const copyWord = (say: CopySay, keys = copyKeys()): string => (say === "copied" ? "Copied" : say === "keys" ? keys : "Copy");

/** Select the whole text of an element, for a copy by hand. */
export function selectAll(el: Node | null): void {
  const sel = el && typeof document !== "undefined" ? document.getSelection() : null;
  if (!el || !sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Copy `text`. "copied" when the clipboard took it; else `el` is selected and the answer is "keys". */
export async function copyCode(text: string, el: Node | null, deps: CopyDeps = {}): Promise<"copied" | "keys"> {
  const clip = deps.clipboard !== undefined ? deps.clipboard : (globalThis.navigator?.clipboard ?? null);
  try {
    if (!clip) throw new Error("no clipboard");
    await clip.writeText(text);
    return "copied";
  } catch {
    (deps.select ?? selectAll)(el);
    return "keys";
  }
}

/** The press and the way back to "Copy" after COPIED_MS. `stop`: no timer is left (a new code, an unmount). */
export function copyPress(set: (say: CopySay) => void, deps: CopyDeps = {}): { press: (text: string, el: Node | null) => Promise<void>; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => { if (timer) clearTimeout(timer); timer = null; };
  return {
    stop,
    press: async (text, el) => {
      const said = await copyCode(text, el, deps);
      stop();
      set(said);
      if (said === "copied") timer = setTimeout(() => { timer = null; set("copy"); }, COPIED_MS);
    },
  };
}

// `name`: what the code is, for a screen reader. `long`: a whole message to send (a command and
// the code): smaller, and the line breaks before the code, never inside it.
export function CopyCode({ code, name = "One-time code", long = false }: { code: string; name?: string; long?: boolean }) {
  const ref = useRef<HTMLOutputElement>(null);
  const [say, setSay] = useState<CopySay>("copy");
  const ctl = useMemo(() => copyPress(setSay), []);
  useEffect(() => () => ctl.stop(), [ctl]);
  // A new code: the button says "Copy" again.
  useEffect(() => { ctl.stop(); setSay("copy"); }, [code, ctl]);
  const cut = long ? code.lastIndexOf(" ") + 1 : 0;
  return (
    <div className={s.line} data-copy-code="">
      <output ref={ref} className={s.code} aria-label={name} data-long={long ? "" : undefined}>
        {cut > 0 ? <>{code.slice(0, cut)}<span className={s.nb}>{code.slice(cut)}</span></> : code}
      </output>
      <button type="button" className={`${k.btn} ${s.copy}`} aria-label={COPY_NAME} onClick={() => void ctl.press(code, ref.current)}>{copyWord(say)}</button>
      <span className={s.said} role="status">{say === "copy" ? "" : say === "copied" ? "Copied" : `The code is selected. ${copyKeys()} to copy it.`}</span>
    </div>
  );
}
