"use client";
// src/components/QueueDoc.tsx — the document of a doc ticket, under its body in the Queue: the
// file's name, one Download control, and the text rendered by renderDocMarkdown (lib/markdown:
// raw HTML is text, no image loads, a link shows its address). DOMPurify then drops what could
// load or submit, as for a ticket's body (QueueView Md). No list or event carries the text: the
// ticket reads it when it opens (lib/queueDoc readDocText), and keeps its room while it loads.
import DOMPurify from "dompurify";
import { useEffect, useMemo, useState } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { MESSAGE_PURIFY, renderDocMarkdown } from "../lib/markdown";
import { docWaitHeight, downloadDoc, readDocText } from "../lib/queueDoc";
import s from "./QueueDoc.module.css";

// The stored text of a ticket never changes: one fetch for each ticket in a session.
const texts = new Map<string, string>();

export function QueueDoc({ item }: { item: Pick<QueueItem, "id" | "doc"> }) {
  const doc = item.doc;
  const [text, setText] = useState<string | null>(() => texts.get(item.id) ?? null);
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const has = doc !== undefined;
  useEffect(() => {
    if (!has) return;
    let live = true;
    const known = texts.get(item.id);
    if (known !== undefined) { setText(known); return; }
    setText(null); setFailed(null);
    void readDocText(item.id).then((r) => {
      if (r.ok) texts.set(item.id, r.text);
      if (!live) return;
      if (r.ok) setText(r.text); else setFailed(r.error);
    });
    return () => { live = false; };
  }, [item.id, has]);
  const html = useMemo(
    () => (typeof window === "undefined" || !text ? "" : DOMPurify.sanitize(renderDocMarkdown(text), MESSAGE_PURIFY)),
    [text],
  );
  if (!doc) return null;
  const download = async () => {
    setError(null);
    const r = await downloadDoc(item.id);
    if (!r.ok) setError(r.error);
  };
  return (
    <section className={s.doc} aria-label="Document">
      <div className={s.head}>
        <span className={s.name} title={doc.name}>{doc.name}</span>
        <button type="button" className={s.download} onClick={() => void download()}>Download</button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}
      {text !== null
        ? <div className={s.md} dangerouslySetInnerHTML={{ __html: html }} />
        : failed !== null
          ? <p className={s.failed}>{failed}</p>
          : <div className={s.wait} style={{ height: docWaitHeight(doc.bytes) }} aria-busy="true" />}
    </section>
  );
}
