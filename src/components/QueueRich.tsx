// src/components/QueueRich.tsx — the rich part of a ticket: a page the agent wrote, shown in the
// ticket above the answer bar. The page is untrusted. It runs in a frame with an empty sandbox
// and a policy with no network (src/lib/richTicket.ts): no script, no request, no link, no form.
// The frame is a plain block in the flow of the ticket: it cannot cover the title, the options or
// the answer bar, which stay outside it, drawn by the console. Its head says "From the agent ·
// view only", so a button drawn inside the page reads as a picture: nothing in it can act.
"use client";
import { useEffect, useMemo, useState } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { consoleFontFace } from "../lib/consoleFont";
import { fetchRichPage, RICH_SANDBOX, RICH_TOKENS, richDoc, richHeight, type RichPageData } from "../lib/richTicket";
import { useTheme } from "../lib/theme";
import s from "./QueueRich.module.css";

// The copy of a ticket's page never changes: one fetch for each ticket in a session.
const pages = new Map<string, RichPageData>();

// The console's two fonts for the page; "" (the system's fonts) when they cannot be read.
const consoleFontCss = (): Promise<string> =>
  Promise.all([consoleFontFace("Console Sans"), consoleFontFace("Console Mono")]).then((f) => f.join(""));

function readTokens(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  return Object.fromEntries(RICH_TOKENS.map((t) => [t, cs.getPropertyValue(t).trim()]));
}

/** Give it `key={item.id}`: one mount for one ticket. */
export function RichPart({ item, className }: { item: QueueItem; className?: string }) {
  const { theme } = useTheme();
  const [page, setPage] = useState<RichPageData | "failed" | null>(() => pages.get(item.id) ?? null);
  const [fonts, setFonts] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    void consoleFontCss().then((css) => { if (live) setFonts(css); });
    if (!pages.has(item.id)) {
      fetchRichPage(item.id)
        .then((p) => { if (p) pages.set(item.id, p); if (live) setPage(p ?? "failed"); })
        .catch(() => { if (live) setPage("failed"); });
    }
    return () => { live = false; };
  }, [item.id]);
  // A new theme makes a new page text (the colours are in it): the frame follows the theme switch.
  const doc = useMemo(
    () => (page && page !== "failed" && fonts !== null ? richDoc(page, { theme, tokens: readTokens(), fontCss: fonts }) : null),
    [page, fonts, theme],
  );
  if (!item.html) return null;
  if (page === "failed") return <p className={`${s.failed} ${className ?? ""}`}>This ticket has a page, but it cannot be shown. The text above is the ticket.</p>;
  const height = richHeight(page ? page.height : item.html.height, open);
  return (
    <div className={`${s.rich} ${className ?? ""}`} data-queue-rich="">
      <div className={s.head}>
        <span className={s.from} title="The agent wrote this page. Nothing in it can answer, merge or open a link: the buttons of the ticket are outside this frame.">
          From the agent <span className={s.sep} aria-hidden>·</span> view only
        </span>
        <button type="button" className={s.expand} aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Collapse" : "Expand"}</button>
      </div>
      {doc === null
        ? <div className={s.frame} style={{ height }} aria-busy="true" />
        : <iframe className={s.frame} style={{ height }} sandbox={RICH_SANDBOX} srcDoc={doc} title="Page from the agent" referrerPolicy="no-referrer" />}
    </div>
  );
}
