// src/lib/composerFiles.ts — the files of the message in the box, per agent, before the send. Each one
// goes up at once (lib/upload); its path is not in the text: it goes to the end of the message at the
// send (sendText). One list for the page: a move to another agent and back keeps it, and an upload that
// ends in between lands at its own agent. The browser keeps the path and the name of each file that is
// up (as the draft text, lib/composer.ts), so a reload does not lose them.
"use client";
import { useSyncExternalStore } from "react";
import { chiefFetch } from "./chief";
import { IMAGE_TYPES, insertPaths, reasonLine, uploadFile, uploadPath, uploadSrc, type UploadResult } from "./upload";

export const FILES_PREFIX = "choibot.composer.files.";
// After a reload the send waits for the answer "is the picture still there" at most this long.
export const CHECK_MS = 5_000;

// `up`: not ready, the send waits. `gone`: the server has no such picture any more (the cleanup): its
// path does not go with the message. `url`: the browser's own copy of a picture (an object URL).
// `loading`: the bytes of a picture from before a reload are on their way.
export type BoxFile = { key: string; name: string; picture: boolean; url?: string; path?: string; state: "up" | "ok" | "gone"; loading?: true };

type Deps = {
  storage?: () => Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  upload?: (agentId: string, file: File) => Promise<UploadResult>;
  read?: (src: string) => Promise<Response>;
  createObjectURL?: (b: Blob) => string;
  revokeObjectURL?: (u: string) => void;
};

const NONE: readonly BoxFile[] = [];
const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
const lastPart = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

// The text that goes to the agent: the paths of the files after the user's words.
export function sendText(text: string, paths: string[]): string {
  return insertPaths(text, text.length, text.length, paths).text;
}

// Send is on: there is something to send, and no file is on its way.
export function boxReady(text: string, files: readonly BoxFile[]): boolean {
  return !files.some((f) => f.state === "up") && (text.trim() !== "" || files.some((f) => f.state === "ok"));
}

export function makeComposerFiles(d: Deps = {}) {
  const storage = d.storage ?? (() => window.localStorage);
  const upload = d.upload ?? ((agentId: string, file: File) => uploadFile(uploadPath(agentId), file));
  const read = d.read ?? ((src: string) => chiefFetch(src));
  const make = d.createObjectURL ?? ((b: Blob) => URL.createObjectURL(b));
  const release = d.revokeObjectURL ?? ((u: string) => URL.revokeObjectURL(u));
  const lists = new Map<string, readonly BoxFile[]>();
  const loaded = new Set<string>();
  // Why files are not in the message, per agent: a line above the box until the next change.
  const failed = new Map<string, { n: number; name: string; why: string }[]>();
  const subs = new Set<() => void>();
  let n = 0;

  const get = (id: string): readonly BoxFile[] => lists.get(id) ?? NONE;
  const ping = () => { for (const f of subs) f(); };
  // Blocked or full storage: the files stay for this page only.
  const save = (id: string) => {
    try {
      const keep = get(id).flatMap((f) => (f.path ? [{ path: f.path, name: f.name }] : []));
      if (keep.length > 0) storage()?.setItem(FILES_PREFIX + id, JSON.stringify(keep)); else storage()?.removeItem(FILES_PREFIX + id);
    } catch { /* see above */ }
  };
  const set = (id: string, list: readonly BoxFile[]) => {
    if (list.length > 0) lists.set(id, list); else lists.delete(id);
    ping();
  };
  // False: the user took the file out meanwhile.
  const patch = (id: string, key: string, p: Partial<BoxFile>): boolean => {
    if (!get(id).some((f) => f.key === key)) return false;
    set(id, get(id).map((f) => (f.key === key ? { ...f, ...p } : f)));
    return true;
  };
  const remove = (id: string, key: string) => {
    const f = get(id).find((x) => x.key === key);
    if (!f) return;
    if (f.url) release(f.url);
    set(id, get(id).filter((x) => x.key !== key));
    save(id);
  };
  const empty = (id: string) => {
    for (const f of get(id)) if (f.url) release(f.url);
    failed.delete(id);
    set(id, NONE);
    save(id);
  };

  // A picture of before the reload: the browser has no copy of it, so the server gives it.
  const check = async (id: string, f: BoxFile) => {
    const late = setTimeout(() => patch(id, f.key, { state: "ok" }), CHECK_MS);
    try {
      const res = await read(uploadSrc(id, lastPart(f.path!)));
      clearTimeout(late);
      if (res.status === 404) { patch(id, f.key, { state: "gone", loading: undefined }); return; }
      const picture = res.ok && (res.headers.get("content-type") ?? "").startsWith("image/");
      patch(id, f.key, { state: "ok", ...(picture ? {} : { loading: undefined }) });
      if (!picture) return;
      const bytes = await res.blob();
      // Not for a file that the user took out meanwhile: nobody would release the URL.
      if (get(id).some((x) => x.key === f.key)) patch(id, f.key, { url: make(bytes), loading: undefined });
    } catch {
      // No network: the chip has the name, and the path goes with the message.
      clearTimeout(late);
      patch(id, f.key, { state: "ok", loading: undefined });
    }
  };
  // One time for each agent of the page, before the box of that agent shows.
  const load = (id: string) => {
    if (loaded.has(id)) return;
    loaded.add(id);
    let kept: unknown = null;
    try { kept = JSON.parse(storage()?.getItem(FILES_PREFIX + id) ?? "null"); } catch { /* blocked, or not ours */ }
    const list = (Array.isArray(kept) ? kept : []).flatMap((x: { path?: unknown; name?: unknown } | null): BoxFile[] => {
      if (typeof x?.path !== "string" || !x.path || typeof x.name !== "string") return [];
      const picture = PICTURE.test(x.path);
      return [{ key: `f${n++}`, name: x.name, path: x.path, picture, ...(picture ? { state: "up", loading: true } : { state: "ok" }) }];
    });
    if (list.length === 0) return;
    set(id, list);
    for (const f of list) if (f.picture) void check(id, f);
  };

  // The paths that go with the message, in the order of the row.
  const paths = (id: string): string[] => get(id).flatMap((f) => (f.state === "ok" && f.path ? [f.path] : []));

  return {
    get,
    load,
    paths,
    remove,
    subscribe(f: () => void): () => void { subs.add(f); return () => { subs.delete(f); }; },
    // A failed upload leaves the row.
    note: (id: string): string | null => (failed.has(id) ? `Not uploaded — ${reasonLine(failed.get(id)!)}` : null),
    clearNote(id: string): void { if (failed.delete(id)) ping(); },
    add(id: string, files: File[]): void {
      if (files.length === 0) return;
      load(id);
      failed.delete(id);
      const first = n;
      const added = files.map((file): BoxFile => {
        const picture = IMAGE_TYPES.includes(file.type);
        return { key: `f${n++}`, name: file.name || "file", picture, ...(picture ? { url: make(file) } : {}), state: "up" };
      });
      set(id, [...get(id), ...added]);
      added.forEach((f, i) => {
        void upload(id, files[i]!).then((r) => {
          if ("path" in r) { if (patch(id, f.key, { state: "ok", path: r.path })) save(id); return; }
          if (!get(id).some((x) => x.key === f.key)) return;
          // In the order of the files, not of the answers.
          failed.set(id, [...(failed.get(id) ?? []), { n: first + i, name: f.name, why: r.error }].sort((a, b) => a.n - b.n));
          remove(id, f.key);
        });
      });
    },
    // The message went: its files leave the box. Returns the paths that went with it.
    take(id: string): string[] {
      const went = paths(id);
      empty(id);
      return went;
    },
    // The agent is gone.
    forget(id: string): void { loaded.delete(id); empty(id); },
  };
}
export type ComposerFiles = ReturnType<typeof makeComposerFiles>;

// The page's one list.
export const composerFiles = makeComposerFiles();

export function useBoxFiles(id: string): readonly BoxFile[] {
  return useSyncExternalStore(composerFiles.subscribe, () => composerFiles.get(id), () => NONE);
}
export function useBoxNote(id: string): string | null {
  return useSyncExternalStore(composerFiles.subscribe, () => composerFiles.note(id), () => null);
}
