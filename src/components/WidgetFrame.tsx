// src/components/WidgetFrame.tsx
// One agent widget box (spec 2026-10-22 "WidgetFrame"): the agent's HTML in an
// <iframe sandbox="allow-scripts"> (opaque origin: no console cookies, no API),
// behind the bootstrap from src/lib/widgets.ts, plus the console header, the
// ⋯ menu and the confirm bar. Message checks, call handling and the confirm
// flow are pure functions in src/lib/widgets.ts (unit-tested); this file only
// wires them to React and the DOM.
//
// `pin` (a paired device): the ⋯ menu's "Pin to the sidebar" or "Pinned · Unpin" (spec item 2).
// `head`: a pinned page (PageView) draws its own header in place of the frame's; it gets the
// frame's refresh, the age of the last update and the failed state.
// `policy`: the Content-Security-Policy of the frame's document (a page and the pin preview pass
// PAGE_POLICY). None: the widget's HTML as it is (the strip).
// A page with the widget kit ("kit": 1 in meta.json): the console puts its font and the kit's css and js
// before the widget's HTML, and the frame always has PAGE_POLICY (lib/widgets frameDoc). The font is part
// of the payload here: the frame waits for it and loads one time. On a page it fills the whole page area.
//
// A parts widget (kind "parts", widget parts spec §3): the console draws the checked parts.json in
// React (parts/PartsView) in place of the iframe: no agent HTML, no bootstrap, no frame messages, so
// no `choibot` frame API and no ask from the widget. Its head always shows (chrome:false is for html
// only). Cards only on a page (`head`: PageView, PinPreview); the strip box and its large view draw
// the parts with no card. `agentName`: the head's line starts with it (both kinds; the words of
// lib/pages headLine, the same as a page head). The line's age ("updated 12 s ago") is live: it draws
// again each second (parts useNow), only the line. `agentGone`: the agent is deleted (a kept page):
// the line says "x (deleted) · still updates".
// The actions of the parts (buttons, form, state acts) are on only with `agentName` (the confirm names
// the agent) and a live agent; with no name (the pin preview) every control is off. The parent keys
// each frame by agent and widget, so a frame never sends for another widget.
"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Args, CheckedParts } from "../../server/widgets/parts";
import { AGENT_GONE, FULL_ERR, UNPIN_FIRST, headParts, updatedAgo, type PinState } from "../lib/pages";
import type { ActCtx } from "../lib/partsActions";
import { consoleFontFace } from "../lib/consoleFont";
import { agentKey, agentMemory } from "../lib/viewCache";
import { useTheme } from "../lib/theme";
import {
  ASK_TIMEOUT_MS, CONFIRM_ARM_MS, acceptFrameMessage, autoRefreshSeconds, deleteWidget, frameDoc,
  getWidget, handleFrameCall, mergeHistory, newNonce, pressArmed,
  onFrameLoad, putWidgetFaults, refreshWidget, widgetAction, type HistoryEntry, type RefreshReply, type WidgetInfo,
  type WidgetKit, type WidgetPayload,
} from "../lib/widgets";
import { faultSender } from "../lib/widgetFaults";
import { PartsBoundary, PartsView, useNow } from "./parts/PartsView";
import { MoreIcon, RefreshIcon } from "./SideIcons";
import s from "./WidgetStrip.module.css";

type Kind = WidgetInfo["kind"];
// The look of the payload: the widget's html (kind html; with a kit also the kit and the console's font)
// or its checked parts (kind parts).
type Loaded = ({ kind: "html"; html: string; kit?: WidgetKit; fontCss?: string } | { kind: "parts"; parts: CheckedParts }) & { data: unknown; history: HistoryEntry[]; state: unknown };
// A full GET of a parts widget always has its parts (server/widgets/store); this is only a guard.
const NO_PARTS: CheckedParts = { ok: false, problem: "The reply has no parts." };
// The last payload of each widget (lib/viewCache): a strip that opens again shows the frame at
// once, and keeps it when the fresh payload is the same (no second load of the frame).
const framesSeen = agentMemory<Loaded>(12);
// The payload of a full GET as the frame keeps it. Only a page with a kit reads the font, and waits for
// it: a frame that got the font later would load two times, and a second load counts as a navigation.
export async function loadedOf(p: WidgetPayload, font: () => Promise<string>): Promise<Loaded> {
  const rest = { data: p.data, history: p.history, state: p.state };
  if (p.kind === "parts") return { kind: "parts", parts: p.parts ?? NO_PARTS, ...rest };
  const html = p.html ?? "";
  return p.kit ? { kind: "html", html, kit: p.kit, fontCss: await font(), ...rest } : { kind: "html", html, ...rest };
}
export const sameLook = (a: Loaded, b: Loaded): boolean => (a.kind === "html"
  ? b.kind === "html" && a.html === b.html && a.kit?.css === b.kit?.css && a.kit?.js === b.kit?.js && a.fontCss === b.fontCss
  : b.kind === "parts" && JSON.stringify(a.parts) === JSON.stringify(b.parts));
export const samePayload = (a: Loaded, b: Loaded): boolean =>
  sameLook(a, b) && JSON.stringify([a.data, a.history, a.state]) === JSON.stringify([b.data, b.history, b.state]);

// What the body draws: the payload's kind when it is the widget's kind; else nothing yet (null: the
// wait line). A folder that got parts.json never draws its old html again, and the reverse.
export function frameBody(loaded: Kind | null, kind: Kind): Kind | null {
  return loaded === kind ? kind : null;
}
// The time line of the box head. It ticks each second while it shows an age, so the age stays live;
// only this line draws again, not the frame. The agent's name is its own span: the time gives way
// first, then the title; the name never takes more than half of the head. A deleted agent's mark
// "(deleted)" is its own span after the name and never gives way (a phone shows no tooltip). The
// text is headLine's (headParts); the whole line is the tooltip of each part.
function HeadTime({ agentName, agentGone, lastAt, asked }: { agentName?: string; agentGone: boolean; lastAt: number | null | undefined; asked: boolean }) {
  const now = useNow(undefined, !asked && !agentGone && typeof lastAt === "number" && Number.isFinite(lastAt));
  const p = headParts(agentName, updatedAgo(lastAt, now), asked, agentGone);
  const line = p.name + p.mark + p.rest;
  return (
    <>
      {p.name && <span className={s.agentName} title={line}>{p.name}</span>}
      {p.mark && <span className={s.deletedMark} title={line}>{p.mark}</span>}
      <span className={s.updated} title={line || undefined}>{p.rest}</span>
    </>
  );
}
// shownAt: the press ignores clicks in the first CONFIRM_ARM_MS (lib/widgets pressArmed), so a widget
// cannot open the bar under a click it baited and have that click land on the press.
// press: the label of the bar's one press: "Send" (to the agent) or "Restart" (a service).
type Pending = { text: string; press: string; resolve: (ok: boolean) => void; shownAt: number };
// One mount = one srcdoc load with its own nonce and load counter.
type Mount = { key: string; nonce: string; loads: number; navigated: boolean };

// onPin gives the error text, or null when the widget is pinned.
export type PinProp = { state: PinState; onPin: () => Promise<string | null>; onUnpin: () => Promise<void> };
// lastAt: the time of the widget's last update (null: no update yet); the head draws its own age from it
// (PageLine), so the frame does not draw again for the age. asked: the frame asked the agent and waits for new data.
export type HeadContext = { refresh: () => void; lastAt: number | null; failed: boolean; asked: boolean };

// The Pin item of the ⋯ menu. "full" still offers Pin: the press shows why not.
export function PinItem({ state, onPin, onUnpin }: { state: PinState; onPin: () => void; onUnpin: () => void }) {
  return state === "pinned"
    ? <button type="button" role="menuitem" onClick={onUnpin}>Pinned · Unpin</button>
    : <button type="button" role="menuitem" onClick={onPin}>Pin to the sidebar</button>;
}
// What a press on Pin shows at once: at 12 pages the refusal, else nothing (the server answers).
export const pinRefusal = (state: PinState): string | null => (state === "full" ? FULL_ERR : null);
// What a press on Remove shows at once: for a pinned widget the refusal, with no confirm before it
// (the server refuses it too, 409); else nothing (the confirm comes).
export const removeRefusal = (state: PinState | undefined): string | null => (state === "pinned" ? UNPIN_FIRST : null);
// The line that a frame call's reply puts under the header: the refusal of a deleted agent, else nothing.
export const replyNotice = (reply: { ok: boolean; error?: string }): string | null =>
  (!reply.ok && reply.error === AGENT_GONE ? AGENT_GONE : null);
// The one-line notice under the header (it goes after 8 s).
export function FrameNotice({ text }: { text: string }) {
  return <div className={s.notice} title={text}>{text}</div>;
}

// The actions of a parts widget (parts/PartsView). None with no agent name: the confirm names the
// agent, so the controls are off. `send`: the action route with confirmed: true (the person pressed
// Run). `after` (one time after a run that went through): with a refresh script, one refresh with no
// `confirmed`, then the frame's reload. With no `confirmed` the server runs only the script: when the
// script is gone it answers 428 and never types into the agent's terminal (spec §4: a part never asks
// the agent). The console's own refresh (⟳, ⋯ → Refresh) is a different path. A failure of this
// refresh shows no notice, and a failure in `after` stays in it.
export function partsAct(o: {
  agentId: string; widgetId: string; hasRefresh: boolean; agentName?: string; agentGone: boolean;
  reload: () => void;
}): ActCtx | undefined {
  if (!o.agentName) return undefined;
  return {
    agentName: o.agentName,
    agentGone: o.agentGone,
    send: (name: string, args: Args) => widgetAction(o.agentId, o.widgetId, name, args, { confirmed: true }),
    after: async () => {
      if (o.hasRefresh) {
        await refreshWidget(o.agentId, o.widgetId, {}).catch(() => { /* script mode only: a 428 or a failure is quiet */ });
      }
      try { o.reload(); } catch { /* the next read of the list shows the change */ }
    },
  };
}

export function WidgetFrame({
  agentId, info, size, autoActive, onChanged, onOpenLarge, onClose, pin, head, policy, agentName, agentGone = false,
}: {
  agentId: string;
  info: WidgetInfo;
  agentName?: string;
  agentGone?: boolean;
  size: "box" | "large";
  autoActive: boolean;
  onChanged: () => void;
  onOpenLarge?: () => void;
  onClose?: () => void;
  pin?: PinProp;
  head?: (c: HeadContext) => ReactNode;
  policy?: string;
}) {
  const { theme } = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(() => framesSeen.get(agentKey(agentId, info.id)) ?? null);
  const loadedRef = useRef<Loaded | null>(null);
  loadedRef.current = loaded;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [remount, setRemount] = useState(0);
  // Bumped together with the full-fetch setLoaded, so the mount key changes in
  // the same render as the new html (never a new key on old html).
  const [htmlGen, setHtmlGen] = useState(0);
  // Parent callbacks live in refs so effect timers do not restart when the
  // parent passes new function identities (the strip polls every 3 s).
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const [pending, setPending] = useState<Pending | null>(null);
  const [armed, setArmed] = useState(false);
  const pendingRef = useRef<Pending | null>(null);
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  // A new html mtime or a navigation remount makes a new mount (new React
  // key, new nonce, load counter back to 0).
  const frameKey = `${htmlGen}:${remount}`;
  const mountRef = useRef<Mount | null>(null);
  if (!mountRef.current || mountRef.current.key !== frameKey) {
    mountRef.current = { key: frameKey, nonce: newNonce(), loads: 0, navigated: false };
  }
  const mount = mountRef.current;

  // Target origin "*": a sandboxed srcdoc frame has an opaque origin. Once the
  // frame has navigated, nothing is posted to it (it is no longer our page).
  const post = useCallback((msg: Record<string, unknown>) => {
    const m = mountRef.current;
    if (!m || m.navigated) return;
    frameRef.current?.contentWindow?.postMessage({ ...msg, choibot: 1 }, "*");
  }, []);

  // A parts widget has no frame: no message goes to it (no data, no theme) and none is taken from it.
  const isParts = info.kind === "parts";

  // The full payload: the look (the html, or the checked parts), data, history and state. On mount, on
  // each change of the look file (htmlMtime: widget.html or parts.json), of the kind and of the kit
  // ("kit" in meta.json, also when widget.html stays).
  useEffect(() => {
    let live = true;
    const font = () => consoleFontFace("Console Sans");
    if (info.kit) void font(); // at the same time as the payload; it is kept for the next frame
    getWidget(agentId, info.id)
      .then((p) => loadedOf(p, font))
      .then((next) => {
        if (!live) return;
        framesSeen.set(agentKey(agentId, info.id), next);
        setLoadError(null);
        const cur = loadedRef.current;
        if (cur && samePayload(cur, next)) return; // the remembered frame is this payload already
        setLoaded(next);
        setHtmlGen((g) => g + 1);
      })
      .catch((e: unknown) => { if (live) setLoadError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [agentId, info.id, info.htmlMtime, info.kind, info.kit]);

  // New data.json: fetch only the new history entries and post them in.
  // Before the first full fetch returns there is nothing to update: the change
  // stays unseen and is applied when `hasLoaded` flips.
  const hasLoaded = loaded !== null;
  const seenDataMtime = useRef(info.dataMtime);
  useEffect(() => {
    if (info.dataMtime === seenDataMtime.current) return;
    const cur = loadedRef.current;
    if (!cur) return;
    seenDataMtime.current = info.dataMtime;
    setAskedAt(null);
    const since = cur.history.length ? cur.history[cur.history.length - 1].at : 0;
    let live = true;
    getWidget(agentId, info.id, since)
      .then((p) => {
        if (!live) return;
        const history = mergeHistory(loadedRef.current?.history ?? [], p.history);
        setLoaded((l) => (l ? { ...l, data: p.data, history } : l));
        if (!isParts) post({ type: "data", data: p.data, history });
      })
      .catch(() => { /* the next data change tries again */ });
    return () => { live = false; };
  }, [agentId, info.id, info.dataMtime, hasLoaded, post, isParts]);

  useEffect(() => { if (!isParts) post({ type: "theme", theme }); }, [theme, post, isParts]);

  // "asked agent…" ends when data.json changes (above) or after 5 min.
  useEffect(() => {
    if (askedAt === null) return;
    const t = setTimeout(() => setAskedAt(null), Math.max(0, askedAt + ASK_TIMEOUT_MS - Date.now()));
    return () => clearTimeout(t);
  }, [askedAt]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  // Confirm bar: one question at a time; a second one is refused (Cancel).
  const askConfirm = useCallback((text: string, press = "Send") => new Promise<boolean>((resolve) => {
    if (pendingRef.current) { resolve(false); return; }
    const p = { text, press, resolve, shownAt: Date.now() };
    pendingRef.current = p;
    setPending(p);
  }), []);
  const answer = useCallback((ok: boolean) => {
    const p = pendingRef.current;
    if (ok && p && !pressArmed(p.shownAt, Date.now())) return;
    pendingRef.current = null;
    setPending(null);
    p?.resolve(ok);
  }, []);

  // The press is enabled CONFIRM_ARM_MS after the bar opens (the timer belongs to
  // this pending question only).
  useEffect(() => {
    setArmed(false);
    if (!pending) return;
    const t = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(t);
  }, [pending]);

  // Unmounting with a question open cancels it.
  useEffect(() => () => {
    const p = pendingRef.current;
    pendingRef.current = null;
    p?.resolve(false);
  }, []);

  // A new mount key (html change or navigation) ends any open question.
  useEffect(() => { answer(false); }, [frameKey, answer]);

  const onRefreshed = useCallback((r: RefreshReply) => {
    if (r.mode === "agent") setAskedAt(Date.now());
    onChangedRef.current();
  }, []);

  const faults = useMemo(() => faultSender({ agentId, widgetId: info.id, put: putWidgetFaults }), [agentId, info.id]);
  useEffect(() => () => faults.stop(), [faults]);

  // Frame → parent. acceptFrameMessage checks the source window, this mount's
  // nonce and the navigation guard. A parts widget has no frame: nothing listens.
  useEffect(() => {
    if (isParts) return;
    const onMessage = (ev: MessageEvent) => {
      const m = mountRef.current;
      if (!m) return;
      const msg = acceptFrameMessage(ev, {
        frame: frameRef.current?.contentWindow ?? null, nonce: m.nonce, navigated: m.navigated,
      });
      if (!msg) return;
      if (msg.type === "ready") {
        const l = loadedRef.current;
        post({
          type: "init", data: l?.data ?? null, history: l?.history ?? [], state: l?.state ?? {},
          theme: themeRef.current, size, widgetId: info.id,
        });
        return;
      }
      if (msg.type === "faults") {
        // Only a page with the kit looks for its faults. The ids are this component's own.
        if (loadedRef.current?.kind === "html" && loadedRef.current.kit) faults.push(m.key, msg.report);
        return;
      }
      void handleFrameCall(msg, { agentId, widgetId: info.id, confirm: askConfirm, onRefreshed, onUiChanged: () => onChangedRef.current() })
        .then((reply) => {
          // A page whose agent is deleted: its ask and its agent refresh are refused. The line
          // shows under the header too, not only in the widget.
          const n = replyNotice(reply);
          if (n) setNotice(n);
          if (mountRef.current === m && !m.navigated) post(reply);
        });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [agentId, info.id, size, post, askConfirm, onRefreshed, isParts, faults]);

  // Navigation guard: a second load means the widget navigated away.
  const onLoad = () => {
    const m = mountRef.current;
    if (!m) return;
    const next = onFrameLoad(m.loads);
    m.loads = next.loads;
    if (next.navigated && !m.navigated) {
      m.navigated = true;
      answer(false);
      setRemount((n) => n + 1);
    }
  };

  // Auto-refresh (script mode only; the box frame only).
  const autoSecs = autoRefreshSeconds(info, autoActive);
  useEffect(() => {
    if (!autoSecs) return;
    const t = setInterval(() => {
      void refreshWidget(agentId, info.id, {}).then(() => onChangedRef.current()).catch(() => { /* status.json shows script errors */ });
    }, autoSecs * 1000);
    return () => clearInterval(t);
  }, [autoSecs, agentId, info.id]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  // One console refresh: a user action, so agent mode is sent confirmed with
  // no confirm bar (spec "User-facing behavior" 3). A failure shows as the
  // notice. True when the refresh went through.
  const refreshOnce = async (): Promise<boolean> => {
    try {
      const r = await refreshWidget(agentId, info.id, { confirmed: true });
      if (r.mode === "agent") setAskedAt(Date.now());
      return true;
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
      return false;
    }
  };
  // The console's own ⟳ and ⋯ → Refresh.
  const consoleRefresh = async () => {
    setMenuOpen(false);
    if (await refreshOnce()) onChanged();
  };
  // The actions of the parts: one object while the agent and the widget stay the same (a parent that
  // draws again keeps it). The reload is read at the time of the run.
  const act = useMemo(() => partsAct({
    agentId, widgetId: info.id, hasRefresh: info.hasRefresh || !!info.service, agentName, agentGone,
    reload: () => onChangedRef.current(),
  }), [agentId, info.id, info.hasRefresh, info.service, agentName, agentGone]);

  const remove = async () => {
    setMenuOpen(false);
    const no = removeRefusal(pin?.state);
    if (no) { setNotice(no); return; }
    if (!window.confirm(`Remove widget "${info.title}"? This deletes its folder.`)) return;
    try {
      await deleteWidget(agentId, info.id);
      onClose?.();
      onChanged();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  };

  // At 12 pages the press answers at once; else the server pins, or says why not.
  const pinIt = async () => {
    setMenuOpen(false);
    if (!pin) return;
    const no = pinRefusal(pin.state);
    if (no) { setNotice(no); return; }
    const err = await pin.onPin();
    if (err) setNotice(err);
  };
  const unpinIt = async () => {
    setMenuOpen(false);
    try { await pin?.onUnpin(); } catch (e) { setNotice(e instanceof Error ? e.message : String(e)); }
  };

  const menu = (
    <div className={s.menuWrap} ref={menuRef}>
      <button type="button" className={s.iconBtn} onClick={() => setMenuOpen((v) => !v)}
        aria-label="Widget menu" aria-expanded={menuOpen}><MoreIcon size={14} /></button>
      {menuOpen && (
        <div className={s.menu} role="menu">
          <button type="button" role="menuitem" onClick={() => void consoleRefresh()}>Refresh</button>
          {size === "box"
            ? <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenLarge?.(); }}>Open large</button>
            : <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onClose?.(); }}>Close large</button>}
          {pin && <PinItem state={pin.state} onPin={() => void pinIt()} onUnpin={() => void unpinIt()} />}
          <button type="button" role="menuitem" onClick={() => void remove()}>Remove</button>
        </div>
      )}
    </div>
  );

  const lastAt = info.status?.at ?? info.dataMtime;
  const boxStyle = size === "box"
    ? { width: info.width === "wide" ? "100%" : `${info.width}px`, height: `${info.height}px` }
    : undefined;
  const body = frameBody(loaded?.kind ?? null, info.kind);
  // The bootstrap and the iframe are for html only. The kit and the font come from the payload, as the
  // html does: one mount has one document.
  const page = loaded?.kind === "html" && body === "html" ? loaded : null;
  const srcDoc = page ? frameDoc({ html: page.html, nonce: mount.nonce, policy, kit: page.kit, fontCss: page.fontCss }) : undefined;
  // The room of a kit page (.kitWrap): as the drawn page says, and before it as the list says.
  const hasKit = page ? !!page.kit : !!info.kit;
  // On a page (PageView, PinPreview: they draw their own head): the page look, and the parts as cards.
  const paged = !!head;

  return (
    <div className={`${s.box} ${size === "large" ? s.large : ""} ${paged ? s.paged : ""}`} style={boxStyle}>
      {head ? head({
        refresh: () => void consoleRefresh(),
        lastAt: lastAt ?? null,
        failed: !!info.status && !info.status.ok,
        asked: askedAt !== null,
      }) : info.chrome || isParts ? (
        <header className={s.boxHead}>
          {info.status && !info.status.ok && (
            <span className={s.dot} title={info.status.error ?? "last refresh failed"} aria-label="last refresh failed" />
          )}
          <span className={s.title} title={info.title}>{info.title}</span>
          <HeadTime agentName={agentName} agentGone={agentGone} lastAt={lastAt} asked={askedAt !== null} />
          <button type="button" className={s.iconBtn} onClick={() => void consoleRefresh()} title="Refresh" aria-label="Refresh"><RefreshIcon size={12} /></button>
          {menu}
        </header>
      ) : (
        <div className={s.cornerMenu}>{menu}</div>
      )}
      {notice && <FrameNotice text={notice} />}
      <div className={isParts ? `${s.frameWrap} ${s.partsWrap}` : hasKit ? `${s.frameWrap} ${s.kitWrap}` : s.frameWrap}>
        {loadError ? (
          <div className={s.empty}>{loadError}</div>
        ) : loaded?.kind === "parts" && body === "parts" ? (
          // resetKey: htmlGen goes up with each new payload of the full fetch (new parts, a new kind).
          <PartsBoundary resetKey={`${info.id}:${htmlGen}`} cards={paged}>
            <PartsView parts={loaded.parts} data={loaded.data} history={loaded.history} cards={paged} act={act} />
          </PartsBoundary>
        ) : srcDoc === undefined ? (
          <div className={`${s.empty} late`}>Loading…</div>
        ) : (
          <iframe
            key={mount.key}
            ref={frameRef}
            className={s.frame}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            title={info.title}
            onLoad={onLoad}
          />
        )}
      </div>
      {pending && (
        <div className={s.confirm} role="alertdialog" aria-label={pending.press === "Send" ? "Send to agent?" : pending.text}>
          <span className={s.confirmText}>{pending.text}</span>
          <button type="button" className={`${s.confirmBtn} ${s.confirmPrimary}`} disabled={!armed} onClick={() => answer(true)}>{pending.press}</button>
          <button type="button" className={s.confirmBtn} onClick={() => answer(false)}>Cancel</button>
        </div>
      )}
    </div>
  );
}
