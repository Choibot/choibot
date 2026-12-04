"use client";
// src/components/QueueFiles.tsx — the files of a ticket, under its text: one row for each file.
// A row shows the kind of the file, its name without its type, then its true type and its size
// ("MP4 · 48.2 MB"), and one download icon. The whole row is the button: a press saves the file.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { QueueItem } from "../../server/chief/queue/types";
import { downloadFile, fileSizeText } from "../lib/queueFiles";
import { CheckIcon, RefreshIcon } from "./SideIcons";
import s from "./QueueFiles.module.css";

// The name of a file and its true type: the part after the LAST dot, so "invoice.pdf.exe" is an
// EXE. A name with no such part (no dot, or a dot at the start only) has no type.
export function nameParts(name: string): { stem: string; ext: string } {
  const m = /^(.+)\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? { stem: m[1]!, ext: m[2]!.toUpperCase() } : { stem: name, ext: "" };
}

// A long name keeps its start and its end, with "…" between them: the end of a name often tells
// two files apart ("…session-1", "…session-2"). The whole name is in the row's title.
const TITLE_MAX = 64;
const TITLE_END = 20;
export function shortName(name: string): string {
  if (name.length <= TITLE_MAX) return name;
  return `${name.slice(0, TITLE_MAX - TITLE_END - 1)}…${name.slice(-TITLE_END)}`;
}

export type FileKind = "video" | "picture" | "document" | "archive" | "text" | "other";
const KINDS: Record<string, FileKind> = {};
const kinds = (kind: FileKind, types: string) => { for (const t of types.split(" ")) KINDS[t] = kind; };
kinds("video", "MP4 MOV WEBM MKV AVI M4V");
kinds("picture", "PNG JPG JPEG GIF WEBP SVG HEIC AVIF BMP");
kinds("document", "PDF DOC DOCX ODT RTF PPT PPTX KEY XLS XLSX ODS PAGES");
kinds("archive", "ZIP TAR GZ TGZ 7Z RAR BZ2 XZ ZST");
kinds("text", "TXT MD LOG CSV JSON YAML YML TS TSX JS PY SH HTML CSS XML SQL");
export const kindOf = (ext: string): FileKind => KINDS[ext] ?? "other";

// The console's icon style (SideIcons): a 16 grid, a 1.5 line, round ends.
function Icon({ children }: { children: ReactNode }) {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" style={{ flex: "none" }}>
      {children}
    </svg>
  );
}

function KindIcon({ kind }: { kind: FileKind }) {
  switch (kind) {
    case "video": return <Icon><rect x="2" y="3.5" width="12" height="9" rx="2" /><path d="M6.9 6.3v3.4L9.8 8z" /></Icon>;
    case "picture": return <Icon><rect x="2" y="2.5" width="12" height="11" rx="2" /><circle cx="5.9" cy="6.3" r="1.2" /><path d="m2.6 11.8 3.6-3.4 2.3 2.2 1.7-1.6 3.2 3" /></Icon>;
    case "document": return <Icon><path d="M4 2h5l3 3v9H4z" /><path d="M9 2v3h3M6.3 8.5h3.4M6.3 11h3.4" /></Icon>;
    case "archive": return <Icon><path d="M2.5 3h11v3h-11z" /><path d="M3.5 6v7h9V6M6.5 8.6h3" /></Icon>;
    case "text": return <Icon><path d="M4 2h5l3 3v9H4z" /><path d="M9 2v3h3M6.7 8 5.4 9.6l1.3 1.6M9.3 8l1.3 1.6-1.3 1.6" /></Icon>;
    default: return <Icon><path d="M4 2h5l3 3v9H4z" /><path d="M9 2v3h3" /></Icon>;
  }
}

const DownloadIcon = () => <Icon><path d="M8 2.5v7.5M4.8 6.8 8 10l3.2-3.2M3 13.5h10" /></Icon>;

// A download in progress: a ring that fills (part 0..1), or a turning arc while the size is unknown.
function Ring({ part }: { part: number | null }) {
  const c = 2 * Math.PI * 6;
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true" focusable="false" className={part === null ? s.spin : undefined} style={{ flex: "none" }}>
      <circle cx="8" cy="8" r="6" fill="none" stroke="var(--line-2)" strokeWidth="1.5" />
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"
        strokeDasharray={c} strokeDashoffset={c * (1 - (part ?? 0.28))} transform="rotate(-90 8 8)" className={s.arc} />
    </svg>
  );
}

type Run = { state: "busy"; part: number | null } | { state: "done" } | { state: "error"; text: string };
const DONE_MS = 1600;

export function QueueFiles({ item }: { item: Pick<QueueItem, "id" | "files"> }) {
  const [runs, setRuns] = useState<Record<number, Run>>({});
  const busy = useRef(new Set<number>());
  const timers = useRef<number[]>([]);
  useEffect(() => {
    const t = timers.current;
    return () => { for (const id of t) clearTimeout(id); };
  }, []);
  const files = item.files;
  if (!files || files.length === 0) return null;
  const set = (n: number, r: Run | null) => setRuns((old) => {
    const next = { ...old };
    if (r) next[n] = r; else delete next[n];
    return next;
  });
  // One download for each file at a time; other files can start in parallel.
  const download = async (n: number) => {
    if (busy.current.has(n)) return;
    busy.current.add(n);
    set(n, { state: "busy", part: null });
    const r = await downloadFile(item.id, n, { onProgress: (part) => set(n, { state: "busy", part }) });
    busy.current.delete(n);
    if (!r.ok) { set(n, { state: "error", text: r.error }); return; }
    set(n, { state: "done" });
    timers.current.push(window.setTimeout(() => setRuns((old) => {
      if (old[n]?.state !== "done") return old;
      const next = { ...old };
      delete next[n];
      return next;
    }), DONE_MS));
  };
  return (
    <section className={s.files} aria-label="Files">
      <ul className={s.list}>
        {files.map((f, n) => {
          const run = runs[n];
          const { stem, ext } = nameParts(f.name);
          const size = fileSizeText(f.bytes);
          return (
            <li key={n} className={s.item}>
              <button type="button" className={s.row} aria-label={`Download ${f.name}, ${size}`} title={f.name}
                aria-busy={run?.state === "busy"} data-state={run?.state ?? "idle"} onClick={() => void download(n)}>
                <span className={s.kind}><KindIcon kind={kindOf(ext)} /></span>
                <span className={s.text}>
                  <span className={s.name}>{shortName(stem)}</span>
                  <span className={s.meta}>
                    <span className={s.type}>{ext || "File"}</span>
                    <span className={s.sep} aria-hidden="true">·</span>
                    <span className={s.size}>{size}</span>
                  </span>
                </span>
                <span className={s.act}>
                  {run?.state === "busy" ? <Ring part={run.part} />
                    : run?.state === "done" ? <CheckIcon size={16} />
                    : run?.state === "error" ? <RefreshIcon size={16} />
                    : <DownloadIcon />}
                </span>
                {run?.state === "busy" && run.part !== null
                  && <span className={s.bar} style={{ transform: `scaleX(${run.part})` }} aria-hidden="true" />}
              </button>
              {run?.state === "error" && <p className={s.error} role="alert"><span className={s.dot} aria-hidden="true" />{run.text}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
