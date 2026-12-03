// src/lib/heldMedia.ts — pictures that stay for a moment after their last <img> went. The bubble of a
// sent message is a new row when the message becomes an entry of the agent (another key, another list):
// the new row has the picture in its first draw, with no second load.
import { loadMedia } from "./authedMedia";

export const HOLD_MS = 10_000;

// `url`: undefined = it loads; null = the server did not give it.
type Held = {
  url?: string | null; revoke?: () => void; ctrl: AbortController;
  users: Set<(url: string | null) => void>; timer?: ReturnType<typeof setTimeout>;
};

export class HeldMedia {
  private readonly all = new Map<string, Held>();
  constructor(private readonly load: (src: string, signal: AbortSignal) => ReturnType<typeof loadMedia> = (src, signal) => loadMedia(src, signal)) {}

  now(src: string): string | null | undefined {
    return this.all.get(src)?.url;
  }

  // `show` gets the address, or null for a failed load. Returns what the user calls when it goes.
  use(src: string, show: (url: string | null) => void): () => void {
    const h = this.all.get(src) ?? this.start(src);
    clearTimeout(h.timer);
    // A function of its own: the same `show` can come two times.
    const user = (url: string | null): void => show(url);
    h.users.add(user);
    if (h.url !== undefined) user(h.url);
    return () => {
      if (h.users.delete(user) && h.users.size === 0) h.timer = setTimeout(() => this.drop(src, h), HOLD_MS);
    };
  }

  private start(src: string): Held {
    const h: Held = { ctrl: new AbortController(), users: new Set() };
    this.all.set(src, h);
    void this.load(src, h.ctrl.signal).then((r) => {
      if (h.ctrl.signal.aborted) { r?.revoke(); return; }
      h.url = r?.url ?? null;
      h.revoke = r?.revoke;
      for (const user of [...h.users]) user(h.url);
    });
    return h;
  }

  private drop(src: string, h: Held): void {
    this.all.delete(src);
    h.ctrl.abort();
    h.revoke?.();
  }
}

export const heldMedia = new HeldMedia();
