// src/app/page.tsx
"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
// @ts-expect-error The repo has no types for react-dom. The one function used is typed below.
import { flushSync as flushNow } from "react-dom";
import { FileExplorer } from "../components/FileExplorer";
import { NewAgentDialog } from "../components/AgentLauncher";
import { MenuButton } from "../components/MenuButton";
import { NewLeadDialog } from "../components/NewLeadDialog";
import { AgentList, listedAgent } from "../components/AgentList";
import { AgentPane } from "../components/AgentPane";
import { LeadAvatar } from "../components/LeadAvatar";
import { dropAgentTerminal } from "../components/XtermTerminal";
import { guardFileDrops } from "../lib/upload";
import { ReconcilePanel } from "../components/ReconcilePanel";
import { DocsPanel } from "../components/DocsPanel";
import { ChangesRail } from "../components/ChangesRail";
import { ServicesPanel } from "../components/ServicesPanel";
import { CockpitPanel, type CockpitFocus } from "../components/CockpitPanel";
import { RecurringPage } from "../components/recurring/RecurringPage";
import { useCronSpool } from "../components/recurring/Changes";
import { MasterView } from "../components/MasterView";
import { QueueView } from "../components/QueueView";
import { WorkFile } from "../components/WorkFile";
import { ServerPage } from "../components/server/ServerPage";
import { AllPages } from "../components/AllPages";
import { PageView } from "../components/PageView";
import { allCount, MAX_PAGES, pageOf, shownOf, type PageSel } from "../lib/pages";
import { usePages } from "../lib/usePages";
import { useEdition } from "../lib/edition";
import { useServerLevel } from "../lib/useServer";
import { PairCard } from "../components/PairCard";
import { holdPairLink } from "../lib/chief";
import { SetupPage } from "../components/setup/SetupPage";
import type { NextTarget } from "../../server/setup/next";
import type { SetupNav } from "../components/setup/SetupList";
import { progress, setupRows } from "../lib/setup";
import { useSetup, useSetupHome } from "../lib/useSetup";
import { useRooms } from "../lib/useRooms";
import { roomAt } from "../lib/tour";
import { SHELL_HOLD_MS, SHELL_WAIT_ATTR, leadComposerHint, leadToOpen, runMove, stageChange, stageFull, stageKnown } from "../lib/stageMove";
const flushSync = flushNow as (f: () => void) => void;
import { fetchLeadsState, useLeadsOn } from "../lib/leads";
import { leadHeadless, useLiveLead } from "../lib/useLiveLead";
import { SettingsGear, SettingsHomeRow, SettingsPage } from "../components/settings/SettingsPage";
import { applyHashRoute, deviceCodeForward } from "../lib/hashRoute";
import { markPhoneBack, setupBackWay } from "../lib/phoneBack";
import { ThemeToggle } from "../components/ThemeToggle";
import { AccountLine } from "../components/AccountBar";
import { UsageMeter } from "../components/UsageMeter";
import { FileIcon, PlusIcon } from "../components/SideIcons";
import { PhoneHeader, PhonePillButton } from "../components/PhoneHeader";
import { agentModel, fetchAgent, type AgentSession } from "../lib/agents";
import { limitWord } from "../lib/accounts";
import { fetchEditorOff } from "../lib/brain";
import { recurringLevel, spoolWaiting } from "../lib/cron";
import { useRecurring } from "../lib/useRecurring";
import { useQueue } from "../lib/useQueue";
import { useReminders } from "../lib/useReminders";
import { remindersEnabled } from "../lib/reminders";
import { useQueueKeys } from "../lib/useQueueKeys";
import { useAllWork } from "../lib/useAllWork";
import { waitsForYou } from "../lib/allWork";
import { backlogTickets } from "../lib/queueInbox";
import { WorkAll } from "../components/WorkAll";
import { agentsCenter, FLEET_MASTER_ID, onQueueRow, openCounts, phoneScreen, queueRowShown, sideRow } from "../lib/queueRow";
import { COORDINATOR_ID } from "../lib/coordinator";
import { CoordinatorPane } from "../components/CoordinatorPane";
import { leadsOf, type Lead } from "../lib/agentGroups";
import { useEvents } from "../lib/useEvents";
import { NextStepContext, NextStepLine, useNextStepState } from "../components/setup/NextStepLine";
import { useFreshHelper } from "../lib/helperSeen";
import { useIsMobile } from "../lib/useIsMobile";
import { RAIL_OPEN_KEY, readRailOpen } from "../lib/rail";
import { useVisualViewportHeight } from "../lib/useVisualViewportHeight";
import { agentMemory, forgetAgent, useScrollMemory } from "../lib/viewCache";
import { BrandMark } from "../components/BrandMark";
import { DISPLAY_NAME } from "../../server/brand";
import s from "./page.module.css";
import { StoppedLine } from "../components/StoppedLine";
import { WaitsForSignIn } from "../components/WaitsForSignIn";

// The last record of each agent opened: an agent seen before shows its name and branch at once.
const agentRecords = agentMemory<AgentSession>();

export default function Page() {
  const [tab, setTab] = useState<"editor" | "agents" | "services" | "cockpit" | "recurring" | "server" | "settings" | "page">("agents");
  // The open Settings section (null: the last one on desktop, the list of sections on the phone).
  const [settingsAt, setSettingsAt] = useState<string | null>(null);
  const openSettings = (section: string | null = null) => { setSettingsAt(section); setTab("settings"); };
  const [agentId, setAgentId] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  // Third center-pane mode next to terminal/review: browse the repo's .md docs.
  const [docsOpen, setDocsOpen] = useState(false);
  const [focusFile, setFocusFile] = useState<string | undefined>(undefined);
  const [editorFolder, setEditorFolder] = useState<string | undefined>(undefined);
  const [agentRecord, setSelectedAgent] = useState<AgentSession | null>(null);
  const isMobile = useIsMobile();
  // The phone's home list mounts again on each way back: it opens where the user left it.
  const homeScroll = useScrollMemory<HTMLDivElement>("phone-home");
  // Keep the shell above the mobile soft keyboard so the terminal's input line
  // and key bar stay visible/tappable while typing.
  useVisualViewportHeight();
  // Phone: the Changes bottom sheet (the files button of the agent's header).
  const [changesOpen, setChangesOpen] = useState(false);
  const closeOverlays = () => { setChangesOpen(false); };
  // "editor" and "services" are DEPRECATED: removed from the sidebar/drawer but
  // their panels stay renderable for now (editor is still reached via "Open in
  // editor" on an agent's rail).
  const TAB_LABEL: Record<typeof tab, string> = {
    agents: "Agents", editor: "Editor", services: "Services", cockpit: "GitHub", recurring: "Recurring", server: "Server", settings: "Settings", page: "Page",
  };
  // The Queue row in the Agents list exists only while the chief queue is on (404 hides it; 503
  // shows its misconfigured line). One useQueue() for the row, the counts and the queue view.
  const queue = useQueue();
  const queueShown = queueRowShown(queue.view);
  // The reminder badges: only once GET /api/queue answered 200 (flag off: no request).
  const reminders = useReminders(remindersEnabled(queue.view));
  const [queueOpen, setQueueOpen] = useState(false);
  // The Work page (the tasks of all leads): a row under "Queue", with the same life as that row.
  const [workOpen, setWorkOpen] = useState(false);
  const allWork = useAllWork(queueShown);
  // A lead row selected in the Agents list (chief on): its pane fills the center.
  const [leadPick, setLeadSel] = useState<Lead | null>(null);
  // The open lead with its live wait facts (not the snapshot of the row that opened it).
  const leadSel = useLiveLead(leadPick);
  useEffect(() => {
    if (queueShown || queue.view === "loading") return;
    setQueueOpen(false); setWorkOpen(false); setLeadSel(null);
  }, [queueShown, queue.view]);
  // A file dropped outside of an agent pane must not open in place of the console.
  useEffect(() => guardFileDrops(window), []);
  // A deleted agent: its terminal and everything remembered of it go (lib/viewCache).
  const onAgentDeleted = (id: string) => { dropAgentTerminal(id); forgetAgent(id); if (id === agentId) selectAgent(null); };
  // The record shown is always the selected agent's: its last fetched record, else its row in the
  // agents list, then the fresh fetch. Never the previous agent's (so "Open in editor" cannot
  // briefly target its worktree), and no frame with no name in the header. The model is the one of
  // the list, which reads the agents again after a change (the event "agent-model").
  const knownAgent = (id: string): AgentSession | null => {
    const a = agentRecords.get(id), row = listedAgent(id);
    return a && row ? { ...a, model: row.model, runModel: row.runModel } : a ?? row ?? null;
  };
  const selectedAgent = !agentId ? null : agentRecord?.id === agentId ? agentRecord : knownAgent(agentId);
  // A worker's new title (its pane's Rename, or a rename from elsewhere): the remembered record and
  // the shown one take it, so a later open shows no old name first. The list updates itself.
  const onAgentRenamed = (id: string, title: string) => {
    const a = agentRecords.get(id);
    if (a) agentRecords.set(id, { ...a, label: title });
    setSelectedAgent((r) => (r && r.id === id ? { ...r, label: title } : r));
  };
  useEffect(() => {
    setSelectedAgent(agentId ? knownAgent(agentId) : null);
    if (!agentId) return;
    let live = true;
    void fetchAgent(agentId).then((a) => { agentRecords.set(agentId, a); if (live) setSelectedAgent(a); }).catch(() => {});
    return () => { live = false; };
  }, [agentId]);
  useEffect(() => {
    if (!changesOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setChangesOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [changesOpen]);
  // Reset overlays when switching tabs so returning to a tab doesn't re-open the
  // last overlay/sheet.
  useEffect(() => { closeOverlays(); }, [tab]);
  const [editorFile, setEditorFile] = useState<string | undefined>(undefined);
  const openInEditor = (folder: string, file?: string) => { setEditorFolder(folder); setEditorFile(file); setTab("editor"); };
  // Overview decision 45: a hardened deployment has no code-server, so the
  // FileExplorer's VS Code (/editor) button hides (GET /api/brain editorOff;
  // flag off: shown as today). A local edition has no editor either (server/codeserver.ts).
  // The page reads its edition here too: the step count of the sidebar and the words follow it.
  const localEdition = useEdition() !== "server";
  const [editorOff, setEditorOff] = useState(false);
  useEffect(() => {
    let live = true;
    void fetchEditorOff().then((off) => { if (live) setEditorOff(off); });
    return () => { live = false; };
  }, []);
  // "PR #n" in an agent's rail → the cockpit, landed on that PR's row. seq
  // bumps per click so re-clicking the same PR re-scrolls.
  const [cockpitFocus, setCockpitFocus] = useState<CockpitFocus | null>(null);
  const seePr = (pr: { slug: string; number: number }) => {
    setCockpitFocus((f) => ({ ...pr, seq: (f?.seq ?? 0) + 1 }));
    setTab("cockpit");
  };
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [masterOpen, setMasterOpen] = useState(false);
  const selectAgent = (id: string | null) => { setMasterOpen(false); setQueueOpen(false); setWorkOpen(false); setLeadSel(null); setReviewing(false); setDocsOpen(false); setFocusFile(undefined); setAgentId(id); };
  const openMaster = () => { selectAgent(null); setMasterOpen(true); };
  const openQueue = () => { selectAgent(null); setQueueOpen(true); };
  const openWork = () => { selectAgent(null); setWorkOpen(true); };
  const openLead = (l: Lead) => { selectAgent(null); setLeadSel(l); };
  // The pinned pages (spec item 2): the sidebar's Pages group, and what is open in the "page" tab:
  // the All pages list, a pinned page, or a widget that is not pinned. A page or a widget that
  // leaves the lists (unpinned or deleted here or on another device) closes its view.
  const pages = usePages();
  const [pageSel, setPageSel] = useState<PageSel | null>(null);
  const shownPage = tab === "page" && pageSel ? shownOf(pageSel, pages.list, pages.others) : null;
  // Opened from the All pages list: the phone's back arrow (and an Unpin) goes back to it.
  const fromAll = pageSel?.kind === "widget" || (pageSel?.kind === "page" && !!pageSel.fromAll);
  const selectPage = (id: string, all = false) => { selectAgent(null); setPageSel({ kind: "page", id, fromAll: all }); setTab("page"); };
  const openAllPages = () => { selectAgent(null); setPageSel({ kind: "all" }); setTab("page"); };
  const selectWidget = (agentId: string, widgetId: string) => { selectAgent(null); setPageSel({ kind: "widget", agentId, widgetId }); setTab("page"); };
  const closePage = () => { setPageSel(null); setTab("agents"); };
  useEffect(() => {
    if (tab === "page" && pages.known && !shownPage) closePage();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, pages.known, shownPage]);
  const pagesAll = allCount(pages.list, pages.others);
  const pagesFull = pages.list.length >= MAX_PAGES;
  // #page=<id>: kept until the list is in, then the page opens, or the link is dropped.
  const [pendingPage, setPendingPage] = useState<string | null>(null);
  useEffect(() => {
    if (!pendingPage || !pages.known) return;
    setPendingPage(null);
    if (pages.list.some((p) => p.id === pendingPage)) selectPage(pendingPage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPage, pages.known, pages.list]);
  // The Recurring section: its tasks (one read for the sidebar row's dot and the page), the
  // changes that wait for the user on a protected install, and the task that is open (null: the list).
  const recurring = useRecurring(tab === "recurring");
  const cronSpool = useCronSpool();
  const [recurringTask, setRecurringTask] = useState<string | null>(null);
  // The sidebar row always opens the list.
  const openRecurring = () => { setRecurringTask(null); setTab("recurring"); };
  // A ticket link of a run opens the Queue (no ticket link without a queue).
  const openRecurringTicket = queueShown ? () => { setTab("agents"); openQueue(); } : undefined;
  const recurringRow = { onSelect: openRecurring, needs: recurringLevel(recurring.jobs, spoolWaiting(cronSpool.view)) };
  // Also while the queue's state is unknown: the leads are read beside it, not after it (with
  // the queue off the read finds no leads).
  const leadRows = queueShown || queue.view === "loading" ? { selected: leadSel?.id ?? null, onSelect: openLead } : undefined;
  const masterRow = { selected: masterOpen, onSelect: openMaster };
  const counts = queue.view === "on" ? openCounts(queue.state.items, queue.now()) : null;
  const queueRow = queueShown ? { open: counts ? counts.total : null, byAgent: counts?.byAgent ?? {}, selected: queueOpen, onSelect: openQueue } : undefined;
  const workRow = queueShown ? { waits: waitsForYou(allWork.all), selected: workOpen, onSelect: openWork } : undefined;
  const center = agentsCenter({ agentId, leadId: leadSel?.id ?? null, masterOpen, queueOpen, workOpen, queueShown });
  // A lead's pane: its thread, or its terminal (a lead is persistent: no changes rail).
  // `onBack`: the phone screen's back arrow.
  // The Coordinator has no row: its thread opens from Settings (Leads) or from one of its
  // tickets, in this same pane (a persistent agent, as a lead).
  const leadPane = (onBack?: () => void) => leadSel && (
    <div className={s.termStack}>
    {leadSel.id !== COORDINATOR_ID && leadSel.stopped && !leadSel.waits && <StoppedLine key={leadSel.id} id={leadSel.id} stopped={leadSel.stopped} onSettings={openSettings} />}
    <div className={s.termFill}>
      {leadSel.id === COORDINATOR_ID
        ? <CoordinatorPane key={leadSel.id} queue={queue} onBack={onBack} onSettings={openSettings} />
        : leadSel.waits ? <WaitsForSignIn who="Your lead" login={leadSel.waitsLogin === true} onBack={onBack} />
        : <AgentPane key={leadSel.id} agentId={leadSel.id} label={`Lead · ${leadSel.area}`} status={leadSel.status} model={leadSel.model} account={leadSel.account} queue={queue} onBack={onBack} avatar={<LeadAvatar area={leadSel.area} size={36} />} work={{ area: leadSel.area, openAgent: openTicketAgent, openTicket: (id) => { queue.dispatch({ t: "focus", id }); openQueue(); } }}
                headless={leadHeadless(leadSel)} leadHost={leadSel.noTerminal ? { noTerminal: leadSel.noTerminal } : {}}
                composerHint={leadComposerHint(setupRows(setup.answer), leadSel.id)} />}
    </div></div>
  );
  // "Open agent" on a ticket: the thread of its agent (a worker, a lead or the fleet master).
  const openTicketAgent = (id: string) => {
    if (id === FLEET_MASTER_ID) openMaster();
    else if (id === COORDINATOR_ID) openLead({ id, area: "", status: "" });
    else if (id.startsWith("lead-")) openLead({ id, area: id.slice("lead-".length), status: "" });
    else selectAgent(id);
  };
  const queueView = (onExit?: () => void) => <QueueView q={queue} onOpenAgent={openTicketAgent} onExit={onExit} />;
  // The Work page. A ticket of a task opens in the Queue; a lead opens its thread.
  const workView = (onBack?: () => void) => (
    <WorkAll data={allWork} phone={isMobile} onBack={onBack} backlog={queue.view === "on" ? backlogTickets(queue.state.items).length : 0}
      onOpenTicket={(id) => { queue.dispatch({ t: "focus", id }); openQueue(); }}
      onOpenLead={(area) => openTicketAgent(`lead-${area}`)} onOpenBacklog={openQueue} />
  );
  // The Server page: the dot of its sidebar row, and "open its thread" on an agent's row.
  const serverLevel = useServerLevel();
  const openFromServer = (id: string) => { setTab("agents"); openTicketAgent(id); };
  // A service's ticket opens in the Queue. #service=<name>: kept until the Server page showed it.
  const openServiceTicket = (id: string) => { setTab("agents"); if (id) queue.dispatch({ t: "focus", id }); openQueue(); };
  const [serviceToOpen, setServiceToOpen] = useState<string | null>(null);
  const serverPage = (onBack?: () => void) => (
    <ServerPage onBack={onBack} onOpenAgent={openFromServer} onOpenExplorer={openInEditor} onOpenTicket={openServiceTicket}
      service={serviceToOpen} onServiceShown={() => setServiceToOpen(null)} onOpenSettings={() => openSettings("sites")} />
  );
  // Hash routes (#pair=, #code=, #agent=&reconcile, #pr=, #recurring=, #service=, #page=, #setup=phone,
  // #settings=devices, #brain=diff): act, then clear the hash.
  useEffect(() => {
    const apply = () => void applyHashRoute(location.hash, {
      clear: () => history.replaceState(null, "", location.pathname + location.search),
      pair: (code) => { holdPairLink(true); setPairCode(code); },
      // The code of "Add a device" (a new device that came here from the account page): the pair
      // page takes it, with no new history entry. The hold keeps an unpaired answer of the front
      // proxy (lib/chief openPairPage) from opening the pair page with no code in its place.
      deviceCode: (code) => { holdPairLink(true); location.replace(deviceCodeForward(code)); },
      reconcile: (agentId) => { setTab("agents"); selectAgent(agentId); setReviewing(true); },
      pr: seePr,
      // The link of a run's Telegram message: the task's page (a name not in the list shows the list's own "not in the list" state).
      recurring: (name) => { setRecurringTask(name); setTab("recurring"); },
      service: (name) => { setServiceToOpen(name); setTab("server"); },
      page: setPendingPage,
      // The way back from the account page of "Add your phone" (lib/phoneBack): the place the
      // person left. The set-up step waits for the answer on the set-up home (below: phoneWay).
      // The way back to Settings > Devices marks its place in applyHashRoute.
      setupPhone: () => setPhoneWay(viewNow.current),
      settings: openSettings,
    });
    apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleDocs = () => { setReviewing(false); setFocusFile(undefined); setDocsOpen((v) => !v); };
  // The Changes rail (desktop): the pane header's files button hides and shows
  // it, and each browser keeps its own choice (open by default on a wide
  // screen). The rail only renders once an agent is picked, on the client, so
  // reading storage here cannot differ from the server render. Review and Docs
  // are run from the rail, so it stays while either is open.
  const [railOpen, setRailOpen] = useState(() => {
    if (typeof window === "undefined") return true;
    try { return readRailOpen(window.localStorage, window.innerWidth); } catch { return readRailOpen(null, window.innerWidth); }
  });
  const toggleRail = () => setRailOpen((v) => {
    try { window.localStorage.setItem(RAIL_OPEN_KEY, v ? "0" : "1"); } catch { /* storage blocked: the choice lasts for this page */ }
    return !v;
  });
  const railShown = railOpen || reviewing || (docsOpen && !!selectedAgent?.worktree);
  // Bumped whenever an agent is spawned so AgentList re-fetches deterministically
  // (the SSE `agent-status` event can be raced/dropped), then selects it.
  const [agentReload, setAgentReload] = useState(0);
  const onSpawned = (id: string) => { setAgentReload((n) => n + 1); selectAgent(id); };
  // Another model: the word in the agent's row.
  useEvents((e) => { if (e.type === "agent-model") setAgentReload((n) => n + 1); });
  // Desktop: the New agent form is a dialog opened by the sidebar's "+".
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [leadDialogOpen, setLeadDialogOpen] = useState(false);
  // A new install: the Set-up page is the home of the console until its first pull request is
  // merged (lib/useSetup; always false on a console of today, which then asks for no step list).
  // Desktop: it fills the center while nothing is open. Phone: it is the first screen until the
  // user goes back to the home list, whose first row opens it again.
  const { home: setupHome, known: setupHomeKnown, answered: setupHomeAnswered, leave: leaveSetup } = useSetupHome();
  const setup = useSetup({ on: setupHome, pollMs: 30_000 });
  const setupCount = progress(setupRows(setup.answer));
  const [setupLeft, setSetupLeft] = useState(false);
  // The way back to the set-up step of the phone (#setup=phone): the view at the time the address
  // came, until the answer on the set-up home is there (the one request of useSetupHome). The
  // step is on the Set-up page while that page is the home, else in Settings > Set-up; both read
  // the mark and open it. The mark comes after the answer, so a Set-up page that shows only from
  // the hint of the last load does not take it. A person who went to another view meanwhile
  // stays there.
  const [phoneWay, setPhoneWay] = useState<string | null>(null);
  const viewAt = [tab, center, agentId ?? "", leadSel?.id ?? "", settingsAt ?? "", setupLeft ? "left" : ""].join("|");
  const viewNow = useRef(viewAt);
  viewNow.current = viewAt;
  useEffect(() => {
    if (phoneWay === null) return;
    const way = setupBackWay({ answered: setupHomeAnswered, home: setupHome, moved: phoneWay !== viewAt });
    if (way === "wait") return;
    setPhoneWay(null);
    if (way === "drop") return;
    if (way === "stage") { setTab("agents"); selectAgent(null); setSetupLeft(false); }
    else openSettings("setup");
    markPhoneBack("setup");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phoneWay, setupHomeAnswered, setupHome, viewAt]);
  // The rooms of the console (design C2–C5; lib/useRooms): a console with no tour has every room.
  // Each new step list can open a room (the server takes its done steps).
  const rooms = useRooms({ stepsAt: setup.answer?.checkedAt });
  // The "tour" event (setup/tour.ts): a room opened, or the step of the helper changed. The rooms
  // and the set-up cards read again at once (no poll of the steps for the helper; lead review F4).
  const { refresh: roomsRefresh } = rooms;
  const { refresh: setupRefresh } = setup;
  const tourChanged = useCallback(() => { roomsRefresh(); if (setupHome) void setupRefresh(); }, [roomsRefresh, setupRefresh, setupHome]);
  const roomsProp = { view: rooms.view, fresh: rooms.fresh, changed: tourChanged };
  const tourClosed = rooms.view.tour && !rooms.view.allOpen;
  const phoneSetupShown = isMobile && phoneScreen(tab, center) === "home" && setupHome && !setupLeft;
  // The keys of the Queue ("g q"): only while its room is open (a closed room has no way in).
  useQueueKeys({
    active: queueShown && rooms.open("queue"),
    state: () => ({ onQueueTab: onQueueRow(tab, queueOpen), gPending: false, inReplyBox: false, voiceEnabled: false, voiceActive: false }),
    onAction: (a) => { if (a.t === "goQueue") { setTab("agents"); openQueue(); } },
  });
  // "+" (a new agent): the lead comes first, not an agent. While the tour keeps Agents closed,
  // no "+"; on a console with no tour it shows as before (lead review F2 of #186).
  const newAgentShown = rooms.ready && rooms.open("agents");
  const leadsOn = useLeadsOn(rooms.open("leads"));
  const plusItems = [
    { key: "lead", label: "New lead", hint: "Plans the work and starts its workers", onPick: () => setLeadDialogOpen(true) },
    { key: "agent", label: "New agent", hint: "One agent, no lead", onPick: () => setLauncherOpen(true) },
  ];
  const leadStarted = (area: string) => { setLeadDialogOpen(false); setAgentReload((n) => n + 1); openLead({ id: "lead-" + area, area, status: "" }); };
  // "Open all rooms" (C3): while the tour has closed rooms. One per screen (lead review F5): the
  // foot of the list, or the stage line of a Set-up screen with no list (the phone's, and the
  // desktop's whole-page stage).
  const openAll = tourClosed ? rooms.openAll : undefined;
  const openAllBtn = openAll && <button type="button" className={s.openAll} onClick={openAll}>Open all rooms</button>;
  const setupNav: SetupNav = {
    go: (id) => openSettings(id),
    onNewAgent: () => setLauncherOpen(true),
    // The agent with no session file: its pane shows the terminal (lib/thread shownMode).
    onOpenTerminal: (id) => { setTab("agents"); selectAgent(id); },
    onLeave: leaveSetup,
    // The tour's pinned page: its page in Pages, or the widget while the list does not have it yet.
    onOpenPage: (agentId, widgetId) => {
      const p = pageOf(pages.list, agentId, widgetId);
      if (p) selectPage(p.id); else selectWidget(agentId, widgetId);
    },
  };
  // The account line, not signed in: the stage card of the Claude step (the current step) on a
  // console with the tour; Settings > Claude accounts after.
  const onSignIn = () => { if (setupHome) { setTab("agents"); selectAgent(null); setSetupLeft(false); } else openSettings("accounts"); };
  const soloNav: SetupNav = openAll ? { ...setupNav, onOpenAll: openAll } : setupNav;
  // The stage with the sidebar: its foot has "Open all rooms", so the stage line has only the
  // tour cards' "Skip" (the same press; lib/mission stageLink).
  const sideNav: SetupNav = openAll ? { ...setupNav, onOpenAll: openAll, skipOnly: true } : setupNav;
  // T4 (design C7): on a desktop, the stage of the tour is the whole page (no sidebar) until the
  // lead is made. When the Leads room opens on the Set-up screen, the stage moves into its sidebar
  // row (lib/stageMove: one view transition, 300 ms) and the main area shows the lead's thread.
  // Settings or a room opened from the stage: the sidebar at once, no motion.
  const onSetupScreen = tab === "agents" && center === "empty";
  const fullWanted = stageFull({ desktop: !isMobile, setupHome, tourClosed, leadsOpen: rooms.open("leads"), onSetup: onSetupScreen });
  const [full, setFull] = useState(fullWanted);
  // The next-step line of the tour (components/setup/NextStepLine): hidden on the Set-up stage.
  const nextHidden = isMobile ? phoneSetupShown : onSetupScreen || full;
  const nextState = useNextStepState({ answer: setup.answer, hidden: nextHidden, refresh: setup.refresh });
  const freshHelper = useFreshHelper(nextState.line, agentId);
  const nextGo = (t: NextTarget) => {
    setTab("agents");
    if (t.kind === "stage") { selectAgent(null); setSetupLeft(false); }
    else if (t.kind === "lead") openLead({ id: `lead-${t.area}`, area: t.area, status: "" });
    else if (t.kind === "agent") selectAgent(t.id);
    else { queue.dispatch({ t: "focus", id: t.id }); openQueue(); }
  };
  const nextValue = { ...nextState, hidden: nextHidden, phone: isMobile, go: nextGo, refresh: () => { void setup.refresh(); } };
  const moving = useRef(false);
  const onSetupNow = useRef(onSetupScreen);
  onSetupNow.current = onSetupScreen;
  useLayoutEffect(() => {
    const change = stageChange(full, fullWanted, onSetupScreen);
    if (change === "still" || moving.current) return;
    if (change === "now") { setFull(fullWanted); return; }
    moving.current = true;
    void leadToOpen(async () => leadsOf((await fetchLeadsState()).rows))
      .then((lead) => runMove(() => flushSync(() => { setFull(false); if (lead && onSetupNow.current) openLead(lead); })))
      .finally(() => { moving.current = false; });
  });
  // The first frames (lead review G1 of #188): the shell (data-shell) stays hidden while the stage
  // can be the page (the mark of SHELL_BOOT), until it is known that the shell stays, or its own
  // hold is over (G1b). A console with no tour shows it with the rooms' answer, as its rows today.
  const [shellHold, setShellHold] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShellHold(true), SHELL_HOLD_MS); return () => clearTimeout(t); }, []);
  const shellShown = shellHold || stageKnown({
    desktop: !isMobile, onSetup: onSetupScreen, homeKnown: setupHomeKnown, home: setupHome, roomsKnown: rooms.known, tourClosed, leadsOpen: rooms.open("leads"),
  });
  useLayoutEffect(() => { if (shellShown) document.documentElement.removeAttribute(SHELL_WAIT_ATTR); }, [shellShown]);
  // The phone's Set-up screen and the desktop's whole-page stage have no sidebar, so no stream:
  // the page hears "tour" there itself, while the tour has closed rooms.
  useEvents((e) => { if (e.type === "tour") tourChanged(); }, (phoneSetupShown || full) && tourClosed);
  // The room the user is in: its hint goes, and a closed room opens (a link of the Queue, of
  // Telegram, a remembered view). The phone's screens are the same rooms (lib/queueRow).
  const inRoom = roomAt(sideRow(tab, center), !!selectedAgent?.closedAt);
  const { see, known: roomsKnown } = rooms;
  useEffect(() => { if (roomsKnown) see(inRoom); }, [inRoom, roomsKnown, see]);
  // The sidebar's rows show once the queue and the rooms are known (or after its hold).
  const listSettled = queue.view !== "loading" && rooms.known;
  // A workspace (no-repo) agent runs at the workspace root: no branch/base, and
  // its review surface spans every repo rather than one worktree.
  const workspaceAgent = !!selectedAgent && !selectedAgent.repo;
  // A role lead's worker has no git: its review is one file of its work folder.
  const workFolder = selectedAgent?.workFolder === true;
  const closeFile = () => { setFocusFile(undefined); setReviewing(false); };
  // The selected agent's center: its review, or its pane (with the widget strip) and docs.
  // Docs hides the terminal instead of unmounting it, so the client-side buffer (fuller than the
  // server's scrollback ring) survives a docs detour. `pane`: the files button's target (the
  // desktop rail or the phone sheet) and, on the phone, the header's back arrow.
  const agentWork = (pane: { filesOpen: boolean; onToggleFiles: () => void; onBack?: () => void }) => agentId && (reviewing && workFolder && selectedAgent && focusFile
    ? <WorkFile root={selectedAgent.worktree} rel={focusFile} onClose={pane.onBack ? undefined : closeFile} />
    : reviewing && !workFolder
    ? <ReconcilePanel key={agentId} agentId={agentId} focusFile={focusFile} workspace={workspaceAgent} onOpenEditor={() => selectedAgent?.worktree && openInEditor(selectedAgent.worktree)} onDone={() => selectAgent(null)} />
    : (
      <>
        <div className={s.termStack} style={{ display: docsOpen && selectedAgent?.worktree ? "none" : "flex" }}>
          <div className={s.termFill}>
            <AgentPane key={agentId} agentId={agentId} label={selectedAgent?.label} branch={selectedAgent?.head ?? selectedAgent?.branch} status={selectedAgent?.status} stateWord={selectedAgent ? limitWord(selectedAgent) : null} model={selectedAgent ? agentModel(selectedAgent) : undefined} account={selectedAgent?.account} headless={selectedAgent ? selectedAgent.host === "headless" : null} hostOff={selectedAgent?.hostOff === true} workFolder={workFolder} onRenamed={(t) => onAgentRenamed(agentId, t)} canStop queue={queue} {...pane} />
          </div>
        </div>
        {docsOpen && selectedAgent?.worktree && <DocsPanel key={agentId} root={selectedAgent.worktree} />}
      </>
    ));
  // The deprecated tabs: no sidebar or drawer entry, but they still render when the code sets them.
  const deprecatedTab = (
    <>
      {/* DEPRECATED as a nav destination; still reachable via "Open in editor". */}
      {/* Only openInEditor() opens this tab, and it always sets the folder first. */}
      {tab === "editor" && editorFolder && (
        <div className={s.editorHost}>
          <div className={s.editorModeBody}>
            <div style={{ height: "100%" }}>
              <FileExplorer root={editorFolder} editorOff={editorOff || localEdition} file={editorFile} />
            </div>
          </div>
        </div>
      )}
      {/* DEPRECATED: the Services tab has no nav entry anymore. */}
      {tab === "services" && (
        <div className={s.editorHost}>
          <ServicesPanel />
        </div>
      )}
    </>
  );

  if (!isMobile) {
    // Desktop shell (A · Inset): one sidebar in place of the top bar and the agent column, and the
    // work area as one rounded panel. A sidebar row always lands on the Agents tab (GitHub on the
    // cockpit); while another tab is open no agent-side row is drawn selected.
    if (full) {
      // The whole-page stage of the tour (design C7): no sidebar, no "+". The one "Open all rooms"
      // is in the stage line; the head keeps what is always shown (the account, the gear, the theme).
      return (
        <NextStepContext.Provider value={nextValue}>
        <div className={`${s.app} ${s.solo}`}>
          {pairCode && <PairCard key={pairCode} code={pairCode} onClose={() => { holdPairLink(false); setPairCode(null); }} />}
          <main className={`${s.panel} ${s.soloPanel}`} data-stage-full="">
            <SetupPage setup={setup} nav={soloNav} brand={<BrandMark />}
              headTools={<><div className={s.soloAcct}><AccountLine onSignIn={onSignIn} /></div><SettingsGear open={false} onClick={() => openSettings()} /><ThemeToggle /></>} />
          </main>
        </div>
        </NextStepContext.Provider>
      );
    }
    const side = sideRow(tab, center);
    const onAgents = (f: () => void) => () => { setTab("agents"); f(); };
    return (
      <NextStepContext.Provider value={nextValue}>
      <div className={`${s.app} ${s.shell}`} data-shell="">
        {pairCode && <PairCard key={pairCode} code={pairCode} onClose={() => { holdPairLink(false); setPairCode(null); }} />}
        <aside className={s.side} aria-label="Console">
          <div className={s.brand}>
            <BrandMark />
            <span className={s.brandName}>{DISPLAY_NAME}</span>
            {newAgentShown && (
              <MenuButton className={s.newBtn} label="New" placement="below" onDirect={leadsOn ? undefined : () => setLauncherOpen(true)} items={plusItems}>
                <PlusIcon />
              </MenuButton>
            )}
          </div>
          <div className={s.sideScroll}>
            <AgentList
              setup={setupHome ? { ...setupCount, selected: tab === "agents" && center === "empty", onSelect: onAgents(() => selectAgent(null)) } : undefined}
              queue={queueRow && { ...queueRow, selected: side === "queue", onSelect: onAgents(openQueue) }}
              work={workRow && { ...workRow, selected: side === "work", onSelect: onAgents(openWork) }}
              master={{ selected: side === "master", onSelect: onAgents(openMaster) }}
              github={{ selected: side === "github", onSelect: () => setTab("cockpit") }}
              recurring={{ ...recurringRow, selected: side === "recurring" }}
              server={{ selected: side === "server", onSelect: () => setTab("server"), level: serverLevel }}
              leads={leadRows && { selected: side === "lead" ? leadRows.selected : null, onSelect: (l) => { setTab("agents"); openLead(l); } }}
              pages={{
                list: pages.list, selected: side === "page" && shownPage?.kind === "page" ? shownPage.page.id : null, onSelect: selectPage,
                all: { count: pagesAll, selected: side === "page" && (shownPage?.kind === "all" || shownPage?.kind === "widget"), onSelect: openAllPages },
              }}
              reminders={reminders}
              selected={side === "agent" ? agentId : null} reloadSignal={agentReload} settled={listSettled} rooms={roomsProp} fresh={freshHelper}
              onSelect={(id) => { setTab("agents"); selectAgent(id); }} onDeleted={onAgentDeleted}
            />
          </div>
          <div className={s.foot}>
            <div className={s.acct}><AccountLine onSignIn={onSignIn} /><SettingsGear open={tab === "settings"} onClick={() => (tab === "settings" ? setTab("agents") : openSettings())} /><ThemeToggle /></div>
            {rooms.open("usage") && <UsageMeter foot onOpen={() => openSettings("accounts")} />}
            {openAllBtn}
          </div>
        </aside>
        <main className={`${s.panel} ${nextValue.view && !nextHidden ? s.panelNext : ""}`}>
          <NextStepLine />
          {deprecatedTab}
          {tab === "cockpit" && <CockpitPanel focus={cockpitFocus} />}
          {tab === "recurring" && <RecurringPage data={recurring} spool={cronSpool} task={recurringTask} onTask={setRecurringTask} onOpenTicket={openRecurringTicket} />}
          {tab === "server" && serverPage()}
          {tab === "settings" && <SettingsPage section={settingsAt} onSection={setSettingsAt} chief={queue.view} onOpenAgent={openFromServer} onOpenServer={() => setTab("server")} />}
          {shownPage?.kind === "all" && <AllPages list={pages.list} others={pages.others} onOpen={(id) => selectPage(id, true)} onOpenWidget={selectWidget} />}
          {/* One element for a page and a widget: a widget pinned here keeps its frame as it turns into a page. */}
          {(shownPage?.kind === "page" || shownPage?.kind === "widget") && (
            <PageView {...(shownPage.kind === "page" ? { page: shownPage.page } : { other: shownPage.other })} full={pagesFull}
              onOpenAgent={openFromServer} onGone={fromAll ? openAllPages : closePage} />
          )}
          {tab === "agents" && (
            <div className={`${s.agents} ${agentId && railShown ? s.agentsActive : ""}`}>
              {agentId ? (
                <>
                  <div className={s.agentCenter}>{agentWork({ filesOpen: railShown, onToggleFiles: toggleRail })}</div>
                  {railShown && <ChangesRail
                    agentId={agentId}
                    status={selectedAgent?.status ?? "running"}
                    activeFile={reviewing ? focusFile : undefined}
                    onSelectFile={(rel) => { setFocusFile(rel); setDocsOpen(false); setReviewing(true); }}
                    branch={selectedAgent?.baseBranch ?? selectedAgent?.branch}
                    branchTitle={selectedAgent ? `Working on ${selectedAgent.baseBranch ?? selectedAgent.branch}${selectedAgent.baseBranch ? ` · agent branch ${selectedAgent.branch}` : ""} — click to copy` : undefined}
                    onCopyBranch={() => { const b = selectedAgent?.baseBranch ?? selectedAgent?.branch; if (b) void navigator.clipboard?.writeText(b); }}
                    worktree={selectedAgent?.worktree}
                    onOpenEditor={() => selectedAgent?.worktree && openInEditor(selectedAgent.worktree)}
                    onSeePr={seePr}
                    reviewing={reviewing}
                    onToggleReview={() => { setFocusFile(undefined); setDocsOpen(false); setReviewing((v) => !v); }}
                    docs={docsOpen}
                    onToggleDocs={toggleDocs}
                    workspace={workspaceAgent}
                    workFolder={workFolder}
                    usage={false}
                  />}
                </>
              ) : center === "lead" ? (
                <div className={s.agentCenter}>{leadPane()}</div>
              ) : center === "queue" ? (
                <div className={s.agentCenter}>{queueView()}</div>
              ) : center === "work" ? (
                <div className={s.agentCenter}>{workView()}</div>
              ) : center === "master" ? (
                <div className={s.agentCenter}><MasterView queue={queue} onSetup={() => { setTab("agents"); selectAgent(null); }} onSettings={openSettings} /></div>
              ) : setupHome ? (
                <div className={s.agentCenter}><SetupPage setup={setup} nav={sideNav} /></div>
              ) : <div className={s.placeholder}>Select or start an agent.</div>}
            </div>
          )}
        </main>
        <NewLeadDialog open={leadDialogOpen} onClose={() => setLeadDialogOpen(false)} onStarted={leadStarted} />
        <NewAgentDialog open={launcherOpen} onClose={() => setLauncherOpen(false)} onManage={(at) => { setLauncherOpen(false); openSettings(at); }}
          onSpawned={(id) => { setLauncherOpen(false); setTab("agents"); onSpawned(id); }} />
      </div>
      </NextStepContext.Provider>
    );
  }

  // Phone (A · Inset): one screen at a time. The home list holds the sidebar's rows; a row opens
  // its screen, whose one header has the back arrow to the home list (lib/queueRow phoneScreen).
  const goHome = () => { closeOverlays(); setTab("agents"); selectAgent(null); };
  const screen = phoneScreen(tab, center);
  const agentTitle = selectedAgent?.label ?? "Agent";
  const filesBtn = (
    <PhonePillButton onClick={() => setChangesOpen((v) => !v)} pressed={changesOpen} label={workFolder ? "Files" : "Changed files"}><FileIcon /></PhonePillButton>
  );
  return (
    <NextStepContext.Provider value={nextValue}>
    <div className={s.app}>
      {pairCode && <PairCard key={pairCode} code={pairCode} onClose={() => { holdPairLink(false); setPairCode(null); }} />}
      <main className={s.phone}>
        {screen === "home" && setupHome && !setupLeft && (
          <div className={s.screen}><SetupPage setup={setup} nav={soloNav} onBack={() => setSetupLeft(true)} /></div>
        )}
        {screen === "home" && !(setupHome && !setupLeft) && (
          <div className={s.screen}>
            <div className={s.homeHead}>
              <BrandMark />
              <h1 className={s.homeTitle}>{DISPLAY_NAME}</h1>
              {newAgentShown && (
                <MenuButton className={s.round} label="New" placement="below" onDirect={leadsOn ? undefined : () => setLauncherOpen(true)} items={plusItems}>
                  <PlusIcon />
                </MenuButton>
              )}
            </div>
            <div className={s.homeScroll} ref={homeScroll.ref} onScroll={homeScroll.onScroll}>
              <AgentList
                phone setup={setupHome ? { ...setupCount, selected: false, onSelect: () => setSetupLeft(false), next: nextState.line?.text } : undefined}
                master={masterRow} queue={queueRow} work={workRow} github={{ selected: false, onSelect: () => setTab("cockpit") }}
                recurring={{ ...recurringRow, selected: false }}
                server={{ selected: false, onSelect: () => setTab("server"), level: serverLevel }}
                leads={leadRows} pages={{ list: pages.list, selected: null, onSelect: selectPage, all: { count: pagesAll, selected: false, onSelect: openAllPages } }} reminders={reminders} selected={null} reloadSignal={agentReload} settled={listSettled} rooms={roomsProp} fresh={freshHelper}
                onSelect={(id) => selectAgent(id)} onDeleted={onAgentDeleted}
              />
              <SettingsHomeRow onClick={() => openSettings()} />
              <div className={s.homeFoot}>
                <div className={s.acct}><AccountLine onSignIn={onSignIn} /><ThemeToggle /></div>
                {rooms.open("usage") && <UsageMeter foot onOpen={() => openSettings("accounts")} />}
                {openAllBtn}
              </div>
            </div>
          </div>
        )}
        {screen === "github" && (
          <div className={s.screen}>
            <div className={s.screenBody}><CockpitPanel focus={cockpitFocus} onBack={goHome} /></div>
          </div>
        )}
        {screen === "recurring" && <div className={s.screen}><RecurringPage data={recurring} spool={cronSpool} task={recurringTask} onTask={setRecurringTask} onOpenTicket={openRecurringTicket} onBack={goHome} /></div>}
        {screen === "server" && <div className={s.screen}>{serverPage(goHome)}</div>}
        {screen === "page" && shownPage?.kind === "all" && (
          <div className={s.screen}><AllPages phone list={pages.list} others={pages.others} onBack={goHome} onOpen={(id) => selectPage(id, true)} onOpenWidget={selectWidget} /></div>
        )}
        {screen === "page" && (shownPage?.kind === "page" || shownPage?.kind === "widget") && (
          <div className={s.screen}>
            <PageView phone {...(shownPage.kind === "page" ? { page: shownPage.page } : { other: shownPage.other })} full={pagesFull}
              onBack={fromAll ? openAllPages : goHome} onOpenAgent={openFromServer} onGone={fromAll ? openAllPages : goHome} />
          </div>
        )}
        {screen === "tab" && (
          <div className={s.screen}>
            <PhoneHeader onBack={goHome} title={TAB_LABEL[tab]} />
            <div className={s.screenBody}>{deprecatedTab}</div>
          </div>
        )}
        {screen === "settings" && <div className={s.screen}><SettingsPage phone section={settingsAt} onSection={setSettingsAt} onBack={goHome} chief={queue.view} onOpenAgent={openFromServer} onOpenServer={() => setTab("server")} /></div>}
        {screen === "queue" && <div className={s.screen}>{queueView(goHome)}</div>}
        {screen === "work" && <div className={s.screen}>{workView(goHome)}</div>}
        {screen === "master" && <div className={s.screen}><MasterView queue={queue} onBack={goHome} onSetup={goHome} onSettings={openSettings} /></div>}
        {screen === "lead" && <div className={s.screen}>{leadPane(goHome)}</div>}
        {screen === "agent" && (
          <div className={s.screen}>
            {/* The review and the docs have no pane header: theirs goes back to the pane. */}
            {reviewing && (!workFolder || focusFile) ? (
              <PhoneHeader onBack={closeFile} title={agentTitle} sub={workFolder ? "File" : "Review"} right={filesBtn} />
            ) : docsOpen && selectedAgent?.worktree ? (
              <PhoneHeader onBack={() => setDocsOpen(false)} title={agentTitle} sub="Docs" right={filesBtn} />
            ) : null}
            <div className={s.screenBody}>
              {agentWork({ filesOpen: changesOpen, onToggleFiles: () => setChangesOpen((v) => !v), onBack: goHome })}
            </div>
          </div>
        )}
      </main>
      {/* The Changes sheet: the rail of the desktop, from the bottom. */}
      {changesOpen && agentId && screen === "agent" && (
        <>
          <div className={s.sheetBackdrop} onClick={() => setChangesOpen(false)} />
          <div className={s.sheet} role="dialog" aria-label={workFolder ? "Files" : "Changes"}>
            <button type="button" className={s.grabber} onClick={() => setChangesOpen(false)} aria-label={workFolder ? "Close the files" : "Close the changes"} title="Close">
              <span aria-hidden />
            </button>
            <div className={s.sheetBody}>
              <ChangesRail
                agentId={agentId}
                status={selectedAgent?.status ?? "running"}
                activeFile={reviewing ? focusFile : undefined}
                onSelectFile={(rel) => { setFocusFile(rel); setDocsOpen(false); setReviewing(true); setChangesOpen(false); }}
                branch={selectedAgent?.baseBranch ?? selectedAgent?.branch}
                branchTitle={selectedAgent ? `Working on ${selectedAgent.baseBranch ?? selectedAgent.branch}` : undefined}
                onCopyBranch={() => { const b = selectedAgent?.baseBranch ?? selectedAgent?.branch; if (b) void navigator.clipboard?.writeText(b); }}
                worktree={selectedAgent?.worktree}
                onOpenEditor={() => { if (selectedAgent?.worktree) { openInEditor(selectedAgent.worktree); setChangesOpen(false); } }}
                onSeePr={(pr) => { seePr(pr); setChangesOpen(false); }}
                reviewing={reviewing}
                onToggleReview={() => { setFocusFile(undefined); setDocsOpen(false); setReviewing((v) => !v); setChangesOpen(false); }}
                docs={docsOpen}
                onToggleDocs={() => { toggleDocs(); setChangesOpen(false); }}
                workspace={workspaceAgent}
                workFolder={workFolder}
                usage={false}
              />
            </div>
          </div>
        </>
      )}
      <NewLeadDialog open={leadDialogOpen} onClose={() => setLeadDialogOpen(false)} onStarted={leadStarted} />
      <NewAgentDialog open={launcherOpen} onClose={() => setLauncherOpen(false)} onManage={(at) => { setLauncherOpen(false); openSettings(at); }}
        onSpawned={(id) => { setLauncherOpen(false); setTab("agents"); onSpawned(id); }} />
    </div>
    </NextStepContext.Provider>
  );
}
