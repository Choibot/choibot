// src/components/server/Services.tsx — the Services part of the Server page (server/svc): one row
// per service with its state, and one per proposal that waits for the person. A press on a row
// opens it: its buttons and its last lines. The words of an agent (names, log lines) are text
// nodes: never markup, never a link.
"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SvcView } from "../../../server/svc/manager"; // type-only
import { cleanText } from "../../../server/svc/rules.mjs";
import { reasonLine } from "../../../server/svc/ticket";
import { createDesk, fetchServiceLogs, fetchServices, inOrder, NEEDS_UPDATE_LINE, SVC_POLL_MS, type Desk, type DeskState, type SvcAct, type SvcList } from "../../lib/svc";
import { fmtClock, fmtDay } from "../../lib/thread";
import { usePoll } from "../../lib/useServer";
import { useRemembered, viewMemory } from "../../lib/viewCache";
import { ChevronIcon } from "../SideIcons";
import { Block, cx as k, Dot, Empty, ErrorLine } from "../settings/kit";
import s from "./Services.module.css";

const TONE: Record<SvcView["state"], string> = { running: "ok", starting: "load", stopped: "off", failed: "err", "still-running": "warn" };
const toneOf = (v: SvcView): string => (v.unfinished ? "warn" : TONE[v.state]);

// "09:12" today, "30 Nov" on another day.
function when(iso: string | undefined, now: number): string {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return "";
  return new Date(t).toDateString() === new Date(now).toDateString() ? fmtClock(t) : fmtDay(t);
}

function stateWords(v: SvcView, open: boolean, now: number): string {
  // It runs, but maybe with the old files: "Running" would say too much.
  if (v.unfinished) return "Update not complete. Press Restart.";
  const since = when(v.since, now);
  switch (v.state) {
    case "running":
      return ["Running", since && `since ${since}`, v.restarts > 0 && `${v.restarts} ${v.restarts === 1 ? "restart" : "restarts"}`].filter(Boolean).join(" · ");
    case "starting": return "Starting";
    // No time of a Stop: its Start failed after the files were in place.
    case "stopped": return v.stoppedAt ? ["Stopped by you", when(v.stoppedAt, now)].filter(Boolean).join(" · ") : "Not started";
    case "failed": return open && v.failed ? `Failed: ${reasonLine(v.failed)}` : ["Failed", when(v.failed?.at, now)].filter(Boolean).join(" · ");
    case "still-running": return open ? "Still running: some processes did not end" : "Still running";
  }
}

const ACT_WORD: Record<SvcAct, string> = { restart: "Restart", stop: "Stop", "start-again": "Start again", remove: "Remove" };
// The main button of a state, then its quiet ones. Remove is on every service.
const ACTS: Record<SvcView["state"], SvcAct[]> = {
  running: ["restart", "stop"], starting: ["restart", "stop"], failed: ["start-again"], stopped: ["start-again"], "still-running": ["stop"],
};

type ViewProps = {
  list: SvcList; now: number;
  // The last lines of the open service (null: not read yet).
  lines: string[] | null;
  desk: Desk; state: DeskState;
  onOpenTicket: (id: string) => void;
};

const rowId = (name: string): string => `service-${name}`;

function Row({ name, words, tone, open, onPress }: { name: string; words: string; tone: string; open?: boolean; onPress: () => void }) {
  return (
    <button type="button" className={s.row} aria-expanded={open} onClick={onPress}>
      <Dot tone={tone} />
      <span className={s.words}><span className={s.name}>{name}</span><span className={s.state}>{words}</span></span>
      <span className={s.chev}>{open === undefined ? <ChevronIcon dir="right" /> : <ChevronIcon open={open} />}</span>
    </button>
  );
}

function OpenService({ v, list, lines, desk, state, onOpenTicket }: Omit<ViewProps, "now"> & { v: SvcView }) {
  const update = list.proposals.find((p) => p.name === v.name);
  const busy = state.busy !== null;
  const btn = (act: SvcAct, look: string) => (
    <button
      key={act} type="button" className={`${k.btn} ${look}`} data-busy={state.busy === act ? "" : undefined}
      disabled={busy || (act === "start-again" && list.needsUpdate)} onClick={() => desk.press(v.name, act)}
    >{ACT_WORD[act]}</button>
  );
  return (
    <div className={s.open}>
      {state.asking ? (
        <div className={s.acts}>
          <span className={s.ask}>Remove {v.name}? Its data stays in {v.dataDir}.</span>
          {btn("remove", k.danger)}
          <button type="button" className={`${k.btn} ${k.link}`} disabled={busy} onClick={() => desk.ask(false)}>Cancel</button>
        </div>
      ) : (
        <div className={s.acts}>
          {ACTS[v.state].map((act, i) => btn(act, i === 0 ? "" : k.link))}
          <button type="button" className={`${k.btn} ${k.link}`} disabled={busy} onClick={() => desk.ask(true)}>{ACT_WORD.remove}</button>
          {update && <button type="button" className={`${k.btn} ${k.link}`} onClick={() => onOpenTicket(update.ticketId)}>Update waits for you</button>}
        </div>
      )}
      <ErrorLine text={state.error?.name === v.name ? state.error.text : ""} />
      {lines && lines.length > 0 && (
        <div className={s.last}>
          <span className={k.label}>Last lines</span>
          <div className={s.tail}><pre>{lines.map(cleanText).join("\n")}</pre></div>
        </div>
      )}
    </div>
  );
}

export function ServicesView({ list, now, lines, desk, state, onOpenTicket }: ViewProps) {
  const fresh = list.proposals.filter((p) => !list.services.some((v) => v.name === p.name));
  return (
    <Block title="Services">
      <div className={s.part}>
        {list.needsUpdate && <div className={s.line}><Dot tone="warn" /><span>{NEEDS_UPDATE_LINE}</span></div>}
        {list.services.map((v) => {
          const open = state.open === v.name;
          return (
            <div key={v.name} id={rowId(v.name)}>
              <Row name={v.name} words={stateWords(v, open, now)} tone={toneOf(v)} open={open} onPress={() => desk.toggle(v.name)} />
              {open && <OpenService v={v} list={list} lines={lines} desk={desk} state={state} onOpenTicket={onOpenTicket} />}
            </div>
          );
        })}
        {fresh.map((p) => <Row key={p.id} name={p.name} words="Waiting for you" tone="turn" onPress={() => onOpenTicket(p.ticketId)} />)}
        {list.services.length + fresh.length === 0 && <Empty>No services yet. A service keeps running: when it ends, it starts again.</Empty>}
        {state.removed && <div className={s.line} role="status">Removed. Its data stays in {state.removed}.</div>}
      </div>
    </Block>
  );
}

const seen = viewMemory<SvcList | null>(1);

// `wanted`: the service a link asks for (#service=). It opens when the list has it; `onShown` says
// that the part looked, also when there is no such service.
export function Services({ onOpenTicket, wanted, onShown }: { onOpenTicket: (id: string) => void; wanted: string | null; onShown: () => void }) {
  const [list, setList] = useRemembered<SvcList | null>(seen, "services", null);
  const [looked, setLooked] = useState(false);
  const [logs, setLogs] = useState<{ name: string; lines: string[] } | null>(null);
  const [takeList] = useState(inOrder);
  const [takeLogs] = useState(inOrder);
  const refresh = useRef<() => Promise<void>>(async () => {});
  const [desk] = useState(() => createDesk(() => refresh.current()));
  const state = useSyncExternalStore(desk.subscribe, desk.view, desk.view);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const readList = useCallback(async () => {
    const got = await takeList(fetchServices());
    if (!live.current) return;
    if (got) setList(got);
    setLooked(true);
  }, [takeList, setList]);
  usePoll(true, SVC_POLL_MS, readList);

  // The lines of the open service only.
  const open = list?.services.some((v) => v.name === state.open) ? state.open : null;
  const readLogs = useCallback(async () => {
    const lines = open ? await takeLogs(fetchServiceLogs(open)) : null;
    if (open && lines && live.current) setLogs({ name: open, lines });
  }, [open, takeLogs]);
  usePoll(open !== null, SVC_POLL_MS, readLogs);
  useEffect(() => { refresh.current = async () => { await Promise.all([readList(), readLogs()]); }; }, [readList, readLogs]);

  useEffect(() => {
    if (!wanted) return;
    if (list?.services.some((v) => v.name === wanted)) {
      desk.show(wanted);
      document.getElementById(rowId(wanted))?.scrollIntoView({ block: "center" });
    } else if (!looked) return;
    onShown();
  }, [wanted, list, looked, desk, onShown]);

  if (!list) return null;
  return <ServicesView list={list} now={Date.now()} lines={logs && logs.name === open ? logs.lines : null} desk={desk} state={state} onOpenTicket={onOpenTicket} />;
}
