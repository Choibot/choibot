// src/components/server/SitesShared.tsx — the Server page's quiet line while a site is shared with
// a link (spec 4d): "1 site is shared." / "<n> sites are shared." and the way to Settings > Sites.
// The count is the health view's sitesShared (server/sites/sharing.ts sharedCount).
"use client";
import { sharedCountLine } from "../../lib/sites";
import { cx as k } from "../settings/kit";
import s from "./Server.module.css";

export function SitesShared({ count, onOpen }: { count: number | undefined; onOpen?: () => void }) {
  if (!count || count < 1) return null;
  return (
    <p className={s.shared}>
      <span>{sharedCountLine(count)}</span>
      {onOpen && <button type="button" className={`${k.btn} ${k.link}`} onClick={onOpen}>Settings &gt; Sites</button>}
    </p>
  );
}
