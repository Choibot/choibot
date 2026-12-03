// src/components/ServicePanel.tsx — the block of a service ticket (server/svc/ticket.ts) in the
// Queue view's detail pane. "start": what an agent asks to run, with Start (or Update) and Not now;
// the rest is in a closed fold. "failed": the reason, and the way to the service on the Server
// page. Every word of an agent is a text node: never markup, never a link.
"use client";
import { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { size } from "../../server/health/words";
import { cleanText } from "../../server/svc/rules.mjs";
import { commandLine, TICKET_LIST_MAX, type ServiceTicketInfo } from "../../server/svc/ticket";
import { pairSentence } from "../lib/chief";
import { serviceHash } from "../lib/hashRoute";
import { createPress, fetchServices, isDown, NEEDS_UPDATE_LINE, notNow, startProposal, type PressResult, type PressState } from "../lib/svc";
import { cx as k, Dot, ErrorLine } from "./settings/kit";
import { ChevronIcon } from "./SideIcons";
import s from "./ServicePanel.module.css";

type Props = { item: QueueItem; readOnly: boolean; userAuth: "telegram" | "log" | null };
type ViewProps = Props & {
  // The helper of the server is too old to start this.
  needsUpdate: boolean;
  // An update of a service that does not run now: the press also starts it.
  down: boolean;
  state: PressState; go: (act: string, run: () => Promise<PressResult>) => Promise<void>;
};

const isOpen = (i: QueueItem): boolean => i.status === "open" || i.status === "snoozed";

// The line under the command. The counts are there only when they say something: their names are in
// the fold.
function factsLine(t: ServiceTicketInfo): string {
  const settings = t.settings?.length ?? 0;
  const keys = t.keyFiles?.length ?? 0;
  return [
    `${t.memoryMb} MB`,
    settings > 0 && `${settings} ${settings === 1 ? "setting" : "settings"}`,
    keys > 0 && `${keys}${keys >= TICKET_LIST_MAX ? "+" : ""} ${keys === 1 ? "file looks" : "files look"} like a key`,
    "it and your agents can read each other's files and keys",
  ].filter(Boolean).join(" · ");
}

function Details({ t }: { t: ServiceTicketInfo }) {
  const keys = t.keyFiles ?? [];
  const settings = t.settings ?? [];
  return (
    <details className={`${k.howto} ${s.fold}`}>
      <summary className={k.howtoHead}><span className={k.howtoCaret}><ChevronIcon size={12} /></span>Details</summary>
      <div className={s.body}>
        {t.about && <pre className={`${s.code} ${s.wrap}`}>{cleanText(t.about)}</pre>}
        {t.files && <p>{t.files.count} {t.files.count === 1 ? "file" : "files"}, {size(t.files.bytes)}</p>}
        {t.files && t.files.list.length > 0 && <pre className={s.code}>{t.files.list.map(cleanText).join("\n")}</pre>}
        {t.files && t.files.count > t.files.list.length && <p>and {t.files.count - t.files.list.length} more</p>}
        {keys.length > 0 && <p>Looks like a key: {keys.map(cleanText).join(", ")}</p>}
        {settings.length > 0 && <p>Settings, not secret</p>}
        {settings.length > 0 && <pre className={s.code}>{settings.map(([key, value]) => cleanText(`${key}=${value}`)).join("\n")}</pre>}
        <p>Internet: yes, like your agents</p>
        <p>Start fixes the files. The program can still read and run what it downloads or writes.</p>
        {t.basic && <p>On basic protection your agents can also start programs on their own.</p>}
      </div>
    </details>
  );
}

export function ServicePanelView({ item, readOnly, userAuth, needsUpdate, down, state, go }: ViewProps) {
  const t = item.service;
  if (!t) return null;
  const open = isOpen(item);
  if (t.what === "failed") {
    const href = serviceHash(t.name);
    return (
      <div className={s.box}>
        <div className={s.failed}>
          <Dot tone={open ? "err" : "off"} />
          <span className={s.reason}>{cleanText(t.reason ?? "")}</span>
          {open && href && <a href={href}>Open the service</a>}
        </div>
      </div>
    );
  }
  const live = open && !readOnly;
  const start = !t.update ? "Start" : down ? "Update and start" : "Update";
  const id = t.proposalId ?? "";
  const busy = state.busy !== null;
  return (
    <div className={s.box}>
      <pre className={`${s.code} ${s.wrap} ${s.command}`}>
        {(t.argv ?? []).map((a, i) => <Fragment key={i}>{i > 0 && " "}<span>{commandLine([cleanText(a)])}</span></Fragment>)}
      </pre>
      <p>{factsLine(t)}</p>
      {live && (
        <div className={s.acts}>
          <button
            type="button" className={`${k.btn} ${k.primary}`} data-busy={state.busy === "start" ? "" : undefined} disabled={busy || needsUpdate}
            onClick={() => go("start", () => startProposal(id, t.sha256 ?? ""))}
          >{start}</button>
          <button
            type="button" className={`${k.btn} ${k.link}`} data-busy={state.busy === "not-now" ? "" : undefined} disabled={busy}
            onClick={() => go("not-now", () => notNow(id))}
          >Not now</button>
        </div>
      )}
      {live && needsUpdate && <p>{NEEDS_UPDATE_LINE}</p>}
      {open && readOnly && <p>{pairSentence(userAuth, start)}</p>}
      <ErrorLine text={live ? state.error ?? "" : ""} />
      <Details t={t} />
    </div>
  );
}

export function ServicePanel({ item, readOnly, userAuth }: Props) {
  const [press] = useState(createPress);
  const state = useSyncExternalStore(press.subscribe, press.view, press.view);
  const [needsUpdate, setNeedsUpdate] = useState(false);
  const [down, setDown] = useState(false);
  const name = item.service?.name;
  const asks = item.service?.what === "start" && isOpen(item);
  useEffect(() => {
    if (!asks) return;
    let here = true;
    void fetchServices().then((l) => {
      if (!here || !l) return;
      setNeedsUpdate(l.needsUpdate);
      setDown(isDown(l, name));
    });
    return () => { here = false; };
  }, [asks, name]);
  return <ServicePanelView item={item} readOnly={readOnly} userAuth={userAuth} needsUpdate={needsUpdate} down={down} state={state} go={press.go} />;
}
