// src/components/ComposerFiles.tsx — the files of the message, above its text in the message box
// (lib/composerFiles): a picture as a small square, each other file as a chip with its name.
"use client";
import type { BoxFile } from "../lib/composerFiles";
import { CloseIcon } from "./SideIcons";
import s from "./ComposerFiles.module.css";

// `onRemove`: `byKey` = the button had the focus, and it goes away with the file.
export function FileRow({ files, onRemove }: { files: readonly BoxFile[]; onRemove: (key: string, byKey: boolean) => void }) {
  if (files.length === 0) return null;
  return (
    <ul className={s.row} aria-label="Files of the message">
      {files.map((f) => {
        const square = f.picture && f.state !== "gone" && (f.url !== undefined || f.loading === true);
        return (
          <li key={f.key} className={square ? s.pic : s.chip} data-state={f.state} title={f.name}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {square && f.url !== undefined && <img src={f.url} alt={f.name} />}
            {(f.state === "up" || f.loading) && <span className={s.wait} role="img" aria-label={f.loading ? "Loading" : "Uploading"} />}
            {!square && <span className={s.name}>{f.state === "gone" ? "Picture not available" : f.name}</span>}
            {/* As Send: a press does not take the focus out of the text. */}
            <button
              type="button" className={s.remove} title="Remove" aria-label={`Remove ${f.name}`} onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => onRemove(f.key, e.currentTarget === document.activeElement)}
            ><CloseIcon size={10} /></button>
          </li>
        );
      })}
    </ul>
  );
}
