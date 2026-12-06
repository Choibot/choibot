// The Mac host tool (deploy/local/mac): install-mac.sh and the host command `choibot`, each verb
// against the made-up Mac of mac-fake.ts (a made-up engine, browser, caffeinate and web). The tests
// check the exact command lines of the engine, the settings file, the exit codes of the set-up,
// `remove` with and without the data, and the checks of the release before any of its files is used.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Mac, type Rel, FILE, GH, IMAGE_URL, INDEX_URL, LINK, LOCAL, LOCKED, MAC, OPEN, REPO,
  answers, caffeinated, choibot, endMac, exists, installScript, localTree, newMac, publish, restore, run, setState,
  sha, snapshot, state, waitFor,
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
    expect(r.log).toEqual([`launchctl bootout gui/${uid}/com.choibot.vm`, "limactl stop -f choibot", "limactl delete -f choibot"]);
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
    expect(r.log).toEqual([`launchctl bootout gui/${uid}/com.choibot.vm`, "limactl stop -f choibot", "limactl delete -f choibot"]);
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

  // The same exact match as make-launcher.sh: <string>com.choibot.launcher</string>.
  it.each([["org.example.other"], ["com.choibot.launcher.other"]])("an app named ChoiBot.app with the id %s stays", (id) => {
    restore(m, snap);
    writeFileSync(join(m.home, "Applications/ChoiBot.app/Contents/Info.plist"), `<string>${id}</string>\n`);
    choibot(m, ["remove"], { input: "n\n" });
    expect(exists(join(m.home, "Applications/ChoiBot.app/Contents/Info.plist"))).toBe(true);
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
