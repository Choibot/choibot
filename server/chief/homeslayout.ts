// server/chief/homeslayout.ts — the layout of the agents' homes folder (AGENT_HOME_ROOT). Pure:
// no import of the chief modules (hardened.ts imports this file).
//
// AGENT_HOME_ROOT holds the homes. With the second account (CHIEF_PERSISTENT_UID, chiefaccount.ts)
// the persistent agents live in AGENT_HOME_ROOT/chief, and AGENT_HOME_ROOT is root's, the shared
// group, 2750, with the entries that the set-up makes. The 3770 of an older set-up is accepted,
// and the Server page asks for the set-up step.
// With one account the homes are right in AGENT_HOME_ROOT, which stays 3770.
import { dirname } from "node:path";

export type HomesMode = "ok" | "older" | "wrong";

// THE rule for the mode of AGENT_HOME_ROOT (the strong check of hardened.ts, `doctor` through it,
// and homesLayoutProblem). "older": the layout of an older set-up; strong, and the Server page
// asks for the set-up step.
export function homesRootMode(mode: number, twoAccount: boolean): HomesMode {
  const m = mode & 0o7777;
  if (!twoAccount) return m === 0o3770 ? "ok" : "wrong";
  return m === 0o2750 ? "ok" : m === 0o3770 ? "older" : "wrong";
}

export const homesRootWant = (twoAccount: boolean): string => (twoAccount ? "2750" : "3770");

// What lstat gives of one entry (never followed).
export type LayoutStat = { uid: number; gid: number; mode: number; link: boolean; dir: boolean };
export type HomesProblem = { path: string; why: string };

// The entries of AGENT_HOME_ROOT with two accounts, and who owns each (root, the console, or the
// workers' account): the set-up makes them (bin/lib/strong-root.ts). .headless is the workers'
// folder of the agents with no terminal (the helper's HEADLESS_DIR). Also allowed: cron-master
// (the console's: the home of the retired cron master on an older install) and lost+found (root's:
// a homes folder that is a file system of its own). Any other entry is a problem.
export type HomesOwner = "root" | "console" | "agent";
export const HOMES_ENTRIES: Readonly<Record<string, HomesOwner>> = {
  clones: "root", chief: "root", uploads: "console", settings: "console", "cron-spool": "console",
  ".headless": "agent", "cron-master": "console", "lost+found": "root",
};
// The uid that must own an entry of `owner`: null when that account is not known.
export const ownerUid = (owner: HomesOwner, ids: { consoleUid: number; agentUid: number | null }): number | null =>
  owner === "root" ? 0 : owner === "console" ? ids.consoleUid : ids.agentUid;

// The local accounts (/etc/passwd, /etc/group: the set-up makes local accounts).
export type AccountFiles = { passwd: string; group: string };
const fields = (text: string, n: number): string[][] =>
  text.split("\n").map((l) => l.split(":")).filter((f) => f.length >= n && f[0] !== "" && !f[0].startsWith("#"));
const passwdOf = (f: AccountFiles, uid: number): { name: string; gid: number } | null => {
  const e = fields(f.passwd, 4).find((x) => x[2] === String(uid));
  return e && /^\d+$/.test(e[3]) ? { name: e[0], gid: Number(e[3]) } : null;
};
// The group of the second account's folders (`gid`) must be that account's own group, and the
// workers' account must not be in it. null: no problem, or no entry to compare.
export function chiefGroupProblem(f: AccountFiles, gid: number, chiefUid: number | null, workerUid: number | null): string | null {
  const worker = workerUid === null ? null : passwdOf(f, workerUid);
  if (worker !== null) {
    const line = fields(f.group, 4).find((x) => x[2] === String(gid));
    if (worker.gid === gid || (line !== undefined && line[3].split(",").includes(worker.name))) {
      return `the workers' account (uid ${workerUid}) is in its group (gid ${gid})`;
    }
  }
  const chief = chiefUid === null ? null : passwdOf(f, chiefUid);
  if (chief !== null && chief.gid !== gid) return `group gid ${gid}, want the group of the second account (gid ${chief.gid})`;
  return null;
}

const octal = (mode: number): string => (mode & 0o7777).toString(8).padStart(4, "0");
// A path without its trailing "/" ("/" stays): lstat must see the last entry itself.
export const noTrailingSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") || "/" : p);
const errCode = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : e instanceof Error ? e.message : String(e);
};

// `dir` and each folder above it, up to "/".
function chain(dir: string): string[] {
  const out = [dir];
  for (let d = dir; dirname(d) !== d; d = dirname(d)) out.push(dirname(d));
  return out;
}

// The first problem of the homes layout, or null. `root` is AGENT_HOME_ROOT as the settings give
// it, `real` its real path, `chiefDir` the second account's folder in `real`. A problem is:
// - a link, in the path of the settings (strong-setup refuses a link there and the helper resolves
//   the real path) or in the real path (a change after the realpath);
// - an owner that is not root;
// - "other" write on any folder;
// - `real` not in its rule (homesRootMode), and group write on any folder above it;
// - `chiefDir` with the group of `real`, or (with `accounts`) a group that chiefGroupProblem refuses;
// - (with `entries`) an entry of `real` that is not in HOMES_ENTRIES, or not a real folder of its
//   owner (`consoleUid` for the console's entries, `agentUid` for the workers' entry; with no
//   `agentUid` that entry is a problem).
// A `chiefDir` that does not exist yet is no problem: nothing lives there.
export function homesLayoutProblem(o: {
  root: string; real: string; chiefDir: string; lstat: (p: string) => LayoutStat;
  entries?: { readdir: (p: string) => string[]; consoleUid: number; agentUid: number | null };
  accounts?: { files: AccountFiles; chiefUid: number | null; workerUid: number | null };
}): HomesProblem | null {
  const read = (p: string): LayoutStat | HomesProblem => {
    try { return o.lstat(p); } catch (e) { return { path: p, why: `unreadable (${errCode(e)})` }; }
  };
  const isProblem = (s: LayoutStat | HomesProblem): s is HomesProblem => "why" in s;
  const root = noTrailingSlash(o.root);

  const chief = read(o.chiefDir);
  if (isProblem(chief)) {
    if (!chief.why.includes("ENOENT")) return chief;
  } else {
    if (chief.link) return { path: o.chiefDir, why: "a link" };
    if (chief.uid !== 0) return { path: o.chiefDir, why: `owner uid ${chief.uid}, want root` };
    if (chief.mode & 0o002) return { path: o.chiefDir, why: `mode ${octal(chief.mode)}, others can write` };
  }
  let realGid: number | null = null;
  for (const p of chain(o.real)) {
    const s = read(p);
    if (isProblem(s)) return s;
    if (s.link) return { path: p, why: "a link" };
    if (s.uid !== 0) return { path: p, why: `owner uid ${s.uid}, want root` };
    if (s.mode & 0o002) return { path: p, why: `mode ${octal(s.mode)}, others can write` };
    if (p === o.real) {
      realGid = s.gid;
      if (homesRootMode(s.mode, true) !== "ok") return { path: p, why: `mode ${octal(s.mode)}, want ${homesRootWant(true)}` };
    } else if (s.mode & 0o020) {
      return { path: p, why: `mode ${octal(s.mode)}, its group can write` };
    }
  }
  if (!isProblem(chief)) {
    if (realGid !== null && chief.gid === realGid) return { path: o.chiefDir, why: `the workers' group (gid ${realGid})` };
    const a = o.accounts;
    const why = a ? chiefGroupProblem(a.files, chief.gid, a.chiefUid, a.workerUid) : null;
    if (why !== null) return { path: o.chiefDir, why };
  }
  if (o.entries) {
    let names: string[];
    try { names = o.entries.readdir(o.real); } catch (e) { return { path: o.real, why: `unreadable (${errCode(e)})` }; }
    for (const name of [...names].sort()) {
      const path = `${o.real}/${JSON.stringify(name).slice(1, -1)}`;
      const owner = Object.hasOwn(HOMES_ENTRIES, name) ? HOMES_ENTRIES[name] : undefined;
      if (owner === undefined) return { path, why: "an entry that the set-up does not make" };
      const s = read(`${o.real}/${name}`);
      if (isProblem(s)) return { path, why: s.why };
      if (s.link || !s.dir) return { path, why: s.link ? "a link" : "not a folder" };
      const want = ownerUid(owner, o.entries);
      const who = owner === "root" ? "root" : owner === "console" ? `the console (uid ${want})` : want === null ? "the workers' account (no uid known)" : `the workers' account (uid ${want})`;
      if (s.uid !== want) return { path, why: `owner uid ${s.uid}, want ${who}` };
    }
  }
  if (root !== o.real) {
    for (const p of chain(root)) {
      const s = read(p);
      if (!isProblem(s) && s.link) return { path: p, why: "a link" };
    }
  }
  return null;
}
