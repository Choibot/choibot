// bin/lib/strong-root.ts — root's part of `strong-setup` (bin/lib/strong.ts): the check of the
// facts, the plan and its run. ONE file that imports Node's own modules only (no other file of the
// repo, no package, no loader), so that root can run it with plain Node from a root copy of a
// release (Node runs TypeScript that has types only: the release's Node is 24):
//
//   cd <copy> && env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin <copy>/node/bin/node \
//     <copy>/app/bin/lib/strong-root.ts --user <console user> --app <its running code folder> [--dry-run | --write-list]
//
// With --homes it runs only the set-up step of the agents' homes folder (homesPlan; deploy/RUNBOOK.md,
// "Close the agents' homes folder"), on a server that already runs strong protection with the
// second account. With --write-list (in place of --dry-run) it prints what the plan writes, as one
// JSON line (planWrites), and changes nothing: the updater records these paths before the run.
//
// This is the update of the root parts (H4). Root's updater has verified the release, extracted it
// a second time into a folder of its own (<copy>), and stopped the console. Then this file:
//   - refuses to run unless it is root, the environment is exactly PATH=<that path> (so no
//     NODE_OPTIONS), Node has no option, Node is <copy>/node/bin/node and the working folder is in
//     <copy> (processRefusal);
//   - refuses a copy unless every folder from <copy> up to / is a real folder of root that no other
//     account can write, and the files it takes from it are root's (copyRefusal);
//   - reads the facts as the console user, from the RUNNING code (--print-facts), through a pipe
//     with a size cap and a time limit (readFacts). They are data: the strict shape of checkFacts,
//     and a fact that points into the copy, /etc, /usr, root's state folder or another folder of
//     the system is refused (factRefusal);
//   - runs the plan of a root copy (strongPlan with `copy`): the console must not run; it installs
//     no package and changes no account and no group; Node, gh and the exec helper come from the
//     copy (root reads root's files); no restart: the updater starts the console after.
// Root's process reads no file outside the copy (the module loader stops at <copy>/app/package.json)
// but the folders of root that the plan looks at (the homes' folder), and it makes no network
// call: it imports no network module, and the plan of a root copy runs no apt-get.
//
// bin/lib/strong.ts holds the console user's half (the facts) and the command of a checkout or of
// an archive install (strong-setup --user …, through tsx); it imports this file. The names below are
// copies of the product's (server/brand.ts, server/names.mjs, server/agents/terminal.ts,
// server/chief/chiefids.ts): strong-root.test.ts fails when one of them differs.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ------------------------------------------------------------------ the names

// The names of a new install (server/brand.ts DISPLAY_NAME, server/names.mjs NEW_NAMES): this
// set-up is for a new install only.
export const PRODUCT = "ChoiBot";
export const NAMES = { dataDir: "choibot", dtachDir: "choibot-dtach", cliEntry: "bin/choibot.ts", unit: "choibot.service" } as const;
// The env keys that reach the helper: SUDO_ENV_KEEP of server/agents/terminal.ts on a new install,
// then its product keys with the old prefix (server/names.mjs OLD_NAMES.envPrefix: an agent of an
// old install). The sudoers line, in this order.
const KEEP_NEW = [
  "CHOIBOT_AGENT_ID", "CHOIBOT_AGENT_PASS", "PORT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "TERM", "LANG",
  "CHOIBOT_WIDGET_DIR", "CHOIBOT_CRON_SPOOL", "CRON_DATA_DIR", "TZ",
];
const NEW_PREFIX = "CHOIBOT_";
const OLD_PREFIX = "CHOIBOT_";
// A Set: in the public tree both prefixes are the new one, and no key may come twice.
export const SUDO_KEEP: readonly string[] = [...new Set([
  ...KEEP_NEW, ...KEEP_NEW.filter((k) => k.startsWith(NEW_PREFIX)).map((k) => `${OLD_PREFIX}${k.slice(NEW_PREFIX.length)}`),
])];
// The fixed ids of the persistent agents (server/chief/chiefids.ts isChiefId): the fleet master,
// the Coordinator and a lead run as the second account.
export const chiefId = (id: string): boolean => id === "fleet-master" || id === "coordinator" || /^lead-[a-z0-9][a-z0-9-]{0,31}$/.test(id);

// The PATH of root's run and of each command it starts.
export const FIXED_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const ROOT_ENV = { PATH: FIXED_PATH, LANG: "C.UTF-8", DEBIAN_FRONTEND: "noninteractive" };

// ------------------------------------------------------------------ the facts

export type StrongFacts = {
  user: string; uid: number; home: string;
  // An install with the old names (server/names.mjs): refused.
  legacy: boolean;
  // The checkout (the app folder of the install line) and its settings file.
  app: string; envFile: string;
  // The console's private folders: each one 0700, the console user's own.
  privateDirs: string[];
  // Files of the install folder that hold the output of the install: 0600.
  privateFiles: string[];
  widgetsDir: string; workspace: string;
  // AGENT_WORKTREE_ROOT when it is a full path; else the worktrees are inside each repo.
  worktreeRoot: string | null;
  // Where the console keeps its agent records, and the Claude folder of the console user: a
  // file in either one means that agents ran on this server.
  agentDataDir: string; claudeDir: string;
  // The real files of the tools (symbolic links followed); null: not found.
  nodeDir: string; claude: string | null; gh: string | null; dtach: string | null;
  // The console's systemd user unit (server/names.mjs): the check finds its process.
  unit: string;
  // The records of the persistent agents (the fleet master, the Coordinator, the leads): id and
  // cwd. One whose cwd is in AGENT_HOME_ROOT but not in its second account's folder ran as the
  // workers' account (the old layout): the set-up stops.
  persistent: { id: string; cwd: string }[];
};

export const RECORDS_MAX = 64;

// A user name as useradd makes it, and a path that root may write into a config or an argv:
// absolute, normal (no "." or ".." part, no double or end slash), plain characters only.
export const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const UNIT_RE = /^[A-Za-z0-9_.@-]{1,64}\.service$/;
const PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
export const okPath = (p: unknown): p is string =>
  typeof p === "string" && PATH_RE.test(p) && posix.normalize(p) === p && !p.endsWith("/") && !p.split("/").some((part) => part === "." || part === "..");

export type Who = { user: string; uid: number; home: string };

// The facts as root may use them, or why not: a refusal names the field, never a value. The
// user, its uid and its home are root's own (`who`); the facts must name the same user.
export function checkFacts(raw: unknown, who: Who): StrongFacts | { refused: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { refused: "the facts are not an object" };
  const f = raw as Record<string, unknown>;
  if (typeof f.user !== "string" || !USER_RE.test(f.user)) return { refused: "user" };
  if (f.user !== who.user) return { refused: `user: the facts are of another user than ${who.user}` };
  if (typeof f.legacy !== "boolean") return { refused: "legacy" };
  for (const k of ["app", "envFile", "widgetsDir", "workspace", "agentDataDir", "claudeDir", "nodeDir"] as const) if (!okPath(f[k])) return { refused: k };
  for (const k of ["worktreeRoot", "claude", "gh", "dtach"] as const) if (f[k] !== null && !okPath(f[k])) return { refused: k };
  for (const k of ["privateDirs", "privateFiles"] as const) {
    const v = f[k];
    if (!Array.isArray(v) || v.length > 32 || !v.every(okPath)) return { refused: k };
  }
  if ((f.privateDirs as string[]).length === 0) return { refused: "privateDirs" };
  if (typeof f.unit !== "string" || !UNIT_RE.test(f.unit)) return { refused: "unit" };
  const pr = f.persistent;
  if (!Array.isArray(pr) || pr.length > RECORDS_MAX || !pr.every((r) => r && typeof r === "object" && typeof r.id === "string" && chiefId(r.id) && okPath(r.cwd))) return { refused: "persistent" };
  const s = (k: string) => f[k] as string;
  const n = (k: string) => f[k] as string | null;
  return {
    user: who.user, uid: who.uid, home: who.home, legacy: f.legacy as boolean,
    app: s("app"), envFile: s("envFile"), privateDirs: [...(f.privateDirs as string[])], privateFiles: [...(f.privateFiles as string[])],
    widgetsDir: s("widgetsDir"), workspace: s("workspace"), worktreeRoot: n("worktreeRoot"), agentDataDir: s("agentDataDir"), claudeDir: s("claudeDir"),
    nodeDir: s("nodeDir"), claude: n("claude"), gh: n("gh"), dtach: n("dtach"),
    unit: s("unit"), persistent: (pr as { id: string; cwd: string }[]).map((r) => ({ id: r.id, cwd: r.cwd })),
  };
}


// ------------------------------------------------------------------- the plan

// What root sets up, beside the facts. Each one has a fixed default.
export type StrongOpts = {
  agentUser: string; group: string;
  // AGENT_HOME_ROOT: root's, the group's, 2750 (only root adds an entry), under a root folder the
  // agent cannot write.
  homesRoot: string;
  // AGENT_DTACH_DIR, kept across a reboot by a tmpfiles.d line.
  dtachDir: string;
  // A root-owned copy of the tools both accounts run (Node, claude, gh, dtach).
  toolsDir: string;
  helper: string; helperConf: string; sudoers: string; tmpfiles: string;
  // The second account (its own user group of the same name), its socket folder
  // (AGENT_CHIEF_DTACH_DIR) and the tmpfiles.d file that makes that folder at each boot.
  chiefUser: string; chiefDtachDir: string; chiefTmpfiles: string;
  // The drop-in file of sshd that denies an SSH login to both agent accounts; the folders where
  // sshd may be (space-separated); sshd's main config and its privilege separation folder; the
  // backup file for an old drop-in with another text.
  sshDropin: string; sshdDirs: string; sshdConfig: string; sshdPrivsep: string; sshdBackup: string;
  // The person accepts a server where agents already ran (no "fresh" step).
  acceptUsed?: boolean;
};

// The set-up is for a new install only, so its names are the new names (server/names.mjs).
export const STRONG_DEFAULTS: StrongOpts = {
  agentUser: `${NAMES.dataDir}-agent`, group: `${NAMES.dataDir}-shared`,
  homesRoot: `/srv/${NAMES.dataDir}/agent-homes`, dtachDir: `/run/${NAMES.dtachDir}`,
  toolsDir: `/usr/local/lib/${NAMES.dataDir}`,
  helper: "/usr/local/bin/choibot-agent-exec", helperConf: "/etc/choibot-agent-exec.conf",
  sudoers: "/etc/sudoers.d/choibot-agent-exec", tmpfiles: `/etc/tmpfiles.d/${NAMES.dtachDir}.conf`,
  chiefUser: `${NAMES.dataDir}-chief`, chiefDtachDir: `/run/${NAMES.dtachDir}-chief`,
  chiefTmpfiles: `/etc/tmpfiles.d/${NAMES.dtachDir}-chief.conf`,
  // The same path as SSHD_DROPIN of agentjobs.ts, and the same folders as its SSHD_DIRS (doctor's
  // "ssh" line; a test pins both).
  sshDropin: "/etc/ssh/sshd_config.d/choibot-agents.conf",
  sshdDirs: "/usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin",
  sshdConfig: "/etc/ssh/sshd_config", sshdPrivsep: "/run/sshd",
  sshdBackup: "/var/backups/choibot-agents-sshd.conf.old",
};

// The folder of the second account's homes in AGENT_HOME_ROOT (server/chief/chiefaccount.ts).
export const chiefHomes = (o: StrongOpts): string => `${o.homesRoot}/chief`;
// The second account's own temp folder (the helper's CHIEF_TMP_DIR): its TMPDIR.
export const chiefTmpDir = (o: StrongOpts): string => `/home/${o.chiefUser}/.tmp`;

// One thing root does. run: a command (argv, no shell), as root or as `as`; `unless`: a command
// whose success means the state is there already; `fail`: the plain words when it fails. write:
// a file of root with its owner and mode. dir: a folder in a folder that the agents can write
// (ensureSharedDir); exact: the folder must then be exactly that, with no access list entry
// beyond the base ones, or the plan stops; writes: its rows of the write list, when they are not
// the one row of a folder that root makes (dirWrites). env: keys of the console's settings file
// (read and written as `as`).
export type DirAction = { dir: string; owner: string; group: string; mode: number; exact?: true; writes?: readonly Write[] };
// strays: each entry of that folder that the set-up does not make, or that is not a real folder of
// its owner (HOMES_ENTRIES; `owner` is the console user, `agent` the workers' account), moves into
// a new folder of root (moveStrays). layout: the layout check of the homes folder
// (homesLayoutProblem), as the console runs it.
export type StraysAction = { strays: string; owner: string; agent: string };
export type LayoutAction = { layout: string; consoleUser: string; chiefUser: string; agentUser: string };
// changes: when it runs (not skipped by `unless`), the console's process must start again (a new
// group of the console user). say: its output is printed. sessions: when it runs (a write: when its
// text differs from the file's, by cmp), the helper or its config changes, and SESSIONS_MARK is "1"
// in each later action. writes: what it writes (planWrites).
export type Action =
  | { run: string[]; as?: string; unless?: string[]; fail?: string; say?: true; changes?: true; sessions?: true; writes?: readonly Write[] }
  | { write: string; text: string; mode: number; owner: string; group: string; check?: string[]; sessions?: true }
  | DirAction
  | StraysAction
  | LayoutAction
  | { env: Record<string, string>; as: string }
  // A check that these keys can be written into the console's settings so that systemd reads them
  // (settingsText), before any change. Nothing is written.
  | { settingsCheck: Record<string, string>; as: string };
export type Step = { id: string; why: string; actions: Action[] };

// What an action writes: the list that an update records before a run, and puts back on its way
// back (--write-list). The kinds: whole (a file written in full), folder (a folder made), meta (an
// owner, a group or a mode), keys (keys of a settings file or a git file), acl (the access lists of
// a tree), tree (a folder or file that the plan puts in place by a rename), strays (the entries
// that move out of a folder), effect (a command whose result is outside the files of the plan: a
// unit, a folder that systemd makes), lines (lines added to a system file), backup (a copy of an
// old file, which stays; a later copy gets the next free number, `.1` to `.999`, and stays too),
// temp (a name that an action makes next to its target and removes or renames before it ends: a
// stop of the run can leave it there); account and package only in a first set-up. as: the account
// that writes and that puts the path back (root, or the account the action runs as); root only
// where no other account controls a part of the path: a folder that root makes in a folder that
// another account may write names the owner of that folder (dirWrites). path: absolute, or `unit:<name>`,
// `user:<name>`, `group:<name>`, `package:<name>`; a temp path is a pattern: its last part may hold
// one `*` (any text with no "/": the random part of a mktemp name).
export type WriteKind = "whole" | "folder" | "meta" | "keys" | "acl" | "tree" | "strays" | "effect" | "lines" | "backup" | "temp" | "account" | "package";
// The kinds of a plan from a root copy (and of --homes): it changes no account and no package.
export const COPY_KINDS: readonly WriteKind[] = ["whole", "folder", "meta", "keys", "acl", "tree", "strays", "effect", "lines", "backup", "temp"];
export type Write = { path: string; kind: WriteKind; as: string };
// The commands of a run action that need no declaration: they only read.
export const READ_ONLY_RUNS: readonly string[] = ["test", "getent", "id", "stat"];
type RunAction = Extract<Action, { run: string[] }>;
const wr = (path: string, kind: WriteKind, as = "root"): Write => Object.freeze({ path, kind, as });
// The writes of a run action (or of a dir action: dirWrites). They are not an enumerable key: the
// other keys of the action (its command, unless, fail, ...) stay as they are for each reader and
// each test of whole actions. The list and each row are frozen: some actions share one list (the
// git file, the Node tree).
function writes<A extends RunAction | DirAction>(a: A, w: readonly Write[]): A {
  w.forEach((x) => Object.freeze(x));
  return Object.defineProperty(a, "writes", { value: Object.freeze(w), enumerable: false, writable: true, configurable: true });
}
// The same writes for each action of a list (a copy of one file is a few run actions).
function writesAll(acts: Action[], w: readonly Write[]): Action[] {
  for (const a of acts) {
    if (!("run" in a)) throw new Error("Only a run action declares its writes.");
    writes(a, w);
  }
  return acts;
}
// A check: a run action that writes nothing.
const check = <A extends RunAction>(a: A): A => writes(a, []);
// A file that a copy puts in place (copyAsUser, fromRootCopy): the file, and its new name next to it.
const placed = (dest: string, kind: WriteKind): Write[] => [wr(dest, kind), wr(`${dest}.new`, "temp")];
// The temp name of a shell script ($d/.strong-*): the folder of a path as the shell cuts it (${p%/*}).
const shellDir = (p: string): string => p.slice(0, p.lastIndexOf("/"));

// The settings keys the plan writes. The agent uid is known only after the account exists: the
// plan gives this mark, and `apply` puts the number in.
export const AGENT_UID_MARK = "<uid of the agent account>";
// The same for the second account: in the settings and in the helper's config.
export const CHIEF_UID_MARK = "<uid of the second account>";
// In an argv: "1" when this run changed the console's settings or added a group to the console
// user, else "0" (the restart step needs no restart then, unless the user manager lacks the group).
export const CHANGED_MARK = "<changed in this run>";
// "1" when an action with `sessions` ran before, else "0".
export const SESSIONS_MARK = "<helper changed in this run>";

const SHARED_TOOLS_PATH = (o: StrongOpts) => [`${o.toolsDir}/bin`, `${o.toolsDir}/node/bin`, "/usr/local/bin", "/usr/bin", "/bin"].join(":");

// The core limit of the helper. The kernel gives the memory of a program that crashes to a crash
// reporter (a pipe in kernel.core_pattern) even when its core limit is 0, the limit that sudo gives
// to each command; only a limit of exactly 1 byte stops that, and a core file too. The option is of
// the helper: the crash reporter of the server works as before for every other program.
export const CORE_COMMENT = "# A core limit of 1 byte: the memory of an agent that crashes goes to no program and no file.";
export const coreLine = (o: Pick<StrongOpts, "helper">): string => `Defaults!${o.helper} rlimit_core=1`;
// Does sudo here know that option? Its NEWS names 1.9.9 as the first version (the manual says 1.8.7);
// the real visudo decides: it reads the text ($1) on its stdin and writes nothing.
export const CORE_KNOWN_SH = 'printf "%s\\n" "$1" | visudo -cf - >/dev/null 2>&1';
const visudoReads = (text: string): string[] => ["sh", "-c", CORE_KNOWN_SH, "sh", text];
const coreKnown = (o: StrongOpts): string[] => visudoReads(coreLine(o));
// No limit stops a socket ("@" in kernel.core_pattern): the new helper then refuses each start of
// Claude, so the set-up stops before it changes anything. The shell reads that one file only.
export const CORE_SOCKET_SH = 'if IFS= read -r p < /proc/sys/kernel/core_pattern; then case "$p" in "@"*) exit 1 ;; esac; fi';
const noCoreSocket: string[] = ["sh", "-c", CORE_SOCKET_SH];
const CORE_SOCKET = "kernel.core_pattern starts with \"@\": an agent that crashes would give its memory to a socket, and no limit stops that. Change kernel.core_pattern first.";
const CORE_NOT_KNOWN = "visudo did not take the option rlimit_core: sudo is older than 1.9.9, or visudo is not on the PATH of root (look in /usr/sbin). Without it, an agent that crashes could give its memory to another program.";
// The text of a sudoers file with the core line: the two lines at its end when the line is not
// there, every other byte as it was. The comment goes between a last line of the owner and the
// core line, so a "\\" at the end of that line joins the comment, not the option.
export function sudoersWithCore(text: string, o: Pick<StrongOpts, "helper">): string {
  if (text.split("\n").includes(coreLine(o))) return text;
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${CORE_COMMENT}\n${coreLine(o)}\n`;
}
// The proof by the helper itself, as the console starts it: `core-check` lets a small test program
// crash and looks where its memory went. A failure shows the helper's line below these words. It
// makes one empty folder of that account in /tmp and removes it: a check, with no row in the write list.
const coreChecks = (o: StrongOpts, u: string): Action[] => [o.agentUser, o.chiefUser].map((account) => check({
  run: ["sudo", "-n", "-u", account, o.helper, "core-check"], as: u, fail: `A crash of a program of ${account} could give its memory to another program or to a file.`,
}));
const CORE_WHY = "a crash of a program of either account gives its memory to no program and no file";

// The helper's sudoers lines: the console user runs the helper as the agent user, and only the
// env keys of SUDO_KEEP reach it (both spellings, as deploy/choibot-agent-exec.sudoers.example).
// No input or output log for the helper: `claude-token set` reads the token on stdin.
export function sudoersText(user: string, o: StrongOpts): string {
  const keep = SUDO_KEEP;
  return [
    `# ${o.sudoers} — written by \`strong-setup\` of ${PRODUCT}. The console runs its agents through`,
    "# the exec helper as the agent account; only these env keys reach the helper.",
    `${user} ALL=(${o.agentUser}) NOPASSWD: ${o.helper}`,
    "# The second account: the fleet master, the leads and the Coordinator.",
    `${user} ALL=(${o.chiefUser}) NOPASSWD: ${o.helper}`,
    `Defaults!${o.helper} env_keep += "${keep.join(" ")}"`,
    `Defaults!${o.helper} !log_input, !log_output`,
    CORE_COMMENT,
    coreLine(o),
    "",
  ].join("\n");
}

// The folder of the services' programs (the helper's SERVICES_DIR and the console's): next to the
// homes folder, in the folder of root.
export const servicesDirOf = (o: StrongOpts): string => `${dirname(o.homesRoot)}/services`;

export function helperConfText(f: StrongFacts, o: StrongOpts): string {
  return [
    `# ${o.helperConf} — written by \`strong-setup\` of ${PRODUCT} (see deploy/choibot-agent-exec.conf.example).`,
    `DTACH_DIR=${o.dtachDir}`,
    `DTACH_BIN=${o.toolsDir}/bin/dtach`,
    `WORKTREE_ROOT=${f.worktreeRoot ?? f.workspace}`,
    `WORKSPACE_DIR=${f.workspace}`,
    `AGENT_HOME_ROOT=${o.homesRoot}`,
    `SERVICES_DIR=${servicesDirOf(o)}`,
    `AGENT_PATH=${SHARED_TOOLS_PATH(o)}`,
    `AGENT_UID=${AGENT_UID_MARK}`,
    `CHIEF_UID=${CHIEF_UID_MARK}`,
    `CHIEF_DTACH_DIR=${o.chiefDtachDir}`,
    `CHIEF_TMP_DIR=${chiefTmpDir(o)}`,
    `CHIEF_TSCONFIG=${f.app}/tsconfig.json`,
    `HEADLESS_DIR=${headlessDirOf(o)}`,
    `CHIEF_HEADLESS_DIR=${chiefHeadlessDirOf(o)}`,
    "",
  ].join("\n");
}

// The helper's config with these keys set (`--homes`: root's own file, read by root). Each key's
// first line takes the new value and its other lines go; a missing key is added at the end. Every
// other line stays as it is. A key's line is found as the helper's load_conf reads it: spaces
// before the key and around "=" count, a final carriage return goes.
const CONF_KEY = /^[ \t\v\f\r]*([A-Z_][A-Z0-9_]*)[ \t\v\f\r]*=/;
export function confWithKeys(text: string, set: Record<string, string>): string {
  const done = new Set<string>();
  const out: string[] = [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const l of lines) {
    const key = CONF_KEY.exec(l.replace(/\r$/, ""))?.[1];
    const k = key !== undefined && Object.hasOwn(set, key) ? key : undefined;
    if (k === undefined) { out.push(l); continue; }
    if (done.has(k)) continue;
    done.add(k);
    out.push(`${k}=${set[k]}`);
  }
  for (const [k, v] of Object.entries(set)) if (!done.has(k)) out.push(`${k}=${v}`);
  return `${out.join("\n")}\n`;
}

// What only root sees of the old layout: the homes of the persistent agents directly in
// AGENT_HOME_ROOT (not in its chief folder) that are real folders of the console user (the
// console made them: prepareHome). An entry of another owner there is not a home of the
// console, and an agent can make one: it never stops the set-up.
export type RootFacts = { oldHomes: string[] };
export function findOldHomes(o: StrongOpts, consoleUid: number, lstat: (p: string) => Stats = lstatSync): string[] {
  return ["fleet-master", "coordinator", "leads"].map((n) => `${o.homesRoot}/${n}`).filter((p) => {
    try { const st = lstat(p); return st.isDirectory() && !st.isSymbolicLink() && st.uid === consoleUid; } catch { return false; }
  });
}

// The stop of the old layout (the lead's condition 7): persistent agents that ran as the
// workers' account. Their move to the second account is not built yet; the set-up never leaves
// them where they are while the second account is on. Null: none.
export function oldLayoutRefusal(f: Pick<StrongFacts, "persistent">, o: StrongOpts, r: RootFacts): string | null {
  const inDir = (p: string, d: string) => p === d || p.startsWith(`${d}/`);
  const recs = f.persistent.filter((x) => inDir(x.cwd, o.homesRoot) && !inDir(x.cwd, chiefHomes(o))).map((x) => `${x.id} in ${x.cwd}`);
  const found = [...recs, ...r.oldHomes.map((h) => `the folder ${h}`)];
  if (found.length === 0) return null;
  return `The fleet master, a lead or the Coordinator ran on this server as the workers' account (${found.join("; ")}). ` +
    "The move of these agents to their own account is not built yet, so this set-up stops here. Nothing was changed.";
}

// Why the plan cannot be made for these facts, in plain words; null when it can.
// From a root copy (`fromCopy`), the tools of the facts are not used (strongPlan).
export function strongRefusal(f: StrongFacts, fromCopy = false): string | null {
  if (f.legacy) return `This ${PRODUCT} keeps the names of an old install. Strong protection by this set-up is for a new server only.`;
  if (f.uid === 0 || f.user === "root") return `The console must run as its own user, not as root.`;
  const inHome = (p: string) => { const r = relative(f.home, p); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
  for (const [what, p] of [["code", f.app], ["workspace", f.workspace], ["widget folder", f.widgetsDir]] as const) {
    if (inHome(p)) return `The ${what} of ${PRODUCT} (${p}) is inside the home of ${f.user}. The agents must reach it, and never the home: install with CHOIBOT_HOME and --workspace outside the home (for example /opt and /srv).`;
  }
  for (const [what, p] of [["Claude Code", f.claude], ["dtach", f.dtach]] as const) {
    if (p === null && !fromCopy) return `${what} is not on this server. Run the install line first.`;
  }
  return null;
}

// Root copies one file that the console user names: the user reads it (so a link there gives
// nothing more than the user's own rights), root writes it into a root folder.
// sessions: the new file gets its owner and mode first, and counts as a change of the helper
// (SESSIONS_MARK) when its bytes differ from the file in place; the same bytes: no rename, the new
// file goes, the owner and the mode are set on the file in place.
function copyAsUser(user: string, src: string, dest: string, mode = "0755", sessions = false): Action[] {
  const read: Action = { run: ["sh", "-c", 'runuser -u "$1" -- cat -- "$2" > "$3"', "sh", user, src, `${dest}.new`], fail: `${user} cannot read ${src}.` };
  if (!sessions) return [read, { run: ["chown", "root:root", `${dest}.new`] }, { run: ["chmod", mode, `${dest}.new`] }, { run: ["mv", "-f", `${dest}.new`, dest] }];
  return [
    read,
    { run: ["chown", "root:root", "--", `${dest}.new`] },
    { run: ["chmod", mode, "--", `${dest}.new`] },
    { run: ["mv", "-f", "-T", "--", `${dest}.new`, dest], unless: ["sh", "-c", SAME_FILE, "sh", `${dest}.new`, dest], sessions: true },
    { run: ["rm", "-f", "--", `${dest}.new`] },
    { run: ["chown", "root:root", "--", dest] },
    { run: ["chmod", mode, "--", dest] },
  ];
}
// $1 and $2 have the same bytes, and $2 is a regular file (not a link).
const SAME_FILE = 'test -f "$2" && test ! -L "$2" && cmp -s -- "$1" "$2"';

// Whether the user `user` is in the group `group` (root's check, from the group database).
const inGroup = (user: string, group: string): string[] => ["sh", "-c", 'id -nG -- "$1" | tr " " "\\n" | grep -qx -- "$2"', "sh", user, group];

// The restart (the lead's review of B3: a second run stops no agent). Its arguments: the console's
// uid, its user, CHANGED_MARK, the second account's group, the /proc root, the settings file, the
// console's unit, the cgroup root. A restart only when one of these holds, else none:
//   - this run changed the settings or the console user's groups;
//   - the user manager's own Groups line lacks the group (the console's process gets its groups
//     from the manager, which got them at its own start);
//   - the console does not run (the restart starts it);
//   - the settings file is newer than the console's process (an earlier run changed it and then
//     failed before its restart: the console still runs with the old settings).
export const RESTART_STEP = [
  'if ! systemctl is-active --quiet "user@$1.service"; then echo "The user manager of $2 does not run: its first start gives the console its group and its settings."; exit 0; fi',
  'why=""',
  '[ "$3" = 1 ] && why="this run changed the settings or the groups of $2"',
  'if [ -z "$why" ]; then',
  '  gid=$(getent group "$4" | cut -d: -f3)',
  '  mpid=$(systemctl show -p MainPID --value "user@$1.service")',
  '  if ! { [ -n "$gid" ] && [ -n "$mpid" ] && [ "$mpid" != 0 ] && grep "^Groups:" "$5/$mpid/status" | tr -s " \\t" "\\n" | grep -qx -- "$gid"; }; then why="the user manager of $2 lacks the group $4"; fi',
  'fi',
  'if [ -z "$why" ]; then',
  '  cg=$(systemctl show -p ControlGroup --value "user@$1.service")',
  '  d=$(find "$8$cg" -mindepth 1 -maxdepth 3 -type d -name "$7" 2>/dev/null | head -n 1)',
  '  pid=""; [ -n "$d" ] && pid=$(head -n 1 "$d/cgroup.procs" 2>/dev/null)',
  '  if [ -z "$pid" ]; then why="the console does not run"',
  '  else',
  '    age=$(ps -o etimes= -p "$pid" | tr -d " ")',
  '    m=$(runuser -u "$2" -- stat -c %Y -- "$6")',
  '    if [ -z "$age" ] || [ -z "$m" ] || [ "$m" -gt $(( $(date +%s) - age )) ]; then why="the settings file is newer than the console\'s process"; fi',
  '  fi',
  'fi',
  'if [ -z "$why" ]; then echo "The console already runs with these settings and this group: no restart."; exit 0; fi',
  'echo "A restart: $why. Every agent that runs stops now, and the console starts it again."',
  'systemctl restart "user@$1.service" && echo "The console of $2 started again."',
].join("\n");

// The second account's safe.directory entries: only the agent folder of one of its homes may stay
// ($1: the homes folder; a lead's area of AREA_RE). Any other entry is removed, by its exact value.
export const CHIEF_SAFE_PRUNE = [
  'git config --global --get-all safe.directory 2>/dev/null | while IFS= read -r v; do',
  '  case $v in',
  '    "$1"/fleet-master/agent | "$1"/coordinator/agent) continue ;;',
  '    "$1"/leads/*/agent)',
  '      a=${v#"$1"/leads/}; a=${a%/agent}',
  '      case $a in "" | -* | *[!a-z0-9-]*) ;; *) [ ${#a} -le 32 ] && continue ;; esac ;;',
  '  esac',
  '  git config --global --fixed-value --unset-all safe.directory "$v" || exit 1',
  '  echo "removed the safe.directory entry $v"',
  'done',
].join("\n");

// The access list of a folder that the console account and the agents' accounts both write (the
// widgets). $1: the folder, $2: the shared group. It runs as the console account. The group gets
// rwX on each entry of this account, and each folder of this account gets the same entry as its
// default entry, so a new entry in it takes it. An entry of another account is left out: only its
// owner (or root) can change its list, and it took the group's entry from the default entry of its
// folder when it was made. A folder that this account cannot enter is not walked: this account can
// reach nothing in it. No symbolic link is followed below the folder: find gives each entry by its
// name in its open folder (-execdir), and setfacl -P leaves out a link that took an entry's place.
// A setfacl that fails on an entry of this account, or a find that fails, fails the script.
export const SHARED_ACL_SH = [
  'a="g:$2:rwX"',
  'me=$(id -u) && top=$(cd -P -- "$1" && pwd -P) || exit 1',
  'find "$top" -type d \\( -user "$me" -execdir setfacl -P -m "$a" -m "d:$a" -- {} + , ! \\( -readable -executable \\) -prune \\) || exit 1',
  'find "$top" -type d ! \\( -readable -executable \\) -prune -o ! -type d ! -type l -user "$me" -execdir setfacl -P -m "$a" -- {} +',
].join("\n");

// A file of the console user in the second account's homes: readable by that account, not by the
// workers' account. Its arguments: the homes folder, the console user, the second account, the
// workers' account. The file is made by mktemp (O_EXCL, a random name), so no entry that the
// second account can make in that folder (it is 3770 with its group) is written through; the
// folder is sticky, so that account cannot replace the file after; it goes by its name.
export const HOMES_FILE_CHECK = [
  'f=$(runuser -u "$2" -- mktemp -- "$1/.strong-check.XXXXXX") || { echo "$2 cannot make a file in $1: its group $3 is missing"; exit 1; }',
  'r=0',
  'runuser -u "$2" -- sh -c \'printf "strong-check\\n" >> "$1" && chmod 0640 -- "$1"\' sh "$f" || { echo "$2 cannot write its file $f"; r=1; }',
  'if [ $r = 0 ] && ! runuser -u "$3" -- cat -- "$f" > /dev/null 2>&1; then echo "$3 cannot read a file of $2 in its homes"; r=1; fi',
  'if runuser -u "$4" -- cat -- "$f" > /dev/null 2>&1; then echo "$4 can read a file of $2 in the homes of $3"; r=1; fi',
  'runuser -u "$2" -- rm -f -- "$f"',
  '[ $r = 0 ] && echo "A file of $2 in its homes: $3 reads it, $4 does not."',
  'exit $r',
].join("\n");

// The console's process after the restart: the first process of its unit in the cgroup of the
// user manager (root reads /sys and /proc), and its Groups line must hold the second account's
// group. With no user manager (an image build) there is no process to read: it says so.
// Its arguments: the console's uid, its unit, the group, the cgroup root, the /proc root.
export const CONSOLE_GROUP_CHECK = [
  'systemctl is-active --quiet "user@$1.service" || { echo "The console does not run: its first start gets the group."; exit 0; }',
  'cg=$(systemctl show -p ControlGroup --value "user@$1.service")',
  'gid=$(getent group "$3" | cut -d: -f3)',
  '[ -n "$cg" ] && [ -n "$gid" ] || { echo "no cgroup or no group $3"; exit 1; }',
  'i=0; pid=""',
  'while [ $i -lt 60 ]; do',
  '  d=$(find "$4$cg" -mindepth 1 -maxdepth 3 -type d -name "$2" 2>/dev/null | head -n 1)',
  '  [ -n "$d" ] && pid=$(head -n 1 "$d/cgroup.procs" 2>/dev/null)',
  '  [ -n "$pid" ] && break',
  '  i=$((i + 1)); sleep 1',
  'done',
  '[ -n "$pid" ] || { echo "The console ($2) did not start within 60 seconds."; exit 1; }',
  'grep "^Groups:" "$5/$pid/status" | tr -s " \\t" "\\n" | grep -qx -- "$gid" || { echo "The console (pid $pid) does not have the group $3 (gid $gid)."; exit 1; }',
  'echo "The console (pid $pid) has the group $3."',
].join("\n");

// The two agent accounts cannot add cron or at jobs (a job runs outside the console's helper).
// Its arguments: the workers' account, the second account, the folder of the cron and at files
// (/etc), the linger folder of systemd (/var/lib/systemd/linger), the spool folder (/var/spool).
// First a deny file that is a link or not a regular file stops the step, with no change. Then each
// deny file gets the account lines that it lacks (exact lines, as cron and at compare them), and a
// non-empty deny file whose last line has no new line gets one (crontab drops the last character
// of each line it reads, so that line names no account); its other lines, its owner and its mode
// stay (a new file: root:root 0644). Each file is named before it changes. With no at.allow and no
// at.deny only root may use at: at.deny is not made then (a new file would let every other account
// use at). As root it reads the deny files again. These lines only take a right away, so they are
// written before the other checks: an allow file that lists one of the accounts (it wins over a
// deny file), lingering of one of them, and a job that one of them added before (a crontab file in
// cron/crontabs or cron, an at job file of that account in cron/atjobs or at): crontab and at read
// the allow and deny files, the daemons do not, so such a job would still run. Each of them stops
// the step with its line, and the last line says that the deny lines are in place and nothing else
// changed. The step removes no job: it names the commands. A second run changes nothing. Last, it
// prints one result line: the proof for the doctor's "at: not checked" (the console's account
// cannot read the at package's /etc/at.deny).
export const JOBS_DENY = [
  'r=0',
  'for f in "$3/cron.deny" "$3/at.deny"; do',
  '  if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then echo "$f is not a regular file. Look at it, then run the set-up again."; r=1; fi',
  'done',
  '[ $r = 0 ] || { echo "This step changed nothing."; exit 1; }',
  'atroot=0',
  '[ -e "$3/at.allow" ] || [ -L "$3/at.allow" ] || [ -e "$3/at.deny" ] || [ -L "$3/at.deny" ] || atroot=1',
  'for f in "$3/cron.deny" "$3/at.deny"; do',
  '  if [ $atroot = 1 ] && [ "$f" = "$3/at.deny" ]; then echo "No change for at: with no $3/at.allow and no $3/at.deny, only root may use at."; continue; fi',
  '  add=""',
  '  for a in "$1" "$2"; do',
  '    [ -f "$f" ] && grep -qxF -- "$a" "$f" && continue',
  '    add="$add$a',
  '"',
  '  done',
  '  nl=""',
  '  [ -s "$f" ] && [ -n "$(tail -c 1 -- "$f")" ] && nl="a new line at the end of its last line"',
  '  if [ -z "$add" ] && [ -z "$nl" ]; then echo "$f lists both accounts."; continue; fi',
  '  w="$nl"',
  '  [ -z "$add" ] || w="${w:+$w and }the lines $(printf %s "$add" | tr "\\n" " ")"',
  '  echo "A change to a system file outside the console\'s folders: $f gets $w"',
  '  t=$(mktemp -- "$f.strong-XXXXXX") || exit 1',
  '  if [ -f "$f" ]; then',
  '    { cat -- "$f" && { [ -z "$nl" ] || echo; } && printf %s "$add"; } > "$t" &&',
  '      chown --reference="$f" -- "$t" && chmod --reference="$f" -- "$t" || { rm -f -- "$t"; exit 1; }',
  '  else',
  '    printf %s "$add" > "$t" && chown root:root -- "$t" && chmod 0644 -- "$t" || { rm -f -- "$t"; exit 1; }',
  '  fi',
  '  mv -f -- "$t" "$f" || { rm -f -- "$t"; exit 1; }',
  'done',
  'for f in "$3/cron.deny" "$3/at.deny"; do',
  '  [ $atroot = 1 ] && [ "$f" = "$3/at.deny" ] && continue',
  '  [ ! -s "$f" ] || [ -z "$(tail -c 1 -- "$f")" ] || { echo "$f has a last line with no new line after the change."; exit 1; }',
  '  for a in "$1" "$2"; do grep -qxF -- "$a" "$f" || { echo "$f does not list $a after the change."; exit 1; }; done',
  'done',
  'for f in "$3/cron.allow" "$3/at.allow"; do',
  '  [ -e "$f" ] || [ -L "$f" ] || continue',
  '  t=${f##*/}',
  '  for a in "$1" "$2"; do',
  '    if grep -qxF -- "$a" "$f"; then echo "$f lists $a: that account can add ${t%.allow} jobs. Remove that line, then run the set-up again."; r=1; fi',
  '  done',
  'done',
  'for a in "$1" "$2"; do',
  '  if [ -e "$4/$a" ] || [ -L "$4/$a" ]; then echo "$a has lingering on: its own user manager runs without a login. Turn its lingering off, then run the set-up again."; r=1; fi',
  'done',
  'for a in "$1" "$2"; do',
  '  has="" fix=""',
  '  for c in "$5/cron/crontabs/$a" "$5/cron/$a"; do',
  '    if [ -e "$c" ] || [ -L "$c" ]; then has="$has, the crontab file $c"; fix="crontab -r -u $a"; fi',
  '  done',
  '  n=0',
  '  for j in "$5"/cron/atjobs/* "$5"/at/*; do',
  '    { [ -e "$j" ] || [ -L "$j" ]; } && [ ! -d "$j" ] && [ "$(stat -c %U -- "$j")" = "$a" ] && n=$((n + 1))',
  '  done',
  '  if [ $n = 1 ]; then has="$has, 1 at job"; elif [ $n -gt 1 ]; then has="$has, $n at jobs"; fi',
  '  [ $n = 0 ] || fix="${fix:+$fix; }atq, then atrm <job number> for each job of $a"',
  '  if [ -n "$has" ]; then echo "$a has jobs that run outside the console (${has#, }). Remove them as root ($fix), then run the set-up again."; r=1; fi',
  'done',
  '[ $r = 0 ] || { echo "The deny lines are in place; this step changed nothing else."; exit 1; }',
  'if [ $atroot = 1 ]; then w="$3/cron.deny lists both, no allow file lists them, and with no at file only root may use at"; else w="$3/cron.deny and $3/at.deny list both, no allow file lists them"; fi',
  'echo "The result: $1 and $2 cannot add cron or at jobs ($w), and have no crontab file, no at job and no lingering."',
].join("\n");

const jobsStep = (o: StrongOpts): Step => ({
  id: "jobs",
  why: `${o.agentUser} and ${o.chiefUser} cannot add cron or at jobs: both accounts go in /etc/cron.deny and /etc/at.deny (crontab and at read them; with no at file only root may use at, and that stays). This changes system files outside the console's folders; their other lines stay. A last line with no new line gets one (crontab drops the last character of each line). The deny lines come first; then an allow file that lists one of the accounts, a crontab file or an at job of one of them, or lingering of one of them, stops the set-up, with the deny lines in place; the step removes no job.`,
  actions: [writes({
    run: ["sh", "-c", JOBS_DENY, "sh", o.agentUser, o.chiefUser, "/etc", "/var/lib/systemd/linger", "/var/spool"],
    fail: `The cron and at files, a job, or the lingering of ${o.agentUser} or ${o.chiefUser} stop the set-up (the lines above say what changed).`, say: true,
  }, [wr("/etc/cron.deny", "lines"), wr("/etc/cron.deny.strong-*", "temp"), wr("/etc/at.deny", "lines"), wr("/etc/at.deny.strong-*", "temp")])],
});

// The two pieces that SSH_DENY and SSHD_FOLDER share: one text, not two copies.
// sshdFind: the first sshd in the folders of `dirs` (a shell word, split at spaces), into $s.
// SSHD_ASKED: `sshd -t` before any change. It needs $s (sshd), $p (sshd's folder) and $c (a CR).
// When sshd asks for its folder (the end of its output, less one CR), the folder is made only when
// no name is there, a link also (mkdir never goes through a link), root:root 0755, with one line,
// and `sshd -t` runs again. Each other failure ends the script with one line and no change.
const sshdFind = (dirs: string): string => `for x in ${dirs}; do if [ -e "$x/sshd" ] || [ -L "$x/sshd" ]; then s=$x/sshd; break; fi; done`;
const SSHD_ASKED: readonly string[] = [
  'first() { printf %s "$1" | head -n 1 | tr -d "\\r"; }',
  'if ! out=$("$s" -t 2>&1); then',
  '  out=${out%"$c"}',
  '  case $out in',
  '    *"Missing privilege separation directory: $p") ;;',
  '    *) echo "sshd -t fails before any change, and this step changed nothing: $(first "$out")"; exit 1;;',
  '  esac',
  '  if [ -e "$p" ] || [ -L "$p" ]; then echo "sshd -t fails before any change, and this step changed nothing: $(first "$out")"; exit 1; fi',
  '  mkdir -m 0755 -- "$p" || { echo "sshd -t asks for its folder $p, and it cannot be made. This step changed nothing."; exit 1; }',
  '  chown root:root -- "$p" || { rmdir -- "$p"; echo "sshd -t asks for its folder $p, and it cannot get the owner root. This step changed nothing."; exit 1; }',
  '  echo "sshd -t asks for its folder $p: made it (root:root 0755)."',
  '  out=$("$s" -t 2>&1) || { echo "sshd -t still fails, and this step changed nothing else: $(first "$out")"; exit 1; }',
  'fi',
];

// The two agent accounts cannot log in by SSH (a login runs outside the console's helper). Its
// arguments: the workers' account, the second account, the drop-in file of sshd, the folders where
// sshd may be (SSHD_DIRS of agentjobs.ts: doctor's test), sshd's main config, sshd's privilege
// separation folder, the backup file for an old drop-in. With no sshd in these folders it changes
// nothing.
// - First, one line for each `.strong-*` file in the drop-in's folder (a file of an earlier run
//   that was stopped); the step removes none.
// - `sshd -t` before any write: a failure changes nothing. The one exception: the failure ends
//   with the line that sshd's own privilege separation folder is not there (as with ssh.socket
//   before a first login); the step makes it, root:root 0755, and runs `sshd -t` once more. sshd
//   ends each line that it writes to stderr with CR LF: the CR at the end is not part of the line,
//   and no line of this step holds one.
// - The main config and each file it includes (in place, in sshd's order): a DenyUsers line after
//   a Match line stops the step with nothing changed (inside a Match block, sshd uses that line in
//   place of the global list for the logins that match). As in sshd, a Match block ends at the end
//   of the file that holds it (an included file starts in its includer's state, and the includer
//   gets its own state back after it); a keyword may be in double quotes, and a CR at the end of a
//   line is white space.
// - The file holds only `DenyUsers <agent> <chief>` (sshd adds the names of each global DenyUsers
//   line to one list), root:root 0644, set on the new file before its rename. A file that holds
//   that text already with another owner or mode gets root:root 0644 before the proof (one line).
//   An old file with
//   another text gets a copy in the backup file (root, 0600; an existing copy is never overwritten:
//   the next free number, `.1`, `.2`, ...; a copy with the same text is used again), and one line
//   names it. It is also kept under a second name, `.strong-old-XXXXXX` in the same folder (the
//   include of `*.conf` does not read it), until the end. That name is a plain link to a free name:
//   `ln -f` makes a temp name of its own (`Cu*`), which a kill leaves in the folder and no run names.
// - After the write: `sshd -t`. Then, in each run (also when the file was there already): `sshd -T`
//   for each account as a login from localhost (a list without that account means that the file
//   has no effect: its folder is not included, or only inside a Match block), the same Match test
//   when the file changed (the new line may come after a Match line of another file), then a
//   reload of sshd. Each failure after the write puts back the state from before the run (the old
//   file, or no file), so the next run does the whole change again; a file that was there before
//   the run is never removed. A reload that fails puts back the file too; its line says that the
//   running sshd can have the old list, the new list, or be stopped, and names `systemctl status`.
// - From before the first write to the end of the proof, a signal (HUP, INT, TERM, PIPE: a lost
//   SSH session, Ctrl-C, an output that is gone) puts back the same state and stops the step; the
//   put-back itself ignores them. From the reload on, a signal ends the step and puts nothing back
//   (an old text stays under its second name, and the next run names that file).
// The proof reads the main config, as the sshd of the unit does: not an sshd started with -f and
// another file or with -o options (SSHD_OPTS), or a second sshd.
export const SSH_DENY = [
  'f=$3 d=${3%/*} m=$5 b=${5%/*} p=$6 bk=$7 want="DenyUsers $1 $2" new=0 ok=0 kept="" k="" t="" bt="" s="" om="" c=$(printf "\\r")',
  sshdFind("$4"),
  '[ -n "$s" ] || { echo "No sshd on this server: no change for SSH."; exit 0; }',
  'for x in "$d"/.strong-*; do if [ -e "$x" ] || [ -L "$x" ]; then echo "A file of an earlier run of this step that was stopped: $x. This step leaves it as it is."; fi; done',
  'if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then echo "$f is not a regular file. Look at it, then run the set-up again. This step changed nothing."; exit 1; fi',
  ...SSHD_ASKED,
  'scan() {',
  '  if [ "$2" -gt 16 ]; then why="$1: Include lines more than 16 levels deep. Look at the sshd config, then run this step again."; return 1; fi',
  '  if [ ! -f "$1" ] || [ ! -r "$1" ]; then why="$1 cannot be read as a file. Look at the sshd config, then run this step again."; return 1; fi',
  '  set -- "$1" "$2" 0 "$mat"',
  '  while IFS= read -r l || [ -n "$l" ]; do',
  '    set -- "$1" "$2" $(($3 + 1)) "$4"',
  '    l=${l#"${l%%[! \t$c]*}"} l=${l%"${l##*[! \t$c]}"} kw=${l%%[ \t=$c]*} kq=$kw',
  '    while :; do case $kq in *[\\"$c]*) kq=${kq%%[\\"$c]*}${kq#*[\\"$c]};; *) break;; esac; done',
  '    case $kq in',
  '      [Mm][Aa][Tt][Cc][Hh]) [ -n "$mat" ] || mat="$1 line $3";;',
  '      [Dd][Ee][Nn][Yy][Uu][Ss][Ee][Rr][Ss]) if [ -n "$mat" ]; then why="$1 line $3: a DenyUsers line after a Match line ($mat). Inside a Match block such a line replaces the global list for the logins that match. Put each DenyUsers line before the first Match line, in the order sshd reads its files, then run this step again."; return 1; fi;;',
  '      [Ii][Nn][Cc][Ll][Uu][Dd][Ee]) r=${l#"$kw"}; r=${r#"${r%%[! \t$c]*}"}; r=${r#=}',
  '        set -f',
  '        for w in $r; do',
  '          w=${w#\\"} w=${w%\\"}',
  '          case $w in /*) ;; *) w=$b/$w;; esac',
  '          set +f',
  '          for x in $w; do [ -f "$x" ] || continue; scan "$x" $(($2 + 1)) || return 1; done',
  '          set -f',
  '        done',
  '        set +f;;',
  '    esac',
  '  done < "$1"',
  '  mat=$4',
  '}',
  'mat="" why=""',
  'scan "$m" 0 || { echo "$why This step changed nothing."; exit 1; }',
  // The copy of an old drop-in with another text: the first free name of the backup file, or an
  // earlier copy with the same text; made under a temp name, linked to its name (never over a file).
  'keep() {',
  '  n=0 x=$bk',
  '  while [ -e "$x" ] || [ -L "$x" ]; do',
  '    if [ ! -L "$x" ] && [ -f "$x" ] && cmp -s -- "$f" "$x"; then echo "The old text of $f is kept in $x."; return 0; fi',
  '    n=$((n + 1)) x=$bk.$n',
  '    [ $n -le 999 ] || { echo "No free name for a copy of $f next to $bk. This step changed nothing."; return 1; }',
  '  done',
  '  if bt=$(mktemp -- "${bk%/*}/.${bk##*/}.XXXXXX" 2>/dev/null) && cat -- "$f" > "$bt" && chown root:root -- "$bt" && chmod 0600 -- "$bt" && ln -T -- "$bt" "$x"; then',
  '    rm -f -- "$bt"; bt=""',
  '    echo "The old text of $f is kept in $x."',
  '  else',
  '    [ -z "$bt" ] || rm -f -- "$bt"; bt=""',
  '    echo "The old text of $f cannot be copied to $x. This step changed nothing."; return 1',
  '  fi',
  '}',
  // The state from before the run: the old text (unless the file is still that same file), or no
  // file. The words go in $w; ok=1 when that state is back.
  'back() {',
  '  w=""',
  '  if [ $new = 1 ] && [ -n "$kept" ] && ! [ "$f" -ef "$kept" ]; then',
  '    if mv -f -T -- "$kept" "$f"; then ok=1 w=" $f has its old text again."; else w=" The move back failed: $f keeps the new line, its old text is in $kept, and the config can now fail sshd -t."; fi',
  '  elif [ $new = 1 ] && [ -z "$kept" ]; then',
  '    ok=1; if [ -e "$f" ] || [ -L "$f" ]; then rm -f -- "$f"; w=" $f is removed again."; fi',
  '  elif [ -n "$kept" ]; then rm -f -- "$kept"; ok=1',
  '  fi',
  '}',
  'undo() { trap "" HUP INT TERM PIPE; back; }',
  'cut() {',
  '  undo',
  '  [ -z "$t" ] || rm -f -- "$t"',
  '  [ -z "$bt" ] || rm -f -- "$bt"',
  '  [ -n "$kept" ] || [ -z "$k" ] || rm -f -- "$k"',
  '  echo "The step was stopped by a signal.$w Run this step again."',
  '  exit 1',
  '}',
  'trap cut HUP INT TERM PIPE',
  'if [ -L "$d" ] || [ ! -d "$d" ]; then',
  '  echo "No folder $d: no file is made."',
  'elif printf "%s\\n" "$want" | cmp -s -- - "$f"; then',
  '  echo "$f holds only the line $want."',
  '  om=$(stat -c "%u:%g %a" -- "$f" 2>/dev/null) || om="?"',
  '  if [ "$om" != "0:0 644" ]; then',
  '    chown root:root -- "$f" && chmod 0644 -- "$f" || { echo "$f has the owner and mode $om (uid:gid mode) and cannot get root:root 0644. Look at it, then run this step again."; exit 1; }',
  '    echo "$f had the owner and mode $om (uid:gid mode): now root:root 0644."',
  '  fi',
  'else',
  '  if [ -f "$f" ]; then',
  '    keep || exit 1',
  '    k=$(mktemp -- "$d/.strong-old-XXXXXX") || { echo "No second name for $f can be made in $d (mktemp). $f is as it was."; exit 1; }',
  '    rm -f -- "$k" || { echo "No second name for $f can be made in $d (rm). $f is as it was."; exit 1; }',
  '    ln -T -- "$f" "$k" || { echo "No second name for $f can be made in $d (ln). $f is as it was."; exit 1; }',
  '    kept=$k',
  '  fi',
  '  echo "A change to a system file outside the console\'s folders: $f gets only the line $want"',
  '  t=$(mktemp -- "$d/.strong-XXXXXX") || { undo; echo "No temp file for the new text can be made in $d (mktemp).${w:- $f is as it was.}"; exit 1; }',
  '  { printf "%s\\n" "$want" > "$t" && chown root:root -- "$t" && chmod 0644 -- "$t" && new=1 && mv -f -T -- "$t" "$f"; } || { undo; rm -f -- "$t"; echo "The new text cannot be put in $f (a write, chown, chmod or mv failed).${w:- $f is as it was.}"; exit 1; }',
  'fi',
  'if [ $new = 1 ] && ! out=$("$s" -t 2>&1); then undo; echo "sshd -t fails with the new file ($(first "$out")).$w"; exit 1; fi',
  'for a in "$1" "$2"; do',
  '  "$s" -T -C "user=$a,host=localhost,addr=127.0.0.1" 2>/dev/null | grep -qxF -- "denyusers $a" && continue',
  '  undo',
  '  echo "sshd does not deny $a (sshd -T, a login from localhost): the folder $d is not included in $m, or only inside a Match block.$w Add the line \\"$want\\" to $m before its first Match line, then reload sshd and run this step again."',
  '  exit 1',
  'done',
  'if [ $new = 1 ]; then',
  '  mat="" why=""',
  '  scan "$m" 0 || { undo; echo "$why$w"; exit 1; }',
  'fi',
  'u=""',
  'for x in ssh.service sshd.service; do systemctl cat -- "$x" >/dev/null 2>&1 && { u=$x; break; }; done',
  'trap - HUP INT TERM PIPE',
  'if [ -z "$u" ]; then echo "No ssh unit in systemd: sshd reads the file at its next start."',
  'elif systemctl try-reload-or-restart -- "$u"; then echo "sshd reads the file now ($u: a reload when it runs, else at its next start)."',
  'else',
  '  undo',
  '  if [ $new = 0 ]; then w=" This run did not change the text of $f."; elif [ $ok = 1 ]; then w=" The file is back as it was before the run:$w"; fi',
  '  echo "systemctl try-reload-or-restart $u failed.$w The running sshd can have the old list, the new list, or be stopped (\\"systemctl status $u\\" shows if it runs, and why the reload failed). Repair the reload, then run this step again."',
  '  exit 1',
  'fi',
  '[ -z "$kept" ] || rm -f -- "$kept"',
  'echo "The result: sshd denies $1 and $2 (sshd -T for each, a login from localhost), and no DenyUsers line comes after a Match line in $m and the files it includes. Not covered: an sshd started with -f and another file or with -o options (SSHD_OPTS), or a second sshd."',
].join("\n");

// The first step of a root copy: only the two shared pieces. $1: the folders where sshd may be,
// $2: sshd's folder. No sshd, or an `sshd -t` that passes: no line and no change.
export const SSHD_FOLDER = ['p=$2 s="" c=$(printf "\\r")', sshdFind("$1"), '[ -n "$s" ] || exit 0', ...SSHD_ASKED].join("\n");

// systemd makes sshd's folder in /run when the SSH service starts, and that service starts at
// the first connection. A run before that (at boot, or with no connection since the boot) finds
// no folder. The ssh step makes it then, but a run that stops before the ssh step leaves none, and
// the ssh step of an older release cannot make it (it fails on the CR at the end of sshd's line).
// So a root copy makes it first: a way back in the same boot then finds it. Its row is the ssh
// step's effect row.
const sshdFolderStep = (o: StrongOpts): Step => ({
  id: "sshd-folder",
  why: `sshd's own folder ${o.sshdPrivsep}, before each other step: when sshd -t asks for it (the SSH service did not start since the boot), it is made (root:root 0755). The ssh step of this run needs it, and so does a later run when this one stops. A name that is there stays as it is; a failure of sshd -t for another cause stops the run with nothing changed.`,
  actions: [writes({
    run: ["sh", "-c", SSHD_FOLDER, "sh", o.sshdDirs, o.sshdPrivsep],
    fail: `sshd's folder ${o.sshdPrivsep} is not ready (the line above says why).`, say: true,
  }, [wr(o.sshdPrivsep, "effect")])],
});

const sshStep = (o: StrongOpts): Step => ({
  id: "ssh",
  why: `${o.agentUser} and ${o.chiefUser} cannot log in by SSH: ${o.sshDropin} holds only "DenyUsers ${o.agentUser} ${o.chiefUser}". This changes a system file outside the console's folders. An old file with another text gets a copy in ${o.sshdBackup} (or the next free number). sshd -t checks the config before and after the change, sshd -T proves the file for each account, no DenyUsers line may come after a Match line, then sshd reloads (in each run); a failure, or a signal before the reload, puts back the file from before the run. With no sshd nothing changes.`,
  // Its writes: the drop-in, and its temp names in its folder (.strong-* and .strong-old-*); the
  // copy of an old one, and its temp name (.<name of the copy>.*); sshd's own folder in /run when
  // sshd -t asks for it; the reload of the unit that systemd has of the two that SSH_DENY tries.
  actions: [writes({
    run: ["sh", "-c", SSH_DENY, "sh", o.agentUser, o.chiefUser, o.sshDropin, o.sshdDirs, o.sshdConfig, o.sshdPrivsep, o.sshdBackup],
    fail: `sshd does not deny ${o.agentUser} and ${o.chiefUser} (the lines above say what changed).`, say: true,
  }, [
    wr(o.sshDropin, "whole"), wr(`${shellDir(o.sshDropin)}/.strong-*`, "temp"),
    wr(o.sshdBackup, "backup"), wr(`${shellDir(o.sshdBackup)}/.${o.sshdBackup.slice(o.sshdBackup.lastIndexOf("/") + 1)}.*`, "temp"),
    wr(o.sshdPrivsep, "effect"), wr("unit:ssh.service", "effect"), wr("unit:sshd.service", "effect"),
  ])],
});

// The second account's temp folder: made by that account, 0700, never a link.
const chiefTmpActions = (o: StrongOpts): Action[] => {
  const d = chiefTmpDir(o);
  return [
    writes({ run: ["install", "-d", "-m", "0700", d], as: o.chiefUser }, [wr(d, "folder", o.chiefUser)]),
    { run: ["test", "!", "-L", d], as: o.chiefUser, fail: `${d} is a symbolic link.` },
    writes({ run: ["chmod", "0700", d], as: o.chiefUser }, [wr(d, "meta", o.chiefUser)]),
    check({
      run: ["sh", "-c", 'test ! -L "$1" && test -d "$1" && test "$(stat -c "%U %a" -- "$1")" = "$2 700"', "sh", d, o.chiefUser],
      as: o.chiefUser, fail: `${d} is not a real folder of ${o.chiefUser} with mode 700.`,
    }),
  ];
};

// The folders of the homes folder (root makes each one: the homes folder is root's, 2750), in the
// order of the full plan. The second account's homes come after its socket folder there. Each
// one's rows: the folder and its meta (ensureSharedDir sets the owner and the mode), as root, since
// only root adds, removes or renames an entry of the homes folder.
const homesDirs = (o: StrongOpts, u: string): DirAction[] => [
  // clones: root:group 3770; its meta is root's to put back.
  dirWrites({ dir: `${o.homesRoot}/clones`, owner: "root", group: o.group, mode: 0o3770 }, "root"),
  // uploads: of the console user, 2750; only root can give an old owner back: root.
  dirWrites({ dir: `${o.homesRoot}/uploads`, owner: u, group: o.group, mode: 0o2750 }, "root"),
  // settings: of the console user, 2750: root (as uploads).
  dirWrites({ dir: `${o.homesRoot}/settings`, owner: u, group: o.group, mode: 0o2750 }, "root"),
  // cron-spool: of the console user, 2770: root (as uploads).
  dirWrites({ dir: `${o.homesRoot}/cron-spool`, owner: u, group: o.group, mode: 0o2770 }, "root"),
  headlessDir(o),
];
// The second account's homes: root:chief 3770, an entry of the homes folder; its meta is root's.
const chiefHomesDir = (o: StrongOpts): DirAction =>
  dirWrites({ dir: chiefHomes(o), owner: "root", group: o.chiefUser, mode: 0o3770 }, "root");

// The folders of the agents with no terminal (the helper's HEADLESS_DIR and CHIEF_HEADLESS_DIR):
// each of its account and that account's group, 0700 (no set-group-id bit), so no other account
// reads a session's input or output. Root makes both (ensureSharedDir: never through a link). The
// helper uses such a folder only when it is exactly that (own_folder: no ACL); an entry that is
// there with an access list stops the plan (exact), since root removes no ACL by a path.
export const headlessDirOf = (o: StrongOpts): string => `${o.homesRoot}/.headless`;
export const chiefHeadlessDirOf = (o: StrongOpts): string => `${chiefHomes(o)}/.headless`;
// Their rows (dirWrites): the folder, and its owner and mode (ensureSharedDir sets both on a folder
// that is there). The workers' one is in the homes folder, where only root adds an entry: root. The
// second account's one is in its homes (3770), where that account (and the console user, its
// group) add entries: that account, the owner of the folder.
const headlessDir = (o: StrongOpts): DirAction =>
  dirWrites({ dir: headlessDirOf(o), owner: o.agentUser, group: o.agentUser, mode: 0o700, exact: true }, "root");
const chiefHeadlessDir = (o: StrongOpts): DirAction =>
  dirWrites({ dir: chiefHeadlessDirOf(o), owner: o.chiefUser, group: o.chiefUser, mode: 0o700, exact: true }, o.chiefUser);
// The rows of a dir action that root makes and sets: the folder and its meta, as `as`.
function dirWrites(a: DirAction, as: string): DirAction {
  return writes(a, [wr(a.dir, "folder", as), wr(a.dir, "meta", as)]);
}

// The layout check of the homes folder, as the console runs it.
const layoutAction = (o: StrongOpts, u: string): LayoutAction => ({ layout: o.homesRoot, consoleUser: u, chiefUser: o.chiefUser, agentUser: o.agentUser });

// The plan. With `from` (a root copy of a release, H4): the plan of an update of the root parts,
// while the console is stopped. It installs no package and changes no account and no group (a new
// group reaches the console only at a restart of its user manager, which stops every agent); Node,
// gh and the helper come from the copy; Claude Code and dtach stay; no restart and no check of the
// console's process (the updater starts the console after this run, and checks it).
// The two accounts' names go into the DenyUsers line of sshd, the deny files of cron and at, and the
// account calls: each must be one plain user name (USER_RE). Both plans check it before any step.
export function accountsRefusal(o: StrongOpts): string | null {
  const bad = [o.agentUser, o.chiefUser].find((n) => !USER_RE.test(n));
  return bad === undefined ? null : `The account name ${JSON.stringify(bad)} is not a plain user name. Nothing was changed.`;
}

// The packages that a first set-up installs (apt-get).
const PACKAGES = ["acl", "sudo"];

export function strongPlan(f: StrongFacts, o: StrongOpts = STRONG_DEFAULTS, r: RootFacts = { oldHomes: [] }, from?: RootCopy): Step[] {
  const names = accountsRefusal(o);
  if (names) throw new Error(names);
  const copy = from?.copy;
  const factsWhy = copy === undefined ? null : factRefusal(f, copy, o);
  if (factsWhy) throw new Error(`The facts are refused: ${factsWhy}.`);
  const why = strongRefusal(f, copy !== undefined) ?? oldLayoutRefusal(f, o, r);
  if (why) throw new Error(why);
  const u = f.user;
  const asU = (run: string[], fail?: string): RunAction => ({ run, as: u, ...(fail ? { fail } : {}) });
  const agentHome = `/home/${o.agentUser}`;
  const agentClaude = `${agentHome}/.claude`;
  const chiefHome = `/home/${o.chiefUser}`;
  const chiefClaude = `${chiefHome}/.claude`;
  const homes = chiefHomes(o);
  const bin = `${o.toolsDir}/bin`;
  const node = `${o.toolsDir}/node`;
  const toolsDirs = [wr(o.toolsDir, "folder"), wr(bin, "folder")];
  // The Node folder, and its new name next to it (a first set-up); a copy also moves the old one aside.
  const nodeTree = [wr(node, "tree"), wr(`${node}.new`, "temp")];
  const newAccount = (n: string, home: string): Write[] => [wr(`user:${n}`, "account"), wr(`group:${n}`, "account"), wr(home, "folder")];
  // The git file of each agent account: git config --global, as that account (its HOME), and the
  // lock file that git makes next to it for each change.
  const agentGit = [wr(`${agentHome}/.gitconfig`, "keys", o.agentUser), wr(`${agentHome}/.gitconfig.lock`, "temp", o.agentUser)];
  const chiefGit = [wr(`${chiefHome}/.gitconfig`, "keys", o.chiefUser), wr(`${chiefHome}/.gitconfig.lock`, "temp", o.chiefUser)];
  // The two accounts stay apart: checked by both plans.
  const apart: Action[] = [
    check({
      run: ["sh", "-c", '! id -nG -- "$1" | tr " " "\\n" | grep -qx -- "$2"', "sh", o.agentUser, o.chiefUser],
      fail: `${o.agentUser} is in the group ${o.chiefUser}: a worker could read the tokens of the fleet master, the leads and the Coordinator. Remove it (gpasswd -d ${o.agentUser} ${o.chiefUser}), then run the set-up again.`,
    }),
    check({
      run: ["sh", "-c", 'g=$(id -gn -- "$2") && ! id -nG -- "$1" | tr " " "\\n" | grep -qx -- "$g"', "sh", o.chiefUser, u],
      fail: `${o.chiefUser} is in the group of ${u}: it could read the console's own files. Remove it from that group (gpasswd -d), then run the set-up again.`,
    }),
  ];
  // From a root copy: the accounts and groups of the first set-up, checked only.
  const notMade = (what: string) => `${what} is not as the first set-up made it. An update changes no account and no group.`;
  const accountChecks: Action[] = [
    { run: ["getent", "group", o.group], fail: notMade(`The group ${o.group}`) },
    { run: ["id", "-u", "--", o.agentUser], fail: notMade(`The account ${o.agentUser}`) },
    { run: ["id", "-u", "--", o.chiefUser], fail: notMade(`The account ${o.chiefUser}`) },
    ...([[o.agentUser, o.group], [u, o.group], [o.chiefUser, o.group], [u, o.chiefUser]] as const).map(([who, g]): Action => check({ run: inGroup(who, g), fail: notMade(`The group ${g} of ${who}`) })),
    ...apart,
  ];
  const settingsEnv: Record<string, string> = {
    CHIEF_AGENT_UID: AGENT_UID_MARK, AGENT_HOME_ROOT: o.homesRoot, SERVICES_DIR: servicesDirOf(o), AGENT_CLAUDE_CONFIG_DIR: agentClaude,
    AGENT_DTACH_DIR: o.dtachDir, AGENT_DTACH_BIN: `${bin}/dtach`, CLAUDE_CODE_EXECUTABLE: `${bin}/claude`,
    AGENT_EXEC_HELPER: o.helper,
    CHIEF_PERSISTENT_UID: CHIEF_UID_MARK, AGENT_CHIEF_CLAUDE_CONFIG_DIR: chiefClaude, AGENT_CHIEF_DTACH_DIR: o.chiefDtachDir,
  };
  const steps: Step[] = [];
  if (copy) {
    steps.push(sshdFolderStep(o), {
      id: "stopped",
      why: `The console does not run: the update stopped it, and starts it after this set-up. An agent that runs keeps its session.`,
      actions: [check({
        // Root's own name of the unit, never the fact (factRefusal refuses another one).
        run: ["bash", "-c", CONSOLE_STOPPED_CHECK, "bash", String(f.uid), NAMES.unit, "/sys/fs/cgroup"],
        fail: `The console (${NAMES.unit}) runs. The update stops it before this set-up.`, say: true,
      })],
    }, {
      id: "settings-check",
      why: `The console's settings file: the keys of this set-up can be written into it so that systemd reads them. Checked before any change.`,
      actions: [{ settingsCheck: settingsEnv, as: u }],
    });
  } else if (!o.acceptUsed) {
    steps.push({
      id: "fresh",
      why: `This server is new: no agent ran as ${u} (no agent record, no Claude session).`,
      actions: [check(asU(
        ["sh", "-c", 'for d in "$1" "$2"; do if [ -d "$d" ] && [ -n "$(ls -A -- "$d")" ]; then echo "$d is not empty"; exit 1; fi; done', "sh", f.agentDataDir, join(f.claudeDir, "projects")],
        `Agents already ran on this server as ${u}. This set-up runs as root and trusts the code and the folders of ${u}, which those agents could change. Read "Strong protection on a used server" in deploy/RUNBOOK.md; to go on anyway, add --accept-used-server.`,
      ))],
    });
  }
  steps.push(
    {
      id: "packages",
      why: "Hard links are protected (no account can link a file it does not own), and the tools of this set-up: access lists (acl) and sudo, which must know the option rlimit_core.",
      actions: [
        check({ run: ["sh", "-c", "test \"$(sysctl -n fs.protected_hardlinks)\" = 1"], fail: "fs.protected_hardlinks is not 1: an account could hard-link a file that it does not own." }),
        check({ run: noCoreSocket, fail: CORE_SOCKET }),
        copy
          ? check({ run: ["sh", "-c", "command -v setfacl && command -v visudo"], fail: "acl or sudo is not installed. The first set-up installs them; an update installs no package." })
          : writes({ run: ["apt-get", "install", "-y", "--no-install-recommends", ...PACKAGES], unless: ["sh", "-c", "command -v setfacl && command -v visudo"] }, PACKAGES.map((n) => wr(`package:${n}`, "package"))),
        check({ run: coreKnown(o), fail: CORE_NOT_KNOWN }),
      ],
    },
    {
      id: "accounts",
      why: `The agents' own account (${o.agentUser}, no sudo) and the group it shares with ${u}. The second account (${o.chiefUser}, no sudo) for the fleet master, the leads and the Coordinator: its own group, which ${u} is in and ${o.agentUser} is not.`,
      actions: copy ? accountChecks : [
        writes({ run: ["groupadd", "--system", o.group], unless: ["getent", "group", o.group] }, [wr(`group:${o.group}`, "account")]),
        // useradd makes the account, its own group (--user-group) and its home.
        writes({ run: ["useradd", "--create-home", "--home-dir", agentHome, "--shell", "/bin/bash", "--user-group", o.agentUser], unless: ["id", "-u", o.agentUser] }, newAccount(o.agentUser, agentHome)),
        writes({ run: ["usermod", "-aG", o.group, o.agentUser] }, [wr(`user:${o.agentUser}`, "account")]),
        writes({ run: ["usermod", "-aG", o.group, u], unless: inGroup(u, o.group), changes: true }, [wr(`user:${u}`, "account")]),
        writes({ run: ["chmod", "0700", agentHome], as: o.agentUser }, [wr(agentHome, "meta", o.agentUser)]),
        writes({ run: ["install", "-d", "-m", "0700", agentClaude], as: o.agentUser }, [wr(agentClaude, "folder", o.agentUser)]),
        writes({ run: ["useradd", "--create-home", "--home-dir", chiefHome, "--shell", "/bin/bash", "--user-group", o.chiefUser], unless: ["id", "-u", o.chiefUser] }, newAccount(o.chiefUser, chiefHome)),
        // It reads the workspace and the widgets, as the workers do; the console writes its homes.
        writes({ run: ["usermod", "-aG", o.group, o.chiefUser] }, [wr(`user:${o.chiefUser}`, "account")]),
        writes({ run: ["usermod", "-aG", o.chiefUser, u], unless: inGroup(u, o.chiefUser), changes: true }, [wr(`user:${u}`, "account")]),
        writes({ run: ["chmod", "0700", chiefHome], as: o.chiefUser }, [wr(chiefHome, "meta", o.chiefUser)]),
        writes({ run: ["install", "-d", "-m", "0700", chiefClaude], as: o.chiefUser }, [wr(chiefClaude, "folder", o.chiefUser)]),
        ...apart,
      ],
    },
    {
      id: "tools",
      why: copy
        ? `Node and gh from the release (root's copy) in ${o.toolsDir}, owned by root: both accounts run them, and neither can change them. Claude Code and dtach stay as they are.`
        : `Node, Claude Code${f.gh ? ", gh" : ""} and dtach in ${o.toolsDir}, owned by root: both accounts run them, and neither can change them. ${u} reads each source.`,
      actions: copy ? [
        writes({ run: ["install", "-d", "-o", "root", "-g", "root", "-m", "0755", o.toolsDir, bin] }, toolsDirs),
        writes({ run: ["bash", "-c", NODE_FROM_COPY, "bash", join(copy, "node"), node], fail: `The Node folder of the release could not be put in ${node}.`, say: true }, [...nodeTree, wr(`${node}.old`, "temp")]),
        ...writesAll(fromRootCopy(join(copy, "gh", "bin", "gh"), `${bin}/gh`, "0755"), placed(`${bin}/gh`, "tree")),
        { run: ["test", "-x", `${bin}/claude`], fail: `Claude Code is not in ${bin}: the first set-up puts it there. An update does not change it.` },
        { run: ["test", "-x", `${bin}/dtach`], fail: `dtach is not in ${bin}: the first set-up puts it there. An update does not change it.` },
      ] : [
        writes({ run: ["install", "-d", "-o", "root", "-g", "root", "-m", "0755", o.toolsDir, bin] }, toolsDirs),
        // The user reads the Node folder into a stream; root writes it, in a folder of root that
        // no other account can enter. So the user never holds a tree that root walks. Root
        // extracts a stream that the user wrote: it is safe because GNU tar (Ubuntu's; the image
        // must use it) strips a leading "/", refuses a member with "..", and makes a link that
        // points outside only at the end of the extraction. The setuid and device check stays.
        writes({ run: ["rm", "-rf", `${node}.new`] }, nodeTree),
        writes({ run: ["install", "-d", "-o", "root", "-g", "root", "-m", "0700", `${node}.new`] }, nodeTree),
        writes({
          run: ["bash", "-c", 'set -o pipefail; runuser -u "$1" -- tar -C "$2" -cf - . | tar -C "$3" -xf - --no-same-owner --no-same-permissions', "bash", u, f.nodeDir, `${node}.new`],
          fail: `${u} cannot read ${f.nodeDir}, or it is not a folder.`,
        }, nodeTree),
        writes({ run: ["chmod", "-R", "u-s,g-s,go-w", `${node}.new`] }, nodeTree),
        check({
          run: ["sh", "-c", 'test -z "$(find "$1" \\( -type b -o -type c -o -type p -o -type s -o -perm /6000 \\) -print -quit)"', "sh", `${node}.new`],
          fail: `The Node folder ${f.nodeDir} holds a device, a pipe, a socket or a setuid file: it is not a copy of Node.`,
        }),
        writes({ run: ["chmod", "0755", `${node}.new`] }, nodeTree),
        writes({ run: ["rm", "-rf", node] }, nodeTree),
        writes({ run: ["mv", `${node}.new`, node] }, nodeTree),
        ...writesAll(copyAsUser(u, f.claude!, `${bin}/claude`), placed(`${bin}/claude`, "tree")),
        ...writesAll(copyAsUser(u, f.dtach!, `${bin}/dtach`), placed(`${bin}/dtach`, "tree")),
        ...(f.gh ? writesAll(copyAsUser(u, f.gh, `${bin}/gh`), placed(`${bin}/gh`, "tree")) : []),
      ],
    },
    {
      id: "private",
      why: `The console's data and settings: only ${u} reads them. ${u} does it itself.`,
      actions: [
        ...f.privateDirs.flatMap((d): Action[] => [writes(asU(["install", "-d", "-m", "0700", d]), [wr(d, "folder", u)]), writes(asU(["chmod", "0700", d]), [wr(d, "meta", u)])]),
        asU(["test", "-O", f.envFile], `The settings file ${f.envFile} is not of ${u}.`),
        writes(asU(["chmod", "0600", f.envFile]), [wr(f.envFile, "meta", u)]),
        ...f.privateFiles.map((p) => writes(asU(["chmod", "0600", p]), [wr(p, "meta", u)])),
      ],
    },
    {
      id: "shared",
      why: "The folders the console and its agents share: the agents' homes, the session sockets, the widgets, the workspace.",
      actions: [
        // The parent of the homes becomes root's first; then a test of the homes path holds.
        writes({ run: ["install", "-d", "-o", "root", "-g", "root", "-m", "0755", dirname(o.homesRoot)] }, [wr(dirname(o.homesRoot), "folder")]),
        writes({ run: ["chown", "root:root", dirname(o.homesRoot)] }, [wr(dirname(o.homesRoot), "meta")]),
        writes({ run: ["chmod", "0755", dirname(o.homesRoot)] }, [wr(dirname(o.homesRoot), "meta")]),
        { run: ["test", "!", "-L", o.homesRoot], fail: `${o.homesRoot} is a symbolic link.` },
        // The homes folder: root's, the shared group, 2750. Only root adds an entry; then each entry
        // that the set-up does not make moves out (moveStrays).
        writes({ run: ["install", "-d", "-o", "root", "-g", o.group, "-m", "2750", o.homesRoot] }, [wr(o.homesRoot, "folder")]),
        writes({ run: ["chown", `root:${o.group}`, o.homesRoot] }, [wr(o.homesRoot, "meta")]),
        writes({ run: ["chmod", "2750", o.homesRoot] }, [wr(o.homesRoot, "meta")]),
        { strays: o.homesRoot, owner: u, agent: o.agentUser },
        // Design B (server/agents/agentclone.ts): clones/, root's 3770, each agent makes its own clone
        // there; uploads/ and settings/, the console's, the agents may read; cron-spool/, the
        // console's, the agents write their cron requests there (server/cron/spool.ts). Never
        // through a path: ensureSharedDir.
        ...homesDirs(o, u),
        { write: o.tmpfiles, text: `d ${o.dtachDir} 3770 ${u} ${o.group} -\n`, mode: 0o644, owner: "root", group: "root" },
        // systemd makes the socket folder of the file now (and at each boot).
        writes({ run: ["systemd-tmpfiles", "--create", o.tmpfiles] }, [wr(o.dtachDir, "effect")]),
        // The second account's homes (root's, its group, 3770: the workers cannot enter it; the
        // console never makes it), its folder of the agents with no terminal, and its socket folder
        // (the console's, its group, 3770), made now and at each boot (/run is new at each boot).
        chiefHomesDir(o),
        chiefHeadlessDir(o),
        { write: o.chiefTmpfiles, text: `d ${o.chiefDtachDir} 3770 ${u} ${o.chiefUser} -\n`, mode: 0o644, owner: "root", group: "root" },
        writes({ run: ["systemd-tmpfiles", "--create", o.chiefTmpfiles] }, [wr(o.chiefDtachDir, "effect")]),
        // The services folder: the console's, the shared group, 2750, in the folder of root (the
        // agents can read the copies, and cannot change them).
        dirWrites({ dir: servicesDirOf(o), owner: u, group: o.group, mode: 0o2750 }, "root"),
        writes(asU(["install", "-d", "-m", "2770", f.widgetsDir]), [wr(f.widgetsDir, "folder", u)]),
        writes(asU(["chgrp", o.group, f.widgetsDir]), [wr(f.widgetsDir, "meta", u)]),
        writes(asU(["chmod", "2770", f.widgetsDir]), [wr(f.widgetsDir, "meta", u)]),
        writes(asU(["sh", "-c", SHARED_ACL_SH, "sh", f.widgetsDir, o.group], `The access list of ${f.widgetsDir} is not set on each entry of ${u}.`), [wr(f.widgetsDir, "acl", u)]),
        asU(["test", "-d", f.workspace, "-a", "-O", f.workspace], `The workspace ${f.workspace} is not a folder of ${u}.`),
        writes(asU(["chgrp", o.group, f.workspace]), [wr(f.workspace, "meta", u)]),
        writes(asU(["chmod", "2750", f.workspace]), [wr(f.workspace, "meta", u)]),
      ],
    },
    {
      id: "helper",
      why: `The exec helper (${o.helper}): the one way the console starts a process as ${o.agentUser}.${copy ? " It comes from the release: a call after this run starts the new one; an agent that runs keeps its process." : ""} A crash of an agent gives its memory to no program and no file (a limit of the helper only; the crash reporter of this server stays as it is).`,
      // Its config and the second account's temp folder first: a helper that runs now ignores a key
      // it does not know, and the new helper finds both.
      actions: [
        { write: o.helperConf, text: helperConfText(f, o), mode: 0o644, owner: "root", group: "root", sessions: true },
        ...chiefTmpActions(o),
        ...writesAll(copy ? fromRootCopy(join(copy, "app", "deploy", "choibot-agent-exec"), o.helper, "0755", true) : copyAsUser(u, join(f.app, "deploy", "choibot-agent-exec"), o.helper, "0755", true), placed(o.helper, "whole")),
        { write: o.sudoers, text: sudoersText(u, o), mode: 0o440, owner: "root", group: "root", check: ["visudo", "-cf"], sessions: true },
      ],
    },
    {
      id: "agent-git",
      why: `The git settings of ${o.agentUser}: the repos belong to ${u}, and an automatic clean-up would write where agents cannot.`,
      actions: [
        writes({ run: ["git", "config", "--global", "--replace-all", "safe.directory", "*"], as: o.agentUser }, agentGit),
        writes({ run: ["git", "config", "--global", "gc.auto", "0"], as: o.agentUser }, agentGit),
        writes({ run: ["git", "config", "--global", "maintenance.auto", "false"], as: o.agentUser }, agentGit),
      ],
    },
    {
      id: "chief-git",
      why: `The git settings of ${o.chiefUser}: no automatic clean-up, and no folder that git takes as safe but the agent folders of its own homes, which the console names one exact path at a time (the helper's git-safe). Any other entry ("*", a worker's clone) is removed; those stay, so its git there keeps working.`,
      actions: [
        writes({ run: ["git", "config", "--global", "gc.auto", "0"], as: o.chiefUser }, chiefGit),
        writes({ run: ["git", "config", "--global", "maintenance.auto", "false"], as: o.chiefUser }, chiefGit),
        // It removes entries from the same git file (git config --unset-all).
        writes({ run: ["sh", "-c", CHIEF_SAFE_PRUNE, "sh", homes], as: o.chiefUser, say: true }, chiefGit),
      ],
    },
    jobsStep(o),
    sshStep(o),
    {
      id: "settings",
      why: `The console's settings for strong protection (${u} writes them). ${copy ? "They take effect when the update starts the console." : "They take effect at its start (the next step)."}`,
      actions: [{ env: settingsEnv, as: u }],
    },
    {
      id: "restart",
      why: `The console starts again ONLY when this run changed its settings or the groups of ${u}, when the user manager of ${u} lacks the group ${o.chiefUser} (a group reaches a process only at its start), when the console does not run, or when the settings file is newer than the console's process. Then the user manager of ${u} starts again, and before it starts again every agent that runs stops (the console starts them again). Else: no restart. Where it does not run (an image build), its first start does it.`,
      // It restarts the user manager of the console user (RESTART_STEP), which starts the console.
      actions: [writes({
        run: ["sh", "-c", RESTART_STEP, "sh", String(f.uid), u, CHANGED_MARK, o.chiefUser, "/proc", f.envFile, f.unit, "/sys/fs/cgroup"],
        fail: `The restart of the user manager of ${u} (user@${f.uid}.service) failed.`, say: true,
      }, [wr(`unit:user@${f.uid}.service`, "effect")])],
    },
    {
      id: "check",
      why: `Check, after the start: ${u} can start the helper as both accounts; ${CORE_WHY}; the folders of the second account; a file of ${u} in its homes is for it and not for ${o.agentUser}; the layout of the homes folder; the console's process has the group.`,
      actions: [
        check(asU(["sudo", "-n", "-u", o.agentUser, o.helper, "probe"], `${u} cannot start the helper as ${o.agentUser}.`)),
        check(asU(["sudo", "-n", "-u", o.chiefUser, o.helper, "probe"], `${u} cannot start the helper as ${o.chiefUser}.`)),
        ...coreChecks(o, u),
        ...([[o.homesRoot, `root:${o.group} 2750`], [homes, `root:${o.chiefUser} 3770`], [o.chiefDtachDir, `${u}:${o.chiefUser} 3770`]] as const).map(([d, want]): Action => check({
          run: ["sh", "-c", 'test ! -L "$1" && test "$(stat -c "%U:%G %a" -- "$1")" = "$2"', "sh", d, want], fail: `${d} is not ${want} (or it is a link).`,
        })),
        // It writes a test file as ${u} (mktemp in the homes), which goes again before it ends: a stop
        // can leave it, so it is a temp row of that account, not a check.
        writes({ run: ["sh", "-c", HOMES_FILE_CHECK, "sh", homes, u, o.chiefUser, o.agentUser], fail: `A file of ${u} in the homes of ${o.chiefUser} is not as it must be.`, say: true }, [wr(`${homes}/.strong-check.*`, "temp", u)]),
        layoutAction(o, u),
        check({
          run: ["sh", "-c", CONSOLE_GROUP_CHECK, "sh", String(f.uid), f.unit, o.chiefUser, "/sys/fs/cgroup", "/proc"],
          fail: `The console's process does not have the group ${o.chiefUser}.`, say: true,
        }),
      ],
    },
    sessionsStep(o, copy ? "" : " After a restart above, the console already started every agent again."),
  );
  if (!copy) return steps;
  // From a root copy: no restart, and so no check of the console's process (the update does both).
  return steps.filter((s) => s.id !== "restart").map((s) => (s.id !== "check" ? s : {
    ...s,
    why: `Check: ${u} can start the helper as both accounts; ${CORE_WHY}; the folders of the second account; a file of ${u} in its homes is for it and not for ${o.agentUser}; the layout of the homes folder.`,
    actions: s.actions.filter((a) => !("run" in a && a.run[2] === CONSOLE_GROUP_CHECK)),
  }));
}


// ------------------------------------------------------------- dry run, apply

const q = (s: string): string => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const line = (argv: string[]): string => argv.map(q).join(" ");

// The plan as a person reads it: each step, why, and each action as a shell line.
export function planText(steps: Step[]): string {
  const out: string[] = [];
  for (const s of steps) {
    out.push(`# ${s.id}: ${s.why}`);
    for (const a of s.actions) {
      if ("run" in a) out.push(`${a.unless ? `${line(a.unless)} >/dev/null 2>&1 || ` : ""}${a.as ? `runuser -u ${q(a.as)} -- ` : ""}${line(a.run)}`);
      else if ("write" in a) out.push(`write ${a.write} (${a.owner}:${a.group} ${a.mode.toString(8).padStart(4, "0")}${a.check ? `, checked by ${a.check.join(" ")}` : ""}):\n${a.text.replace(/^/gm, "    ").trimEnd()}`);
      else if ("strays" in a) out.push(`move out of ${a.strays}: each entry that the set-up does not make, or that is not a real folder of its owner (root, ${a.owner}, or ${a.agent} for .headless), into a new folder of root (${a.strays}-moved-<UTC time>, 0700); nothing is removed`);
      else if ("layout" in a) out.push(`check the layout of ${a.layout}: owners, modes, groups, links and entries, as the console checks it`);
      else if ("dir" in a) out.push(`folder ${a.dir} (${a.owner}:${a.group} ${a.mode.toString(8).padStart(4, "0")}): mkdir, or a real folder of root${a.owner === "root" ? "" : ` or ${a.owner}`} that is there; owner and mode set on the open folder${a.exact ? "; then it must be exactly that, with no access list (ACL), or the plan stops" : ""}`);
      else if ("settingsCheck" in a) out.push(`check the settings, as ${a.as}: systemd can read ${Object.keys(a.settingsCheck).join(" ")}`);
      else out.push(`settings, as ${a.as}: ${Object.entries(a.env).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    }
    out.push("");
  }
  return out.join("\n");
}

// What the plan writes (--write-list): each row once, in plan order. A run action has its own
// declared writes; a run action with none stops the list, unless its command only reads
// (READ_ONLY_RUNS). A write is a whole file and its temp name (applyPlan: <file>.tmp-strong), a dir
// its declared rows or else a folder of root, and strays the strays of root; env: the keys of the settings file and its temp name
// (<file>.strong-new), as its account. The layout check and the settings check: none.
export function planWrites(steps: Step[], envFile: string): Write[] {
  const out: Write[] = [];
  const seen = new Set<string>();
  const add = (w: Write): void => {
    const k = JSON.stringify([w.path, w.kind, w.as]);
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ path: w.path, kind: w.kind, as: w.as });
  };
  for (const s of steps) {
    for (const a of s.actions) {
      if ("run" in a) {
        if (a.writes === undefined) {
          if (READ_ONLY_RUNS.includes(a.run[0])) continue;
          throw new Error(`The step ${s.id} has a command that declares no writes: ${line(a.run)}`);
        }
        a.writes.forEach(add);
      } else if ("write" in a) {
        add(wr(a.write, "whole"));
        add(wr(`${a.write}.tmp-strong`, "temp"));
      } else if ("dir" in a) {
        // ensureSharedDir makes the folder and sets its owner and mode: each folder names its rows.
        if (a.writes === undefined) throw new Error(`The step ${s.id} has a folder that declares no writes: ${a.dir}`);
        a.writes.forEach(add);
      }
      else if ("strays" in a) add(wr(a.strays, "strays"));
      else if ("env" in a) {
        add(wr(envFile, "keys", a.as));
        add(wr(`${envFile}.strong-new`, "temp", a.as));
      }
    }
  }
  return out;
}

export type Exec = (argv: string[], o?: { as?: string; input?: string }) => { code: number; out: string };

export const SETTINGS_MAX = 256 * 1024;

export const realExec: Exec = (argv, o = {}) => {
  const full = o.as ? ["runuser", "-u", o.as, "--", ...argv] : argv;
  const r = spawnSync(full[0], full.slice(1), {
    encoding: "utf8", input: o.input, cwd: "/",
    env: ROOT_ENV as unknown as NodeJS.ProcessEnv,
  });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error.message) : ""}` };
};

// A folder in a folder that an agent may write, or that is sticky (the homes folder of an older
// set-up, 3770; the second account's homes). Made by one mkdir (no -p, so nothing that an agent put there is used); when an entry is there, it is
// taken only when it is a real folder whose owner is root or the owner to be: in a sticky folder no
// agent can then rename or replace it. The owner, the group and the mode are set on the folder
// opened with O_NOFOLLOW (fchown, fchmod): no step follows a link. Null when done, else the reason.
// acl: true when the open folder has an access list entry beyond the base ones (ls shows "+", as
// the helper's own_folder reads it), null when that cannot be read.
export type DirFs = {
  mkdir: (p: string, mode: number) => void; lstat: (p: string) => Stats; open: (p: string, flags: number) => number; fstat: (fd: number) => Stats;
  fchown: (fd: number, uid: number, gid: number) => void; fchmod: (fd: number, mode: number) => void; close: (fd: number) => void;
  acl: (fd: number) => boolean | null;
};
const REAL_DIR_FS: DirFs = {
  mkdir: (p, mode) => { mkdirSync(p, { mode }); }, lstat: lstatSync, open: (p, flags) => openSync(p, flags), fstat: fstatSync,
  fchown: fchownSync, fchmod: fchmodSync, close: closeSync, acl: openFolderAcl,
};

// The ls line of the open folder, through its fd (a link of this process that names that folder,
// whatever its path now is): "+" after the mode means an access list beyond the base entries.
export function openFolderAcl(fd: number): boolean | null {
  const r = spawnSync("ls", ["-ldL", "--", `/proc/${process.pid}/fd/${fd}`], {
    encoding: "utf8", cwd: "/", env: { ...ROOT_ENV, LC_ALL: "C" } as unknown as NodeJS.ProcessEnv, timeout: 10_000, maxBuffer: 64 * 1024,
  });
  if (r.status !== 0 || typeof r.stdout !== "string" || !r.stdout.startsWith("d") || r.stdout.length < 11) return null;
  return r.stdout[10] === "+";
}

// An exact folder, read again on the open folder after its owner and mode are set: a real folder
// of that owner and group, that mode, no access list. Null when it is, else the reason.
function exactProblem(a: DirAction, ids: { uid: number; gid: number }, fd: number, fsx: DirFs): string | null {
  const st = fsx.fstat(fd);
  const mode = a.mode.toString(8).padStart(4, "0");
  if (!st.isDirectory() || st.uid !== ids.uid || st.gid !== ids.gid || (st.mode & 0o7777) !== a.mode) return `${a.dir} is not ${a.owner}:${a.group} ${mode} after the set-up set it. Run it again.`;
  const acl = fsx.acl(fd);
  if (acl === null) return `${a.dir}: its access list cannot be read (ls). Run the set-up again.`;
  if (acl) return `${a.dir} has an access list (ACL) beyond its owner, group and other entries, and the helper does not use such a folder. Look at it, remove it, and run the set-up again.`;
  return null;
}

export function ensureSharedDir(a: DirAction, ids: { uid: number; gid: number }, fsx: DirFs = REAL_DIR_FS): string | null {
  const ok = (uid: number) => uid === 0 || uid === ids.uid;
  try {
    fsx.mkdir(a.dir, 0o700);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return `${a.dir} cannot be made (${(e as NodeJS.ErrnoException).code ?? "error"}).`;
    const st = fsx.lstat(a.dir);
    if (st.isSymbolicLink() || !st.isDirectory() || !ok(st.uid)) return `${a.dir} is there, and it is not a real folder of root${a.owner === "root" ? "" : ` or ${a.owner}`}. Look at it, remove it, and run the set-up again.`;
  }
  let fd: number;
  try {
    fd = fsx.open(a.dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (e) {
    return `${a.dir} cannot be opened as a folder (${(e as NodeJS.ErrnoException).code ?? "error"}).`;
  }
  try {
    const st = fsx.fstat(fd);
    if (!st.isDirectory() || !ok(st.uid)) return `${a.dir} changed while the set-up ran. Run it again.`;
    fsx.fchown(fd, ids.uid, ids.gid);
    fsx.fchmod(fd, a.mode);
    return a.exact ? exactProblem(a, ids, fd, fsx) : null;
  } finally {
    fsx.close(fd);
  }
}

// ------------------------------------------------------------------ the homes folder

// The names that Claude Code or tsx loads from a folder above a session's working folder. A stray
// of such a name was in the homes folder: a session may have read it.
export const LOADED_NAMES: readonly string[] = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude", ".mcp.json", "tsconfig.json", "jsconfig.json", "package.json"];
export const RESTART_SESSIONS_LINE = "Start the fleet master, the leads and the Coordinator again as new sessions: a file that their sessions may have read was in the homes folder.";
export const HELPER_SESSIONS_LINE = "Start the fleet master, the leads and the Coordinator again: this run changed the helper, its config or its sudoers file, and a session that runs keeps the temp folder, the tsconfig and the core limit of its start. A worker that runs gets the core limit at its next start.";
// The last step of the full plan and of `--homes`.
function sessionsStep(o: StrongOpts, note: string): Step {
  return {
    id: "sessions",
    why: `A session of ${o.chiefUser} that runs keeps the TMPDIR, the TSX_TSCONFIG_PATH and the core limit of its start: when this run changed the helper, its config or its sudoers file, one line says to start the fleet master, the leads and the Coordinator again.${note}`,
    actions: [check({ run: ["sh", "-c", HELPER_SESSIONS_SH, "sh", SESSIONS_MARK, HELPER_SESSIONS_LINE], say: true })],
  };
}
export const HELPER_SESSIONS_SH = 'if [ "$1" = 1 ]; then printf "%s\\n" "$2"; else echo "This run did not change the helper, its config or its sudoers file."; fi';
// The new folder of the moved entries: next to the homes folder, so it is above no working folder.
export const movedDir = (homes: string, at: Date): string => `${homes}-moved-${at.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "")}`;

export type StraysFs = {
  readdir: (p: string) => Buffer[]; lstat: (p: string | Buffer) => Stats; mkdir: (p: string, mode: number) => void; rename: (from: Buffer, to: Buffer) => void;
};
const REAL_STRAYS_FS: StraysFs = {
  readdir: (p) => readdirSync(p, { encoding: "buffer" }), lstat: (p) => lstatSync(p), mkdir: (p, mode) => { mkdirSync(p, { mode }); },
  rename: (from, to) => { renameSync(from, to); },
};
const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? "error";
const entryPath = (dir: string, name: Buffer): Buffer => Buffer.concat([Buffer.from(`${dir}/`), name]);
// A name as the log shows it: JSON quoted (a new line or a control character is escaped).
const shown = (name: Buffer): string => JSON.stringify(name.toString("utf8"));

// The entries of the homes folder that move: a name that is not EXACTLY one of HOMES_ENTRIES (the
// bytes: a name that is not UTF-8 moves too), or one of them that is not a real folder (lstat, no
// follow) of its owner (root, the console user's uid, or the workers' uid: ownerUid). Sorted by
// their bytes.
export type StrayIds = { consoleUid: number; agentUid: number | null };
export function findStrays(homes: string, ids: StrayIds, fsx: Pick<StraysFs, "readdir" | "lstat"> = REAL_STRAYS_FS): Buffer[] {
  return fsx.readdir(homes).filter((n) => {
    const key = n.toString("latin1");
    const owner = Object.hasOwn(HOMES_ENTRIES, key) ? HOMES_ENTRIES[key] : undefined;
    if (owner === undefined) return true;
    const want = ownerUid(owner, ids);
    if (want === null) return true;
    try {
      const st = fsx.lstat(entryPath(homes, n));
      return st.isSymbolicLink() || !st.isDirectory() || st.uid !== want;
    } catch {
      return true;
    }
  }).sort(Buffer.compare);
}

// The move of the strays. The new folder is made by one mkdir (no -p: an old folder is never
// used), root's 0700, so no account walks into the moved entries. Each entry moves by a rename (a
// link moves as a link). An entry that cannot move (another file system: EXDEV) stays, and the run
// ends with an error after its other steps. Nothing is removed and nothing is copied.
// lines: what the log says; stuck: the entries that stay; why: nothing moved, and why.
export type StraysResult = { lines: string[]; stuck: string[]; why: string | null };
export function moveStrays(a: StraysAction, ids: StrayIds, now: Date, fsx: StraysFs = REAL_STRAYS_FS): StraysResult {
  let strays: Buffer[];
  try { strays = findStrays(a.strays, ids, fsx); } catch (e) { return { lines: [], stuck: [], why: `${a.strays} cannot be read (${codeOf(e)}).` }; }
  if (strays.length === 0) return { lines: [`${a.strays} holds only the folders of the set-up.`], stuck: [], why: null };
  const moved = movedDir(a.strays, now);
  try { fsx.mkdir(moved, 0o700); } catch (e) { return { lines: [], stuck: [], why: `${moved} cannot be made (${codeOf(e)}). Nothing was moved.` }; }
  let st: Stats;
  try { st = fsx.lstat(moved); } catch (e) { return { lines: [], stuck: [], why: `${moved} cannot be read (${codeOf(e)}). Nothing was moved.` }; }
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== 0 || (st.mode & 0o7777) !== 0o700) {
    return { lines: [], stuck: [], why: `${moved} is not a real folder of root with mode 0700. Nothing was moved.` };
  }
  const lines: string[] = [];
  const stuck: string[] = [];
  for (const n of strays) {
    try {
      fsx.rename(entryPath(a.strays, n), entryPath(moved, n));
      lines.push(`moved ${shown(n)} to ${moved}`);
    } catch (e) {
      stuck.push(`${shown(n)} stays in ${a.strays} (${codeOf(e)}): move it out of that folder, then run the set-up again.`);
    }
  }
  if (strays.some((n) => LOADED_NAMES.includes(n.toString("latin1")))) lines.push(RESTART_SESSIONS_LINE);
  return { lines, stuck, why: null };
}

// The layout check of the homes folder, as the console runs it (homesLayoutNow of
// server/chief/homeslayout.ts): its real path, the entries, the accounts from root's own files.
export type LayoutFs = { lstat: (p: string) => Stats; readdir: (p: string) => string[]; realpath: (p: string) => string; readFile: (p: string) => string };
const REAL_LAYOUT_FS: LayoutFs = { lstat: lstatSync, readdir: (p) => readdirSync(p), realpath: realpathSync, readFile: (p) => readFileSync(p, "utf8") };
export function layoutNow(a: LayoutAction, ids: LayoutIds, fsx: LayoutFs = REAL_LAYOUT_FS): string | null {
  const root = noTrailingSlash(a.layout);
  let real: string;
  try { real = fsx.realpath(root); } catch (e) { return `${root}: no real path (${codeOf(e)})`; }
  let files: AccountFiles;
  try { files = { passwd: fsx.readFile("/etc/passwd"), group: fsx.readFile("/etc/group") }; } catch (e) { return `the account files cannot be read (${codeOf(e)})`; }
  const lstat = (p: string): LayoutStat => {
    const st = fsx.lstat(p);
    return { uid: st.uid, gid: st.gid, mode: st.mode, link: st.isSymbolicLink(), dir: st.isDirectory() };
  };
  const p = homesLayoutProblem({
    root, real, chiefDir: `${real}/chief`, lstat,
    entries: { readdir: fsx.readdir, consoleUid: ids.consoleUid, agentUid: ids.workerUid },
    accounts: { files, chiefUid: ids.chiefUid, workerUid: ids.workerUid },
  });
  return p === null ? null : `${p.path}: ${p.why}`;
}

// ---- BEGIN COPY of server/chief/homeslayout.ts (all of it after its import line).
// strong-root.homes.test.ts fails when the two texts differ: change that file, then copy it here.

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
// ---- END COPY of server/chief/homeslayout.ts

// The uid of an account and the gid of a group, from root's own lookup.
function idsOf(exec: Exec, owner: string, group: string): { uid: number; gid: number } | string {
  const u = exec(["id", "-u", "--", owner]);
  const g = exec(["getent", "group", group]);
  const uid = Number(u.out.trim());
  const gid = Number(g.out.trim().split(":")[2]);
  if (u.code !== 0 || !/^\d+$/.test(u.out.trim())) return `no account ${owner}`;
  if (g.code !== 0 || !Number.isInteger(gid) || gid < 0) return `no group ${group}`;
  return { uid, gid };
}

export type ApplyDeps = {
  exec?: Exec; writeFile?: (path: string, text: string) => void; dir?: (a: DirAction) => string | null; envFile: string; log?: (s: string) => void;
  // The accounts whose uids fill the marks (the plan's options).
  opts?: Pick<StrongOpts, "agentUser" | "chiefUser">;
  // The strays and layout actions (tests): the real file system and the clock by default.
  strays?: (a: StraysAction) => StraysResult; layout?: (a: LayoutAction) => string | null;
  // The last line of a run that passed (`--homes` has its own).
  done?: string;
};
export type LayoutIds = { consoleUid: number; chiefUid: number; workerUid: number };

// Run the plan as root, step by step. The first action that fails stops it: the step, what
// failed and the output are printed, and the exit code is 1.
export function applyPlan(steps: Step[], d: ApplyDeps): number {
  const exec = d.exec ?? realExec;
  const log = d.log ?? ((s) => console.log(s));
  const write = d.writeFile ?? ((p: string, t: string) => writeFileSync(p, t, { mode: 0o600 }));
  let changed = false;
  let sessions = false;
  // A stop after a change of the helper or its config still asks for the new starts.
  const fail = (s: Step, what: string, out: string) => {
    log(`✖ ${s.id}: ${what}\n${printable(out.trim()).split("\n").slice(-12).map((l) => `    ${l}`).join("\n")}`);
    if (sessions) log(HELPER_SESSIONS_LINE);
    return 1;
  };
  // The uid of each account of a mark, read when a mark is first met (the account exists then).
  const accounts = { [AGENT_UID_MARK]: (d.opts ?? STRONG_DEFAULTS).agentUser, [CHIEF_UID_MARK]: (d.opts ?? STRONG_DEFAULTS).chiefUser };
  const uids = new Map<string, string>();
  const uidOf = (mark: keyof typeof accounts): { uid: string } | { out: string } => {
    const have = uids.get(mark);
    if (have) return { uid: have };
    const r = exec(["id", "-u", accounts[mark]]);
    const uid = r.out.trim();
    if (r.code !== 0 || !/^[1-9][0-9]*$/.test(uid)) return { out: r.out };
    uids.set(mark, uid);
    return { uid };
  };
  const fill = (s: Step, text: string): string | null => {
    let t = text;
    for (const mark of [AGENT_UID_MARK, CHIEF_UID_MARK] as const) {
      if (!t.includes(mark)) continue;
      const u = uidOf(mark);
      if ("out" in u) { fail(s, `the uid of ${accounts[mark]}`, u.out); return null; }
      t = t.split(mark).join(u.uid);
    }
    return t;
  };
  // The settings file, as its user reads it: at most SETTINGS_MAX bytes, within 30 s; or why not.
  const readSettings = (as: string): { text: string } | { why: string } => {
    const r = exec(["timeout", "-s", "KILL", "30", "head", "-c", String(SETTINGS_MAX + 1), "--", d.envFile], { as });
    if (r.code !== 0) return { why: `${as} cannot read ${d.envFile}` };
    if (Buffer.byteLength(r.out) > SETTINGS_MAX) return { why: `${d.envFile} is larger than ${SETTINGS_MAX} bytes` };
    return { text: r.out };
  };
  // The uid of an account, by root's lookup (the strays and layout actions).
  const idOf = (name: string): number | null => {
    const r = exec(["id", "-u", name]);
    return r.code === 0 && /^[0-9]+$/.test(r.out.trim()) ? Number(r.out.trim()) : null;
  };
  let stuck: string[] = [];
  for (const s of steps) {
    log(`→ ${s.id}: ${s.why}`);
    for (const a of s.actions) {
      if ("run" in a) {
        if (a.unless && exec(a.unless).code === 0) continue;
        const argv = a.run.map((x) => (x === CHANGED_MARK ? (changed ? "1" : "0") : x === SESSIONS_MARK ? (sessions ? "1" : "0") : x));
        const r = exec(argv, a.as ? { as: a.as } : {});
        if (r.code !== 0) return fail(s, a.fail ?? line(argv), r.out);
        if (a.changes) changed = true;
        if (a.sessions) sessions = true;
        if (a.say && r.out.trim()) log(printable(r.out.trim()).split("\n").slice(-12).map((l) => `    ${l}`).join("\n"));
      } else if ("dir" in a) {
        const why = (d.dir ?? ((x: DirAction) => { const ids = idsOf(exec, x.owner, x.group); return typeof ids === "string" ? ids : ensureSharedDir(x, ids); }))(a);
        if (why !== null) return fail(s, `folder ${a.dir}`, why);
      } else if ("strays" in a) {
        const r = (d.strays ?? ((x: StraysAction): StraysResult => {
          const [consoleUid, agentUid] = [idOf(x.owner), idOf(x.agent)];
          if (consoleUid === null) return { lines: [], stuck: [], why: `no account ${x.owner}` };
          if (agentUid === null) return { lines: [], stuck: [], why: `no account ${x.agent}` };
          return moveStrays(x, { consoleUid, agentUid }, new Date());
        }))(a);
        if (r.why !== null) return fail(s, r.why, "");
        for (const l of r.lines) log(`    ${printable(l)}`);
        stuck = [...stuck, ...r.stuck];
      } else if ("layout" in a) {
        // An entry that stays: the run fails at its end, with that entry's line.
        if (stuck.length > 0) continue;
        const why = (d.layout ?? ((x: LayoutAction): string | null => {
          const [consoleUid, chiefUid, workerUid] = [idOf(x.consoleUser), idOf(x.chiefUser), idOf(x.agentUser)];
          if (consoleUid === null || chiefUid === null || workerUid === null) return `no uid of ${x.consoleUser}, ${x.chiefUser} or ${x.agentUser}`;
          return layoutNow(x, { consoleUid, chiefUid, workerUid });
        }))(a);
        if (why !== null) return fail(s, `the layout of ${a.layout}: ${why}`, "");
      } else if ("settingsCheck" in a) {
        const read = readSettings(a.as);
        if ("why" in read) return fail(s, read.why, "");
        // The uids are known later: a plain number stands in for each mark.
        const set = Object.fromEntries(Object.entries(a.settingsCheck).map(([k, v]) => [k, v.split(AGENT_UID_MARK).join("1").split(CHIEF_UID_MARK).join("1")]));
        const next = settingsText(read.text, set);
        if (typeof next !== "string") return fail(s, `${d.envFile}: ${next.refused}. Change that, then run the set-up again.`, "");
      } else if ("write" in a) {
        // Root's own folders only (/etc): a new name, checked, its owner and mode, then its place. A
        // failure leaves the file in place as it was and takes the new name away. sudo reads no file
        // of sudoers.d with a "." in its name, so it never reads the new name.
        const tmp = `${a.write}.tmp-strong`;
        const text = fill(s, a.text);
        if (text === null) return 1;
        write(tmp, text);
        if (a.check) {
          const r = exec([...a.check, tmp]);
          if (r.code !== 0) { exec(["rm", "-f", tmp]); return fail(s, `${a.check.join(" ")} ${tmp}`, r.out); }
        }
        // A change of the helper's config or sudoers file only when its bytes differ from the file in place.
        const same = a.sessions === true && exec(["cmp", "-s", "--", tmp, a.write]).code === 0;
        for (const argv of [["chown", `${a.owner}:${a.group}`, tmp], ["chmod", a.mode.toString(8), tmp], ["mv", "-f", tmp, a.write]]) {
          const r = exec(argv);
          if (r.code !== 0) { exec(["rm", "-f", tmp]); return fail(s, line(argv), r.out); }
        }
        if (a.sessions && !same) sessions = true;
      } else {
        // The settings file is the console user's: that user reads it and writes it. systemd reads it
        // for the console: root writes only a text that systemd reads with the new values, and
        // reads it back. No text of the file is ever printed (it holds secrets).
        const read = readSettings(a.as);
        if ("why" in read) return fail(s, read.why, "");
        const cur = read.text;
        const set: Record<string, string> = {};
        for (const [k, v] of Object.entries(a.env)) {
          const filled = fill(s, v);
          if (filled === null) return 1;
          set[k] = filled;
        }
        // The same values for systemd: no write, and nothing for the restart to do.
        const now = systemdValues(cur);
        if (settingsRefusal(cur) === null && Object.entries(set).every(([k, v]) => now.get(k) === v)) continue;
        const next = settingsText(cur, set);
        if (typeof next !== "string") return fail(s, `${d.envFile}: ${next.refused}. Change that, then run the set-up again.`, "");
        changed = true;
        const w = exec(["sh", "-c", 'umask 077 && cat > "$1.strong-new" && mv -f "$1.strong-new" "$1"', "sh", d.envFile], { as: a.as, input: next });
        if (w.code !== 0) return fail(s, `${a.as} cannot write ${d.envFile}`, "");
        // Success only when the file says the new values, by the rules that systemd reads it with.
        const back = readSettings(a.as);
        const got = "why" in back ? null : systemdValues(back.text);
        if (got === null || "why" in back || settingsRefusal(back.text) !== null || !Object.entries(set).every(([k, v]) => got.get(k) === v)) {
          return fail(s, `${d.envFile} does not hold the new settings after the write`, "");
        }
      }
    }
  }
  // An entry that could not move: the other steps ran, and the run fails here.
  if (stuck.length > 0) {
    log(`✖ Entries stay in the homes folder:\n${stuck.map((l) => `    ${printable(l)}`).join("\n")}`);
    return 1;
  }
  log(d.done ?? `✔ Strong protection is set up. ${PRODUCT} runs with it now (on a server where it did not run: from its first start).`);
  return 0;
}

// Root's own lookup of the console user: its uid and its home.
export function lookupUser(user: string, exec: Exec): Who | null {
  const r = exec(["getent", "passwd", user]);
  const p = r.out.trim().split(":");
  if (r.code !== 0 || p.length < 7 || p[0] !== user || !/^[0-9]+$/.test(p[2]) || !okPath(p[5])) return null;
  return { user, uid: Number(p[2]), home: p[5] };
}

// ------------------------------------------------------------------ the settings file

// The console's settings file, as systemd reads it for the console (EnvironmentFile=;
// src/basic/env-file.c parse_env_file_internal of systemd 255, the system of Ubuntu 24.04): each
// assignment, and where its text is: [start, stop) from its key's first character to the line end
// that ends its value (that line end is not in it), `end` after that line end. A line end is "\n"
// or "\r"; white space is " ", "\t" and line ends only (not U+00A0, not a BOM); "#" or ";" where a
// key may start opens a comment; a value may be quoted ('…', "…"), and a quote or a backslash
// before a line end joins lines.
export type Assign = { key: string; value: string; start: number; stop: number; end: number };
export type EnvRead = { assigns: Assign[]; state: string; quoteAt: number };

export function readSystemdEnv(text: string): EnvRead {
  const NL = "\n\r", WS = " \t\n\r";
  const assigns: Assign[] = [];
  let state = "PRE_KEY", key = "", value = "", keyWs = -1, valueWs = -1, start = 0, quoteAt = -1;
  const push = (at: number, nl: boolean) => {
    const k = keyWs >= 0 ? key.slice(0, keyWs) : key;
    const v = state === "VALUE" && valueWs >= 0 ? value.slice(0, valueWs) : value;
    assigns.push({ key: k, value: v, start, stop: at, end: nl ? at + 1 : at });
    key = ""; value = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    switch (state) {
      case "PRE_KEY":
        if (c === "#" || c === ";") state = "COMMENT";
        else if (!WS.includes(c)) { state = "KEY"; keyWs = -1; key = c; start = i; }
        break;
      case "KEY":
        if (NL.includes(c)) { state = "PRE_KEY"; key = ""; }
        else if (c === "=") { state = "PRE_VALUE"; valueWs = -1; value = ""; }
        else { if (!WS.includes(c)) keyWs = -1; else if (keyWs < 0) keyWs = key.length; key += c; }
        break;
      case "PRE_VALUE":
        if (NL.includes(c)) { push(i, true); state = "PRE_KEY"; }
        else if (c === "'") { state = "SINGLE_QUOTE_VALUE"; quoteAt = i; }
        else if (c === '"') { state = "DOUBLE_QUOTE_VALUE"; quoteAt = i; }
        else if (c === "\\") state = "VALUE_ESCAPE";
        else if (!WS.includes(c)) { state = "VALUE"; value += c; }
        break;
      case "VALUE":
        if (NL.includes(c)) { push(i, true); state = "PRE_KEY"; }
        else if (c === "\\") { state = "VALUE_ESCAPE"; valueWs = -1; }
        else { if (!WS.includes(c)) valueWs = -1; else if (valueWs < 0) valueWs = value.length; value += c; }
        break;
      case "VALUE_ESCAPE":
        state = "VALUE";
        if (!NL.includes(c)) value += c;
        break;
      case "SINGLE_QUOTE_VALUE":
        if (c === "'") state = "PRE_VALUE"; else value += c;
        break;
      case "DOUBLE_QUOTE_VALUE":
        if (c === '"') state = "PRE_VALUE"; else if (c === "\\") state = "DOUBLE_QUOTE_VALUE_ESCAPE"; else value += c;
        break;
      case "DOUBLE_QUOTE_VALUE_ESCAPE":
        state = "DOUBLE_QUOTE_VALUE";
        if ('"\\`$'.includes(c)) value += c; else if (c !== "\n") value += `\\${c}`;
        break;
      case "COMMENT":
        if (c === "\\") state = "COMMENT_ESCAPE"; else if (NL.includes(c)) state = "PRE_KEY";
        break;
      case "COMMENT_ESCAPE":
        state = NL.includes(c) ? "PRE_KEY" : "COMMENT";
        break;
    }
  }
  if (["PRE_VALUE", "VALUE", "VALUE_ESCAPE", "SINGLE_QUOTE_VALUE", "DOUBLE_QUOTE_VALUE", "DOUBLE_QUOTE_VALUE_ESCAPE"].includes(state)) push(text.length, false);
  return { assigns, state, quoteAt };
}

// The values that systemd reads: the last assignment of a key wins.
export function systemdValues(text: string): Map<string, string> {
  return new Map(readSystemdEnv(text).assigns.map((a) => [a.key, a.value]));
}

// A value that root writes into the settings: a path or a number, nothing that systemd reads
// otherwise (no space, quote or backslash).
const PLAIN_VALUE = /^[A-Za-z0-9._/:@-]*$/;
const lineOf = (text: string, at: number): number => text.slice(0, at).split(/\r\n|\n|\r/).length;

// Why root does not write these keys into this text, or null. Refused: a NUL (systemd stops reading
// there), bytes that are not UTF-8 (systemd refuses them in a key or a value; root reads the text
// as UTF-8, so it cannot tell such bytes from the character U+FFFD, and refuses both, in a comment
// too), a comment line that ends with a
// backslash (systemd before 254 joins the next line to it), and a text that ends inside a quoted
// value or after a backslash (a key added at the end would be in it). Every other form is read by
// systemd's rules (CRLF, "KEY = v", quotes, "export X=1", a backslash at a line end).
export function settingsRefusal(text: string): string | null {
  if (text.includes("\u0000")) return `line ${lineOf(text, text.indexOf("\u0000"))} holds a NUL character`;
  if (text.includes("\ufffd")) return `line ${lineOf(text, text.indexOf("\ufffd"))} holds bytes that are not UTF-8, or the character U+FFFD (root cannot tell them apart)`;
  const lines = text.split(/\r\n|\n|\r/);
  for (let n = 0; n < lines.length; n++) if (/^[ \t]*[#;]/.test(lines[n]) && lines[n].endsWith("\\")) return `line ${n + 1} is a comment that ends with a backslash`;
  const r = readSystemdEnv(text);
  if (r.state.includes("QUOTE")) return `the quoted value of line ${lineOf(text, r.quoteAt)} does not end`;
  if (r.state === "VALUE_ESCAPE") return "the last line ends with a backslash";
  return null;
}

// The text with these keys set, by systemd's reading: the first assignment of a key becomes
// KEY=value (its line end stays), its other assignments go (with their line ends), a key that is
// not there is added at the end. Every other character stays. Refused (a string) when the text is
// refused, a value is not plain, or the result would not read as the old values with these set.
export function settingsText(text: string, set: Record<string, string>): string | { refused: string } {
  const why = settingsRefusal(text);
  if (why) return { refused: why };
  for (const [k, v] of Object.entries(set)) if (!PLAIN_VALUE.test(v)) return { refused: `the value of ${k} is not plain` };
  const r = readSystemdEnv(text);
  const cuts: { from: number; to: number; put: string }[] = [];
  const done = new Set<string>();
  for (const a of r.assigns) {
    if (!Object.hasOwn(set, a.key)) continue;
    cuts.push(done.has(a.key) ? { from: a.start, to: a.end, put: "" } : { from: a.start, to: a.stop, put: `${a.key}=${set[a.key]}` });
    done.add(a.key);
  }
  let out = "";
  let at = 0;
  for (const c of cuts) { out += text.slice(at, c.from) + c.put; at = c.to; }
  out += text.slice(at);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  for (const [k, v] of Object.entries(set)) {
    if (done.has(k)) continue;
    if (out.length > 0 && readSystemdEnv(out).state !== "PRE_KEY") out += eol;
    out += `${k}=${v}${eol}`;
  }
  const want = systemdValues(text);
  for (const [k, v] of Object.entries(set)) want.set(k, v);
  const got = systemdValues(out);
  const same = got.size === want.size && [...want].every(([k, v]) => got.get(k) === v);
  return same && settingsRefusal(out) === null ? out : { refused: "the keys cannot be set so that systemd reads them" };
}

// ------------------------------------------------------- the facts, through a pipe

export const FACTS_MAX = 64 * 1024;
// Output of another account's command, as root prints it: printable characters only (no terminal
// escape, no false line of root).
export const printable = (s: string): string => s.replace(/[^\n\x20-\x7e]/g, "?");
export const FACTS_SECONDS = 90;

// A command of another user whose output root reads: at most `max` bytes, within `ms`. Then root
// stops reading, kills the command's process group, and goes on: a process of that user that
// keeps the pipe open (it left the group) holds root no longer.
export type PipeResult = { code: number; out: string } | { why: string };
export const STDERR_MAX = 4096;
export type Pipe = (argv: string[], o: { as: string; max: number; ms: number }) => Promise<PipeResult>;

export function pipeRun(argv: string[], max: number, ms: number): Promise<PipeResult> {
  return new Promise((done) => {
    const c = spawn(argv[0], argv.slice(1), { cwd: "/", env: ROOT_ENV as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const out: Buffer[] = [];
    let size = 0;
    let err = "";
    let ended = false;
    // After the exit of the child its group id can belong to another process: no kill then.
    let exited = false;
    const end = (r: PipeResult, kill: boolean) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (kill && !exited && c.pid) { try { process.kill(-c.pid, "SIGKILL"); } catch { /* gone */ } }
      c.stdout.destroy();
      c.stderr.destroy();
      done(r);
    };
    const timer = setTimeout(() => end({ why: `no answer within ${Math.round(ms / 1000)} s` }, true), ms);
    c.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > max) end({ why: `more than ${max} bytes` }, true);
      else out.push(b);
    });
    c.stderr.on("data", (b: Buffer) => { if (err.length < STDERR_MAX) err = `${err}${b.toString("utf8")}`.slice(0, STDERR_MAX); });
    c.on("exit", () => { exited = true; });
    c.on("error", (e) => end({ why: e.message }, false));
    c.on("close", (code) => {
      const text = Buffer.concat(out).toString("utf8");
      end({ code: code ?? 1, out: code === 0 ? text : `${text}${err}` }, false);
    });
  });
}

export const realPipe: Pipe = (argv, o) => pipeRun(["runuser", "-u", o.as, "--", ...argv], o.max, o.ms);

// The console user's facts: the product's own path functions (bin/lib/strong.ts strongFacts), from
// its code folder `app`, with a clean env. Its own `timeout` ends it too.
export function factsArgv(app: string, home: string, path: string): string[] {
  return [
    "sh", "-c", `cd "$1" && exec timeout -s KILL ${FACTS_SECONDS} env -i HOME="$2" PATH="$3" TSX_DISABLE_CACHE=1 node_modules/.bin/tsx ${NAMES.cliEntry} strong-setup --print-facts`,
    "sh", app, home, path,
  ];
}

export async function readFacts(pipe: Pipe, user: string, home: string, app: string, path: string): Promise<unknown> {
  const r = await pipe(factsArgv(app, home, path), { as: user, max: FACTS_MAX, ms: (FACTS_SECONDS + 5) * 1000 });
  if ("why" in r) throw new Error(`The facts of ${user} could not be read: ${r.why}.`);
  if (r.code !== 0) throw new Error(`The facts of ${user} could not be read:\n${printable(r.out.trim().slice(-600))}`);
  try { return JSON.parse(r.out); } catch { throw new Error(`The facts of ${user} are not readable.`); }
}

// ------------------------------------------------------------------ the root copy

// Root's own state folder (the updater's: release-format.md §10).
export const ROOT_STATE_DIR = "/var/lib/choibot-update";
// The folders of the system: no fact of a root copy run may point into one, or be a folder above one.
const SYSTEM_DIRS = ["/etc", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/boot", "/root", "/proc", "/sys", "/dev", "/run", "/var", ROOT_STATE_DIR];
// What root runs or installs from the copy: these must be there (copyRefusal checks the whole copy).
export const COPY_FILES = ["node/bin/node", "app/bin/lib/strong-root.ts", "app/deploy/choibot-agent-exec", "gh/bin/gh"];
export const COPY_DIRS = ["node", "node/bin", "app", "app/bin", "app/bin/lib", "app/deploy", "gh", "gh/bin"];
// The format's cap on the entries of a release (release-format.md §3; scripts/release/build.sh).
export const COPY_ENTRIES_MAX = 400_000;
export type RootCopy = { copy: string };

// The facts that the plan of a root copy uses, by field. The tools of the facts (nodeDir, claude,
// gh, dtach) are not used: Node and gh come from the copy, and Claude Code and dtach stay.
function usedFacts(f: StrongFacts): [string, string][] {
  const one: [string, string | null][] = [
    ["app", f.app], ["envFile", f.envFile], ["widgetsDir", f.widgetsDir], ["workspace", f.workspace], ["worktreeRoot", f.worktreeRoot],
    ["agentDataDir", f.agentDataDir], ["claudeDir", f.claudeDir],
  ];
  return [
    ...one.filter((x): x is [string, string] => x[1] !== null),
    ...f.privateDirs.map((p): [string, string] => ["privateDirs", p]), ...f.privateFiles.map((p): [string, string] => ["privateFiles", p]),
  ];
}

const inOrAt = (p: string, d: string): boolean => p === d || p.startsWith(`${d}/`);

// Why these facts are refused for a run from the root copy `copy` (the field, and where it points),
// or null. A used fact may not be in, or a folder above: the copy, a folder of the system (/run and
// /var too), the homes of the other accounts (the agents' homes folder, their home folders, any
// other folder under /home but the console user's own home). The records of the persistent agents
// are only compared (oldLayoutRefusal): their folders are in the agents' homes folder.
export function factRefusal(f: StrongFacts, copy: string, o: StrongOpts = STRONG_DEFAULTS): string | null {
  if (f.unit !== NAMES.unit) return `unit: not ${NAMES.unit}`;
  const closed = [copy, ...SYSTEM_DIRS, o.homesRoot, `/home/${o.agentUser}`, `/home/${o.chiefUser}`];
  const check = (k: string, p: string, also: string[]): string | null => {
    if (p === "/") return `${k}: the root folder`;
    const name = (d: string) => (d === copy ? "the root copy of the release" : d);
    const inside = [...closed, ...also].find((d) => inOrAt(p, d));
    if (inside) return `${k}: in ${name(inside)}`;
    const above = [...closed, ...also].find((d) => d.startsWith(`${p}/`));
    if (above) return `${k}: a folder above ${name(above)}`;
    if (inOrAt(p, "/home") && !inOrAt(p, f.home)) return `${k}: in /home, outside the home of ${f.user}`;
    return null;
  };
  for (const [k, p] of usedFacts(f)) { const why = check(k, p, []); if (why) return why; }
  for (const x of f.persistent) {
    const why = check("persistent", x.cwd, []);
    if (why && !inOrAt(x.cwd, o.homesRoot)) return why;
  }
  return null;
}

// root's alone: a real folder or file of root that no other account can write (no setuid or setgid
// file). A link: root's (its own mode means nothing); it is not followed.
const rootsOnly = (st: Stats, dir: boolean): boolean =>
  !st.isSymbolicLink() && (dir ? st.isDirectory() : st.isFile()) && st.uid === 0 && (st.mode & 0o022) === 0 && (dir || (st.mode & 0o6000) === 0);

export type CopyFs = { lstat: (p: string) => Stats; readdir: (p: string) => string[] };
const REAL_COPY_FS: CopyFs = { lstat: lstatSync, readdir: (p) => readdirSync(p) };

// Why root does not run from this copy, or null: every folder from the copy up to /, and every entry
// of the copy (links not followed), must be root's alone; what root runs or installs must be there.
export function copyRefusal(copy: string, fsx: CopyFs = REAL_COPY_FS, max = COPY_ENTRIES_MAX): string | null {
  if (!okPath(copy)) return `${copy} is not a plain full path`;
  const stat = (p: string): Stats | string => { try { return fsx.lstat(p); } catch { return `${p} is not there`; } };
  const notRoots = (p: string, what: string) => `${p} is not a ${what} of root that only root can write`;
  for (let d = copy; ; d = dirname(d)) {
    const st = stat(d);
    if (typeof st === "string") return st;
    if (!rootsOnly(st, true)) return notRoots(d, "folder");
    if (d === "/") break;
  }
  for (const [list, dir] of [[COPY_DIRS, true], [COPY_FILES, false]] as const) {
    for (const x of list) {
      const st = stat(join(copy, x));
      if (typeof st === "string") return st;
      if (!rootsOnly(st, dir)) return notRoots(join(copy, x), dir ? "folder" : "file");
    }
  }
  const todo = [copy];
  let seen = 0;
  while (todo.length > 0) {
    const d = todo.pop()!;
    for (const name of fsx.readdir(d)) {
      if (++seen > max) return `${copy} holds more than ${max} entries`;
      const p = join(d, name);
      const st = stat(p);
      if (typeof st === "string") return st;
      if (st.isSymbolicLink()) { if (st.uid !== 0) return `${p} is a link that is not root's`; continue; }
      if (st.isDirectory()) { if (!rootsOnly(st, true)) return notRoots(p, "folder"); todo.push(p); continue; }
      if (!st.isFile()) return `${p} is not a file, a folder or a link`;
      if (!rootsOnly(st, false)) return notRoots(p, "file");
    }
  }
  return null;
}

// The process of a root copy run.
export type Proc = { env: Record<string, string | undefined>; execArgv: string[]; execPath: string; cwd: string; uid: number; self: string };

// The copy of this file's own run: <copy>/app/bin/lib/strong-root.ts.
export const copyOf = (self: string): string => resolve(dirname(self), "..", "..", "..");

export function processRefusal(p: Proc, copy: string): string | null {
  if (p.uid !== 0) return "The set-up from a root copy changes root's files: run it as root.";
  const keys = Object.keys(p.env).filter((k) => p.env[k] !== undefined);
  if (keys.length !== 1 || p.env.PATH !== FIXED_PATH) return `The environment must be PATH=${FIXED_PATH} and nothing else (env -i): no NODE_OPTIONS, no other key.`;
  if (p.execArgv.length > 0) return "Node runs with options: run it with none.";
  if (p.execPath !== join(copy, "node", "bin", "node")) return `Node must be the copy's own (${join(copy, "node", "bin", "node")}).`;
  if (p.self !== join(copy, "app", "bin", "lib", "strong-root.ts")) return "This file is not in the app folder of a copy.";
  if (p.cwd !== copy && !p.cwd.startsWith(`${copy}/`)) return `The working folder must be in the copy (${copy}).`;
  return null;
}

// One root file from the copy: root reads root's file, writes it under a new name with its owner
// and mode, and renames it into place (a process that has the old one open keeps it). The same
// bytes in a regular file: no copy. The owner and the mode are set each time.
// sessions: the new file counts as a change of the helper (SESSIONS_MARK).
function fromRootCopy(src: string, dest: string, mode: string, sessions = false): Action[] {
  const same = ["sh", "-c", SAME_FILE, "sh", src, dest];
  return [
    { run: ["install", "-o", "root", "-g", "root", "-m", mode, "-T", "--", src, `${dest}.new`], unless: same },
    { run: ["mv", "-f", "-T", "--", `${dest}.new`, dest], unless: same, ...(sessions ? { sessions: true as const } : {}) },
    { run: ["chown", "root:root", "--", dest] },
    { run: ["chmod", mode, "--", dest] },
  ];
}

// Node from the copy ($1) into the tools folder ($2); every mode is set by `chmod -R a+rX,go-w`, so
// no umask changes them (procOf fixes root's umask too). The same files
// (diff -rq): no copy, but the owner and the modes are set again (the same bytes are not enough).
// Else a new folder of root, checked like the user's Node of a first set-up, then two renames.
// Between the two renames there is NO folder $2, for the start of the second mv (about 3 ms,
// measured on an 8-core server): a start of node in that moment fails. A process that runs keeps
// its files.
export const NODE_FROM_COPY = [
  "set -o pipefail",
  'if [ -d "$2" ] && [ ! -L "$2" ] && diff -rq --no-dereference -- "$1" "$2" > /dev/null 2>&1; then',
  '  chown -R -h root:root -- "$2" && chmod -R a+rX,go-w,u-s,g-s -- "$2" || exit 1',
  '  echo "Node is the release\'s already: its owner and modes are set, no other change."; exit 0',
  'fi',
  'rm -rf -- "$2.new" "$2.old" && install -d -o root -g root -m 0700 -- "$2.new" || exit 1',
  'tar -C "$1" -cf - . | tar -C "$2.new" -xf - --no-same-owner --no-same-permissions || exit 1',
  'chmod -R a+rX,go-w,u-s,g-s -- "$2.new" || exit 1',
  'if [ -n "$(find "$2.new" \\( -type b -o -type c -o -type p -o -type s -o -perm /6000 \\) -print -quit)" ]; then echo "The Node folder of the release holds a device, a pipe, a socket or a setuid file."; rm -rf -- "$2.new"; exit 1; fi',
  'chmod 0755 -- "$2.new" || exit 1',
  'if [ -e "$2" ] || [ -L "$2" ]; then mv -T -- "$2" "$2.old" || exit 1; fi',
  'mv -T -- "$2.new" "$2" || exit 1',
  'rm -rf -- "$2.old"',
  'echo "Node is the release\'s now."',
].join("\n");

// The console does not run: no process in the cgroup of its unit or below it (cgroup.events:
// "populated 1") under the user manager. The account can make more folders of that name in its
// part of the tree: each one is tested (at most CGROUP_NAMES_MAX of them; more is a refusal), with
// one `find` under a time limit and the shell's own reads. The agents run in scopes of their own,
// so they are not in it. A process of the account outside the unit's cgroup is not looked for:
// the accepted limit (that account owns the console). Its arguments: the console's uid, the unit
// (root's fixed name), the cgroup root. Run by bash.
export const CGROUP_NAMES_MAX = 100;
export const CONSOLE_STOPPED_CHECK = [
  'systemctl is-active --quiet "user@$1.service" || { echo "The user manager does not run: the console does not run."; exit 0; }',
  'cg=$(systemctl show -p ControlGroup --value "user@$1.service")',
  '[ -n "$cg" ] && [ -d "$3$cg" ] || { echo "The cgroup of the user manager of $1 is not there."; exit 1; }',
  // find exits 1 when a folder goes away during its walk (an agent's scope that ended): such a
  // folder held no process, so the list goes on. The time limit (timeout: 124, or 137 with KILL)
  // and any other failure (find cannot run) refuse.
  'list=$(timeout -s KILL 20 find "$3$cg" -type d -name "$2" -print 2>/dev/null); rc=$?',
  'if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then echo "The cgroup tree of the user manager of $1 could not be read within 20 seconds."; exit 1; fi',
  'if [ "$rc" != 0 ] && [ "$rc" != 1 ]; then echo "The cgroup tree of the user manager of $1 could not be read (find: $rc)."; exit 1; fi',
  'n=0',
  'while IFS= read -r d; do',
  '  [ -n "$d" ] || continue',
  '  n=$((n + 1))',
  `  [ "$n" -le ${CGROUP_NAMES_MAX} ] || { echo "More than ${CGROUP_NAMES_MAX} folders named $2 in the cgroup tree of the user manager of $1."; exit 1; }`,
  '  [ -r "$d/cgroup.events" ] || continue',
  '  while IFS= read -r l; do [ "$l" = "populated 1" ] && { echo "The console ($2) runs."; exit 1; }; done < "$d/cgroup.events"',
  'done <<< "$list"',
  'echo "The console does not run."',
].join("\n");

// ------------------------------------------------------------------ the run from a root copy

const USAGE = `strong-root.ts --user <console user> --app <its running code folder> [--dry-run | --write-list]
  Root's set-up of strong protection from a root copy of a release (see the head of this file).
  --write-list: what the run writes, as one JSON line {"v":1,"writes":[{"path","kind","as"}, ...]}; nothing changes.
strong-root.ts --homes --user <console user> --app <its running code folder> [--dry-run]
  The set-up step of the agents' homes folder only, on a server with the second account (homesPlan).`;

// ------------------------------------------------------------------ --homes

// The set-up step of the homes folder on a server that strong protection already runs on with the
// second account (deploy/RUNBOOK.md, "Close the agents' homes folder"). From a root copy, as the
// full run; it reads no fact (every path is root's own: STRONG_DEFAULTS, the helper's config, its
// sudoers file) and it may run while the console runs. Its steps: first the agent accounts cannot
// add cron or at jobs (a job that stops the run stops it before any other change); the helper's
// config gets the second account's temp folder and the console's tsconfig; that folder; the helper's
// sudoers file gets the core line (coreLine); the helper of the copy; the homes folder 2750, its
// strays out, its folders; the check; the line that asks for new starts of the persistent sessions
// when the helper or its config changed (a later stop prints it too). The SSH step comes second
// (sshd's drop-in file, then a reload of sshd). Nothing else: no package, account, group, other line
// of the sudoers file, settings file or restart of the console.
// `conf` and `sudoers`: the texts of the helper's config and of its sudoers file.
export function homesPlan(o: StrongOpts, app: string, u: string, copy: string, conf: string, sudoers: string): Step[] {
  const names = accountsRefusal(o);
  if (names) throw new Error(names);
  const homes = chiefHomes(o);
  const nextConf = confWithKeys(conf, {
    CHIEF_TMP_DIR: chiefTmpDir(o), CHIEF_TSCONFIG: `${app}/tsconfig.json`, HEADLESS_DIR: headlessDirOf(o), CHIEF_HEADLESS_DIR: chiefHeadlessDirOf(o),
  });
  return [
    jobsStep(o),
    sshStep(o),
    {
      id: "helper-config",
      why: `${o.helperConf} gets CHIEF_TMP_DIR and CHIEF_TSCONFIG (the second account's temp folder, the console's tsconfig.json), HEADLESS_DIR and CHIEF_HEADLESS_DIR (the folders of the agents with no terminal); its other lines stay. A helper that runs now ignores these keys.`,
      actions: [{ write: o.helperConf, text: nextConf, mode: 0o644, owner: "root", group: "root", sessions: true }],
    },
    { id: "chief-tmp", why: `The temp folder of ${o.chiefUser}: ${chiefTmpDir(o)}, its own, 0700.`, actions: chiefTmpActions(o) },
    {
      id: "sudoers",
      why: `${o.sudoers} gets the core limit of the helper: a crash of an agent gives its memory to no program and no file (the crash reporter of this server stays as it is). Its other lines stay. Before the new helper, which starts no agent without that limit on a server with a crash reporter; a helper that runs now works with it. An agent that runs now, a worker too, gets the limit at its next start.`,
      actions: [{ write: o.sudoers, text: sudoersWithCore(sudoers, o), mode: 0o440, owner: "root", group: "root", check: ["visudo", "-cf"], sessions: true }],
    },
    { id: "helper", why: `The helper of the release: ${o.helper}.`, actions: writesAll(fromRootCopy(join(copy, "app", "deploy", "choibot-agent-exec"), o.helper, "0755", true), placed(o.helper, "whole")) },
    {
      id: "homes",
      why: `The homes folder: root's, ${o.group}, 2750 (only root adds an entry); each entry that the set-up does not make moves out; its folders as the set-up makes them, with the folders of the agents with no terminal (${headlessDirOf(o)} of ${o.agentUser}, ${chiefHeadlessDirOf(o)} of ${o.chiefUser}, each 0700).`,
      actions: [
        check({ run: ["sh", "-c", 'test ! -L "$1" && test -d "$1" && test "$(stat -c "%U:%G" -- "$1")" = "$2"', "sh", o.homesRoot, `root:${o.group}`], fail: `${o.homesRoot} is not a real folder of root:${o.group}.` }),
        writes({ run: ["chmod", "2750", o.homesRoot] }, [wr(o.homesRoot, "meta")]),
        { strays: o.homesRoot, owner: u, agent: o.agentUser },
        ...homesDirs(o, u),
        chiefHomesDir(o),
        chiefHeadlessDir(o),
      ],
    },
    {
      id: "check",
      why: `Check: ${u} can start the helper as both accounts; ${CORE_WHY}; the layout of the homes folder.`,
      actions: [
        check({ run: ["sudo", "-n", "-u", o.agentUser, o.helper, "probe"], as: u, fail: `${u} cannot start the helper as ${o.agentUser}.` }),
        check({ run: ["sudo", "-n", "-u", o.chiefUser, o.helper, "probe"], as: u, fail: `${u} cannot start the helper as ${o.chiefUser}.` }),
        ...coreChecks(o, u),
        layoutAction(o, u),
      ],
    },
    sessionsStep(o, ""),
  ];
}
export const HOMES_DONE = "✔ The agents' homes folder is set up. The console's next sample of the Server page shows it.";

// Why `--homes` does not run on this server, or null (each check before any change).
export type HomesFs = { lstat: (p: string) => Stats; realpath: (p: string) => string; readFile: (p: string) => string };
const REAL_HOMES_FS: HomesFs = { lstat: lstatSync, realpath: realpathSync, readFile: (p) => readFileSync(p, "utf8") };
export function homesRefusal(o: StrongOpts, app: string, who: Who, exec: Exec, fsx: HomesFs, oldHomes: string[]): string | null {
  const st = (p: string): Stats | null => { try { return fsx.lstat(p); } catch { return null; } };
  const chief = st(chiefHomes(o));
  if (exec(["id", "-u", o.chiefUser]).code !== 0 || chief === null) {
    return `This server has one account for all agents (no account ${o.chiefUser}, or no ${chiefHomes(o)}): the homes folder stays 3770. Nothing was changed.`;
  }
  const g = exec(["getent", "group", o.group]);
  const gid = Number(g.out.trim().split(":")[2]);
  if (g.code !== 0 || !Number.isInteger(gid)) return `There is no group ${o.group}. Nothing was changed.`;
  const h = st(o.homesRoot);
  if (h === null || h.isSymbolicLink() || !h.isDirectory() || h.uid !== 0 || h.gid !== gid) {
    return `${o.homesRoot} is not a real folder of root:${o.group}. Nothing was changed.`;
  }
  for (let d = dirname(o.homesRoot); ; d = dirname(d)) {
    const x = st(d);
    if (x === null || x.isSymbolicLink() || !x.isDirectory() || x.uid !== 0 || (x.mode & 0o022) !== 0) {
      return `${d} (above the homes folder) is not a real folder of root that only root can write. Nothing was changed.`;
    }
    if (d === "/") break;
  }
  const old = oldLayoutRefusal({ persistent: [] }, o, { oldHomes });
  if (old !== null) return old;
  const c = st(o.helperConf);
  if (c === null || c.isSymbolicLink() || !c.isFile() || c.uid !== 0 || (c.mode & 0o022) !== 0) {
    return `${o.helperConf} is not a file of root that only root can write: run the full set-up (strong-setup). Nothing was changed.`;
  }
  const su = st(o.sudoers);
  if (su === null || su.isSymbolicLink() || !su.isFile() || su.uid !== 0 || (su.mode & 0o022) !== 0) {
    return `${o.sudoers} is not a file of root that only root can write: run the full set-up (strong-setup). Nothing was changed.`;
  }
  // The step writes this text again: bytes that are no UTF-8 would not come back as they were.
  let sudoers: string | null;
  try { sudoers = fsx.readFile(o.sudoers); } catch { sudoers = null; }
  if (sudoers === null || sudoers.includes("\uFFFD")) {
    return `${o.sudoers} cannot be read as UTF-8 text: run the full set-up (strong-setup). Nothing was changed.`;
  }
  const t = `${app}/tsconfig.json`;
  let real: string | null;
  try { real = fsx.realpath(t); } catch { real = null; }
  const ts = st(t);
  if (real !== t || ts === null || !ts.isFile()) return `${t} is not a file at its own real path: is --app the running code folder of ${who.user}? Nothing was changed.`;
  if (exec(noCoreSocket).code !== 0) return `${CORE_SOCKET} Nothing was changed.`;
  if (exec(coreKnown(o)).code !== 0) return `${CORE_NOT_KNOWN} Nothing was changed.`;
  // The whole new text too: a line of this file that visudo refuses stops the run here, not in its middle.
  if (exec(visudoReads(sudoersWithCore(sudoers, o))).code !== 0) return `visudo does not accept ${o.sudoers} with the core limit of the helper: run visudo -cf ${o.sudoers} and repair that file first. Nothing was changed.`;
  return null;
}

export type RootCopyDeps = {
  proc: Proc; out: (s: string) => void; err: (s: string) => void;
  copyFs?: CopyFs; exec?: Exec; pipe?: Pipe; dir?: (a: DirAction) => string | null; writeFile?: (path: string, text: string) => void;
  findOldHomes?: (o: StrongOpts, consoleUid: number) => string[];
  homesFs?: HomesFs; strays?: ApplyDeps["strays"]; layout?: ApplyDeps["layout"];
};

export async function runRootCopy(argv: string[], d: RootCopyDeps): Promise<number> {
  let user: string | undefined, app: string | undefined, dryRun = false, homesOnly = false, writeList = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { d.out(USAGE); return 0; }
    if (a === "--dry-run") dryRun = true;
    else if (a === "--homes") homesOnly = true;
    else if (a === "--write-list") writeList = true;
    else if (a === "--user" && i + 1 < argv.length) user = argv[++i];
    else if (a === "--app" && i + 1 < argv.length) app = argv[++i];
    else { d.err(`✖ Unknown: ${a}\n${USAGE}`); return 2; }
  }
  if (writeList && (dryRun || homesOnly)) { d.err(`✖ --write-list goes with no --dry-run and no --homes.\n${USAGE}`); return 2; }
  if (!user || !USER_RE.test(user)) { d.err("✖ --user is not a user name."); return 2; }
  if (!okPath(app)) { d.err("✖ --app is not a plain full path."); return 2; }
  const copy = copyOf(d.proc.self);
  const bad = processRefusal(d.proc, copy) ?? copyRefusal(copy, d.copyFs);
  if (bad) { d.err(`✖ ${bad}`); return 1; }
  const exec = d.exec ?? realExec;
  try {
    const who = lookupUser(user, exec);
    if (!who) { d.err(`✖ There is no account ${user} on this server.`); return 1; }
    if (homesOnly) {
      const o = STRONG_DEFAULTS;
      const fsx = d.homesFs ?? REAL_HOMES_FS;
      const no = homesRefusal(o, app, who, exec, fsx, (d.findOldHomes ?? findOldHomes)(o, who.uid));
      if (no) { d.err(`✖ ${no}`); return 1; }
      const steps = homesPlan(o, app, user, copy, fsx.readFile(o.helperConf), fsx.readFile(o.sudoers));
      if (dryRun) {
        const consoleUid = idOrNull(exec, user);
        let strays: string;
        try {
          const found = consoleUid === null ? [] : findStrays(o.homesRoot, { consoleUid, agentUid: idOrNull(exec, o.agentUser) });
          strays = found.length === 0 ? "Strays: none." : `Strays (they would move): ${found.map((n) => JSON.stringify(n.toString("utf8"))).join(", ")}`;
        } catch (e) {
          strays = `Strays: ${o.homesRoot} cannot be read (${codeOf(e)}).`;
        }
        d.out([planText(steps), strays].join("\n"));
        return 0;
      }
      return applyPlan(steps, { exec, envFile: "", log: d.out, opts: o, dir: d.dir, writeFile: d.writeFile, strays: d.strays, layout: d.layout, done: HOMES_DONE });
    }
    // The running code's Node: <home of the install>/node, as install.sh makes it.
    const raw = await readFacts(d.pipe ?? realPipe, user, who.home, app, `${join(dirname(app), "node", "bin")}:/usr/bin:/bin`);
    const facts = checkFacts(raw, who);
    if ("refused" in facts) { d.err(`✖ The facts are refused: ${facts.refused}.`); return 1; }
    if (facts.app !== app) { d.err("✖ The facts are refused: app: the facts are of another code folder."); return 1; }
    const steps = strongPlan(facts, STRONG_DEFAULTS, { oldHomes: (d.findOldHomes ?? findOldHomes)(STRONG_DEFAULTS, who.uid) }, { copy });
    if (writeList) { d.out(JSON.stringify({ v: 1, writes: planWrites(steps, facts.envFile) })); return 0; }
    if (dryRun) { d.out(planText(steps)); return 0; }
    return applyPlan(steps, { exec, envFile: facts.envFile, log: d.out, opts: STRONG_DEFAULTS, dir: d.dir, writeFile: d.writeFile });
  } catch (e) {
    d.err(`✖ ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

const realOr = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
const idOrNull = (exec: Exec, name: string): number | null => {
  const r = exec(["id", "-u", name]);
  return r.code === 0 && /^[0-9]+$/.test(r.out.trim()) ? Number(r.out.trim()) : null;
};

// The process of this run, as the checks see it: root's umask fixed (Node's folder of the tools is
// made with it), and the real paths of Node and of this file.
export function procOf(p: Pick<NodeJS.Process, "env" | "execArgv" | "execPath" | "cwd" | "getuid" | "umask">, self: string): Proc {
  p.umask(0o022);
  return { env: { ...p.env }, execArgv: [...p.execArgv], execPath: realOr(p.execPath), cwd: p.cwd(), uid: p.getuid?.() ?? -1, self: realOr(self) };
}

// Run as a program (not when another module imports this file).
const SELF = fileURLToPath(import.meta.url);
if (process.argv[1] && realOr(resolve(process.argv[1])) === realOr(SELF)) {
  runRootCopy(process.argv.slice(2), { proc: procOf(process, SELF), out: (s) => console.log(s), err: (s) => console.error(s) }).then(
    (code) => { process.exitCode = code; },
    (e: unknown) => { console.error(`✖ ${e instanceof Error ? e.message : String(e)}`); process.exitCode = 1; },
  );
}
