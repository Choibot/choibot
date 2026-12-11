// src/lib/answerImages.ts — the files that the user adds to the answer of a ticket: pictures, PDFs and
// short videos (server/chief/queue/answerImages.ts). Each one goes up at once, alone, to
// POST /api/queue/:id/answer-image as bytes: the server reads the type from them and gives the
// draft's name. The answer then names the drafts. The list of one ticket lives in this page only
// (as the reply's text does): a send that the server took, or Esc, clears it.
"use client";
import { useSyncExternalStore } from "react";
import { chiefFetch } from "./chief";
import { IMAGE_TYPES, MAX_FILE_BYTES, MAX_UPLOAD_BYTES, VIDEO_EXTS, fileExt, hasFiles, reasonLine, sendTurn } from "./upload";

// Mirror server/chief/queue/answerImages.ts (answerImages.test.ts compares them).
export const ANSWER_IMAGES_MAX = 4;
export const ANSWER_EXTS = ["pdf", ...VIDEO_EXTS];
export const ANSWER_TYPE_REFUSED = "type not allowed (use PNG, JPG, GIF, WebP, PDF, MP4, MOV or WebM)";
// The file picker: on an iPhone it offers the photo library (photos and videos) and the camera, and
// Safari gives a JPEG for a HEIC photo because HEIC is not in the list.
export const ANSWER_ACCEPT = [...IMAGE_TYPES, "application/pdf", "video/mp4", "video/quicktime", "video/webm", ...ANSWER_EXTS.map((e) => `.${e}`)].join(",");

// Why the server would refuse the file, or null: said before the upload.
export function answerProblem(file: Pick<File, "name" | "type" | "size">): string | null {
  const picture = IMAGE_TYPES.includes(file.type);
  if (!picture && !ANSWER_EXTS.includes(fileExt(file))) return ANSWER_TYPE_REFUSED;
  const max = picture ? MAX_UPLOAD_BYTES : MAX_FILE_BYTES;
  return file.size > max ? `too large (max ${max / 1024 / 1024} MB)` : null;
}

// `url`: the browser's own copy of a picture; a PDF or a video has none (the row shows its name).
export type Attached = { key: string; picture: boolean; url?: string; label: string; state: "up" | "ok" | "err"; name?: string; error?: string };
type Upload = (itemId: string, file: File) => Promise<{ name: string } | { error: string }>;
type Deps = { upload?: Upload; createObjectURL?: (b: Blob) => string; revokeObjectURL?: (u: string) => void };

// One file. Never throws: the server's reason comes back as `error`.
export async function uploadAnswerImage(itemId: string, file: File, deps: { fetch?: typeof chiefFetch } = {}): Promise<{ name: string } | { error: string }> {
  const problem = answerProblem(file);
  if (problem) return { error: problem };
  try {
    const res = await sendTurn(() => (deps.fetch ?? chiefFetch)(`/api/queue/${encodeURIComponent(itemId)}/answer-image`, {
      method: "POST", headers: { "content-type": "application/octet-stream" }, body: file,
    }));
    const b = (await res.json().catch(() => null)) as { name?: unknown; error?: unknown; message?: unknown } | null;
    if (res.ok && typeof b?.name === "string") return { name: b.name };
    return { error: typeof b?.error === "string" ? b.error : typeof b?.message === "string" ? b.message : `HTTP ${res.status}` };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "network error" };
  }
}

const EMPTY: Attached[] = [];

export function makeAnswerImages(d: Deps = {}) {
  const upload = d.upload ?? uploadAnswerImage;
  const make = d.createObjectURL ?? ((b: Blob) => URL.createObjectURL(b));
  const drop = d.revokeObjectURL ?? ((u: string) => URL.revokeObjectURL(u));
  const lists = new Map<string, Attached[]>();
  // Why the last add left a file out (shown under the previews), per ticket.
  const notes = new Map<string, string>();
  const subs = new Set<() => void>();
  let n = 0;
  const get = (id: string): Attached[] => lists.get(id) ?? EMPTY;
  const ping = () => { for (const f of subs) f(); };
  const set = (id: string, list: Attached[]) => {
    if (list.length > 0) lists.set(id, list); else lists.delete(id);
    ping();
  };
  const patch = (id: string, key: string, p: Partial<Attached>) => {
    const list = get(id);
    if (list.some((a) => a.key === key)) set(id, list.map((a) => (a.key === key ? { ...a, ...p } : a)));
  };
  return {
    get,
    note: (id: string): string | null => notes.get(id) ?? null,
    subscribe(f: () => void): () => void { subs.add(f); return () => { subs.delete(f); }; },
    // Adds what fits (the allowed types and sizes, at most four in all) and starts their uploads.
    // Returns why a file was left out, or null; the same text is the ticket's note until the next change.
    add(id: string, files: File[]): string | null {
      const refused: { name: string; why: string }[] = [];
      const fit = files.filter((f) => {
        const problem = answerProblem(f);
        if (problem) refused.push({ name: f.name || "file", why: problem });
        return !problem;
      });
      const room = ANSWER_IMAGES_MAX - get(id).length;
      const taken = fit.slice(0, Math.max(0, room));
      const added = taken.map((file): Attached => {
        const picture = IMAGE_TYPES.includes(file.type);
        return { key: `i${n++}`, picture, ...(picture ? { url: make(file) } : {}), label: file.name || (picture ? "image" : "file"), state: "up" };
      });
      if (added.length > 0) lists.set(id, [...get(id), ...added]); // one ping below, for the list and the note
      added.forEach((a, i) => {
        void upload(id, taken[i]!).then((r) => patch(id, a.key, "name" in r ? { state: "ok", name: r.name } : { state: "err", error: r.error }));
      });
      const over = taken.length < fit.length ? `At most ${ANSWER_IMAGES_MAX} files in one answer.` : "";
      const why = [refused.length > 0 ? reasonLine(refused) : "", over].filter(Boolean).join(". ") || null;
      if (why) notes.set(id, why); else notes.delete(id);
      ping();
      return why;
    },
    remove(id: string, key: string): void {
      const a = get(id).find((x) => x.key === key);
      if (!a) return;
      if (a.url) drop(a.url);
      notes.delete(id);
      set(id, get(id).filter((x) => x.key !== key));
    },
    clear(id: string): void {
      const list = get(id);
      if (list.length === 0 && !notes.has(id)) return;
      for (const a of list) if (a.url) drop(a.url);
      notes.delete(id);
      set(id, []);
    },
    // The draft names of the images that went up (the answer's `images`).
    names: (id: string): string[] => get(id).flatMap((a) => (a.state === "ok" && a.name ? [a.name] : [])),
    // An upload still runs, or one failed: the answer waits (the user removes the failed one).
    blocked: (id: string): boolean => get(id).some((a) => a.state !== "ok"),
  };
}
export type AnswerImages = ReturnType<typeof makeAnswerImages>;

// The page's one list.
export const answerImages = makeAnswerImages();

export function useAnswerImages(id: string, store: AnswerImages = answerImages): Attached[] {
  return useSyncExternalStore(store.subscribe, () => store.get(id), () => EMPTY);
}
export function useAnswerNote(id: string, store: AnswerImages = answerImages): string | null {
  return useSyncExternalStore(store.subscribe, () => store.note(id), () => null);
}

// The ticket card of an agent's thread under a point (ThreadTicket sets data-ticket-card), and
// whether it takes files (data-answer-images: it takes an answer). A file dropped on a card that
// takes files goes with that ticket's reply (AgentPane's cover); on another card, to the message box.
export function ticketAt(x: number, y: number, doc: Pick<Document, "elementsFromPoint"> = document): { id: string; takes: boolean } | null {
  for (const el of doc.elementsFromPoint(x, y)) {
    const card = (el as HTMLElement).closest?.("[data-ticket-card]") as HTMLElement | null;
    if (card?.dataset.ticketCard) return { id: card.dataset.ticketCard, takes: card.dataset.answerImages !== undefined };
  }
  return null;
}

// The files of a paste or a drop (a copied screenshot, a photo, a dragged file).
export const filesOf = (dt: DataTransfer | null | undefined): File[] => Array.from(dt?.files ?? []);

// A drag of files over the whole pane of an open ticket (QueueView's Detail). `set` keeps the count of
// the elements that the drag is in: each child gives its own enter and leave, and the pane shows its
// drop state while the count is over 0. A ticket that takes no answer takes no drop (`takes` false):
// the pointer shows that, and the pane says it.
type DragEv = { dataTransfer: DataTransfer | null; preventDefault(): void };
export function ticketDrop(o: { takes: boolean; add(files: File[]): void; set(count: (n: number) => number): void }) {
  return {
    onDragEnter(e: DragEv): void { if (hasFiles(e.dataTransfer)) { e.preventDefault(); o.set((n) => n + 1); } },
    onDragLeave(e: DragEv): void { if (hasFiles(e.dataTransfer)) o.set((n) => Math.max(0, n - 1)); },
    onDragOver(e: DragEv): void {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = o.takes ? "copy" : "none";
    },
    onDrop(e: DragEv): void {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      o.set(() => 0);
      if (o.takes) o.add(filesOf(e.dataTransfer));
    },
  };
}

// A child that goes away during a drag gives no leave, so the count of ticketDrop can stay over 0.
// While the pane shows its drop state: a drag over another part of the page, a drop anywhere, or no
// drag over the page for QUIET_MS (the drag left the window) ends it. A drag over the page gives a
// dragover at least each 550 ms, also when the pointer stays. Returns the stop.
const QUIET_MS = 1000;
type Listen = Pick<Window, "addEventListener" | "removeEventListener">;
export function watchDragEnd(pane: () => Node | null, reset: () => void, win: Listen = window): () => void {
  let quiet = setTimeout(reset, QUIET_MS);
  const over = (e: Event) => {
    clearTimeout(quiet);
    quiet = setTimeout(reset, QUIET_MS);
    const el = pane();
    if (!el || !el.contains(e.target as Node | null)) reset();
  };
  win.addEventListener("dragover", over);
  win.addEventListener("drop", reset);
  win.addEventListener("dragend", reset);
  return () => {
    clearTimeout(quiet);
    win.removeEventListener("dragover", over);
    win.removeEventListener("drop", reset);
    win.removeEventListener("dragend", reset);
  };
}
