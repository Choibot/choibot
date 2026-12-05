// src/components/settings/AddDevice.tsx — "Add a device": the paired user presses the button, and
// the card shows the picture at once, with no tab. The new device scans it and comes into the list
// of this page. Settings > Devices and the phone step of the Set-up page both draw this part.
//
// A console behind an account site (the server gives the account address with the code): the card
// is a frame of the account site, which draws the picture and asks for the number and the passkey.
// The frame tells the card each of its steps (lib/phoneCard); it gets one feature, the passkey
// request, and no other. A console with no account site draws the picture itself, in the page
// (qrcode.react): the code goes to no other service.
//
// The server makes the code for a paired device only (server/chief/adddevice.ts). What the card
// does and when is in lib/phoneCard (the steps) and lib/phoneCardRun (the requests and timers);
// this file gives them the events of the page and draws each view.
//
// When this browser reached the console at an address of this computer only (localhost through a
// tunnel), a picture cannot work: the part asks for no code and says what the phone needs first.
"use client";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { QRCodeSVG } from "qrcode.react";
import { addedWords, loopbackHost, pairLink, PAIR_PAGE } from "../../lib/addDevice";
import { fetchBrain, revokeDevice, type Device } from "../../lib/brain";
import { markPhoneBack, usePhoneBack } from "../../lib/phoneBack";
import { acceptMessage, FRAME_HEIGHT, type CardState, type FrameMessage } from "../../lib/phoneCard";
import { phoneCardRun, type CardView } from "../../lib/phoneCardRun";
import { clockText } from "../../lib/queueInbox";
import { accessToday, fetchSetup } from "../../lib/setup";
import { useThemeNow } from "../../lib/theme";
import type { Theme } from "../../lib/theme-resolve";
import { DISPLAY_NAME } from "../../../server/brand";
import { ACCESS_READY, type StepStatus } from "../../../server/setup/steps";
import { CopyCode } from "../CopyCode";
import { StateLine } from "../StateLine";
import { cx as s, Dot, ErrorLine, Row } from "./kit";
import a from "./AddDevice.module.css";
import b from "./Brain.module.css";
import { computerWord, useEdition } from "../../lib/edition";

// How this console pairs one more device. null: not known yet, or pairing is off.
export type PairWay = "log" | "telegram" | null;

// Text with `commands` in backticks.
const words = (text: string): ReactNode => text.split("`").map((t, n) => (n % 2 ? <code key={n}>{t}</code> : t));

// One paired device: its name, when it was paired, and Revoke (a second press confirms). The
// label is untrusted: plain text only.
export function DeviceRow({ d, now, onChange, onError }: {
  d: Device; now: number; onChange: () => void | Promise<void>; onError?: (text: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const revoke = async () => {
    setBusy(true); onError?.("");
    const r = await revokeDevice(d.label);
    setBusy(false);
    if (r.ok) setAsking(false); else onError?.(r.error);
    await onChange();
  };
  return (
    <Row>
      <span className={s.rowName}>{d.label}</span>
      <span className={s.rowMeta}>
        paired {clockText(d.createdAt, now)}{d.lastUsedAt ? ` · last used ${clockText(d.lastUsedAt, now)}` : ""}
      </span>
      {asking ? (
        <span className={b.act}>
          <span className={b.ask}>Revoke?</span>
          <button type="button" className={`${s.btn} ${b.small}`} disabled={busy} onClick={() => void revoke()}>Yes</button>
          <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} onClick={() => setAsking(false)}>No</button>
        </span>
      ) : (
        <span className={b.act} data-idle>
          <button type="button" className={`${s.btn} ${s.quiet} ${b.small}`} disabled={busy} onClick={() => setAsking(true)}>Revoke</button>
        </span>
      )}
    </Row>
  );
}

// The frame of the account site. The attributes are the whole of what the frame may do: scripts
// and its own origin (its session), the passkey request, and nothing else (no form target, no new
// window, no change of this tab's address). `theme` sets the colour scheme of the element, so the
// frame's clear page shows the card through it; it is no part of the address.
export function PhoneFrame({ src, height, title, frameRef, theme }: {
  src: string; height: number; title: string; frameRef?: Ref<HTMLIFrameElement>; theme: Theme;
}) {
  return (
    <iframe ref={frameRef} src={src} title={title} sandbox="allow-scripts allow-same-origin" allow="publickey-credentials-get"
      referrerPolicy="no-referrer" style={{ border: 0, width: "100%", height, display: "block", colorScheme: theme }} />
  );
}

// A message of the page, for the card. It counts when the card has a frame on the page, when it
// comes from the account site of the code's answer, and when its source is the window of the
// frame that is on the page now (`frame`: that element). The rest is in lib/phoneCard.
export function frameMessage(c: CardState, e: { origin: string; source: unknown; data: unknown }, frame: { contentWindow: unknown } | null): FrameMessage | null {
  if (!c.frame || !c.account) return null;
  return acceptMessage(e, new URL(c.account).origin, frame?.contentWindow);
}

// The time left as a screen reader says it: "4:59 left".
export const leftWords = (ms: number): string => {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")} left`;
};

// The thin bar of the time left. The page shows no number; a screen reader gets the time in words.
function TimeBar({ until, ttlMs }: { until: number; ttlMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.min(ttlMs, Math.max(0, until - now));
  return (
    <div className={a.bar} role="progressbar" aria-label="Time left for this picture" aria-valuemin={0} aria-valuemax={Math.ceil(ttlMs / 1000)}
      aria-valuenow={Math.ceil(left / 1000)} aria-valuetext={leftWords(left)}>
      <i style={{ animationDuration: `${ttlMs}ms` }} />
    </div>
  );
}

// The picture of a console with no account site: the address of the pair page with the code, a
// thin bar for the time left, and the same code as text for a phone with no camera. `to`: the
// address that the phone opens. `until`: when the code ends. `privately`: that is the private
// address of the server, and this browser is at another one.
function OwnPicture({ code, until, ttlMs, to, privately }: { code: string; until: number; ttlMs: number; to: string; privately: boolean }) {
  const host = new URL(to).host;
  return (
    <>
      {/* One line: the private address takes the place of the lead line, with its link for this computer. */}
      {privately ? (
        <p className={a.lead}>
          Scan this with your phone&apos;s camera. It opens {computerWord()}&apos;s private address,{" "}
          <a href={pairLink(to, code)} target="_blank" rel="noopener noreferrer" data-add-open="">{host}</a>.
        </p>
      ) : (
        <p className={a.lead}>Scan this with your phone&apos;s camera.</p>
      )}
      <div className={a.qr}>
        <QRCodeSVG value={pairLink(to, code)} size={220} level="M" marginSize={0} bgColor="#ffffff" fgColor="#000000" title="Code picture for the new device" />
      </div>
      <TimeBar until={until} ttlMs={ttlMs} />
      <p className={a.text}>No camera? On your phone, open <b>{host}{PAIR_PAGE}</b> and type</p>
      <CopyCode code={code} />
    </>
  );
}

// The open card as markup, for each view of lib/phoneCardRun. `origin`: the address of this page.
// `place`: Settings closes the card from its own line; the set-up step has its own way out.
// `frameHeight`: the height that the frame of now said (lib/phoneCard acceptMessage), or none.
export function PhoneCardView({ v, what, place, theme, origin, frameRef, frameHeight, onShowNew, onClose }: {
  v: CardView; what: "device" | "phone"; place: "setup" | "settings"; theme: Theme; origin: string;
  frameRef?: Ref<HTMLIFrameElement>; frameHeight?: number | null; onShowNew: () => void; onClose: () => void;
}) {
  const c = v.s;
  if (!c.open) return null;
  const phone = what === "phone";
  // A code or a frame is on its way, or the tab is on its way to the account page.
  const waits = c.at === "wait" || (c.at === "b" && !v.back);
  const tall = frameHeight ?? (c.at === "digits" ? FRAME_HEIGHT.digits : c.at === "finish" ? FRAME_HEIGHT.finish : FRAME_HEIGHT.picture);
  const out = place === "settings"
    ? <button type="button" className={`${s.btn} ${s.quiet}`} onClick={onClose}>{c.at === "added" ? "Done" : "Cancel"}</button>
    : null;
  return (
    <div className={a.panel} data-flat="" data-box="" role="group" aria-label={phone ? "Add your phone" : "Add a device"}
      data-add={c.at === "added" ? "added" : c.at === "again" ? "again" : c.code ? "code" : "wait"} data-private={v.address && c.code ? "" : undefined}>
      {c.why === "wrong-number" && c.at === "picture" && (
        <p className={a.lead} role="status">The number was not right. Scan the new picture.</p>
      )}
      {/* The frame is on the page from its mount, with no place until it says "ready". */}
      {c.frame && v.src && (
        <div className={a.frame} data-shown={c.at === "wait" ? undefined : ""}>
          <PhoneFrame key={c.key} frameRef={frameRef} src={v.src} height={tall} title="Add your phone" theme={theme} />
        </div>
      )}
      {waits && <StateLine wait text="Getting the picture…" />}
      {c.at === "picture" && c.account === null && c.code !== null && (
        <OwnPicture key={c.key} code={c.code} until={v.until} ttlMs={v.ttlMs} to={v.address ?? origin} privately={v.address !== null} />
      )}
      {c.at === "b" && v.back && <StateLine wait text="Looking for your phone…" acts={[{ label: "Show a new picture", onClick: onShowNew }]} />}
      {c.at === "again" && (v.error ? <ErrorLine text={v.error} /> : <p className={a.lead} role="status">The picture stopped.</p>)}
      {c.at === "added" && (
        <>
          <p className={a.done} role="status"><Dot tone="ok" />{phone ? "Your phone is added." : addedWords(v.device?.label ?? "")}</p>
          <p className={a.muted}>Remove it any time in Settings.</p>
        </>
      )}
      {c.at === "again" ? (
        <div className={a.acts}>
          <button type="button" className={`${s.btn} ${s.primary}`} onClick={onShowNew}>Show a new picture</button>
          {out}
        </div>
      ) : out && <div className={a.acts}>{out}</div>}
    </div>
  );
}

export function AddDevice({ auth, what = "device", place, auto = false, onAdded, onOpen }: {
  // Given by a place that knows it (Settings). Not given: the part asks the console itself.
  auth?: PairWay;
  // The words: the phone step of the Set-up page says "phone".
  what?: "device" | "phone";
  // Where the card is. The account page sends the person back to this place.
  place: "setup" | "settings";
  // Start at once: the press that opened this part was the user's "add" (the card of the done screen).
  auto?: boolean;
  onAdded?: () => void | Promise<void>;
  // The place hears when the card opens and when it closes: the card then says the one line of
  // the place (the set-up step drops its own line).
  onOpen?: (open: boolean) => void;
}) {
  const [asked, setAsked] = useState<PairWay>(null);
  useEffect(() => {
    if (auth !== undefined) return;
    let live = true;
    void fetchBrain().then((v) => { if (live && v.state === "on") setAsked(v.brain.userAuth); });
    return () => { live = false; };
  }, [auth]);
  const way = auth === undefined ? asked : auth;
  const localEdition = useEdition() !== "server";

  const theme = useThemeNow();
  // What the card reads when it needs it: a theme change is no new frame.
  const now = useRef({ theme, onAdded, onOpen });
  now.current = { theme, onAdded, onOpen };
  // This address works on this computer only. `step`: the state of the step that gives the
  // console a private address (null: the list gave no answer).
  const [local, setLocal] = useState<{ step: StepStatus | null } | null>(null);
  const access = useRef<StepStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [seen, setSeen] = useState<CardView | null>(null);
  const [run] = useState(() => phoneCardRun({
    place, theme: () => now.current.theme, onView: setSeen,
    onAdded: () => void now.current.onAdded?.(),
    onNoAddress: () => setLocal({ step: access.current }),
  }));
  const v = seen ?? run.view();
  const frame = useRef<HTMLIFrameElement>(null);
  // The height that the frame with this key said in its last message (none: the step's height).
  const [told, setTold] = useState<{ key: number; h: number } | null>(null);

  // The events of the page, while this part is on it. The part goes away (the row closed, another
  // section): the card closes, so no timer stays and an open code ends.
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    const onSight = () => run.send({ kind: document.hidden ? "hidden" : "visible" });
    const onMessage = (e: MessageEvent) => {
      const s = run.view().s;
      const m = frameMessage(s, e, frame.current);
      if (!m) return;
      setTold(m.height === undefined ? null : { key: s.key, h: m.height });
      run.send({ kind: "message", ...m });
      // The frame can then put the cursor in its first box.
      if (m.step === "opened") frame.current?.focus();
    };
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) run.returned(); };
    onSight();
    document.addEventListener("visibilitychange", onSight);
    window.addEventListener("message", onMessage);
    window.addEventListener("pageshow", onShow);
    return () => {
      here.current = false;
      document.removeEventListener("visibilitychange", onSight);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("pageshow", onShow);
      run.close();
    };
  }, [run]);

  // The person came back from the account page to this place (lib/phoneBack): the card opens with
  // no new code and looks for the phone. This card takes the mark.
  const back = usePhoneBack();
  useEffect(() => {
    if (back !== place) return;
    run.back();
    markPhoneBack(null);
  }, [back, place, run]);

  const start = async () => {
    setLocal(null);
    // This address works on this computer only (the SSH tunnel). A new device needs the private
    // address of the server. When the server has one, the code is for that address: the new
    // device pairs there, and so can this browser. When it has none, the part says what to do.
    const tunnel = loopbackHost(window.location.hostname);
    if (tunnel) {
      setBusy(true);
      const step = await fetchSetup().then((r) => r.steps.find((x) => x.id === "access") ?? null, () => null);
      if (!here.current) return;
      setBusy(false);
      access.current = step;
      if (!(step?.state === "done" && step.text === ACCESS_READY)) { setLocal({ step }); return; }
    }
    run.open({ needAddress: tunnel });
  };

  // `auto`: the start, when the part knows that this console pairs from the server. A second
  // start of an open card asks for nothing.
  useEffect(() => {
    if (auto && way === "log") void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, way]);

  // The card is on the page. A part that goes away says "closed".
  const shown = way === "log" && v.s.open;
  useEffect(() => {
    now.current.onOpen?.(shown);
    return () => { if (shown) now.current.onOpen?.(false); };
  }, [shown]);

  const noun = what === "phone" ? "phone" : "device";
  if (way === "telegram") {
    return <p className={a.text}>This console pairs devices through Telegram. Send <code>/pair</code> and a name for the {noun} in the Master topic. Then open the link on the {noun}.</p>;
  }
  if (way !== "log") return null;

  const button = (label: string) => (
    <button type="button" className={s.btn} disabled={busy} onClick={() => void start()}>{label}</button>
  );

  if (shown) {
    return (
      <PhoneCardView v={v} what={what} place={place} theme={theme} origin={window.location.origin} frameRef={frame}
        frameHeight={told !== null && told.key === v.s.key ? told.h : null}
        onShowNew={() => run.send({ kind: "showNew" })} onClose={() => run.close()} />
    );
  }

  if (local) {
    const theNew = what === "phone" ? "Your phone" : "A new device";
    // The step is also done with the SSH tunnel only (a device is paired): then the server
    // has no private address yet, and a new device cannot come in.
    const ready = local.step?.state === "done" && local.step.text === ACCESS_READY;
    const tunnel = local.step?.state === "done" && !ready;
    // A local edition: the console opens in a browser on the computer itself. No private address,
    // no tunnel, no Tailscale: one line.
    if (localEdition) {
      return (
        <div className={a.panel} data-flat="" data-box="" role="group" aria-label="Add a device" data-add="local">
          <h4 className={a.title}>{theNew} cannot open this address</h4>
          <p className={a.text}>Only a browser on {computerWord()} can open the console.</p>
          <div className={a.acts}>
            <button type="button" className={`${s.btn} ${s.quiet}`} onClick={() => setLocal(null)}>Close</button>
          </div>
        </div>
      );
    }
    return (
      <div className={a.panel} data-flat="" data-box="" role="group" aria-label="Add a device" data-add="local">
        <h4 className={a.title}>{theNew} cannot open this address</h4>
        <p className={a.text}>
          This browser opens {DISPLAY_NAME} at <b>{window.location.host}</b>. That address works on this computer only.{" "}
          {theNew} needs the private address of {computerWord()} first.{tunnel ? "" : ` That is the step “Open ${DISPLAY_NAME} from your devices”.`}
        </p>
        {local.step && (
          <div className={a.step} data-box="">
            <Dot tone={ready ? "ok" : "off"} />
            <span>
              <span className={a.stepName}>{local.step.title}</span>
              <span className={a.stepText}>{tunnel ? `This computer uses the SSH tunnel. ${computerWord({ start: true })} has no private address yet.` : `${ready ? "Done" : "Not done"} · ${local.step.text}`}</span>
            </span>
          </div>
        )}
        <p className={a.text}>
          {ready
            ? "The console could not read its private address now. Press Check again."
            : words(accessToday())}
        </p>
        <div className={a.acts}>
          {button("Check again")}
          <button type="button" className={`${s.btn} ${s.quiet}`} onClick={() => setLocal(null)}>Close</button>
        </div>
      </div>
    );
  }

  return <div className={a.wrap}>{button(busy ? "One moment…" : what === "phone" ? "Add your phone" : "Add a device")}</div>;
}
