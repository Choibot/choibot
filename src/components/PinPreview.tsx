// src/components/PinPreview.tsx — a pin ticket in the Queue (pinned pages): an agent asks the user
// to keep one of its widgets as a page in the sidebar. The pane shows the ask, the live widget at
// the size of a page, the agent's text, and two buttons: Pin · No. Only the user answers, and only
// here in the console: no reply box, no suggestion, no answer from Telegram. The answer is not
// optimistic (lib/useQueueRun pin): a refusal (a full list, the agent or the widget gone) shows at
// the buttons and the ticket stays open.
"use client";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { fetchAgent } from "../lib/agents";
import type { PersonValue } from "../lib/queueActions";
import { detailActions, type DetailAction } from "../lib/queueDetail";
import { useDocVisible } from "../lib/useDocVisible";
import { usePinAnswer } from "../lib/useQueueRun";
import { listWidgets, PAGE_POLICY, WidgetApiError, type WidgetInfo } from "../lib/widgets";
import { WidgetFrame } from "./WidgetFrame";
import s from "./PinPreview.module.css";

export const NO_WIDGET_TEXT = "No such widget.";
const LOADING_TEXT = "Loading…";
// The widget's facts (its html and data times) are read again at this pace, as the strip does.
const POLL_MS = 3_000;

export const pinHead = (agentTitle: string): string => `Agent "${agentTitle}" asks: pin this page?`;
// Before the agent's name is known (or when it cannot be read): the short form of its id.
export const shortId = (id: string): string => (id.startsWith("agent-") ? id.slice(6) : id).slice(0, 8);

// The agent's name (its label), read one time. Null until it is known. (A site ticket's head uses it too.)
export function useAgentTitle(agentId: string, skip: boolean): string | null {
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    if (skip) return;
    let live = true;
    fetchAgent(agentId)
      .then((a) => { if (live && typeof a.label === "string" && a.label.trim() !== "") setLabel(a.label); })
      .catch(() => {}); // the short id stays
    return () => { live = false; };
  }, [agentId, skip]);
  return label;
}

export type PinLook = { state: "loading" } | { state: "ok"; info: WidgetInfo } | { state: "gone" } | { state: "error"; text: string };

// The widget's facts while the tab is visible. A 404 (the agent is deleted) means the widget is
// gone; any other failure keeps the last look (the first one shows the error). The tour's pin
// card (setup/PinStep.tsx) reads the page with it too.
export function usePinLook(agentId: string, widgetId: string, visible: boolean): [PinLook, () => void] {
  const [look, setLook] = useState<PinLook>({ state: "loading" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    const read = () => listWidgets(agentId)
      .then((list) => {
        if (!live) return;
        const info = list.find((w) => w.id === widgetId);
        setLook(info ? { state: "ok", info } : { state: "gone" });
      })
      .catch((e: unknown) => {
        if (!live) return;
        if (e instanceof WidgetApiError && e.status === 404) setLook({ state: "gone" });
        else setLook((cur) => (cur.state === "loading" ? { state: "error", text: e instanceof Error ? e.message : String(e) } : cur));
      });
    void read();
    const t = setInterval(() => void read(), POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, [agentId, widgetId, visible, tick]);
  return [look, () => setTick((n) => n + 1)];
}

// No header and no menu: the preview has no Refresh, Open large, Pin or Remove of its own.
const noHead = (): null => null;

// A page of parts that is taller than the frame's limit: the height at which the frame ends, at
// the last whole row or part that fits. `ends`: the bottoms of the rows and the parts, from the
// frame's top. Null: nothing whole fits, the limit stays.
export function wholeHeight(limit: number, ends: number[]): number | null {
  const fit = ends.filter((e) => e <= limit + 0.5);
  return fit.length === 0 ? null : Math.max(...fit);
}

// The frame of a page of parts is as high as its content, up to the limit of the CSS (.fit
// max-height). A taller page scrolls in the frame, and the frame ends at a whole row.
function useWholeRows(ref: RefObject<HTMLDivElement | null>, on: boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || !on || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => snap());
    function snap(): void {
      if (!el) return;
      el.style.height = "";
      const part = el.querySelector("[data-part]");
      if (!part?.parentElement) return;
      ro.observe(part.parentElement); // the content: its height changes with the data and the width
      let scroller: HTMLElement | null = part.parentElement;
      while (scroller && scroller !== el && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
      const box = el.getBoundingClientRect();
      const top = box.top - (scroller && scroller !== el ? scroller.scrollTop : 0);
      const ends = [...el.querySelectorAll("tr, [data-part]")].map((n) => n.getBoundingClientRect().bottom - top);
      if (Math.max(0, ...ends) <= box.height + 0.5) return; // all of the page shows
      const h = wholeHeight(box.height, ends);
      if (h !== null) el.style.height = `${h}px`;
    }
    // The parts come after the frame, and a refresh can change the rows: the size of the frame is
    // then the same (it is at its limit), so its content is watched too.
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => snap());
    mo?.observe(el, { childList: true, subtree: true });
    ro.observe(el);
    window.addEventListener("resize", snap);
    snap();
    return () => { ro.disconnect(); mo?.disconnect(); window.removeEventListener("resize", snap); el.style.height = ""; };
  }, [ref, on]);
}

// The live widget in the frame of a page (WidgetFrame size="large": sandbox="allow-scripts", PAGE_POLICY).
// A page of html, and a wait: 360 px high on a desktop, 60% of the screen on a phone. A page of
// parts (`data-fit`): as high as its content up to a limit, then whole rows (useWholeRows).
// `phone`: a frame with no phone wrapper of its own (the tour's pin card on a phone stage);
// PinPreview's wrapper says it for its frame.
export function PinFrame({ agentId, look, visible, phone = false, onChanged }: {
  agentId: string; look: PinLook; visible: boolean; phone?: boolean; onChanged: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const fit = look.state === "ok" && look.info.kind === "parts";
  useWholeRows(ref, fit);
  return (
    <div ref={ref} className={[s.frame, fit ? s.fit : "", phone ? s.phoneFrame : ""].filter(Boolean).join(" ")} data-pin-frame="" data-fit={fit ? "" : undefined} data-phone={phone ? "" : undefined}>
      {look.state === "ok" ? (
        <WidgetFrame key={`${agentId}/${look.info.id}`} agentId={agentId} info={look.info} size="large" autoActive={visible} onChanged={onChanged} head={noHead} policy={PAGE_POLICY} />
      ) : (
        <div className={s.wait}>{look.state === "gone" ? NO_WIDGET_TEXT : look.state === "error" ? look.text : LOADING_TEXT}</div>
      )}
    </div>
  );
}

// The class names of the view that holds the buttons (its own button look).
export type PinCls = { b: string; pri: string; key: string; err: string; acts: string };

const PERSON: readonly string[] = ["pin", "keep", "replace", "no"] satisfies PersonValue[];
// Pin · No (lib/queueDetail detailActions), and the text of a refusal at them. A site ticket's
// Keep · No or Replace · No (SiteAsk.tsx) are the same buttons.
export function PinButtonsView({ actions, busy, error, keys, cls, onAnswer }: {
  actions: DetailAction[]; busy: boolean; error: string | null; keys: boolean; cls: PinCls; onAnswer: (v: PersonValue) => void;
}) {
  const acts = actions.filter((a): a is DetailAction & { id: PersonValue } => PERSON.includes(a.id));
  if (acts.length === 0) return null;
  return (
    <div className={s.answer}>
      <div className={`${cls.acts} ${s.btns}`} role="group" aria-label="Answer">
        {acts.map((a) => (
          <button key={a.id} type="button" className={a.id !== "no" ? `${cls.b} ${cls.pri}` : cls.b} disabled={busy} onClick={() => onAnswer(a.id)}>
            {a.label}{keys && a.key ? <kbd className={cls.key}>{a.key}</kbd> : null}
          </button>
        ))}
      </div>
      {error && <span className={`${cls.err} ${s.err}`} role="alert">{error}</span>}
    </div>
  );
}

export function PinButtons({ item, readOnly, phone, cls, onAnswer }: { item: QueueItem; readOnly: boolean; phone: boolean; cls: PinCls; onAnswer: (v: PersonValue) => void }) {
  const { busy, error } = usePinAnswer(item.id);
  return <PinButtonsView actions={detailActions(item, readOnly)} busy={busy} error={error} keys={!phone} cls={cls} onAnswer={onAnswer} />;
}

// The pane's part for a pin ticket. `children`: the agent's text (the Queue's markdown). The
// buttons show only with `answer` (a paired device).
export function PinPreview({ item, phone, agentTitle, answer, children, buttons = true }: {
  item: QueueItem; phone: boolean; agentTitle?: string; children?: ReactNode;
  answer?: { readOnly: boolean; cls: PinCls; onAnswer: (v: PersonValue) => void };
  /** false: the pane shows the buttons in its own foot, as for any other ticket. */
  buttons?: boolean;
}) {
  const fetched = useAgentTitle(item.agentId, agentTitle !== undefined);
  const visible = useDocVisible();
  const [look, reload] = usePinLook(item.agentId, item.pin?.widget ?? "", visible);
  return (
    <div className={`${s.pin} ${phone ? s.phone : ""}`} data-pin-preview="">
      <h2 className={s.head}>{pinHead(agentTitle ?? fetched ?? shortId(item.agentId))}</h2>
      <PinFrame agentId={item.agentId} look={look} visible={visible} onChanged={reload} />
      {children && <div className={s.summary}>{children}</div>}
      {answer && buttons && <PinButtons item={item} readOnly={answer.readOnly} phone={phone} cls={answer.cls} onAnswer={answer.onAnswer} />}
    </div>
  );
}
