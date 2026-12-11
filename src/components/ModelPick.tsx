// src/components/ModelPick.tsx — the model of an agent, in its open chat: a quiet button in the
// message box, left of Send. One press opens a small menu above it (a head line that says when a
// change starts, and the models: the four Claude ones, or the ones that the Codex account lists), one
// more press changes the model. The status line of the chat
// and the rows of the list have the plain word. The rules and the texts: lib/modelPick.ts.
// The menu is in <body>: the phone's screen cuts what goes over its edge.
"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from "react";
// @ts-expect-error The repo has no types for react-dom. The one function used is typed below.
import { createPortal as toPortal } from "react-dom";
import { codexModelList } from "../../server/agents/models";
import { fetchCodexLogin } from "../lib/accounts";
import { agentModel, fetchAgent, modelTag, setAgentModel, type AgentSession } from "../lib/agents";
import { subscribeChiefState } from "../lib/chief";
import { menuKey } from "../lib/menuKey";
import { canPickModel, menuPlace, modelHead, modelPicks, modelRows, panePick, pickName, shownModel, REFUSED_MS, type ModelRow, type PickAgent } from "../lib/modelPick";
import { cancelAllowed } from "../lib/reminders";
import { sayEvent, useEvents } from "../lib/useEvents";
import { CheckIcon, ChevronIcon } from "./SideIcons";
import s from "./ModelPick.module.css";

const createPortal = toPortal as (node: ReactNode, to: Element) => ReactNode;

// One for the page: an agent that opens again has the word of the last press.
const picks = modelPicks(setAgentModel, sayEvent);
const noPick = () => undefined;
const useShownModel = (id: string, model: string | undefined): string | undefined =>
  useSyncExternalStore(picks.subscribe, () => picks.word(id), noPick) ?? model;

// The menu of a Codex worker: "default" and the ids that the Codex account lists. One list for the
// page, read when the first Codex control shows and at each open of its menu (the server keeps its
// own read for a minute).
let codexList: readonly string[] = codexModelList(null);
let codexRead = false;
let codexReading = false;
const codexListeners = new Set<() => void>();
const subscribeCodexList = (l: () => void) => { codexListeners.add(l); return () => { codexListeners.delete(l); }; };
const readCodexList = () => codexList;
function loadCodexList(): void {
  if (codexReading) return;
  codexReading = true;
  void fetchCodexLogin().then((st) => {
    codexRead = true;
    const next = codexModelList(st.models);
    if (next.join("\n") === codexList.join("\n")) return;
    codexList = next;
    for (const l of [...codexListeners]) l();
  }, () => { /* the list stays */ }).finally(() => { codexReading = false; });
}

// The server takes a change from the paired user only.
const notPaired = () => false;
const usePaired = (): boolean => useSyncExternalStore(subscribeChiefState, cancelAllowed, notPaired);

// A press on the button or in the menu does not take the focus out of the message box: the menu
// gives it back, and on a phone the keyboard stays as it is (as Send does).
const keepFocus = (e: { preventDefault: () => void }) => e.preventDefault();

export function ModelButton({ word, name, phone, open, onClick, ref }: {
  word: string; name: string | undefined; phone: boolean; open: boolean; onClick: () => void; ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref} type="button" className={s.btn} data-model-button="" data-phone={phone ? "" : undefined} title="Change the model"
      aria-label={pickName(name, word)} aria-haspopup="menu" aria-expanded={open} onMouseDown={keepFocus} onClick={onClick}
    >{shownModel(word)}<ChevronIcon dir={open ? "up" : "down"} size={phone ? 11 : 9} /></button>
  );
}

export function ModelMenuBody({ agent, word, phone, codexModels, onPick, onKeyDown, ref }: {
  agent: PickAgent; word: string; phone: boolean; codexModels?: readonly string[]; onPick: (model: ModelRow["id"]) => void;
  onKeyDown?: (e: ReactKeyboardEvent) => void; ref?: Ref<HTMLDivElement>;
}) {
  const head = modelHead(agent);
  return (
    <div ref={ref} className={s.menu} role="menu" aria-label={head} data-phone={phone ? "" : undefined} onKeyDown={onKeyDown} onMouseDown={keepFocus}>
      <div className={s.head} aria-hidden>{head}</div>
      {modelRows(word, agent.codex, codexModels).map((r) => (
        <button key={r.id} type="button" role="menuitemradio" aria-checked={r.current} tabIndex={-1} className={s.item} onClick={() => onPick(r.id)}>
          <span className={s.check} aria-hidden>{r.current && <CheckIcon size={13} />}</span>{r.label}
        </button>
      ))}
    </div>
  );
}

// The open menu above its button. A press outside, Esc and Tab close it.
function ModelMenu({ button, phone, agent, word, codexModels, onPick, onClose }: {
  button: () => HTMLElement | null; phone: boolean; agent: PickAgent; word: string; codexModels: readonly string[];
  onPick: (model: ModelRow["id"]) => void; onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const now = useRef({ button, onClose });
  now.current = { button, onClose };
  const rows = () => [...(menu.current?.querySelectorAll("button") ?? [])];
  const place = useCallback(() => {
    const m = menu.current, b = now.current.button()?.getBoundingClientRect();
    if (!m || !b) return;
    const at = menuPlace(b, { w: m.offsetWidth, h: m.offsetHeight }, window.innerWidth, 12);
    m.style.left = `${at.left}px`;
    m.style.top = `${at.top}px`;
  }, [phone]);
  // After each render of the chat too: the button can be at another place now.
  useLayoutEffect(place);
  // What had the focus gets it back, however the menu closes.
  const before = useRef<HTMLElement | null>(null);
  const giveBack = () => { if (menu.current?.contains(document.activeElement)) before.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    const had = document.activeElement;
    before.current = had instanceof HTMLElement && had !== document.body ? had : now.current.button();
    // A phone with its keyboard open: the focus stays in the message box, and the keyboard with it.
    if (!(phone && had instanceof HTMLTextAreaElement)) {
      const all = rows();
      (all.find((r) => r.getAttribute("aria-checked") === "true") ?? all[0])?.focus({ preventScroll: true });
    }
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !now.current.button()?.contains(t)) now.current.onClose();
    };
    // A key with the focus still in the message box: the person writes again. Esc does no more than
    // close the menu.
    const onKey = (e: KeyboardEvent) => {
      if (menu.current?.contains(e.target as Node)) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
      now.current.onClose();
    };
    const view = window.visualViewport; // the phone's keyboard opens or closes
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", place);
    view?.addEventListener("resize", place);
    return () => {
      giveBack();
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", place);
      view?.removeEventListener("resize", place);
    };
  }, [phone, place]);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    // The menu has the keyboard: no key of it goes on to the queue's keys or to a prompt card.
    e.stopPropagation();
    const all = rows();
    const act = menuKey(e.key, Math.max(all.findIndex((r) => r === document.activeElement), 0), all.length);
    if (act === null || act === "activate") return; // Enter and Space: the press of the row itself
    // Tab: the browser moves on from what has the focus again.
    if (act === "leave") { giveBack(); now.current.onClose(); return; }
    e.preventDefault();
    if (act === "close") now.current.onClose();
    else all[act].focus();
  };
  return createPortal(
    <ModelMenuBody ref={menu} agent={agent} word={word} phone={phone} codexModels={codexModels} onKeyDown={onKeyDown} onPick={(m) => { now.current.onClose(); onPick(m); }} />,
    document.body,
  );
}

function ModelPick({ agent, name, word, phone, onPick }: {
  agent: PickAgent; name: string | undefined; word: string; phone: boolean; onPick: (model: ModelRow["id"]) => void;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const codexModels = useSyncExternalStore(subscribeCodexList, readCodexList, readCodexList);
  useEffect(() => { if (agent.codex && !codexRead) loadCodexList(); }, [agent.codex]);
  useEffect(() => { if (open && agent.codex) loadCodexList(); }, [open, agent.codex]);
  return (
    <>
      <ModelButton ref={btn} word={word} name={name} phone={phone} open={open} onClick={() => setOpen((v) => !v)} />
      {open && <ModelMenu button={() => btn.current} phone={phone} agent={agent} word={word} codexModels={codexModels} onPick={onPick} onClose={() => setOpen(false)} />}
    </>
  );
}

const RELOAD = new Set(["agent-model", "agent-status", "agent-closed", "agent-reopened"]);
// The agent's own record, for its pane: what it runs on, and if its model can change now. The words
// of the page (`model`, `account`) are there before it.
function usePaneRecord(id: string): { record: Partial<AgentSession>; load: () => void } {
  const [record, setRecord] = useState<Partial<AgentSession>>({});
  const asked = useRef(0);
  const load = useCallback(() => {
    const n = ++asked.current; // of two reads the last one counts
    void fetchAgent(id).then((a) => { if (n === asked.current) setRecord(a); }, () => {});
  }, [id]);
  useEffect(() => { load(); return () => { asked.current++; }; }, [load]);
  const opened = useRef(false);
  useEvents((e) => {
    if (e.type === "agent-model" && e.agentId === id) setRecord((r) => ({ ...r, runModel: e.model }));
    if (e.type === "leads-changed" || (RELOAD.has(e.type) && "agentId" in e && e.agentId === id)) load();
  }, true, () => {
    // The stream is back: it can have lost an event.
    if (opened.current) load();
    opened.current = true;
  });
  return { record, load };
}

// For the pane (AgentPane). `part`: the model and the login on its status line, plain text (class
// `plain`). `button`: the control for the message box, null for an agent that has none. `refused`: the
// line of a refused change, for a moment. `claude`: the agent's program is Claude (its box has the
// commands of lib/composerCommands).
export function usePaneModel({ agentId, name, model, account, status, worker, headless, phone, plain }: {
  agentId: string; name: string | undefined; model: string | undefined; account: string | undefined; status: string;
  worker: boolean; headless: boolean | null; phone: boolean; plain: string;
}): { part: ReactNode; button: ReactNode; refused: string | null; claude: boolean } {
  const { record, load } = usePaneRecord(agentId);
  const word = useShownModel(agentId, agentModel(record) ?? model);
  const agent = panePick({ id: agentId, status, worker, headless, record });
  const can = canPickModel(agent, word, usePaired());
  const [refused, setRefused] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const say = (line: string | null) => {
    clearTimeout(timer.current);
    setRefused(line);
    if (line) timer.current = setTimeout(() => setRefused(null), REFUSED_MS);
  };
  const pick = (m: ModelRow["id"]) => {
    say(null);
    void picks.pick(agentId, m).then((no) => { if (no) { load(); say(no); } });
  };
  const tag = modelTag(word, record.account ?? account);
  return {
    part: tag ? <span className={plain} data-model-tag="" title={tag.title}>{tag.text}</span> : null,
    button: can && word ? <ModelPick agent={agent} name={name} word={word} phone={phone} onPick={pick} /> : null,
    refused,
    claude: (record.runtime ?? "claude") === "claude",
  };
}
