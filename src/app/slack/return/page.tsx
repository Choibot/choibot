// src/app/slack/return/page.tsx — the return from Slack's page (Settings › Add-ons › Slack). Slack
// sends the browser here with a code and the start's state (or an error), straight or through
// choibot.com/slack/return. The page takes them out of the address at once, sends them in a POST
// body (server/slack/routes.ts finish), and opens Settings › Slack. The code is in no log line.
// With no state, nothing is sent: the page opens Settings › Slack, and the start stays.
"use client";
import { useEffect, useRef, useState } from "react";
import { BrandMark } from "../../../components/BrandMark";
import { finishSlack } from "../../../lib/settings";
import s from "../../first-run/page.module.css";

const BACK = "/#settings=slack";

export default function SlackReturnPage() {
  const [error, setError] = useState("");
  // React runs an effect two times in development: the code is sent one time.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const q = new URLSearchParams(window.location.search);
    window.history.replaceState(null, "", window.location.pathname);
    const pick = (k: string) => q.get(k) ?? undefined;
    const body = { code: pick("code"), state: pick("state"), error: pick("error") };
    if (!body.state || (!body.code && !body.error)) { window.location.replace(BACK); return; }
    void finishSlack(body).then((r) => {
      if (r.ok) window.location.replace(BACK);
      else setError(r.error);
    });
  }, []);
  return (
    <main className={s.screen}>
      <div className={s.card}>
        <div className={s.head}>
          <BrandMark size={36} />
          <h1 className={s.title}>Slack</h1>
        </div>
        <div className={s.form}>
          {error ? (
            <>
              <p className={s.err} role="alert">{error}</p>
              <a className={s.btn} href={BACK}>Back to Settings</a>
            </>
          ) : <p className={s.done} role="status">Connecting Slack…</p>}
        </div>
      </div>
    </main>
  );
}
