// bin/lib/agentjobs.ts — the "jobs" line of `doctor` for a strong install: can the workers'
// account or the second account add cron or at jobs (crontab, at), or keep a user manager of
// their own (a linger file)? The strong set-up lists both accounts in /etc/cron.deny and
// /etc/at.deny; the hosted image writes /etc/cron.allow and /etc/at.allow with root and the
// console's account only. The line reads only these files and the linger folder. It does not see
// a job that is in the spools already (the console's account cannot read them; the root step's
// "jobs" step refuses such a job), and it does not cover other ways to start a process later:
// incron, a user manager of an open session of the account. A login by SSH is the "ssh" line
// (sshLine, below). The reads are a seam, so tests need no real /etc.
import { lstatSync, readFileSync } from "node:fs";

export type FileRead = { text: string } | { missing: true } | { unreadable: string };
export type JobsIo = {
  read: (path: string) => FileRead;
  // Whether the path is there (a link counts), or why that is not known.
  exists: (path: string) => boolean | { unreadable: string };
};

const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" ? code : String(e);
};

export const realJobsIo: JobsIo = {
  read: (path) => {
    try {
      return { text: readFileSync(path, "utf8") };
    } catch (e) {
      return codeOf(e) === "ENOENT" ? { missing: true } : { unreadable: codeOf(e) };
    }
  },
  exists: (path) => {
    try {
      lstatSync(path);
      return true;
    } catch (e) {
      return codeOf(e) === "ENOENT" ? false : { unreadable: codeOf(e) };
    }
  },
};

export const LINGER_DIR = "/var/lib/systemd/linger";
// The drop-in file of sshd that the root step of strong protection writes (its "ssh" step).
export const SSHD_DROPIN = "/etc/ssh/sshd_config.d/choibot-agents.conf";
// The folders where the root step's "ssh" step looks for the sshd program (root's PATH of
// Debian, in its order). The same test here: an SSH server is there when one of them holds sshd.
export const SSHD_DIRS = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"] as const;

// One name per line, the exact line (cron and at compare it with no trim: " name" is another
// name); so a blank line or a comment is never a name. A deny file counts only the lines that end
// with a new line (crontab drops the last character of each line it reads, so a last line without
// one names no account); an allow file counts its last line too (the safe side of each file).
const listed = (text: string, name: string, deny: boolean): boolean =>
  (deny ? text.split("\n").slice(0, -1) : text.split("\n")).some((l) => l === name);

type Use = { use: false } | { use: true; why: string } | { unreadable: string; code: string };

// cron: /etc/cron.allow wins (allowed iff listed); else /etc/cron.deny (denied iff listed);
// else every account. at: the same files of at; with neither file, root only.
export function jobRule(io: JobsIo, tool: "cron" | "at", name: string): Use {
  const allowPath = `/etc/${tool}.allow`;
  const allow = io.read(allowPath);
  if ("unreadable" in allow) return { unreadable: allowPath, code: allow.unreadable };
  if ("text" in allow) return listed(allow.text, name, false) ? { use: true, why: `listed in ${allowPath}` } : { use: false };
  const denyPath = `/etc/${tool}.deny`;
  const deny = io.read(denyPath);
  if ("unreadable" in deny) return { unreadable: denyPath, code: deny.unreadable };
  if ("text" in deny) {
    if (listed(deny.text, name, true)) return { use: false };
    const last = listed(deny.text, name, false);
    return { use: true, why: last ? `listed in ${denyPath} only as its last line, with no new line after it` : `not listed in ${denyPath}` };
  }
  return tool === "cron" ? { use: true, why: `no ${allowPath} and no ${denyPath}` } : { use: false };
}

// The name of a uid in /etc/passwd (the strong set-up makes local accounts), or null.
function nameOf(passwd: string, uid: number): string | null {
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f.length >= 4 && f[0] !== "" && !f[0].startsWith("#") && f[2] === String(uid)) return f[0];
  }
  return null;
}

export type JobsOutcome = { ok: boolean; detail: string; hint?: string };

export const JOBS_HINT =
  "as root: list the agents' accounts in /etc/cron.deny and /etc/at.deny (the root step of strong protection does it), and remove a linger file (loginctl disable-linger <name>)";

// /etc/at.deny of the at package is root:daemon 0640: the console's account cannot read it. With
// no /etc/at.allow the at part then has no answer, and the line says so without a warning. The
// proof is the root step of strong protection: its "jobs" step lists both accounts in that file,
// reads it again as root and prints one result line.
export const AT_NOT_CHECKED =
  "at: not checked here (/etc/at.deny is for root only); the proof is the result line of the \"jobs\" step of the root step (RUNBOOK, \"Close the agents' homes folder\")";

// The line for the accounts' uids (the workers' account first). A file that cannot be read is
// never "ok": the line says "not readable" (the one exception: AT_NOT_CHECKED).
export function jobsLine(uids: readonly number[], io: JobsIo = realJobsIo): JobsOutcome {
  const problems: string[] = [];
  const unreadable = new Set<string>();
  const names: string[] = [];
  let atNotChecked = false;
  const pw = io.read("/etc/passwd");
  if (!("text" in pw)) {
    return { ok: false, detail: `/etc/passwd is not readable${"unreadable" in pw ? ` (${pw.unreadable})` : ""}: the accounts are not known`, hint: JOBS_HINT };
  }
  for (const uid of [...new Set(uids)]) {
    const name = nameOf(pw.text, uid);
    if (name === null) {
      problems.push(`uid ${uid} has no account name in /etc/passwd`);
      continue;
    }
    names.push(name);
    for (const tool of ["cron", "at"] as const) {
      const r = jobRule(io, tool, name);
      if ("unreadable" in r) {
        if (tool === "at" && r.unreadable === "/etc/at.deny" && r.code === "EACCES") atNotChecked = true;
        else unreadable.add(r.unreadable);
      }
      else if (r.use) problems.push(`${name} can add ${tool} jobs (${r.why})`);
    }
    const linger = `${LINGER_DIR}/${name}`;
    const has = io.exists(linger);
    if (has === true) problems.push(`${name} has a linger file (${linger})`);
    else if (has !== false) unreadable.add(LINGER_DIR);
  }
  if (unreadable.size > 0) problems.push(`not readable: ${[...unreadable].join(", ")}`);
  if (problems.length === 0) {
    return { ok: true, detail: `${names.join(" and ")}: ${atNotChecked ? `cannot add cron jobs, no linger file; ${AT_NOT_CHECKED}` : "cannot add cron or at jobs, no linger file"}` };
  }
  return { ok: false, detail: [...problems, ...(atNotChecked ? [AT_NOT_CHECKED] : [])].join("; "), hint: JOBS_HINT };
}

export const SSH_HINT =
  "as root: run the root step of strong protection again (strong-setup, or its --homes step on a hosted server): its \"ssh\" step writes that file and proves it with sshd -T";

// The "ssh" line: the drop-in file of sshd lists the accounts in its one DenyUsers line. It reads
// only that file (sshd -T needs root: the proof is the result line of the root step's "ssh" step).
// With no sshd program in SSHD_DIRS (the root step's test) there is no SSH server to close.
export function sshLine(uids: readonly number[], io: JobsIo = realJobsIo, path = SSHD_DROPIN): JobsOutcome {
  const pw = io.read("/etc/passwd");
  if (!("text" in pw)) return { ok: false, detail: "/etc/passwd is not readable: the accounts are not known", hint: SSH_HINT };
  const names: string[] = [];
  for (const uid of [...new Set(uids)]) {
    const name = nameOf(pw.text, uid);
    if (name === null) return { ok: false, detail: `uid ${uid} has no account name in /etc/passwd`, hint: SSH_HINT };
    names.push(name);
  }
  const f = io.read(path);
  if ("unreadable" in f) return { ok: false, detail: `${path} is not readable (${f.unreadable})`, hint: SSH_HINT };
  if ("missing" in f) {
    if (SSHD_DIRS.every((d) => io.exists(`${d}/sshd`) === false)) return { ok: true, detail: `no sshd in ${SSHD_DIRS.join(", ")}: no SSH server` };
    return { ok: false, detail: `no ${path}: sshd may let ${names.join(" and ")} log in`, hint: SSH_HINT };
  }
  const words = /^DenyUsers( [^\s]+)+\n$/.test(f.text) ? f.text.trim().split(" ").slice(1) : null;
  const lacks = words === null ? names : names.filter((n) => !words.includes(n));
  if (lacks.length > 0) return { ok: false, detail: `${path} is not one DenyUsers line with ${lacks.join(" and ")}`, hint: SSH_HINT };
  return { ok: true, detail: `${path} denies ${names.join(" and ")} (the proof with sshd -T is the root step's "ssh" line)` };
}
