// src/components/setup/SetupList.tsx — the Set-up checklist: every step of server/setup/steps.ts
// with its state (done, your turn, waits for a step before it, optional), its one line of why,
// and in the open step the form or the button that completes it. One step is open at a time.
//
// The page works with no model: each state is the answer of a machine check on the server (GET
// /api/setup/steps), and each action is a part the console has today (a form of Settings, the
// New agent dialog, the Queue). A step whose own form is not built yet says in one plain line
// what to do today: there is no dead button.
"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { DEFAULT_ACCOUNT, fetchAccountsState, PERSISTENT_LOGIN, type AccountInfo } from "../../lib/accounts";
import {
  CLAUDE_UNCHECKED, LEAD_NEEDS_CLAUDE, PERSISTENT_FIX_COMMAND, PERSISTENT_NOT_READY_TEXTS, SIGNIN_UNCHECKED,
} from "../../../server/setup/steps";
import { fetchTelegram, type TelegramView } from "../../lib/settings";
import { usePhoneBack } from "../../lib/phoneBack";
import { doneMarks, rowHead } from "../../lib/mission";
import { accessToday, firstTurn, progress, setupRows, stateWord, type SetupRow } from "../../lib/setup";
import type { SetupView } from "../../lib/useSetup";
import { CheckIcon, ChevronIcon, RefreshIcon } from "../SideIcons";
import { AddDevice } from "../settings/AddDevice";
import { ClaudeLogin } from "../settings/ClaudeLogin";
import { cx as k, Dot } from "../settings/kit";
import { TelegramSetupForm } from "../settings/TelegramSetupForm";
import { TelegramConnect } from "../settings/TelegramConnect";
import { StateLine } from "../StateLine";
import { DISPLAY_NAME, USER_CLI } from "../../../server/brand";
import type { StepId } from "../../../server/setup/steps";
import { areaFromRepo } from "../../lib/areaFromRepo";
import { saveLead } from "../../lib/settings";
import { MissionStep } from "./MissionStep";
import { useNextStep } from "./NextStepLine";
import { PinStep } from "./PinStep";
import { StepHeadProvider, type StepHeadView } from "./StepHead";
import { FirstAgentStep } from "./FirstAgentStep";
import { FirstPrStep } from "./FirstPrStep";
import { Fold, More } from "./Fold";
import { GithubStep } from "./GithubStep";
import { RepoStep } from "./RepoStep";
import c from "./Setup.module.css";
import { computerWord } from "../../lib/edition";

// Where an action of a step goes. A way that the place of the list does not have is left out,
// and its button with it.
export type SetupNav = {
  // Open a section of Settings.
  go?: (section: string) => void;
  onNewAgent?: () => void;
  // Open the agent where its terminal shows: the first agent with no session (its pane shows the
  // terminal when it has no session). The set-up opens no agent thread.
  onOpenTerminal?: (id: string) => void;
  // Leave the Set-up page for the console (the button of the "done" screen).
  onLeave?: () => void;
  // The tour has closed rooms: "Open all rooms" in the line under the rail (design C3). The tour's
  // cards of the lead and its page say "Skip" (lib/mission skipLabel): the same press.
  onOpenAll?: () => void;
  // The stage in the sidebar, whose foot has "Open all rooms" (one per screen, lead review F5):
  // its line has only "Skip" (lib/mission stageLink).
  skipOnly?: boolean;
  // Open a page of the sidebar: the pinned page of the tour ("Open my page"). The widget itself
  // when the list of pages does not have it yet.
  onOpenPage?: (agentId: string, widgetId: string) => void;
};

// Text with `commands` in backticks.
const words = (text: string): ReactNode => text.split("`").map((t, n) => (n % 2 ? <code key={n}>{t}</code> : t));

function Today({ children }: { children: string }) {
  return <p className={c.today}>{words(children)}</p>;
}

// A read of a sign-in that failed is not a sign-out (design B5): no sign-in form, only Check
// again. The card of the stage does not show the text of the row, so it says it here.
function Unchecked({ text, stage, onDone }: { text: string; stage: boolean; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const again = async () => { setBusy(true); try { await onDone(); } finally { setBusy(false); } };
  return (
    <>
      {stage && <Today>{text}</Today>}
      <div className={c.acts}>
        <button type="button" className={k.btn} disabled={busy} onClick={() => void again()}><RefreshIcon size={14} />{busy ? "Checking…" : "Check again"}</button>
      </div>
    </>
  );
}

// The lead's room, named on the set-up cards after the lead (design C2, lead review of T1): the
// user goes into the room. No set-up card links to an agent's thread.
export const LEAD_IN_LEADS = "Your lead is in Leads.";

// The lead card (S7): one press makes the lead of the repo of the set-up, named after the repo (it
// can change later in Settings). No trip to Settings, no form. While it is made, the button cannot
// be pressed and the state line says so. The server says it too (answer.making: an ensure of the
// area runs), so a reload keeps it. A failed make on the server, or a refused press: one line and
// "Try again". The card's one line names the repo (the tour's head has no line: lib/mission rowHead).
export const MAKE_LEAD_LINE = (repo: string) => `It plans the work for ${repo} and starts helpers.`;
export const NO_REPO_LINE = "Could not find your repo.";
// The press: no repo found, no post (a lead with no repos is not the lead of the set-up).
export async function makeLeadFor(repo: string | null, save: typeof saveLead): Promise<{ ok: boolean; error?: string } | null> {
  if (!repo) return null;
  return save(areaFromRepo(repo), [repo]);
}
export const MAKING_LEAD = "Making your lead…";
export const LEAD_LATE = "Your lead does not show yet.";
// One press: null when the save went through (or there was nothing to do), else the one line of
// what went wrong. After the save, one read of the steps: from then on the server's making state
// keeps the card busy until the lead is there (no clock in the browser).
export async function runMakeLead(o: {
  repo: string | null; save: typeof saveLead; reread: () => Promise<void>; gone: () => boolean;
}): Promise<string | null> {
  const r = await makeLeadFor(o.repo, o.save);
  if (!r) return null;
  if (!r.ok) return r.error ?? "Could not make your lead.";
  // Not from a card that left: its read would also take the user off the step they opened since.
  if (!o.gone()) await o.reread().catch(() => {});
  return null;
}
// busy: the press is in flight, or the server makes the lead. error: a refused press, or the
// server's make failed.
export function leadCardState(o: { inFlight: boolean; saveError: string | null; making?: { busy: boolean; failed: boolean } }): { busy: boolean; error: string | null } {
  const busy = o.inFlight || o.making?.busy === true;
  return { busy, error: o.saveError ?? (o.making?.failed === true ? LEAD_LATE : null) };
}
export function MakeLeadView({ repo, busy, error, onMake, onRetry }: { repo: string | null; busy: boolean; error: string | null; onMake: () => void; onRetry: () => void }) {
  return (
    <>
      {repo && <Today>{MAKE_LEAD_LINE(repo)}</Today>}
      {!repo && <p className={c.why}>{NO_REPO_LINE}</p>}
      <div className={c.acts}>
        <button type="button" className={`${k.btn} ${k.primary}`} disabled={busy || !repo} onClick={onMake}>
          {error && !busy ? "Try again" : "Make my lead"}
        </button>
        {!repo && <button type="button" className={k.btn} onClick={onRetry}>Try again</button>}
      </div>
      {busy ? <StateLine wait text={MAKING_LEAD} /> : error ? <StateLine tone="warn" text={error} /> : null}
    </>
  );
}
function MakeLead({ row, onDone }: { row: SetupRow; onDone: () => Promise<void> }) {
  const next = useNextStep();
  const repo = next.line?.repo ?? null;
  const [inFlight, setBusy] = useState(false);
  const [saveError, setError] = useState<string | null>(null);
  const { busy, error } = leadCardState({ inFlight, saveError, making: row.making });
  // The card left the page: the step is done, or it asks for something else now.
  const gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; }; }, []);
  const running = useRef(false);
  const make = async () => {
    if (running.current || busy) return;
    running.current = true;
    setBusy(true); setError(null);
    const bad = await runMakeLead({ repo, save: saveLead, reread: onDone, gone: () => gone.current });
    running.current = false;
    setError(bad); setBusy(false);
  };
  return <MakeLeadView repo={repo} busy={busy} error={error} onMake={() => void make()} onRetry={next.refresh} />;
}

const persistentFix = (): string => `Run \`${PERSISTENT_FIX_COMMAND}\` on ${computerWord()}. It ends with "Strong protection is set up". Then press Check again.`;

function Open({ onClick, children }: { onClick?: () => void; children: string }) {
  return onClick ? <button type="button" className={k.btn} onClick={onClick}>{children}</button> : null;
}

// The Claude logins of the server, as the AI accounts section of Settings reads them.
function ClaudeLogins() {
  const [rows, setRows] = useState<AccountInfo[] | null>(null);
  useEffect(() => {
    let live = true;
    // The second sign-in has its own row (the persistent row), not this one.
    void fetchAccountsState().then((s) => { if (live) setRows(s.accounts.filter((a) => !a.persistent)); }).catch(() => { if (live) setRows([]); });
    return () => { live = false; };
  }, []);
  if (!rows || rows.length === 0) return null;
  return (
    <ul className={c.logins} aria-label="Claude accounts">
      {rows.map((a) => (
        <li key={a.id}>
          <Dot tone={a.loggedIn ? "ok" : "off"} />
          <span>{a.email ?? (a.isDefault ? "Main account" : a.id)}</span>
          <span className={k.help}>{a.loggedIn ? "Signed in" : "Not signed in"}</span>
        </li>
      ))}
    </ul>
  );
}

// The Telegram card: the bot token (the form of Settings, the token only), then "Connect your
// chat" and the fleet master chat with a one-time code each (TelegramConnect). Nobody types an
// id. Where the console cannot save from the page, the row says why and opens the Telegram
// section. `onDone` reads the step list again; it does not close the card (the card has more
// than one step, and the console restarts between them).
// On the stage, a bot that answers is one state line ("Change" opens the token field), and the
// fleet master chat is in "More" (Settings has it).
function TelegramStep({ nav, onDone, stage = false }: { nav: SetupNav; onDone: () => Promise<void>; stage?: boolean }) {
  const [v, setV] = useState<TelegramView | null>(null);
  const [changeBot, setChangeBot] = useState(false);
  // The last good answer stays while the console restarts.
  const load = async (fresh = false) => { const next = await fetchTelegram(fresh).catch(() => null); if (next) setV(next); };
  useEffect(() => { void load(true); }, []);
  if (v?.setup?.canSave) {
    const botOk = v.token && v.bot?.ok === true;
    const botLine = stage && botOk && !changeBot;
    return (
      <div className={c.embed}>
        {!v.token && <Today>{stage ? "Send `/newbot` to @BotFather in Telegram. Paste its token here." : `In Telegram, open @BotFather and send \`/newbot\`. Give the bot a name. BotFather answers with a token. Paste the token here: it goes straight to ${computerWord()} and is never shown again.`}</Today>}
        {v.token && v.bot && !v.bot.ok && <p className={c.error} role="alert">Telegram does not accept the bot token. Copy it again from @BotFather.</p>}
        {!botLine && (
          <TelegramSetupForm tokenOnly openAtStart={changeBot} botName={v.bot?.ok ? v.bot.username : undefined} setup={v.setup} bootAt={v.bootAt ?? null}
            onDone={async () => { await load(true); setChangeBot(false); await onDone(); }} />
        )}
        {botOk && <TelegramConnect v={v} stage={stage} reload={() => load()} onChange={() => void onDone()} />}
        {/* While a code waits, its own line is the state: no second line. */}
        {botLine && v.bot?.ok && !v.link?.pending && (
          <StateLine tone="ok" text={v.bot.username ? `@${v.bot.username} answers` : "The bot answers"} acts={[{ label: "Change the bot", disabled: !v.setup.canSave || v.setup.restarting, onClick: () => setChangeBot(true) }]} />
        )}
        {botLine && (
          <More label="a group chat">
            <p className={c.quiet}>Tickets can go to a topic of a Telegram group. Set it up in Settings.</p>
            <div className={c.acts}><Open onClick={nav.go && (() => nav.go?.("telegram"))}>Open Telegram in Settings</Open></div>
          </More>
        )}
      </div>
    );
  }
  return (
    <>
      <Today>{v?.setup?.why ? `${v.setup.why}.` : "Make a bot with @BotFather in Telegram. Then give its token in Settings."}</Today>
      <div className={c.acts}><Open onClick={nav.go && (() => nav.go?.("telegram"))}>Open Telegram in Settings</Open></div>
    </>
  );
}

// The form or the button of a step, or one plain line of what to do today. The row of the list
// (Settings, Set-up) and the card of the stage (Stage.tsx) both draw this one part.
// `auto`: the press that opened this part was the user's action for the step (the card of the
// done screen): a part that has one more button starts at once.
// `stage`: the part is on the stage: one live part, and the other help in a closed "More".
// `onCard`: the card of the phone step opened or closed (the step then drops or shows its line).
// `phone`: the part is on a phone (the tour's pin card sizes its page for it).
export function StepAction({ row, nav, onDone, auto = false, stage = false, phone = false, onCard }: {
  row: SetupRow; nav: SetupNav; onDone: () => Promise<void>; auto?: boolean; stage?: boolean; phone?: boolean; onCard?: (open: boolean) => void;
}) {
  const settings = (id: string) => nav.go && (() => nav.go?.(id));
  switch (row.id) {
    case "install":
      return <Today>{`Run \`${USER_CLI} setup\` on ${computerWord()}. It repairs what is missing and goes on where it stopped.`}</Today>;
    case "claude":
      if (row.text === CLAUDE_UNCHECKED) return <Unchecked text={row.text} stage={stage} onDone={onDone} />;
      // The whole login on the page: the sign-in link of Claude and its code. No terminal.
      if (stage) {
        return (
          <>
            <ClaudeLogin account={DEFAULT_ACCOUNT} onDone={onDone} />
            <More label="the accounts">
              <p className={c.quiet}>The code goes to {computerWord()} one time and is not kept.</p>
              <ClaudeLogins />
              <div className={c.acts}><Open onClick={settings("accounts")}>More accounts</Open></div>
            </More>
          </>
        );
      }
      return (
        <>
          <ClaudeLogins />
          <Today>You sign in on the page of Claude and paste its code here.</Today>
          <ClaudeLogin account={DEFAULT_ACCOUNT} onDone={onDone} />
          <div className={c.acts}><Open onClick={settings("accounts")}>More accounts</Open></div>
        </>
      );
    case "persistent":
      // The second sign-in (only where the console has one): the fleet master, the leads and the
      // helper for tickets. The same Claude account and plan. A server that is not ready for it
      // gets the command, and no sign-in that would only fail.
      if (PERSISTENT_NOT_READY_TEXTS.includes(row.text)) return <Today>{persistentFix()}</Today>;
      if (row.text === SIGNIN_UNCHECKED) return <Unchecked text={row.text} stage={stage} onDone={onDone} />;
      return (
        <>
          <Today>It is a second sign-in, not a second plan.</Today>
          <ClaudeLogin account={PERSISTENT_LOGIN} onDone={onDone} />
        </>
      );
    case "access":
      return <Today>{accessToday()}</Today>;
    case "pair":
      return (
        <>
          <Today>Devices in Settings shows the paired devices and says how this console pairs one.</Today>
          <div className={c.acts}><Open onClick={settings("devices")}>Open Devices</Open></div>
        </>
      );
    case "github":
      // The ChoiBot app: after the approval, the same row is the choice of the repo.
      return row.part === "repo" ? <RepoStep onDone={onDone} /> : <GithubStep row={row} onDone={onDone} localRepo />;
    case "repo":
      // A repo on the server with no GitHub: the one line names it (setupRows). No list of GitHub.
      if (row.state === "done" && row.local) return null;
      return <RepoStep onDone={onDone} />;
    case "agent":
      // The tour (S8): the first mission. A done step with no page (a pull request ticket) says its
      // line: the marks only for a page (lib/mission doneMarks).
      if (row.tour) return row.state === "done" && !doneMarks(row) ? <Today>{row.text}</Today> : <MissionStep row={row} onDone={onDone} />;
      return <FirstAgentStep onDone={onDone} stage={stage} onOpenTerminal={nav.onOpenTerminal} />;
    case "merge":
      // The tour (S9): the ticket of the first mission. Never the old first task.
      if (row.tour) return <PinStep row={row} nav={nav} onDone={onDone} phone={phone} />;
      return <FirstPrStep onDone={onDone} stage={stage} />;
    case "phone":
      // The card of the phone, in the step: the picture shows with no tab (settings/AddDevice.tsx).
      return <AddDevice what="phone" place="setup" auto={auto} onAdded={onDone} onOpen={onCard} />;
    case "telegram":
      return <TelegramStep nav={nav} onDone={onDone} stage={stage} />;
    case "lead":
      // The lead is made: the card names its room (the Leads room opens with this step).
      if (row.state === "done") return <Today>{LEAD_IN_LEADS}</Today>;
      // The tour's lead card (design C1, two sign-ins): after the lead, its own sign-in, here.
      if (row.text === LEAD_NEEDS_CLAUDE) {
        return (
          <>
            <Today>{row.text}</Today>
            <ClaudeLogin account={PERSISTENT_LOGIN} onDone={onDone} />
          </>
        );
      }
      if (PERSISTENT_NOT_READY_TEXTS.includes(row.text)) return <Today>{persistentFix()}</Today>;
      if (row.text === SIGNIN_UNCHECKED) return <Unchecked text={row.text} stage={stage} onDone={onDone} />;
      return <MakeLead row={row} onDone={onDone} />;
  }
}

// The steps whose part stays open after they are done: the phone that was added, and the
// Telegram card (its second step, the fleet master chat, and "Disconnect").
export const STAYS: StepId[] = ["phone", "telegram"];

// The protection of this console, when it is strong (Settings, Devices says it in full).
export const strongWords = (): string => `Protection: Strong. Your agents run under their own account on ${computerWord()}: they cannot read the keys of your devices or the settings of the console.`;

// The body of an open step: its one line, then its action (`children`). `card`: the card of the
// phone step is open. That card says the one line of the step, so the step does not say its own:
// a step is a title, at most one short line and one action. `head`: a part of the step changed
// its head in place (StepHead); its line replaces the line of the step, and the error goes. A
// tour card's head from the row (lib/mission rowHead) is there in the first frame.
export function StepBody({ row, card, head = null, children }: { row: SetupRow; card: boolean; head?: StepHeadView | null; children: ReactNode }) {
  const h = head ?? rowHead(row);
  const why = h ? h.why : row.why;
  return (
    <>
      {!card && why && <p className={c.why}>{why}</p>}
      {row.error && !head && <p className={c.error}>{row.error}</p>}
      {children}
    </>
  );
}

function StepRow({ row, open, onToggle, nav, phone, onDone }: {
  row: SetupRow; open: boolean; onToggle: () => void; nav: SetupNav; phone: boolean; onDone: () => Promise<void>;
}) {
  const [card, setCard] = useState(false);
  // A step opens when the user can act on it now. The phone step and the Telegram step also
  // open when they are done (STAYS): the phone that was added, and the second step of Telegram
  // (the fleet master chat) with "Disconnect", are there.
  const canOpen = row.state === "turn" || row.state === "optional" || (row.state === "done" && STAYS.includes(row.id));
  const sub = row.state === "checking" || (row.state === "optional" && !open) ? row.why : row.text;
  // A part of the step can change its head in place (StepHead: the second way of "Connect GitHub").
  const [swap, setSwap] = useState<StepHeadView | null>(null);
  const head = (
    <>
      <span className={c.mark} data-state={row.state} aria-hidden>{row.state === "done" && <CheckIcon size={12} />}</span>
      <span className={c.tt}>
        <span className={c.title}>{swap?.title ?? rowHead(row)?.title ?? row.title}</span>
        {sub && <span className={c.sub}>{sub}</span>}
      </span>
      <span className={c.word}>{stateWord(row)}</span>
      {canOpen && <span className={c.caret}><ChevronIcon open={open} /></span>}
    </>
  );
  return (
    <div className={c.row} data-state={row.state} data-step={row.id}>
      {canOpen
        ? <button type="button" className={c.head} onClick={onToggle} aria-expanded={open}>{head}</button>
        : <div className={c.head}>{head}</div>}
      {/* The step that is done closes and the next opens in the same render: one motion each. */}
      <Fold open={canOpen && open} className={c.body}>
        <StepBody row={row} card={card} head={swap}>
          <StepHeadProvider value={setSwap}><StepAction row={row} nav={nav} onDone={onDone} phone={phone} onCard={setCard} /></StepHeadProvider>
        </StepBody>
      </Fold>
    </div>
  );
}

// The "done" screen of the Set-up page: one calm line, then what the user can do next. Each
// card is one optional step of the list, with the part that exists for it today.
const NEXT_BUTTON: Partial<Record<StepId, string>> = { phone: "Add your phone", telegram: "Set up", lead: "Make a lead" };
// The steps whose part opens under the cards. The others open a section of Settings.
const INLINE: StepId[] = ["phone", "telegram"];

export function SetupDone({ setup, nav, phone = false, narrow = false }: { setup: SetupView; nav: SetupNav; phone?: boolean; narrow?: boolean }) {
  const extra = setupRows(setup.answer).filter((r) => r.optional);
  const [open, setOpen] = useState<StepId | null>(null);
  const [all, setAll] = useState(false);
  const press = (r: SetupRow) => {
    if (INLINE.includes(r.id)) setOpen(open === r.id ? null : r.id);
    else nav.go?.("leads");
  };
  // The part of the phone and the Telegram card stay after their step is done (STAYS).
  const row = open ? extra.find((r) => r.id === open && (r.state !== "done" || STAYS.includes(r.id))) : undefined;
  return (
    <div className={c.wrap} data-phone={phone ? "" : undefined} data-narrow={narrow ? "" : undefined} data-done="">
      <div className={c.hero}>
        <span className={c.heroMark} aria-hidden><CheckIcon size={16} /></span>
        <h2 className={c.heroTitle}>{DISPLAY_NAME} is set up</h2>
        <p className={c.heroLine}>Your first agent opened a pull request, and you merged it. From now on, each decision your agents need from you comes to the Queue as a ticket.</p>
        {nav.onLeave && <div className={c.acts}><button type="button" className={`${k.btn} ${k.primary}`} onClick={nav.onLeave}>Open the console</button></div>}
      </div>
      <div className={c.group}>
        <h3 className={c.groupTitle}>What next. Each one is optional.</h3>
        <div className={c.cards}>
          {extra.map((r) => (
            <article key={r.id} className={c.next} data-step={r.id} data-state={r.state}>
              <h4 className={c.title}>{r.title}</h4>
              <p className={c.sub}>{r.state === "done" || r.state === "waits" ? r.text : r.why}</p>
              {r.state === "done"
                ? (
                  <>
                    <span className={c.nextDone}><CheckIcon size={12} />Done</span>
                    {r.id === "telegram" && <button type="button" className={`${k.btn} ${k.quiet}`} aria-expanded={open === "telegram"} onClick={() => press(r)}>{open === "telegram" ? "Close" : "Open"}</button>}
                  </>
                )
                : (r.state === "optional" && (INLINE.includes(r.id) || nav.go)) && (
                  <button type="button" className={k.btn} aria-expanded={INLINE.includes(r.id) ? open === r.id : undefined} onClick={() => press(r)}>{NEXT_BUTTON[r.id]}</button>
                )}
            </article>
          ))}
        </div>
        {/* "Add your phone" was the press: the code picture shows at once. */}
        {row && <div className={c.nextBody} data-flat=""><StepAction row={row} nav={nav} auto onDone={async () => { if (!STAYS.includes(row.id)) setOpen(null); await setup.refresh(); }} /></div>}
      </div>
      <p className={c.foot}>
        The steps stay in Settings, under Set-up. <button type="button" className={`${k.btn} ${k.link}`} aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Hide the steps" : "Show the steps"}</button>
      </p>
      {all && <SetupList setup={setup} nav={nav} phone={phone} narrow={narrow} counted />}
    </div>
  );
}

// `counted`: the place of the list says the count itself (the status line of Settings).
// `closed`: no step is open until the user opens one (next to the guide, whose thread has the
// card of the step to do now). `narrow`: the list is a column next to the guide.
export function SetupList({ setup, phone = false, nav, counted = false, closed = false, narrow = false }: {
  setup: SetupView; phone?: boolean; nav: SetupNav; counted?: boolean; closed?: boolean; narrow?: boolean;
}) {
  const rows = setupRows(setup.answer);
  const { done, total } = progress(rows);
  const next = firstTurn(rows)?.id ?? null;
  // The open step: the user's pick, else the step to do now. null: the user closed it.
  // The way back from the account page of "Add your phone" (lib/phoneBack): the phone step is open.
  const back = usePhoneBack();
  const [picked, setPicked] = useState<StepId | null | undefined>(back === "setup" ? "phone" : undefined);
  useEffect(() => { if (back === "setup") setPicked("phone"); }, [back]);
  const openId = picked === undefined ? (closed ? null : next) : picked;
  const main = rows.filter((r) => !r.optional), extra = rows.filter((r) => r.optional);
  const allDone = done === total;
  const list = (items: SetupRow[]) => (
    <div className={c.list} data-flat="">
      {items.map((r) => (
        <StepRow key={r.id} row={r} open={openId === r.id} onToggle={() => setPicked(openId === r.id ? null : r.id)} nav={nav} phone={phone}
          // The phone step and the Telegram step stay open after their action (STAYS).
          onDone={async () => { setPicked(STAYS.includes(r.id) ? r.id : undefined); await setup.refresh(); }} />
      ))}
    </div>
  );
  return (
    <div className={c.wrap} data-phone={phone ? "" : undefined} data-narrow={narrow ? "" : undefined}>
      <div className={c.top}>
        <span className={c.count} role={counted ? undefined : "status"}>
          {counted ? null : setup.answer === null
            ? (setup.failed ? "The console did not answer. Press Check again." : "Checking the steps…")
            : allDone ? <span className={c.done}><i className={c.doneDot} aria-hidden />Set-up is done</span>
            : <><b>{done} of {total}</b> steps done</>}
        </span>
        <button type="button" className={k.btn} disabled={setup.checking} onClick={() => { setPicked(undefined); void setup.refresh(); }}>
          <RefreshIcon size={14} />{setup.checking ? "Checking…" : "Check again"}
        </button>
      </div>
      <div className={c.group}>{list(main)}</div>
      <div className={c.group}>
        <h3 className={c.groupTitle}>{allDone ? "Optional, when you want" : "After the first merge"}</h3>
        {list(extra)}
      </div>
      {setup.answer?.protection === "strong" && <p className={c.foot} data-protection="strong">{strongWords()}</p>}
      <p className={c.foot}>A step is done when its check passes on {computerWord()}. Nothing else can mark a step done.</p>
    </div>
  );
}
