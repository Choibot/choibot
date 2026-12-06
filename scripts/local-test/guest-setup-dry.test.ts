// The dry run of deploy/local/guest-setup.sh against a made-up root folder: the order of the
// steps, the files it would write, and each stop of the release check (the index's signatures,
// the archive's size and SHA-256) before anything of the release is used. The release comes from
// a made-up web folder (a stand-in `curl` on the PATH), signed with test keys made here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const LOCAL = join(REPO, "deploy/local");
const ARCH = arch() === "arm64" ? "aarch64" : "x86_64";
const SUFFIX = ARCH === "aarch64" ? "arm64" : "x64";
const FILE = `choibot-941-d82d22f8eafd-linux-${SUFFIX}.tar.gz`;
const HOST = "releases.example.test";
const INDEX_URL = `https://${HOST}/v941/index-v2.json`;
const CLAIM = "a".repeat(64);
const BOOT = "test-boot-1";
const START_TICK = 4321;

let T = "";
const sh = (cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}) => {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, input: opts.input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const pub = (name: string) => readFileSync(join(T, "keys", `${name}.pub`), "utf8").trim().split(" ").slice(0, 2).join(" ");

// A made-up release: an archive with app/install.sh, its index, and the signatures of the index.
type Rel = { index?: Record<string, unknown>; signers?: string[]; principals?: string[]; noSigs?: boolean; tarBytes?: Buffer; indexAfterSign?: (s: string) => string };
function publish(rel: Rel = {}) {
  const web = join(T, "web", HOST, "v941");
  rmSync(join(T, "web"), { recursive: true, force: true });
  mkdirSync(web, { recursive: true });
  const src = join(T, "rel-src");
  rmSync(src, { recursive: true, force: true });
  mkdirSync(join(src, "app"), { recursive: true });
  writeFileSync(join(src, "app/install.sh"), "#!/bin/sh\necho made-up installer\n");
  writeFileSync(join(src, "app/release.json"), '{"version":941}\n');
  // The same bytes at each publish (no time, no owner): a test can change one byte of a good archive.
  sh("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-czf", join(web, FILE), "-C", src, "app"]);
  const tarPath = join(web, FILE);
  const real = { size: statSync(tarPath).size, sha256: sha(tarPath) };
  if (rel.tarBytes) writeFileSync(tarPath, rel.tarBytes);
  const index = {
    v: 2, channel: "test", version: 941, commit: "d82d22f8eafd6f9ad0c832c2784cf9d3c0ee99bd", file: FILE,
    size: real.size, sha256: real.sha256, arch: ARCH, os: "ubuntu-24.04", minFrom: 0,
    expires: new Date(Date.now() + 30 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z"), hold: false, revoke: [],
    ...rel.index,
  };
  const indexPath = join(web, "index-v2.json");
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
  if (!rel.noSigs) writeFileSync(join(web, "index-v2.json.sigs"), JSON.stringify({ v: 1, sigs }));
  return index;
}

// The companions next to the script, as the host tool puts them in the guest.
function companions(signers?: string) {
  const dir = join(T, "setup");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { mode: 0o755 });
  for (const f of ["guest-setup.sh", "wsl.conf", "chrony-local.conf"]) cpSync(join(LOCAL, f), join(dir, f));
  writeFileSync(join(dir, "release-signers"), signers ?? [
    "# seq=1", "# min-signatures=2",
    `release@choibot namespaces="choibot-release" ${pub("release")}`,
    `owner@choibot namespaces="choibot-release" ${pub("owner")}`, "",
  ].join("\n"));
  for (const f of readdirSync(dir)) chmodSync(join(dir, f), f.endsWith(".sh") ? 0o755 : 0o644);
  return dir;
}

// The made-up root: an Ubuntu 24.04 guest with its first accounts only.
function root(extraPasswd = "", extraGroup = "") {
  const r = join(T, "root");
  rmSync(r, { recursive: true, force: true });
  mkdirSync(join(r, "etc"), { recursive: true });
  mkdirSync(join(r, "proc/1"), { recursive: true });
  writeFileSync(join(r, "etc/os-release"), 'NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n');
  writeFileSync(join(r, "etc/passwd"), `root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n${extraPasswd}`);
  writeFileSync(join(r, "etc/group"), `root:x:0:\nubuntu:x:1000:\nsudo:x:27:ubuntu\n${extraGroup}`);
  writeFileSync(join(r, "proc/1/comm"), "systemd\n");
  writeFileSync(join(r, "proc/version"), "Linux version 6.6.87-microsoft-standard-WSL2\n");
  // The start of the guest: the kernel's boot id and the start time of process 1 (field 22).
  mkdirSync(join(r, "proc/sys/kernel/random"), { recursive: true });
  writeFileSync(join(r, "proc/sys/kernel/random/boot_id"), `${BOOT}\n`);
  writeFileSync(join(r, "proc/1/stat"), `1 (systemd) S 0 1 1 0 -1 4194560 100 0 0 0 10 20 0 0 20 0 1 0 ${START_TICK} 23456 789\n`);
  for (const d of ["", "etc"]) chmodSync(join(r, d), 0o755); // as in a guest (this machine's umask may be 002)
  return r;
}

// A folder of the made-up root; each new part has the mode 0755, as in a guest.
function rdir(rel: string) {
  const parts = rel.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) {
    const p = join(T, "root", ...parts.slice(0, i));
    mkdirSync(p, { recursive: true });
    chmodSync(p, 0o755);
  }
  return join(T, "root", rel);
}

// The stand-in curl: https only, from the web folder; each address goes to a log.
function fakeCurl() {
  const bin = join(T, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "curl"), [
    "#!/bin/bash",
    'out= url=',
    'while [ $# -gt 0 ]; do',
    '  case $1 in',
    '    -o) out=$2; shift 2 ;;',
    '    --proto|--proto-redir|--max-filesize|--retry|--connect-timeout|--max-time) shift 2 ;;',
    '    -*) shift ;;',
    '    *) url=$1; shift ;;',
    '  esac',
    'done',
    'printf "%s\\n" "$url" >>"$FAKE_WEB_LOG"',
    'case $url in https://*) ;; *) exit 1 ;; esac',
    'f=$FAKE_WEB/${url#https://}',
    '[ -f "$f" ] || exit 22',
    'cp "$f" "$out"',
    // A change of the made-up root during the run (after the first fetch: step 8).
    'if [ -n "${FAKE_WEB_THEN:-}" ]; then sh -c "$FAKE_WEB_THEN"; fi',
  ].join("\n"));
  chmodSync(join(bin, "curl"), 0o755);
}

// Each file under a folder with its SHA-256: the dry run must leave it as it was.
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { out[`${relative(dir, p)}/`] = (statSync(p).mode & 0o7777).toString(8); walk(p); }
      else out[relative(dir, p)] = `${sha(p)} ${(statSync(p).mode & 0o7777).toString(8)}`;
    }
  };
  walk(dir);
  return out;
}

function run(args: string[], env: Record<string, string> = {}) {
  const log = join(T, "web.log");
  rmSync(log, { force: true });
  writeFileSync(log, "");
  const r = spawnSync("bash", [join(T, "setup/guest-setup.sh"), ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: T, LANG: "C.UTF-8", TMPDIR: join(T, "tmp"),
      CHOIBOT_TEST_ROOT: join(T, "root"), CHOIBOT_TEST_BIN: join(T, "bin"), FAKE_WEB: join(T, "web"), FAKE_WEB_LOG: log, ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, fetched: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}
const dry = (extra: string[] = [], engine = "lima") =>
  run(["--dry-run", "--engine", engine, "--release-index", INDEX_URL, "--port", "3100", "--claim-hash", CLAIM, ...extra]);
const stepNumbers = (out: string) => [...out.matchAll(/^\[(\d+)\/17\] /gm)].map((m) => Number(m[1]));

beforeAll(() => {
  T = mkdtempSync(join(tmpdir(), "guest-setup-dry-"));
  mkdirSync(join(T, "keys"));
  for (const k of ["release", "owner", "other"]) sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${k}@choibot`, "-f", join(T, "keys", k)]);
  fakeCurl();
});
afterAll(() => { if (T) rmSync(T, { recursive: true, force: true }); });
beforeEach(() => {
  rmSync(join(T, "tmp"), { recursive: true, force: true });
  mkdirSync(join(T, "tmp"));
  companions();
  root();
  publish();
});

describe("guest-setup.sh --dry-run: a good release", () => {
  it("prints the 17 steps in their order and changes nothing", () => {
    const before = { root: tree(join(T, "root")), setup: tree(join(T, "setup")) };
    const r = dry();
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(stepNumbers(r.out)).toEqual(Array.from({ length: 17 }, (_, i) => i + 1));
    const titles = [...r.out.matchAll(/^\[\d+\/17\] (.*)$/gm)].map((m) => m[1]);
    expect(titles).toEqual([
      "Checks before the set-up", "Packages", "The clock", "The data disk", "The accounts", "WSL settings",
      "The folders", "The release", "The services of choibot", "The install", "The settings",
      "The console stops", "Strong protection", "The updater", "The edition", "The first start", "The console starts",
    ]);
    expect(tree(join(T, "root"))).toEqual(before.root);
    expect(tree(join(T, "setup"))).toEqual(before.setup);
    // The work folder of the check is gone.
    expect(readdirSync(join(T, "tmp"))).toEqual([]);
    // The set-up of the release asks for make and g++: the package step installs them.
    expect(r.out).toMatch(/install from Ubuntu's store: .*\bbuild-essential\b/);
  });

  // Lima mounts the data disk in cloud-init's last stage, after multi-user.target: a unit that
  // multi-user.target waits for would wait for that mount in vain at each start of the guest.
  it("the unit of the data disk is wanted by the console's user manager, not by multi-user.target", () => {
    const text = readFileSync(join(LOCAL, "guest-setup.sh"), "utf8");
    expect(text).toContain(`'[Install]' "WantedBy=user@$CONSOLE_NUM.service" >"$dd_unit"`);
    expect(text).toContain("systemctl reenable choibot-data-disk.service");
    expect(text).not.toContain("WantedBy=multi-user.target");
  });

  it("fetches the index, its signatures and the archive over https, in that order", () => {
    const r = dry();
    expect(r.fetched).toEqual([INDEX_URL, `https://${HOST}/v941/index-v2.json.sigs`, `https://${HOST}/v941/${FILE}`]);
    expect(r.out).toMatch(/2 good signatures \(release@choibot owner@choibot\), 2 needed/);
    expect(r.out).toMatch(/size and SHA-256 as the index says/);
  });

  it("names each file and command of a real run", () => {
    const r = dry();
    for (const line of [
      "would write /etc/chrony/conf.d/choibot-local.conf",
      "would make the group choibot (1950) and the account choibot (1950)",
      "would make the group choibot-agent (1951) and the account choibot-agent (1951)",
      "would make the group choibot-chief (1952) and the account choibot-chief (1952)",
      "would make the group choibot-shared (1953)",
      "would write /etc/choibot/release-signers",
      `would keep the checked release in /var/lib/choibot-local/release (${FILE}, index-v2.json, index-v2.json.sigs, install.sh)`,
      "would run install.sh as choibot: CHOIBOT_HOME=/opt/choibot CHOIBOT_PORT=3100",
      "would set WORKSPACE_DIR=/srv/choibot/workspace",
      "would run strong-setup --user choibot",
      "would write /etc/choibot/edition: local-mac",
      "would set CHOIBOT_EDITION=local-mac",
      "would write /etc/choibot/first-start.json",
      "would check: the page answers on 127.0.0.1:3100, and only on 127.0.0.1",
    ]) expect(r.out).toContain(line);
    expect(r.out).toMatch(/would unpack app\/deploy\/local of the checked release .* run its choibot-local-update --set-up --engine lima --release-index https:\S+ --port 3100/);
    // A Mac guest writes no WSL settings.
    expect(r.out).not.toContain("would write /etc/wsl.conf");
  });

  it("on WSL: the WSL settings and the edition local-windows; the installer gets CHOIBOT_LOCAL=wsl", () => {
    const r = dry([], "wsl");
    expect(r.code).toBe(0);
    expect(r.out).toContain("would write /etc/wsl.conf");
    expect(r.out).toContain("CHOIBOT_LOCAL=wsl");
    expect(r.out).toContain("would write /etc/choibot/edition: local-windows");
    expect(r.out).toContain("The data disk is for a Mac guest only");
  });

  it("a GitHub 'latest' address takes the signatures and the archive from the tag of the index's version", () => {
    const gh = join(T, "web", "github.com", "Choibot", "choibot", "releases");
    mkdirSync(join(gh, "latest", "download"), { recursive: true });
    mkdirSync(join(gh, "download"), { recursive: true });
    cpSync(join(T, "web", HOST, "v941"), join(gh, "download", "v941"), { recursive: true });
    cpSync(join(T, "web", HOST, "v941", "index-v2.json"), join(gh, "latest", "download", "index-v2.json"));
    const latest = "https://github.com/Choibot/choibot/releases/latest/download/index-v2.json";
    const r = run(["--dry-run", "--engine", "lima", "--release-index", latest]);
    expect(r.code).toBe(0);
    expect(r.fetched).toEqual([
      latest,
      "https://github.com/Choibot/choibot/releases/download/v941/index-v2.json.sigs",
      `https://github.com/Choibot/choibot/releases/download/v941/${FILE}`,
    ]);
  });
});

describe("guest-setup.sh --dry-run: the release check stops before anything of the release is used", () => {
  const stopped = (r: ReturnType<typeof run>, line: RegExp) => {
    expect(r.code).toBe(1);
    expect(r.err).toMatch(line);
    // One clear line, and no step after the release.
    expect(r.err.split("\n").filter((l) => l.startsWith("✖"))).toHaveLength(1);
    expect(stepNumbers(r.out).at(-1)).toBe(8);
    expect(readdirSync(join(T, "tmp"))).toEqual([]);
  };

  it("a signature by a key that is not in the signers file", () => {
    publish({ signers: ["release", "other"], principals: ["release", "owner"] });
    const r = dry();
    stopped(r, /not signed as the rule needs: 1 good signature of 2 needed/);
    expect(r.fetched).not.toContain(`https://${HOST}/v941/${FILE}`);
  });

  it("one good signature only", () => {
    publish({ signers: ["release"] });
    stopped(dry(), /1 good signature of 2 needed/);
  });

  it("the same signer twice counts once", () => {
    publish({ signers: ["release", "release"], principals: ["release", "release"] });
    stopped(dry(), /1 good signature of 2 needed/);
  });

  it("an index changed after its signatures", () => {
    publish({ indexAfterSign: (s) => s.replace('"hold": false', '"hold": true ') });
    const r = dry();
    stopped(r, /0 good signatures of 2 needed/);
    expect(r.fetched).not.toContain(`https://${HOST}/v941/${FILE}`);
  });

  it("no signatures file", () => {
    publish({ noSigs: true });
    stopped(dry(), /signatures of the release index could not be downloaded/);
  });

  it("an archive of another size", () => {
    publish({ tarBytes: Buffer.from("not the release") });
    stopped(dry(), /archive is not the one of the index \(size\)/);
  });

  it("an archive with the same size and other bytes", () => {
    const good = readFileSync(join(T, "web", HOST, "v941", FILE));
    const bad = Buffer.from(good);
    bad[bad.length - 1] ^= 0xff;
    publish({ tarBytes: bad });
    stopped(dry(), /archive is not the one of the index \(SHA-256\)/);
  });

  it("an index for another chip", () => {
    publish({ index: { arch: ARCH === "x86_64" ? "aarch64" : "x86_64" } });
    stopped(dry(), /release is for another chip/);
  });

  it("an expired index", () => {
    publish({ index: { expires: "2020-01-01T00:00:00Z" } });
    stopped(dry(), /release index expired/);
  });

  it("a held release", () => {
    publish({ index: { hold: true } });
    stopped(dry(), /release is held/);
  });

  it("a signers file with a rule of one signature", () => {
    companions(["# seq=1", "# min-signatures=1", `release@choibot namespaces="choibot-release" ${pub("release")}`, ""].join("\n"));
    stopped(dry(), /signers file .* asks for fewer than 2 signatures/);
  });
});

describe("guest-setup.sh: other stops", () => {
  it("an account number that another account has", () => {
    root("someone:x:1951:1951::/home/someone:/bin/bash\n", "someone:x:1951:\n");
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/number 1951 belongs to someone/);
    expect(stepNumbers(r.out).at(-1)).toBe(5);
  });

  it("the console's account with another number", () => {
    root("choibot:x:1001:1001::/home/choibot:/bin/bash\n", "choibot:x:1001:\n");
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/choibot has the number 1001, not 1950/);
  });

  it("a guest that is not Ubuntu 24.04", () => {
    writeFileSync(join(T, "root/etc/os-release"), 'ID=ubuntu\nVERSION_ID="22.04"\n');
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/not Ubuntu 24.04/);
  });

  it("a default access list on /home (a new home would take it)", () => {
    mkdirSync(join(T, "root/home"), { recursive: true, mode: 0o755 });
    chmodSync(join(T, "root/home"), 0o755);
    sh("setfacl", ["-m", `d:u:${process.getuid?.() ?? 0}:rwx`, join(T, "root/home")]);
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/The folder \/home has an access list/);
    expect(stepNumbers(r.out)).toEqual([1]);
    expect(r.fetched).toEqual([]);
  });

  it("a data disk where strong protection was on, on a new guest: a stop before anything changes", () => {
    mkdirSync(join(T, "root/mnt/data/choibot"), { recursive: true, mode: 0o755 });
    for (const d of ["mnt", "mnt/data", "mnt/data/choibot"]) chmodSync(join(T, "root", d), 0o755);
    writeFileSync(join(T, "root/mnt/data/choibot/strong-done"), "2026-12-01T10:00:00Z\n");
    const r = dry(["--data-disk", "/mnt/data"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/The data disk at \/mnt\/data holds the data of a former guest/);
    expect(stepNumbers(r.out)).toEqual([1]);
    expect(r.out).not.toMatch(/would /);
  });

  it("a data disk that another account can change: a stop in step 1", () => {
    mkdirSync(join(T, "root/mnt/data"), { recursive: true });
    chmodSync(join(T, "root/mnt/data"), 0o777);
    const r = dry(["--data-disk", "/mnt/data"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/The folder \/mnt\/data of the data disk can be changed by an account other than root/);
    expect(stepNumbers(r.out)).toEqual([1]);
  });

  it("a new data disk: the steps bind it, and strong protection leaves its mark on it", () => {
    mkdirSync(join(T, "root/mnt/data"), { recursive: true });
    for (const d of ["mnt", "mnt/data"]) chmodSync(join(T, "root", d), 0o755);
    const r = dry(["--data-disk", "/mnt/data"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/would make \/mnt\/data\/choibot\/home-choibot /);
    expect(r.out).toMatch(/would write \/mnt\/data\/choibot\/strong-done/);
  });

  it("a folder of the set-up that others can write in", () => {
    mkdirSync(join(T, "root/opt"), { recursive: true });
    chmodSync(join(T, "root/opt"), 0o777);
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/The folder \/opt can be changed by an account other than root/);
    expect(stepNumbers(r.out)).toEqual([1]);
  });

  it("a companion file that others can change", () => {
    chmodSync(join(T, "setup/release-signers"), 0o666);
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/release-signers can be changed by an account other than/);
  });

  it.each([
    [["--engine", "vbox"], /--engine is lima or wsl/],
    [["--engine", "lima", "--release-index", "http://example.test/index-v2.json"], /--release-index is an https address/],
    [["--engine", "lima", "--release-index", INDEX_URL, "--claim-hash", "XYZ"], /--claim-hash is a SHA-256/],
    [["--engine", "lima", "--release-index", INDEX_URL, "--port", "80"], /--port is a number from 1024 to 65535/],
    [["--engine", "wsl", "--release-index", INDEX_URL, "--data-disk", "/mnt/disk"], /--data-disk is for --engine lima/],
    [["--engine", "lima", "--release-index", INDEX_URL, "--data-disk", "relative/path"], /--data-disk is a full path/],
    [["--engine", "lima", "--release-index", INDEX_URL, "--nope"], /Unknown option: --nope/],
  ])("refuses the options %j", (args, line) => {
    const r = run(["--dry-run", ...args]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(line);
    expect(r.fetched).toEqual([]);
  });

  it("without --dry-run and without root: a stop, and the test folders are not read", () => {
    const r = run(["--engine", "lima", "--release-index", INDEX_URL]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/runs as root in the guest/);
    expect(r.fetched).toEqual([]);
  });
});

describe("guest-setup.sh --dry-run on WSL: the settings of /etc/wsl.conf in force", () => {
  const DRIVERS = "drivers /usr/lib/wsl/drivers 9p ro,nosuid,nodev,noatime,aname=drivers;fmask=222;dmask=222,mmap,access=client,msize=65536,trans=fd,rfd=7,wfd=7 0 0";
  const DRIVE_C = "C:\\134 /mnt/c 9p rw,noatime,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5 0 0";
  const wslConf = () => cpSync(join(T, "setup/wsl.conf"), join(T, "root/etc/wsl.conf"));
  const mark = (v: string) => writeFileSync(join(rdir("var/lib/choibot-local"), "wsl-conf-start"), `${v}\n`);
  const mounts = (lines: string[], file = join(rdir("proc/self"), "mounts")) => writeFileSync(file, `${lines.join("\n")}\n`);

  it("a new /etc/wsl.conf: the mark of this start, then exit code 3 (the host tool restarts the guest)", () => {
    const r = dry([], "wsl");
    expect(r.code).toBe(0);
    expect(r.out).toContain("would write /etc/wsl.conf");
    expect(r.out).toContain("would keep this start of the guest in /var/lib/choibot-local/wsl-conf-start");
    expect(r.out).toContain("would stop here with exit code 3: the new /etc/wsl.conf takes effect at the next start of the guest");
    expect(r.out).not.toContain("are in force");
  });

  it("the file in place, but the guest did not restart after it was written: exit code 3", () => {
    wslConf();
    mark(`${BOOT} ${START_TICK}`);
    const r = dry([], "wsl");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("would write /etc/wsl.conf");
    expect(r.out).toContain("would stop here with exit code 3: the guest did not restart after /etc/wsl.conf was written");
  });

  it("the file in place with no mark: no restart is known after it; the mark of this start, then exit code 3", () => {
    wslConf();
    mounts([DRIVERS, DRIVE_C]);
    const r = dry([], "wsl");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("would write /etc/wsl.conf");
    expect(r.out).toContain("would keep this start of the guest in /var/lib/choibot-local/wsl-conf-start");
    expect(r.out).toContain("would stop here with exit code 3: no start of the guest is known after /etc/wsl.conf was written");
    expect(r.all).not.toMatch(/make a new guest/i);
  });

  it("the file in place and a start after it: in force at step 6 and at the last step; the other 9p mounts of WSL are no drive", () => {
    wslConf();
    mark(`${BOOT} 1200`);
    mounts([DRIVERS, "none /mnt/wsl tmpfs rw,relatime 0 0"]);
    const r = dry([], "wsl");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("exit code 3");
    expect(r.out).toContain("The settings of /etc/wsl.conf are in force");
    expect(r.out).toContain("The WSL settings are in force: no drive of Windows is mounted.");
  });

  it("a drive of Windows still mounted after the start: a stop in step 6 (one more start does not remove it)", () => {
    for (const drive of [DRIVE_C, "C: /mnt/c drvfs rw,noatime 0 0", "drvfsD /mnt/d virtiofs rw,relatime 0 0"]) {
      wslConf();
      mark(`${BOOT} 1200`);
      mounts([DRIVERS, drive]);
      const r = dry([], "wsl");
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/A drive of Windows is mounted in the guest \(\/mnt\/[cd]\)/);
      expect(stepNumbers(r.out).at(-1)).toBe(6);
    }
  });

  it("a drive of Windows mounted during the run: a stop at the last step, and the console stops at this end", () => {
    wslConf();
    mark(`${BOOT} 1200`);
    const later = join(T, "tmp/mounts-later");
    mounts([DRIVERS, DRIVE_C], later);
    const now = join(rdir("proc/self"), "mounts");
    const r = run(["--dry-run", "--engine", "wsl", "--release-index", INDEX_URL, "--port", "3100", "--claim-hash", CLAIM],
      { FAKE_WEB_THEN: `cp '${later}' '${now}'` });
    expect(r.code).toBe(1);
    expect(r.out).toContain("The settings of /etc/wsl.conf are in force");
    expect(r.err).toMatch(/The WSL settings are not in force: a drive of Windows is mounted \(\/mnt\/c\)/);
    expect(stepNumbers(r.out).at(-1)).toBe(17);
    expect(r.out).toContain("would stop the console at this end: linger off for choibot, user@1950.service stopped");
  });
});

describe("guest-setup.sh --dry-run: a guest used before strong protection", () => {
  const devices = (text: string, dir = "home/choibot/.local/share/choibot/chief") => writeFileSync(join(rdir(dir), "user-devices.json"), text);
  const PHONE = '[{"label":"phone","sha256":"' + "b".repeat(64) + '","createdAt":1,"lastUsedAt":1}]\n';

  it("a paired device: a stop in step 12, nothing removed, and the console stops at this end", () => {
    devices(PHONE);
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toContain("This guest was used before strong protection was on: a device is paired (/home/choibot/.local/share/choibot/chief/user-devices.json).");
    expect(r.err).toMatch(/Nothing was removed\..*make a new guest/);
    expect(stepNumbers(r.out).at(-1)).toBe(12);
    expect(r.out).not.toMatch(/would remove/);
    expect(r.out).toContain("would stop the console at this end: linger off for choibot, user@1950.service stopped");
  });

  it("a Claude session in ~/.claude/projects: the same stop", () => {
    writeFileSync(join(rdir("home/choibot/.claude/projects/-srv-choibot-workspace"), "s.jsonl"), "{}\n");
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toContain("an agent ran (a Claude session in /home/choibot/.claude/projects)");
    expect(r.out).not.toMatch(/would remove/);
  });

  it("the devices file of CHIEF_DATA_DIR in the console's settings counts", () => {
    writeFileSync(join(rdir("opt/choibot"), "console.env"), "PORT=3100\nCHIEF_DATA_DIR=/srv/chief-data\n");
    devices(PHONE, "srv/chief-data");
    const r = dry();
    expect(r.code).toBe(1);
    expect(r.err).toContain("a device is paired (/srv/chief-data/user-devices.json)");
  });

  it("no device and an empty projects folder: no stop; the first start's records go", () => {
    devices("[]\n");
    rdir("home/choibot/.claude/projects");
    const r = dry();
    expect(r.code).toBe(0);
    expect(r.out).toContain("would remove what the console's first start wrote (its agent records)");
    expect(r.out).not.toContain("would stop the console at this end");
  });

  it("after strong protection: no check and no removal", () => {
    devices(PHONE);
    writeFileSync(join(rdir("var/lib/choibot-local"), "strong-done"), "2026-12-01T10:00:00Z\n");
    const r = dry();
    expect(r.code).toBe(0);
    expect(r.all).not.toContain("used before strong protection");
    expect(r.out).not.toMatch(/would remove/);
  });
});

describe("guest-setup.sh --dry-run: the console of a former run stops first", () => {
  const CONSOLE = "choibot:x:1950:1950::/home/choibot:/bin/bash\n";
  const LINE = "would stop the console of a former run first (no strong-done mark): linger off for choibot, user@1950.service stopped";

  it("the console's account and no strong-done mark: the console stops before the checks of step 1", () => {
    root(CONSOLE, "choibot:x:1950:\n");
    const r = dry();
    expect(r.out).toContain(LINE);
    expect(r.out.indexOf(LINE)).toBeLessThan(r.out.indexOf("[1/17]"));
  });

  it("with the strong-done mark, or with no console's account: no stop", () => {
    root(CONSOLE, "choibot:x:1950:\n");
    writeFileSync(join(rdir("var/lib/choibot-local"), "strong-done"), "2026-12-01T10:00:00Z\n");
    expect(dry().all).not.toContain("former run");
    root();
    expect(dry().all).not.toContain("former run");
  });
});
