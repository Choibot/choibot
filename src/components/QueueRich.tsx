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
import { startNewTab, TAB_BLOCKED } from "../lib/newTab";
import { fetchRichPage, pageTabUrl, RICH_SANDBOX, RICH_TOKENS, richDoc, richFolded, richHeight, type RichPageData } from "../lib/richTicket";
import { useTheme } from "../lib/theme";
import { ExternalIcon } from "./SideIcons";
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

/** Give it `key={item.id}`: one mount for one ticket. `onFailed`: the page cannot be shown (the
 * pane then shows the ticket's text). */
export function RichPart({ item, className, onFailed }: { item: QueueItem; className?: string; onFailed?: () => void }) {
  const { theme } = useTheme();
  const [page, setPage] = useState<RichPageData | "failed" | null>(() => pages.get(item.id) ?? null);
  const [fonts, setFonts] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"idle" | "busy" | "failed" | "blocked">("idle");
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
  useEffect(() => { if (page === "failed") onFailed?.(); }, [page, onFailed]);
  // A new theme makes a new page text (the colours are in it): the frame follows the theme switch.
  const doc = useMemo(
    () => (page && page !== "failed" && fonts !== null ? richDoc(page, { theme, tokens: readTokens(), fontCss: fonts }) : null),
    [page, fonts, theme],
  );
  if (!item.html) return null;
  if (page === "failed") return <p className={`${s.failed} ${className ?? ""}`}>This ticket has a page, but it cannot be shown. The text above is the ticket.</p>;
  const wish = page ? page.height : item.html.height;
  const height = richHeight(wish, open);
  // The tab opens in the press (lib/newTab.ts); it goes to the page when the key comes.
  const openTab = () => {
    if (tab === "busy") return;
    const t = startNewTab();
    if (!t) { setTab("blocked"); return; }
    setTab("busy");
    void pageTabUrl(item.id, theme).then((url) => {
      if (url === null) t.close();
      setTab(url !== null && t.go(url) ? "idle" : "failed");
    });
  };
  return (
    <div className={`${s.rich} ${className ?? ""}`} data-queue-rich="">
      <div className={s.head}>
        <span className={s.from} title="The agent wrote this page. Nothing in it can answer, merge or open a link: the buttons of the ticket are outside this frame.">
          From the agent <span className={s.sep} aria-hidden>·</span> view only
        </span>
        <button type="button" className={s.expand} title="Opens the page in a new tab, with the same limits as here" aria-busy={tab === "busy"} onClick={openTab}>Open in a new tab<ExternalIcon size={10} /></button>
        <button type="button" className={s.expand} aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Collapse" : "Expand"}</button>
      </div>
      {tab !== "idle" && tab !== "busy" && <p className={s.tabFailed} role="status">{tab === "blocked" ? TAB_BLOCKED : "The page did not open in a new tab. Try again."}</p>}
      <div className={s.body}>
        {doc === null
          ? <div className={s.frame} style={{ height }} aria-busy="true" />
          : <iframe className={s.frame} style={{ height }} sandbox={RICH_SANDBOX} srcDoc={doc} title="Page from the agent" referrerPolicy="no-referrer" />}
        {/* The fold cuts a tall page: a fade to the pane says that the page goes on. */}
        {richFolded(wish, open) && <div className={s.fade} aria-hidden />}
      </div>
    </div>
  );
}
