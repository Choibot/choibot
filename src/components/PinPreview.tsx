// src/components/PinPreview.tsx — a pin ticket in the Queue (pinned pages): an agent asks the user
// to keep one of its widgets as a page in the sidebar. The pane shows the ask, the live widget at
// the size of a page, the agent's text, and two buttons: Pin · No. Only the user answers, and only
// here in the console: no reply box, no suggestion, no answer from Telegram. The answer is not
// optimistic (lib/useQueueRun pin): a refusal (a full list, the agent or the widget gone) shows at
// the buttons and the ticket stays open.
"use client";
import { useEffect, useState, type ReactNode } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { fetchAgent } from "../lib/agents";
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
const shortId = (id: string): string => (id.startsWith("agent-") ? id.slice(6) : id).slice(0, 8);

// The agent's name (its label), read one time. Null until it is known.
function useAgentTitle(agentId: string, skip: boolean): string | null {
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
// gone; any other failure keeps the last look (the first one shows the error).
function usePinLook(agentId: string, widgetId: string, visible: boolean): [PinLook, () => void] {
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

// The live widget in the frame of a page (WidgetFrame size="large": sandbox="allow-scripts", PAGE_POLICY),
// 360 px high on a desktop, 60% of the screen on a phone.
export function PinFrame({ agentId, look, visible, onChanged }: { agentId: string; look: PinLook; visible: boolean; onChanged: () => void }) {
  return (
    <div className={s.frame} data-pin-frame="">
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

// Pin · No (lib/queueDetail detailActions), and the text of a refusal at them.
export function PinButtonsView({ actions, busy, error, keys, cls, onAnswer }: {
  actions: DetailAction[]; busy: boolean; error: string | null; keys: boolean; cls: PinCls; onAnswer: (v: "pin" | "no") => void;
}) {
  const acts = actions.filter((a): a is DetailAction & { id: "pin" | "no" } => a.id === "pin" || a.id === "no");
  if (acts.length === 0) return null;
  return (
    <div className={s.answer}>
      <div className={`${cls.acts} ${s.btns}`} role="group" aria-label="Answer">
        {acts.map((a) => (
          <button key={a.id} type="button" className={a.id === "pin" ? `${cls.b} ${cls.pri}` : cls.b} disabled={busy} onClick={() => onAnswer(a.id)}>
            {a.label}{keys && a.key ? <kbd className={cls.key}>{a.key}</kbd> : null}
          </button>
        ))}
      </div>
      {error && <span className={`${cls.err} ${s.err}`} role="alert">{error}</span>}
    </div>
  );
}

function PinButtons({ item, readOnly, phone, cls, onAnswer }: { item: QueueItem; readOnly: boolean; phone: boolean; cls: PinCls; onAnswer: (v: "pin" | "no") => void }) {
  const { busy, error } = usePinAnswer(item.id);
  return <PinButtonsView actions={detailActions(item, readOnly)} busy={busy} error={error} keys={!phone} cls={cls} onAnswer={onAnswer} />;
}

// The pane's part for a pin ticket. `children`: the agent's text (the Queue's markdown). The
// buttons show only with `answer` (a paired device).
export function PinPreview({ item, phone, agentTitle, answer, children }: {
  item: QueueItem; phone: boolean; agentTitle?: string; children?: ReactNode;
  answer?: { readOnly: boolean; cls: PinCls; onAnswer: (v: "pin" | "no") => void };
}) {
  const fetched = useAgentTitle(item.agentId, agentTitle !== undefined);
  const visible = useDocVisible();
  const [look, reload] = usePinLook(item.agentId, item.pin?.widget ?? "", visible);
  return (
    <div className={`${s.pin} ${phone ? s.phone : ""}`} data-pin-preview="">
      <h2 className={s.head}>{pinHead(agentTitle ?? fetched ?? shortId(item.agentId))}</h2>
      <PinFrame agentId={item.agentId} look={look} visible={visible} onChanged={reload} />
      {children && <div className={s.summary}>{children}</div>}
      {answer && <PinButtons item={item} readOnly={answer.readOnly} phone={phone} cls={answer.cls} onAnswer={answer.onAnswer} />}
    </div>
  );
}
