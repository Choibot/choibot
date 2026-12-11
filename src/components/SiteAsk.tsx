// src/components/SiteAsk.tsx — a site ticket in the Queue (spec item 4b): an agent offers a frozen
// copy of a folder of web files. The pane shows who offers it, the ask, the files in one line, the
// things to check before sharing, "Look at it" (SitePreview.tsx), then Keep · No (Replace · No for
// a new version of a kept site). A new version of a site that is shared now says so in the line of
// the things to check (the person's list of sites, read once with the buttons).
// Only the person answers, and only here in the console: no reply box, no suggestion, no answer
// from Telegram. The answer is not optimistic (lib/useQueueRun pin): a refusal (the copy or the
// site to replace gone) shows at the buttons and the ticket stays open.
//
// Every string here is plain text (React text nodes): the title and the body are the agent's.
"use client";
import { useEffect, useState } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { siteAskLine, siteChecksLine, siteFilesLine, siteHeadline, siteSharedReplaceLine, siteTopLinksLine } from "../../server/sites/summary";
import type { PersonValue } from "../lib/queueActions";
import { fetchSites, isSharedIn } from "../lib/sites";
import { PinButtons, shortId, useAgentTitle, type PinCls } from "./PinPreview";
import s from "./SiteAsk.module.css";
import { LookAtIt, OpenSiteTab } from "./SitePreview";

// The lines of the card, in order (pure: the tests read them). Null for a ticket with no site part.
// targetShared: the site that this new version replaces is shared now.
export function siteAskLines(item: Pick<QueueItem, "title" | "body" | "site">, agentTitle: string, targetShared = false): {
  head: string; ask: string; files: string; checks: string | null; topLinks: string | null;
} | null {
  const site = item.site;
  if (!site) return null;
  return {
    head: siteHeadline(agentTitle, site),
    ask: siteAskLine(item.title, item.body),
    files: siteFilesLine(site),
    checks: site.replaces && targetShared ? siteSharedReplaceLine(site) : siteChecksLine(site),
    topLinks: siteTopLinksLine(site),
  };
}

// Is the site that a new version replaces shared now? Read once, only for the person (`enabled`:
// the buttons show). False until the answer comes, and with no answer: the usual line shows.
function useTargetShared(target: string | undefined, enabled: boolean): boolean {
  const [shared, setShared] = useState(false);
  useEffect(() => {
    if (!target || !enabled) return;
    let live = true;
    void fetchSites().then((r) => { if (live) setShared(isSharedIn(r, target)); });
    return () => { live = false; };
  }, [target, enabled]);
  return shared;
}

// The pane's part for a site ticket. The buttons show only with `answer` (a paired device).
export function SiteAsk({ item, phone, agentTitle, answer, buttons = true }: {
  item: QueueItem; phone: boolean; agentTitle?: string;
  answer?: { readOnly: boolean; cls: PinCls; onAnswer: (v: PersonValue) => void };
  /** false: the pane shows Keep · No in its own foot, as for any other ticket. */
  buttons?: boolean;
}) {
  const fetched = useAgentTitle(item.agentId, agentTitle !== undefined);
  const name = agentTitle ?? fetched ?? shortId(item.agentId);
  const targetShared = useTargetShared(item.site?.replaces, answer !== undefined && !answer.readOnly);
  const lines = siteAskLines(item, name, targetShared);
  if (!lines) return null;
  // No repeat: a first version shows the ticket's own title and text (the head line above names
  // the agent). A new version keeps "New version of site …".
  const fresh = !item.site!.replaces;
  return (
    <div className={`${s.site} ${phone ? s.phone : ""}`} data-site-ask="">
      <h2 className={s.head}>{fresh ? item.title : lines.head}</h2>
      {(!fresh || item.body.trim()) && <p className={s.ask}>{fresh ? item.body : lines.ask}</p>}
      <p className={s.files}>{lines.files}</p>
      {lines.checks && <p className={s.check} data-site-check="">{lines.checks}</p>}
      {lines.topLinks && <p className={s.check} data-site-check="">{lines.topLinks}</p>}
      {answer && !answer.readOnly && (
        <div className={s.look}>
          <LookAtIt siteId={item.site!.id} facts={{ title: item.title, agentName: name, files: item.site!.files }} className={answer.cls.b} errClass={answer.cls.err} />
          <OpenSiteTab siteId={item.site!.id} className={`${answer.cls.b} ${s.newTab}`} errClass={answer.cls.err} />
        </div>
      )}
      {answer && buttons && <PinButtons item={item} readOnly={answer.readOnly} phone={phone} cls={answer.cls} onAnswer={answer.onAnswer} />}
    </div>
  );
}
