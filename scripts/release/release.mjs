// scripts/release/release.mjs — the parts of the release builder (build.sh) that are rules, not
// steps: the entry rules of the tree, app/release.json and index.json (format v1). The
// updater of hosted ChoiBot reads the same files with the same rules. Plain JS, node: builtins only: build.sh runs it with the
// release's own Node, before any package exists.
//
//   node release.mjs check <stage>                         the entry rules of the stage folder
//   node release.mjs clean <stage>                         remove the build's leftovers, write Next's paths as "."
//   node release.mjs no-build-path <folder> [<work>]       no file names a work folder, no .bin shim sets NODE_PATH
//   node release.mjs release-json <stage> <facts.json>     write <stage>/app/release.json
//   node release.mjs index <out> <facts.json> <stage>      write <out>/index.json (and check it); index-arm64.json
//                                                          for an aarch64 release (facts.json "arch", see ARCHES)
//   node release.mjs source <file> [<first parent's file>]  a public tree's version: "<version> <source commit>"
//   node release.mjs installable <stage> <node> <pnpm> <gh>   install.sh's check of an extracted release:
//                                                          "<version> <commit> <channel>"
//   node release.mjs notes <file>                          the notes of a published release, checked
//   node release.mjs notes-of <x86_64 index-v2.json> <version> <commit> <channel>
//                                                          its notes, for the aarch64 release of that commit
//   node release.mjs expires <builtAt> <days>              the end time of a published release
//   node release.mjs index-v2 <out> <facts.json> <stage> [--root-floor N] [--revoke N,N] [--updater-commit HEX] [--trust FILE] [--security]
//                                                          write <out>/index-v2.json (and check it); index-v2-arm64.json
//                                                          for an aarch64 release
//   node release.mjs join-sigs <out> [--arch x86_64|aarch64] --signers FILE [--signers FILE]... <principal>=<sig file>...
//                                                          write <out>/index-v2.json.sigs from the signatures (the
//                                                          chip's names: index-v2-arm64.json.sigs for aarch64);
//                                                          --signers once for each generation a server can hold
//   node release.mjs signers FILE                          the strict form of a signers file: "<seq> <min> <keys>"
//   node release.mjs root-copy <a tar.gz or a folder> [--index <index-v2.json>]
//                                                          the rootCopy of a release, made again from its tar or a
//                                                          folder (a signer's check); with --index, exit 1 when the
//                                                          index names another one
//
// facts.json: {version, commit, channel, builtAt, node, pnpm, gh, arch?, file?, notes?, sudoers?, expires?},
// made by build.sh. Every value is checked here again: a wrong one stops the build.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const TOPS = ["app", "node", "gh"];
export const CHANNELS = ["test", "proof", "stable"];
const SHA = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PLAIN = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const NOTES_MAX = 30;
export const NOTE_CHARS = 200;
export const INDEX_MAX = 64 * 1024;
// A published release (format section 9): its notes are written for a person, at most NOTES_SHOWN
// lines; it ends `expires` after its build, at most EXPIRES_DAYS_MAX days (the updater refuses a
// download of an index with no end).
export const NOTES_SHOWN = 5;
export const EXPIRES_DAYS_MAX = 400;
const DAY_MS = 86_400_000;

// The root files a release ships (format section 4): `from` is the file in the tar that root
// installs as a byte copy; null is a text that strong-setup renders (build.sh gives it).
export const ROOT_PARTS = [
  { path: "/usr/local/bin/choibot-agent-exec", from: "app/deploy/choibot-agent-exec" },
  { path: "/usr/local/sbin/choibot-first-boot", from: "app/deploy/choibot-first-boot" },
  { path: "/etc/systemd/system/choibot-first-boot.service", from: "app/deploy/choibot-first-boot.service" },
  { path: "/etc/systemd/system/choibot-first-boot.path", from: "app/deploy/choibot-first-boot.path" },
  { path: "/etc/sudoers.d/choibot-agent-exec", from: null },
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const fail = (why) => { throw new Error(why); };

// A public tree (format section 2): release-source.json, written by the public export. ONE line
// of JSON and a newline: {"v":1,"version":<the source commit's first-parent count>,"commit":<it>}.
export const SOURCE_FILE = "release-source.json";
export const SOURCE_MAX = 1024;

export function parseSource(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > SOURCE_MAX) fail(`${SOURCE_FILE} is larger than ${SOURCE_MAX} bytes`);
  if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) fail(`${SOURCE_FILE} is not ONE line with a newline at its end`);
  let o;
  try { o = JSON.parse(text); } catch { fail(`${SOURCE_FILE} is not JSON`); }
  if (!o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).sort().join(",") !== "commit,v,version") fail(`${SOURCE_FILE} has not exactly the fields v, version, commit`);
  if (o.v !== 1) fail(`${SOURCE_FILE} is not of format 1`);
  if (!Number.isInteger(o.version) || o.version < 1) fail(`${SOURCE_FILE}: version is not a whole number of 1 or more`);
  if (typeof o.commit !== "string" || !SHA.test(o.commit)) fail(`${SOURCE_FILE}: commit is not a full commit id`);
  return { version: o.version, commit: o.commit };
}

// The version of a public tree's commit. `parent`: the file of the commit's first parent, or null
// (no parent, or a parent with no file). A commit that holds its parent's file is not an export
// (no new source: one source commit gives at most one release); the number only goes up.
export function sourceVersion(text, parent) {
  const s = parseSource(text);
  if (parent !== null) {
    if (parent === text) fail(`the first parent holds the same ${SOURCE_FILE}: this commit is not an export (no new source)`);
    const p = parseSource(parent);
    if (s.version <= p.version) fail(`${SOURCE_FILE}: version ${s.version} is not greater than ${p.version} of the first parent`);
  }
  return s;
}

// The tar's file name (format section 1).
// The two chips of a release (the machine's `uname -m`): the part of the tar's name and the names of
// the index files. The files of x86_64 keep the names of before the second chip. No other value.
export const ARCHES = Object.freeze({
  x86_64: Object.freeze({ tar: "x64", index: "index.json", indexV2: "index-v2.json" }),
  aarch64: Object.freeze({ tar: "arm64", index: "index-arm64.json", indexV2: "index-v2-arm64.json" }),
});
export function archOf(arch = "x86_64") {
  if (typeof arch !== "string" || !Object.hasOwn(ARCHES, arch)) fail(`arch is not one of ${Object.keys(ARCHES).join(", ")}: ${JSON.stringify(arch)}`);
  return ARCHES[arch];
}
export const tarName = (version, commit, arch = "x86_64") => `choibot-${version}-${commit.slice(0, 12)}-linux-${archOf(arch).tar}.tar.gz`;

// The entry rules (format section 3) on the stage folder, before the tar is made. Returns the
// problems (at most 20), [] when the tree is good. Symbolic links are checked by their text: each
// one is relative and stays inside its own top folder (a chain of such links stays inside too).
export function checkTree(stage) {
  const problems = [];
  const add = (p) => { if (problems.length < 20) problems.push(p); };
  const tops = readdirSync(stage).sort();
  if (tops.join(",") !== [...TOPS].sort().join(",")) add(`the top folders are ${tops.join(", ") || "none"}, not ${TOPS.join(", ")}`);
  const walk = (top, dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const rel = relative(stage, p).split(sep).join("/");
      const st = lstatSync(p);
      const mode = st.mode & 0o7777;
      if (st.isSymbolicLink()) {
        const target = readlinkSync(p);
        if (target.startsWith("/")) { add(`${rel}: a link to an absolute path`); continue; }
        const segs = target.split("/");
        if (segs.some((x, k) => x === ".." && k > 0 && segs[k - 1] !== "..")) { add(`${rel}: a link that goes up after a name (${target})`); continue; }
        const to = posix.normalize(posix.join(posix.dirname(rel), target));
        if (to !== top && !to.startsWith(`${top}/`)) add(`${rel}: a link out of ${top}/ (${target})`);
        continue;
      }
      if (mode & 0o7000) add(`${rel}: a setuid, setgid or sticky bit`);
      if (st.isDirectory()) {
        if (mode !== 0o755) add(`${rel}: a folder of mode ${mode.toString(8)}, not 755`);
        walk(top, p);
      } else if (st.isFile()) {
        if (mode !== 0o644 && mode !== 0o755) add(`${rel}: a file of mode ${mode.toString(8)}, not 644 or 755`);
      } else {
        add(`${rel}: not a file, a folder or a link (a device, a fifo or a socket)`);
      }
    }
  };
  for (const top of tops) {
    const st = lstatSync(join(stage, top));
    if (!st.isDirectory() || st.isSymbolicLink()) { add(`${top}: not a folder`); continue; }
    walk(top, join(stage, top));
  }
  // What must never be in a release (format section 3, "NOT in the tar").
  for (const p of [".env", ".agent-data", ".services-data", ".widgets-data", ".pages-data", ".sites-data", ".git", ".next/cache", ".next-build", ".next-prev", ".next-failed", "install.log", "failed-step.log", ".tmp"]) {
    try { lstatSync(join(stage, "app", p)); add(`app/${p}: it must not be in a release`); } catch { /* not there: good */ }
  }
  return problems;
}

// The build's work folder is a mktemp folder in TMPDIR (/tmp): on a server, any account can make a
// folder of that name. A release names no such folder: no file and no link text holds a work
// folder's name, and no .bin shim sets NODE_PATH (a shim of pnpm can put folders of the build into
// it, and Node looks there for a module that the app does not have).
export const WORK_PREFIX = "choibot-release-";
const ALNUM = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const TEMPLATE = Buffer.from("XXXXXXXX");

// A work folder name in `buf`: the prefix, then the 8 letters or digits of mktemp and no 9th (the
// template "XXXXXXXX" itself is not a name). Returns the name or null.
export function workNameIn(buf) {
  const prefix = Buffer.from(WORK_PREFIX);
  for (let at = buf.indexOf(prefix); at !== -1; at = buf.indexOf(prefix, at + 1)) {
    const s = at + prefix.length;
    if (s + 8 > buf.length) break;
    let k = 0;
    while (k < 8 && ALNUM(buf[s + k])) k++;
    if (k < 8 || (s + 8 < buf.length && ALNUM(buf[s + 8]))) continue;
    if (buf.subarray(s, s + 8).equals(TEMPLATE)) continue;
    return buf.subarray(at, s + 8).toString("latin1");
  }
  return null;
}

// The problems of `root` (a stage, or an extracted tar: app/, node/, gh/), [] when it is good: a
// regular file or a link text that holds a work folder name (`work`, when given, by its exact name
// too), and a regular file in a .bin folder that holds "NODE_PATH". At most 20 problems.
export function buildPathProblems(root, work) {
  const problems = [];
  const add = (p) => { if (problems.length < 20) problems.push(p); };
  const exact = work ? Buffer.from(basename(resolve(work))) : null;
  const nodePath = Buffer.from("NODE_PATH");
  const names = (buf) => workNameIn(buf) ?? (exact && buf.includes(exact) ? exact.toString("latin1") : null);
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const rel = relative(root, p).split(sep).join("/");
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        const n = names(readlinkSync(p, { encoding: "buffer" }));
        if (n) add(`${rel}: a link to the build's work folder ${n}`);
      } else if (st.isDirectory()) {
        walk(p);
      } else if (st.isFile()) {
        const buf = readFileSync(p);
        const n = names(buf);
        if (n) add(`${rel}: names the build's work folder ${n}`);
        if (basename(dir) === ".bin" && buf.includes(nodePath)) add(`${rel}: a .bin shim that sets NODE_PATH`);
      }
    }
  };
  for (const top of TOPS) {
    let st;
    try { st = lstatSync(join(root, top)); } catch { continue; }
    if (st.isDirectory()) walk(join(root, top));
  }
  return problems;
}

// What the build leaves in the stage and a release never uses, made clean before the checks:
//   - pnpm's state of the install (app/node_modules/.modules.yaml and .pnpm-workspace-state-v1.json):
//     it names the store and the work folder; a release never runs pnpm install;
//   - node-gyp's build files of a native package (config.gypi, the Makefiles and the *.target.mk
//     files, the object files): they hold the build's paths. The built .node file stays;
//   - Next's build trace (.next/trace) and its type files for tsc (.next/types);
//   - the absolute path of the app in Next's other files (as is, with "\/" and URL-encoded): it
//     becomes "." in each one. Next uses these texts as names (the keys of its manifests and the
//     ids of the modules in its chunks), each the same in all files: the names stay equal.
// The modes of the files stay. Returns the number of files removed and of files written again.
export function cleanStage(stage) {
  const app = join(resolve(stage), "app");
  const nm = join(app, "node_modules");
  let removed = 0;
  let written = 0;
  const remove = (p) => {
    try { lstatSync(p); } catch { return; }
    rmSync(p, { recursive: true, force: true });
    removed++;
  };
  remove(join(nm, ".modules.yaml"));
  remove(join(nm, ".pnpm-workspace-state-v1.json"));
  const gyp = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) {
        if (name === "build" && existsSync(join(p, "config.gypi"))) {
          for (const f of ["config.gypi", "Makefile", "binding.Makefile", "Release/obj.target", "Release/.deps", "Debug/obj.target", "Debug/.deps"]) remove(join(p, f));
        }
        gyp(p);
      } else if (st.isFile() && name.endsWith(".target.mk")) {
        remove(p);
      }
    }
  };
  if (existsSync(nm)) gyp(nm);
  const next = join(app, ".next");
  if (!existsSync(next)) return { removed, written };
  remove(join(next, "trace"));
  remove(join(next, "types"));
  const roots = [...new Set([app, realpathSync(app)])];
  // The longest first: one path can be the end of another (a TMPDIR through a link).
  const forms = roots.flatMap((r) => [r, r.replaceAll("/", "\\/"), encodeURIComponent(r)]).sort((x, y) => y.length - x.length).map((f) => Buffer.from(f));
  const dot = Buffer.from(".");
  const rewrite = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) { rewrite(p); continue; }
      if (!st.isFile()) continue;
      let buf = readFileSync(p);
      let changed = false;
      for (const f of forms) {
        if (!buf.includes(f)) continue;
        const parts = [];
        let from = 0;
        for (let at = buf.indexOf(f); at !== -1; at = buf.indexOf(f, from)) { parts.push(buf.subarray(from, at), dot); from = at + f.length; }
        parts.push(buf.subarray(from));
        buf = Buffer.concat(parts);
        changed = true;
      }
      if (changed) { writeFileSync(p, buf); written++; }
    }
  };
  rewrite(next);
  return { removed, written };
}

// The facts that build.sh gives, checked. `need` names the optional fields that this use needs.
export function checkFacts(f, need = []) {
  if (!f || typeof f !== "object") fail("the facts are not an object");
  if (!Number.isInteger(f.version) || f.version < 1) fail("version is not a whole number of 1 or more");
  if (typeof f.commit !== "string" || !SHA.test(f.commit)) fail("commit is not a full commit id");
  if (!CHANNELS.includes(f.channel)) fail(`channel is not one of ${CHANNELS.join(", ")}`);
  if (typeof f.builtAt !== "string" || !TIME.test(f.builtAt)) fail("builtAt is not a UTC time in seconds");
  for (const k of ["node", "pnpm", "gh"]) if (typeof f[k] !== "string" || !PLAIN.test(f[k])) fail(`${k} is not a plain version`);
  if (f.arch !== undefined) archOf(f.arch);
  if (need.includes("file") && f.file !== tarName(f.version, f.commit, f.arch)) fail(`file is not ${tarName(f.version, f.commit, f.arch)}`);
  if (need.includes("sudoers") && (typeof f.sudoers !== "string" || !f.sudoers.includes("choibot-agent-exec"))) fail("sudoers is not the text of the sudoers file");
  const notes = f.notes ?? [];
  if (!Array.isArray(notes) || notes.some((n) => typeof n !== "string")) fail("notes is not a list of texts");
  const why = expiresRefusal(f.expires ?? null, f.builtAt);
  if (why) fail(why);
  return f;
}

// expires: null (a local release), or a UTC time in seconds after builtAt, at most
// EXPIRES_DAYS_MAX days after it. Why not, or null.
export function expiresRefusal(expires, builtAt) {
  if (expires === null) return null;
  // A real calendar time: the updater reads it with strptime, which refuses 2027-02-30.
  if (typeof expires !== "string" || !TIME.test(expires) || Number.isNaN(Date.parse(expires)) || new Date(Date.parse(expires)).toISOString().replace(/\.\d{3}Z$/, "Z") !== expires) {
    return "expires is not null or a UTC time in seconds";
  }
  const span = Date.parse(expires) - Date.parse(builtAt);
  if (!(span > 0)) return "expires is not after builtAt";
  if (span > EXPIRES_DAYS_MAX * DAY_MS) return `expires is more than ${EXPIRES_DAYS_MAX} days after builtAt`;
  return null;
}

// The end time of a published release: builtAt + `days` whole days, in the index's time form.
export function expiresAt(builtAt, days) {
  if (typeof builtAt !== "string" || !TIME.test(builtAt)) fail("builtAt is not a UTC time in seconds");
  if (!/^[0-9]{1,3}$/.test(String(days)) || Number(days) < 1 || Number(days) > EXPIRES_DAYS_MAX) fail(`--expires-days is not a whole number from 1 to ${EXPIRES_DAYS_MAX}`);
  return new Date(Date.parse(builtAt) + Number(days) * DAY_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// The notes of a published release, written for a person (format section 9): 1 to NOTES_SHOWN
// lines (blank lines are left out), each at most NOTE_CHARS characters of plain text. Refused: a
// control character, a number of the private repo ("#123"), the form of a commit subject
// ("feat(…): …"). The lines, or an error that names the line.
const SUBJECT = /^(feat|fix|chore|docs|test|tests|refactor|perf|build|ci|style|revert|merge)\b(\([^)]*\))?!?:/;
export function checkNotes(text) {
  if (typeof text !== "string") fail("the notes are not text");
  const lines = [];
  text.replace(/\n$/, "").split("\n").forEach((l, i) => {
    const n = i + 1;
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(l)) fail(`notes line ${n} holds a control character`);
    if (l.trim() === "") return;
    if (l !== l.trim()) fail(`notes line ${n} starts or ends with white space`);
    if (l.length > NOTE_CHARS) fail(`notes line ${n} is longer than ${NOTE_CHARS} characters`);
    if (/#\d/.test(l)) fail(`notes line ${n} holds a "#<number>" of the private repo: say what changed in words`);
    if (SUBJECT.test(l)) fail(`notes line ${n} is a commit subject ("feat(…): …"): write it for a person`);
    lines.push(l);
  });
  if (lines.length < 1 || lines.length > NOTES_SHOWN) fail(`the notes have ${lines.length} lines: give 1 to ${NOTES_SHOWN}`);
  return lines;
}

// app/release.json (format section 6).
export function releaseJson(f) {
  checkFacts(f);
  return { v: 1, version: f.version, commit: f.commit, channel: f.channel, builtAt: f.builtAt, node: f.node, pnpm: f.pnpm, gh: f.gh };
}

// Plain text, one line, at most NOTE_CHARS: no control character reaches the person's ticket.
export const cleanNote = (s) => {
  const one = s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return one.length > NOTE_CHARS ? `${one.slice(0, NOTE_CHARS - 1)}…` : one;
};

// index.json (format section 4), from the facts, the tar and the stage. The field order is the
// format's.
export function indexJson(f, tar, stage) {
  checkFacts(f, ["file", "sudoers"]);
  const bytes = readFileSync(tar);
  if (basename(tar) !== f.file) fail(`the tar is ${basename(tar)}, not ${f.file}`);
  const rootParts = ROOT_PARTS.map(({ path, from }) => ({
    path, sha256: sha256(from === null ? Buffer.from(f.sudoers, "utf8") : readFileSync(join(stage, from))), from,
  }));
  return {
    v: 1, channel: f.channel, version: f.version, commit: f.commit, builtAt: f.builtAt, file: f.file,
    size: bytes.length, sha256: sha256(bytes), arch: f.arch ?? "x86_64", os: "ubuntu-24.04",
    node: f.node, pnpm: f.pnpm, gh: f.gh, minFrom: 0, security: false, expires: f.expires ?? null, claude: null,
    rootParts, revoke: [], hold: false, notes: (f.notes ?? []).map(cleanNote).filter((n) => n !== "").slice(0, NOTES_MAX),
  };
}

const FIELDS = ["v", "channel", "version", "commit", "builtAt", "file", "size", "sha256", "arch", "os", "node", "pnpm", "gh", "minFrom", "security", "expires", "claude", "rootParts", "revoke", "hold", "notes"];

// The check that C1 makes of an index (section 4: strict), here on our own output.
export function checkIndex(i) {
  const keys = Object.keys(i);
  if (keys.join(",") !== FIELDS.join(",")) fail(`the index has the fields ${keys.join(", ")}`);
  checkV1Fields(i, 1);
  return i;
}

// The checks of the v1 fields, for an index of format `v`.
function checkV1Fields(i, v) {
  // arch is one of ARCHES, and the tar's name holds that chip (checkFacts: file is tarName of it).
  if (typeof i.arch !== "string" || !Object.hasOwn(ARCHES, i.arch)) fail("v, arch or os is wrong");
  checkFacts(i, ["file"]);
  if (i.v !== v || i.os !== "ubuntu-24.04") fail("v, arch or os is wrong");
  if (!Number.isInteger(i.size) || i.size < 1 || !HEX64.test(i.sha256)) fail("size or sha256 is wrong");
  if (i.minFrom !== 0 || (v === 1 && i.security !== false) || i.claude !== null || i.hold !== false || i.revoke.length !== 0) fail("a field of a later phase is set");
  if (typeof i.security !== "boolean") fail("security is not true or false");
  const ends = expiresRefusal(i.expires, i.builtAt);
  if (ends) fail(ends);
  if (i.rootParts.length !== ROOT_PARTS.length || i.rootParts.some((r, n) => r.path !== ROOT_PARTS[n].path || r.from !== ROOT_PARTS[n].from || !HEX64.test(r.sha256))) fail("rootParts is wrong");
  if (i.notes.length > NOTES_MAX || i.notes.some((n) => typeof n !== "string" || n.length > NOTE_CHARS)) fail("notes is wrong");
}

// ---- index v2 (index-v2.json and index-v2.json.sigs) -------------------------------------------
// The updater of hosted ChoiBot verifies index v2 by several signatures (a threshold of the keys
// in its signers file), checks root's copy of the release by its manifest hash (rootCopy), and
// takes a signed change of its signers file (trust). It reads these fields with the same rules.

// The parts of the release that root keeps as its own copy (the updater is app/deploy/choibot-update).
// An entry that ends with "/" is a folder, the others are regular files (each by its lstat).
export const COPY_LIST = Object.freeze(["node/", "gh/", "app/bin/lib/strong-root.ts", "app/deploy/", "app/package.json"]);
export const UPDATER_FILE = "app/deploy/choibot-update";
export const REVOKED_MAX = 64;
export const SIGNERS_MAX = 8 * 1024;
export const SIGNERS_KEYS_MAX = 8;
export const SIGS_MAX = 16 * 1024;
export const SIGS_ENTRIES_MAX = 8;
export const NAMESPACE = "choibot-release";

const fileSha = (p) => {
  const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const h = createHash("sha256");
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
    return h.digest("hex");
  } finally {
    closeSync(fd);
  }
};

// The manifest of the copy list under `top` (a stage or root's copy). By lstat: an entry that ends
// with "/" must be a folder and the other entries regular files, and each part above an entry (app,
// app/bin, app/bin/lib) a folder (a link is refused there). Under a folder entry, each name is taken
// by its lstat: a folder is walked (it has no line of its own), a regular file is
// `<path> <mode> <sha256>` (mode = st_mode & 0o7777 as 4 octal digits), a link is
// `<path> link <sha256 of the link text>`. Refused: any other type; a path that is not UTF-8 or
// holds a byte below 0x20 or 0x7f; a missing entry. The whole lines are sorted by their UTF-8 bytes
// (not by path), each ends with a newline. rootCopy is the SHA-256 of this text.
export function copyManifest(top) {
  const base = Buffer.from(`${resolve(top)}/`);
  const slash = Buffer.from("/");
  const lines = [];
  const visit = (rel) => {
    const name = rel.toString("utf8");
    if (!Buffer.from(name, "utf8").equals(rel)) fail(`a path in the copy is not UTF-8: ${JSON.stringify(name)}`);
    if (rel.some((b) => b < 0x20 || b === 0x7f)) fail(`a path in the copy holds a control character: ${JSON.stringify(name)}`);
    const p = Buffer.concat([base, rel]);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) lines.push(Buffer.from(`${name} link ${sha256(readlinkSync(p, { encoding: "buffer" }))}\n`));
    else if (st.isFile()) lines.push(Buffer.from(`${name} ${(st.mode & 0o7777).toString(8).padStart(4, "0")} ${fileSha(p)}\n`));
    else if (st.isDirectory()) for (const c of readdirSync(p, { encoding: "buffer" })) visit(Buffer.concat([rel, slash, c]));
    else fail(`${name}: not a file, a folder or a link (a device, a fifo or a socket)`);
  };
  for (const entry of COPY_LIST) {
    const folder = entry.endsWith("/");
    const path = folder ? entry.slice(0, -1) : entry;
    const parts = path.split("/");
    for (let k = 1; k <= parts.length; k++) {
      const part = parts.slice(0, k).join("/");
      let st;
      try { st = lstatSync(join(top, part)); } catch { fail(`the copy list entry ${entry} is missing`); }
      if (k < parts.length && !st.isDirectory()) fail(`the copy list entry ${entry}: ${part} is not a folder`);
      if (k === parts.length && folder && !st.isDirectory()) fail(`the copy list entry ${entry} is not a folder (a link or a file is refused)`);
      if (k === parts.length && !folder && !st.isFile()) fail(`the copy list entry ${entry} is not a regular file (a link or a folder is refused)`);
    }
    visit(Buffer.from(path));
  }
  return Buffer.concat(lines.sort(Buffer.compare)).toString("utf8");
}

// rootCopy: the SHA-256 hex of the copy manifest of `top`. index-v2 and root-copy both use it.
export const rootCopyHash = (top) => sha256(Buffer.from(copyManifest(top), "utf8"));

// A folder that a check made: removed in all cases, also when the tar gave it a folder without
// the write bit (its modes are made writable first, links are not followed).
function removeTree(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    spawnSync("chmod", ["-R", "u+rwX", "--", dir], { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  }
}

// The rootCopy of a release, made again for a signer's check, with the same manifest as the build:
// of a folder (a stage, or an extract of the tar), or of the tar itself (a `.tar.gz` file). The tar
// is extracted with its modes (-p), and with no owner of its own, into a new 0700 folder under
// `tempBase`; its top is the stage top (app, node, gh). That folder is removed in all cases.
export function rootCopyOf(path, tempBase = tmpdir()) {
  let st;
  try { st = lstatSync(path); } catch { fail(`${path} is not there`); }
  if (st.isDirectory()) return { kind: "folder", hex: rootCopyHash(path) };
  if (!st.isFile() || !path.endsWith(".tar.gz")) fail(`${path} is not a folder or a .tar.gz file`);
  const dir = mkdtempSync(join(tempBase, "release-root-copy-"));
  try {
    const r = spawnSync("tar", ["-xpzf", resolve(path), "-C", dir, "--no-same-owner"], { stdio: ["ignore", "ignore", "pipe"] });
    if (r.error) fail(`tar could not run: ${r.error.message}`);
    if (r.status !== 0) fail(`the tar could not be extracted (tar stopped with ${r.status === null ? `the signal ${r.signal}` : `exit code ${r.status}`})${said(r.stderr, "tar")}`);
    return { kind: "tar", hex: rootCopyHash(dir) };
  } finally {
    removeTree(dir);
  }
}

// The signers file (the release keys that a server trusts, and the text of a trust block), strict
// form. At most SIGNERS_MAX bytes; lines split at "\n" (the last one may have no newline); each line
// printable ASCII only (0x20-0x7e; a CR has its own refusal). A line is one of:
//   - a key line: `<name>@choibot namespaces="choibot-release" ssh-ed25519 <key>`, name
//     [a-z0-9-]{1,32}, key the 68 base64 characters of an ed25519 public key; nothing more;
//   - exactly `# seq=<N>` (N: 0, or no leading zero and at most 9 digits) or exactly
//     `# min-signatures=<M>`; any other line that matches ^#\s*(seq|min-signatures)\b is refused;
//   - another comment (it starts with "#"), or blank (empty).
// One seq line and one min-signatures line; 1 <= M <= 8 and M <= the number of keys; at most 8
// keys; no name twice, no key twice. ssh-keygen reads the "#" lines as comments.
const KEY_LINE = /^([a-z0-9-]{1,32})@choibot namespaces="choibot-release" ssh-ed25519 ([A-Za-z0-9+/]{68})$/;
const ED25519_HEAD = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
const COUNT_LINE = /^#\s*(seq|min-signatures)\b/;
const SEQ_LINE = /^# seq=(0|[1-9][0-9]{0,8})$/;
const MIN_LINE = /^# min-signatures=(0|[1-9][0-9]{0,8})$/;

export function parseSigners(text) {
  if (typeof text !== "string") fail("the signers file is not text");
  if (Buffer.byteLength(text) > SIGNERS_MAX) fail(`the signers file is larger than ${SIGNERS_MAX} bytes`);
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const keys = [];
  let seq = null;
  let min = null;
  lines.forEach((l, k) => {
    const n = k + 1;
    if (l.includes("\r")) fail(`signers line ${n} holds a carriage return`);
    if (!/^[\x20-\x7e]*$/.test(l)) fail(`signers line ${n} holds a character that is not printable ASCII`);
    if (l === "") return;
    if (COUNT_LINE.test(l)) {
      const s = SEQ_LINE.exec(l);
      const m = MIN_LINE.exec(l);
      if (s) {
        if (seq !== null) fail(`signers line ${n} is a second seq line`);
        seq = Number(s[1]);
      } else if (m) {
        if (min !== null) fail(`signers line ${n} is a second min-signatures line`);
        min = Number(m[1]);
      } else {
        fail(`signers line ${n} is not of the form "# seq=<N>" or "# min-signatures=<M>"`);
      }
      return;
    }
    if (l.startsWith("#")) return;
    const key = KEY_LINE.exec(l);
    if (!key) fail(`signers line ${n} is not a key line of the form '<name>@choibot namespaces="choibot-release" ssh-ed25519 <key>', a comment or blank`);
    const [, name, blob] = key;
    const raw = Buffer.from(blob, "base64");
    if (raw.length !== 51 || !raw.subarray(0, ED25519_HEAD.length).equals(ED25519_HEAD)) fail(`signers line ${n}: the key is not an ed25519 public key`);
    if (keys.some((x) => x.name === name)) fail(`signers line ${n}: the name ${name}@choibot is there twice`);
    if (keys.some((x) => x.blob === blob)) fail(`signers line ${n}: the key of ${name}@choibot is there twice`);
    keys.push({ name, blob });
    if (keys.length > SIGNERS_KEYS_MAX) fail(`the signers file has more than ${SIGNERS_KEYS_MAX} keys`);
  });
  if (seq === null) fail('the signers file has no "# seq=<N>" line');
  if (min === null) fail('the signers file has no "# min-signatures=<M>" line');
  if (min < 1 || min > SIGNERS_KEYS_MAX) fail(`min-signatures is ${min}: give 1 to ${SIGNERS_KEYS_MAX}`);
  if (min > keys.length) fail(`min-signatures is ${min}, more than the ${keys.length} keys`);
  return { keys, seq, min };
}

const FIELDS_V2 = [...FIELDS, "rootCopy", "rootFloor", "rootRevoked", "updater", "trust"];
const OPTIONAL_V2 = ["updater", "trust"];
const isRecord = (o) => o !== null && typeof o === "object" && !Array.isArray(o);

// index-v2.json: the fields of index.json with v 2 and its own security flag (index.json always has
// false), then rootCopy, rootFloor, rootRevoked; then
// updater only when the stage has app/deploy/choibot-update (it needs the 40-hex commit the file
// comes from); then trust only when a signers text is given (the latest trust block of the release
// folder, so a server that missed a release still gets it).
export function indexV2(f, tar, stage, o) {
  const v1 = indexJson(f, tar, stage);
  const i = {};
  for (const k of FIELDS) i[k] = v1[k];
  i.v = 2;
  i.security = o.security ?? false;
  i.rootCopy = rootCopyHash(stage);
  i.rootFloor = o.rootFloor;
  i.rootRevoked = Array.isArray(o.rootRevoked) ? [...o.rootRevoked] : o.rootRevoked;
  let st = null;
  try { st = lstatSync(join(stage, UPDATER_FILE)); } catch { /* no updater in this release */ }
  if (st === null) {
    if (o.updaterCommit !== undefined) fail(`an updater commit is given, and the stage has no ${UPDATER_FILE}`);
  } else {
    // The updater of a hosted server runs on x86_64 only: an aarch64 release never carries it.
    if (i.arch !== "x86_64") fail(`an ${i.arch} release has no ${UPDATER_FILE} (the updater runs on x86_64 only)`);
    if (!st.isFile()) fail(`${UPDATER_FILE} is not a regular file`);
    if (o.updaterCommit === undefined) fail(`the stage has ${UPDATER_FILE}, and no updater commit is given`);
    if (typeof o.updaterCommit !== "string" || !SHA.test(o.updaterCommit)) fail("the updater commit is not a full commit id (40 hex)");
    const fd = openSync(join(stage, UPDATER_FILE), constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes;
    try {
      if (!fstatSync(fd).isFile()) fail(`${UPDATER_FILE} is not a regular file`);
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    i.updater = { sha256: sha256(bytes), size: bytes.length, commit: o.updaterCommit };
  }
  if (o.trust !== undefined) {
    const s = parseSigners(o.trust);
    i.trust = { seq: s.seq, minSignatures: s.min, signers: o.trust };
  }
  return i;
}

// The check that the updater makes of index v2 (strict), here on our own output.
export function checkIndexV2(i) {
  if (!isRecord(i)) fail("the index is not an object");
  const keys = Object.keys(i);
  const want = FIELDS_V2.filter((k) => !OPTIONAL_V2.includes(k) || Object.hasOwn(i, k));
  if (keys.join(",") !== want.join(",")) fail(`the index has the fields ${keys.join(", ")}`);
  checkV1Fields(i, 2);
  if (typeof i.rootCopy !== "string" || !HEX64.test(i.rootCopy)) fail("rootCopy is not a SHA-256");
  if (!Number.isInteger(i.rootFloor) || i.rootFloor < 0 || i.rootFloor > i.version) fail(`rootFloor is not a whole number from 0 to the version ${i.version}`);
  const r = i.rootRevoked;
  if (!Array.isArray(r) || r.length > REVOKED_MAX) fail(`rootRevoked is not a list of at most ${REVOKED_MAX} release numbers`);
  r.forEach((n, k) => {
    if (!Number.isInteger(n) || n < 1 || n >= i.version) fail(`rootRevoked: ${JSON.stringify(n)} is not a release number from 1 to ${i.version - 1}`);
    if (k > 0 && n <= r[k - 1]) fail("rootRevoked is not in strictly ascending order");
  });
  if (Object.hasOwn(i, "updater")) {
    if (i.arch !== "x86_64") fail(`an ${i.arch} index has no updater (the updater runs on x86_64 only)`);
    const u = i.updater;
    if (!isRecord(u) || Object.keys(u).join(",") !== "sha256,size,commit") fail("updater has not exactly the fields sha256, size, commit");
    if (typeof u.sha256 !== "string" || !HEX64.test(u.sha256) || !Number.isInteger(u.size) || u.size < 1 || typeof u.commit !== "string" || !SHA.test(u.commit)) fail("updater: sha256, size or commit is wrong");
  }
  if (Object.hasOwn(i, "trust")) {
    const t = i.trust;
    if (!isRecord(t) || Object.keys(t).join(",") !== "seq,minSignatures,signers") fail("trust has not exactly the fields seq, minSignatures, signers");
    if (!Number.isInteger(t.seq) || t.seq < 1) fail("trust: seq is not a whole number of 1 or more");
    if (!Number.isInteger(t.minSignatures) || t.minSignatures < 1 || t.minSignatures > SIGNERS_KEYS_MAX) fail(`trust: minSignatures is not a whole number from 1 to ${SIGNERS_KEYS_MAX}`);
    if (typeof t.signers !== "string") fail("trust: signers is not text");
    let s;
    try { s = parseSigners(t.signers); } catch (e) { fail(`trust: ${e instanceof Error ? e.message : e}`); }
    if (s.seq !== t.seq) fail(`trust: the signers text holds "# seq=${s.seq}", not the seq ${t.seq} of the block`);
    if (s.min !== t.minSignatures) fail(`trust: the signers text holds "# min-signatures=${s.min}", not the minSignatures ${t.minSignatures} of the block`);
  }
  return i;
}

// The start of a tool's error output (ssh-keygen, tar) for a refusal text: at most 300 bytes,
// control characters replaced by a space.
const said = (stderr, tool = "ssh-keygen") => {
  const t = (stderr ?? Buffer.alloc(0)).subarray(0, 300).toString("utf8").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  return t ? ` (${tool} said: ${t})` : "";
};

// One signature checked with ssh-keygen (the updater's own way): the signers text and the
// signature go to 0600 files in a temp folder of its own, the index goes on stdin. Exit 0: true
// (it verifies for this principal); exit 255: false (each refusal of `-Y verify`). ssh-keygen that
// does not run, or stops in another way, is an error with the start of its error output. The temp
// folder is removed in all cases.
function sshVerify(signers, principal, sig, index) {
  const dir = mkdtempSync(join(tmpdir(), "release-verify-"));
  try {
    const signersFile = join(dir, "signers");
    const sigFile = join(dir, "sig");
    writeFileSync(signersFile, signers, { mode: 0o600 });
    writeFileSync(sigFile, sig, { mode: 0o600 });
    const r = spawnSync("ssh-keygen", ["-Y", "verify", "-f", signersFile, "-I", principal, "-n", NAMESPACE, "-s", sigFile], { input: index, stdio: ["pipe", "ignore", "pipe"], timeout: 30_000 });
    if (r.error) fail(`ssh-keygen could not run: ${r.error.message}${said(r.stderr)}`);
    if (r.status === 0) return true;
    if (r.status === 255) return false;
    fail(`ssh-keygen stopped with ${r.status === null ? `the signal ${r.signal}` : `exit code ${r.status}`}${said(r.stderr)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PRINCIPAL = /^[a-z0-9-]{1,32}@choibot$/;
const ARMOR = /^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+\n-----END SSH SIGNATURE-----\n?$/;

// The signers files of joinSigs: one text (the signers of now), or a list of { name, text }, one
// for each generation that a server can still hold (each named in a refusal). Parsed, with distinct
// seqs, oldest first.
function signersGenerations(present) {
  const list = typeof present === "string" ? [{ name: null, text: present }] : present;
  if (!Array.isArray(list) || list.length === 0) fail("give at least one signers file");
  const gens = list.map((g) => {
    if (!isRecord(g) || typeof g.text !== "string" || (g.name !== null && typeof g.name !== "string")) fail("a signers file is not { name, text }");
    let p;
    try { p = parseSigners(g.text); } catch (e) { if (g.name === null) throw e; fail(`${g.name}: ${e.message}`); }
    return { ...p, text: g.text, label: g.name === null ? "the signers of now" : `the signers of ${g.name}`, name: g.name };
  });
  gens.sort((a, b) => a.seq - b.seq);
  for (let k = 1; k < gens.length; k += 1) {
    if (gens[k].seq === gens[k - 1].seq) fail(`the signers files ${gens[k - 1].name} and ${gens[k].name} both have the seq ${gens[k].seq}: give one file for each generation`);
  }
  return gens;
}

// index-v2.json.sigs: {"v":1,"sigs":[{principal, sig}]}, from the signatures of the release
// signers. `index`: the bytes of index-v2.json, exactly as index-v2 writes them (the JSON of its
// value with 2 spaces and one "\n" at the end; a hand edit, other spaces or a key twice is
// refused). `present`: the signers file that servers hold now, or one file for each generation that
// a server can still hold (signersGenerations). 1 to 8 entries, distinct principals of the form
// <name>@choibot, each sig an armored SSH signature. Each entry must verify with a given signers
// file or with the trust block's signers (else it is refused by its principal); for each given
// file, the entries that verify with it reach its min-signatures (each server that holds it takes
// the release); when the index has a trust block, the entries that verify with its signers reach
// its minSignatures (the updater applies a trust block only then). A trust block that the updater
// never applies is refused, against the newest given file (the highest seq): a lower seq, or its
// seq with another text; a lower minSignatures than any given file is refused too. At most
// SIGS_MAX bytes.
export function joinSigs(index, present, entries, verify = sshVerify) {
  if (!Buffer.isBuffer(index)) fail("the index is not bytes");
  if (index.length > INDEX_MAX) fail(`index-v2.json is larger than ${INDEX_MAX} bytes`);
  let i;
  try { i = JSON.parse(index.toString("utf8")); } catch { fail("index-v2.json is not JSON"); }
  checkIndexV2(i);
  if (!index.equals(Buffer.from(`${JSON.stringify(i, null, 2)}\n`))) {
    fail("index-v2.json is not in the exact form that index-v2 writes (JSON with 2 spaces, one newline at the end): make it again with index-v2; do not edit it");
  }
  const gens = signersGenerations(present);
  const newest = gens[gens.length - 1];
  const trust = Object.hasOwn(i, "trust") ? i.trust : null;
  if (trust !== null) {
    for (const g of [...gens].reverse()) {
      if (trust.minSignatures < g.min) fail(`the trust block lowers min-signatures from ${g.min} to ${trust.minSignatures}${g.name === null ? "" : ` (${g.label})`}; the updater never applies it`);
    }
    if (trust.seq < newest.seq) fail(`the trust block has the seq ${trust.seq}, below the seq ${newest.seq} of ${newest.label}`);
    if (trust.seq === newest.seq && trust.signers !== newest.text) fail(`the trust block has the seq ${newest.seq} of ${newest.label}, with another text`);
  }
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > SIGS_ENTRIES_MAX) fail(`give 1 to ${SIGS_ENTRIES_MAX} signatures, not ${Array.isArray(entries) ? entries.length : 0}`);
  const seen = new Set();
  for (const e of entries) {
    if (!isRecord(e) || typeof e.principal !== "string" || !PRINCIPAL.test(e.principal)) fail(`${JSON.stringify(isRecord(e) ? e.principal : e)} is not a principal of the form <name>@choibot`);
    if (seen.has(e.principal)) fail(`${e.principal} is given twice`);
    seen.add(e.principal);
    if (typeof e.sig !== "string" || !ARMOR.test(e.sig)) fail(`the signature of ${e.principal} is not an armored SSH signature`);
  }
  const byGen = gens.map(() => 0);
  let byTrust = 0;
  for (const e of entries) {
    const a = gens.map((g) => verify(g.text, e.principal, e.sig, index));
    const b = trust !== null && verify(trust.signers, e.principal, e.sig, index);
    if (!a.includes(true) && !b) fail(`the signature of ${e.principal} does not verify with ${gens.length === 1 ? gens[0].label : "any given signers file"}${trust !== null ? " or the signers of the trust block" : ""}`);
    a.forEach((ok, k) => { if (ok) byGen[k] += 1; });
    if (b) byTrust += 1;
  }
  gens.forEach((g, k) => { if (byGen[k] < g.min) fail(`${g.label} need ${g.min} signatures, and ${byGen[k]} verify`); });
  if (trust !== null && byTrust < trust.minSignatures) fail(`the signers of the trust block need ${trust.minSignatures} signatures, and ${byTrust} verify`);
  const out = { v: 1, sigs: entries.map(({ principal, sig }) => ({ principal, sig })) };
  if (Buffer.byteLength(`${JSON.stringify(out)}\n`) > SIGS_MAX) fail(`index-v2.json.sigs is larger than ${SIGS_MAX} bytes`);
  return out;
}

// The notes of the aarch64 release of a commit, taken from the x86_64 release of that commit
// (build.sh --notes-of): those notes passed the scan with the private words in the x86_64 build,
// so a machine with no private words can cut the second chip. `bytes`: the x86_64 index-v2.json,
// at most INDEX_MAX bytes and valid (checkIndexV2); its arch must be x86_64, its version, commit and
// channel those of this build, and it must have an end time (a published release). The lines.
export function notesOf(bytes, version, commit, channel) {
  if (!Buffer.isBuffer(bytes)) fail("the x86_64 index is not bytes");
  if (bytes.length > INDEX_MAX) fail(`the x86_64 index is larger than ${INDEX_MAX} bytes`);
  let i;
  try { i = JSON.parse(bytes.toString("utf8")); } catch { fail("the x86_64 index is not JSON"); }
  checkIndexV2(i);
  if (i.arch !== "x86_64") fail(`the index is of the chip ${JSON.stringify(i.arch)}: give the x86_64 index-v2.json`);
  if (String(i.version) !== String(version) || i.commit !== commit) fail(`the x86_64 index is of version ${i.version} at ${i.commit}, not of version ${version} at ${commit}`);
  if (i.channel !== channel) fail(`the x86_64 index is of the channel ${i.channel}, not ${channel}`);
  if (i.expires === null) fail("the x86_64 index has no end time: its notes are not those of a published release");
  return checkNotes(i.notes.join("\n"));
}

// install.sh's check of an extracted release (its release mode, CHOIBOT_RELEASE): the entry rules
// of the tree (checkTree, the same code as the builder's), app/release.json of format 1, the build
// of that commit, the parts that must be there, and the versions of install.sh's own pins.
export function checkRelease(stage, pins) {
  const problems = checkTree(stage);
  if (problems.length) fail(`the release breaks the entry rules: ${problems.slice(0, 3).join("; ")}`);
  let r;
  try { r = JSON.parse(readFileSync(join(stage, "app", "release.json"), "utf8")); } catch { fail("app/release.json is missing or not JSON"); }
  if (!r || r.v !== 1) fail("app/release.json is not of format 1");
  checkFacts(r);
  let built = "";
  try { built = readFileSync(join(stage, "app", ".next", "BUILD_ID"), "utf8").trim(); } catch { /* checked below */ }
  if (built !== r.commit) fail("the build of the release is not its commit (app/.next/BUILD_ID)");
  for (const f of ["app/package.json", "app/node_modules/.bin/tsx", "app/server/index.ts", "node/bin/node", "node/bin/pnpm", "gh/bin/gh"]) {
    try { lstatSync(join(stage, f)); } catch { fail(`the release has no ${f}`); }
  }
  for (const k of ["node", "pnpm", "gh"]) {
    if (pins[k] !== undefined && r[k] !== pins[k]) fail(`the release has ${k} ${r[k]}, and this install line pins ${pins[k]}: they do not belong together`);
  }
  return { version: r.version, commit: r.commit, channel: r.channel };
}

// Written whole (tmp + rename).
function writeText(file, text, max = Infinity) {
  if (Buffer.byteLength(text) > max) fail(`${basename(file)} is larger than ${max} bytes`);
  writeFileSync(`${file}.tmp`, text, { mode: 0o644 });
  renameSync(`${file}.tmp`, file);
}

// Written whole (tmp + rename), with a newline at the end.
function writeJson(file, value, max = Infinity) {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`, max);
}

// The options of a command (each with a value, but one of `flags` has none; each at most once, but
// an option of `many` can be given again and gives a list) and the other arguments.
function options(cmd, args, known, many = [], flags = []) {
  const o = {};
  const rest = [];
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (!a.startsWith("--")) { rest.push(a); continue; }
    if (!known.includes(a) && !flags.includes(a)) fail(`${a} is not an option of ${cmd}`);
    if (Object.hasOwn(o, a) && !many.includes(a)) fail(`${a} is given twice`);
    if (flags.includes(a)) { o[a] = true; continue; }
    if (k + 1 >= args.length) fail(`${a} needs a value`);
    const v = args[++k];
    o[a] = many.includes(a) ? [...(o[a] ?? []), v] : v;
  }
  return { o, rest };
}

const WHOLE = /^(0|[1-9][0-9]{0,8})$/;

function main(argv) {
  const [cmd, a, b, c] = argv;
  const facts = () => JSON.parse(readFileSync(b, "utf8"));
  if (cmd === "check") {
    const problems = checkTree(resolve(a));
    for (const p of problems) console.error(`  - ${p}`);
    if (problems.length) fail("the release tree breaks the entry rules (above)");
    return;
  }
  if (cmd === "clean") {
    const r = cleanStage(a ?? fail("give the stage folder"));
    process.stdout.write(`${r.removed} removed, ${r.written} written again\n`);
    return;
  }
  if (cmd === "no-build-path") {
    const problems = buildPathProblems(resolve(a ?? fail("give the folder")), b);
    for (const p of problems) console.error(`  - ${p}`);
    if (problems.length) fail("the release names the build's work folder or sets NODE_PATH (above)");
    return;
  }
  if (cmd === "source") {
    const s = sourceVersion(readFileSync(a, "utf8"), b ? readFileSync(b, "utf8") : null);
    process.stdout.write(`${s.version} ${s.commit}\n`);
    return;
  }
  if (cmd === "installable") {
    const [, , , , d] = argv;
    const r = checkRelease(resolve(a), { node: b, pnpm: c, gh: d });
    process.stdout.write(`${r.version} ${r.commit} ${r.channel}\n`);
    return;
  }
  if (cmd === "notes") {
    process.stdout.write(`${checkNotes(readFileSync(a, "utf8")).join("\n")}\n`);
    return;
  }
  if (cmd === "expires") {
    process.stdout.write(`${expiresAt(a, b)}\n`);
    return;
  }
  if (cmd === "notes-of") {
    const [, , , , d] = argv;
    if (d === undefined) fail("usage: release.mjs notes-of <the x86_64 index-v2.json> <version> <commit> <channel>");
    const st = statSync(a);
    if (!st.isFile() || st.size > INDEX_MAX) fail(`${a} is not a file of at most ${INDEX_MAX} bytes`);
    process.stdout.write(`${notesOf(readFileSync(a), b, c, d).join("\n")}\n`);
    return;
  }
  if (cmd === "release-json") return writeJson(join(resolve(a), "app", "release.json"), releaseJson(facts()));
  if (cmd === "index") {
    const f = facts();
    const out = resolve(a);
    const i = checkIndex(indexJson(f, join(out, f.file), resolve(c ?? fail("give the stage folder"))));
    return writeJson(join(out, archOf(i.arch).index), i, INDEX_MAX);
  }
  if (cmd === "index-v2") {
    const { o, rest } = options(cmd, argv.slice(1), ["--root-floor", "--revoke", "--updater-commit", "--trust"], [], ["--security"]);
    if (rest.length !== 3) fail("usage: release.mjs index-v2 <out> <facts.json> <stage> [--root-floor N] [--revoke N,N] [--updater-commit HEX] [--trust FILE] [--security]");
    const [outDir, factsFile, stageDir] = rest;
    const floor = o["--root-floor"] ?? "0";
    if (!WHOLE.test(floor)) fail(`--root-floor is not a whole number: ${JSON.stringify(floor)}`);
    const revoke = o["--revoke"];
    if (revoke !== undefined && !revoke.split(",").every((n) => WHOLE.test(n))) fail(`--revoke is not a list of release numbers: ${JSON.stringify(revoke)}`);
    // The trust text of a release is the signers file of the tree that builds it, byte for byte.
    let trust;
    if (o["--trust"] !== undefined) {
      trust = readFileSync(o["--trust"]);
      let own = null;
      try { own = readFileSync(fileURLToPath(new URL("../../deploy/local/release-signers", import.meta.url))); } catch { /* checked below */ }
      if (own === null || !own.equals(trust)) fail("the --trust file is not byte-equal to deploy/local/release-signers of this tree");
    }
    const f = JSON.parse(readFileSync(factsFile, "utf8"));
    const out = resolve(outDir);
    const i = checkIndexV2(indexV2(f, join(out, f.file), resolve(stageDir), {
      rootFloor: Number(floor),
      rootRevoked: revoke === undefined ? [] : revoke.split(",").map(Number),
      updaterCommit: o["--updater-commit"],
      trust: trust === undefined ? undefined : trust.toString("utf8"),
      security: o["--security"] === true,
    }));
    return writeJson(join(out, archOf(i.arch).indexV2), i, INDEX_MAX);
  }
  if (cmd === "join-sigs") {
    const { o, rest } = options(cmd, argv.slice(1), ["--signers", "--arch"], ["--signers"]);
    const [outDir, ...pairs] = rest;
    if (outDir === undefined || o["--signers"] === undefined) fail("usage: release.mjs join-sigs <out> [--arch x86_64|aarch64] --signers FILE [--signers FILE]... <principal>=<sig file>...");
    // The chip names the index (the bytes that the signatures cover) and the .sigs file; the index
    // must hold that same chip.
    const arch = o["--arch"] ?? "x86_64";
    const names = archOf(arch);
    const entries = pairs.map((p) => {
      const at = p.indexOf("=");
      if (at < 1) fail(`${p} is not <principal>=<signature file>`);
      return { principal: p.slice(0, at), sig: readFileSync(p.slice(at + 1), "utf8") };
    });
    const out = resolve(outDir);
    const files = o["--signers"].map((f) => ({ name: f, text: readFileSync(f, "utf8") }));
    const index = readFileSync(join(out, names.indexV2));
    let named;
    try { named = JSON.parse(index.toString("utf8")).arch; } catch { /* joinSigs names it */ }
    if (named !== undefined && named !== arch) fail(`${names.indexV2} is of the chip ${JSON.stringify(named)}, not ${arch}`);
    const sigs = joinSigs(index, files, entries);
    return writeText(join(out, `${names.indexV2}.sigs`), `${JSON.stringify(sigs)}\n`, SIGS_MAX);
  }
  if (cmd === "signers") {
    const s = parseSigners(readFileSync(a ?? fail("give the signers file"), "utf8"));
    process.stdout.write(`${s.seq} ${s.min} ${s.keys.length}\n`);
    return;
  }
  if (cmd === "root-copy") {
    const { o, rest } = options(cmd, argv.slice(1), ["--index"]);
    if (rest.length !== 1) fail("usage: release.mjs root-copy <a tar.gz or a folder> [--index <index-v2.json>]");
    // The index first: a wrong one stops before the tar is extracted.
    let named = null;
    if (o["--index"] !== undefined) {
      const bytes = readFileSync(o["--index"]);
      if (bytes.length > INDEX_MAX) fail(`${o["--index"]} is larger than ${INDEX_MAX} bytes`);
      let i;
      try { i = JSON.parse(bytes.toString("utf8")); } catch { fail(`${o["--index"]} is not JSON`); }
      if (!isRecord(i) || typeof i.rootCopy !== "string" || !HEX64.test(i.rootCopy)) fail(`${o["--index"]} has no rootCopy (64 lowercase hex)`);
      named = i.rootCopy;
    }
    const { kind, hex } = rootCopyOf(rest[0]);
    if (named === null) { process.stdout.write(`${hex}\n`); return; }
    process.stdout.write(`${kind.padEnd(6)} ${hex}\n${"index".padEnd(6)} ${named}\n`);
    if (hex !== named) fail(`the root copy of the ${kind} is ${hex}, the index names ${named}`);
    return;
  }
  fail("usage: release.mjs check <stage> | clean <stage> | no-build-path <folder> [<work>] | release-json <stage> <facts.json> | index <out> <facts.json> <stage> | index-v2 <out> <facts.json> <stage> [--root-floor N] [--revoke N,N] [--updater-commit HEX] [--trust FILE] [--security] | join-sigs <out> [--arch x86_64|aarch64] --signers FILE [--signers FILE]... <principal>=<sig file>... | signers FILE | root-copy <a tar.gz or a folder> [--index <index-v2.json>] | source <file> [<parent file>] | installable <stage> <node> <pnpm> <gh> | notes <file> | notes-of <the x86_64 index-v2.json> <version> <commit> <channel> | expires <builtAt> <days>");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`✖ ${e instanceof Error ? e.message : e}`); process.exit(1); }
}
