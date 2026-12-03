"use client";
// src/components/PageLine.tsx — the line under a page's title ("x · updated 12 s ago"): the page head
// (PageView) and each row of All pages. The text is lib/pages byLine's. The line draws again each second
// while it shows an age, so the age stays live; only this text draws again, not the page, its frame or
// the list.
import { byLine, updatedAgo, type PageView as Page } from "../lib/pages";
import { useNow } from "./parts/PartsView";

// `lastAt`: the time of the widget's last update (null: no update yet). `asked`: the frame asked the
// agent and waits for new data. `now`: fixed in tests.
export function PageLine({ page, lastAt, asked = false, now }: {
  page: Pick<Page, "agentTitle" | "agentGone" | "widget">; lastAt: number | null | undefined; asked?: boolean; now?: number;
}) {
  const ageShows = !!page.widget && !page.agentGone && !asked && typeof lastAt === "number" && Number.isFinite(lastAt);
  const at = useNow(now, ageShows);
  return <>{byLine(page, page.widget ? updatedAgo(lastAt, at) : null, asked)}</>;
}
