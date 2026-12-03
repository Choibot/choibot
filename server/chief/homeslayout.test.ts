import { describe, expect, it } from "vitest";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chiefGroupProblem, HOMES_ENTRIES, homesLayoutProblem, homesRootMode, type LayoutStat } from "./homeslayout.js";
import { homesLayoutNow } from "./homes.js";

const SHARED = 3000; // the workers' group
const CHIEF = 3001; // the second account's group
const dir = (mode: number, over: Partial<LayoutStat> = {}): LayoutStat => ({ uid: 0, gid: 0, mode: 0o40000 | mode, link: false, dir: true, ...over });
const link = (): LayoutStat => ({ uid: 0, gid: 0, mode: 0o120777, link: true, dir: false });
const file = (over: Partial<LayoutStat> = {}): LayoutStat => ({ uid: 0, gid: 0, mode: 0o100644, link: false, dir: false, ...over });
const CONSOLE = 1000;
const WORKERS = 4242; // the workers' account
const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });

// The default layout of strong-setup with the second account, after the fix: every folder root's.
function world(over: Record<string, LayoutStat | null> = {}): (p: string) => LayoutStat {
  const base: Record<string, LayoutStat | null> = {
    "/": dir(0o755), "/srv": dir(0o755), "/srv/choibot": dir(0o755),
    "/srv/choibot/agent-homes": dir(0o2750, { gid: SHARED }),
    "/srv/choibot/agent-homes/chief": dir(0o3770, { gid: CHIEF }),
    ...over,
  };
  return (p) => {
    const s = base[p];
    if (s === undefined || s === null) throw enoent(p);
    return s;
  };
}
const HOMES = "/srv/choibot/agent-homes";
const CHIEF_DIR = `${HOMES}/chief`;
const check = (lstat: (p: string) => LayoutStat, root = HOMES, real = root) =>
  homesLayoutProblem({ root, real, chiefDir: join(real, "chief"), lstat });

describe("the mode rule of the homes folder (one rule: the strong check, doctor and the layout check)", () => {
  it("two accounts: 2750 is ok, 3770 (an older set-up) is strong with the set-up step to run, all else is wrong", () => {
    expect(homesRootMode(0o42750, true)).toBe("ok");
    expect(homesRootMode(0o43770, true)).toBe("older");
    for (const m of [0o2770, 0o750, 0o755, 0o777, 0o1770, 0o3750]) expect(homesRootMode(m, true)).toBe("wrong");
  });

  it("one account: only 3770 (the homes are right in the folder)", () => {
    expect(homesRootMode(0o43770, false)).toBe("ok");
    for (const m of [0o2750, 0o2770, 0o755, 0o777]) expect(homesRootMode(m, false)).toBe("wrong");
  });
});

describe("homesLayoutProblem", () => {
  it("the closed layout has no problem", () => {
    expect(check(world())).toBeNull();
  });

  it("the homes folder at 3770 (an older set-up) needs the set-up step", () => {
    expect(check(world({ [HOMES]: dir(0o3770, { gid: SHARED }) }))).toEqual({ path: HOMES, why: "mode 3770, want 2750" });
  });

  it("a folder that others can write, at any height", () => {
    expect(check(world({ [HOMES]: dir(0o777, { gid: SHARED }) }))).toEqual({ path: HOMES, why: "mode 0777, others can write" });
    expect(check(world({ "/srv": dir(0o1777) }))).toEqual({ path: "/srv", why: "mode 1777, others can write" });
    expect(check(world({ [CHIEF_DIR]: dir(0o3777, { gid: CHIEF }) }))).toEqual({ path: CHIEF_DIR, why: "mode 3777, others can write" });
  });

  it("a parent that its group can write, or that is not root's", () => {
    expect(check(world({ "/srv/choibot": dir(0o775, { gid: SHARED }) }))).toEqual({ path: "/srv/choibot", why: "mode 0775, its group can write" });
    expect(check(world({ "/srv/choibot": dir(0o755, { uid: 1000 }) }))).toEqual({ path: "/srv/choibot", why: "owner uid 1000, want root" });
    expect(check(world({ [HOMES]: dir(0o2750, { uid: 1000, gid: SHARED }) }))).toEqual({ path: HOMES, why: "owner uid 1000, want root" });
  });

  it("the second account's folder: root's, its own group (its group write is fine), never the workers' group", () => {
    expect(check(world({ [CHIEF_DIR]: dir(0o3770, { gid: SHARED }) }))).toEqual({ path: CHIEF_DIR, why: `the workers' group (gid ${SHARED})` });
    expect(check(world({ [CHIEF_DIR]: dir(0o3770, { uid: 4343, gid: CHIEF }) }))).toEqual({ path: CHIEF_DIR, why: "owner uid 4343, want root" });
    expect(check(world({ [CHIEF_DIR]: link() }))).toEqual({ path: CHIEF_DIR, why: "a link" });
  });

  it("no second account's folder yet: the rest of the layout still counts", () => {
    expect(check(world({ [CHIEF_DIR]: null }))).toBeNull();
    expect(check(world({ [CHIEF_DIR]: null, [HOMES]: dir(0o3770, { gid: SHARED }) }))).toEqual({ path: HOMES, why: "mode 3770, want 2750" });
  });

  it("a link at /srv/choibot or /srv in the path of the settings, though its target is closed", () => {
    // AGENT_HOME_ROOT=/srv/choibot/agent-homes, /srv/choibot -> /data/choibot (all closed).
    const moved = {
      "/data": dir(0o755), "/data/choibot": dir(0o755),
      "/data/choibot/agent-homes": dir(0o2750, { gid: SHARED }),
      "/data/choibot/agent-homes/chief": dir(0o3770, { gid: CHIEF }),
    };
    expect(check(world({ ...moved, "/srv/choibot": link() }), HOMES, "/data/choibot/agent-homes")).toEqual({ path: "/srv/choibot", why: "a link" });
    expect(check(world({ ...moved, "/srv": link() }), HOMES, "/data/choibot/agent-homes")).toEqual({ path: "/srv", why: "a link" });
    // The real path is walked first: an open real parent is named before the link.
    expect(check(world({ ...moved, "/data": dir(0o777), "/srv/choibot": link() }), HOMES, "/data/choibot/agent-homes"))
      .toEqual({ path: "/data", why: "mode 0777, others can write" });
  });

  it("a link in the real path (changed after the realpath) is a problem", () => {
    expect(check(world({ "/srv": link() }))).toEqual({ path: "/srv", why: "a link" });
  });

  it("AGENT_HOME_ROOT away from the default: its own parents are walked", () => {
    const at = { "/opt": dir(0o755), "/opt/c": dir(0o755), "/opt/c/homes": dir(0o2750, { gid: SHARED }), "/opt/c/homes/chief": dir(0o3770, { gid: CHIEF }) };
    expect(check(world(at), "/opt/c/homes")).toBeNull();
    expect(check(world({ ...at, "/opt/c": dir(0o770, { gid: SHARED }) }), "/opt/c/homes")).toEqual({ path: "/opt/c", why: "mode 0770, its group can write" });
  });

  it("a folder that cannot be read is named", () => {
    const eacces = (p: string) => { if (p === "/srv") throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return world()(p); };
    expect(check(eacces)).toEqual({ path: "/srv", why: "unreadable (EACCES)" });
  });

  it("a trailing / in the settings: the last entry itself is read, never its target", () => {
    const moved = {
      "/data": dir(0o755), "/data/choibot": dir(0o755),
      "/data/choibot/agent-homes": dir(0o2750, { gid: SHARED }),
      "/data/choibot/agent-homes/chief": dir(0o3770, { gid: CHIEF }),
    };
    const lstat = world({ ...moved, [HOMES]: link() });
    expect(homesLayoutProblem({ root: `${HOMES}/`, real: "/data/choibot/agent-homes", chiefDir: "/data/choibot/agent-homes/chief", lstat }))
      .toEqual({ path: HOMES, why: "a link" });
  });
});

describe("homesLayoutProblem: the entries of the homes folder", () => {
  const made = {
    [`${HOMES}/clones`]: dir(0o3770, { gid: SHARED }),
    [`${HOMES}/uploads`]: dir(0o2750, { uid: CONSOLE, gid: SHARED }),
    [`${HOMES}/settings`]: dir(0o2750, { uid: CONSOLE, gid: SHARED }),
    [`${HOMES}/cron-spool`]: dir(0o2770, { uid: CONSOLE, gid: SHARED }),
    [`${HOMES}/cron-master`]: dir(0o2750, { uid: CONSOLE, gid: SHARED }),
    [`${HOMES}/lost+found`]: dir(0o700),
    [`${HOMES}/.headless`]: dir(0o700, { uid: WORKERS, gid: WORKERS }),
  };
  const names = (...extra: string[]) => () => [...Object.keys(HOMES_ENTRIES), ...extra];
  const withEntries = (over: Record<string, LayoutStat | null>, readdir: (p: string) => string[], agentUid: number | null = WORKERS) =>
    homesLayoutProblem({ root: HOMES, real: HOMES, chiefDir: CHIEF_DIR, lstat: world({ ...made, ...over }), entries: { readdir, consoleUid: CONSOLE, agentUid } });

  it("the entries that the set-up makes, each a real folder of its owner: no problem", () => {
    expect(withEntries({}, names())).toBeNull();
    expect(withEntries({}, () => ["chief"])).toBeNull();
  });

  it("cron-master (the console's) and lost+found (root's) are allowed; another owner is a problem", () => {
    expect(Object.keys(HOMES_ENTRIES).sort()).toEqual([".headless", "chief", "clones", "cron-master", "cron-spool", "lost+found", "settings", "uploads"]);
    expect(withEntries({}, () => ["cron-master", "lost+found"])).toBeNull();
    expect(withEntries({ [`${HOMES}/cron-master`]: dir(0o2750, { uid: 0 }) }, () => ["cron-master"]))
      .toEqual({ path: `${HOMES}/cron-master`, why: `owner uid 0, want the console (uid ${CONSOLE})` });
    expect(withEntries({ [`${HOMES}/lost+found`]: dir(0o700, { uid: CONSOLE }) }, () => ["lost+found"]))
      .toEqual({ path: `${HOMES}/lost+found`, why: `owner uid ${CONSOLE}, want root` });
    expect(withEntries({ [`${HOMES}/lost+found`]: link() }, () => ["lost+found"])).toEqual({ path: `${HOMES}/lost+found`, why: "a link" });
  });

  it(".headless is the workers' account's: another owner, no workers' uid, a link or a file is a problem", () => {
    expect(HOMES_ENTRIES[".headless"]).toBe("agent");
    expect(withEntries({}, () => [".headless"])).toBeNull();
    const want = `want the workers' account (uid ${WORKERS})`;
    expect(withEntries({ [`${HOMES}/.headless`]: dir(0o700, { uid: CONSOLE }) }, () => [".headless"]))
      .toEqual({ path: `${HOMES}/.headless`, why: `owner uid ${CONSOLE}, ${want}` });
    expect(withEntries({ [`${HOMES}/.headless`]: dir(0o700) }, () => [".headless"])).toEqual({ path: `${HOMES}/.headless`, why: `owner uid 0, ${want}` });
    expect(withEntries({}, () => [".headless"], null)).toEqual({ path: `${HOMES}/.headless`, why: `owner uid ${WORKERS}, want the workers' account (no uid known)` });
    expect(withEntries({ [`${HOMES}/.headless`]: link() }, () => [".headless"])).toEqual({ path: `${HOMES}/.headless`, why: "a link" });
    expect(withEntries({ [`${HOMES}/.headless`]: file({ uid: WORKERS }) }, () => [".headless"])).toEqual({ path: `${HOMES}/.headless`, why: "not a folder" });
    // The console's entries do not take the workers' uid.
    expect(withEntries({ [`${HOMES}/uploads`]: dir(0o2750, { uid: WORKERS, gid: SHARED }) }, names()))
      .toEqual({ path: `${HOMES}/uploads`, why: `owner uid ${WORKERS}, want the console (uid ${CONSOLE})` });
  });

  it("any other name is a problem, whatever it is", () => {
    for (const n of ["package.json", "notes", ".x", "chief2", "Clones", "cron-master2", "lost+found.old", ".Headless", ".headless ", "headless"]) {
      expect(withEntries({ [`${HOMES}/${n}`]: file() }, names(n))).toEqual({ path: `${HOMES}/${n}`, why: "an entry that the set-up does not make" });
    }
    expect(withEntries({}, names("a\nb"))).toEqual({ path: `${HOMES}/a\\nb`, why: "an entry that the set-up does not make" });
  });

  it("a known name that is a link, a file, or of another owner", () => {
    expect(withEntries({ [`${HOMES}/uploads`]: link() }, names())).toEqual({ path: `${HOMES}/uploads`, why: "a link" });
    expect(withEntries({ [`${HOMES}/cron-spool`]: file({ uid: CONSOLE }) }, names())).toEqual({ path: `${HOMES}/cron-spool`, why: "not a folder" });
    expect(withEntries({ [`${HOMES}/clones`]: dir(0o3770, { uid: CONSOLE }) }, names())).toEqual({ path: `${HOMES}/clones`, why: `owner uid ${CONSOLE}, want root` });
    expect(withEntries({ [`${HOMES}/settings`]: dir(0o2750, { uid: 4242 }) }, names())).toEqual({ path: `${HOMES}/settings`, why: `owner uid 4242, want the console (uid ${CONSOLE})` });
  });

  it("a folder that cannot be listed is named", () => {
    const fail = () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
    expect(withEntries({}, fail)).toEqual({ path: HOMES, why: "unreadable (EACCES)" });
  });
});

describe("the group of the second account's folders", () => {
  const files = {
    passwd: "root:x:0:0::/root:/bin/bash\nconsole:x:1000:1000::/home/console:/bin/bash\nagent:x:4242:4242::/home/agent:/bin/sh\nchief:x:4343:3001::/home/chief:/bin/bash\n",
    group: `root:x:0:\nconsole:x:1000:\nshared:x:${SHARED}:console,agent,chief\nchief:x:${CHIEF}:console\nother:x:3005:agent\n`,
  };
  it("its own group, the workers' account not in it: no problem", () => {
    expect(chiefGroupProblem(files, CHIEF, 4343, 4242)).toBeNull();
  });
  it("a group that the workers' account is in, as a member or as its own group", () => {
    expect(chiefGroupProblem(files, 3005, 4343, 4242)).toBe("the workers' account (uid 4242) is in its group (gid 3005)");
    expect(chiefGroupProblem(files, 4242, 4343, 4242)).toBe("the workers' account (uid 4242) is in its group (gid 4242)");
    const joined = { ...files, group: files.group.replace(`chief:x:${CHIEF}:console`, `chief:x:${CHIEF}:console,agent`) };
    expect(chiefGroupProblem(joined, CHIEF, 4343, 4242)).toBe(`the workers' account (uid 4242) is in its group (gid ${CHIEF})`);
  });
  it("another group than the second account's own", () => {
    expect(chiefGroupProblem(files, 1000, 4343, 4242)).toBe(`group gid 1000, want the group of the second account (gid ${CHIEF})`);
  });
  it("no entry to compare (other account files): nothing to say", () => {
    expect(chiefGroupProblem({ passwd: "", group: "" }, 1000, 4343, 4242)).toBeNull();
  });
  it("homesLayoutProblem names the folder", () => {
    const lstat = world({ [CHIEF_DIR]: dir(0o3770, { gid: 3005 }) });
    expect(homesLayoutProblem({ root: HOMES, real: HOMES, chiefDir: CHIEF_DIR, lstat, accounts: { files, chiefUid: 4343, workerUid: 4242 } }))
      .toEqual({ path: CHIEF_DIR, why: "the workers' account (uid 4242) is in its group (gid 3005)" });
  });
});

describe("homesLayoutNow: only with the second account and a separate agent uid", () => {
  const strong = (over: Record<string, string | undefined> = {}) => ({
    CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example",
    CHIEF_AGENT_UID: "4242", CHIEF_PERSISTENT_UID: "4343", AGENT_HOME_ROOT: HOMES, ...over,
  });
  const noFile = (p: string): string => { throw enoent(p); };
  const fake = { realpath: (p: string) => p, lstat: world({ [HOMES]: dir(0o3770, { gid: SHARED }) }), readdir: () => ["chief"], readFile: noFile, uid: CONSOLE };

  it("two accounts: the problem of the layout", () => {
    expect(homesLayoutNow(strong(), fake)).toEqual({ path: HOMES, why: "mode 3770, want 2750" });
    expect(homesLayoutNow(strong(), { ...fake, lstat: world() })).toBeNull();
    expect(homesLayoutNow(strong(), { ...fake, lstat: world({ [`${HOMES}/x`]: file() }), readdir: () => ["chief", "x"] }))
      .toEqual({ path: `${HOMES}/x`, why: "an entry that the set-up does not make" });
    expect(homesLayoutNow(strong({ AGENT_HOME_ROOT: `${HOMES}/` }), { ...fake, lstat: world() })).toBeNull();
    // .headless: the owner is CHIEF_AGENT_UID.
    const headless = (uid: number) => ({ ...fake, lstat: world({ [`${HOMES}/.headless`]: dir(0o700, { uid }) }), readdir: () => ["chief", ".headless"] });
    expect(homesLayoutNow(strong(), headless(WORKERS))).toBeNull();
    expect(homesLayoutNow(strong(), headless(4343))).toEqual({ path: `${HOMES}/.headless`, why: `owner uid 4343, want the workers' account (uid ${WORKERS})` });
  });

  it("two accounts: the account files name the group of the second account", () => {
    const readFile = (p: string): string => p === "/etc/passwd" ? "agent:x:4242:4242::/h:/bin/sh\nchief:x:4343:3001::/h:/bin/sh\n" : p === "/etc/group" ? `shared:x:${SHARED}:agent\n` : noFile(p);
    expect(homesLayoutNow(strong(), { ...fake, lstat: world(), readFile })).toBeNull();
    expect(homesLayoutNow(strong(), { ...fake, lstat: world({ [CHIEF_DIR]: dir(0o3770, { gid: 3009 }) }), readFile }))
      .toEqual({ path: CHIEF_DIR, why: `group gid 3009, want the group of the second account (gid ${CHIEF})` });
  });

  it("one account, no separate agent uid, or no homes folder: no check", () => {
    expect(homesLayoutNow(strong({ CHIEF_PERSISTENT_UID: undefined }), fake)).toBeNull();
    expect(homesLayoutNow(strong({ CHIEF_PERSISTENT_UID: " " }), fake)).toBeNull();
    expect(homesLayoutNow(strong({ CHIEF_AGENT_UID: undefined }), fake)).toBeNull();
    expect(homesLayoutNow(strong({ AGENT_HOME_ROOT: undefined }), fake)).toBeNull();
    expect(homesLayoutNow(strong(), { ...fake, realpath: (p) => { throw enoent(p); } })).toBeNull();
  });

  it("the real fs: a temp tree is not root's, so the first folder is named", () => {
    const root = mkdtempSync(join(tmpdir(), "homes-layout-"));
    try {
      const homes = join(root, "agent-homes");
      mkdirSync(join(homes, "chief"), { recursive: true });
      const real = realpathSync(homes);
      const me = process.getuid?.() ?? -1;
      expect(homesLayoutNow(strong({ AGENT_HOME_ROOT: homes }))).toEqual({ path: join(real, "chief"), why: `owner uid ${me}, want root` });
      rmSync(join(homes, "chief"), { recursive: true });
      expect(homesLayoutNow(strong({ AGENT_HOME_ROOT: homes }))).toEqual({ path: real, why: `owner uid ${me}, want root` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the real fs: the entries are listed and read as they are (the folders above given as root's)", () => {
    const root = mkdtempSync(join(tmpdir(), "homes-layout-"));
    try {
      const homes = join(root, "agent-homes");
      mkdirSync(join(homes, "uploads"), { recursive: true });
      const real = realpathSync(homes);
      // Only the owner and mode of the folders of the chain are made root's 2750 / 0755.
      const lstat = (p: string): LayoutStat => {
        const st = lstatSync(p);
        const s = { uid: st.uid, gid: st.gid, mode: st.mode, link: st.isSymbolicLink(), dir: st.isDirectory() };
        return p === real ? { ...s, uid: 0, gid: SHARED, mode: 0o42750 } : real.startsWith(`${p}/`) || p === "/" ? { ...s, uid: 0, mode: 0o40755 } : s;
      };
      expect(homesLayoutNow(strong({ AGENT_HOME_ROOT: homes }), { lstat })).toBeNull();
      writeFileSync(join(homes, "notes.md"), "x");
      expect(homesLayoutNow(strong({ AGENT_HOME_ROOT: homes }), { lstat })).toEqual({ path: join(real, "notes.md"), why: "an entry that the set-up does not make" });
      rmSync(join(homes, "notes.md"));
      symlinkSync(join(homes, "uploads"), join(homes, "settings"));
      expect(homesLayoutNow(strong({ AGENT_HOME_ROOT: homes }), { lstat })).toEqual({ path: join(real, "settings"), why: "a link" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
