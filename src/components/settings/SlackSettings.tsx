// src/components/settings/SlackSettings.tsx — Settings › Add-ons › Slack. Two ways to connect:
// ChoiBot's Slack app (the one button, when this console has its Client ID) and the person's own
// Slack app (a manifest made for this console, then its Client ID). After the link: a switch,
// where new to-dos go, the workspace and Disconnect. The view holds no token and no code.
"use client";
import { useCallback, useEffect, useState } from "react";
import {
  cancelSlack, disconnectSlack, fetchSlack, finishSlack, removeSlackApp, saveSlackApp, slackStatusLine, startSlack, switchSlack,
  type Read, type SlackView,
} from "../../lib/settings";
import { useRemembered, viewMemory } from "../../lib/viewCache";
import { DiamondIcon } from "../SideIcons";
import { Block, cx as s, Empty, ErrorLine, Row, StatusLine, type SectionProps } from "./kit";
import { CLIENT_ID_RE, NOT_CLIENT_ID, ownManifest, ownReturn, splitCopied } from "../../../server/slack/manifest";

const seen = viewMemory<Read<SlackView>>(1);
const NEW_APP = "https://api.slack.com/apps?new_app=1";
const COPIED_MS = 2000;

const LINE_OFF = "ChoiBot can read and change your Slack to-dos only.";
const LINE_ON = "Add a message to To-dos in Slack. You confirm each task in the Queue.";
// While a start waits: Slack shows no return when an admin of the workspace must approve the app.
const LINE_WAIT = "Finish in Slack. If an admin must approve ChoiBot, press Connect Slack after the approval.";

// The browser goes to Slack's page. A start that fails stays on this page with its line.
async function goToSlack(copy: boolean, fail: (e: string) => void): Promise<void> {
  const r = await startSlack(copy);
  if (!r.ok) { fail(r.error); return; }
  window.location.assign(r.value.url);
}

// The copy step: Slack showed the code on choibot.com; the person pastes it here.
function CodeForm({ busy, onCode }: { busy: boolean; onCode: (code: string) => void }) {
  const [code, setCode] = useState("");
  return (
    <form className={s.slackCode} aria-label="Code from Slack" onSubmit={(e) => { e.preventDefault(); if (code.trim()) onCode(code.trim()); }}>
      <label className={s.ownField}>
        <span className={s.ownLabel}>Code from Slack</span>
        <input className={`${s.input} ${s.monoInput}`} value={code} onChange={(e) => setCode(e.target.value)}
          autoComplete="off" spellCheck={false} maxLength={320} />
      </label>
      <button type="submit" className={`${s.btn} ${s.primary}`} disabled={busy || !code.trim()}>{busy ? "Connecting…" : "Connect"}</button>
    </form>
  );
}

// The own app: the manifest for this console, a copy button, the Client ID and Connect.
function OwnAppForm({ busy, builtIn, onConnect, onBack }: {
  busy: boolean; builtIn: boolean; onConnect: (clientId: string) => void; onBack: () => void;
}) {
  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => { setOrigin(window.location.origin); }, []);
  const ret = origin ? ownReturn(origin) : null;
  const manifest = ret ? ownManifest(ret.redirectUri) : "";
  const [id, setId] = useState("");
  const [bad, setBad] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(manifest); setCopied(true); } catch { /* the text stays on the page to select */ }
  };
  // A value that is not a Client ID (a secret, a token) is not sent and not kept: the field empties.
  const submit = () => {
    const v = id.trim();
    if (!CLIENT_ID_RE.test(v)) { setBad(true); setId(""); return; }
    setBad(false);
    onConnect(v);
  };
  return (
    <>
      <p className={s.slackLine}>
        Make an app at <a href={NEW_APP} target="_blank" rel="noreferrer">api.slack.com/apps</a> with “From a manifest” and this text.
      </p>
      {ret ? (
        <div className={s.slackManifest}>
          <pre className={s.mono}>{manifest}</pre>
          <button type="button" className={`${s.btn} ${s.slackCopy}`} onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</button>
        </div>
      ) : origin && <ErrorLine text="Slack cannot return to this address. Open the console at its https address." />}
      <form className={s.slackCode} aria-label="Your own Slack app" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label className={s.ownField}>
          <span className={s.ownLabel}>Client ID</span>
          <input className={`${s.input} ${s.monoInput}`} value={id} onChange={(e) => { setId(e.target.value); setBad(false); }}
            autoComplete="off" spellCheck={false} inputMode="decimal" maxLength={60} />
        </label>
        <button type="submit" className={`${s.btn} ${s.primary}`} disabled={busy || !ret || !id.trim()}>{busy ? "Connecting…" : "Connect"}</button>
      </form>
      {bad && <ErrorLine text={NOT_CLIENT_ID} />}
      {builtIn && <p className={s.slackLine}><button type="button" className={`${s.btn} ${s.link}`} onClick={onBack}>Use ChoiBot’s Slack app</button></p>}
    </>
  );
}

export function SlackSettings(_: SectionProps) {
  const [read, setRead] = useRemembered(seen, "slack", null);
  const load = useCallback(async () => {
    try {
      setRead({ rows: [await fetchSlack()] });
    } catch {
      setRead((p) => (p && "rows" in p ? p : { error: "the console did not answer" }));
    }
  }, [setRead]);
  useEffect(() => { void load(); }, [load]);
  // The age of the last read changes with time: a new read each minute while the page is open.
  useEffect(() => {
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, [load]);
  const v = read && "rows" in read ? read.rows[0] : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ownOpen, setOwnOpen] = useState(false);

  // One action at a time; its answer (a view) replaces the page's view, or its line shows.
  const act = async (f: () => Promise<{ ok: true; value?: unknown } | { ok: false; error: string }>) => {
    if (busy) return;
    setBusy(true); setError("");
    const r = await f();
    setBusy(false);
    if (!r.ok) setError(r.error);
    await load();
  };
  const connect = (copy = false) => {
    if (busy) return;
    setBusy(true); setError("");
    void goToSlack(copy, (e) => { setBusy(false); setError(e); void load(); });
  };
  const connectOwn = (clientId: string) => {
    if (busy) return;
    setBusy(true); setError("");
    void (async () => {
      const saved = await saveSlackApp(clientId);
      if (!saved.ok) { setBusy(false); setError(saved.error); return; }
      await goToSlack(false, (e) => { setBusy(false); setError(e); void load(); });
    })();
  };
  const finish = (text: string) => void act(async () => finishSlack(splitCopied(text)));
  // A Disconnect that Slack did not end: its line stays on the page (the step in Slack's app settings).
  const disconnect = () => void act(async () => {
    const r = await disconnectSlack();
    return r.ok && r.value.notice ? { ok: false as const, error: r.value.notice } : r;
  });

  const status = slackStatusLine(read);
  if (!v) return <><StatusLine status={status} />{read !== null && <Empty>Cannot read it.</Empty>}</>;
  if (!v.chief) return <><StatusLine status={status} /><Empty>Slack needs the chief of staff.</Empty></>;

  const waiting = v.waiting;
  const codeStep = waiting?.kind === "copy";
  // In the code step the row of the account is empty (no workspace, no Connect Slack): it is not shown.
  const accountRow = !codeStep || v.linked;

  if (v.linked && !v.problem?.lost) {
    const sw = (
      <button type="button" role="switch" aria-checked={v.on} aria-label="New Slack to-dos" className={s.switch}
        disabled={busy} onClick={() => void act(() => switchSlack(!v.on))} />
    );
    return (
      <>
        <StatusLine status={status} right={sw} />
        <Block>
          <Row>
            <span className={s.rowName}>New to-dos go to</span>
            <span className={s.slackTo}><DiamondIcon />Fleet master</span>
          </Row>
          <Row>
            <span className={s.rowName}>Slack account</span>
            <span className={`${s.rowMeta} ${s.slackMeta}`}>{v.workspace ?? ""}</span>
            <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={disconnect}>Disconnect</button>
          </Row>
        </Block>
        <ErrorLine text={error} />
        <p className={s.slackLine}>{LINE_ON}</p>
      </>
    );
  }

  // Not linked, or the link is lost (Slack took it back): the ways to connect.
  const own = !!v.ownApp || !v.builtIn || ownOpen;
  if (own && !v.ownApp && !codeStep) {
    return (
      <>
        <StatusLine status={status} />
        <OwnAppForm busy={busy} builtIn={v.builtIn} onConnect={connectOwn} onBack={() => { setOwnOpen(false); setError(""); }} />
        <ErrorLine text={error} />
      </>
    );
  }
  return (
    <>
      <StatusLine status={status} />
      {(v.ownApp || accountRow) && <Block>
        {v.ownApp && (
          <Row>
            <span className={s.rowName}>Your Slack app</span>
            <span className={`${s.rowMeta} ${s.mono}`}>{v.ownApp}</span>
            {!v.linked && <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy}
              onClick={() => void act(removeSlackApp)}>Remove</button>}
          </Row>
        )}
        {accountRow && (
          <Row>
            <span className={s.rowName}>Slack account</span>
            <span className={`${s.rowMeta} ${s.slackMeta}`}>{v.workspace ?? ""}</span>
            {v.linked && <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} onClick={disconnect}>Disconnect</button>}
            {!codeStep && <button type="button" className={`${s.btn} ${s.primary}`} disabled={busy} onClick={() => connect()}>Connect Slack</button>}
          </Row>
        )}
      </Block>}
      {codeStep && <CodeForm busy={busy} onCode={finish} />}
      <ErrorLine text={error} />
      <p className={s.slackLine}>{waiting?.kind === "local" ? LINE_WAIT : LINE_OFF}</p>
      {codeStep && !busy && (
        <p className={s.slackLine}><button type="button" className={`${s.btn} ${s.link}`} onClick={() => void act(cancelSlack)}>Cancel and go back</button></p>
      )}
      {waiting?.kind === "local" && !busy && (
        <p className={s.slackLine}><button type="button" className={`${s.btn} ${s.link}`} onClick={() => connect(true)}>Slack did not come back? Connect with a code</button></p>
      )}
      {!v.ownApp && v.builtIn && !waiting && (
        <p className={s.slackLine}><button type="button" className={`${s.btn} ${s.link}`} onClick={() => { setOwnOpen(true); setError(""); }}>Use your own Slack app</button></p>
      )}
    </>
  );
}
