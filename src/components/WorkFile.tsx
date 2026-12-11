"use client";
// src/components/WorkFile.tsx — one file of a role lead's work folder, in the center of its worker's
// panel (a press on a file in the Files panel): the file's name, Close, and the text. Markdown is
// rendered as a ticket's document is (QueueDoc): raw HTML is text and no image loads. The worker can
// write the file while it is open, so the text is read again.
import DOMPurify from "dompurify";
import { useEffect, useMemo, useState } from "react";
import { readFileContent } from "../lib/files";
import { MESSAGE_PURIFY, renderDocMarkdown } from "../lib/markdown";
import d from "./WorkFile.module.css";
import q from "./QueueDoc.module.css";

const POLL_MS = 5000;
// The file names that render as Markdown; any other file shows as plain text.
export const MARKDOWN = /\.(md|mdx|markdown)$/i;
type Doc = { content?: string; tooLarge?: boolean; binary?: boolean; size: number };

// `onClose`: none on the phone, where the screen's back arrow closes the file.
export function WorkFile({ root, rel, onClose }: { root: string; rel: string; onClose?: () => void }) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setDoc(null); setFailed(false);
    const read = () => void readFileContent(`${root}/${rel}`).then(
      (r) => { if (live) { setDoc(r); setFailed(false); } },
      () => { if (live) setFailed(true); },
    );
    read();
    const t = setInterval(read, POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, [root, rel]);
  return (
    <section className={d.view} aria-label="File">
      <header className={d.head}>
        <span className={d.path} title={rel}>{rel}</span>
        {onClose && <button type="button" className={d.close} onClick={onClose} title="Back to the thread">Close</button>}
      </header>
      <div className={d.body}><WorkFileText rel={rel} doc={doc} failed={failed} /></div>
    </section>
  );
}

// A failed read after a good one keeps the text that shows.
export function WorkFileText({ rel, doc, failed }: { rel: string; doc: Doc | null; failed: boolean }) {
  const text = doc?.content;
  const html = useMemo(
    () => (typeof window === "undefined" || !text || !MARKDOWN.test(rel) ? null : DOMPurify.sanitize(renderDocMarkdown(text), MESSAGE_PURIFY)),
    [text, rel],
  );
  if (!doc) return failed ? <div className={d.empty}>This file could not be read.</div> : <div className={`${d.empty} late`}>Loading…</div>;
  if (doc.tooLarge) return <div className={d.empty}>This file is too large to show here.</div>;
  if (doc.binary || text === undefined) return <div className={d.empty}>This file has no text to show.</div>;
  if (html !== null) return <div className={q.md} dangerouslySetInnerHTML={{ __html: html }} />;
  return <div className={q.md}><pre><code>{text}</code></pre></div>;
}
