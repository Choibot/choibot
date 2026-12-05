// src/components/settings/SitesSettings.tsx — Settings, "Sites": the sites that the person kept
// from a site ticket (server/sites/api.ts). A site is a frozen copy of an agent's folder: no agent
// can change, replace or remove it. Each row shows the title, the facts, "Private", "Look at it"
// (SitePreview.tsx) and Remove (two presses). The list, the preview and Remove need a paired device
// (the server's USER gate).
//
// Sharing with a link (spec 4d): the switch row at the top (Turn on gets the tunnel program; it
// shows only with strong protection), "Share" on each kept row while sharing is on (a dialog: the
// end date and one "I checked" box per warning of the site's check), and a shared row with its
// end date, its link, Copy, Stop sharing. Under the list while a site is shared: the test-link
// line (one time, for every shared row) and "Stop all sharing". Sharing that did not start at the
// console start (the old tunnel did not stop): the row says so, Off, and no Turn on or Share.
//
// The own domain (spec item 5), under the switch row: "Your own domain" with four steps (the token
// of the person's Cloudflare tunnel, Connect, the address to send a name to, the name for links),
// then "Names for one site" (a kept site at the top of a name). Steps 3 and 4 and the names show
// only with a saved token. With sharing off or not ready the block has its title and line only. A
// site at a name shows "Public at https://<name>" on its row. The token is in the field only until
// the press that sends it: it never shows again and is never logged.
"use client";
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ADDRESS_STEP, addSiteName, canShare, checkedLine, checkName, CONNECTED, connectTunnel, DELETE_IN_CLOUDFLARE, disconnectTunnel,
  type DomainName, type DomainView, fetchSites, fetchSiteWarnings, GETTING_PROGRAM, HOW_STEPS, LINKS_NAME, linksNameOf, NAME_UNTILS, type NameUntil,
  namesOfSite, nameUntilText, nameUrl, OWN_DOMAIN_TEXT, OWN_DOMAIN_TITLE, ownMode, PUBLIC_AT, removeName, removeSite, removeWords, saveLinksName,
  SEARCH_ENGINES, SEE_SERVER_PAGE, setSharing, SHARE_TEXT, shareSite, shareUntilChoices, type ShareUntil, SHARED_LINKS_STOP,
  sharedUntilText, SHARING_NEEDS, SHARING_TEXT, SITE_NAMES_TITLE, siteNamesOf, siteRowFacts, sitesStatus,
  STOP_ALL_SHARING, stopAllSharing, stopSharing, TEST_LINK_TEXT, TEST_LINKS_STOP, testLinksLive, TOKEN_SAVED, TOKEN_STEP, tunnelAgain,
  UNTIL_WORDS, type SharingView, type SiteRow, type SitesRead, type SiteWarning,
} from "../../lib/sites";
import type { ActionResult } from "../../lib/settings";
import { useRemembered, viewMemory } from "../../lib/viewCache";
import { LookAtIt } from "../SitePreview";
import d from "../AgentSidebar.module.css";
import { Block, cx as s, Empty, ErrorLine, Field, Form, Row, StatusLine, type SectionProps } from "./kit";

// The second press of Remove must come in this time.
const ASK_MS = 4000;
// "Copied" shows this long.
const COPIED_MS = 2000;

// The list seen last (lib/viewCache): the page opens on it and reads again. (The render test puts
// a list in it.)
export const sitesSeen = viewMemory<SitesRead>(1);

export const SITES_TEXT = "Sites that your agents made. A site is a frozen copy: an agent cannot change it.";
export const SITES_EMPTY = "When you keep a site from the Queue, it shows here.";

// The switch's work: none, turning on or off, or the refusal of a Turn on.
export type SwitchPhase = { t: "idle" } | { t: "working"; on: boolean } | { t: "error"; error: string; cause?: string };

export function SitesSettings({ openServer }: SectionProps) {
  const [read, setRead] = useRemembered(sitesSeen, "sites", null);
  const load = useCallback(async () => {
    const next = await fetchSites();
    // A failed read keeps the list seen before.
    setRead((prev) => (next && "error" in next && prev && "rows" in prev ? prev : next));
  }, [setRead]);
  useEffect(() => { void load(); }, [load]);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const run = async (f: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true); setErr("");
    const r = await f();
    setBusy(false);
    if (!r.ok) setErr(r.error);
    await load();
  };

  const [phase, setPhase] = useState<SwitchPhase>({ t: "idle" });
  const turn = async (on: boolean) => {
    setPhase({ t: "working", on }); setErr("");
    const r = await setSharing(on);
    if (r.ok) setPhase({ t: "idle" });
    else if (on) setPhase({ t: "error", error: r.error, ...(r.cause ? { cause: r.cause } : {}) });
    else { setPhase({ t: "idle" }); setErr(r.error); }
    await load();
  };

  const [sharing, setSharingSite] = useState<{ id: string; title: string } | null>(null);

  const rows = read && "rows" in read ? read.rows : null;
  const sw = read && "rows" in read ? read.sharing : undefined;
  const domain = read && "rows" in read ? read.domain : undefined;
  const canShareNow = !!sw && sw.on && sw.ready && !sw.error;
  const linkShared = !!rows?.some((r) => r.share);
  const anyShared = linkShared || siteNamesOf(domain).length > 0;
  const own = ownMode(domain);
  // A site at a name: its share (if any) stops, then each of its names.
  const stopSite = async (r: SiteRow, names: DomainName[]): Promise<ActionResult> => {
    if (r.share) {
      const a = await stopSharing(r.id);
      if (!a.ok) return a;
    }
    for (const { host } of names) {
      const b = await removeName(host);
      if (!b.ok) return b;
    }
    return { ok: true };
  };
  return (
    <div className={s.sites}>
      <StatusLine status={sitesStatus(read)} />
      <p className={s.sitesText}>{SITES_TEXT}</p>
      {rows && sw && (
        <Block>
          <SharingRowView sharing={sw} phase={phase} onTurn={(on) => void turn(on)} openServer={openServer} />
        </Block>
      )}
      {rows && sw && domain && (
        <OwnDomain domain={domain} active={canShareNow} testLive={testLinksLive(rows, domain)} anyShared={linkShared} reload={load} />
      )}
      {rows && domain && canShareNow && domain.token && (
        <SiteNames rows={rows} reload={load} />
      )}
      {rows && (
        <Block>
          {rows.length === 0 && <Empty>{SITES_EMPTY}</Empty>}
          {rows.map((r) => {
            const names = namesOfSite(domain, r.id);
            const shared = !!r.share || names.length > 0;
            return (
              <Row key={r.id} className={`${s.rowTall} ${s.siteRow}`}>
                <div className={s.stack}>
                  <div className={s.siteHead}>
                    <span className={s.siteTitle}>{r.title}</span>
                    {r.share ? <span className={s.tag}>{sharedUntilText(r.share.until)}</span> : !shared && <span className={s.tag}>Private</span>}
                  </div>
                  {r.share && <SharedLink link={r.share.link} title={r.title} onError={setErr} />}
                  {names.map((n) => (
                    <span key={n.host} className={s.publicLine}>
                      {PUBLIC_AT}{" "}
                      <a className={s.shareLink} href={nameUrl(n.host)} title={nameUrl(n.host)} target="_blank" rel="noreferrer noopener">{nameUrl(n.host)}</a>
                      <span className={s.publicUntil}>· {nameUntilText(n.until)}</span>
                    </span>
                  ))}
                  {!shared && <span className={s.siteFacts}>{siteRowFacts(r)}</span>}
                </div>
                <span className={s.siteActs}>
                  <LookAtIt siteId={r.id} facts={{ title: r.title, agentName: r.agentName.trim() || r.agentId, files: r.files }}
                    className={`${s.btn} ${s.quiet}`} label={`Look at ${r.title}`} onError={setErr} />
                  {shared ? (
                    <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} aria-label={`Stop sharing ${r.title}`}
                      onClick={() => void run(() => stopSite(r, names))}>Stop sharing</button>
                  ) : canShareNow && r.state === "kept" && (
                    <button type="button" className={`${s.btn} ${s.quiet}`} disabled={busy} aria-label={`Share ${r.title}`}
                      onClick={() => { setErr(""); setSharingSite({ id: r.id, title: r.title }); }}>Share</button>
                  )}
                  <RemoveButton title={r.title} disabled={busy} onRemove={() => void run(() => removeSite(r.id))} />
                </span>
              </Row>
            );
          })}
        </Block>
      )}
      {anyShared && (
        <div className={s.sitesFoot}>
          {/* A link on the name for links does not change at a restart. */}
          {!own && <span className={s.shareSub}>{TEST_LINK_TEXT}</span>}
          <button type="button" className={`${s.btn} ${s.danger}`} disabled={busy} onClick={() => void run(stopAllSharing)}>{STOP_ALL_SHARING}</button>
        </div>
      )}
      <ErrorLine text={err} />
      <ShareDialog site={sharing} choices={shareUntilChoices(domain)} onClose={() => setSharingSite(null)}
        onShared={() => { setSharingSite(null); void load(); }} />
    </div>
  );
}

// The switch row: "Sharing", Off or On, and its button; the line under it. Sharing that did not
// start at the console start: its two lines, Off, and only Turn off (while on). Without strong
// protection: the line to the Server page and no button. (Pure: the tests render it.)
export function SharingRowView({ sharing, phase, onTurn, openServer }: {
  sharing: SharingView; phase: SwitchPhase; onTurn: (on: boolean) => void; openServer?: () => void;
}) {
  const working = phase.t === "working";
  let button: ReactNode = null;
  let sub: ReactNode = <span className={s.shareSub}>{SHARING_TEXT}</span>;
  if (sharing.error) {
    sub = (
      <>
        <span className={s.shareErr} role="alert">{sharing.error}</span>
        {sharing.cause && <span className={s.shareSub}>{sharing.cause}</span>}
      </>
    );
    if (sharing.on) button = <button type="button" className={`${s.btn} ${s.quiet}`} disabled={working} onClick={() => onTurn(false)}>Turn off</button>;
  } else if (!sharing.ready) {
    sub = (
      <span className={s.shareSub}>
        {SHARING_NEEDS}{" "}
        {openServer ? <button type="button" className={`${s.btn} ${s.link}`} onClick={openServer}>{SEE_SERVER_PAGE}</button> : SEE_SERVER_PAGE}
      </span>
    );
  } else if (phase.t === "error") {
    sub = (
      <>
        <span className={s.shareErr} role="alert">{phase.error}</span>
        {phase.cause && <span className={s.shareSub}>{phase.cause}</span>}
      </>
    );
    button = <button type="button" className={s.btn} onClick={() => onTurn(true)}>Try again</button>;
  } else if (working && phase.on) {
    button = <button type="button" className={s.btn} disabled>{GETTING_PROGRAM}</button>;
  } else {
    button = (
      <button type="button" className={`${s.btn} ${sharing.on ? s.quiet : ""}`} disabled={working} onClick={() => onTurn(!sharing.on)}>
        {sharing.on ? "Turn off" : "Turn on"}
      </button>
    );
  }
  return (
    <Row className={`${s.rowTall} ${s.siteRow}`}>
      <div className={s.stack}>
        <div className={s.siteHead}>
          <span className={s.siteTitle}>Sharing</span>
          <span className={s.tag}>{sharing.on && sharing.ready && !sharing.error ? "On" : "Off"}</span>
        </div>
        {sub}
      </div>
      {button && <span className={s.siteActs}>{button}</span>}
    </Row>
  );
}

// Copy: "Copied" for 2 s. A refusal of the clipboard gives `failed`.
function CopyButton({ text, label, failed, onError }: { text: string; label: string; failed: string; onError: (text: string) => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      onError(failed);
    }
  };
  return (
    <button type="button" className={`${s.btn} ${s.quiet}`} aria-label={label} onClick={() => void copy()}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

// The link of a shared site and Copy.
function SharedLink({ link, title, onError }: { link: string | null; title: string; onError: (text: string) => void }) {
  return link ? (
    <span className={s.shareLinkLine}>
      <a className={s.shareLink} href={link} title={link} target="_blank" rel="noreferrer noopener">{link}</a>
      <CopyButton text={link} label={`Copy the link of ${title}`} failed="Copy did not work. Select the link and copy it." onError={onError} />
    </span>
  ) : (
    <span className={s.shareSub}>The link is not ready. Look again in a minute.</span>
  );
}

// The share dialog's body. `warnings` null: not read yet (Share stays off). (Pure: the tests render it.)
// `choices`: the ends (30 days only in the own mode: lib/sites shareUntilChoices).
export function ShareDialogView({ title, warnings, checked, until, choices = ["24h", "7d"], onUntil, onCheck, busy, error, onShare, onCancel }: {
  title: string; warnings: SiteWarning[] | null; checked: boolean[]; until: ShareUntil; choices?: ShareUntil[]; onUntil: (u: ShareUntil) => void;
  onCheck: (i: number, on: boolean) => void; busy: boolean; error: string; onShare: () => void; onCancel: () => void;
}) {
  const ready = warnings !== null && canShare(checked.length === warnings.length ? checked : null);
  return (
    <>
      <div className={d.dialogHead}>
        <h2 id="share-site-title" className={d.dialogTitle}>Share &quot;{title}&quot;</h2>
      </div>
      <div className={s.shareBody}>
        <p className={s.shareLine}>{SHARE_TEXT}</p>
        <div className={s.shareUntil} role="radiogroup" aria-label="Until">
          <span className={s.label}>Until</span>
          {choices.map((u) => (
            <label key={u} className={s.shareChoice}>
              <input type="radio" name="share-until" value={u} checked={until === u} onChange={() => onUntil(u)} />
              {UNTIL_WORDS[u]}
            </label>
          ))}
        </div>
        {warnings && warnings.length > 0 && (
          <div className={s.shareChecks}>
            {warnings.map((w, i) => (
              <label key={`${w.kind} ${w.file}`} className={s.shareCheck}>
                <input type="checkbox" checked={checked[i] === true} onChange={(e) => onCheck(i, e.currentTarget.checked)} />
                <span>{checkedLine(w)}</span>
              </label>
            ))}
          </div>
        )}
        <ErrorLine text={error} />
        <div className={s.shareActs}>
          <button type="button" className={`${s.btn} ${s.primary}`} disabled={!ready || busy} onClick={onShare}>Share</button>
          <button type="button" className={s.btn} onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </>
  );
}

// The dialog over the page (the console's dialog look). It reads the site's warnings on each open.
// Escape, Cancel and a press on the backdrop close it.
function ShareDialog({ site, choices, onClose, onShared }: {
  site: { id: string; title: string } | null; choices: ShareUntil[]; onClose: () => void; onShared: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const downOnBackdrop = useRef(false);
  const [warnings, setWarnings] = useState<SiteWarning[] | null>(null);
  const [checked, setChecked] = useState<boolean[]>([]);
  const [until, setUntil] = useState<ShareUntil>("24h");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (site && !el.open) el.showModal();
    else if (!site && el.open) el.close();
  }, [site]);

  useEffect(() => {
    setWarnings(null); setChecked([]); setUntil("24h"); setError(""); setBusy(false);
    if (!site) return;
    let live = true;
    void fetchSiteWarnings(site.id).then((r) => {
      if (!live) return;
      if (r.ok) { setWarnings(r.warnings); setChecked(r.warnings.map(() => false)); } else setError(r.error);
    });
    return () => { live = false; };
  }, [site]);

  const share = async () => {
    if (!site || warnings === null) return;
    setBusy(true); setError("");
    const r = await shareSite(site.id, until, warnings.length > 0 && canShare(checked));
    setBusy(false);
    if (r.ok) onShared(); else setError(r.error);
  };

  return (
    <dialog
      ref={ref}
      className={d.dialog}
      aria-labelledby="share-site-title"
      onClose={onClose}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (downOnBackdrop.current && e.target === e.currentTarget) onClose(); downOnBackdrop.current = false; }}
    >
      {site && (
        <ShareDialogView title={site.title} warnings={warnings} checked={checked} until={until} choices={choices} onUntil={setUntil}
          onCheck={(i, on) => setChecked((c) => c.map((v, j) => (j === i ? on : v)))} busy={busy} error={error}
          onShare={() => void share()} onCancel={onClose} />
      )}
    </dialog>
  );
}

// The confirm pattern: an act in two presses, no dialog. The first press asks (the button says
// "Yes, …"), the second acts. A press elsewhere, a move of the focus or 4 s puts it back. `ref`:
// the button (a press on it is not "elsewhere").
function useAsk(): { asking: boolean; setAsking: (on: boolean) => void; ref: RefObject<HTMLButtonElement | null> } {
  const [asking, setAsking] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), ASK_MS);
    const away = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setAsking(false); };
    document.addEventListener("pointerdown", away, true);
    return () => { clearTimeout(t); document.removeEventListener("pointerdown", away, true); };
  }, [asking]);
  return { asking, setAsking, ref };
}

// Remove in two presses (useAsk): "Yes, remove", then the remove.
function RemoveButton({ title, disabled, onRemove }: { title: string; disabled: boolean; onRemove: () => void }) {
  const { asking, setAsking, ref } = useAsk();
  const words = removeWords(title, asking);
  return (
    <button ref={ref} type="button" className={`${s.btn} ${asking ? s.danger : s.quiet}`} disabled={disabled}
      aria-label={words.label} onBlur={() => setAsking(false)}
      onClick={() => { if (asking) { setAsking(false); onRemove(); } else setAsking(true); }}>
      {words.text}
    </button>
  );
}

// ---------------------------------------------------------------- the own domain (spec item 5)

// One numbered step of "Your own domain": the number, the step's first line (`head`), the lines
// under it, and the buttons at the right (`endActs`: at the level of the last line).
function Step({ n, head, children, acts, endActs }: { n?: number; head: ReactNode; children?: ReactNode; acts?: ReactNode; endActs?: boolean }) {
  return (
    <Row className={s.ownRow}>
      {n !== undefined && <span className={s.ownNum} aria-hidden>{n}</span>}
      <div className={s.ownBody}>
        <div className={s.ownHead}>{head}</div>
        {children}
      </div>
      {acts && <span className={endActs ? `${s.ownActs} ${s.ownActsEnd}` : s.ownActs}>{acts}</span>}
    </Row>
  );
}

// "Your own domain": the title, the line, then the steps. `active`: sharing is on and ready (else
// no step and no button: the switch row above says why). (Its rows keep their own state.)
function OwnDomain({ domain, active, testLive, anyShared, reload }: {
  domain: DomainView; active: boolean; testLive: boolean; anyShared: boolean; reload: () => Promise<void>;
}) {
  return (
    <OwnDomainFrame>
      {active ? (
        <div className={s.list} data-flat="" data-box="">
          <HowStep />
          <TokenStep domain={domain} testLive={testLive} reload={reload} />
          {domain.token && (
            <>
              <AddressStep address={domain.address} />
              <LinksNameStep host={linksNameOf(domain)} anyShared={anyShared} reload={reload} />
            </>
          )}
        </div>
      ) : (
        domain.token && (
          <div className={s.list} data-flat="" data-box="">
            <Step head={<span className={s.ownLine}>{TOKEN_SAVED}</span>} />
          </div>
        )
      )}
    </OwnDomainFrame>
  );
}

// The block's title and line (a Block with a line between its title and its list).
function OwnDomainFrame({ children }: { children: ReactNode }) {
  return (
    <section className={`${s.block} ${s.ownBlock}`}>
      <div className={s.blockHead}><h3 className={s.blockTitle}>{OWN_DOMAIN_TITLE}</h3></div>
      <p className={s.ownText}>{OWN_DOMAIN_TEXT}</p>
      {children}
    </section>
  );
}

// Step 1 and "How": the steps in Cloudflare's dashboard. (`open`: the render test opens it.)
export function HowStep({ open: first = false }: { open?: boolean }) {
  const [open, setOpen] = useState(first);
  return (
    <Step n={1} head={<span className={s.ownLine}>{TOKEN_STEP}</span>}
      acts={<button type="button" className={`${s.btn} ${s.quiet}`} aria-expanded={open} onClick={() => setOpen((o) => !o)}>How</button>}>
      {open && <ul className={s.ownSteps}>{HOW_STEPS.map((t) => <li key={t}>{t}</li>)}</ul>}
    </Step>
  );
}

// Step 3: the listener's address in full (the Service URL in Cloudflare) and Copy.
function AddressStep({ address }: { address: string }) {
  const [err, setErr] = useState("");
  return (
    <Step n={3} head={<span className={s.ownLine}>{ADDRESS_STEP}</span>} endActs
      acts={<CopyButton text={address} label="Copy the address" failed="Copy did not work. Select the address and copy it." onError={setErr} />}>
      <code className={s.ownAddress}>{address}</code>
      {err && <span className={s.shareErr} role="alert">{err}</span>}
    </Step>
  );
}

// Step 2's work: none, a send, or the answer's refusal.
type StepPhase = { busy: boolean; error: string };

// Step 2 (pure: the tests render each state). No token (or Replace): the field and Connect; with
// test links live the first press asks ("Your test links stop."). A token: "Token saved.", the
// tunnel's state, Connect again (not connected), Replace, Disconnect (two presses, with "Delete the
// tunnel in Cloudflare too.").
export function TokenStepView({ domain, testLive, token, onToken, replacing, onReplace, askConnect, askDisconnect, phase,
  onConnect, onAgain, onDisconnect, connectRef, disconnectRef }: {
  domain: Pick<DomainView, "token" | "tunnel" | "error">; testLive: boolean; token: string; onToken: (t: string) => void;
  replacing: boolean; onReplace: (on: boolean) => void; askConnect: boolean; askDisconnect: boolean; phase: StepPhase;
  onConnect: () => void; onAgain: () => void; onDisconnect: () => void;
  connectRef?: RefObject<HTMLButtonElement | null>; disconnectRef?: RefObject<HTMLButtonElement | null>;
}) {
  const error = phase.error && <span className={s.shareErr} role="alert">{phase.error}</span>;
  if (!domain.token || replacing) {
    const ask = askConnect && testLive && !replacing;
    return (
      <Step n={2}
        head={(
          <label className={s.ownField}>
            <span className={s.ownLabel}>Token</span>
            <input className={`${s.input} ${s.monoInput}`} type="password" name="tunnel-token" autoComplete="new-password" spellCheck={false}
              value={token} disabled={phase.busy} onChange={(e) => onToken(e.currentTarget.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onConnect(); } }} />
          </label>
        )}
        acts={(
          <>
            {replacing && <button type="button" className={`${s.btn} ${s.quiet}`} disabled={phase.busy} onClick={() => onReplace(false)}>Cancel</button>}
            <button ref={connectRef} type="button" className={`${s.btn} ${ask ? s.danger : s.primary}`} disabled={phase.busy || !token.trim()}
              aria-label={ask ? "Confirm connect" : undefined} onClick={onConnect}>
              {phase.busy ? "Connecting…" : ask ? "Yes, connect" : "Connect"}
            </button>
          </>
        )}>
        {ask && <span className={s.shareSub}>{TEST_LINKS_STOP}</span>}
        {error}
      </Step>
    );
  }
  const state = domain.tunnel === "connected" ? <span className={s.shareSub}>{CONNECTED}</span>
    : domain.error ? <span className={s.shareErr} role="alert">{domain.error}</span>
      : <span className={s.shareSub}>Not connected.</span>;
  return (
    <Step n={2} head={<span className={s.ownLine}>{TOKEN_SAVED}</span>}
      acts={(
        <>
          {domain.tunnel !== "connected" && (
            <button type="button" className={s.btn} disabled={phase.busy} onClick={onAgain}>{phase.busy ? "Connecting…" : "Connect again"}</button>
          )}
          <button type="button" className={`${s.btn} ${s.quiet}`} disabled={phase.busy} onClick={() => onReplace(true)}>Replace</button>
          <button ref={disconnectRef} type="button" className={`${s.btn} ${askDisconnect ? s.danger : s.quiet}`} disabled={phase.busy}
            aria-label={askDisconnect ? "Confirm disconnect" : undefined} onClick={onDisconnect}>
            {askDisconnect ? "Yes, disconnect" : "Disconnect"}
          </button>
        </>
      )}>
      {askDisconnect ? <span className={s.shareSub}>{DELETE_IN_CLOUDFLARE}</span> : !phase.error && state}
      {error}
    </Step>
  );
}

function TokenStep({ domain, testLive, reload }: { domain: DomainView; testLive: boolean; reload: () => Promise<void> }) {
  const [token, setToken] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [phase, setPhase] = useState<StepPhase>({ busy: false, error: "" });
  const connect = useAsk();
  const disconnect = useAsk();
  const send = async (f: () => Promise<ActionResult>, after?: () => void) => {
    setPhase({ busy: true, error: "" });
    const r = await f();
    setPhase({ busy: false, error: r.ok ? "" : r.error });
    if (r.ok) after?.();
    await reload();
  };
  const onConnect = () => {
    if (!token.trim() || phase.busy) return;
    if (testLive && !replacing && !domain.token && !connect.asking) { connect.setAsking(true); return; }
    connect.setAsking(false);
    // The token leaves the field before the send: it never shows again.
    const t = token;
    setToken("");
    const wasReplacing = replacing && domain.token;
    void send(() => connectTunnel(t, wasReplacing), () => setReplacing(false));
  };
  const onDisconnect = () => {
    if (!disconnect.asking) { disconnect.setAsking(true); return; }
    disconnect.setAsking(false);
    void send(disconnectTunnel, () => setReplacing(false));
  };
  return (
    <TokenStepView domain={domain} testLive={testLive} token={token} onToken={setToken} replacing={replacing && domain.token}
      onReplace={(on) => { setReplacing(on); setToken(""); setPhase({ busy: false, error: "" }); }}
      askConnect={connect.asking} askDisconnect={disconnect.asking} phase={phase} onConnect={onConnect}
      onAgain={() => void send(tunnelAgain)} onDisconnect={onDisconnect} connectRef={connect.ref} disconnectRef={disconnect.ref} />
  );
}

// Step 4 (pure: the tests render each state). No name: the field and Save. A name: the name, Check
// (its line under it) and Remove (two presses; "Your shared links stop." while a site is shared).
export function LinksNameStepView({ host, anyShared, value, onValue, asking, line, phase, onSave, onCheck, onRemove, removeRef }: {
  host: string | null; anyShared: boolean; value: string; onValue: (v: string) => void; asking: boolean; line: string; phase: StepPhase;
  onSave: () => void; onCheck: () => void; onRemove: () => void; removeRef?: RefObject<HTMLButtonElement | null>;
}) {
  const error = phase.error && <span className={s.shareErr} role="alert">{phase.error}</span>;
  if (!host) {
    return (
      <Step n={4}
        head={(
          <label className={s.ownField}>
            <span className={s.ownLabel}>{LINKS_NAME}</span>
            <input className={s.input} type="text" name="links-name" placeholder="sites.example.com" autoComplete="off" spellCheck={false}
              autoCapitalize="none" value={value} disabled={phase.busy} onChange={(e) => onValue(e.currentTarget.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onSave(); } }} />
          </label>
        )}
        acts={<button type="button" className={s.btn} disabled={phase.busy || !value.trim()} onClick={onSave}>Save</button>}>
        {error}
      </Step>
    );
  }
  return (
    <Step n={4}
      head={<><span className={s.ownLabel}>{LINKS_NAME}</span><span className={s.ownName}>{host}</span></>}
      acts={(
        <>
          <button type="button" className={`${s.btn} ${s.quiet}`} disabled={phase.busy} onClick={onCheck}>{phase.busy ? "Checking…" : "Check"}</button>
          <button ref={removeRef} type="button" className={`${s.btn} ${asking ? s.danger : s.quiet}`} disabled={phase.busy}
            aria-label={asking ? `Confirm remove ${host}` : `Remove ${host}`} onClick={onRemove}>
            {asking ? "Yes, remove" : "Remove"}
          </button>
        </>
      )}>
      {asking && anyShared ? <span className={s.shareSub}>{SHARED_LINKS_STOP}</span> : line && !phase.error && <span className={s.shareSub}>{line}</span>}
      {error}
    </Step>
  );
}

function LinksNameStep({ host, anyShared, reload }: { host: string | null; anyShared: boolean; reload: () => Promise<void> }) {
  const [value, setValue] = useState("");
  const [line, setLine] = useState("");
  const [phase, setPhase] = useState<StepPhase>({ busy: false, error: "" });
  const remove = useAsk();
  useEffect(() => { setLine(""); }, [host]);
  const save = async () => {
    if (!value.trim() || phase.busy) return;
    setPhase({ busy: true, error: "" });
    const r = await saveLinksName(value);
    setPhase({ busy: false, error: r.ok ? "" : r.error });
    if (r.ok) setValue("");
    await reload();
  };
  const check = async () => {
    if (!host) return;
    setPhase({ busy: true, error: "" }); setLine("");
    const r = await checkName(host);
    setPhase({ busy: false, error: r.ok ? "" : r.error });
    if (r.ok) setLine(r.line);
  };
  const onRemove = async () => {
    if (!host) return;
    if (!remove.asking) { remove.setAsking(true); return; }
    remove.setAsking(false);
    setPhase({ busy: true, error: "" });
    const r = await removeName(host);
    setPhase({ busy: false, error: r.ok ? "" : r.error });
    await reload();
  };
  return (
    <LinksNameStepView host={host} anyShared={anyShared} value={value} onValue={setValue} asking={remove.asking} line={line} phase={phase}
      onSave={() => void save()} onCheck={() => void check()} onRemove={() => void onRemove()} removeRef={remove.ref} />
  );
}

// "Names for one site": only the form to add one (the name, a kept site, Until, Add, the
// search-engine box, and one "I checked" box per warning of the chosen site). Each name shows on its
// site's row ("Public at …"), with that row's Stop sharing.
function SiteNames({ rows, reload }: { rows: SiteRow[]; reload: () => Promise<void> }) {
  const kept = rows.filter((r) => r.state === "kept");
  if (kept.length === 0) return null;
  return (
    <section className={`${s.block} ${s.ownBlock}`}>
      <div className={s.blockHead}><h3 className={s.blockTitle}>{SITE_NAMES_TITLE}</h3></div>
      <div className={s.list} data-flat="" data-box="">
        <NameForm kept={kept} reload={reload} />
      </div>
    </section>
  );
}

// The add form's values (pure view: the tests render it).
export type NameFormValues = { host: string; site: string; until: NameUntil; index: boolean };

export function NameFormView({ kept, v, onChange, warnings, checked, onCheck, busy, error, onAdd }: {
  kept: Pick<SiteRow, "id" | "title">[]; v: NameFormValues; onChange: (p: Partial<NameFormValues>) => void;
  warnings: SiteWarning[] | null; checked: boolean[]; onCheck: (i: number, on: boolean) => void; busy: boolean; error: string; onAdd: () => void;
}) {
  const ready = !!v.host.trim() && warnings !== null && canShare(checked.length === warnings.length ? checked : null);
  return (
    <Form label="Add a name for one site" onSubmit={() => { if (ready && !busy) onAdd(); }}>
      <div className={s.nameForm}>
        <Field label="Name">
          <input className={s.input} type="text" name="site-name" placeholder="www.example.com" autoComplete="off" spellCheck={false}
            autoCapitalize="none" value={v.host} disabled={busy} onChange={(e) => onChange({ host: e.currentTarget.value })} />
        </Field>
        <Field label="Site">
          <select className={s.input} value={v.site} disabled={busy} onChange={(e) => onChange({ site: e.currentTarget.value })}>
            {kept.map((r) => <option key={r.id} value={r.id}>{r.title || r.id}</option>)}
          </select>
        </Field>
        <Field label="Until">
          <select className={s.input} value={v.until} disabled={busy} onChange={(e) => onChange({ until: e.currentTarget.value as NameUntil })}>
            {NAME_UNTILS.map((u) => <option key={u} value={u}>{UNTIL_WORDS[u]}</option>)}
          </select>
        </Field>
        <button type="submit" className={`${s.btn} ${s.primary} ${s.nameAdd}`} disabled={!ready || busy}>Add</button>
        {/* In the grid: on a phone, Add comes after the check boxes. */}
        <div className={`${s.shareChecks} ${s.nameChecks}`}>
          <label className={s.shareCheck}>
            <input type="checkbox" checked={v.index} disabled={busy} onChange={(e) => onChange({ index: e.currentTarget.checked })} />
            <span>{SEARCH_ENGINES}</span>
          </label>
          {warnings?.map((w, i) => (
            <label key={`${w.kind} ${w.file}`} className={s.shareCheck}>
              <input type="checkbox" checked={checked[i] === true} disabled={busy} onChange={(e) => onCheck(i, e.currentTarget.checked)} />
              <span>{checkedLine(w)}</span>
            </label>
          ))}
        </div>
      </div>
      {error && <p className={s.formErr} role="alert">{error}</p>}
    </Form>
  );
}

function NameForm({ kept, reload }: { kept: SiteRow[]; reload: () => Promise<void> }) {
  const [v, setV] = useState<NameFormValues>({ host: "", site: kept[0]!.id, until: "stop", index: false });
  const [warnings, setWarnings] = useState<SiteWarning[] | null>(null);
  const [checked, setChecked] = useState<boolean[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The chosen site left the list: the first kept site.
  const site = kept.some((r) => r.id === v.site) ? v.site : kept[0]!.id;
  useEffect(() => {
    setWarnings(null); setChecked([]);
    let live = true;
    void fetchSiteWarnings(site).then((r) => {
      if (!live) return;
      if (r.ok) { setWarnings(r.warnings); setChecked(r.warnings.map(() => false)); } else setError(r.error);
    });
    return () => { live = false; };
  }, [site]);
  const add = async () => {
    if (warnings === null) return;
    setBusy(true); setError("");
    const r = await addSiteName({ host: v.host, site, until: v.until, index: v.index, checked: warnings.length > 0 && canShare(checked) });
    setBusy(false);
    if (r.ok) { setV((o) => ({ ...o, host: "", index: false })); setChecked((c) => c.map(() => false)); } else setError(r.error);
    await reload();
  };
  return (
    <NameFormView kept={kept} v={{ ...v, site }} onChange={(p) => { setError(""); setV((o) => ({ ...o, ...p })); }} warnings={warnings}
      checked={checked} onCheck={(i, on) => setChecked((c) => c.map((x, j) => (j === i ? on : x)))} busy={busy} error={error}
      onAdd={() => void add()} />
  );
}
