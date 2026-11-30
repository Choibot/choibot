// src/components/PageView.tsx — a pinned page at full size (spec item 2): the console's header
// (the title, `by agent "…" · updated 2 min ago`, ⟳, ⋯), then the widget's frame. The frame is the
// strip's own WidgetFrame (sandbox="allow-scripts", srcDoc): the page cannot draw over the header.
// Its document has PAGE_POLICY (lib/widgets): scripts only inline or from the CDNs; no fetch,
// socket, form, popup or outside image. The frame can still change its own address, and the
// page's scripts on the server have network access; the console's cookies, tokens and other data
// cannot leave through the frame. A page of a deleted agent still updates (byLine says so).
// On the phone the header is the screen's header, with the back arrow.
//
// ⋯ = Rename · Open the agent · Unpin. A deleted agent has no "Open the agent", and its Unpin asks
// one time (the widget folder goes with the page). A page whose widget is gone offers only Unpin.
// A widget that is not pinned (`other`, from All pages): the same header and the same frame, with
// Pin in the header, and ⋯ = Open the agent. At 12 pages Pin is off and one line says why.
"use client";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { byLine, FULL_ERR, NAME_ERR, pageName, patchPage, pinPage, TITLE_MAX, unpinPage, type OtherPage, type PageView as Page } from "../lib/pages";
import { useDocVisible } from "../lib/useDocVisible";
import { usePages } from "../lib/usePages";
import { PAGE_POLICY } from "../lib/widgets";
import { PhoneHeader, PhoneIconButton } from "./PhoneHeader";
import { MoreIcon, RefreshIcon } from "./SideIcons";
import { WidgetFrame, type HeadContext } from "./WidgetFrame";
import s from "./PageView.module.css";

export const GONE_TEXT = "The widget of this page is gone.";
export const DELETE_ASK = "Unpin and delete this page? Its agent is deleted.";
const FAILED = "The last update failed";
// The age in the header ("2 min ago") is drawn again at this pace.
const AGE_TICK_MS = 30_000;
const ERROR_MS = 8_000;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// The items of the ⋯ menu (exported for the tests: the menu is closed in a first render).
export function PageMenu({ page, onRename, onOpenAgent, onUnpin }: {
  page: Page; onRename: () => void; onOpenAgent: () => void; onUnpin: () => void;
}) {
  return (
    <div className={s.menu} role="menu">
      {page.widget && <button type="button" role="menuitem" onClick={onRename}>Rename</button>}
      {page.widget && !page.agentGone && <button type="button" role="menuitem" onClick={onOpenAgent}>Open the agent</button>}
      <button type="button" role="menuitem" onClick={onUnpin}>Unpin</button>
    </div>
  );
}

// How a rename ends (exported for the tests). Enter and a blur (the phone's Done, a tap elsewhere)
// save a changed, valid name. An empty name on a blur leaves quietly: no typed text is lost. Any
// other refused name keeps the input open with its text, and the error line shows. Esc is the only
// way out with no save.
export type NameEnd = { kind: "close" } | { kind: "save"; title: string } | { kind: "error" };
export function nameEnd(raw: string, title: string, by: "enter" | "blur"): NameEnd {
  const next = raw.trim();
  if (next === title || (next === "" && by === "blur")) return { kind: "close" };
  const ok = pageName(next);
  return ok === null ? { kind: "error" } : { kind: "save", title: ok };
}

// Rename in place. onEnd answers true when the input closes.
function NameInput({ value, phone, onEnd, onLeave }: {
  value: string; phone: boolean; onEnd: (v: string, by: "enter" | "blur") => boolean; onLeave: () => void;
}) {
  const [v, setV] = useState(value);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const end = (by: "enter" | "blur") => { if (!done.current && onEnd(v, by)) done.current = true; };
  return (
    <input
      ref={ref} className={`${s.nameInput} ${phone ? s.nameInputPhone : ""}`} value={v} maxLength={TITLE_MAX} aria-label="Page name" enterKeyHint="done"
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") { e.preventDefault(); end("enter"); }
        else if (e.key === "Escape") {
          e.preventDefault(); e.stopPropagation();
          if (!done.current) { done.current = true; onLeave(); }
        }
      }}
      onBlur={() => end("blur")}
    />
  );
}

// The one ask before the Unpin of a page whose agent is deleted (its widget folder goes too).
export function DeleteAsk({ keepRef, onDelete, onKeep }: {
  keepRef?: Ref<HTMLButtonElement>; onDelete: () => void; onKeep: () => void;
}) {
  return (
    <>
      <div className={s.scrim} onClick={onKeep} />
      <div className={s.ask} role="alertdialog" aria-label="Unpin this page?">
        <p className={s.askText}>{DELETE_ASK}</p>
        <div className={s.askBtns}>
          <button type="button" className={`${s.btn} ${s.btnPrimary}`} onClick={onDelete}>Delete</button>
          <button type="button" ref={keepRef} className={s.btn} onClick={onKeep}>Keep</button>
        </div>
      </div>
    </>
  );
}

// `page`: a pinned page; or `other`: a widget that is not pinned. `onBack`: the phone's back arrow
// (the desktop has none). `onGone`: the page was unpinned here (the view closes). `full`: 12 pages
// are pinned (Pin of `other` is off).
type Shown = { page: Page; other?: undefined } | { page?: undefined; other: OtherPage };
export function PageView({ page, other, phone = false, full = false, onBack, onOpenAgent, onGone }: Shown & {
  phone?: boolean; full?: boolean; onBack?: () => void; onOpenAgent: (id: string) => void; onGone: () => void;
}) {
  const pages = usePages();
  // What the header and the frame show: the page, or the widget that is not pinned.
  const shown = page ?? { agentTitle: other.agentTitle, agentGone: false, widget: other.widget };
  const agentId = page ? page.agentId : other.agentId;
  // One widget, pinned or not: the frame stays when the widget is pinned here.
  const key = page ? `${page.agentId}/${page.widgetId}` : `${other.agentId}/${other.widget.id}`;
  const [pinning, setPinning] = useState(false);
  const visible = useDocVisible();
  const [menuOpen, setMenuOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  // The name saved here, shown until the list has it.
  const [named, setNamed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [, setTick] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);

  // Another page: nothing of the last one stays open.
  const baseTitle = page ? page.title : other.widget.title;
  useEffect(() => { setMenuOpen(false); setNaming(false); setNamed(null); setError(null); setAsking(false); }, [key]);
  useEffect(() => { if (named !== null && baseTitle === named) setNamed(null); }, [baseTitle, named]);
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), AGE_TICK_MS); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), ERROR_MS);
    return () => clearTimeout(t);
  }, [error]);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [menuOpen]);
  useEffect(() => {
    if (!asking) return;
    keepRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setAsking(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [asking]);

  const title = named ?? baseTitle;
  const endName = (raw: string, by: "enter" | "blur"): boolean => {
    const step = nameEnd(raw, title, by);
    if (step.kind === "error") { setError(NAME_ERR); return false; }
    setNaming(false);
    setError(null);
    if (step.kind === "save") void rename(step.title);
    return true;
  };
  const rename = async (next: string) => {
    if (!page) return;
    setNamed(next);
    setError(null);
    try { await patchPage(page.id, { title: next }); await pages.reload(); }
    catch (e) { setNamed(null); setError(message(e)); }
  };
  const unpin = async () => {
    if (!page) return;
    setAsking(false);
    try { await unpinPage(page.id); }
    catch (e) { setError(message(e)); return; }
    await pages.reload();
    onGone();
  };
  // The page of the widget comes with the next read of the list (the view then shows it as a page).
  const pin = async () => {
    if (!other || pinning) return;
    setPinning(true);
    setError(null);
    try { await pinPage(other.agentId, other.widget.id); await pages.reload(); }
    catch (e) { setError(message(e)); }
    finally { setPinning(false); }
  };
  const menu = page ? (
    <PageMenu
      page={page}
      onRename={() => { setMenuOpen(false); setNaming(true); }}
      onOpenAgent={() => { setMenuOpen(false); onOpenAgent(page.agentId); }}
      onUnpin={() => { setMenuOpen(false); if (page.agentGone) setAsking(true); else void unpin(); }}
    />
  ) : (
    <div className={s.menu} role="menu">
      <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenAgent(agentId); }}>Open the agent</button>
    </div>
  );
  const pinBtn = !page && (
    <button type="button" className={`${s.pin} ${phone ? s.pinPhone : ""}`} onClick={() => void pin()} disabled={full || pinning} title={full ? FULL_ERR : "Pin to the sidebar"}>Pin</button>
  );
  const fullLine = !page && full && <div className={s.note} role="status">{FULL_ERR}</div>;

  const head = (c: HeadContext | null): ReactNode => {
    const line = c?.asked && !shown.agentGone ? `by agent "${shown.agentTitle}" · asked agent…` : byLine(shown, c?.updated ?? null);
    const failed = !!c?.failed;
    const why = shown.widget?.status?.error;
    const dot = failed && <i className={s.dot} role="img" aria-label={FAILED} title={why ? `${FAILED}: ${why}` : FAILED} />;
    const nameNode = naming
      ? <NameInput value={title} phone={phone} onEnd={endName} onLeave={() => { setNaming(false); setError(null); }} />
      : title;
    const menuWrap = (button: ReactNode) => <div className={s.menuWrap} ref={menuRef}>{button}{menuOpen && menu}</div>;
    if (phone) {
      return (
        <div className={s.phoneHead}>
          <PhoneHeader
            onBack={onBack ?? (() => {})}
            title={nameNode}
            sub={<>{dot}<span className={s.subText}>{line}</span></>}
            right={<>
              {pinBtn}
              {c && <PhoneIconButton onClick={c.refresh} label="Refresh"><RefreshIcon size={18} /></PhoneIconButton>}
              {menuWrap(<PhoneIconButton onClick={() => setMenuOpen((v) => !v)} label="Page menu" expanded={menuOpen}><MoreIcon size={20} /></PhoneIconButton>)}
            </>}
          />
          {fullLine}
          {error && <div className={s.err} role="alert">{error}</div>}
        </div>
      );
    }
    return (
      <>
        <header className={s.head}>
          <div className={s.tt}>
            {naming ? nameNode : <h2 className={s.title} title={title}>{title}</h2>}
            <span className={s.by}>{dot}<span className={s.subText}>{line}</span></span>
          </div>
          {pinBtn}
          {c && <button type="button" className={s.icon} onClick={c.refresh} aria-label="Refresh" title="Refresh"><RefreshIcon size={14} /></button>}
          {menuWrap(
            <button type="button" className={s.icon} onClick={() => setMenuOpen((v) => !v)} aria-label="Page menu" title="More" aria-haspopup="menu" aria-expanded={menuOpen}>
              <MoreIcon size={16} />
            </button>,
          )}
        </header>
        {fullLine}
        {error && <div className={s.err} role="alert">{error}</div>}
      </>
    );
  };

  return (
    <div className={`${s.page} ${phone ? s.phone : ""}`} data-page={page?.id} data-other-page={page ? undefined : key}>
      {shown.widget ? (
        <div className={s.body}>
          <WidgetFrame
            key={key}
            agentId={agentId}
            info={shown.widget}
            size="large"
            autoActive={visible}
            onChanged={() => void pages.reload()}
            head={(c) => head(c)}
            policy={PAGE_POLICY}
          />
        </div>
      ) : (
        <>
          {head(null)}
          <div className={s.gone}>{GONE_TEXT}</div>
        </>
      )}
      {asking && <DeleteAsk keepRef={keepRef} onDelete={() => void unpin()} onKeep={() => setAsking(false)} />}
    </div>
  );
}
