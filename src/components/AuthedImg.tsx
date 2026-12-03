// src/components/AuthedImg.tsx — an <img> of the console's API, read with the paired device's
// token (src/lib/authedMedia.ts). It loads when it comes near the screen if `loading="lazy"`, as
// a plain lazy <img> does; it revokes its object URL when it goes away and when `src` changes; a
// failed load shows the same broken picture as a failed <img>, or `failed` in place of the <img>.
// `held`: the picture stays for a moment after this <img> went, for the next row that shows the same
// one (src/lib/heldMedia.ts).
"use client";
import { useEffect, useRef, useState, type ImgHTMLAttributes, type ReactNode } from "react";
import { BROKEN_SRC, loadMedia } from "../lib/authedMedia";
import { heldMedia } from "../lib/heldMedia";

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & { src: string; failed?: ReactNode; held?: boolean };

export function AuthedImg({ src, loading, failed, held = false, ...rest }: Props) {
  const ref = useRef<HTMLImageElement>(null);
  // null: the load failed.
  const [shown, setShown] = useState<string | null | undefined>(() => (held ? heldMedia.now(src) : undefined));
  const [near, setNear] = useState(loading !== "lazy" || shown !== undefined);

  useEffect(() => {
    if (near) return undefined;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") { setNear(true); return undefined; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setNear(true); }, { rootMargin: "1250px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  useEffect(() => {
    if (held) {
      setShown(heldMedia.now(src));
      return near ? heldMedia.use(src, setShown) : undefined;
    }
    setShown(undefined);
    if (!near) return undefined;
    const ctrl = new AbortController();
    let revoke: (() => void) | null = null;
    void loadMedia(src, ctrl.signal).then((r) => {
      if (ctrl.signal.aborted) { r?.revoke(); return; }
      revoke = r?.revoke ?? null;
      setShown(r ? r.url : null);
    });
    return () => { ctrl.abort(); revoke?.(); };
  }, [src, near, held]);

  if (shown === null && failed !== undefined) return <>{failed}</>;
  // Bytes that the browser cannot show are a failed load too (the server looks at the first ones only).
  const onError: Props["onError"] = failed === undefined ? rest.onError : (e) => { rest.onError?.(e); setShown(null); };
  // eslint-disable-next-line @next/next/no-img-element
  return <img ref={ref} src={shown === null ? BROKEN_SRC : shown} {...rest} onError={onError} />;
}
