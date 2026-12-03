// src/components/Composer.tsx — a text box under an agent terminal. What the
// user sends is queued (src/lib/composer.ts) and typed into the agent as one
// prompt once the agent can take it, so typing right after a reload is never
// lost. The terminal above stays usable for direct typing.
// A file pasted here, picked with the paperclip button or handed over by the pane (a
// drop on the thread) goes to the files of the message (lib/composerFiles): the row
// above the text. The user sends it with the message.
// A text that starts with "/" opens the list of commands (lib/composerCommands), and
// a long text gets the full width of the box (lib/composerForm).
"use client";
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useReducer, useRef, useState, type ReactNode, type Ref } from "react";
import { composer, sendMessage, type Composer, type ComposerItem } from "../lib/composer";
import { boxKey, commandMatches, type ComposerCommand } from "../lib/composerCommands";
import { boxReady, composerFiles, useBoxFiles, useBoxNote } from "../lib/composerFiles";
import { fitBox, watchWidths } from "../lib/composerForm";
import { UPLOAD_ACCEPT } from "../lib/upload";
import { CommandList, rowId } from "./ComposerCommands";
import { FileRow } from "./ComposerFiles";
import { CloseIcon, RefreshIcon } from "./SideIcons";
import s from "./Composer.module.css";

const MAX_ROWS_SHOWN = 2;

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  const more = text.includes("\n") ? " …" : "";
  return line.trim() + more;
}

function stateLabel(it: ComposerItem): string {
  if (it.note) return it.note;
  return it.state === "sending" ? "sending" : "pending";
}

// Phones have no Shift+Enter: there Enter is a new line and Send sends.
function coarsePointer(): boolean {
  try { return window.matchMedia("(pointer: coarse)").matches; } catch { return false; }
}

export type ComposerHandle = { attach: (files: File[]) => void };

// `attachButton`: show the file picker button (the thread view; the terminal view has its own attach button).
// `queueList` false: the thread shows each message as a bubble with its state
// (lib/outbox.ts), so the list of queued messages above the box is not drawn.
// `hint`: the box's own line in place of the default (a lead's empty thread in the tour: lib/stageMove leadComposerHint).
// `tool`: a small control in the box, left of Send (the model of the agent). `toolError`: its line above the box.
// `commands`: the agent's program takes the commands of lib/composerCommands (Claude does).
export function AgentComposer({ agentId, attachButton = false, queueList = true, hint, tool, toolError, commands = false, ref: handle }: {
  agentId: string; attachButton?: boolean; queueList?: boolean; hint?: string; tool?: ReactNode; toolError?: string | null; commands?: boolean;
  ref?: Ref<ComposerHandle>;
}) {
  // Storage is browser-only: the draft, its files and the queue load before the first
  // paint (a layout effect), so the box opens at its size and does not grow
  // one frame later.
  const [c, setC] = useState<Composer | null>(null);
  const [text, setText] = useState("");
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [error, setError] = useState<string | null>(null);
  const files = useBoxFiles(agentId);
  const note = useBoxNote(agentId);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const field = useRef<HTMLDivElement | null>(null);
  const end = useRef<HTMLDivElement | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);
  // Where the cursor goes after a pick, once the command is in the box.
  const cursor = useRef<number | null>(null);
  // The list of commands: open while the text asks for it and the box has the focus. Esc closes it
  // until the text changes.
  const [focused, setFocused] = useState(false);
  const [closed, setClosed] = useState(false);
  const [marked, setMarked] = useState(0);
  const listId = useId();
  const rows = commands && focused && !closed ? commandMatches(text) : [];

  useLayoutEffect(() => {
    const inst = composer();
    setC(inst);
    setText(inst.draft(agentId));
    composerFiles.load(agentId);
    setError(null);
    setClosed(false);
    setMarked(0);
    const unsub = inst.subscribe(agentId, rerender);
    inst.kick(agentId);
    return unsub;
  }, [agentId]);

  // The form and the height (up to the CSS max-height).
  const fit = () => { if (field.current && ref.current) fitBox(field.current, ref.current); };
  useLayoutEffect(fit, [text, files.length, attachButton]);
  useEffect(() => watchWidths([field.current, end.current].filter((e) => e !== null), fit), []);
  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta || cursor.current === null) return;
    ta.setSelectionRange(cursor.current, cursor.current);
    cursor.current = null;
  }, [text]);

  const items = c?.items(agentId) ?? [];

  const change = (v: string) => {
    setText(v);
    c?.setDraft(agentId, v);
    setError(null);
    composerFiles.clearNote(agentId);
    setClosed(false);
    setMarked(0);
  };

  // On a phone a focus opens the keyboard over the thread: leave it to the user.
  const focusText = () => { if (!coarsePointer()) ref.current?.focus(); };

  const attach = (added: File[]) => {
    if (added.length === 0) return;
    setError(null);
    composerFiles.add(agentId, added);
    focusText(); // Enter sends
  };
  useImperativeHandle(handle, () => ({ attach }));
  const removeFile = (key: string, byKey: boolean) => {
    setError(null);
    composerFiles.remove(agentId, key);
    if (byKey) ref.current?.focus();
  };

  // A command goes into the box, and the user sends it: /clear cannot be undone.
  const pick = (cmd: ComposerCommand) => {
    cursor.current = cmd.name.length;
    change(cmd.name);
  };

  // A pasted file (a screenshot, a copied image) is uploaded. Text stays a normal paste.
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(e.clipboardData.files);
    if (pasted.length === 0) return;
    e.preventDefault();
    attach(pasted);
  };

  const ready = boxReady(text, files);
  const send = () => {
    if (!c) return;
    const r = sendMessage(c, composerFiles, agentId, text);
    if (r.sent) change(""); else if (r.error) setError(r.error);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const act = boxKey({
      key: e.key, shift: e.shiftKey, mod: e.ctrlKey || e.metaKey || e.altKey,
      composing: e.nativeEvent.isComposing || e.keyCode === 229, coarse: coarsePointer(),
    }, marked, rows.length);
    if (act === null) return;
    e.preventDefault();
    if (act === "send") { send(); return; }
    // The list took the key: an Esc that closes it closes nothing else of the page.
    e.stopPropagation();
    e.nativeEvent.stopImmediatePropagation();
    if (act === "pick") pick(rows[marked]!);
    else if (act === "close") setClosed(true);
    else setMarked(act);
  };
  // The attach button and the model open something of their own at the place of the list.
  const closeList = () => { if (rows.length > 0) setClosed(true); };

  const shown = items.slice(0, MAX_ROWS_SHOWN);
  const hidden = items.length - shown.length;
  const line = error ?? note;

  return (
    <div className={s.composer} data-composer>
      {queueList && items.length > 0 && (
        <ul className={s.queue} aria-label="Queued messages">
          {shown.map((it) => (
            <li key={it.id} className={s.item} data-state={it.state}>
              <span className={s.itemText}>{firstLine(it.text)}</span>
              <span className={s.itemState}>{stateLabel(it)}</span>
              {it.state === "failed" && (
                <button type="button" className={s.itemBtn} title="Retry" aria-label="Retry" onClick={() => c?.retry(agentId, it.id)}><RefreshIcon size={12} /></button>
              )}
              {it.state !== "sending" && (
                <button type="button" className={s.itemBtn} title="Remove" aria-label="Remove" onClick={() => c?.remove(agentId, it.id)}><CloseIcon size={12} /></button>
              )}
            </li>
          ))}
          {hidden > 0 && <li className={s.more}>+{hidden} more</li>}
        </ul>
      )}
      {line && <div className={s.error} role="alert">{line}</div>}
      {toolError && <div className={s.error} role="alert">{toolError}</div>}
      {!line && c?.hint(agentId) && <div className={s.hint} role="status">{c.hint(agentId)}</div>}
      <div ref={field} className={s.field}>
        {rows.length > 0 && <CommandList id={listId} rows={rows} index={marked} onPick={pick} onIndex={setMarked} />}
        <FileRow files={files} onRemove={removeFile} />
        {attachButton && (
          <>
            <input
              ref={picker} type="file" multiple accept={UPLOAD_ACCEPT} hidden
              onChange={(e) => { attach(Array.from(e.target.files ?? [])); e.target.value = ""; }}
            />
            <button
              type="button" className={s.attach} title="Attach an image or a file" aria-label="Attach an image or a file"
              onMouseDown={(e) => e.preventDefault()} onClick={() => { closeList(); picker.current?.click(); }}
            >
              <svg className={s.icon} viewBox="0 0 16 16" aria-hidden>
                <path d="M13 7.5 8 12.5a3.2 3.2 0 0 1-4.5-4.5l5.3-5.3a2.1 2.1 0 0 1 3 3L6.6 10.9a1 1 0 0 1-1.5-1.5L10 4.5" />
              </svg>
            </button>
          </>
        )}
        <textarea
          ref={ref}
          className={s.input}
          rows={1}
          value={text}
          placeholder={hint ?? "Message the agent"}
          aria-label="Message the agent"
          {...(rows.length > 0 ? { "aria-autocomplete": "list", "aria-controls": listId, "aria-activedescendant": rowId(listId, marked) } as const : {})}
          spellCheck
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <div ref={end} className={s.end} onClickCapture={closeList}>
          {tool}
          {/* A press on Send does not take the focus out of the box: on a phone the
              keyboard stays as it is (open while the user writes), so the thread
              does not change its height at the moment of the send. */}
          <button
            type="button" className={s.send} onClick={send} onMouseDown={(e) => e.preventDefault()}
            disabled={!ready} aria-label="Send" title="Send (Enter)"
          >
            <svg className={s.icon} viewBox="0 0 16 16" aria-hidden><path d="M8 13V3M4 7l4-4 4 4" /></svg>
          </button>
        </div>
      </div>
    </div>
  );
}
