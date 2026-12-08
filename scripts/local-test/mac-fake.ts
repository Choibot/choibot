// A made-up Mac for the tests of the Mac host tool (deploy/local/mac): stand-ins for the programs
// of macOS (osascript, sysctl, sw_vers, caffeinate, open, launchctl, defaults, lsof, ps, sips,
// iconutil, codesign), a made-up engine (limactl) with a made-up guest folder, a stand-in curl with a web
// folder, and a made-up release signed with test keys. Each stand-in writes its command line to
// one log.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../..", import.meta.url));
export const LOCAL = join(REPO, "deploy/local");
export const MAC = join(LOCAL, "mac");
export const GH = "github.com/Choibot/choibot/releases";
export const INDEX_URL = `https://${GH}/latest/download/index-v2.json`;
export const REL_URL = `https://${GH}/download/v941`;
export const FILE = "choibot-941-d82d22f8eafd-linux-x64.tar.gz";
export const ENGINE_URL = "https://engine.example.test/lima-2.3.0-Darwin-x86_64.tar.gz";
export const IMAGE_URL = "https://images.example.test/noble/ubuntu-24.04-server-cloudimg-amd64.img";

export const sha = (p: string | Buffer) => createHash("sha256").update(typeof p === "string" ? readFileSync(p) : p).digest("hex");

export function sh(cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, input: opts.input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

const script = (p: string, lines: string[]) => {
  const text = lines.join("\n");
  writeFileSync(p, `${text.startsWith("#!") ? "" : "#!/bin/bash\n"}${text}\n`);
  chmodSync(p, 0o755);
};

// The stand-ins. FAKE_LOG gets one line per command; the engine's environment goes to FAKE_ENV_LOG.
function fakeBin(bin: string) {
  mkdirSync(bin, { recursive: true });
  const log = 'printf "%s\\n" "$*" >>"$FAKE_LOG"';
  script(join(bin, "uname"), ['[ "$1" = -s ] && { echo Darwin; exit 0; }', 'exec /usr/bin/uname "$@"']);
  script(join(bin, "sw_vers"), ['echo "${FAKE_MACOS:-15.1}"']);
  script(join(bin, "sysctl"), [
    'case "$*" in',
    '  "-n hw.optional.arm64") [ -n "${FAKE_ARM64:-}" ] || exit 1; echo "$FAKE_ARM64" ;;',
    '  "-n hw.ncpu") echo "${FAKE_NCPU:-8}" ;;',
    '  "-n hw.memsize") echo "${FAKE_MEM:-17179869184}" ;;',
    '  *) exit 1 ;;',
    'esac',
  ]);
  script(join(bin, "df"), ['echo "Filesystem 1024-blocks Used Available Capacity Mounted"', 'echo "/dev/disk3s5 500000000 100000000 ${FAKE_FREE_KB:-52428800} 20% /System/Volumes/Data"']);
  // The JavaScript of osascript, run by node.
  writeFileSync(join(bin, "osascript.js"), [
    "const a = process.argv.slice(2);",
    'if (a[0] !== "-l" || a[1] !== "JavaScript" || a[2] !== "-e") { process.stderr.write("made-up osascript: only -l JavaScript -e\\n"); process.exit(1); }',
    'const run = new Function(`${a[3]}\\nreturn run;`)();',
    'process.stdout.write(`${run(a.slice(4))}\\n`);',
  ].join("\n"));
  script(join(bin, "osascript"), [`[ "$1" = -l ] || { ${log.replace("$*", "osascript $*")}; exit 0; }`, `exec "${process.execPath}" "${join(bin, "osascript.js")}" "$@"`]);
  // caffeinate: a process of that name, for at most 20 s. It runs in the background: its lines go
  // to a log of its own ($FAKE_DIR/caffeinate.log), never emptied.
  script(join(bin, "caffeinate"), [
    'printf "caffeinate %s (%s)\\n" "$*" "$$" >>"$FAKE_DIR/caffeinate.log"',
    `trap 'printf "ended %s\\n" "$$" >>"$FAKE_DIR/caffeinate.log"; exit 0' TERM`,
    "end=$((SECONDS + 20))",
    'while [ "$SECONDS" -lt "$end" ]; do /bin/sleep 0.2; done',
  ]);
  for (const p of ["launchctl", "defaults"]) script(join(bin, p), [log.replace("$*", `${p} $*`)]);
  // open: `open -a <app>` ends with FAKE_OPEN_APP_RC (0 when it is not set): an app that does not open.
  script(join(bin, "open"), [log.replace("$*", "open $*"), '[ "$1" != -a ] || exit "${FAKE_OPEN_APP_RC:-0}"']);
  script(join(bin, "sleep"), ["exit 0"]);
  script(join(bin, "lsof"), ['[ -f "$FAKE_DIR/lsof" ] || exit 1', 'cat "$FAKE_DIR/lsof"']);
  // ps -U (the programs of a user): the lines of $FAKE_DIR/ps ("<pid> <program>", as
  // `ps -o pid= -o comm=` of a Mac prints them), no line when it is not there; its command line
  // goes to $FAKE_DIR/ps.log. Any other ps (ps -p of the caffeinate check) is the real one.
  script(join(bin, "ps"), [
    '[ "${1:-}" = -U ] || exec /usr/bin/ps "$@"',
    'printf "ps %s\\n" "$*" >>"$FAKE_DIR/ps.log"',
    '[ ! -f "$FAKE_DIR/ps" ] || cat "$FAKE_DIR/ps"',
  ]);
  script(join(bin, "sips"), [log.replace("$*", "sips $*"), 'cp "$4" "$6"']);
  script(join(bin, "iconutil"), [log.replace("$*", "iconutil $*"), 'printf "made-up icns\\n" >"$5"']);
  // codesign: the exit code comes from FAKE_CODESIGN_RC (0 when it is not set).
  script(join(bin, "codesign"), [log.replace("$*", "codesign $*"), 'exit "${FAKE_CODESIGN_RC:-0}"']);
  // curl: https from the web folder; the console's first-run route answers from $FAKE_DIR/first
  // (one line per call, the last line stays); a connect to a loopback port works only for a line
  // "<host>:<port>" of $FAKE_DIR/listen (else code 7: nothing listens).
  script(join(bin, "curl"), [
    "out= url=",
    "while [ $# -gt 0 ]; do",
    "  case $1 in",
    "    -o) out=$2; shift 2 ;;",
    "    --proto|--proto-redir|--max-filesize|--retry|--connect-timeout|--max-time|--speed-limit|--speed-time|-w) shift 2 ;;",
    "    -*) shift ;;",
    "    *) url=$1; shift ;;",
    "  esac",
    "done",
    'printf "%s\\n" "$url" >>"$FAKE_DIR/web.log"',
    "case $url in",
    "  http://127.0.0.1:*/api/chief/pair/first)",
    '    [ -s "$FAKE_DIR/first" ] || exit 7',
    '    line=$(head -n 1 "$FAKE_DIR/first")',
    '    [ "$(wc -l <"$FAKE_DIR/first")" -le 1 ] || sed -i 1d "$FAKE_DIR/first"',
    '    [ "$line" != none ] || exit 7',
    // "v6": no answer, and from now on a program listens on [::1] of the port.
    '    if [ "$line" = v6 ]; then p=${url#http://127.0.0.1:}; printf "[::1]:%s\\n" "${p%%/*}" >>"$FAKE_DIR/listen"; exit 7; fi',
    '    printf "%s" "$line"; exit 0 ;;',
    "  http://*)",
    '    hp=${url#http://}; hp=${hp%%/*}',
    '    grep -qxF "$hp" "$FAKE_DIR/listen" 2>/dev/null || exit 7',
    "    exit 0 ;;",
    "  https://*) ;;",
    "  *) exit 1 ;;",
    "esac",
    'f=$FAKE_DIR/web/${url#https://}',
    '[ -f "$f" ] || exit 22',
    'if [ -n "$out" ]; then cp "$f" "$out"; else cat "$f"; fi',
  ]);
}

// The made-up engine: the Linux system is a folder ($LIMA_HOME/choibot) with its state in .status;
// the guest is $FAKE_DIR/guest. A command in the guest runs here with each absolute path in the
// guest folder (and with no -o root -g root: the test runs as a plain user). guest-setup.sh gives
// the exit codes of $FAKE_DIR/setup-rcs, one line per run (0 when the file is empty).
export const FAKE_LIMACTL = [
  "#!/bin/bash",
  'printf "LIMA_HOME=%s LIMA_INSTANCE=%s LIMA_SHELL=%s\\n" "$LIMA_HOME" "${LIMA_INSTANCE-(none)}" "${LIMA_SHELL-(none)}" >>"$FAKE_DIR/env.log"',
  'I=$LIMA_HOME/choibot G=$FAKE_DIR/guest',
  '[ "$1" = list ] || printf "limactl %s\\n" "$*" >>"$FAKE_LOG"',
  'map() { case $1 in /*) printf "%s" "$G$1" ;; *) printf "%s" "$1" ;; esac; }',
  "case $1 in",
  '  list) [ -f "$I/.status" ] && echo "choibot $(cat "$I/.status")"; exit 0 ;;',
  '  validate) [ ! -f "$FAKE_DIR/validate-fails" ] ;;',
  '  create) mkdir -p "$I" && cp "${!#}" "$I/lima.yaml" && echo Stopped >"$I/.status" ;;',
  '  start) [ ! -f "$FAKE_DIR/start-fails" ] || exit 1; echo Running >"$I/.status"; echo 4242 >"$I/ha.pid" ;;',
  '  stop) echo Stopped >"$I/.status"; rm -f "$I/ha.pid" ;;',
  '  delete) rm -rf "$I" ;;',
  '  disk) [ "$2" = create ] && mkdir -p "$LIMA_HOME/_disks/$3" && echo data >"$LIMA_HOME/_disks/$3/datadisk" ;;',
  "  shell)",
  "    shift 3; shift",
  '    [ "$1" = sudo ] && shift',
  "    case $1 in",
  "      sh)",
  '        s=${3//-o root -g root /}; shift 4; a=(); for x in "$@"; do a+=("$(map "$x")"); done',
  '        exec sh -c "$s" sh "${a[@]}" ;;',
  '      test|chmod) c=$1; shift; a=(); for x in "$@"; do a+=("$(map "$x")"); done; exec "$c" "${a[@]}" ;;',
  "      */guest-setup.sh)",
  '        printf "%s\\n" "$*" >>"$FAKE_DIR/setup-runs"',
  '        rc=$(head -n 1 "$FAKE_DIR/setup-rcs" 2>/dev/null); sed -i 1d "$FAKE_DIR/setup-rcs" 2>/dev/null',
  '        echo "[1/17] Checks before the set-up"',
  '        echo "        | From your laptop, now."',
  '        case ${rc:-0} in',
  '          0) mkdir -p "$G/var/lib/choibot-local" && echo "941 $FILE" >"$G/var/lib/choibot-local/install-done"; echo "  ChoiBot is set up." ;;',
  '          1) echo "✖ The data disk is not mounted at /mnt/lima-choibot-data." >&2 ;;',
  '          2) echo "✖ Unknown option: --made-up" >&2 ;;',
  '          3) echo "! Start the guest again, then run this again." ;;',
  '          4) echo "! The set-up is done, but the first start was refused: the claim is too old" ;;',
  "        esac",
  '        [ ! -f "$FAKE_DIR/setup-extra" ] || cat "$FAKE_DIR/setup-extra"',
  "        exit ${rc:-0} ;;",
  '      tail|journalctl) cat "$FAKE_DIR/guest-log" 2>/dev/null; exit 0 ;;',
  '      runuser) shift; while [ "$1" != /opt/choibot/bin/choibot ]; do shift; done; shift; echo "console: $*" ;;',
  "      *) exit 0 ;;",
  "    esac ;;",
  "esac",
].join("\n");

export type Mac = {
  T: string; home: string; cb: string; bin: string; fake: string; guest: string; web: string; keys: string;
  env: Record<string, string>;
};

// A new made-up Mac with an empty home folder. The release keys are made one time per Mac.
export function newMac(): Mac {
  const T = mkdtempSync(join(tmpdir(), "mac-tool-"));
  const m: Mac = {
    T, home: join(T, "home"), cb: join(T, "home/.choibot"), bin: join(T, "fakebin"), fake: join(T, "fake"),
    guest: join(T, "fake/guest"), web: join(T, "fake/web"), keys: join(T, "keys"), env: {},
  };
  for (const d of [m.home, m.fake, m.guest, m.web, m.keys]) mkdirSync(d, { recursive: true });
  fakeBin(m.bin);
  for (const k of ["release", "owner", "other"]) sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${k}@choibot`, "-f", join(m.keys, k)]);
  m.env = {
    PATH: `${m.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: m.home, LANG: "C.UTF-8", TMPDIR: join(T, "tmp"),
    FAKE_DIR: m.fake, FAKE_LOG: join(m.fake, "log"),
  };
  mkdirSync(join(T, "tmp"));
  return m;
}

export const testSigners = (m: Mac) => [
  "# seq=1", "# min-signatures=2",
  ...["release", "owner"].map((k) => `${k}@choibot namespaces="choibot-release" ${readFileSync(join(m.keys, `${k}.pub`), "utf8").trim().split(" ").slice(0, 2).join(" ")}`),
  "",
].join("\n");

// deploy/local of the repository, as the archive of a release holds it, with the engine and the
// image of the made-up web folder in its engine.lock, and a mark in guest-setup.sh.
export function localTree(m: Mac, dir: string, mark: string) {
  rmSync(dir, { recursive: true, force: true });
  cpSync(LOCAL, dir, { recursive: true });
  writeFileSync(join(dir, "guest-setup.sh"), `${readFileSync(join(dir, "guest-setup.sh"), "utf8")}# ${mark}\n`);
  writeFileSync(join(dir, "release-signers"), testSigners(m));
  // The made-up engine and image.
  const eng = join(m.T, "engine-src");
  rmSync(eng, { recursive: true, force: true });
  mkdirSync(join(eng, "bin"), { recursive: true });
  script(join(eng, "bin/limactl"), ["#!/bin/bash", `FILE=${FILE}`, FAKE_LIMACTL.replace(/^#!\/bin\/bash\n/, "")]);
  const engTar = join(m.web, ENGINE_URL.replace("https://", ""));
  mkdirSync(dirname(engTar), { recursive: true });
  sh("tar", ["--sort=name", "--mtime=@0", "-czf", engTar, "-C", eng, "bin"]);
  const img = join(m.web, IMAGE_URL.replace("https://", ""));
  mkdirSync(dirname(img), { recursive: true });
  writeFileSync(img, "made-up ubuntu image\n");
  const lock = readFileSync(join(dir, "mac/engine.lock"), "utf8")
    .replace(/^engine_url_x86_64=.*$/m, `engine_url_x86_64=${ENGINE_URL}`)
    .replace(/^engine_sha256_x86_64=.*$/m, `engine_sha256_x86_64=${sha(engTar)}`)
    .replace(/^image_url_x86_64=.*$/m, `image_url_x86_64=${IMAGE_URL}`)
    .replace(/^image_sha256_x86_64=.*$/m, `image_sha256_x86_64=${sha(img)}`);
  writeFileSync(join(dir, "mac/engine.lock"), lock);
  return dir;
}

// The made-up release 941 on the web folder: the archive (app/deploy/local and the icon), its
// index at the address of the newest release, and the signatures of the given keys. window: the
// archive also holds the made-up Mac window program (app/deploy/local/mac/ChoiBot-window). noIcon:
// the archive has no Mac icon (app/deploy/local/mac/app-icon.png), as a release made before it.
export type Rel = { index?: Record<string, unknown>; keys?: string[]; tamper?: (b: Buffer) => Buffer; noMac?: boolean; window?: boolean; noIcon?: boolean };
export function publish(m: Mac, rel: Rel = {}) {
  const src = join(m.T, "rel-src");
  rmSync(src, { recursive: true, force: true });
  localTree(m, join(src, "app/deploy/local"), "made-up release 941");
  if (rel.noMac) rmSync(join(src, "app/deploy/local/mac"), { recursive: true });
  if (rel.window) script(join(src, "app/deploy/local/mac/ChoiBot-window"), WINDOW_PROGRAM.split("\n"));
  if (rel.noIcon) rmSync(join(src, "app/deploy/local/mac/app-icon.png"));
  mkdirSync(join(src, "app/src/app"), { recursive: true });
  cpSync(join(REPO, "src/app/apple-icon.png"), join(src, "app/src/app/apple-icon.png"));
  const dl = join(m.web, GH, "download/v941");
  const latest = join(m.web, GH, "latest/download");
  rmSync(join(m.web, GH), { recursive: true, force: true });
  mkdirSync(dl, { recursive: true });
  mkdirSync(latest, { recursive: true });
  const tar = join(dl, FILE);
  sh("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-czf", tar, "-C", src, "app"]);
  const real = { size: statSync(tar).size, sha256: sha(tar) };
  if (rel.tamper) writeFileSync(tar, rel.tamper(readFileSync(tar)));
  const index = {
    v: 2, channel: "stable", version: 941, commit: "d82d22f8eafd6f9ad0c832c2784cf9d3c0ee99bd", file: FILE,
    size: real.size, sha256: real.sha256, arch: "x86_64", os: "ubuntu-24.04", minFrom: null,
    expires: new Date(Date.now() + 30 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z"), hold: false, revoke: [],
    ...rel.index,
  };
  const indexPath = join(latest, "index-v2.json");
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  const sigs = (rel.keys ?? ["release", "owner"]).map((k) => {
    rmSync(`${indexPath}.sig`, { force: true });
    sh("ssh-keygen", ["-q", "-Y", "sign", "-f", join(m.keys, k), "-n", "choibot-release", indexPath]);
    return { principal: `${k}@choibot`, sig: readFileSync(`${indexPath}.sig`, "utf8") };
  });
  rmSync(`${indexPath}.sig`, { force: true });
  writeFileSync(join(dl, "index-v2.json.sigs"), JSON.stringify({ v: 1, sigs }));
  return { index, tar, src: join(src, "app/deploy/local") };
}

// install-mac.sh with the test keys in the place of the release keys (the only change).
export function installScript(m: Mac) {
  const text = readFileSync(join(MAC, "install-mac.sh"), "utf8");
  const out = text.replace(/(<<'SIGNERS'\n)[\s\S]*?(\nSIGNERS\n)/, (_a, open: string, close: string) => `${open}${testSigners(m).trimEnd()}${close}`);
  if (out === text) throw new Error("install-mac.sh: no SIGNERS block");
  const p = join(m.T, "install-mac.sh");
  writeFileSync(p, out);
  return p;
}

// A made-up Mac window program (~/.choibot/bin/ChoiBot-window). The default one logs its command
// line and passes the program check; a test gives another body for a program that fails or hangs.
export const WINDOW_PROGRAM = [
  "#!/bin/bash",
  'printf "ChoiBot-window %s\\n" "$*" >>"$FAKE_LOG"',
  '[ "$1" = --check ] && echo "ChoiBot window 2"',
].join("\n");
export function windowProgram(m: Mac, body = WINDOW_PROGRAM) {
  const p = join(m.cb, "bin/ChoiBot-window");
  mkdirSync(dirname(p), { recursive: true });
  script(p, body.split("\n"));
  return p;
}

export type Run = { code: number | null; out: string; err: string; all: string; log: string[] };
export function run(m: Mac, file: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Run {
  writeFileSync(join(m.fake, "log"), "");
  const r = spawnSync("bash", [file, ...args], { encoding: "utf8", input: opts.input ?? "", env: { ...m.env, ...opts.env }, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, log: readFileSync(join(m.fake, "log"), "utf8").split("\n").filter(Boolean) };
}
export const choibot = (m: Mac, args: string[], opts: { env?: Record<string, string>; input?: string } = {}) =>
  run(m, join(m.cb, "bin/choibot"), args, opts);
// make-launcher.sh of the repository, on this made-up Mac.
export const makeLauncher = (m: Mac, opts: { env?: Record<string, string> } = {}) => run(m, join(MAC, "make-launcher.sh"), [], opts);

export const answers = (m: Mac, lines: string[]) => writeFileSync(join(m.fake, "first"), `${lines.join("\n")}\n`);
export const LINK = '{"locked":true,"link":"open","hosted":false}';
export const LOCKED = '{"locked":true,"link":"none","hosted":false}';
export const OPEN = '{"locked":false}';

export const state = (m: Mac) => JSON.parse(readFileSync(join(m.cb, "state.json"), "utf8")) as Record<string, unknown>;
export const exists = existsSync;

// The settings file as the host command writes it (one key per line).
export function setState(m: Mac, change: Record<string, unknown>) {
  writeFileSync(join(m.cb, "state.json"), `${JSON.stringify({ ...state(m), ...change }, null, 2)}\n`);
}

// A copy of the home folder and the guest of an installed Mac, to start each test from it.
export function snapshot(m: Mac) {
  const s = join(m.T, "snapshot");
  rmSync(s, { recursive: true, force: true });
  cpSync(m.home, join(s, "home"), { recursive: true });
  cpSync(m.guest, join(s, "guest"), { recursive: true });
  return s;
}
export function restore(m: Mac, s: string) {
  for (const [from, to] of [[join(s, "home"), m.home], [join(s, "guest"), m.guest]]) {
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
  }
  for (const f of ["first", "setup-rcs", "setup-runs", "listen", "lsof", "validate-fails", "start-fails", "web.log", "env.log", "setup-extra", "guest-log", "ps", "ps.log"]) rmSync(join(m.fake, f), { force: true });
}

// An installed Mac with no release: the host command, its template and engine.lock, the made-up
// engine, a stopped Linux system and the settings. For the tests of the template.
export function bareInstall(m: Mac, chip: "x86_64" | "arm64" = "x86_64") {
  const bin = join(m.cb, "bin");
  mkdirSync(bin, { recursive: true });
  for (const f of ["choibot", "choibot.yaml", "engine.lock"]) cpSync(join(MAC, f), join(bin, f));
  const eng = join(m.cb, "engine/2.3.0/bin");
  mkdirSync(eng, { recursive: true });
  script(join(eng, "limactl"), ["#!/bin/bash", `FILE=${FILE}`, FAKE_LIMACTL.replace(/^#!\/bin\/bash\n/, "")]);
  const inst = join(m.cb, "lima/choibot");
  mkdirSync(inst, { recursive: true });
  writeFileSync(join(inst, ".status"), "Stopped\n");
  writeFileSync(join(inst, "lima.yaml"), "# not rendered yet\n");
  const lock = Object.fromEntries(readFileSync(join(MAC, "engine.lock"), "utf8").split("\n").filter((l) => /^[a-z0-9_]+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  writeFileSync(join(m.cb, "state.json"), `${JSON.stringify({
    port: 3100, engine: "2.3.0", cpus: 4, memory: 8, awake: "on", ports: "off", index: lock[`index_url_${chip}`],
    image: lock[`image_url_${chip}`], image_sha256: lock[`image_sha256_${chip}`], setup: "done",
  }, null, 2)}\n`);
  return lock as Record<string, string>;
}

// The lines of the made-up caffeinate (it runs in the background), with a wait for a line.
export const caffeinated = (m: Mac) => existsSync(join(m.fake, "caffeinate.log")) ? readFileSync(join(m.fake, "caffeinate.log"), "utf8").split("\n").filter(Boolean) : [];
export function waitFor(test: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (test()) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return test();
}
// The end of a made-up Mac: its caffeinate programs stop, its folder goes.
export function endMac(m: Mac) {
  spawnSync("pkill", ["-f", join(m.bin, "caffeinate")]);
  rmSync(m.T, { recursive: true, force: true });
}
