// The dry tests of deploy/local/choibot-local-update (root's updater of the local app) against a
// made-up root folder: a guest with release 1 installed, as deploy/local/guest-setup.sh leaves it.
// The releases are made up here and signed with test keys made here; they come from a made-up web
// folder (a stand-in `curl`). The console's unit is a stand-in `systemctl`; the Node of a made-up
// release is a stand-in that plays the release's own check and its root parts.
//
// What must hold: the signature rule (2 different signers of root's file), the index's own rules,
// no step back, an installed release past its end still updates, nothing of the ask file is read,
// a failed or cut run leaves the old release, the data is never touched, the trust block.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { statusShape } from "../../server/update/status.js";
import { ROOT_PARTS, checkIndexV2, rootCopyHash } from "../release/release.mjs";

vi.setConfig({ testTimeout: 120_000 });

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const LOCAL = join(REPO, "deploy/local");
const ARCH = arch() === "arm64" ? "aarch64" : "x86_64";
const SUFFIX = ARCH === "aarch64" ? "arm64" : "x64";
const OTHER = ARCH === "aarch64" ? { arch: "x86_64", suffix: "x64" } : { arch: "aarch64", suffix: "arm64" };
const IDX = ARCH === "aarch64" ? "index-v2-arm64.json" : "index-v2.json";
const HOST = "releases.example.test";
const INDEX_URL = `https://${HOST}/local/${IDX}`;
const UNITS = [
  "choibot-local-update.service", "choibot-local-update.path", "choibot-local-update-check.service",
  "choibot-local-update-check.timer", "choibot-local-update-boot.service",
];
const MANAGER = ["user", "1950.service"].join("@"); // the user manager of the console's account
const PROGRAM_FILES = ["choibot-local-update", "guest-setup.sh", ...UNITS];
const commit = (v: number) => createHash("sha1").update(`made-up release ${v}`).digest("hex");
const fileOf = (v: number, suffix = SUFFIX) => `choibot-${v}-${commit(v).slice(0, 12)}-linux-${suffix}.tar.gz`;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const DAY = 86_400_000;

let T = "";
const R = (...p: string[]) => join(T, "root", ...p);
const UP = (...p: string[]) => R("var/lib/choibot-local/update", ...p);
const sh = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const pub = (name: string) => readFileSync(join(T, "keys", `${name}.pub`), "utf8").trim().split(" ").slice(0, 2).join(" ");
const signersText = (seq: number, min: number, names: string[]) =>
  [`# seq=${seq}`, `# min-signatures=${min}`, ...names.map((n) => `${n}@choibot namespaces="choibot-release" ${pub(n)}`), ""].join("\n");
const put = (p: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  chmodSync(p, mode);
};

// What the root parts of a made-up release write, in the form of strong-root.ts --write-list.
const WRITES = [
  { path: "/etc/choibot-root-part", kind: "whole", as: "root" },
  { path: "/etc/choibot-new-part", kind: "whole", as: "root" },
  { path: "/usr/local/lib/choibot-tree", kind: "tree", as: "root" },
  { path: "/etc/choibot-new-folder", kind: "folder", as: "root" },
  { path: "/etc/choibot-meta", kind: "meta", as: "root" },
  { path: "/etc/sudoers.d/made-up", kind: "lines", as: "root" },
  { path: "/opt/choibot/console.env", kind: "keys", as: "choibot" },
  { path: "unit:made-up.service", kind: "effect", as: "root" },
  { path: "/home/choibot-agent/.gitconfig", kind: "whole", as: "choibot-agent" },
  { path: "/srv/choibot/agent-homes", kind: "acl", as: "root" },
];

// The stand-in Node of a made-up release. It finds the made-up root from its own place (the root
// parts run with an empty environment), and writes each call in <root>/node.log.
const NODE = String.raw`#!/bin/bash
me=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
case $me in
  */var/lib/choibot-local/update/copy-*) T=${"$"}{me%/var/lib/choibot-local/update/copy-*} ;;
  */opt/choibot/.release-new) T=${"$"}{me%/opt/choibot/.release-new} ;;
  */opt/choibot) T=${"$"}{me%/opt/choibot} ;;
  *) echo "stand-in node: not in a made-up root: $me" >&2; exit 97 ;;
esac
[ ! -e /proc/$$/fd/9 ] || printf 'the lock (9) is open in: %s\n' "$*" >>"$T/fd9.log"
printf '%s | %s| %s\n' "$PWD" "$(env | grep -v -e '^PWD=' -e '^OLDPWD=' -e '^SHLVL=' -e '^_=' | sort | tr '\n' ' ')" "$*" >>"$T/node.log"
case ${"$"}{1:-} in
  -v) echo v22.0.0 ;;
  */app/scripts/release/release.mjs)
    [ "${"$"}{2:-}" = installable ] || exit 98
    [ ! -f "$me/app/fake-not-installable" ] || { echo "the made-up release is not installable" >&2; exit 1; }
    cat "$me/app/fake-installable" ;;
  */app/bin/lib/strong-root.ts)
    v=$(cat "$me/node/fake-release")
    if [ "${"$"}{6:-}" = --write-list ]; then cat "$me/node/fake-writes.json"; exit 0; fi
    printf 'root part of release %s\n' "$v" >"$T/etc/choibot-root-part"
    printf 'new part of release %s\n' "$v" >"$T/etc/choibot-new-part"
    rm -rf "$T/usr/local/lib/choibot-tree" && mkdir -p "$T/usr/local/lib/choibot-tree" && echo "$v" >"$T/usr/local/lib/choibot-tree/release"
    mkdir -p "$T/etc/choibot-new-folder"
    chmod 0700 "$T/etc/choibot-meta"
    printf 'line of release %s\n' "$v" >>"$T/etc/sudoers.d/made-up"
    printf 'CHOIBOT_PORT=3100\nROOT_KEY=%s\n' "$v" >"$T/opt/choibot/console.env"
    [ ! -f "$T/fail-root" ] || { echo "a made-up failure of the root parts" >&2; exit 1; }
    ;;
  *) exit 99 ;;
esac
`;

// Folders 755, files 644 or 755: the modes of a release tree.
function tidy(dir: string) {
  chmodSync(dir, 0o755);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) tidy(p);
    else chmodSync(p, statSync(p).mode & 0o100 ? 0o755 : 0o644);
  }
}

// The tree of a made-up release: app/, node/, gh/, with the real updater in app/deploy/local.
type Src = { badHealth?: boolean; change?: (src: string) => void };
function source(v: number, o: Src = {}) {
  const src = join(T, `src-${v}`);
  rmSync(src, { recursive: true, force: true });
  put(join(src, "app/install.sh"), "#!/bin/sh\necho made-up installer\n", 0o755);
  put(join(src, "app/package.json"), `{"name":"made-up","private":true,"release":${v}}\n`);
  put(join(src, "app/bin/lib/strong-root.ts"), `// the made-up root parts of release ${v}\n`);
  put(join(src, "app/scripts/release/release.mjs"), "// made-up\n");
  put(join(src, "app/deploy/choibot-agent-exec"), "#!/bin/sh\nexit 0\n", 0o755);
  for (const f of PROGRAM_FILES) put(join(src, "app/deploy/local", f), readFileSync(join(LOCAL, f), "utf8"), f.includes(".") && !f.endsWith(".sh") ? 0o644 : 0o755);
  put(join(src, "app/fake-version.json"), `${JSON.stringify({ kind: "release", version: v, commit: o.badHealth ? "0".repeat(40) : commit(v) })}\n`);
  put(join(src, "app/fake-installable"), `${v} ${commit(v)} test\n`);
  put(join(src, "node/bin/node"), NODE, 0o755);
  put(join(src, "node/bin/pnpm"), "#!/bin/sh\necho 9.9.9\n", 0o755);
  put(join(src, "node/fake-release"), `${v}\n`);
  put(join(src, "node/fake-writes.json"), `${JSON.stringify({ v: 1, writes: WRITES })}\n`);
  put(join(src, "gh/bin/gh"), "#!/bin/sh\nexit 0\n", 0o755);
  symlinkSync("gh", join(src, "gh/bin/gh-link"));
  // A link as a Node distribution has them: ".." at its start only.
  put(join(src, "node/lib/tool.js"), "// a made-up tool\n");
  symlinkSync("../lib/tool.js", join(src, "node/bin/tool"));
  tidy(src);
  o.change?.(src);
  return src;
}

// A made-up release in the web folder: the archive, its index (form 2), the signatures of the index.
type Rel = Src & {
  index?: Record<string, unknown>; signers?: string[]; principals?: string[]; noSigs?: boolean;
  tarBytes?: (b: Buffer) => Buffer; indexAfterSign?: (s: string) => string;
};
function publish(v: number, rel: Rel = {}) {
  const web = join(T, "web", HOST, "local");
  rmSync(join(T, "web"), { recursive: true, force: true });
  mkdirSync(web, { recursive: true });
  const src = source(v, rel);
  const tarPath = join(web, fileOf(v));
  sh("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-czf", tarPath, "-C", src, "app", "gh", "node"]);
  const real = { size: statSync(tarPath).size, sha256: sha(tarPath) };
  if (rel.tarBytes) writeFileSync(tarPath, rel.tarBytes(readFileSync(tarPath)));
  const index: Record<string, unknown> = {
    v: 2, channel: "test", version: v, commit: commit(v), builtAt: iso(Date.now() - DAY), file: fileOf(v), size: real.size, sha256: real.sha256,
    arch: ARCH, os: "ubuntu-24.04", node: "22.0.0", pnpm: "9.9.9", gh: "2.0.0", minFrom: 0, security: false, expires: iso(Date.now() + 30 * DAY),
    claude: null, rootParts: ROOT_PARTS.map((p: { path: string; from: string | null }) => ({ path: p.path, from: p.from, sha256: "0".repeat(64) })),
    revoke: [], hold: false, notes: [`Release ${v} of the test.`], rootCopy: rootCopyHash(src), rootFloor: 0, rootRevoked: [],
    ...rel.index,
  };
  const indexPath = join(web, IDX);
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  const keys = rel.signers ?? ["release", "owner"];
  const names = rel.principals ?? keys;
  const sigs = keys.map((k, i) => {
    rmSync(`${indexPath}.sig`, { force: true });
    sh("ssh-keygen", ["-q", "-Y", "sign", "-f", join(T, "keys", k), "-n", "choibot-release", indexPath]);
    return { principal: `${names[i]}@choibot`, sig: readFileSync(`${indexPath}.sig`, "utf8") };
  });
  rmSync(`${indexPath}.sig`, { force: true });
  if (rel.indexAfterSign) writeFileSync(indexPath, rel.indexAfterSign(readFileSync(indexPath, "utf8")));
  if (!rel.noSigs) writeFileSync(`${indexPath}.sigs`, JSON.stringify({ v: 1, sigs }));
  return { index, web, src };
}

// A folder of the made-up root; each new part has the mode 0755, as in a guest.
function rdir(rel: string) {
  const parts = rel.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) {
    const p = R(...parts.slice(0, i));
    mkdirSync(p, { recursive: true });
    chmodSync(p, 0o755);
  }
  return R(rel);
}

// The made-up root: a guest where guest-setup.sh installed release `v` (the first 13 steps).
function root(v = 1, rel: Rel = {}) {
  rmSync(R(), { recursive: true, force: true });
  mkdirSync(R());
  chmodSync(R(), 0o755);
  for (const d of [
    "etc/choibot", "etc/systemd/system", "etc/sudoers.d", "var/lib/choibot-local/release", "var/lib/choibot-update", "var/log", "run",
    "usr/local/sbin", "usr/local/lib/choibot-tree", "opt/choibot", "home/choibot/projects", "home/choibot-agent", "srv/choibot/agent-homes/a1",
  ]) rdir(d);
  put(R("etc/choibot/release-signers"), signersText(1, 2, ["release", "owner"]));
  const { web } = publish(v, rel);
  for (const f of [fileOf(v), IDX, `${IDX}.sigs`]) { cpSync(join(web, f), R("var/lib/choibot-local/release", f)); chmodSync(R("var/lib/choibot-local/release", f), 0o640); }
  put(R("var/lib/choibot-local/release/install.sh"), "#!/bin/sh\necho made-up installer\n", 0o640);
  put(R("var/lib/choibot-local/install-done"), `${v} ${fileOf(v)}\n`);
  sh("tar", ["-xzf", join(web, fileOf(v)), "-C", R("opt/choibot")]);
  // The root parts and the settings as release `v` wrote them.
  put(R("opt/choibot/console.env"), `CHOIBOT_PORT=3100\nROOT_KEY=${v}\n`, 0o600);
  put(R("etc/choibot-root-part"), `root part of release ${v}\n`);
  put(R("etc/choibot-meta"), "a file with an owner and a mode\n", 0o644);
  put(R("etc/sudoers.d/made-up"), `line of release ${v}\n`, 0o440);
  put(R("usr/local/lib/choibot-tree/release"), `${v}\n`);
  // The data: never touched.
  put(R("home/choibot/projects/notes.txt"), "the notes of a person\n");
  put(R("home/choibot-agent/.gitconfig"), "[user]\n\tname = made-up\n");
  put(R("srv/choibot/agent-homes/a1/session"), "the session of an agent\n");
  writeFileSync(R("console-running"), "");
}

function stands() {
  const bin = join(T, "bin");
  mkdirSync(bin, { recursive: true });
  // curl: https from the web folder (a size cap as curl's), the console's answer on the loopback.
  put(join(bin, "curl"), String.raw`#!/bin/bash
out='' url='' max='' proto='' redir='' mt='' rmt='' sl='' stt=''
while [ $# -gt 0 ]; do
  case $1 in
    -o) out=$2; shift 2 ;;
    --max-filesize) max=$2; shift 2 ;;
    --proto) proto=$2; shift 2 ;;
    --proto-redir) redir=$2; shift 2 ;;
    --max-time) mt=$2; shift 2 ;;
    --retry-max-time) rmt=$2; shift 2 ;;
    --speed-limit) sl=$2; shift 2 ;;
    --speed-time) stt=$2; shift 2 ;;
    --retry|--connect-timeout) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
case $url in
  http://127.0.0.1:*/api/version)
    [ "$proto" = "=http" ] || exit 1
    [ -f "$CHOIBOT_TEST_ROOT/console-running" ] || exit 7
    cp "$CHOIBOT_TEST_ROOT/opt/choibot/app/fake-version.json" "$out"
    exit 0 ;;
esac
printf '%s %s %s %s\n' "$proto" "$redir" "${"$"}{max:--}" "$url" >>"$FAKE_WEB_LOG"
printf '%s %s %s %s %s\n' "${"$"}{mt:--}" "${"$"}{rmt:--}" "${"$"}{sl:--}" "${"$"}{stt:--}" "${"$"}{url##*/}" >>"$FAKE_WEB_LOG.times"
case $url in https://*) [ "$proto" = "=https" ] || exit 1 ;; *) exit 1 ;; esac
f=$FAKE_WEB/${"$"}{url#https://}
[ -f "$f" ] || exit 22
[ -z "$max" ] || [ "$(stat -c %s "$f")" -le "$max" ] || exit 63
cp "$f" "$out"
`, 0o755);
  // systemctl: the console's unit is the file <root>/console-running.
  put(join(bin, "systemctl"), String.raw`#!/bin/bash
r=$CHOIBOT_TEST_ROOT
printf '%s\n' "$*" >>"$r/systemctl.log"
case "$*" in
  "--user stop choibot.service") rm -f "$r/console-running" ;;
  "--user start choibot.service") [ ! -f "$r/fail-start" ] || exit 1; : >"$r/console-running" ;;
  "--user is-active --quiet choibot.service") [ -f "$r/console-running" ] ;;
  *) exit 0 ;;
esac
`, 0o755);
}

// Each file under a folder with its SHA-256 and mode (a link with its text).
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) out[relative(dir, p)] = `link ${readlinkSync(p)}`;
      else if (e.isDirectory()) { out[`${relative(dir, p)}/`] = (statSync(p).mode & 0o7777).toString(8); walk(p); }
      else out[relative(dir, p)] = `${sha(p)} ${(statSync(p).mode & 0o7777).toString(8)}`;
    }
  };
  walk(dir);
  return out;
}
// The release that runs, the root parts, the settings, the kept release, the data.
const snap = () => ({
  install: tree(R("opt/choibot")), etc: tree(R("etc")), usr: tree(R("usr")), home: tree(R("home")), srv: tree(R("srv")),
  kept: tree(R("var/lib/choibot-local/release")), done: readFileSync(R("var/lib/choibot-local/install-done"), "utf8"),
});
const data = () => ({ home: tree(R("home")), srv: tree(R("srv")) });
// Nothing of a run is left: no journal, no copy, no staged release.
const leftovers = () => [
  ...readdirSync(UP()).filter((f) => f === "journal" || f === "back" || f === "work" || f.startsWith("copy-")),
  ...readdirSync(R("opt/choibot")).filter((f) => f.startsWith(".")),
  ...readdirSync(R("var/lib/choibot-local")).filter((f) => f.startsWith("release-") || f.startsWith("release.")),
];

function readStatus() {
  if (!existsSync(R("var/lib/choibot-update/status.json"))) return null;
  const st = lstatSync(R("var/lib/choibot-update/status.json"));
  expect(st.isFile()).toBe(true);
  expect(st.mode & 0o7777).toBe(0o644);
  // The console's own reader of the file (server/update/status.ts).
  return statusShape.parse(JSON.parse(readFileSync(R("var/lib/choibot-update/status.json"), "utf8")));
}
function exec(program: string, args: string[], env: Record<string, string> = {}) {
  const log = join(T, "web.log");
  writeFileSync(log, "");
  writeFileSync(`${log}.times`, "");
  const r = spawnSync("bash", [program, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: T, LANG: "C.UTF-8", CHOIBOT_TEST_ROOT: R(), CHOIBOT_TEST_BIN: join(T, "bin"),
      CHOIBOT_TEST_HEALTH_SECONDS: "1", FAKE_WEB: join(T, "web"), FAKE_WEB_LOG: log, ...env,
    },
  });
  const logFile = R("var/log/choibot-local-update.log");
  return {
    code: r.status, signal: r.signal, out: r.stdout, err: r.stderr, status: readStatus(),
    log: existsSync(logFile) ? readFileSync(logFile, "utf8") : "", fetched: readFileSync(log, "utf8").split("\n").filter(Boolean),
    times: readFileSync(`${log}.times`, "utf8").split("\n").filter(Boolean),
  };
}
const up = (mode: "--ask" | "--check" | "--boot" | "--after", env: Record<string, string> = {}) => exec(R("usr/local/sbin/choibot-local-update"), [mode], env);
const word = (r: { status: ReturnType<typeof readStatus> }) => `${r.status?.mode} ${r.status?.result} ${r.status?.step ?? "-"}`;

// The files of the set-up, in a folder of their own (as root's folder of guest-setup.sh's step).
function setUpFiles() {
  const dir = join(T, "setup");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  for (const f of PROGRAM_FILES) put(join(dir, f), readFileSync(join(LOCAL, f), "utf8"), f.includes(".") && !f.endsWith(".sh") ? 0o644 : 0o755);
  return dir;
}
const SET_UP = ["--set-up", "--engine", "lima", "--release-index", INDEX_URL, "--port", "3100"];
const setUp = (args = SET_UP) => exec(join(T, "setup/choibot-local-update"), args);
// A guest with release `v` and the updater in place.
function guest(v = 1, rel: Rel = {}) {
  root(v, rel);
  const r = setUp();
  if (r.code !== 0) throw new Error(`set-up: ${r.out}${r.err}`);
}
const ask = (text = "") => { writeFileSync(R("run/choibot-update/ask"), text); chmodSync(R("run/choibot-update/ask"), 0o600); };
const systemctl = () => readFileSync(R("systemctl.log"), "utf8").split("\n").filter(Boolean);
const nodeCalls = () => (existsSync(R("node.log")) ? readFileSync(R("node.log"), "utf8").split("\n").filter(Boolean) : []);

beforeAll(() => {
  T = mkdtempSync(join(tmpdir(), "local-update-"));
  mkdirSync(join(T, "keys"));
  for (const k of ["release", "owner", "other", "new1", "new2"]) sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${k}@choibot`, "-f", join(T, "keys", k)]);
  stands();
});
afterAll(() => { if (T) rmSync(T, { recursive: true, force: true }); });
beforeEach(() => {
  setUpFiles();
  guest();
});

describe("choibot-local-update --set-up", () => {
  it("puts the program, the rules of guest-setup.sh, the settings and the units in place", () => {
    expect(readFileSync(R("usr/local/sbin/choibot-local-update"), "utf8")).toBe(readFileSync(join(LOCAL, "choibot-local-update"), "utf8"));
    expect(statSync(R("usr/local/sbin/choibot-local-update")).mode & 0o7777).toBe(0o755);
    // One parser for the install and the update: the text PY of guest-setup.sh, byte for byte.
    const py = /\nPY='\n([\s\S]*?\n)'\n/.exec(readFileSync(join(LOCAL, "guest-setup.sh"), "utf8"));
    expect(py?.[1]).toContain('cmd == "index"');
    expect(readFileSync(R("usr/local/lib/choibot-local/release-rules.py"), "utf8")).toBe(py?.[1]);
    expect(readFileSync(R("etc/choibot/local-update.conf"), "utf8")).toBe(`INDEX=${INDEX_URL}\nPORT=3100\nENGINE=lima\nDISK=\n`);
    // The files of deploy/local, with the number of the console's account in the place of the word CONSOLE_NUM.
    for (const u of UNITS) {
      expect(readFileSync(R("etc/systemd/system", u), "utf8")).toBe(readFileSync(join(LOCAL, u), "utf8").replaceAll("user@CONSOLE_NUM.service", MANAGER));
    }
    const boot = readFileSync(R("etc/systemd/system/choibot-local-update-boot.service"), "utf8");
    expect(boot).toContain(`Before=${MANAGER}\n`);
    expect(boot).toContain(`WantedBy=${MANAGER}\n`);
    expect(boot).not.toContain("user@CONSOLE_NUM");
    expect(statSync(UP()).mode & 0o7777).toBe(0o700);
    expect(systemctl()).toEqual([
      "daemon-reload",
      "enable choibot-local-update-boot.service choibot-local-update.path choibot-local-update-check.timer",
      "restart choibot-local-update.path choibot-local-update-check.timer",
    ]);
    // The first status: the console sees an updater, and the installed release.
    const s = readStatus();
    expect(s).toMatchObject({ v: 1, mode: "check", result: "none", installed: { version: 1, commit: commit(1) }, tried: null, available: null });
  });

  it("a second run changes nothing", () => {
    const before = snap();
    rmSync(R("systemctl.log"));
    const r = setUp();
    expect(r.code).toBe(0);
    expect(r.out).toContain("The updater is in place.");
    expect(snap()).toEqual(before);
    expect(systemctl()).not.toContain("daemon-reload");
  });

  it("refuses an index address that is not https, a wrong port, a wrong engine, a disk outside /mnt", () => {
    for (const args of [
      ["--set-up", "--engine", "lima", "--release-index", `http://${HOST}/local/${IDX}`, "--port", "3100"],
      ["--set-up", "--engine", "lima", "--release-index", `https://${HOST}/local/${IDX}?x=1`, "--port", "3100"],
      ["--set-up", "--engine", "lima", "--release-index", `https://${HOST}/local/$(id).json`, "--port", "3100"],
      ["--set-up", "--engine", "lima", "--release-index", INDEX_URL, "--port", "80"],
      ["--set-up", "--engine", "docker", "--release-index", INDEX_URL, "--port", "3100"],
      ["--set-up", "--engine", "lima", "--release-index", INDEX_URL, "--port", "3100", "--data-disk", "/home/choibot"],
      ["--set-up", "--engine", "wsl", "--release-index", INDEX_URL, "--port", "3100", "--data-disk", "/mnt/data"],
    ]) {
      const before = snap();
      const r = setUp(args);
      expect(r.code, args.join(" ")).toBe(1);
      expect(snap()).toEqual(before);
    }
    expect(setUp(["--set-up", "--address", "x"]).code).toBe(2);
  });

  it("refuses a set-up file that another account can change", () => {
    chmodSync(join(T, "setup/guest-setup.sh"), 0o775);
    const r = setUp();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/guest-setup\.sh can be changed by an account other than root/);
  });

  it("the service stands many quick asks: a burst limit well above what a person can press, and the path unit names it", () => {
    const unit = (u: string) => readFileSync(join(LOCAL, u), "utf8");
    expect(unit("choibot-local-update.service")).toMatch(/^StartLimitIntervalSec=10s$/m);
    expect(unit("choibot-local-update.service")).toMatch(/^StartLimitBurst=60$/m);
    expect(unit("choibot-local-update.path")).toMatch(/^Unit=choibot-local-update\.service$/m);
  });

  it("the units: the ask starts the update, the timer starts the check, the boot unit comes before the console's services", () => {
    const unit = (u: string) => readFileSync(join(LOCAL, u), "utf8");
    expect(unit("choibot-local-update.path")).toContain("PathExists=/run/choibot-update/ask\nUnit=choibot-local-update.service");
    expect(unit("choibot-local-update.service")).toContain("ExecStartPre=/usr/bin/rm -rf -- /run/choibot-update/ask\nExecStart=/usr/local/sbin/choibot-local-update --ask");
    expect(unit("choibot-local-update-check.service")).toContain("ExecStart=/usr/local/sbin/choibot-local-update --check");
    expect(unit("choibot-local-update-check.timer")).toMatch(/OnBootSec=3min\nOnUnitActiveSec=6h\n/);
    const boot = unit("choibot-local-update-boot.service");
    expect(boot).toContain("ExecStart=/usr/local/sbin/choibot-local-update --boot");
    // The word CONSOLE_NUM: the set-up writes the number of the console's account (the set-up test).
    expect(boot).toContain("Before=user@CONSOLE_NUM.service\n");
    // As the unit of the data disk: the console's user manager wants it, not multi-user.target.
    expect(boot).toContain("WantedBy=user@CONSOLE_NUM.service\n");
    expect(boot.match(/CONSOLE_NUM/g)).toHaveLength(3);
    expect(boot).not.toMatch(/WantedBy=.*multi-user\.target/);
  });
});

describe("a good release", () => {
  it("the made-up index is of the builder's form (release.mjs checkIndexV2)", () => {
    const { index } = publish(2);
    expect(() => checkIndexV2(index)).not.toThrow();
  });

  it("--check says that release 2 is there, and installs nothing", () => {
    publish(2, { index: { security: true, notes: ["A first line.", "A second line with a \" and a $(word)."] } });
    const before = snap();
    const r = up("--check");
    expect(r.code).toBe(0);
    expect(word(r)).toBe("check available -");
    expect(r.status).toMatchObject({
      installed: { version: 1, commit: commit(1) }, tried: null,
      available: { version: 2, commit: commit(2), security: true, notes: ["A first line.", "A second line with a \" and a $(word)."] },
    });
    expect(r.status?.checkedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(snap()).toEqual(before);
    expect(leftovers()).toEqual([]);
    // No archive in a check: the index and its signatures only.
    expect(r.fetched).toEqual([`=https =https 1048576 ${INDEX_URL}`, `=https =https 65536 ${INDEX_URL}.sigs`]);
    expect(systemctl().filter((l) => l.startsWith("--user"))).toEqual([]);
  });

  it("--ask installs release 2: updated, the root parts from root's copy, the data as it was", () => {
    const { index } = publish(2);
    const before = data();
    ask();
    const r = up("--ask");
    expect(r.code).toBe(0);
    expect(word(r)).toBe("ask updated -");
    expect(r.status).toMatchObject({ installed: { version: 2, commit: commit(2) }, tried: { version: 2, commit: commit(2) }, available: null });
    expect(existsSync(R("run/choibot-update/ask"))).toBe(false);
    // The release that runs, and root's record of it.
    expect(JSON.parse(readFileSync(R("opt/choibot/app/fake-version.json"), "utf8")).version).toBe(2);
    expect(readFileSync(R("var/lib/choibot-local/install-done"), "utf8")).toBe(`2 ${fileOf(2)}\n`);
    expect(readdirSync(R("var/lib/choibot-local/release")).sort()).toEqual([fileOf(2), IDX, `${IDX}.sigs`, "install.sh"].sort());
    expect(sha(R("var/lib/choibot-local/release", fileOf(2)))).toBe(index.sha256);
    expect(leftovers()).toEqual([]);
    expect(existsSync(R("console-running"))).toBe(true);
    // The console stopped before the folders changed places, and started after the root parts.
    const user = systemctl().filter((l) => l.startsWith("--user"));
    expect(user).toEqual(["--user stop choibot.service", "--user is-active --quiet choibot.service", "--user start choibot.service"]);
    // The root parts: strong-root.ts of root's copy, in the copy, with the PATH only, first the write list.
    const copy = UP("copy-2");
    const rootCalls = nodeCalls().filter((l) => l.includes("strong-root.ts"));
    expect(rootCalls).toEqual([
      `${copy} | PATH=/usr/sbin:/usr/bin:/sbin:/bin | ${copy}/app/bin/lib/strong-root.ts --user choibot --app ${R("opt/choibot/app")} --write-list`,
      `${copy} | PATH=/usr/sbin:/usr/bin:/sbin:/bin | ${copy}/app/bin/lib/strong-root.ts --user choibot --app ${R("opt/choibot/app")}`,
    ]);
    expect(readFileSync(R("etc/choibot-root-part"), "utf8")).toBe("root part of release 2\n");
    expect(readFileSync(R("opt/choibot/console.env"), "utf8")).toBe("CHOIBOT_PORT=3100\nROOT_KEY=2\n");
    // The downloads: https only, from the folder of the index, each with its cap (the archive: its size).
    expect(r.fetched).toEqual([
      `=https =https 1048576 ${INDEX_URL}`, `=https =https 65536 ${INDEX_URL}.sigs`,
      `=https =https ${index.size} https://${HOST}/local/${fileOf(2)}`,
    ]);
    expect(data()).toEqual(before);
    // The next check: release 2 is the newest one.
    expect(word(up("--check"))).toBe("check current -");
  });

  it("an installed release past its end still updates to a new valid release", () => {
    guest(1, { index: { builtAt: iso(Date.now() - 400 * DAY), expires: iso(Date.now() - 200 * DAY) } });
    publish(2);
    expect(word(up("--check"))).toBe("check available -");
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask updated -");
    expect(r.status?.installed?.version).toBe(2);
  });

  it("the new updater of the release takes the place of the old one", () => {
    publish(2, { change: (src) => writeFileSync(join(src, "app/deploy/local/choibot-local-update"), `${readFileSync(join(LOCAL, "choibot-local-update"), "utf8")}# release 2\n`) });
    ask();
    expect(word(up("--ask"))).toBe("ask updated -");
    expect(readFileSync(R("usr/local/sbin/choibot-local-update"), "utf8")).toMatch(/# release 2\n$/);
    expect(readFileSync(R("etc/choibot/local-update.conf"), "utf8")).toBe(`INDEX=${INDEX_URL}\nPORT=3100\nENGINE=lima\nDISK=\n`);
  });

  it("a GitHub address of the newest release: the signatures and the archive come from the folder of the index's own release", () => {
    const latest = `https://github.com/made-up/made-up/releases/latest/download/${IDX}`;
    expect(setUp(["--set-up", "--engine", "wsl", "--release-index", latest, "--port", "3100"]).code).toBe(0);
    const { web, index } = publish(2);
    const gh = join(T, "web/github.com/made-up/made-up/releases");
    mkdirSync(join(gh, "latest/download"), { recursive: true });
    mkdirSync(join(gh, "download/v2"), { recursive: true });
    cpSync(join(web, IDX), join(gh, "latest/download", IDX));
    for (const f of [`${IDX}.sigs`, fileOf(2)]) cpSync(join(web, f), join(gh, "download/v2", f));
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask updated -");
    expect(r.fetched).toEqual([
      `=https =https 1048576 ${latest}`,
      `=https =https 65536 https://github.com/made-up/made-up/releases/download/v2/${IDX}.sigs`,
      `=https =https ${index.size} https://github.com/made-up/made-up/releases/download/v2/${fileOf(2)}`,
    ]);
  });
});

describe("a release that is refused: its word, and nothing changed", () => {
  const flip = (b: Buffer) => { const c = Buffer.from(b); c[c.length - 9] ^= 1; return c; };
  const cases: Array<[string, Rel, string, string?]> = [
    ["a changed index (a wrong signature)", { indexAfterSign: (s) => s.replace('"security": false', '"security": true') }, "refused signature"],
    ["ONE signature", { signers: ["release"] }, "refused signature"],
    ["the same signer twice", { signers: ["release", "release"] }, "refused signature"],
    ["one key under two names", { signers: ["release", "release"], principals: ["release", "owner"] }, "refused signature"],
    ["a second signer that root's file does not know", { signers: ["release", "other"] }, "refused signature"],
    ["a signers name of another key", { signers: ["release", "other"], principals: ["release", "owner"] }, "refused signature"],
    ["no signatures file", { noSigs: true }, "unreachable download"],
    ["the other chip", { index: { arch: OTHER.arch, file: fileOf(2, OTHER.suffix) } }, "refused arch"],
    ["the name of the other chip's archive", { index: { file: fileOf(2, OTHER.suffix) } }, "refused arch"],
    ["a held release", { index: { hold: true } }, "refused hold", "current hold"],
    ["a withdrawn release", { index: { revoke: [2] } }, "refused hold", "current hold"],
    ["a new index past its own end", { index: { builtAt: iso(Date.now() - 40 * DAY), expires: iso(Date.now() - 1000) } }, "unreachable expired"],
    ["an index with no end", { index: { expires: null } }, "refused index"],
    ["an index of form 1", { index: { v: 1 } }, "refused index"],
    ["another system", { index: { os: "ubuntu-22.04" } }, "refused index"],
    ["another channel", { index: { channel: "stable" } }, "refused channel"],
    ["a rootRevoked list that is not in order", { index: { rootRevoked: [1, 1] } }, "refused index"],
    ["a rootFloor above the release", { index: { rootFloor: 3 } }, "refused index"],
    ["a commit that is not a commit", { index: { commit: "$(id)" } }, "refused index"],
  ];
  for (const [name, rel, askWord, checkWord] of cases) {
    it(name, () => {
      publish(2, rel);
      const before = snap();
      const c = up("--check");
      expect(`${c.status?.result} ${c.status?.step}`, c.log).toBe(checkWord ?? askWord);
      ask();
      const r = up("--ask");
      expect(r.code).toBe(0);
      expect(`${r.status?.mode} ${r.status?.result} ${r.status?.step}`, r.log).toBe(`ask ${askWord}`);
      expect(r.status?.installed).toMatchObject({ version: 1, commit: commit(1) });
      expect(snap()).toEqual(before);
      expect(leftovers()).toEqual([]);
      expect(existsSync(R("console-running"))).toBe(true);
      // Nothing of the release ran, and the console did not stop.
      expect(nodeCalls()).toEqual([]);
      expect(systemctl().filter((l) => l.startsWith("--user"))).toEqual([]);
      // No archive came for an index that is refused.
      expect(r.fetched.some((l) => l.endsWith(".tar.gz"))).toBe(false);
    });
  }

  // These are refused after the index passed: the archive, root's copy, the release's own check.
  const late: Array<[string, Rel, string, (() => void)?]> = [
    ["a wrong size in the index", { index: { size: 0 } }, "refused size"],
    ["an archive larger than the index says (the cap of the download)", { tarBytes: (b) => Buffer.concat([b, Buffer.from("more")]) }, "unreachable download"],
    ["a wrong SHA-256", { tarBytes: flip }, "refused hash"],
    ["an archive with a setuid file", { change: (src) => chmodSync(join(src, "app/install.sh"), 0o4755) }, "refused entries"],
    ["an archive with a folder that all can write", { change: (src) => chmodSync(join(src, "node/bin"), 0o777) }, "refused entries"],
    ["an archive with a link out of its folder", { change: (src) => symlinkSync("../../etc/choibot", join(src, "gh/out")) }, "refused entries"],
    ["an archive with a link that goes up after a name, in a part that root unpacks", { change: (src) => symlinkSync("bin/../bin", join(src, "node/up")) }, "refused entries"],
    ["a rootCopy of another tree", { index: { rootCopy: "0".repeat(64) } }, "refused copy"],
    ["a release that its own check refuses", { change: (src) => put(join(src, "app/fake-not-installable"), "x\n") }, "refused build"],
    ["a release with another Node than the index says", { index: { node: "20.0.0" } }, "refused build"],
    ["an install that is not a release install", {}, "refused layout", () => rmSync(R("opt/choibot/console.env"))],
  ];
  for (const [name, rel, askWord, prepare] of late) {
    it(name, () => {
      const made = publish(2, rel);
      // The size of the index is the real one plus 1 (a size that the archive has not).
      if (rel.index?.size === 0) {
        publish(2, { ...rel, index: { size: statSync(join(made.web, fileOf(2))).size + 1 } });
      }
      prepare?.();
      const before = snap();
      ask();
      const r = up("--ask");
      expect(r.code).toBe(0);
      expect(`${r.status?.mode} ${r.status?.result} ${r.status?.step}`, r.log).toBe(`ask ${askWord}`);
      expect(r.status?.installed).toMatchObject({ version: 1 });
      expect(snap()).toEqual(before);
      expect(leftovers()).toEqual([]);
      expect(existsSync(R("console-running"))).toBe(true);
      expect(systemctl().filter((l) => l.startsWith("--user"))).toEqual([]);
      expect(nodeCalls().filter((l) => l.includes("strong-root.ts"))).toEqual([]);
    });
  }
});

describe("no step back", () => {
  it("an older release is refused, also with good signatures", () => {
    guest(2);
    publish(1);
    const before = snap();
    expect(word(up("--check"))).toBe("check refused version");
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask refused version");
    expect(r.status?.installed?.version).toBe(2);
    expect(snap()).toEqual(before);
  });

  it("the installed release again is current, and nothing is installed", () => {
    publish(1);
    const before = snap();
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask current -");
    expect(r.status).toMatchObject({ tried: null, available: null });
    expect(snap()).toEqual(before);
    expect(systemctl().filter((l) => l.startsWith("--user"))).toEqual([]);
  });

  it("the number of the installed release with another commit is refused", () => {
    publish(1, { index: { commit: commit(7), file: `choibot-1-${commit(7).slice(0, 12)}-linux-${SUFFIX}.tar.gz` } });
    ask();
    expect(word(up("--ask"))).toBe("ask refused version");
  });

  it("a release older than one that this guest saw is refused (replay)", () => {
    publish(3);
    expect(word(up("--check"))).toBe("check available -");
    publish(2);
    const before = snap();
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask refused replay");
    expect(snap()).toEqual(before);
    // Release 3 still installs.
    publish(3);
    ask();
    expect(word(up("--ask"))).toBe("ask updated -");
  });

  it("rootFloor and rootRevoked of an index seen before hold", () => {
    publish(2);
    for (const memory of [{ seen: 1, floor: 3, revoked: [] }, { seen: 1, floor: 0, revoked: [2] }]) {
      put(UP("release-memory.json"), `${JSON.stringify(memory)}\n`, 0o600);
      const before = snap();
      ask();
      expect(word(up("--ask"))).toBe("ask refused root-parts");
      expect(snap()).toEqual(before);
    }
    // The floor and the list of each checked index are kept.
    rmSync(UP("release-memory.json"));
    publish(4, { index: { rootFloor: 3, rootRevoked: [1, 2] } });
    expect(word(up("--check"))).toBe("check available -");
    expect(JSON.parse(readFileSync(UP("release-memory.json"), "utf8"))).toEqual({ seen: 4, floor: 3, revoked: [1, 2] });
  });
});

describe("the ask file is hostile text of the console's account", () => {
  const hostile = "--release-index https://evil.example.test/i.json\nINDEX=https://evil.example.test/i.json\n$(touch /tmp/local-update-hostile)\n`id`\n; rm -rf /\n";
  it("a text, a link to a file of root, a folder, a link to a folder: removed, never read, never followed", () => {
    const makers: Array<[string, () => void]> = [
      ["a text", () => ask(hostile)],
      ["a link to root's signers file", () => symlinkSync(R("etc/choibot/release-signers"), R("run/choibot-update/ask"))],
      ["a link to root's settings", () => symlinkSync(R("etc/choibot/local-update.conf"), R("run/choibot-update/ask"))],
      ["a folder with files", () => { mkdirSync(R("run/choibot-update/ask")); writeFileSync(R("run/choibot-update/ask/local-update.conf"), hostile); symlinkSync(R("home/choibot"), R("run/choibot-update/ask/home")); }],
      ["a link to the data", () => symlinkSync(R("home/choibot"), R("run/choibot-update/ask"))],
    ];
    publish(1); // nothing to install: each run ends with "current"
    for (const [name, make] of makers) {
      const before = snap();
      make();
      const r = up("--ask");
      expect(r.code, name).toBe(0);
      expect(word(r), name).toBe("ask current -");
      expect(existsSync(R("run/choibot-update/ask")), name).toBe(false);
      expect(() => lstatSync(R("run/choibot-update/ask")), name).toThrow();
      expect(snap(), name).toEqual(before);
      // The one address of a run: root's settings file.
      expect(r.fetched.every((l) => l.includes(` https://${HOST}/local/`)), name).toBe(true);
      rmSync(UP("asks"), { force: true });
    }
    expect(existsSync("/tmp/local-update-hostile")).toBe(false);
  });

  it("a hostile ask before a real update changes nothing of the update", () => {
    publish(2);
    ask(hostile);
    const r = up("--ask", { INDEX: "https://evil.example.test/i.json", INDEX_URL: "https://evil.example.test/i.json", CONF: "/tmp/x", BASE: "/tmp/y" });
    expect(word(r)).toBe("ask updated -");
    expect(r.fetched.every((l) => l.includes(` https://${HOST}/local/`))).toBe(true);
  });

  it("the settings file must be root's, in its strict form", () => {
    publish(2);
    const conf = R("etc/choibot/local-update.conf");
    const good = readFileSync(conf, "utf8");
    for (const [text, mode] of [
      [good, 0o664], [good, 0o646],
      [`${good}INDEX=https://evil.example.test/i.json\n`, 0o644],
      [good.replace("https://", "http://"), 0o644],
      [`${good}PATH=/tmp\n`, 0o644],
      [good.replace("PORT=3100", "PORT=3100; id"), 0o644],
      ["", 0o644],
    ] as Array<[string, number]>) {
      put(conf, text, mode);
      ask();
      const r = up("--ask");
      expect(r.code, `${mode.toString(8)} ${text}`).toBe(1);
      expect(r.err).toContain("is not the settings file of the updater");
      expect(r.fetched).toEqual([]);
      // The ask went away all the same: the path unit does not start the run again and again.
      expect(existsSync(R("run/choibot-update/ask"))).toBe(false);
    }
  });

  it("more than 4 asks in one hour are refused", () => {
    publish(1);
    for (let i = 0; i < 4; i++) { ask(); expect(word(up("--ask"))).toBe("ask current -"); }
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask refused limit");
    expect(r.fetched).toEqual([]);
  });
});

describe("a failed update leaves the old release running, and says why", () => {
  const failed = (name: string, rel: Rel, marker: string | null, want: string) => it(name, () => {
    publish(2, rel);
    const before = snap();
    if (marker) writeFileSync(R(marker), "");
    ask();
    const r = up("--ask");
    expect(r.code).toBe(0);
    expect(word(r), r.log).toBe(want);
    expect(r.status).toMatchObject({ installed: { version: 1, commit: commit(1) }, tried: { version: 2, commit: commit(2) } });
    expect(snap()).toEqual(before);
    expect(leftovers()).toEqual([]);
    expect(existsSync(R("console-running"))).toBe(true);
    // The release has a mark: a check does not offer it again, an ask is refused.
    expect(word(up("--check"))).toBe("check current bad");
    ask();
    expect(word(up("--ask"))).toBe("ask refused bad");
    expect(snap()).toEqual(before);
  });
  failed("the root parts stop after some of their writes", {}, "fail-root", "ask failed-back root");
  failed("the new release does not answer as itself", { badHealth: true }, null, "ask failed-back health");
  failed("a write list with a path that is not plain", { change: (src) => put(join(src, "node/fake-writes.json"), JSON.stringify({ v: 1, writes: [{ path: "/etc/../etc/x", kind: "whole", as: "root" }] })) }, null, "ask failed-back root-check");
  failed("a write list with a kind that the updater does not know", { change: (src) => put(join(src, "node/fake-writes.json"), JSON.stringify({ v: 1, writes: [{ path: "/etc/x", kind: "magic", as: "root" }] })) }, null, "ask failed-back root-check");

  it("the console does not start again: failed-stuck, and the next run repairs", () => {
    publish(2);
    const before = snap();
    writeFileSync(R("fail-start"), "");
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask failed-stuck start");
    expect(existsSync(UP("journal"))).toBe(true);
    rmSync(R("fail-start"));
    const c = up("--check");
    expect(word(c)).toBe("repair repaired start");
    expect(snap()).toEqual(before);
    expect(leftovers()).toEqual([]);
    expect(existsSync(R("console-running"))).toBe(true);
  });
});

describe("a run that was cut (power off)", () => {
  for (const point of ["prepare", "swap-begin", "swap", "root-begin", "root"]) {
    it(`cut at "${point}": the start of the guest goes back, and the next ask installs`, () => {
      publish(2);
      const before = snap();
      ask();
      const cut = up("--ask", { CHOIBOT_TEST_CUT: point });
      expect(cut.signal).toBe("SIGKILL");
      expect(cut.status?.result).toBe("running");
      expect(existsSync(UP("journal"))).toBe(true);
      // The start of the guest: before the console's services (the console does not run).
      rmSync(R("console-running"), { force: true });
      const boot = up("--boot");
      expect(boot.code).toBe(0);
      expect(snap()).toEqual(before);
      expect(leftovers()).toEqual([]);
      writeFileSync(R("console-running"), "");
      // The next run says what the repair did (the mode "repair" ends the person's wait).
      expect(word(up("--check"))).toBe("repair repaired " + (point === "prepare" ? "stage" : point.startsWith("swap") ? "swap" : "root"));
      expect(word(up("--check"))).toBe("check available -");
      ask();
      const r = up("--ask");
      expect(word(r)).toBe("ask updated -");
      expect(r.status?.installed?.version).toBe(2);
    });
  }

  it('cut at "record" (the new release passed its check): the record ends, the release stays', () => {
    publish(2);
    const before = data();
    ask();
    expect(up("--ask", { CHOIBOT_TEST_CUT: "record" }).signal).toBe("SIGKILL");
    expect(up("--boot").code).toBe(0);
    expect(readFileSync(R("var/lib/choibot-local/install-done"), "utf8")).toBe(`2 ${fileOf(2)}\n`);
    expect(leftovers()).toEqual([]);
    const c = up("--check");
    expect(word(c)).toBe("repair updated -");
    expect(c.status?.installed).toMatchObject({ version: 2, commit: commit(2) });
    expect(word(up("--check"))).toBe("check current -");
    expect(data()).toEqual(before);
  });

  it("with no start of the guest between: the next ask goes back, starts the console, and says repaired", () => {
    publish(2);
    const before = snap();
    ask();
    expect(up("--ask", { CHOIBOT_TEST_CUT: "root" }).signal).toBe("SIGKILL");
    expect(existsSync(R("console-running"))).toBe(false);
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("repair repaired root");
    expect(snap()).toEqual(before);
    expect(leftovers()).toEqual([]);
    expect(existsSync(R("console-running"))).toBe(true);
  });

  it("the start of the guest with no cut run changes nothing", () => {
    const before = snap();
    expect(up("--boot").code).toBe(0);
    expect(snap()).toEqual(before);
    expect(existsSync(UP("note"))).toBe(false);
  });
});

describe("a run that systemd stopped (--after, the ExecStopPost of the unit)", () => {
  const STATUS = () => R("var/lib/choibot-update/status.json");

  it("the unit of an ask has time limits, and runs --after at its end", () => {
    const unit = readFileSync(join(LOCAL, "choibot-local-update.service"), "utf8");
    expect(unit).toMatch(/^ExecStopPost=\/usr\/local\/sbin\/choibot-local-update --after$/m);
    expect(unit).toMatch(/^TimeoutStartSec=14400$/m);
    expect(unit).toMatch(/^TimeoutStopSec=1800$/m);
  });

  it("each download has a time limit, and no child has the updater's lock", () => {
    publish(2);
    ask();
    const r = up("--ask");
    expect(word(r)).toBe("ask updated -");
    expect(r.times).toEqual([`60 30 1024 60 ${IDX}`, `60 30 1024 60 ${IDX}.sigs`, `3600 1800 1024 60 ${fileOf(2)}`]);
    expect(existsSync(R("fd9.log"))).toBe(false);
  });

  for (const [point, want] of [["prepare", "repair repaired stage"], ["stop", "repair repaired stage"], ["swap", "repair repaired swap"], ["root", "repair repaired root"]] as const) {
    it(`stopped at "${point}": --after goes back, starts the console, and says it`, () => {
      publish(2);
      const before = snap();
      ask();
      expect(up("--ask", { CHOIBOT_TEST_CUT: point }).signal).toBe("SIGKILL");
      const a = up("--after");
      expect(a.code).toBe(0);
      expect(word(a), a.log).toBe(want);
      expect(a.fetched).toEqual([]);
      expect(snap()).toEqual(before);
      expect(leftovers()).toEqual([]);
      expect(existsSync(R("console-running"))).toBe(true);
      // The release has no mark: the next ask installs it.
      ask();
      expect(word(up("--ask"))).toBe("ask updated -");
    });
  }

  it('stopped at "record": --after ends the record', () => {
    publish(2);
    const before = data();
    ask();
    expect(up("--ask", { CHOIBOT_TEST_CUT: "record" }).signal).toBe("SIGKILL");
    const a = up("--after");
    expect(word(a), a.log).toBe("repair updated -");
    expect(a.status?.installed).toMatchObject({ version: 2, commit: commit(2) });
    expect(leftovers()).toEqual([]);
    expect(data()).toEqual(before);
  });

  it("stopped in a download (no journal yet): --after says it, and the work files go", () => {
    publish(2);
    const before = snap();
    const st = JSON.parse(readFileSync(STATUS(), "utf8"));
    writeFileSync(STATUS(), JSON.stringify({ ...st, mode: "ask", result: "running", step: "download" }));
    chmodSync(STATUS(), 0o644);
    mkdirSync(UP("work"));
    writeFileSync(UP("work/part"), "a part of a download");
    const a = up("--after");
    expect(a.code).toBe(0);
    expect(word(a), a.log).toBe("repair repaired stage");
    expect(existsSync(UP("work"))).toBe(false);
    expect(snap()).toEqual(before);
    expect(leftovers()).toEqual([]);
    expect(existsSync(R("console-running"))).toBe(true);
  });

  it("a run that ended keeps its word: --after changes nothing", () => {
    publish(2);
    ask();
    expect(word(up("--ask"))).toBe("ask updated -");
    const st = readFileSync(STATUS(), "utf8");
    const a = up("--after");
    expect(a.code).toBe(0);
    expect(readFileSync(STATUS(), "utf8")).toBe(st);
    expect(a.fetched).toEqual([]);
  });

  it("a failed-stuck run keeps its word and its journal", () => {
    publish(2);
    writeFileSync(R("fail-start"), "");
    ask();
    expect(word(up("--ask"))).toBe("ask failed-stuck start");
    const a = up("--after");
    expect(word(a)).toBe("ask failed-stuck start");
    expect(existsSync(UP("journal"))).toBe(true);
  });
});

describe("the trust block (a new signers file in a signed index)", () => {
  const signers = () => readFileSync(R("etc/choibot/release-signers"), "utf8");
  const block = (seq: number, min: number, names: string[], textSeq = seq, textMin = min) => ({ seq, minSignatures: min, signers: signersText(textSeq, textMin, names) });

  it("a higher seq, signed by its own signers as its number asks, takes the place of root's file", () => {
    const trust = block(2, 2, ["release", "new1"]);
    const { index } = publish(2, { index: { trust }, signers: ["release", "owner", "new1"] });
    expect(() => checkIndexV2(index)).not.toThrow();
    expect(word(up("--check"))).toBe("check available -");
    expect(signers()).toBe(trust.signers);
    expect(statSync(R("etc/choibot/release-signers")).mode & 0o7777).toBe(0o644);
    // From now on the new signers decide: the old pair is not enough.
    publish(3, { signers: ["release", "owner"] });
    expect(word(up("--check"))).toBe("check refused signature");
    publish(3, { signers: ["release", "new1"] });
    ask();
    expect(word(up("--ask"))).toBe("ask updated -");
  });

  const refusedCases: Array<[string, () => Rel]> = [
    ["fewer signatures needed than root's file asks", () => ({ index: { trust: block(2, 1, ["release", "new1"]) }, signers: ["release", "owner", "new1"] })],
    ["too few signatures of its own signers", () => ({ index: { trust: block(2, 2, ["new1", "new2"]) }, signers: ["release", "owner", "new1"] })],
    ["its own signers count once each", () => ({ index: { trust: block(2, 2, ["new1", "new2"]) }, signers: ["release", "owner", "new1", "new1"] })],
    ["a seq in the block and another seq in its text", () => ({ index: { trust: block(2, 2, ["release", "new1"], 5) }, signers: ["release", "owner", "new1"] })],
    ["the seq of root's file with another text", () => ({ index: { trust: block(1, 2, ["release", "new1"]) }, signers: ["release", "owner", "new1"] })],
    ["a text that is not a signers file", () => ({ index: { trust: { seq: 2, minSignatures: 2, signers: "# seq=2\n# min-signatures=2\nnot a key line\n" } } })],
    ["a block with one more field", () => ({ index: { trust: { ...block(2, 2, ["release", "new1"]), path: "/etc/passwd" } }, signers: ["release", "owner", "new1"] })],
  ];
  for (const [name, rel] of refusedCases) {
    it(`refused: ${name}`, () => {
      publish(2, rel());
      const before = snap();
      const c = up("--check");
      expect(`${c.status?.result} ${c.status?.step}`, c.log).toMatch(/^refused (trust|index)$/);
      ask();
      const r = up("--ask");
      expect(`${r.status?.result} ${r.status?.step}`).toBe(`${c.status?.result} ${c.status?.step}`);
      expect(snap()).toEqual(before);
      expect(r.fetched.some((l) => l.endsWith(".tar.gz"))).toBe(false);
    });
  }

  it("never fewer signatures: root's file asks for 3, the block for 2", () => {
    put(R("etc/choibot/release-signers"), signersText(1, 3, ["release", "owner", "other"]));
    publish(2, { index: { trust: block(2, 2, ["release", "new1"]) }, signers: ["release", "owner", "other", "new1"] });
    const before = signers();
    expect(word(up("--check"))).toBe("check refused trust");
    expect(signers()).toBe(before);
  });

  it("a lower seq is never used; the release itself is good", () => {
    put(R("etc/choibot/release-signers"), signersText(3, 2, ["release", "owner"]));
    publish(2, { index: { trust: block(2, 2, ["release", "new1"]) }, signers: ["release", "owner", "new1"] });
    const before = signers();
    const r = up("--check");
    expect(word(r)).toBe("check available -");
    expect(signers()).toBe(before);
    expect(r.log).toMatch(/trust: the block has the seq 2, below the seq 3/);
  });

  it("the same seq with the same text changes nothing", () => {
    publish(2, { index: { trust: block(1, 2, ["release", "owner"]) } });
    const before = signers();
    expect(word(up("--check"))).toBe("check available -");
    expect(signers()).toBe(before);
  });

  it("a block of a held index or of an ended index is not used", () => {
    const before = signers();
    publish(2, { index: { hold: true, trust: block(2, 2, ["release", "new1"]) }, signers: ["release", "owner", "new1"] });
    expect(word(up("--check"))).toBe("check current hold");
    publish(2, { index: { builtAt: iso(Date.now() - 40 * DAY), expires: iso(Date.now() - 1000), trust: block(2, 2, ["release", "new1"]) }, signers: ["release", "owner", "new1"] });
    expect(word(up("--check"))).toBe("check unreachable expired");
    expect(signers()).toBe(before);
  });

  it("a block that only its own signers signed is not used: root's file decides first", () => {
    publish(2, { index: { trust: block(2, 2, ["new1", "new2"]) }, signers: ["new1", "new2"] });
    const before = signers();
    expect(word(up("--check"))).toBe("check refused signature");
    expect(signers()).toBe(before);
  });
});

describe("root's files only", () => {
  it("a signers file that asks for one signature is never enough", () => {
    put(R("etc/choibot/release-signers"), signersText(1, 1, ["release", "owner"]));
    publish(2);
    expect(word(up("--check"))).toBe("check refused signature");
  });

  it("no run with a signers file, rules or a record that another account can change", () => {
    publish(2);
    for (const f of ["etc/choibot/release-signers", "usr/local/lib/choibot-local/release-rules.py"]) {
      chmodSync(R(f), 0o666);
      ask();
      const r = up("--ask");
      expect(r.code, f).toBe(1);
      expect(r.fetched).toEqual([]);
      chmodSync(R(f), 0o644);
    }
    chmodSync(R("var/lib/choibot-local/install-done"), 0o666);
    ask();
    expect(word(up("--ask"))).toBe("ask refused record");
  });

  it("the program refuses a run of an account that is not root (with no test root)", () => {
    const r = spawnSync("bash", [join(LOCAL, "choibot-local-update"), "--check"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    if (process.getuid?.() === 0) return;
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("runs as root in the guest");
  });

  it("the work files are in root's folder, not in /tmp", () => {
    const text = readFileSync(join(LOCAL, "choibot-local-update"), "utf8");
    expect(text).not.toMatch(/mktemp|\/tmp\b|TMPDIR/);
  });
});
