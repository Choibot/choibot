// src/lib/queueDoc.ts — the document of a doc ticket (components/QueueDoc): its stored text (GET
// /api/queue/:id/doc, the user only; no list or event carries it), read when the ticket opens and
// saved by Download under the name the console gives.
import { chiefFetch, refusalSentence } from "./chief";

type Deps = { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null; save?: (name: string, blob: Blob) => void };

// The browser's save: a hidden link with `download`, as the share's file (lib/share downloadShare).
export function saveFile(name: string, blob: Blob): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href; a.download = name; a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export async function downloadDoc(id: string, deps: Deps = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await chiefFetch(`/api/queue/${encodeURIComponent(id)}/doc`, undefined, deps);
    if (!res.ok) {
      const b = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: refusalSentence(res.status, b, "Download") ?? (typeof b?.error === "string" ? b.error : `The console answered HTTP ${res.status}.`) };
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "document.md";
    (deps.save ?? saveFile)(name, await res.blob());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}

const CANNOT_SHOW = "The document cannot be shown";

// The text of the document, for the ticket (QueueDoc renders it).
export async function readDocText(id: string, deps: Deps = {}): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  try {
    const res = await chiefFetch(`/api/queue/${encodeURIComponent(id)}/doc`, undefined, deps);
    if (!res.ok) {
      const b = (await res.json().catch(() => null)) as { error?: string; userAuth?: string } | null;
      return { ok: false, error: refusalSentence(res.status, b, "Reading the document") ?? `${CANNOT_SHOW}: ${typeof b?.error === "string" ? b.error : `HTTP ${res.status}`}` };
    }
    return { ok: true, text: await res.text() };
  } catch (e) {
    return { ok: false, error: `${CANNOT_SHOW}: ${e instanceof Error ? e.message : "network error"}` };
  }
}

// The room the text keeps while it loads: about the height of its lines (some 90 bytes a line of
// 26 px), from 48 px to 360 px, so the ticket does not jump much when the text comes.
export function docWaitHeight(bytes: number): number {
  return Math.round(Math.min(360, Math.max(48, (bytes / 90) * 26)));
}
