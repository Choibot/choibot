// src/components/SentFiles.tsx — the files of a sent message, below its text in the same bubble: a
// picture small, another file as a chip with its kind. A picture has its place from the first draw and
// keeps it when the server does not have the file any more: the chat does not move.
"use client";
import { memo } from "react";
import type { SentFile } from "../lib/sentFiles";
import { uploadSrc } from "../lib/upload";
import { AuthedImg } from "./AuthedImg";
import s from "./SentFiles.module.css";

export const SentFiles = memo(function SentFiles({ agentId, files }: { agentId: string; files: readonly SentFile[] }) {
  const pics = files.filter((f) => f.picture);
  const rest = files.filter((f) => !f.picture);
  return (
    <div className={s.files}>
      {pics.length > 0 && (
        <div className={s.row} data-many={pics.length > 1 ? "" : undefined}>
          {pics.map((f, n) => (
            <AuthedImg
              key={`${n}:${f.name}`} className={s.pic} src={uploadSrc(agentId, f.name)} loading="lazy" held
              alt={pics.length > 1 ? `${f.label} ${n + 1} of ${pics.length}` : f.label}
              failed={<span className={s.gone} title={f.path}>Picture not available</span>}
            />
          ))}
        </div>
      )}
      {rest.length > 0 && (
        <div className={s.row}>
          {rest.map((f, n) => <span key={`${n}:${f.name}`} className={s.chip} title={f.path}>{f.label}</span>)}
        </div>
      )}
    </div>
  );
});
