// src/lib/upload.ts — one upload helper for the terminal view and the thread
// view. A file goes to POST /api/agents/:id/upload, which writes it into the
// agent's worktree and returns the worktree-relative path. The terminal types
// that path at its cursor; the message box puts it after the user's text at the
// send (lib/composerFiles.ts).
import { chiefFetch } from "./chief";
import { turns } from "../../server/agents/turns";

// Mirror server/agents/upload.ts (upload.test.ts compares them).
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const VIDEO_EXTS = ["mp4", "mov", "webm"];
export const FILE_EXTS = ["pdf", "txt", "md", "csv", "tsv", "json", "log", "yaml", "yml", ...VIDEO_EXTS];
// The extension of a file with no extension in its name (a pasted file can have none).
const EXT_BY_FILE_TYPE: Record<string, string> = { "application/pdf": "pdf", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };
const VIDEO_TYPES = Object.keys(EXT_BY_FILE_TYPE).filter((t) => t.startsWith("video/"));
// For the file picker (the attach button). The video types make a phone offer its videos.
export const UPLOAD_ACCEPT = ["image/*", ...VIDEO_TYPES, ...FILE_EXTS.map((e) => `.${e}`)].join(",");

// The extension the server gets for a file that is not a picture.
export function fileExt(file: Pick<File, "name" | "type">): string {
  const named = (/\.([A-Za-z0-9]+)$/.exec(file.name)?.[1] ?? "").toLowerCase();
  return FILE_EXTS.includes(named) ? named : EXT_BY_FILE_TYPE[file.type] ?? named;
}

// The words for a file that is not a picture: "PDF file", "MOV video".
export const fileKind = (ext: string): string => `${ext.toUpperCase()} ${VIDEO_EXTS.includes(ext) ? "video" : "file"}`;

export const TYPE_REFUSED = "type not allowed (use PNG, JPG, GIF, WebP, PDF, TXT, MD, CSV, TSV, JSON, YAML, LOG, MP4, MOV or WebM)";
// The files left out and why, each reason one time: "a.zip, b.exe: type not allowed (…); c.png: too large (max 10 MB)".
export function reasonLine(list: readonly { name: string; why: string }[]): string {
  const by = new Map<string, string[]>();
  for (const x of list) by.set(x.why, [...(by.get(x.why) ?? []), x.name]);
  return [...by].map(([why, names]) => `${names.join(", ")}: ${why}`).join("; ");
}
const tooLarge = (max: number): string => `too large (max ${max / 1024 / 1024} MB)`;

// Why the server would refuse the file, or null. Said before the send: the server cuts a larger body
// off, and the browser then sees a dropped connection, not the reason.
export function uploadProblem(file: Pick<File, "name" | "type" | "size">): string | null {
  const picture = IMAGE_TYPES.includes(file.type);
  if (!picture && !FILE_EXTS.includes(fileExt(file))) return TYPE_REFUSED;
  const max = picture ? MAX_UPLOAD_BYTES : MAX_FILE_BYTES;
  return file.size > max ? tooLarge(max) : null;
}

// The file of a paste (a copied screenshot, a PDF or a video from the file manager), or null for a
// paste of text.
export function pastedFile(items: ArrayLike<Pick<DataTransferItem, "kind" | "getAsFile">> | null | undefined): File | null {
  for (const it of Array.from(items ?? [])) {
    const f = it.kind === "file" ? it.getAsFile() : null;
    if (f) return f;
  }
  return null;
}

// At most two files go up at one time, from the chat and the tickets together: the hosted door takes
// 64 MB of bodies of one session at one time.
export const sendTurn = turns(2);

export type UploadResult = { path: string } | { error: string };

export function uploadPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/upload`;
}

// The address of one picture that went to an agent (`name`: the last part of its path). Pictures
// only, for the paired user: read it with chiefFetch.
export function uploadSrc(agentId: string, name: string): string {
  return `${uploadPath(agentId)}/${encodeURIComponent(name)}`;
}

// Upload one file. Never throws: the server's reason comes back as `error`.
export async function uploadFile(path: string, file: File): Promise<UploadResult> {
  const problem = uploadProblem(file);
  if (problem) return { error: problem };
  // An image the server knows goes as its own type. Any other file goes as
  // bytes with its extension: the server holds the allow-list.
  const image = IMAGE_TYPES.includes(file.type);
  try {
    const res = await sendTurn(() => chiefFetch(image ? path : `${path}?ext=${encodeURIComponent(fileExt(file))}`, {
      method: "POST",
      headers: { "Content-Type": image ? file.type : "application/octet-stream" },
      body: file,
    }));
    const body = (await res.json().catch(() => null)) as { path?: unknown; error?: unknown; message?: unknown } | null;
    if (res.ok && typeof body?.path === "string") return { path: body.path };
    // A route answer has `error`; an answer of the server itself (413) has `message` too.
    const reason = typeof body?.message === "string" ? body.message : typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
    return { error: reason };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "network error" };
  }
}

// True when the drag or the paste carries files (not text, not a link).
export function hasFiles(dt: DataTransfer | null | undefined): boolean {
  return !!dt && Array.from(dt.types ?? []).includes("Files");
}

// Put paths into `text` in place of the selection [start, end): a space
// between paths, and a space on each side where the paths would touch the text.
export function insertPaths(text: string, start: number, end: number, paths: string[]): { text: string; cursor: number } {
  if (paths.length === 0) return { text, cursor: end };
  const before = text.slice(0, start);
  const after = text.slice(end);
  const piece = (before && !/\s$/.test(before) ? " " : "") + paths.join(" ") + (/^\s/.test(after) ? "" : " ");
  return { text: before + piece + after, cursor: before.length + piece.length };
}

// A file dropped where nothing takes it must not make the browser open the
// file in place of the console. A handler that takes the drop calls
// preventDefault first: those drops are left alone.
export function guardFileDrops(target: Pick<Window, "addEventListener" | "removeEventListener">): () => void {
  const stop = (e: DragEvent) => {
    if (e.defaultPrevented || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  };
  target.addEventListener("dragover", stop);
  target.addEventListener("drop", stop);
  return () => {
    target.removeEventListener("dragover", stop);
    target.removeEventListener("drop", stop);
  };
}
