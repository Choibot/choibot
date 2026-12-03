// @ts-check
// server/svc/rules.mjs — the rules of a service, in one place: its name, the argv and settings of
// its program, its memory, the cgroup of its unit, the service.run file and the clean form of the
// words an agent wrote. The server, the CLI, the launcher of basic protection (bin/svc-run.mjs)
// and the page read it. Plain JS with no imports, so plain node and the browser bundle can load
// it. The svc verbs of deploy/choibot-agent-exec hold the same env lists; a test compares them.

/** @typedef {import("../names.mjs").Names} Names */

// The format of service.run that svc-run reads (`svc-run --version` prints `svc-run 1`).
export const SVC_RUN_VERSION = 1;

// A name goes into the unit's name, its file name and its cgroup: so only these letters.
const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
// Names of the console and its parts: a service of that name would read like one of them.
export const RESERVED_NAMES = Object.freeze(["console", "choibot", "choibot", "cron", "services", "agent", "agents"]);

// Keys the program never gets from a setting: the console sets the first six itself, and the rest
// change how a shell, a loader or a language runtime finds and runs code. This is hygiene, not a
// wall: a program can set each of these for itself and for what it starts. The wall is the account
// that the program runs as.
export const REFUSED_ENV_KEYS = Object.freeze([
  "PATH", "HOME", "LANG", "TZ", "SERVICE_NAME", "SERVICE_DATA", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "IFS",
  "CDPATH", "GLOBIGNORE", "PS4", "GCONV_PATH", "LOCPATH", "NLSPATH", "CLASSPATH", "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS", "GEM_HOME", "GEM_PATH", "LUA_PATH", "LUA_CPATH",
  "JDK_JAVA_OPTIONS", "OPENSSL_CONF", "DOTNET_STARTUP_HOOKS", "PHPRC", "PHP_INI_SCAN_DIR", "GIT_SSH_COMMAND", "GIT_EXEC_PATH",
  "LESSOPEN", "LESSCLOSE",
]);
export const REFUSED_ENV_PREFIXES = Object.freeze([
  "LD_", "DYLD_", "PYTHON", "NODE_", "NPM_CONFIG_", "PERL", "RUBY", "MALLOC_", "GLIBC_", "LC_", "GIT_CONFIG",
]);

const SETTING_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
// The limits of a start. The helper (deploy/choibot-agent-exec) holds the same numbers.
export const MAX_SETTINGS = 32;
export const MAX_SETTING_BYTES = 1024;
export const MAX_ARGS = 64;
export const MAX_ARG_BYTES = 4096;
// The helper reads no more than this of service.run. The largest record of runFile is smaller.
export const RUN_FILE_MAX_BYTES = 1048576;
// A program found on the agents' PATH: a plain file name that does not start with "-".
const BARE_RE = /^[A-Za-z0-9._+][A-Za-z0-9._+-]{0,63}$/;

export const MEMORY_MIN_MB = 32;
export const MEMORY_DEFAULT_MB = 256;
// Caps and copy limits (the plan's numbers), for the store and the copy.
export const MAX_SERVICES = 5;
export const MAX_OPEN_PROPOSALS = 3;
export const COPY_MAX_ENTRIES = 2000;
export const COPY_MAX_BYTES = 104857600;
// The about of a proposal: one line for the owner's card.
export const ABOUT_MAX_BYTES = 300;

// What cleanText takes out. CSI: ESC [ parameters, intermediates, one final byte. The rest: C0
// but tab, DEL, C1, the forced line breaks U+2028 and U+2029, and every format character (Cf):
// the marks that change the direction of text, hide in it or tag it.
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const HIDDEN_RE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu;

const encoder = new TextEncoder();
/** @param {string} s */
const bytes = (s) => encoder.encode(s).length;
// A control byte (tab too) or a hidden mark: text with one would show on the page otherwise
// than it runs, so an argument or a setting with one is refused.
/** @param {string} s */
const notPlain = (s) => cleanText(s) !== s;
// Each space character (Zs) but the plain one: it looks like a space or like nothing on the page.
// The helper refuses the same ones (svc_read_run).
const OTHER_SPACE_RE = /[^\P{Zs} ]/u;

/**
 * Words an agent wrote (about, file names, settings, log lines), made plain for the page: no
 * terminal sequence, no control byte, no direction or zero-width mark. A tab becomes a space.
 * @param {string} s
 * @returns {string}
 */
export function cleanText(s) {
  return String(s).replace(CSI_RE, "").replace(/\t/g, " ").replace(HIDDEN_RE, "");
}

/**
 * @param {string} name
 * @returns {string | null} null = a good name, else one line (it does not repeat the name)
 */
export function checkName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    return "name: 2 to 31 characters of a-z, 0-9 and -, starting with a letter";
  }
  if (RESERVED_NAMES.includes(name)) return "name: this name is reserved";
  return null;
}

/**
 * The approved settings of a program (not secret): its env past the keys the console sets.
 * @param {Record<string, string>} s
 * @returns {string | null}
 */
export function checkSettings(s) {
  if (s === null || typeof s !== "object" || Array.isArray(s)) return "settings: KEY=VALUE pairs";
  const keys = Object.keys(s);
  if (keys.length > MAX_SETTINGS) return `settings: at most ${MAX_SETTINGS}`;
  for (const k of keys) {
    if (!SETTING_KEY_RE.test(k)) return "setting: a key is 1 to 64 characters of A-Z, 0-9 and _, starting with A-Z";
    if (REFUSED_ENV_KEYS.includes(k) || REFUSED_ENV_PREFIXES.some((p) => k.startsWith(p))) {
      return `setting ${k}: this key is not allowed (it changes how programs start or load code)`;
    }
    const v = s[k];
    if (typeof v !== "string") return `setting ${k}: the value must be text`;
    if (bytes(v) > MAX_SETTING_BYTES) return `setting ${k}: the value is longer than ${MAX_SETTING_BYTES} bytes`;
    if (notPlain(v)) return `setting ${k}: the value holds a control or hidden character`;
  }
  return null;
}

/**
 * A relative path of plain parts: no empty part, no "." and no "..".
 * @param {string} p
 */
function plainRelative(p) {
  return p.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * The shape of argv alone: the count, the size and the characters of each argument.
 * @param {unknown} argv
 * @returns {string | null}
 */
function argvShape(argv) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > MAX_ARGS) return `argv: 1 to ${MAX_ARGS} arguments`;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== "string") return `argument ${i}: must be text`;
    if (bytes(a) > MAX_ARG_BYTES) return `argument ${i}: longer than ${MAX_ARG_BYTES} bytes`;
    if (notPlain(a)) return `argument ${i}: holds a control or hidden character`;
    if (OTHER_SPACE_RE.test(a)) return `argument ${i}: holds a space character that is not the plain space`;
  }
  return null;
}

/**
 * One argument, or the value after its first "=": a path that starts with "/" is the copy folder
 * or a plain path inside it, and no part of a path is "..". The helper has the same rule
 * (svc_arg_ok). This is hygiene, not a wall: it keeps the command on the ticket easy to read, and
 * the program can open each file that its account can read. The wall is that account.
 * @param {string} c
 * @param {string} base the copy folder, with no "/" at its end
 * @returns {string | null}
 */
function argPath(c, base) {
  if (c.startsWith("/") && c !== base && !(c.startsWith(`${base}/`) && plainRelative(c.slice(base.length + 1)))) {
    return "an absolute path outside the program's folder";
  }
  if (`/${c}/`.includes("/../")) return 'a path with a ".." part';
  return null;
}

/**
 * The file of the copy that argv[0] names, relative to the copy ("./" taken away), or null for a
 * bare program name (looked up on the agents' PATH). checkArgv says if the path is good.
 * @param {string} prog
 * @returns {string | null}
 */
export function progFile(prog) {
  if (!prog.includes("/")) return null;
  return prog.startsWith("./") ? prog.slice(2) : prog;
}

/**
 * The program and its arguments. argv[0] is a plain name found on the agents' PATH (no "/") or a
 * file of the copy, as a relative path. Each other argument, and the value after its first "=",
 * passes argPath: the program starts in the copy folder, and no argument names a path outside it.
 * @param {string[]} argv
 * @param {string} copyDir the folder of the program copy (absolute; the console's value)
 * @param {ReadonlySet<string>} files the relative paths of the files in the copy
 * @returns {string | null}
 */
export function checkArgv(argv, copyDir, files) {
  const base = typeof copyDir === "string" ? copyDir.replace(/\/+$/, "") : "";
  if (!base.startsWith("/") || !plainRelative(base.slice(1))) throw new Error("checkArgv: the copy folder must be a plain absolute path");
  const shape = argvShape(argv);
  if (shape) return shape;
  const prog = argv[0];
  const rel = progFile(prog);
  if (rel === null) {
    if (!BARE_RE.test(prog) || prog === "." || prog === "..") {
      return "argument 0: a program name of A-Z, a-z, 0-9 and . _ + -, at most 64, not starting with -";
    }
  } else {
    if (prog.startsWith("/") || !plainRelative(rel) || !files.has(rel)) {
      return "argument 0: a program on the agents' PATH (a name with no /) or a file of the folder (a relative path)";
    }
  }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    for (const c of eq < 0 ? [a] : [a, a.slice(eq + 1)]) {
      const why = argPath(c, base);
      if (why) return `argument ${i}: ${why}`;
    }
  }
  return null;
}

/**
 * The memory of one service, in MB: a whole number from MEMORY_MIN_MB to the slice's memory.
 * @param {number} mb
 * @param {number} sliceMb
 * @returns {string | null}
 */
export function checkMemory(mb, sliceMb) {
  if (typeof mb !== "number" || !Number.isSafeInteger(mb) || mb < MEMORY_MIN_MB || mb > sliceMb) {
    return `memory: a whole number of MB from ${MEMORY_MIN_MB} to ${sliceMb}`;
  }
  return null;
}

// A slice name of the console's names: words of a-z and 0-9, joined by "-".
const SLICE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.slice$/;

/**
 * The slices from the top down to `slice`: systemd puts a slice whose name has a dash inside the
 * slice of each shorter prefix, so a-b-c.slice is in a.slice/a-b.slice/a-b-c.slice.
 * @param {string} slice
 * @returns {string[]}
 */
export function sliceChain(slice) {
  if (typeof slice !== "string" || !SLICE_RE.test(slice)) throw new Error("sliceChain: bad slice name");
  const parts = slice.slice(0, -".slice".length).split("-");
  return parts.map((_, i) => `${parts.slice(0, i + 1).join("-")}.slice`);
}

/**
 * The cgroup of a service's unit in the user manager of the account `uid`, as the line
 * `0::<path>` of /proc/self/cgroup shows it.
 * @param {number} uid
 * @param {string} name
 * @param {Readonly<Names>} n
 * @returns {string}
 */
export function cgroupFor(uid, name, n) {
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("cgroupFor: bad uid");
  const bad = checkName(name);
  if (bad) throw new Error(`cgroupFor: ${bad}`);
  return `/user.slice/user-${uid}.slice/user@${uid}.service/${sliceChain(n.svcSlice).join("/")}/${n.svcUnitPrefix}${name}.service`;
}

/**
 * The text of service.run, the file svc-run reads: NUL-ended fields, in this order: the format
 * version, argc, each argument, the count of settings, each setting as K=V (keys sorted).
 * @param {{ argv: string[]; settings: Record<string, string> }} rec
 * @returns {Buffer}
 */
export function runFile(rec) {
  const shape = argvShape(rec.argv);
  if (shape) throw new Error(`service.run: ${shape}`);
  const bad = checkSettings(rec.settings);
  if (bad) throw new Error(`service.run: ${bad}`);
  const keys = Object.keys(rec.settings).sort();
  const fields = [String(SVC_RUN_VERSION), String(rec.argv.length), ...rec.argv, String(keys.length), ...keys.map((k) => `${k}=${rec.settings[k]}`)];
  return Buffer.from(fields.map((f) => `${f}\0`).join(""), "utf8");
}

// A count in service.run: a plain number, at most two digits (both limits are below 100).
const COUNT_RE = /^(?:0|[1-9][0-9]?)$/;

/**
 * The argv and settings of service.run, the other way of runFile: the same fields under the same
 * rules (the settings may be in any order). It throws one line that holds no argument and no value. The
 * helper has the same rule (svc_read_run).
 * @param {Uint8Array} buf
 * @returns {{ argv: string[]; settings: Record<string, string> }}
 */
export function parseRunFile(buf) {
  /** @param {string} why */
  const refusal = (why) => new Error(`service.run: ${why}`);
  const form = "not in the known form";
  if (buf.length > RUN_FILE_MAX_BYTES) throw refusal(`larger than ${RUN_FILE_MAX_BYTES} bytes`);
  let text = "";
  try {
    // ignoreBOM: the mark stays in the text, and the rules below refuse it.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw refusal("not valid UTF-8 text");
  }
  const fields = text.split("\0");
  if (fields[0] !== String(SVC_RUN_VERSION)) throw refusal("a version that this launcher does not know");
  // Each field ends with a NUL, so the last part of the split is empty.
  if (fields.pop() !== "") throw refusal(form);
  const argc = COUNT_RE.test(fields[1] ?? "") ? Number(fields[1]) : 0;
  if (argc < 1 || argc > MAX_ARGS) throw refusal(form);
  const argv = fields.slice(2, 2 + argc);
  const count = fields[2 + argc] ?? "";
  const pairs = fields.slice(3 + argc);
  if (!COUNT_RE.test(count) || Number(count) > MAX_SETTINGS || pairs.length !== Number(count)) throw refusal(form);
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const kv of pairs) {
    const eq = kv.indexOf("=");
    if (eq < 0) throw refusal(form);
    if (map.has(kv.slice(0, eq))) throw refusal("a setting is there two times");
    map.set(kv.slice(0, eq), kv.slice(eq + 1));
  }
  const settings = Object.fromEntries(map);
  const bad = argvShape(argv) ?? checkSettings(settings);
  if (bad) throw refusal(bad);
  return { argv, settings };
}
