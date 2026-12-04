// src/lib/queueFiles.ts — the files of a ticket (components/QueueFiles): one GET for a file
// (/api/queue/:id/files/:n, the user only), saved by Download under the name the console gives.
import { chiefFetch, refusalSentence } from "./chief";
import { saveFile } from "./queueDoc";

type Deps = { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null; save?: (name: string, blob: Blob) => void; onProgress?: (part: number) => void };

// The request carries the device's token in a header (chiefFetch), so a plain link cannot do it:
// the bytes come as a blob, then the browser saves them.
export async function downloadFile(id: string, n: number, deps: Deps = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await chiefFetch(`/api/queue/${encodeURIComponent(id)}/files/${n}`, undefined, deps);
    if (res.status === 404) return { ok: false, error: "This file is no longer on the server." };
    if (!res.ok) {
      const b = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: refusalSentence(res.status, b, "Download") ?? (typeof b?.error === "string" ? b.error : `The console answered HTTP ${res.status}.`) };
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "file";
    (deps.save ?? saveFile)(name, await readBody(res, deps.onProgress));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}

// The bytes of the answer; with onProgress and a known length, read in parts (one call per whole percent).
async function readBody(res: Response, onProgress?: (part: number) => void): Promise<Blob> {
  const total = Number(res.headers.get("content-length")) || 0;
  if (!onProgress || total <= 0 || !res.body) return res.blob();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0, last = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.byteLength;
    const pct = Math.min(100, Math.floor((got / total) * 100));
    if (pct !== last) { last = pct; onProgress(pct / 100); }
  }
  return new Blob(parts as BlobPart[]);
}

// The size of a file, for its row: "812 B", "3.4 KB", "12.5 MB".
export function fileSizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}
