"use client";
// src/components/AllPages.tsx — the view "All pages": the pinned pages in the sidebar's order, then
// each widget that is not pinned (newest update first, the server's order). A row opens the page at
// full size; its one action is Pin or Unpin. With 12 pages Pin is off and one line says why. The
// Unpin of a page whose agent is deleted asks one time (the widget folder goes with the page).
import { useEffect, useRef, useState } from "react";
import { agoText, byLine, FULL_ERR, MAX_PAGES, othersOf, pinPage, unpinPage, updatedAt, type OtherPage, type PageView as Page } from "../lib/pages";
import { usePages } from "../lib/usePages";
import { DeleteAsk } from "./PageView";
import { PhoneHeader } from "./PhoneHeader";
import { PageIcon } from "./SideIcons";
import s from "./AllPages.module.css";

// The ages ("2 min ago") are drawn again at this pace.
const AGE_TICK_MS = 30_000;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type Row = { key: string; title: string; line: string; failed: boolean; open: () => void; act: "Pin" | "Unpin"; run: () => void };

// `list`, `others`: the shared store's lists (lib/usePages). `now`: fixed in tests.
export function AllPages({ list, others, phone = false, now: fixedNow, onBack, onOpen, onOpenWidget }: {
  list: Page[]; others: OtherPage[]; phone?: boolean; now?: number; onBack?: () => void;
  onOpen: (id: string) => void; onOpenWidget: (agentId: string, widgetId: string) => void;
}) {
  const pages = usePages();
  const [tick, setTick] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ key: string; text: string } | null>(null);
  const [asking, setAsking] = useState<Page | null>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const t = setInterval(() => setTick(Date.now()), AGE_TICK_MS);
    return () => clearInterval(t);
  }, [fixedNow]);
  useEffect(() => { if (asking) keepRef.current?.focus(); }, [asking]);
  const now = fixedNow ?? tick;
  const full = list.length >= MAX_PAGES;
  const rest = othersOf(list, others);

  const act = async (key: string, run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try { await run(); await pages.reload(); }
    catch (e) { setError({ key, text: message(e) }); }
    finally { setBusy(null); }
  };
  const unpin = (p: Page) => void act(p.id, () => unpinPage(p.id));

  const pinned: Row[] = list.map((p) => ({
    key: p.id, title: p.title, failed: p.widget?.status?.ok === false,
    line: byLine(p, p.widget ? agoText(updatedAt(p.widget), now) : null),
    open: () => onOpen(p.id), act: "Unpin", run: () => (p.agentGone ? setAsking(p) : unpin(p)),
  }));
  const notPinned: Row[] = rest.map((o) => {
    const key = `${o.agentId}/${o.widget.id}`;
    return {
      key, title: o.widget.title, failed: o.widget.status?.ok === false,
      line: byLine({ agentTitle: o.agentTitle, agentGone: false, widget: o.widget }, agoText(updatedAt(o.widget), now)),
      open: () => onOpenWidget(o.agentId, o.widget.id), act: "Pin",
      run: () => void act(key, () => pinPage(o.agentId, o.widget.id)),
    };
  });

  const rows = (items: Row[]) => (
    <ul className={s.list}>
      {items.map((r) => (
        <li key={r.key} className={s.row} data-page-row={r.key}>
          <button type="button" className={s.open} onClick={r.open}>
            <span className={s.icon}><PageIcon /></span>
            <span className={s.text}>
              <span className={s.title}>{r.title}{r.failed && <span className={s.dot} title="The last update failed" />}</span>
              <span className={s.by}>{r.line}</span>
              {error?.key === r.key && <span className={s.err} role="alert">{error.text}</span>}
            </span>
          </button>
          <button type="button" className={s.act} onClick={r.run}
            disabled={busy !== null || (r.act === "Pin" && full)} title={r.act === "Pin" && full ? FULL_ERR : undefined}>{r.act}</button>
        </li>
      ))}
    </ul>
  );

  return (
    <div className={`${s.all} ${phone ? s.phone : ""}`} data-all-pages-view="">
      {phone
        ? <PhoneHeader onBack={onBack ?? (() => {})} title="All pages" sub={`${list.length + rest.length}`} />
        : <div className={s.head}><span className={s.headTitle}>All pages</span><span className={s.count}>{list.length + rest.length}</span></div>}
      <div className={s.body}>
        {pinned.length > 0 && (
          <section>
            <h3 className={s.sec}>Pinned</h3>
            {rows(pinned)}
          </section>
        )}
        {notPinned.length > 0 && (
          <section>
            <h3 className={s.sec}>Not pinned</h3>
            {full && <p className={s.note} role="status">{FULL_ERR}</p>}
            {rows(notPinned)}
          </section>
        )}
        {pinned.length === 0 && notPinned.length === 0 && <p className={s.empty}>No page yet. An agent can make one.</p>}
      </div>
      {asking && <DeleteAsk keepRef={keepRef} onDelete={() => { const p = asking; setAsking(null); unpin(p); }} onKeep={() => setAsking(null)} />}
    </div>
  );
}
