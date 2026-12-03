// server/agents/onesignin.ts — one Claude sign-in for the whole console (piece S): the switch, the
// gate, the mint record and the mode (available / active). Nothing here reads a token: the helper's
// `claude-token status` says only `set <epoch>` or `none`.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { STRONG_DEFAULTS } from "../../bin/lib/strong-root.js";
import { atomicWrite, onChain, updateJson, readJson } from "../chief/files.js";
import { resolveAppDataDir } from "../defaults.js";
import { oneSignInOn } from "./switches.mjs";
import { execHelper, helperArgv, type AgentExec, type HelperRun } from "./terminal.js";

export const ONE_SIGN_IN_MIN_CLAUDE = "2.1.332";
export type TokenAccount = "agent" | "chief";
// `off` (R33): the console's mode is not active, with a short fixed word for why (offWord). The
// Recurring runner (bin/lib/cron-login.mjs) reads a record with `off` as no record.
export type MintRecord = { mintedAt: number; setOn: { chief: boolean; agent: boolean }; off?: string };
type Env = Record<string, string | undefined>;

// The switch CLAUDE_ONE_SIGN_IN: the one rule of switches.mjs (the value, trimmed, is "1"). No place
// flag: hosted and self-hosted follow the same rule.
export function oneSignInSwitch(env: Env): boolean {
  return oneSignInOn(env);
}

export type GateDeps = {
  env: Env;
  agentExec?: AgentExec;
  chiefExec?: AgentExec;
  run?: HelperRun;
  rootClaudeVersion?: () => Promise<string | null>;
};

export function parseTokenStatus(stdout: string): { set: true; at: number } | { set: false } | null {
  const t = stdout.trim();
  if (t === "none") return { set: false };
  const m = /^set (\d{1,15})$/.exec(t);
  return m ? { set: true, at: Number(m[1]) } : null;
}

export function tokenStatusCommand(x: AgentExec): { bin: string; args: string[] } {
  const [bin, ...args] = helperArgv(x, "claude-token", ["status"]);
  return { bin, args };
}

const VERSION_MS = 5_000;
const HELPER_MS = 10_000;
const rootClaudePath = (): string => `${STRONG_DEFAULTS.toolsDir}/bin/claude`;

// The `--version` of the Claude binary at `bin`: the first x.y.z, null when it cannot run, does not
// answer in VERSION_MS or says none. Only PATH goes to it. The one reader of a Claude version: the
// root copy here, the binary of a launch in launch.ts (streamClaudeVersion).
export function claudeVersionOf(bin: string): Promise<string | null> {
  return new Promise((done) => {
    try {
      execFile(bin, ["--version"], { env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv, timeout: VERSION_MS, encoding: "utf8" }, (err, stdout) => {
        if (err) return done(null);
        done(/\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? null);
      });
    } catch {
      done(null);
    }
  });
}

const rootClaudeVersionDefault = (): Promise<string | null> => claudeVersionOf(rootClaudePath());

// v (x.y.z) is min or later.
export function atLeast(v: string, min: string): boolean {
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

// The answer of the gate (ruling R28): null = available. Else why not, and if that is DEFINITE
// (the switch is off, the helper does not know the verb, the root Claude is too old, a part of the
// config is not there) or NOT KNOWN (a timeout, a sudo error, no answer, an answer not understood).
export type GateAnswer = { why: null } | { why: string; definite: boolean };
const sure = (why: string): GateAnswer => ({ why, definite: true });
const unsure = (why: string): GateAnswer => ({ why, definite: false });

// One `claude-token status` call: null when it answers the contract shape, else the reason.
async function statusWhy(x: AgentExec, run: HelperRun): Promise<GateAnswer | null> {
  const { bin, args } = tokenStatusCommand(x);
  let r;
  try {
    r = await run(bin, args);
  } catch (e) {
    r = { code: -1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };
  }
  if (/unknown verb: claude-token\b/.test(r.stderr)) return sure("helper has no claude-token");
  if (r.code !== 0) return unsure("claude-token status failed");
  return parseTokenStatus(r.stdout) ? null : unsure("claude-token status not understood");
}

export async function checkOneSignIn(d: GateDeps): Promise<GateAnswer> {
  if (!oneSignInSwitch(d.env)) return sure("switch off");
  if (!d.chiefExec || !d.agentExec) return sure("no chief account");
  const run = d.run ?? execHelper(HELPER_MS);
  for (const x of [d.chiefExec, d.agentExec]) {
    const why = await statusWhy(x, run);
    if (why) return why;
  }
  const v = await (d.rootClaudeVersion ?? rootClaudeVersionDefault)().catch(() => null);
  // No version (it did not run, did not answer in time, or gave no x.y.z): not known.
  if (v === null || !/^\d+\.\d+\.\d+/.test(v)) return unsure("root Claude not found");
  if (!atLeast(v, ONE_SIGN_IN_MIN_CLAUDE)) return sure(`root Claude below ${ONE_SIGN_IN_MIN_CLAUDE}`);
  return { why: null };
}

export async function probeOneSignIn(d: GateDeps): Promise<{ available: boolean; why: string | null }> {
  const a = await checkOneSignIn(d);
  return { available: a.why === null, why: a.why };
}

export function mintRecordFile(dataDir: string = resolveAppDataDir()): string {
  return join(dataDir, "claude-token.json");
}

export async function readMintRecord(file: string): Promise<MintRecord | null> {
  const r = await readJson<Partial<MintRecord>>(file);
  if (!r || typeof r.mintedAt !== "number" || !r.setOn) return null;
  return {
    mintedAt: r.mintedAt, setOn: { chief: r.setOn.chief === true, agent: r.setOn.agent === true },
    ...(typeof r.off === "string" ? { off: r.off } : {}),
  };
}

// The file is written 0600 (temp + rename, files.ts).
export async function writeMintRecord(file: string, r: MintRecord): Promise<void> {
  await updateJson<MintRecord>(file, r, () => r);
}

let mode = { available: false, active: false };
const changed = new Set<(m: { available: boolean; active: boolean }) => void>();
// A change of the mode calls each listener once (a listener that throws does not stop the others).
export function setOneSignIn(m: { available: boolean; active: boolean }): void {
  const next = { available: m.available, active: m.active };
  const same = next.available === mode.available && next.active === mode.active;
  mode = next;
  if (same) return;
  for (const fn of [...changed]) {
    try { fn({ ...next }); } catch { /* a listener's fault is its own */ }
  }
}
// The wiring (onesignin-wiring.ts) drops the kept status reads on each change. Returns the stop.
export function onOneSignInChange(fn: (m: { available: boolean; active: boolean }) => void): () => void {
  changed.add(fn);
  return () => { changed.delete(fn); };
}
export function oneSignInMode(): { available: boolean; active: boolean } {
  return { ...mode };
}
// The word of `off` for a reason of the gate: a short fixed word, never a token or an e-mail.
const OFF_WORDS: Record<string, string> = {
  "switch off": "switch",
  "no pairing": "no-pairing",
  "helper probe failed": "not-checked",
  "no helper set up": "no-helper",
  "no chief account": "no-chief",
  "no Claude folder of an account": "no-folder",
  "helper has no claude-token": "old-helper",
  [`root Claude below ${ONE_SIGN_IN_MIN_CLAUDE}`]: "old-claude",
};
export function offWord(why: string | null): string {
  return (why !== null && Object.prototype.hasOwnProperty.call(OFF_WORDS, why) ? OFF_WORDS[why] : null) ?? "off";
}

// Puts `off` into the record (a word), or takes it out (null). No record: nothing is written; the
// same value: nothing is written. The other fields stay as they are. The chain of updateJson.
export function markMintRecord(file: string, off: string | null): Promise<void> {
  return onChain(file, async () => {
    const r = await readJson<Record<string, unknown>>(file);
    if (!r || typeof r !== "object" || typeof r.mintedAt !== "number" || !r.setOn) return;
    const has = Object.prototype.hasOwnProperty.call(r, "off");
    if (off === null ? !has : r.off === off) return;
    const next: Record<string, unknown> = { ...r };
    if (off === null) delete next.off;
    else next.off = off;
    await atomicWrite(file, JSON.stringify(next, null, 2));
  });
}

// active = available and a record exists. With a record, the mode goes into it too (R33): not
// active → `off` with the word of `why`; active → no `off`.
export async function refreshOneSignIn(file: string, available: boolean, why: string | null = null): Promise<void> {
  // Not available: the mode at once, before any read (two re-checks at the same time see it).
  if (!available) setOneSignIn({ available: false, active: false });
  const rec = available ? await readMintRecord(file) : await readMintRecord(file).catch(() => null);
  if (available) setOneSignIn({ available: true, active: rec !== null });
  if (!rec) return;
  await markMintRecord(file, available ? null : offWord(why))
    .catch(() => console.warn("[sign-in] the record of the one sign-in was not written"));
}
