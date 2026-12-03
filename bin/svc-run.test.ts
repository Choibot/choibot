// bin/svc-run.test.ts — the launcher of basic protection, run as the unit runs it: a real
// `node bin/svc-run.mjs <root> <name>` on a services folder in a temp folder. No test runs
// systemd: what a unit gives (the cgroup line) comes from the temp folder of SVC_RUN_TEST_DIR.
// The programs are small ones of the test, and every process is ended by pid in afterEach.
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEW_NAMES, OLD_NAMES } from "../server/names.mjs";
import { packDir } from "../server/svc/pack.js";
import { cgroupFor, RUN_FILE_MAX_BYTES, runFile } from "../server/svc/rules.mjs";
import { SvcStore } from "../server/svc/store.js";

vi.setConfig({ testTimeout: 30_000 });

const LAUNCHER = fileURLToPath(new URL("./svc-run.mjs", import.meta.url));
const UID = process.getuid!();
const NODE_DIR = dirname(process.execPath);
const PROGRAM_PATH = [...new Set([NODE_DIR, "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
const HAS_SETPRIV = existsSync("/usr/bin/setpriv");

// Code that node runs before the launcher: it stands for another server (a Node with no execve, a
// server with no setpriv, a node in another folder), so the launcher has no hook for these.
const before = (code: string): string[] => ["--import", `data:text/javascript,${encodeURIComponent(code)}`];
const NO_EXECVE = before("process.execve = undefined");
const NO_SETPRIV = before(`
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  for (const k of ["accessSync", "existsSync", "lstatSync", "statSync"]) {
    const real = fs[k];
    fs[k] = (p, ...rest) => {
      if (p !== "/usr/bin/setpriv") return real(p, ...rest);
      if (k === "existsSync") return false;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
  }
  syncBuiltinESMExports();
`);
const nodeAt = (file: string): string[] => before(`process.execPath = ${JSON.stringify(file)}`);

// The two ways a program starts: it takes the place of the launcher, or it is its child.
const WAYS = [
  { way: "in place of the launcher", node: [] as string[], child: false, skip: typeof process.execve !== "function" ? " (skipped: this Node has no process.execve)" : "" },
  { way: "as a child of the launcher", node: NO_EXECVE, child: true, skip: "" },
];

let tmp = "";
let root = "";
let hook = "";
let ran = "";
const tracked: { pid: number; start: string }[] = [];

// Start time (clock ticks since boot) of a live process, "" when gone.
function startOf(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return f[0] === "Z" || f[0] === "X" ? "" : (f[19] ?? "");
  } catch { return ""; }
}
const track = (pid: number): void => { tracked.push({ pid, start: startOf(pid) }); };

type Run = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };
type RunOpts = { env?: Record<string, string>; node?: string[]; hook?: boolean; args?: string[] };
type Started = { child: ChildProcess; pid: number; done: Promise<Run>; said: (re: RegExp) => Promise<RegExpExecArray> };

// The launcher for the service "demo", with the env of a user manager: HOME is the test's own.
function start(o: RunOpts = {}): Started {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: join(tmp, "own-home"), ...(o.hook === false ? {} : { SVC_RUN_TEST_DIR: hook }), ...o.env };
  const child = spawn(process.execPath, [...(o.node ?? []), LAUNCHER, ...(o.args ?? [root, "demo"])], { cwd: tmp, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  const pid = child.pid!;
  track(pid);
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d) => { stdout += d; });
  child.stderr!.on("data", (d) => { stderr += d; });
  const done = new Promise<Run>((res, rej) => {
    child.on("error", rej);
    child.on("close", (code, signal) => res({ code, signal, stdout, stderr }));
  });
  const said = async (re: RegExp): Promise<RegExpExecArray> => {
    for (const t0 = Date.now(); Date.now() - t0 < 20_000; await new Promise((r) => setTimeout(r, 10))) {
      const m = re.exec(stdout);
      if (m) return m;
    }
    throw new Error(`the program did not say ${re}: ${stdout}${stderr}`);
  };
  return { child, pid, done, said };
}
const run = (o: RunOpts = {}): Promise<Run> => start(o).done;

// A refusal: exit 1, nothing from the program, one line on stderr.
function refused(r: Run, why: RegExp, label = ""): void {
  expect([label, r.code, r.signal, r.stdout, existsSync(ran)], `${label}: ${r.stderr}`).toEqual([label, 1, null, "", false]);
  expect(r.stderr, label).toMatch(/^svc-run: [^\n]+\n$/);
  expect(r.stderr.trim(), label).toMatch(why);
}

const inUnit = (line: string): void => writeFileSync(join(hook, "cgroup"), line);
const unitLine = (name: string, uid = UID, n: typeof NEW_NAMES = NEW_NAMES): string => `0::${cgroupFor(uid, name, n)}\n`;

type Files = Record<string, { text: string; mode?: number }>;
// The folder of the approved service "demo", as the console makes it: <root>/demo (02750) with
// service.run (0440) and files/ (02750; files 0440, the program 0550). It replaces an earlier one.
function service(argv: string[], settings: Record<string, string> = {}, files: Files = {}): string {
  const dir = join(root, "demo");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "files"), { recursive: true });
  for (const [rel, f] of Object.entries(files)) {
    const p = join(dir, "files", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.text);
    chmodSync(p, f.mode ?? 0o440);
  }
  writeFileSync(join(dir, "service.run"), runFile({ argv, settings }));
  chmodSync(join(dir, "service.run"), 0o440);
  chmodSync(join(dir, "files"), 0o2750);
  chmodSync(dir, 0o2750);
  return dir;
}
const script = (text: string, mode = 0o550): { text: string; mode: number } => ({ text: `#!/bin/sh\n${text}\n`, mode });
// A program that leaves a file in the temp folder, so a test sees that it ran.
const marks = (args: string[] = []): string => service(["./prog", ...args], {}, { prog: script(`echo ran > '${ran}'; echo ran`) });

const modeOf = (p: string): number => lstatSync(p).mode & 0o7777;
const envOf = (out: string): Record<string, string> =>
  Object.fromEntries(out.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

beforeEach(() => {
  tmp = realpathSync(mkdtempSync("/tmp/svc-run-"));
  root = join(tmp, "services");
  hook = join(tmp, "hook");
  ran = join(tmp, "ran");
  for (const d of [root, join(root, ".home"), hook, join(hook, "home"), join(tmp, "own-home")]) mkdirSync(d);
  chmodSync(join(root, ".home"), 0o555);
  chmodSync(root, 0o2750);
  chmodSync(hook, 0o700);
  inUnit(unitLine("demo"));
});

afterEach(() => {
  for (const t of tracked.splice(0)) {
    if (t.start && startOf(t.pid) === t.start) {
      try { process.kill(t.pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  if (!tmp.startsWith("/tmp/svc-run-")) return;
  if (existsSync(join(root, ".home"))) chmodSync(join(root, ".home"), 0o755);
  rmSync(tmp, { recursive: true, force: true });
});

describe("svc-run starts only in the unit of its service (R14)", () => {
  it("refuses outside a service's unit, and the program does not run", async () => {
    marks();
    refused(await run({ hook: false }), /not in its own unit/);
    expect(readdirSync(join(tmp, "own-home"))).toEqual([]);
    // The same start in its unit runs the program: the refusal came from the unit alone.
    expect(await run()).toEqual({ code: 0, signal: null, stdout: "ran\n", stderr: "" });
    expect(existsSync(ran)).toBe(true);
  });

  it("refuses the unit of another service or account, a group inside the unit, and no line", async () => {
    marks();
    const own = unitLine("demo").trim();
    const lines: Record<string, string> = {
      "another service": unitLine("other"),
      "a longer name": unitLine("demo-two"),
      "another account": unitLine("demo", UID + 1),
      "a group inside the unit": `${own}/sub\n`,
      "the tree of another controller": `1:name=systemd:${own.slice(3)}\n`,
      "the first 0:: line counts": `0::/\n${own}\n`,
      "an empty file": "",
    };
    for (const [label, l] of Object.entries(lines)) {
      inUnit(l);
      refused(await run(), /not in its own unit/, label);
    }
    rmSync(join(hook, "cgroup"));
    refused(await run(), /not in its own unit/, "no file");
  });

  it("takes the unit of an install with the new names and of one with the old names", async () => {
    service(["echo", "ok"]);
    for (const n of [NEW_NAMES, OLD_NAMES]) {
      inUnit(unitLine("demo", UID, n));
      expect((await run()).stdout, n.svcSlice).toBe("ok\n");
    }
  });

  it("refuses other arguments than one absolute folder and one good name", async () => {
    marks();
    // "services" is there from the folder that the launcher starts in: the form alone is refused.
    for (const args of [[], [root], [root, "demo", "more"], ["services", "demo"], ["", "demo"]]) refused(await run({ args }), /^svc-run: give the services folder/, args.join(" "));
    for (const name of ["Demo", "../demo", "services", ""]) refused(await run({ args: [root, name] }), /^svc-run: name: /, name);
  });

  it("the test folder must be its own real path, of this account alone", async () => {
    marks();
    symlinkSync(hook, join(tmp, "link"));
    for (const d of ["", "hook", join(tmp, "none"), join(tmp, "link"), `${hook}/`, join(hook, "cgroup"), "/"]) {
      refused(await run({ env: { SVC_RUN_TEST_DIR: d } }), /SVC_RUN_TEST_DIR/, d);
    }
    for (const mode of [0o770, 0o702]) {
      chmodSync(hook, mode);
      refused(await run(), /SVC_RUN_TEST_DIR/, mode.toString(8));
    }
  });
});

describe("what a program gets", () => {
  for (const { way, node, skip } of WAYS) {
    it.skipIf(skip)(`its env holds only the keys of the console and the approved settings (R4), ${way}${skip}`, async () => {
      service(["env"], { PAIR: "SOL/USDC=x" });
      const more = { LANG: "C.UTF-8", TZ: "UTC", LC_ALL: "C", OTHER: "1", PAIR: "other", SERVICE_NAME: "other", XDG_RUNTIME_DIR: tmp, NODE_V8_COVERAGE: join(tmp, "coverage"), NODE_NO_WARNINGS: "1" };
      const r = await run({ node, env: more });
      expect([r.code, r.stderr]).toEqual([0, ""]);
      expect(envOf(r.stdout)).toEqual({
        PATH: PROGRAM_PATH, HOME: join(root, ".home"), LANG: "C.UTF-8", TZ: "UTC",
        SERVICE_NAME: "demo", SERVICE_DATA: join(hook, "home", "services", "demo"), PAIR: "SOL/USDC=x",
      });
    });
  }

  it("LANG and TZ only when they are set and plain", async () => {
    service(["env"]);
    const keys = ["HOME", "PATH", "SERVICE_DATA", "SERVICE_NAME"];
    expect(Object.keys(envOf((await run()).stdout)).sort()).toEqual(keys);
    expect(Object.keys(envOf((await run({ env: { LANG: "", TZ: "U\nX=1" } })).stdout)).sort()).toEqual(keys);
    expect(Object.keys(envOf((await run({ env: { LANG: "C", TZ: "a\tb" } })).stdout)).sort()).toEqual(["HOME", "LANG", ...keys.slice(1)]);
  });

  it("HOME is empty and closed, and the program starts in its copy (R5)", async () => {
    service(["./prog"], {}, { prog: script('pwd; stat -c "%a" "$HOME"; ls -A "$HOME"; cat data.txt; echo x > "$HOME/x" || echo closed'), "data.txt": { text: "the data\n" } });
    const r = await run();
    expect(r.stdout.split("\n")).toEqual([join(root, "demo", "files"), "555", "the data", "closed", ""]);
    expect(modeOf(join(root, ".home"))).toBe(0o555);
  });

  it("the data folder is made, and kept closed to other accounts; the folder above it keeps its mode", async () => {
    service(["./prog"], {}, { prog: script('echo more >> "$SERVICE_DATA/log"; cat "$SERVICE_DATA/log"') });
    const data = join(hook, "home", "services");
    expect((await run()).stdout).toBe("more\n");
    expect([modeOf(data), modeOf(join(data, "demo"))]).toEqual([0o700, 0o700]);
    chmodSync(data, 0o755);
    chmodSync(join(data, "demo"), 0o2770);
    expect((await run()).stdout).toBe("more\nmore\n");
    expect([modeOf(data), modeOf(join(data, "demo"))]).toEqual([0o755, 0o700]);
  });

  it("refuses a data folder that is a link or a file", async () => {
    marks();
    const home = join(hook, "home");
    mkdirSync(join(tmp, "elsewhere"));
    for (const at of ["services", "services/demo"]) {
      symlinkSync(join(tmp, "elsewhere"), join(home, at));
      refused(await run(), /data folder/, at);
      rmSync(join(home, at));
      writeFileSync(join(home, at), "");
      refused(await run(), /data folder/, at);
      rmSync(join(home, at));
      if (at === "services") mkdirSync(join(home, at));
    }
    expect(readdirSync(join(tmp, "elsewhere"))).toEqual([]);
  });

  it.skipIf(!HAS_SETPRIV)(`it gets no new privileges${HAS_SETPRIV ? "" : " (skipped: no /usr/bin/setpriv on this machine)"}`, async () => {
    service(["./prog"], {}, { prog: script("grep NoNewPrivs /proc/self/status") });
    for (const { way, node, skip } of WAYS) if (!skip) expect((await run({ node })).stdout, way).toBe("NoNewPrivs:\t1\n");
  });

  it("on a server with no setpriv it starts without it", async () => {
    service(["./prog", "a b", ""], {}, { prog: script('grep NoNewPrivs /proc/self/status; printf "<%s>" "$@"') });
    const mine = /^NoNewPrivs:.*$/m.exec(readFileSync("/proc/self/status", "utf8"))![0];
    for (const { way, node, skip } of WAYS) if (!skip) expect((await run({ node: [...node, ...NO_SETPRIV] })).stdout, way).toBe(`${mine}\n<a b><>`);
  });
});

describe("which program runs", () => {
  it("a copy that the console's store installed starts with its arguments and settings", async () => {
    rmSync(join(root, ".home"), { recursive: true });
    const store = new SvcStore(root);
    store.ensureLayout();
    const app = join(tmp, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    writeFileSync(join(app, "bin", "tool"), '#!/bin/sh\necho "$PAIR"\nprintf "<%s>" "$@"\ncat conf.txt\n');
    writeFileSync(join(app, "conf.txt"), "conf\n");
    const { proposal } = await store.addProposal({
      name: "demo", update: false, agentId: "agent-1", about: "prints", argv: ["./bin/tool", "--conf=conf.txt", "", "Grüße", join(root, "demo", "files", "conf.txt")],
      settings: { PAIR: "SOL/USDC" }, sliceMb: 512,
    }, packDir(app));
    store.install(proposal.id);
    expect(await run()).toEqual({ code: 0, signal: null, stderr: "", stdout: `SOL/USDC\n<--conf=conf.txt><><Grüße><${join(root, "demo", "files", "conf.txt")}>conf\n` });
  });

  it("refuses an absolute argument outside the copy, also after = (R2)", async () => {
    const files = join(root, "demo", "files");
    for (const a of ["/etc/hostname", "--file=/etc/hostname", "../x", "--file=../x", `${files}x`, `${files}/../service.run`, `--file=${join(root, ".records")}`]) {
      marks([a]);
      const r = await run();
      refused(r, /argument 1/, a);
      expect(r.stderr, a).not.toContain(a);
    }
    for (const prog of ["/bin/echo", "../prog", "./none/../prog", "-x"]) {
      service([prog]);
      refused(await run(), /argument 0/, prog);
    }
    marks([files, `--file=${files}/prog`]);
    expect((await run()).stdout).toBe("ran\n");
  });

  it("a bare name is the first file on the program's PATH that can run, under its own name", async () => {
    const bin = join(tmp, "node-dir");
    mkdirSync(join(bin, "printf"), { recursive: true });
    writeFileSync(join(bin, "true"), "#!/bin/sh\necho not this one\n", { mode: 0o644 });
    writeFileSync(join(bin, "real-tool"), '#!/bin/sh\necho "$0"; echo "$PATH"\n', { mode: 0o755 });
    symlinkSync("real-tool", join(bin, "tool"));
    const node = nodeAt(join(bin, "node"));
    service(["tool"]);
    expect((await run({ node })).stdout).toBe(`${join(bin, "tool")}\n${bin}:/usr/local/bin:/usr/bin:/bin\n`);
    // A folder of that name and a file that cannot run: the next folder of the PATH has the program.
    service(["printf", "%s", "ok"]);
    expect((await run({ node })).stdout).toBe("ok");
    service(["true"]);
    expect(await run({ node })).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
    service(["no-such-program-x"]);
    refused(await run({ node }), /PATH/);
  });

  it("the PATH names the folder of node one time", async () => {
    service(["env"]);
    expect(envOf((await run({ node: nodeAt("/usr/bin/node") })).stdout).PATH).toBe("/usr/bin:/usr/local/bin:/bin");
  });

  it("a service of node runs with the node of the console", async () => {
    service(["node", "bot.mjs", "x"], {}, { "bot.mjs": { text: 'console.log(process.execPath, process.argv[2]);\n' } });
    expect(await run()).toEqual({ code: 0, signal: null, stdout: `${process.execPath} x\n`, stderr: "" });
  });

  it("refuses a file of the copy that cannot run, that the group can write, or that is a link or a folder", async () => {
    const bad: Record<string, (files: string) => void> = {
      "not executable": (f) => chmodSync(join(f, "prog"), 0o440),
      "the group can write": (f) => chmodSync(join(f, "prog"), 0o570),
      "every account can write": (f) => chmodSync(join(f, "prog"), 0o552),
      "a link": (f) => { renameSync(join(f, "prog"), join(f, "real")); symlinkSync("real", join(f, "prog")); },
      "a folder": (f) => { rmSync(join(f, "prog")); mkdirSync(join(f, "prog")); },
      "not there": (f) => rmSync(join(f, "prog")),
    };
    for (const [label, change] of Object.entries(bad)) {
      change(join(marks(), "files"));
      refused(await run(), /the program/, label);
    }
    // The same for a file in a folder that is a link.
    const dir = service(["bin/prog"], {}, { "real/prog": script("echo ran") });
    symlinkSync("real", join(dir, "files", "bin"));
    refused(await run(), /the program/, "a folder that is a link");
  });

  it("works on a services folder with a link above it", async () => {
    marks();
    symlinkSync(tmp, join(tmp, "way"));
    expect((await run({ args: [join(tmp, "way", "services"), "demo"] })).stdout).toBe("ran\n");
  });
});

describe("only what the console wrote", () => {
  const twin = (p: string): void => {
    const mode = modeOf(p);
    if (mode === 0o555) chmodSync(p, 0o755); // a folder that moves needs its write right
    renameSync(p, join(tmp, "twin"));
    chmodSync(join(tmp, "twin"), mode);
    symlinkSync(join(tmp, "twin"), p);
  };
  const cases: [string, RegExp, (dir: string) => void][] = [
    ["service.run is a link", /service\.run is a link/, (d) => twin(join(d, "service.run"))],
    ["the group can write service.run", /can write service\.run/, (d) => chmodSync(join(d, "service.run"), 0o460)],
    ["every account can write service.run", /can write service\.run/, (d) => chmodSync(join(d, "service.run"), 0o442)],
    ["service.run is a folder", /service\.run is not a file/, (d) => { rmSync(join(d, "service.run")); mkdirSync(join(d, "service.run")); }],
    ["service.run is not there", /service\.run cannot be read/, (d) => rmSync(join(d, "service.run"))],
    ["service.run has another version", /version/, (d) => { rmSync(join(d, "service.run")); writeFileSync(join(d, "service.run"), "2\0", { mode: 0o440 }); }],
    ["service.run is too large", /larger/, (d) => { rmSync(join(d, "service.run")); writeFileSync(join(d, "service.run"), Buffer.alloc(RUN_FILE_MAX_BYTES + 1), { mode: 0o440 }); }],
    ["files is a link", /files is a link/, (d) => twin(join(d, "files"))],
    ["the group can write files", /can write files/, (d) => chmodSync(join(d, "files"), 0o2770)],
    ["files is a file", /files is not a folder/, (d) => { rmSync(join(d, "files"), { recursive: true }); linkSync(join(d, "service.run"), join(d, "files")); }],
    ["HOME is a link", /HOME is a link/, () => twin(join(root, ".home"))],
    ["the group can write HOME", /can write HOME/, () => chmodSync(join(root, ".home"), 0o775)],
    ["HOME is not empty", /HOME is not empty/, () => {
      chmodSync(join(root, ".home"), 0o755);
      writeFileSync(join(root, ".home", ".profile"), "");
      chmodSync(join(root, ".home"), 0o555);
    }],
    ["HOME is not there", /HOME cannot be read/, () => rmSync(join(root, ".home"), { recursive: true })],
    ["the service's folder is a link", /folder of the service is a link/, (d) => twin(d)],
    ["the group can write the service's folder", /can write the folder of the service/, (d) => chmodSync(d, 0o2770)],
    ["there is no such service", /folder of the service cannot be read/, (d) => rmSync(d, { recursive: true })],
    ["the group can write the services folder", /can write the services folder/, () => chmodSync(root, 0o2770)],
    ["the services folder is a link", /services folder is a link/, () => twin(root)],
  ];
  it.each(cases)("refuses when %s", async (_label, why, change) => {
    const dir = marks();
    change(dir);
    refused(await run(), why);
    expect(readdirSync(join(hook, "home"))).toEqual([]);
  });

  it("refuses a services folder of another account", async () => {
    refused(await run({ args: ["/", "demo"] }), /services folder is not of this account/);
  });
});

describe.each(WAYS.map((w) => [w.way + w.skip, w] as const))("the end of a program that runs %s", (_label, { node, child, skip }) => {
  it.skipIf(skip)("its exit code comes through", async () => {
    service(["./prog"], {}, { prog: script("echo out; echo err >&2; exit 7") });
    expect(await run({ node })).toEqual({ code: 7, signal: null, stdout: "out\n", stderr: "err\n" });
  });

  it.skipIf(skip)("the signal that ended it comes through", async () => {
    service(["./prog"], {}, { prog: script('kill -s "$(cat sig)" $$; sleep 5; echo "still here"'), sig: { text: "" } });
    // PIPE only as a child: node ignores PIPE, and execve keeps that for the program, as the user
    // manager does for each unit.
    for (const s of ["KILL", "TERM", "USR1", "HUP", ...(child ? ["PIPE"] : [])]) {
      chmodSync(join(root, "demo", "files", "sig"), 0o640);
      writeFileSync(join(root, "demo", "files", "sig"), s);
      expect(await run({ node }), s).toEqual({ code: null, signal: `SIG${s}`, stdout: "", stderr: "" });
    }
  });

  it.skipIf(skip)("TERM and INT end it", async () => {
    service(["./prog"], {}, { prog: script('echo "pid $$"\nexec sleep 60') });
    for (const s of ["SIGTERM", "SIGINT"] as const) {
      const p = start({ node });
      const pid = Number((await p.said(/^pid (\d+)\n/))[1]);
      track(pid);
      expect(pid === p.pid, s).toBe(!child);
      process.kill(p.pid, s);
      expect(await p.done, s).toEqual({ code: null, signal: s, stdout: `pid ${pid}\n`, stderr: "" });
      expect(startOf(pid), s).toBe("");
    }
  });

  it.skipIf(skip)("a program that handles TERM ends in its own way", async () => {
    service(["./prog"], {}, { prog: script(`trap 'echo bye; exit 7' TERM\necho "pid $$"\nwhile :; do sleep 0.05; done`) });
    const p = start({ node });
    track(Number((await p.said(/^pid (\d+)\n/))[1]));
    process.kill(p.pid, "SIGTERM");
    const r = await p.done;
    expect([r.code, r.signal, r.stdout.split("\n").slice(1)]).toEqual([7, null, ["bye", ""]]);
  });
});

it("a program that cannot start gives one line (with no setpriv)", async () => {
  service(["./prog"], {}, { prog: { text: "#!/no/such/interpreter\n", mode: 0o550 } });
  for (const { way, node, skip } of WAYS) if (!skip) refused(await run({ node: [...node, ...NO_SETPRIV] }), /could not start/, way);
});
