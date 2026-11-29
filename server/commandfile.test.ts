import { execFileSync } from "node:child_process";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMMAND_CLIS, commandFileAtBoot, commandFileForm, commandFilePath, commandFileText, newCommandText, readCommandFile, rewriteOldCommandFile,
} from "./commandfile.js";

// The file that install.sh wrote before TSX_DISABLE_CACHE (its write_command at 0b87082, run with
// BASE=/home/you/choibot). A fixed text: the old form must never follow a change of install.sh.
const OLD = [
  "#!/bin/sh",
  "# Written by the installer of ChoiBot. A new run of the installer writes it again.",
  "# How a person types this command: the short name when their shell finds it, else this path.",
  "if [ -z \"${CHOIBOT_CLI:-}\" ]; then",
  "  CHOIBOT_CLI=/home/you/choibot/bin/choibot",
  "  if [ -L \"$HOME/.local/bin/choibot\" ] && [ \"$(command -v choibot 2>/dev/null)\" = \"$HOME/.local/bin/choibot\" ]; then CHOIBOT_CLI=choibot; fi",
  "fi",
  "export CHOIBOT_CLI",
  "PATH=\"/home/you/choibot/node/bin:$HOME/.local/bin:$PATH\"",
  "export PATH",
  "if [ -z \"${XDG_RUNTIME_DIR:-}\" ] && [ -S \"/run/user/$(id -u)/bus\" ]; then",
  "  XDG_RUNTIME_DIR=/run/user/$(id -u)",
  "  export XDG_RUNTIME_DIR",
  "fi",
  "cd \"/home/you/choibot/app\" && exec node_modules/.bin/tsx bin/choibot.ts \"$@\"",
  "",
].join("\n");
const V = { name: "ChoiBot", base: "/home/you/choibot", cli: "choibot" };
const NEW = commandFileText(V, "new");

describe("the command file: the text", () => {
  it("renders the older installer's form exactly, and the new form differs only in the last line", () => {
    expect(commandFileText(V, "old")).toBe(OLD);
    const o = OLD.split("\n"), n = NEW.split("\n");
    expect(n.length).toBe(o.length);
    expect(n.filter((l, i) => l !== o[i])).toEqual(['cd "/home/you/choibot/app" && exec env TSX_DISABLE_CACHE=1 node_modules/.bin/tsx bin/choibot.ts "$@"']);
  });

  it("knows the two forms, with the names choibot and choibot", () => {
    expect(COMMAND_CLIS).toEqual(["choibot", "choibot"]);
    expect(commandFileForm(OLD)).toBe("old");
    expect(commandFileForm(NEW)).toBe("new");
    expect(newCommandText(OLD)).toBe(NEW);
    expect(newCommandText(NEW)).toBeNull();
    const choibot = { name: "ChoiBot", base: "/srv/x y/choibot", cli: "choibot" };
    expect(commandFileForm(commandFileText(choibot, "old"))).toBe("old");
    expect(newCommandText(commandFileText(choibot, "old"))).toBe(commandFileText(choibot, "new"));
  });

  it("changes no other text", () => {
    const others = [
      "",
      OLD.replace("\n", "\r\n"),
      `${OLD}\n`,
      OLD.slice(0, -1),
      `${OLD}echo more\n`,
      OLD.replace("exec node_modules/.bin/tsx", "exec  node_modules/.bin/tsx"),
      OLD.replace('PATH="/home/you/choibot/node/bin', 'PATH="/opt/node/bin'),
      OLD.replace('cd "/home/you/choibot/app"', 'cd "/home/you/other/app"'),
      OLD.replaceAll("choibot.ts", "x.ts"),
      OLD.replaceAll("bin/choibot", "bin/other").replaceAll("v choibot", "v other").replaceAll("=choibot;", "=other;"),
      OLD.replace("ChoiBot. A new run", "ChoiBot.  A new run"),
      NEW.replace("TSX_DISABLE_CACHE=1", "TSX_DISABLE_CACHE=0"),
    ];
    for (const t of others) {
      expect(commandFileForm(t), JSON.stringify(t.slice(-80))).toBe("other");
      expect(newCommandText(t)).toBeNull();
    }
  });

  it("finds the file next to the code folder, as install.sh puts it", () => {
    expect(commandFilePath("/opt/choibot/app", "choibot")).toBe("/opt/choibot/bin/choibot");
    expect(commandFilePath("/home/you/choibot/app", "choibot")).toBe("/home/you/choibot/bin/choibot");
  });
});

describe("the command file: the rewrite", () => {
  let root: string;
  let base: string;
  let file: string;
  const values = (): typeof V => ({ name: "ChoiBot", base, cli: "choibot" });
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cmdfile-")));
    base = join(root, "choibot");
    file = join(base, "bin", "choibot");
    mkdirSync(join(base, "bin"), { recursive: true });
    mkdirSync(join(base, "app"));
  });
  afterEach(() => {
    chmodSync(join(base, "bin"), 0o755);
    rmSync(root, { recursive: true, force: true });
  });
  const put = (text: string, mode = 0o644): void => {
    writeFileSync(file, text);
    chmodSync(file, mode);
  };

  it("writes an old file new: the new text, mode 0755, no temp file left", async () => {
    put(commandFileText(values(), "old"));
    const before = statSync(file).ino;
    expect(await rewriteOldCommandFile(file)).toEqual({ done: "rewritten" });
    expect(readFileSync(file, "utf8")).toBe(commandFileText(values(), "new"));
    const st = lstatSync(file);
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o7777).toBe(0o755);
    expect(st.ino).not.toBe(before);
    expect(readdirSync(join(base, "bin"))).toEqual(["choibot"]);
    expect(await readCommandFile(file)).toMatchObject({ state: "new" });
    // A second start changes nothing.
    expect(await rewriteOldCommandFile(file)).toEqual({ done: "new" });
    expect(lstatSync(file).ino).toBe(st.ino);
  });

  it("keeps the new form, another text, a link and a missing file", async () => {
    expect(await rewriteOldCommandFile(file)).toEqual({ done: "none" });
    put(commandFileText(values(), "new"));
    let ino = statSync(file).ino;
    expect(await rewriteOldCommandFile(file)).toEqual({ done: "new" });
    expect(statSync(file).ino).toBe(ino);
    put(`${commandFileText(values(), "old")}# a line of the owner\n`);
    ino = statSync(file).ino;
    expect(await rewriteOldCommandFile(file)).toEqual({ done: "other" });
    expect(statSync(file).ino).toBe(ino);
    expect(readFileSync(file, "utf8")).toContain("# a line of the owner");
    // A link to a file in the old form: never followed.
    rmSync(file);
    const target = join(root, "target");
    writeFileSync(target, commandFileText(values(), "old"));
    symlinkSync(target, file);
    expect(await rewriteOldCommandFile(file)).toEqual({ done: "not-file" });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(commandFileText(values(), "old"));
    expect(await readCommandFile(file)).toEqual({ state: "not-file" });
  });

  it("changes no file of another account", async () => {
    put(commandFileText(values(), "old"));
    const r = await rewriteOldCommandFile(file, (process.getuid?.() ?? 0) + 4242);
    expect(r.done).toBe("failed");
    expect(r).toMatchObject({ why: expect.stringContaining("the owner is uid") });
    expect(readFileSync(file, "utf8")).toBe(commandFileText(values(), "old"));
  });

  it.skipIf(process.getuid?.() === 0)("stops with no change when the folder is not writable", async () => {
    put(commandFileText(values(), "old"));
    chmodSync(join(base, "bin"), 0o555);
    const r = await rewriteOldCommandFile(file);
    expect(r).toEqual({ done: "failed", why: "the older installer's form, not changed: EACCES" });
    expect(readFileSync(file, "utf8")).toBe(commandFileText(values(), "old"));
    expect(readdirSync(join(base, "bin"))).toEqual(["choibot"]);
  });

  it("at boot: one log line for a rewrite, one warn line for a failure, nothing else", async () => {
    const log = { log: vi.fn(), warn: vi.fn() };
    const app = join(base, "app");
    const at = (): Promise<void> => commandFileAtBoot(app, log);
    // The names of this test run decide the file's name.
    const path = commandFilePath(app);
    file = path;
    const cli = path.slice(path.lastIndexOf("/") + 1);
    const v = { name: "ChoiBot", base, cli };
    await at();
    expect(log.log).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    put(commandFileText(v, "old"));
    await at();
    expect(log.log.mock.calls).toEqual([[`[install] the command file ${path} was in the older installer's form: it now starts tsx with no cache`]]);
    expect(readFileSync(path, "utf8")).toBe(commandFileText(v, "new"));
    await at();
    expect(log.log).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    if (process.getuid?.() !== 0) {
      put(commandFileText(v, "old"));
      chmodSync(join(base, "bin"), 0o555);
      await at();
      expect(log.warn.mock.calls).toEqual([[`[install] the command file ${path}: the older installer's form, not changed: EACCES`]]);
    }
  });
});

// A real run of the file with the real tsx: the old form reads tsx's cache, the new form does not.
// tsx keeps its cache in <TMPDIR>/tsx-<uid>; a cache entry that differs from the source is used
// only by a run that reads the cache.
describe("the command file: a real run", () => {
  it("gives tsx TSX_DISABLE_CACHE=1 in the new form only", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cmdrun-")));
    try {
      const base = join(root, "choibot");
      const app = join(base, "app");
      mkdirSync(join(app, "bin"), { recursive: true });
      mkdirSync(join(base, "bin"));
      symlinkSync(resolve("node_modules"), join(app, "node_modules"));
      writeFileSync(join(app, "package.json"), JSON.stringify({ name: "app", private: true }));
      writeFileSync(join(app, "tsconfig.json"), "{}");
      writeFileSync(join(app, "real.ts"), 'export default "REAL";\n');
      writeFileSync(join(app, "bin", "choibot.ts"),
        'import x from "../real.ts";\nconsole.log([x, process.env.TSX_DISABLE_CACHE ?? "-", process.cwd(), ...process.argv.slice(2)].join("|"));\n');
      const file = join(base, "bin", "choibot");
      const tmp = join(root, "t");
      const home = join(root, "h");
      mkdirSync(home);
      const run = (form: "old" | "new"): string => {
        writeFileSync(file, commandFileText({ name: "ChoiBot", base, cli: "choibot" }, form));
        chmodSync(file, 0o755);
        return execFileSync(file, ["a", "b c"], {
          cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 30_000, stdio: "pipe",
        }).trim();
      };
      expect(run("old")).toBe(`REAL|-|${app}|a|b c`);
      const cacheDir = join(tmp, `tsx-${process.getuid?.() ?? 0}`);
      const hits = readdirSync(cacheDir).map((n) => join(cacheDir, n)).filter((p) => readFileSync(p, "utf8").includes("REAL"));
      expect(hits.length).toBeGreaterThan(0);
      for (const p of hits) writeFileSync(p, readFileSync(p, "utf8").replaceAll("REAL", "PLANTED"));
      expect(run("old")).toBe(`PLANTED|-|${app}|a|b c`);
      expect(run("new")).toBe(`REAL|1|${app}|a|b c`);
      expect(dirname(file)).toBe(join(base, "bin"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
