// src/components/setup/LocalRepo.tsx — the second way of the "Connect GitHub" card in Set-up: a
// repo on the server with no GitHub (server/setup/actions.ts POST /api/setup/repos/local). The
// card opens it in place from its quiet link (LOCAL_LINK): the head becomes LOCAL_TITLE, then one
// name field, one main button, and a state line with the link back to GitHub. The server makes an
// empty git repo in the workspace; the check of the step list then decides (onDone reads the list
// again). An error shows the server's line in the state line, and the same button tries again. A
// server whose git is too old for it (row.gitTooOld): the server's line, and no field and no button.
"use client";
import { useState, type FormEvent } from "react";
import { makeLocalRepo, needsCommitName, type LoginView } from "../../lib/setupActions";
import type { SetupRow } from "../../lib/setup";
import { StateLine } from "../StateLine";
import { cx as k } from "../settings/kit";
import { useStepHead } from "./StepHead";
import c from "./Setup.module.css";
import { computerWord } from "../../lib/edition";

const DEFAULT_NAME = "my-project";
export const localLink = (): string => `No GitHub? Keep the code on ${computerWord()}`;
export const localTitle = (): string => `Keep the code on ${computerWord()}`;
export const BACK_LINK = "Use GitHub";

// Where the second way shows: only where the mount offers it (`offer`: the set-up list's own
// mount, also in Settings → Set-up; never the GitHub section of Settings), on a row with the
// fact `commitName`, not while the card asks for the name on commits, not after GitHub approved
// the login, and not when the repo on the server is made (`row.local`).
export function offersLocalRepo(row: SetupRow, offer: boolean, login: Pick<LoginView, "state"> | null): boolean {
  return offer && row.commitName !== undefined && !needsCommitName(row) && login?.state !== "done" && !row.local;
}

// `gitTooOld`: the server's line when its git is too old for a repo with no GitHub. `onBack`: the
// link back to the GitHub card.
export function LocalRepo({ gitTooOld, onDone, onBack }: { gitTooOld?: string; onDone: () => Promise<void>; onBack: () => void }) {
  useStepHead({ title: localTitle(), why: null });
  const [name, setName] = useState(DEFAULT_NAME);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const back = [{ label: BACK_LINK, onClick: onBack }];
  const make = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setErr("");
    try { await makeLocalRepo(name.trim()); await onDone(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  if (gitTooOld) {
    return (
      <div className={c.embed} data-part="local-repo">
        <StateLine tone="warn" text={gitTooOld} acts={back} />
      </div>
    );
  }
  return (
    <form className={c.embed} data-part="local-repo" aria-label={`A repo on ${computerWord()}`} onSubmit={(e) => void make(e)}>
      <div className={c.acts}>
        <input
          className={k.input} type="text" value={name} aria-label="Name of the repo" autoComplete="off" autoCapitalize="none" spellCheck={false}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit" className={`${k.btn} ${k.primary}`} disabled={busy}>{busy ? "Making the repo…" : err ? "Try again" : "Make the repo"}</button>
      </div>
      <StateLine tone={err ? "warn" : undefined} text={err} acts={back} />
    </form>
  );
}
