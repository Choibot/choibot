// The Mac host tool (deploy/local/mac): install-mac.sh and the host command `choibot`, each verb
// against the made-up Mac of mac-fake.ts (a made-up engine, browser, caffeinate and web). The tests
// check the exact command lines of the engine, the settings file, the exit codes of the set-up,
// `remove` with and without the data, and the checks of the release before any of its files is used.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Mac, type Rel, FILE, GH, IMAGE_URL, INDEX_URL, LINK, LOCAL, LOCKED, MAC, OPEN, REPO, WINDOW_PROGRAM,
  answers, caffeinated, choibot, endMac, exists, installScript, localTree, makeLauncher, newMac, publish, restore, run,
  setState, sha, snapshot, state, waitFor, windowProgram,
} from "./mac-fake";

const T = 60_000;
const ME = "~/.choibot/bin/choibot";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const engineLines = (log: string[]) => log.filter((l) => l.startsWith("limactl ") && !l.startsWith("limactl shell "));
const opens = (log: string[]) => log.filter((l) => l.startsWith("open "));
const runs = (m: Mac) => (exists(join(m.fake, "setup-runs")) ? readFileSync(join(m.fake, "setup-runs"), "utf8").split("\n").filter(Boolean) : []);
const guestFile = (m: Mac, p: string) => join(m.guest, p);
const mode = (p: string) => statSync(p).mode & 0o777;
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const SETUP = "/usr/local/lib/choibot-setup";
const GSH = "limactl shell --workdir / choibot";

let m: Mac;
let first: ReturnType<typeof run>;
let rel: ReturnType<typeof publish>;
let secret = "";
let snap = "";
const made: Mac[] = [];
const mac = () => { const x = newMac(); made.push(x); return x; };

beforeAll(() => {
  m = mac();
  rel = publish(m);
  // A Lima and an app of this Mac's user: the tool never touches them.
  mkdirSync(join(m.home, ".lima/default"), { recursive: true });
  writeFileSync(join(m.home, ".lima/default/lima.yaml"), "# the user's own\n");
  mkdirSync(join(m.home, "Applications/Other.app/Contents"), { recursive: true });
  writeFileSync(join(m.home, "Applications/Other.app/Contents/Info.plist"), "<plist/>\n");
  // An old window program of an earlier install: the release has none, so the install removes it.
  windowProgram(m);
  answers(m, [LINK, LINK, OPEN]);
  first = run(m, installScript(m), [], { env: { LIMA_INSTANCE: "other", LIMA_SHELL: "/bin/zsh" } });
  const link = opens(first.log)[0] ?? "";
  secret = /#k=(.*)$/.exec(link)?.[1] ?? "";
  snap = snapshot(m);
}, 120_000);

afterAll(() => { for (const x of made) endMac(x); });

describe("install-mac.sh: the pasted line, with no test switch", () => {
  it("does the five steps in order and ends with 0", () => {
    expect(first.err).not.toContain("✖");
    expect(first.code).toBe(0);
    const at = ["1/5 Check this Mac", "2/5 Get Linux", "3/5 Start Linux", "4/5 Install ChoiBot", "5/5 Open ChoiBot"].map((t) => first.out.indexOf(`\n${t}\n`));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(first.all).not.toContain("TEST SWITCH");
  });

  it("gives the engine exactly these commands", () => {
    expect(engineLines(first.log)).toEqual([
      "limactl disk create choibot-data --size 100GiB --format raw",
      `limactl validate ${m.cb}/choibot.new.yaml`,
      `limactl create --tty=false --name=choibot ${m.cb}/choibot.new.yaml`,
      "limactl start --tty=false choibot",
    ]);
    // The engine has its own folder; no Lima setting of this Mac's user comes in.
    const env = readFileSync(join(m.fake, "env.log"), "utf8").split("\n").filter(Boolean);
    expect(env.length).toBeGreaterThan(5);
    expect(new Set(env)).toEqual(new Set([`LIMA_HOME=${m.cb}/lima LIMA_INSTANCE=(none) LIMA_SHELL=(none)`]));
  });

  it("puts the set-up files of the checked archive in root's folders, then runs the set-up with the claim's SHA-256 only", () => {
    expect(first.log).toContain(`${GSH} sudo sh -c rm -rf "$1.new" && install -d -o root -g root -m 0755 "$1.new" sh ${SETUP}`);
    expect(first.log).toContain(`${GSH} sudo chmod 0755 ${SETUP}.new/guest-setup.sh`);
    for (const f of ["guest-setup.sh", "wsl.conf", "chrony-local.conf", "release-signers"]) {
      expect(readFileSync(guestFile(m, `${SETUP}/${f}`), "utf8")).toBe(readFileSync(join(rel.src, f), "utf8"));
    }
    expect(readFileSync(guestFile(m, `${SETUP}/guest-setup.sh`), "utf8").endsWith("# made-up release 941\n")).toBe(true);
    expect(mode(guestFile(m, `${SETUP}/guest-setup.sh`))).toBe(0o755);
    expect(mode(guestFile(m, SETUP))).toBe(0o755);
    // The checked archive waits where guest-setup.sh keeps a release (root's folder, 0700).
    expect(sha(guestFile(m, `/var/lib/choibot-local/release/${FILE}`))).toBe(rel.index.sha256);
    expect(mode(guestFile(m, "/var/lib/choibot-local/release"))).toBe(0o700);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(runs(m)).toEqual([
      `${SETUP}/guest-setup.sh --engine lima --release-index ${INDEX_URL} --port 3100 --data-disk /mnt/lima-choibot-data --claim-hash ${hash(secret)}`,
    ]);
    expect(first.log.join("\n")).not.toContain(secret.slice(0, 20) + " "); // the value goes only to the browser
  });

  it("opens the claim link only after the set-up, and forgets the claim when the browser is paired", () => {
    const setupAt = first.log.findIndex((l) => l.includes("/guest-setup.sh --engine"));
    const openAt = first.log.findIndex((l) => l.startsWith("open "));
    expect(setupAt).toBeGreaterThan(0);
    expect(openAt).toBeGreaterThan(setupAt);
    expect(opens(first.log)).toEqual([`open http://localhost:3100/first-run#k=${secret}`]);
    expect(first.out).toContain('On it, press "This is my console".');
    expect(first.out).toContain("This browser is paired: it is the first device of ChoiBot.");
    expect(first.out).not.toContain("own window");
    expect(exists(join(m.cb, "claim"))).toBe(false);
  });

  it("writes the settings file", () => {
    expect(state(m)).toEqual({
      port: 3100, engine: "2.3.0", cpus: 4, memory: 8, awake: "on", ports: "off", index: INDEX_URL,
      image: IMAGE_URL, image_sha256: sha(join(m.web, IMAGE_URL.replace("https://", ""))), setup: "done",
    });
  });

  it("keeps the Mac awake while the engine runs and says so, with the words of the local app", () => {
    expect(waitFor(() => caffeinated(m).some((l) => l.startsWith("caffeinate -i -s -w 4242 ")))).toBe(true);
    expect(first.out).toContain(`ChoiBot keeps this Mac awake while its lid is open. To turn this off: ${ME} set awake off`);
    expect(first.out).toContain("  They work while this computer is awake.\n  Close the lid and they wait. Open it and they go on.\n");
    expect(first.all).not.toMatch(/laptop/i);
  });

  it("makes the launcher and the start at log-in", () => {
    const app = join(m.home, "Applications/ChoiBot.app/Contents");
    expect(readFileSync(join(app, "Info.plist"), "utf8")).toContain("<string>com.choibot.launcher</string>");
    expect(mode(join(app, "MacOS/ChoiBot"))).toBe(0o755);
    expect(readFileSync(join(app, "Resources/ChoiBot.icns"), "utf8")).toBe("made-up icns\n");
    // The icon: the Mac icon of the release, in the sizes of the icon set (16 to 512).
    expect(readFileSync(join(m.cb, "bin/choibot-icon.png"))).toEqual(readFileSync(join(REPO, "deploy/local/mac/app-icon.png")));
    expect(first.log.filter((l) => l.startsWith("sips ")).map((l) => l.split(" ")[2])).toEqual(["16", "32", "64", "128", "256", "512"]);
    // A release with no Mac window program: the launcher of today, with no program and no signature.
    expect(readFileSync(join(app, "Info.plist"), "utf8")).toContain("<key>LSUIElement</key>");
    expect(readFileSync(join(app, "Info.plist"), "utf8")).not.toContain("<key>ChoiBotWindow</key>");
    expect(exists(join(m.cb, "bin/ChoiBot-window"))).toBe(false);
    expect(first.log.filter((l) => /^(codesign|ChoiBot-window) /.test(l))).toEqual([]);
    const plist = join(m.home, "Library/LaunchAgents/com.choibot.vm.plist");
    const text = readFileSync(plist, "utf8");
    expect(text).toContain(`<string>${m.home}/.choibot/bin/choibot</string>`);
    expect(text).toContain("<string>--at-login</string>");
    expect(text).not.toContain("@HOME@");
    expect(mode(plist)).toBe(0o644);
  });

  it("writes only in ~/.choibot, the launcher and the start at log-in; the downloads are pinned and https", () => {
    const own = [".lima/", "Applications/Other.app/"];
    const ours = [".choibot/", "Applications/ChoiBot.app/", "Library/LaunchAgents/com.choibot.vm.plist"];
    const other = files(m.home).map((f) => relative(m.home, f)).filter((f) => ![...own, ...ours].some((p) => f.startsWith(p)));
    expect(other).toEqual([]);
    expect(readFileSync(join(m.home, ".lima/default/lima.yaml"), "utf8")).toBe("# the user's own\n");
    // Each address: the release on GitHub, the pinned engine and image, or this Mac's own ports.
    const urls = readFileSync(join(m.fake, "web.log"), "utf8").split("\n").filter(Boolean);
    const hosts = new Set(urls.map((u) => /^(https?):\/\/([^/]+)/.exec(u)?.slice(1).join("://")));
    expect(hosts).toEqual(new Set(["https://github.com", "https://engine.example.test", "https://images.example.test", "http://127.0.0.1:3100", "http://[::1]:3100"]));
    // The image and the engine's archive are not kept after the first start.
    expect(readdirSync(join(m.cb, "cache"))).toEqual([]);
  });
});

// The words of the window app in Terminal (T1 of the plan), and the places of its web data.
const T1 = [
  '  ChoiBot opens in its own window. On it, press "This is my console".',
  "  This window becomes the first device of ChoiBot. This step waits for your press (at most 15 minutes).",
  "  The ChoiBot window is paired: it is the first device of ChoiBot.",
];
const WEB = [
  "Library/WebKit/com.choibot.launcher",
  "Library/Caches/com.choibot.launcher",
  "Library/HTTPStorages/com.choibot.launcher",
  "Library/HTTPStorages/com.choibot.launcher.binarycookies",
  "Library/Cookies/com.choibot.launcher.binarycookies",
  "Library/Preferences/com.choibot.launcher.plist",
  "Library/Saved Application State/com.choibot.launcher.savedState",
];
// The same places of another id: they always stay.
const WEB_OTHER = WEB.map((p) => p.replace("com.choibot.launcher", "com.choibot.launcher.other"));
// Made-up web data in each place: a folder with a file in it, or a file (a name with .plist or .binarycookies).
const webData = (home: string, places: string[]) => {
  for (const p of places) {
    const f = join(home, p);
    if (/\.(plist|binarycookies)$/.test(p)) { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "made-up web data\n"); }
    else { mkdirSync(f, { recursive: true }); writeFileSync(join(f, "data"), "made-up web data\n"); }
  }
};

describe("install-mac.sh with the Mac window program in the release", () => {
  let w: Mac;
  let r: ReturnType<typeof run>;
  const app = () => join(w.home, "Applications/ChoiBot.app");
  beforeAll(() => {
    w = mac();
    publish(w, { window: true });
    // The page asks for the press two times before it is paired: the install waits for it.
    answers(w, [LINK, LINK, LINK, OPEN]);
    r = run(w, installScript(w), []);
  }, 120_000);

  it("copies the program, makes the window app, and opens it with no address on its command line", () => {
    expect(r.err).not.toContain("✖");
    expect(r.code).toBe(0);
    expect(readFileSync(join(w.cb, "bin/ChoiBot-window"), "utf8")).toBe(`${WINDOW_PROGRAM}\n`);
    expect(mode(join(w.cb, "bin/ChoiBot-window"))).toBe(0o755);
    const plist = readFileSync(join(app(), "Contents/Info.plist"), "utf8");
    expect(plist).toContain("<key>ChoiBotWindow</key>");
    expect(plist).toContain("<string>com.choibot.launcher</string>");
    expect(r.out.split("\n")).toContain("  The app: ~/Applications/ChoiBot.app (ChoiBot in its own window).");
    // The program check of make-launcher.sh comes before the open; the window gets the address itself.
    expect(opens(r.log)).toEqual([`open -a ${app()}`]);
    expect(r.log.indexOf("ChoiBot-window --check")).toBeGreaterThanOrEqual(0);
    expect(r.log.indexOf("ChoiBot-window --check")).toBeLessThan(r.log.findIndex((l) => l.startsWith("open ")));
  });

  it("says the words of the window, waits for the press, then forgets the claim", () => {
    const lines = r.out.split("\n");
    for (const l of T1) expect(lines).toContain(l);
    expect(lines.indexOf(T1[1])).toBeLessThan(lines.indexOf(T1[2]));
    expect(r.out).not.toContain("browser");
    // The first-run route: page_wait, the state, then the wait (two times "link", then "open").
    const asks = readFileSync(join(w.fake, "web.log"), "utf8").split("\n").filter((u) => u.endsWith("/api/chief/pair/first"));
    expect(asks).toHaveLength(4);
    expect(exists(join(w.cb, "claim"))).toBe(false);
  });

  it("writes only in the places of the install of today", () => {
    const ours = [".choibot/", "Applications/ChoiBot.app/", "Library/LaunchAgents/com.choibot.vm.plist"];
    expect(files(w.home).map((f) => relative(w.home, f)).filter((f) => !ours.some((p) => f.startsWith(p)))).toEqual([]);
  });

  it("update copies ChoiBot-window and makes the window app (from the launcher of today)", () => {
    rmSync(join(w.cb, "bin/ChoiBot-window"));
    expect(makeLauncher(w).code).toBe(0);
    expect(readFileSync(join(app(), "Contents/Info.plist"), "utf8")).not.toContain("<key>ChoiBotWindow</key>");
    const u = choibot(w, ["update"]);
    expect(u.code).toBe(0);
    expect(readFileSync(join(w.cb, "bin/ChoiBot-window"), "utf8")).toBe(`${WINDOW_PROGRAM}\n`);
    expect(mode(join(w.cb, "bin/ChoiBot-window"))).toBe(0o755);
    expect(readFileSync(join(app(), "Contents/Info.plist"), "utf8")).toContain("<key>ChoiBotWindow</key>");
    expect(u.log.filter((l) => /^(codesign|ChoiBot-window) /.test(l))).toEqual([`codesign --force --sign - ${w.home}/Applications/.ChoiBot.app.new`, "ChoiBot-window --check"]);
    expect(opens(u.log)).toEqual([]);
  }, T);

  // A release built with no window program gives the Mac the launcher of today: the old program goes.
  it("update to a release with no window program: ChoiBot-window goes and the app is the launcher of today", () => {
    expect(readFileSync(join(app(), "Contents/Info.plist"), "utf8")).toContain("<key>ChoiBotWindow</key>");
    publish(w);
    const u = choibot(w, ["update"]);
    expect(u.code).toBe(0);
    expect(u.err).not.toContain("✖");
    expect(exists(join(w.cb, "bin/ChoiBot-window"))).toBe(false);
    const plist = readFileSync(join(app(), "Contents/Info.plist"), "utf8");
    expect(plist).not.toContain("<key>ChoiBotWindow</key>");
    expect(plist).toContain("<string>com.choibot.launcher</string>");
    expect(plist).toContain("<key>LSUIElement</key>");
    expect(readFileSync(join(app(), "Contents/MacOS/ChoiBot"), "utf8")).toMatch(/^#!\/bin\/bash\n# ChoiBot\.app: starts the Linux system of ChoiBot/);
    expect(u.log.filter((l) => /^(codesign|ChoiBot-window) /.test(l))).toEqual([]);
  }, T);

  // The icon of the launcher: the Mac icon of the release; a release made before it has none, then
  // the console's own icon in the archive.
  it("update takes the Mac icon of the release, else the console's own icon", () => {
    const icon = join(w.cb, "bin/choibot-icon.png");
    writeFileSync(icon, "old picture\n");
    publish(w);
    expect(choibot(w, ["update"]).code).toBe(0);
    expect(readFileSync(icon)).toEqual(readFileSync(join(REPO, "deploy/local/mac/app-icon.png")));
    publish(w, { noIcon: true });
    const u = choibot(w, ["update"]);
    expect(u.code).toBe(0);
    expect(readFileSync(icon)).toEqual(readFileSync(join(REPO, "src/app/apple-icon.png")));
    expect(u.log.filter((l) => l.startsWith("sips ")).map((l) => l.split(" ")[4])).toEqual(Array(6).fill(icon));
  }, T);
});

describe("the files of the set-up come only from the checked archive", () => {
  it("a changed file on the Mac is replaced by the archive's at the next set-up", () => {
    restore(m, snap);
    writeFileSync(join(m.cb, "release/local/guest-setup.sh"), "#!/bin/sh\n# changed on this Mac\n");
    answers(m, [OPEN]);
    const r = choibot(m, ["repair"]);
    expect(r.code).toBe(0);
    expect(r.all).not.toContain("TEST SWITCH");
    expect(readFileSync(guestFile(m, `${SETUP}/guest-setup.sh`), "utf8")).toBe(readFileSync(join(rel.src, "guest-setup.sh"), "utf8"));
  }, T);

  it("the test switch says so at each run, and its files are used", () => {
    const m2 = mac();
    publish(m2);
    const dir = localTree(m2, join(m2.T, "sw/app/deploy/local"), "test tree");
    // A test tree with no Mac icon: the console's own icon of the tree is used.
    rmSync(join(dir, "mac/app-icon.png"));
    mkdirSync(join(m2.T, "sw/app/src/app"), { recursive: true });
    cpSync(join(REPO, "src/app/apple-icon.png"), join(m2.T, "sw/app/src/app/apple-icon.png"));
    // Port 3100 is taken on 127.0.0.1: the first free port is used.
    writeFileSync(join(m2.fake, "listen"), "127.0.0.1:3100\n");
    answers(m2, [LINK, LINK, OPEN]);
    const r = run(m2, installScript(m2), [], { env: { CHOIBOT_TEST_SETUP_DIR: dir } });
    expect(r.code).toBe(0);
    const line = `! TEST SWITCH: the set-up files come from ${dir}, not from the checked release archive.`;
    expect(r.err.split("\n").filter((l) => l === line).length).toBe(2); // install-mac.sh and choibot
    expect(readFileSync(guestFile(m2, `${SETUP}/guest-setup.sh`), "utf8").endsWith("# test tree\n")).toBe(true);
    expect(state(m2).port).toBe(3101);
    expect(readFileSync(join(m2.cb, "bin/choibot-icon.png"))).toEqual(readFileSync(join(REPO, "src/app/apple-icon.png")));
    expect(opens(r.log)[0]).toMatch(/^open http:\/\/localhost:3101\/first-run#k=[A-Za-z0-9_-]{43}$/);
  }, T);
});

describe("install-mac.sh stops before it uses anything of a release that fails a check", () => {
  let mf: Mac;
  beforeAll(() => { mf = mac(); });
  const cases: [string, Rel, string][] = [
    ["one signature", { keys: ["release"] }, "The release index is not signed as the rule needs: 1 good of 2 needed. Nothing of the release was used."],
    ["one signer two times", { keys: ["owner", "owner"] }, "1 good of 2 needed"],
    ["a key that is not a signer", { keys: ["release", "other"] }, "1 good of 2 needed"],
    ["a changed archive", { tamper: (b) => { const c = Buffer.from(b); c[c.length - 1] ^= 1; return c; } }, "The release archive is not the one of the index (SHA-256). Nothing of the release was used."],
    ["a longer archive", { tamper: (b) => Buffer.concat([b, Buffer.from("x")]) }, "The release archive is not the one of the index (size). Nothing of the release was used."],
    ["an old index", { index: { expires: "2020-01-01T00:00:00Z" } }, "The release index expired on 2020-01-01T00:00:00Z."],
    ["a held release", { index: { hold: true } }, "The release is held"],
    ["a withdrawn release", { index: { revoke: [940, 941] } }, "The release 941 is withdrawn by its index."],
    ["another chip", { index: { arch: "aarch64" } }, "The release is for another chip; this Mac's Linux system is x86_64."],
    ["another system", { index: { os: "ubuntu-22.04" } }, "The release is not for Ubuntu 24.04."],
    ["no Mac part", { noMac: true }, "Release 941 has no Mac part (app/deploy/local/mac)."],
  ];
  it.each(cases)("%s", (_name, r, line) => {
    rmSync(mf.cb, { recursive: true, force: true });
    publish(mf, r);
    const x = run(mf, installScript(mf), []);
    expect(x.code).toBe(1);
    expect(x.err).toContain(line);
    expect(exists(join(mf.cb, "bin/choibot"))).toBe(false);
    expect(engineLines(x.log)).toEqual([]);
    expect(readdirSync(join(mf.cb, "release")).filter((f) => f.endsWith(".tar.gz") && f !== FILE)).toEqual([]);
    if (r.tamper) expect(exists(join(mf.cb, "release", FILE))).toBe(false);
  }, T);

  const step1: [string, Record<string, string>, string][] = [
    ["macOS 13", { FAKE_MACOS: "13.6" }, "ChoiBot needs macOS 14 or newer. This Mac has macOS 13.6."],
    ["4 GB of memory", { FAKE_MEM: String(4 * 1073741824) }, "ChoiBot needs 8 GB of memory. This Mac has 4 GB."],
    ["10 GB free", { FAKE_FREE_KB: String(10 * 1048576) }, "ChoiBot needs 15 GB free on the disk. This Mac has 10 GB free."],
    ["a long home path", { HOME: "/tmp/" + "h".repeat(70) }, "The path of your home folder is too long for the engine"],
  ];
  it.each(step1)("step 1 stops on %s", (_name, env, line) => {
    rmSync(mf.cb, { recursive: true, force: true });
    const x = run(mf, installScript(mf), [], { env });
    expect(x.code).toBe(1);
    expect(x.err).toContain(line);
    expect(x.out).not.toContain("2/5 Get Linux");
    expect(exists(mf.cb)).toBe(false);
  }, T);

  it("the signers and the index addresses of install-mac.sh are the ones of the repository", () => {
    const text = readFileSync(join(MAC, "install-mac.sh"), "utf8");
    const block = /<<'SIGNERS'\n([\s\S]*?)\nSIGNERS\n/.exec(text)?.[1];
    expect(`${block}\n`).toBe(readFileSync(join(LOCAL, "release-signers"), "utf8"));
    const lock = readFileSync(join(MAC, "engine.lock"), "utf8");
    for (const c of ["arm64", "x86_64"]) {
      const a = new RegExp(`^INDEX_URL_${c.toUpperCase()}=(.*)$`, "m").exec(text)?.[1];
      const b = new RegExp(`^index_url_${c}=(.*)$`, "m").exec(lock)?.[1];
      expect(a).toBeTruthy();
      expect(a).toBe(b);
    }
    expect(lock).toMatch(new RegExp(`^index_url_x86_64=https://${GH.replace(/\./g, "\\.")}/latest/download/index-v2\\.json$`, "m"));
    expect(lock).toMatch(/^index_url_arm64=https:\/\/github\.com\/Choibot\/choibot\/releases\/latest\/download\/index-v2-arm64\.json$/m);
  });
});

describe("the exit codes of guest-setup.sh", () => {
  // From the installed Mac with a set-up that is not done: `start` runs the set-up again.
  const again = (rcs: number[]) => {
    restore(m, snap);
    setState(m, { setup: "" });
    writeFileSync(join(m.fake, "setup-rcs"), rcs.map((n) => `${n}\n`).join(""));
    answers(m, [LINK, LINK, OPEN]);
    return choibot(m, ["start"]);
  };

  it("0: done, then the page", () => {
    const r = again([0]);
    expect(r.code).toBe(0);
    expect(state(m).setup).toBe("done");
    expect(opens(r.log)).toHaveLength(1);
    expect(runs(m)[0]).toContain(" --claim-hash ");
    // The person sees the steps; the installer's lines for a server go only to setup.log.
    expect(r.out).toContain("    [1/17] Checks before the set-up\n");
    expect(r.out).not.toMatch(/laptop/i);
    const log = join(m.cb, "setup.log");
    expect(readFileSync(log, "utf8")).toContain("        | From your laptop, now.\n");
    expect(statSync(log).mode & 0o777).toBe(0o600);
  }, T);

  it("3: the Linux system starts again and the set-up runs again, then the page", () => {
    const r = again([3, 0]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("The Linux system starts again, and the set-up goes on.");
    expect(engineLines(r.log)).toEqual(["limactl stop choibot", "limactl start --tty=false choibot"]);
    const rs = runs(m);
    expect(rs).toHaveLength(2);
    expect(rs[0]).toBe(rs[1]); // the same options, the same claim
    expect(r.log.findIndex((l) => l.startsWith("open "))).toBeGreaterThan(r.log.findLastIndex((l) => l.includes("/guest-setup.sh ")));
    expect(state(m).setup).toBe("done");
  }, T);

  const fails: [string, number[], string, string, string][] = [
    ["1: stop with the script's line", [1], "✖ The data disk is not mounted at /mnt/lima-choibot-data.", `The set-up stopped (code 1). The page is not opened. Its log: ${ME} logs setup`, ""],
    ["4: stop with the script's line", [4], "✖ The set-up is done, but the first start was refused: the claim is too old", `The page is not opened. Run "${ME} repair" to try again. Or pair with a code ("${ME} pair"), then run "${ME} start" one time.`, "refused"],
    ["2: a wrong option", [2], "✖ The set-up got a wrong option (a fault of this command).", "", ""],
    ["3 three times", [3, 3, 3], "✖ Start the guest again, then run this again.", "The set-up stopped (code 3).", ""],
  ];
  it.each(fails)("%s, and the page is never opened", (_name, rcs, line, hint, setup) => {
    const r = again(rcs);
    expect(r.code).toBe(1);
    expect(r.err.split("\n").filter((l) => l.startsWith("✖ "))).toEqual([line]);
    if (hint) expect(r.err).toContain(hint);
    // A stop of the script shows its last lines (a refused first start needs none).
    if (rcs[0] === 1) expect(r.out).toContain("  The last lines of the set-up:\n    [1/17] Checks before the set-up\n");
    expect(opens(r.log)).toEqual([]);
    expect(state(m).setup).toBe(setup);
    expect(runs(m)).toHaveLength(rcs.length);
    // A Linux system with no done set-up is never opened.
    const o = choibot(m, ["open"]);
    expect(o.code).toBe(1);
    expect(o.err).toContain("✖ The set-up of ChoiBot is not done.");
    expect(opens(o.log)).toEqual([]);
  }, T);

  // After exit 4 the person pairs a device with a pairing code: the next run sends no claim
  // (the guest refuses a claim on a console with a paired device), ends with 0 and opens the page.
  it.each([["start"], ["repair"]])("4, then a pairing by code: %s ends with no claim", (verb) => {
    again([4]);
    expect(state(m).setup).toBe("refused");
    expect(exists(join(m.cb, "claim"))).toBe(true);
    expect(choibot(m, ["status"]).out).toContain(`The set-up is done, but the first start was refused. Run: ${ME} repair`);
    writeFileSync(join(m.fake, "setup-rcs"), "0\n");
    rmSync(join(m.fake, "setup-runs"), { force: true });
    // repair asks one time before the set-up; then the console starts (no answer, two times).
    answers(m, verb === "repair" ? [OPEN, "none", "none", OPEN] : ["none", "none", OPEN]);
    const r = choibot(m, [verb]);
    expect(r.code).toBe(0);
    const rs = runs(m);
    expect(rs).toHaveLength(1);
    expect(rs[0]).not.toContain("--claim-hash");
    expect(state(m).setup).toBe("done");
    expect(exists(join(m.cb, "claim"))).toBe(false);
    expect(opens(r.log)).toEqual(["open http://localhost:3100/"]);
  }, T);

  it("4, and still no device: start sends the kept claim, and a failed run keeps \"refused\"", () => {
    again([4]);
    const kept = readFileSync(join(m.cb, "claim"), "utf8");
    writeFileSync(join(m.fake, "setup-rcs"), "1\n");
    rmSync(join(m.fake, "setup-runs"), { force: true });
    answers(m, [LOCKED]);
    const r = choibot(m, ["start"]);
    expect(r.code).toBe(1);
    expect(runs(m)[0]).toContain(` --claim-hash ${createHash("sha256").update(kept).digest("hex")}`);
    expect(readFileSync(join(m.cb, "claim"), "utf8")).toBe(kept);
    expect(state(m).setup).toBe("refused");
  }, T);

  it("4, and still no device: repair sends a new claim", () => {
    again([4]);
    const old = readFileSync(join(m.cb, "claim"), "utf8");
    writeFileSync(join(m.fake, "setup-rcs"), "0\n");
    rmSync(join(m.fake, "setup-runs"), { force: true });
    answers(m, [LOCKED, LOCKED, LINK, LINK, OPEN]);
    const r = choibot(m, ["repair"]);
    expect(r.code).toBe(0);
    const rs = runs(m);
    expect(rs).toHaveLength(1);
    expect(rs[0]).toContain(" --claim-hash ");
    expect(rs[0]).not.toContain(createHash("sha256").update(old).digest("hex"));
    expect(state(m).setup).toBe("done");
  }, T);
});

describe("text of the Linux system on this terminal", () => {
  // ESC, CR, BEL and a C1 control (U+009B, a CSI for some terminals) go; tab and UTF-8 text stay.
  const raw = "A \x1b[31mred\x1b[0m line\r with é ✖\t\x07and \u009b C1";
  const clean = "A [31mred[0m line with é ✖\tand  C1";
  const controls = /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/;

  it("the step lines, the last lines of the set-up and the stop line", () => {
    restore(m, snap);
    writeFileSync(join(m.fake, "setup-extra"), `[2/17] ${raw}\n✖ Stop: ${raw}\n`);
    writeFileSync(join(m.fake, "setup-rcs"), "1\n");
    const r = choibot(m, ["repair"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`    [2/17] ${clean}\n`);
    expect(r.out).toContain(`The last lines of the set-up:\n    [1/17] Checks before the set-up\n`);
    expect(r.err.split("\n")[0]).toBe(`✖ Stop: ${clean}`);
    expect(r.all).not.toMatch(controls);
  }, T);

  it("logs setup and logs console", () => {
    restore(m, snap);
    writeFileSync(join(m.fake, "guest-log"), `${raw}\n`);
    for (const v of [["logs", "setup"], ["logs"]]) {
      const r = choibot(m, v);
      expect(r.code).toBe(0);
      expect(r.out).toBe(`${clean}\n`);
    }
  }, T);
});

describe("stop, status, open", () => {
  it("stop stops the engine and the caffeinate of this tool", () => {
    restore(m, snap);
    choibot(m, ["set", "awake", "on"]);
    const pid = readFileSync(join(m.cb, "awake.pid"), "utf8").trim();
    expect(waitFor(() => caffeinated(m).includes(`caffeinate -i -s -w 4242 (${pid})`))).toBe(true);
    const r = choibot(m, ["stop"]);
    expect(r.code).toBe(0);
    expect(engineLines(r.log)).toEqual(["limactl stop choibot"]);
    expect(r.out).toContain(`ChoiBot is stopped. To start it: ${ME} start`);
    expect(waitFor(() => caffeinated(m).includes(`ended ${pid}`))).toBe(true);
    expect(exists(join(m.cb, "awake.pid"))).toBe(false);
    const s = choibot(m, ["status"]);
    expect(s.out).toContain(`ChoiBot is stopped. To start it: ${ME} start`);
  }, T);

  it("status shows the state and the settings", () => {
    restore(m, snap);
    const r = choibot(m, ["status"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe([
      "  ChoiBot runs: http://localhost:3100",
      "  CPUs: 4. Memory: 8 GiB. Ports on this Mac: the console's port only. Keep awake: on.",
      "  Engine: Lima 2.3.0.", ""].join("\n"));
  }, T);

  it("open opens the page; a stopped ChoiBot is not opened", () => {
    restore(m, snap);
    answers(m, [OPEN]);
    const r = choibot(m, ["open"]);
    expect(r.code).toBe(0);
    expect(opens(r.log)).toEqual(["open http://localhost:3100/"]);
    expect(r.out).toContain("ChoiBot is open: http://localhost:3100");
    choibot(m, ["stop"]);
    const s = choibot(m, ["open"]);
    expect(s.code).toBe(1);
    expect(s.err).toContain("✖ ChoiBot is stopped.");
  }, T);

  it("open with no paired device shows the page and the pairing hint", () => {
    restore(m, snap);
    answers(m, [LOCKED]);
    const r = choibot(m, ["open"]);
    expect(r.code).toBe(0);
    expect(opens(r.log)).toEqual(["open http://localhost:3100/"]);
    expect(r.out).toContain(`No device is paired yet. For a pairing code, run: ${ME} pair`);
  }, T);
});

describe("another program on the console's port", () => {
  it("a program on [::1] of the port: the page is not opened", () => {
    restore(m, snap);
    writeFileSync(join(m.fake, "listen"), "[::1]:3100\n");
    answers(m, [OPEN]);
    const r = choibot(m, ["open"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Another program listens on port 3100 of this Mac: a program on [::1]:3100.");
    expect(r.err).toContain(`Your browser could open that program in place of ChoiBot. Stop it, then run: ${ME} open`);
    expect(opens(r.log)).toEqual([]);
  }, T);

  it("a program that starts on [::1] during the wait: the claim link is not opened", () => {
    restore(m, snap);
    writeFileSync(join(m.cb, "claim"), "a-claim-value\n");
    answers(m, ["v6", LINK]);
    const r = choibot(m, ["open"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Another program listens on port 3100 of this Mac: a program on [::1]:3100.");
    expect(opens(r.log)).toEqual([]);
  }, T);

  it("a program of this user on the port (lsof): the page is not opened; the engine itself is fine", () => {
    restore(m, snap);
    answers(m, [OPEN]);
    writeFileSync(join(m.fake, "lsof"), "p999\ncnc\n");
    const r = choibot(m, ["open"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Another program listens on port 3100 of this Mac: nc (process 999).");
    writeFileSync(join(m.fake, "lsof"), "p4242\nclimactl\n");
    const s = choibot(m, ["open"]);
    expect(s.code).toBe(0);
    expect(opens(s.log)).toEqual(["open http://localhost:3100/"]);
  }, T);

  it("start: a port in use stops the start", () => {
    restore(m, snap);
    choibot(m, ["stop"]);
    writeFileSync(join(m.fake, "listen"), "127.0.0.1:3100\n");
    const r = choibot(m, ["start"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Another program listens on port 3100 of this Mac: ChoiBot needs it.");
    expect(engineLines(r.log)).toEqual([]);
  }, T);
});

describe("set", () => {
  const yaml = () => readFileSync(join(m.cb, "lima/choibot/lima.yaml"), "utf8");

  it("cpus, memory and ports go into the stopped Linux system's file", () => {
    restore(m, snap);
    choibot(m, ["stop"]);
    let r = choibot(m, ["set", "cpus", "2"]);
    expect(r.code).toBe(0);
    expect(engineLines(r.log)).toEqual([`limactl validate ${m.cb}/choibot.new.yaml`]);
    expect(r.out).toContain("The new settings are in force.");
    expect(yaml()).toMatch(/^cpus: 2$/m);
    r = choibot(m, ["set", "memory", "6"]);
    expect(yaml()).toMatch(/^memory: "6GiB"$/m);
    r = choibot(m, ["set", "ports", "3000,5173"]);
    expect(yaml()).toContain('- guestPort: 3000\n  hostPort: 3000\n  hostIP: "127.0.0.1"\n- guestPort: 5173\n  hostPort: 5173\n  hostIP: "127.0.0.1"\n');
    r = choibot(m, ["set", "ports", "all"]);
    expect(yaml()).toContain('- guestPortRange: [1024, 65535]\n  hostPortRange: [1024, 65535]\n  hostIP: "127.0.0.1"\n');
    expect(yaml()).not.toContain("guestPort: 3000");
    r = choibot(m, ["set", "ports", "off"]);
    expect(yaml()).not.toContain("[1024, 65535]");
    expect(state(m)).toMatchObject({ cpus: 2, memory: 6, ports: "off" });
    // The same value again: no new file.
    r = choibot(m, ["set", "ports", "off"]);
    expect(engineLines(r.log)).toEqual([]);
  }, T);

  // state.json is read again by each run of the command: a list of ports (with commas) must last.
  it("a list of ports lasts: a new run reads it back, and its own save keeps it", () => {
    restore(m, snap);
    choibot(m, ["stop"]);
    expect(choibot(m, ["set", "ports", "3000,5173"]).code).toBe(0);
    expect(state(m).ports).toBe("3000,5173");
    expect(choibot(m, ["status"]).out).toContain("Ports on this Mac: the console's port and 3000,5173.");
    expect(choibot(m, ["set", "cpus", "2"]).code).toBe(0);
    expect(state(m)).toMatchObject({ cpus: 2, ports: "3000,5173" });
    expect(yaml()).toContain('- guestPort: 3000\n  hostPort: 3000\n  hostIP: "127.0.0.1"\n- guestPort: 5173\n');
  }, T);

  it("a ports value of another form in state.json counts as off", () => {
    restore(m, snap);
    for (const v of ["3*", "3000,,4000", "03000", "3000 4000", "all,3000"]) {
      setState(m, { ports: v });
      expect(choibot(m, ["status"]).out).toContain("Ports on this Mac: the console's port only.");
    }
  }, T);

  it("a running Linux system gets the settings at its next start", () => {
    restore(m, snap);
    const r = choibot(m, ["set", "cpus", "3"]);
    expect(r.out).toContain(`The change takes effect at the next start (${ME} stop, then ${ME} start).`);
    expect(engineLines(r.log)).toEqual([]);
    expect(yaml()).toMatch(/^cpus: 4$/m);
    choibot(m, ["stop"]);
    answers(m, [OPEN]);
    const s = choibot(m, ["start"]);
    expect(s.code).toBe(0);
    expect(engineLines(s.log)).toEqual([`limactl validate ${m.cb}/choibot.new.yaml`, "limactl start --tty=false choibot"]);
    expect(yaml()).toMatch(/^cpus: 3$/m);
  }, T);

  it("awake on, power and off", () => {
    restore(m, snap);
    let r = choibot(m, ["set", "awake", "power"]);
    const pid = readFileSync(join(m.cb, "awake.pid"), "utf8").trim();
    expect(waitFor(() => caffeinated(m).includes(`caffeinate -s -w 4242 (${pid})`))).toBe(true);
    expect(r.out).toContain(`ChoiBot keeps this Mac awake while its lid is open and it is on power. To turn this off: ${ME} set awake off`);
    r = choibot(m, ["set", "awake", "off"]);
    expect(waitFor(() => caffeinated(m).includes(`ended ${pid}`))).toBe(true);
    expect(exists(join(m.cb, "awake.pid"))).toBe(false);
    expect(r.out).toContain(`This Mac can sleep by itself (ChoiBot does not keep it awake). To change this: ${ME} set awake on`);
    expect(state(m).awake).toBe("off");
    // At the next start: no caffeinate.
    choibot(m, ["stop"]);
    const n = caffeinated(m).length;
    answers(m, [OPEN]);
    choibot(m, ["start"]);
    expect(exists(join(m.cb, "awake.pid"))).toBe(false);
    expect(caffeinated(m).length).toBe(n);
  }, T);

  const wrong: string[][] = [
    ["cpus", "0"], ["cpus", "9"], ["cpus", "x"], ["memory", "1"], ["memory", "15"], ["ports", "3100"], ["ports", "80"],
    ["ports", "3000,,4000"], ["ports", ",3000"], ["ports", "3000,"], ["ports", "a"],
    ["ports", "3*"], ["ports", "1000"], ["ports", "03000"], ["ports", "3000 4000"], ["ports", "3000\n4000"], ["ports", "70000"], ["awake", "yes"], ["colour", "1"], ["cpus"],
  ];
  it.each(wrong)("a wrong value ends with 2: set %s %s", (...args) => {
    restore(m, snap);
    const before = readFileSync(join(m.cb, "state.json"), "utf8");
    const r = choibot(m, ["set", ...args.filter((a) => a !== undefined)]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`"${ME} help" shows the commands.`);
    expect(readFileSync(join(m.cb, "state.json"), "utf8")).toBe(before);
  }, T);
});

describe("the other verbs", () => {
  it("an unknown verb goes to the console's own command in the Linux system", () => {
    restore(m, snap);
    const r = choibot(m, ["pair", "--code"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("console: pair --code\n");
    expect(r.log).toEqual([
      `${GSH} sudo runuser -u choibot -- env -i HOME=/home/choibot USER=choibot LOGNAME=choibot SHELL=/bin/bash LANG=C.UTF-8 PATH=/home/choibot/.local/bin:/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/1950 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1950/bus /opt/choibot/bin/choibot pair --code`,
    ]);
    choibot(m, ["stop"]);
    const s = choibot(m, ["pair"]);
    expect(s.code).toBe(1);
    expect(s.err).toContain("✖ ChoiBot is stopped.");
  }, T);

  it("logs, shell and free-disk", () => {
    restore(m, snap);
    expect(choibot(m, ["logs"]).log).toEqual([`${GSH} sudo journalctl --no-pager -n 100 _SYSTEMD_USER_UNIT=choibot.service`]);
    expect(choibot(m, ["logs", "setup"]).log).toEqual([`${GSH} sudo tail -n 100 /var/log/choibot-guest-setup.log`]);
    writeFileSync(join(m.cb, "lima/choibot/ha.stderr.log"), "a line of the engine\n");
    expect(choibot(m, ["logs", "engine"]).out).toContain("a line of the engine");
    expect(choibot(m, ["logs", "other"]).code).toBe(2);
    expect(choibot(m, ["shell"]).log).toEqual([`${GSH} sudo -iu choibot`]);
    const f = choibot(m, ["free-disk"]);
    expect(f.code).toBe(0);
    expect(f.log).toEqual([`${GSH} sudo fstrim -a`]);
    expect(f.out).toMatch(/ChoiBot takes [0-9.]+ GB of this Mac's disk \(before: [0-9.]+ GB\)\./);
  }, T);

  it("repair on a paired console: no claim goes in", () => {
    restore(m, snap);
    answers(m, [OPEN]);
    const r = choibot(m, ["repair"]);
    expect(r.code).toBe(0);
    expect(engineLines(r.log)).toEqual([]);
    expect(runs(m)).toEqual([`${SETUP}/guest-setup.sh --engine lima --release-index ${INDEX_URL} --port 3100 --data-disk /mnt/lima-choibot-data`]);
    expect(opens(r.log)).toEqual(["open http://localhost:3100/"]);
  }, T);

  it("repair on a console with no device and no open link: a new claim link", () => {
    restore(m, snap);
    answers(m, [LOCKED, LINK, LINK, OPEN]);
    const r = choibot(m, ["repair"]);
    expect(r.code).toBe(0);
    const link = opens(r.log)[0] ?? "";
    const v = /#k=(.*)$/.exec(link)?.[1] ?? "";
    expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(v).not.toBe(secret);
    expect(runs(m)[0]).toContain(` --claim-hash ${hash(v)}`);
    expect(exists(join(m.cb, "claim"))).toBe(false);
  }, T);

  it("repair of a stopped Linux system starts it", () => {
    restore(m, snap);
    choibot(m, ["stop"]);
    answers(m, [OPEN]);
    const r = choibot(m, ["repair"]);
    expect(r.code).toBe(0);
    expect(engineLines(r.log)).toEqual(["limactl stop -f choibot", "limactl start --tty=false choibot"]);
  }, T);

  it("update takes the files of the checked archive", () => {
    restore(m, snap);
    writeFileSync(join(m.cb, "bin/choibot.yaml"), "# old\n");
    const r = choibot(m, ["update"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("This command is at release 941.");
    for (const f of ["choibot", "choibot.yaml", "engine.lock", "make-launcher.sh", "com.choibot.vm.plist"]) {
      expect(readFileSync(join(m.cb, "bin", f), "utf8")).toBe(readFileSync(join(rel.src, "mac", f), "utf8"));
    }
    expect(mode(join(m.cb, "bin/choibot"))).toBe(0o755);
    expect(exists(join(m.cb, "bin/ChoiBot-window"))).toBe(false);
    expect(engineLines(r.log)).toEqual([]);
  }, T);

  it("start --at-login: only a Linux system with a done set-up starts, with no browser", () => {
    restore(m, snap);
    choibot(m, ["stop"]);
    let r = choibot(m, ["start", "--at-login"]);
    expect(r.code).toBe(0);
    expect(engineLines(r.log)).toEqual(["limactl start --tty=false choibot"]);
    expect(opens(r.log)).toEqual([]);
    expect(r.out).not.toContain("Open ChoiBot");
    choibot(m, ["stop"]);
    setState(m, { setup: "" });
    r = choibot(m, ["start", "--at-login"]);
    expect(r.code).toBe(0);
    expect(r.log).toEqual([]);
  }, T);

  it("a wrong option of start ends with 2", () => {
    restore(m, snap);
    const r = choibot(m, ["start", "--bogus"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("✖ Unknown option of start: --bogus");
  }, T);

  it("help shows one line per verb", () => {
    const r = run(m, join(MAC, "choibot"), ["help"]);
    const lines = r.out.split("\n").filter(Boolean);
    expect(lines).toHaveLength(12);
    for (const l of lines) expect(l).toMatch(/^ {3}choibot /);
    for (const v of ["start", "stop", "status", "open", "update", "set", "free-disk", "repair", "logs", "shell", "remove"]) {
      expect(lines.some((l) => l.startsWith(`   choibot ${v} `))).toBe(true);
    }
  });
});

describe("remove", () => {
  const ours = () => ({
    launcher: exists(join(m.home, "Applications/ChoiBot.app")),
    plist: exists(join(m.home, "Library/LaunchAgents/com.choibot.vm.plist")),
    vm: exists(join(m.cb, "lima/choibot")),
  });
  const theirs = () => {
    expect(readFileSync(join(m.home, ".lima/default/lima.yaml"), "utf8")).toBe("# the user's own\n");
    expect(exists(join(m.home, "Applications/Other.app/Contents/Info.plist"))).toBe(true);
  };
  const uid = process.getuid?.() ?? 0;

  it("keep the data: the data disk stays in ~/.choibot/data, all else goes", () => {
    restore(m, snap);
    const r = choibot(m, ["remove"], { input: "y\n" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Keep your data?");
    expect(r.log).toEqual([`launchctl bootout gui/${uid}/com.choibot.vm`, "defaults delete com.choibot.launcher", "limactl stop -f choibot", "limactl delete -f choibot"]);
    expect(readdirSync(m.cb)).toEqual(["data"]);
    const kept = readdirSync(join(m.cb, "data"));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^choibot-data-\d{8}-\d{6}$/);
    expect(readFileSync(join(m.cb, "data", kept[0], "datadisk"), "utf8")).toBe("data\n");
    expect(ours()).toEqual({ launcher: false, plist: false, vm: false });
    expect(r.out).toContain("Kept: your data in ~/.choibot/data");
    theirs();
  }, T);

  it("do not keep the data: ~/.choibot goes", () => {
    restore(m, snap);
    const r = choibot(m, ["remove"], { input: "n\n" });
    expect(r.code).toBe(0);
    expect(r.log).toEqual([`launchctl bootout gui/${uid}/com.choibot.vm`, "defaults delete com.choibot.launcher", "limactl stop -f choibot", "limactl delete -f choibot"]);
    expect(exists(m.cb)).toBe(false);
    expect(ours()).toEqual({ launcher: false, plist: false, vm: false });
    expect(r.out).not.toContain("earlier remove");
    theirs();
    // A second remove finds nothing.
    const s = run(m, join(MAC, "choibot"), ["remove"]);
    expect(s.code).toBe(0);
    expect(s.out).toContain("ChoiBot is not on this Mac.");
  }, T);

  it("n with data of an earlier remove: the question says that it goes too; the app being made goes", () => {
    restore(m, snap);
    mkdirSync(join(m.cb, "data/choibot-data-20261201-101010"), { recursive: true });
    mkdirSync(join(m.home, "Applications/.ChoiBot.app.new/Contents"), { recursive: true });
    const r = choibot(m, ["remove"], { input: "n\n" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("  ~/.choibot/data holds data kept by an earlier remove. With the answer n, it goes too.\nKeep your data?");
    expect(exists(m.cb)).toBe(false);
    expect(exists(join(m.home, "Applications/.ChoiBot.app.new"))).toBe(false);
    theirs();
  }, T);

  it.each([["another answer", "maybe\n"], ["no answer", ""]])("%s: nothing is removed", (_name, input) => {
    restore(m, snap);
    const r = choibot(m, ["remove"], { input });
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Answer y or n. Nothing was removed.");
    expect(r.log).toEqual([]);
    expect(ours()).toEqual({ launcher: true, plist: true, vm: true });
    expect(exists(join(m.cb, "bin/choibot"))).toBe(true);
  }, T);

  // The same exact match as make-launcher.sh: <string>com.choibot.launcher</string>. The web data
  // of our id stays too: nothing of an app that is not ours goes.
  it.each([["org.example.other"], ["com.choibot.launcher.other"]])("an app named ChoiBot.app with the id %s stays, and so does the web data", (id) => {
    restore(m, snap);
    writeFileSync(join(m.home, "Applications/ChoiBot.app/Contents/Info.plist"), `<string>${id}</string>\n`);
    webData(m.home, WEB);
    const r = choibot(m, ["remove"], { input: "n\n" });
    expect(r.code).toBe(0);
    expect(exists(join(m.home, "Applications/ChoiBot.app/Contents/Info.plist"))).toBe(true);
    for (const p of WEB) expect(exists(join(m.home, p))).toBe(true);
    expect(r.log.filter((l) => l.startsWith("defaults "))).toEqual([]);
    // Its programs are not looked for: nothing of an app that is not ours stops.
    expect(exists(join(m.fake, "ps.log"))).toBe(false);
  }, T);

  // The web data that macOS keeps for the window app: the 7 places of our id, each by its full name.
  it.each([["y"], ["n"]])("answer %s: the web data of the window app goes; the places of another id stay", (answer) => {
    restore(m, snap);
    webData(m.home, [...WEB, ...WEB_OTHER]);
    const r = choibot(m, ["remove"], { input: `${answer}\n` });
    expect(r.code).toBe(0);
    expect(r.log).toContain("defaults delete com.choibot.launcher");
    for (const p of WEB) expect(exists(join(m.home, p))).toBe(false);
    for (const p of WEB_OTHER) expect(readFileSync(join(m.home, p, /\.(plist|binarycookies)$/.test(p) ? "" : "data"), "utf8")).toBe("made-up web data\n");
    // All that stays in the home folder: the user's own files, the other id's places and the kept data.
    const left = files(m.home).map((f) => relative(m.home, f))
      .filter((f) => ![".lima/", "Applications/Other.app/", ".choibot/data/", ...WEB_OTHER].some((p) => f.startsWith(p)));
    expect(left).toEqual([]);
    theirs();
  }, T);

  // The window app can still run (Cmd+W does not quit it): remove stops it before its files go. The
  // made-up ps names real programs of this test: the one with the app's exact path stops; the ones
  // with another path run on.
  const PS = `ps -U ${uid} -o pid= -o comm=\n`;
  const REMOVED = "Keep your data? Your projects, the agents and their work stay in a disk file on this Mac. [y/n] " +
    "  Removed: ChoiBot, its Linux system with all its data, its engine, ChoiBot.app and the start at log-in.\n";
  const sleeper = (script = "exec /bin/sleep 60") => spawn("bash", ["-c", script], { stdio: "ignore" });
  // The signal that ended the program, or "runs" when it still runs after 5 s.
  const ended = (p: ReturnType<typeof spawn>) => new Promise<string | null>((done) => {
    if (p.exitCode !== null || p.signalCode !== null) return done(p.signalCode);
    const t = setTimeout(() => done("runs"), 5000);
    p.once("exit", (_code, signal) => { clearTimeout(t); done(signal); });
  });
  const alive = (p: ReturnType<typeof spawn>) => { try { process.kill(p.pid ?? 0, 0); return p.exitCode === null && p.signalCode === null; } catch { return false; } };

  it("a running window app stops (TERM) before its files go; programs of other paths run on", async () => {
    restore(m, snap);
    const prog = join(m.home, "Applications/ChoiBot.app/Contents/MacOS/ChoiBot");
    const ours = sleeper(), other = sleeper(), near = sleeper();
    try {
      writeFileSync(join(m.fake, "ps"), [
        `  ${ours.pid} ${prog}`, `  ${other.pid} /Applications/ChoiBot.app/Contents/MacOS/ChoiBot`, `${near.pid} ${prog}2`, "",
      ].join("\n"));
      const r = choibot(m, ["remove"], { input: "n\n" });
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.out).toBe(REMOVED);
      expect(readFileSync(join(m.fake, "ps.log"), "utf8")).toBe(PS);
      expect(await ended(ours)).toBe("SIGTERM");
      expect(alive(other)).toBe(true);
      expect(alive(near)).toBe(true);
      expect(exists(join(m.home, "Applications/ChoiBot.app"))).toBe(false);
    } finally {
      for (const p of [ours, other, near]) p.kill("SIGKILL");
    }
  }, T);

  it("a window app that does not end on TERM gets KILL after the wait", async () => {
    restore(m, snap);
    const prog = join(m.home, "Applications/ChoiBot.app/Contents/MacOS/ChoiBot");
    const ready = join(m.T, "deaf.ready");
    rmSync(ready, { force: true });
    const deaf = sleeper(`trap '' TERM; : >"${ready}"; while :; do /bin/sleep 0.2; done`);
    try {
      expect(waitFor(() => exists(ready))).toBe(true);
      writeFileSync(join(m.fake, "ps"), `${deaf.pid} ${prog}\n`);
      const r = choibot(m, ["remove"], { input: "n\n" });
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(await ended(deaf)).toBe("SIGKILL");
    } finally {
      deaf.kill("SIGKILL");
    }
  }, T);

  it.each([["no program", ""], ["only programs of other paths", "  1 /sbin/launchd\n  2 /Applications/Safari.app/Contents/MacOS/Safari\n"]])("no running window app (%s): no error and no other output", (_name, lines) => {
    restore(m, snap);
    if (lines) writeFileSync(join(m.fake, "ps"), lines);
    const r = choibot(m, ["remove"], { input: "n\n" });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toBe(REMOVED);
    expect(readFileSync(join(m.fake, "ps.log"), "utf8")).toBe(PS);
    expect(exists(m.cb)).toBe(false);
  }, T);

  it("no ChoiBot.app (deleted by hand): the web data of our id goes too", () => {
    restore(m, snap);
    rmSync(join(m.home, "Applications/ChoiBot.app"), { recursive: true });
    webData(m.home, WEB);
    const r = choibot(m, ["remove"], { input: "n\n" });
    expect(r.code).toBe(0);
    expect(r.log).toContain("defaults delete com.choibot.launcher");
    for (const p of WEB) expect(exists(join(m.home, p))).toBe(false);
  }, T);
});

describe("the launcher's program", () => {
  it("a stop line with quotes goes to the alert as an argument, not into the source of the script", () => {
    restore(m, snap);
    const line = `The "made-up" stop line: it's \\ here, "end"`;
    writeFileSync(join(m.T, "stop-line"), `a line before\n✖ ${line}\n`);
    writeFileSync(join(m.cb, "bin/choibot"), `#!/bin/bash\ncat "${join(m.T, "stop-line")}" >&2\nexit 1\n`);
    const r = run(m, join(m.home, "Applications/ChoiBot.app/Contents/MacOS/ChoiBot"), []);
    expect(r.code).toBe(1);
    expect(r.log).toEqual([
      `osascript -e on run argv -e display alert (item 1 of argv) message (item 2 of argv) giving up after 600 -e end run ChoiBot did not start. ${line}`,
    ]);
  }, T);
});

describe("make-launcher.sh: the window app, else the launcher of today", () => {
  const M1 = "ChoiBot opens in your browser: its own window could not be made on this Mac.";
  const M2 = "  The app: ~/Applications/ChoiBot.app (ChoiBot in its own window).";
  const TODAY = "  The launcher: ~/Applications/ChoiBot.app (one click starts ChoiBot and opens its page).";
  const NEW = () => join(m.home, "Applications/.ChoiBot.app.new");
  const app = (p: string) => join(m.home, "Applications/ChoiBot.app/Contents", p);
  // The keys of Info.plist with the first line of each value (the keys of an inner dict too).
  const keys = () => {
    const l = readFileSync(app("Info.plist"), "utf8").split("\n").map((t) => t.trim());
    return Object.fromEntries(l.flatMap((t, k) => { const x = /^<key>(.*)<\/key>$/.exec(t); return x ? [[x[1], l[k + 1]]] : []; }));
  };
  const HEAD = {
    CFBundleIdentifier: "<string>com.choibot.launcher</string>", CFBundleName: "<string>ChoiBot</string>",
    CFBundleDisplayName: "<string>ChoiBot</string>", CFBundleExecutable: "<string>ChoiBot</string>",
    CFBundleIconFile: "<string>ChoiBot</string>", CFBundlePackageType: "<string>APPL</string>",
    LSMinimumSystemVersion: "<string>14.0</string>",
  };
  const ones = (log: string[]) => log.filter((l) => /^(codesign|ChoiBot-window) /.test(l));
  // The launcher of today: the script app of version 1, and the app being made is gone.
  const todays = (r: ReturnType<typeof run>) => {
    expect(r.code).toBe(0);
    expect(keys()).toEqual({ ...HEAD, CFBundleShortVersionString: "<string>1</string>", CFBundleVersion: "<string>1</string>", LSUIElement: "<true/>" });
    expect(readFileSync(app("MacOS/ChoiBot"), "utf8")).toMatch(/^#!\/bin\/bash\n# ChoiBot\.app: starts the Linux system of ChoiBot/);
    expect(mode(app("MacOS/ChoiBot"))).toBe(0o755);
    expect(readFileSync(app("Resources/ChoiBot.icns"), "utf8")).toBe("made-up icns\n");
    expect(r.out.split("\n")).toContain(TODAY);
    expect(r.out).not.toContain(M2);
    expect(exists(NEW())).toBe(false);
  };

  it("makes the window app when the program starts", () => {
    restore(m, snap);
    const prog = windowProgram(m);
    const r = makeLauncher(m);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(keys()).toEqual({
      ...HEAD, CFBundleShortVersionString: "<string>2</string>", CFBundleVersion: "<string>2</string>",
      NSPrincipalClass: "<string>NSApplication</string>", NSHighResolutionCapable: "<true/>",
      NSAppTransportSecurity: "<dict>", NSAllowsLocalNetworking: "<true/>", ChoiBotWindow: "<string>2</string>",
    });
    expect(readFileSync(app("Info.plist"), "utf8")).toContain("  <key>ChoiBotWindow</key>\n  <string>2</string>\n");
    expect(readFileSync(app("MacOS/ChoiBot"))).toEqual(readFileSync(prog));
    expect(mode(app("MacOS/ChoiBot"))).toBe(0o755);
    expect(readFileSync(app("Resources/ChoiBot.icns"), "utf8")).toBe("made-up icns\n");
    // The signature comes first: the check runs the signed program in the app being made.
    expect(ones(r.log)).toEqual([`codesign --force --sign - ${NEW()}`, "ChoiBot-window --check"]);
    expect(r.out.split("\n")).toContain(M2);
    expect(r.out).not.toContain(TODAY);
    expect(exists(NEW())).toBe(false);
  }, T);

  it.each([["exits 1", "exit 1"], ["prints another line", 'echo "ChoiBot window 1"']])("keeps the launcher of today when the program %s", (_name, body) => {
    restore(m, snap);
    windowProgram(m, body);
    const r = makeLauncher(m);
    todays(r);
    expect(r.err.split("\n")).toContain(M1);
    expect(r.out).not.toContain(M1);
  }, T);

  it("keeps the launcher of today when the signature fails; the program does not run", () => {
    restore(m, snap);
    windowProgram(m);
    const r = makeLauncher(m, { env: { FAKE_CODESIGN_RC: "1" } });
    todays(r);
    expect(r.err.split("\n")).toContain(M1);
    expect(ones(r.log)).toEqual([`codesign --force --sign - ${NEW()}`]);
  }, T);

  it("keeps the launcher of today when the program hangs: the check stops after 10 s", () => {
    restore(m, snap);
    const pid = join(m.T, "hang.pid");
    windowProgram(m, `echo $$ >"${pid}"\nexec /bin/sleep 60`);
    const t0 = Date.now();
    const r = makeLauncher(m);
    const took = Date.now() - t0;
    todays(r);
    expect(r.err.split("\n")).toContain(M1);
    expect(took).toBeGreaterThanOrEqual(8_000);
    expect(took).toBeLessThan(15_000);
    // The check is stopped, not left to run.
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
  }, T);

  it("no program (a release of before): the launcher of today, no M1, no signature", () => {
    restore(m, snap);
    const r = makeLauncher(m);
    todays(r);
    expect(r.err).toBe("");
    expect(ones(r.log)).toEqual([]);
  }, T);

  it("an app of this name with another id stays; the program is not copied, signed or run", () => {
    restore(m, snap);
    windowProgram(m);
    writeFileSync(app("Info.plist"), "<string>org.example.other</string>\n");
    const r = makeLauncher(m);
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not the launcher of ChoiBot: it stays as it is.");
    expect(readFileSync(app("Info.plist"), "utf8")).toBe("<string>org.example.other</string>\n");
    expect(r.log).toEqual([]);
    expect(exists(NEW())).toBe(false);
  }, T);
});

describe("the window app: start --app, and open", () => {
  const APP = () => join(m.home, "Applications/ChoiBot.app");
  const CLAIM = "made-up-claim-value-of-this-mac-0123456789";
  const last = (out: string) => out.trimEnd().split("\n").at(-1);
  // Any command of the made-up open (a browser or an app).
  const anyOpen = (log: string[]) => log.filter((l) => /^open( |$)/.test(l));
  const windowApp = () => { windowProgram(m); expect(makeLauncher(m).code).toBe(0); };

  it("start --app starts the Linux system, prints the claim link as the last line and opens nothing", () => {
    restore(m, snap);
    windowApp();
    choibot(m, ["stop"]);
    writeFileSync(join(m.cb, "claim"), CLAIM);
    answers(m, [LINK]);
    const r = choibot(m, ["start", "--app"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(engineLines(r.log)).toEqual(["limactl start --tty=false choibot"]);
    expect(last(r.out)).toBe(`page http://localhost:3100/first-run#k=${CLAIM}`);
    expect(r.out.split("\n").filter((l) => l.startsWith("page "))).toHaveLength(1);
    expect(anyOpen(r.log)).toEqual([]);
    // No wait for the press: the window shows the page; the claim stays until a device is paired.
    expect(readFileSync(join(m.cb, "claim"), "utf8")).toBe(CLAIM);
    expect(r.out).not.toContain("press");
  }, T);

  const states: [string, string, boolean, boolean][] = [
    ["open: the claim goes", OPEN, true, false],
    ["locked: the claim stays", LOCKED, true, true],
    ["link with no claim file", LINK, false, false],
  ];
  it.each(states)("start --app in the state %s; the page of the console is the last line", (_name, answer, claim, kept) => {
    restore(m, snap);
    windowApp();
    if (claim) writeFileSync(join(m.cb, "claim"), CLAIM);
    answers(m, [answer]);
    const r = choibot(m, ["start", "--app"]);
    expect(r.code).toBe(0);
    expect(last(r.out)).toBe("page http://localhost:3100/");
    expect(anyOpen(r.log)).toEqual([]);
    expect(exists(join(m.cb, "claim"))).toBe(kept);
  }, T);

  it("start --app: a stop (another program on the port) has its ✖ line and no page line", () => {
    restore(m, snap);
    writeFileSync(join(m.fake, "listen"), "[::1]:3100\n");
    answers(m, [OPEN]);
    const r = choibot(m, ["start", "--app"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Another program listens on port 3100 of this Mac: a program on [::1]:3100.");
    expect(r.out).not.toMatch(/^page /m);
    expect(anyOpen(r.log)).toEqual([]);
  }, T);

  it.each([["--install"], ["--at-login"]])("start --app with %s ends with 2 and does nothing", (o) => {
    restore(m, snap);
    for (const args of [["start", "--app", o], ["start", o, "--app"]]) {
      const r = choibot(m, args);
      expect(r.code).toBe(2);
      expect(r.err).toContain("✖ start --app takes no other option.");
      expect(r.log).toEqual([]);
    }
  }, T);

  it("open with the window app: open -a with no address; when the app does not open, the browser", () => {
    restore(m, snap);
    windowApp();
    answers(m, [OPEN]);
    let r = choibot(m, ["open"]);
    expect(r.code).toBe(0);
    expect(anyOpen(r.log)).toEqual([`open -a ${APP()}`]);
    expect(r.out).toContain("ChoiBot is open: http://localhost:3100");
    r = choibot(m, ["open"], { env: { FAKE_OPEN_APP_RC: "1" } });
    expect(r.code).toBe(0);
    expect(anyOpen(r.log)).toEqual([`open -a ${APP()}`, "open http://localhost:3100/"]);
  }, T);

  it("open with a claim: the words of the window; with an app that does not open, the words of the browser", () => {
    restore(m, snap);
    windowApp();
    writeFileSync(join(m.cb, "claim"), CLAIM);
    answers(m, [LINK, LINK, OPEN]);
    let r = choibot(m, ["open"]);
    expect(r.code).toBe(0);
    expect(anyOpen(r.log)).toEqual([`open -a ${APP()}`]);
    for (const l of T1) expect(r.out.split("\n")).toContain(l);
    expect(exists(join(m.cb, "claim"))).toBe(false);
    writeFileSync(join(m.cb, "claim"), CLAIM);
    answers(m, [LINK, LINK, OPEN]);
    r = choibot(m, ["open"], { env: { FAKE_OPEN_APP_RC: "1" } });
    expect(r.code).toBe(0);
    expect(anyOpen(r.log)).toEqual([`open -a ${APP()}`, `open http://localhost:3100/first-run#k=${CLAIM}`]);
    expect(r.out).toContain("This browser is paired: it is the first device of ChoiBot.");
    expect(r.out).not.toContain("own window");
  }, T);

  it("a launcher of today (no mark): open opens the browser, as before", () => {
    restore(m, snap);
    answers(m, [OPEN]);
    const r = choibot(m, ["open"]);
    expect(anyOpen(r.log)).toEqual(["open http://localhost:3100/"]);
  }, T);
});
