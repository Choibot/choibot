#!/usr/bin/env node
// @ts-check
// bin/svc-run.mjs: the launcher of one service on basic protection. The unit of a service runs
//   node bin/svc-run.mjs <root> <name>
// <root> is the services folder of the console. The launcher starts the program of <root>/<name>
// as service.run says: the argv and the settings that the user approved. Of its own env it passes
// on LANG and TZ only.
// There is one account, so there is no wall between accounts here. The launcher runs only in the
// unit of its service (a service runs only after the user pressed Start), it runs only what the
// console wrote, and the program gets a small env, an empty HOME and one folder for its data.
// On strong protection svc-run of deploy/choibot-agent-exec does this work, with the same rules.
// It imports only node's own modules and two files with no imports of their own. When a check
// fails it says one line and ends with 1.
import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { NEW_NAMES, OLD_NAMES } from "../server/names.mjs";
import { cgroupFor, checkArgv, checkName, parseRunFile, progFile, RUN_FILE_MAX_BYTES } from "../server/svc/rules.mjs";

const SETPRIV = "/usr/bin/setpriv";
const uid = process.getuid?.() ?? -1;

/**
 * A call of node that can fail. Its own text can hold a path or a value, so the line is ours.
 * @template T
 * @param {string} why
 * @param {() => T} call
 * @returns {T}
 */
function need(why, call) {
  try {
    return call();
  } catch {
    throw new Error(why);
  }
}

/**
 * A file or folder that only this account can have written: no link, the right kind, of this
 * account, and no write right for the group or for others.
 * @param {string} what
 * @param {string} path
 * @param {"file" | "folder"} kind
 */
function own(what, path, kind) {
  const st = need(`${what} cannot be read`, () => lstatSync(path));
  if (st.isSymbolicLink()) throw new Error(`${what} is a link`);
  if (!(kind === "file" ? st.isFile() : st.isDirectory())) throw new Error(`${what} is not a ${kind}`);
  if (st.uid !== uid) throw new Error(`${what} is not of this account`);
  if (st.mode & 0o022) throw new Error(`other accounts can write ${what}`);
}

/**
 * The two places that are not under <root>: the cgroup file and the home.
 * SVC_RUN_TEST_DIR is for the tests of this file: a test has no service unit, so the cgroup line
 * comes from <dir>/cgroup, and the home is <dir>/home. It moves these two and turns off no check.
 * The folder must be its own real path and of this account alone. The unit of a service never has
 * it. A person of this account who sets it by hand gets no more than that account has.
 * @returns {{ cgroup: string; home: string }}
 */
function places() {
  const dir = process.env.SVC_RUN_TEST_DIR;
  if (dir === undefined) return { cgroup: "/proc/self/cgroup", home: homedir() };
  own("the folder of SVC_RUN_TEST_DIR", dir, "folder");
  if (!isAbsolute(dir) || need("SVC_RUN_TEST_DIR cannot be read", () => realpathSync(dir)) !== dir) {
    throw new Error("SVC_RUN_TEST_DIR must be a real absolute path");
  }
  return { cgroup: join(dir, "cgroup"), home: join(dir, "home") };
}

/**
 * The launcher runs in the unit of this service and nowhere else. An install has the old or the
 * new names, and the env of the unit does not say which, so both are good. cgroup v2 only.
 * @param {string} file
 * @param {string} name
 */
function checkUnit(file, name) {
  const why = `the service "${name}" is not in its own unit (start it on the Server page)`;
  const line = need(why, () => readFileSync(file, "utf8")).split("\n").find((l) => l.startsWith("0::"));
  if (![NEW_NAMES, OLD_NAMES].some((n) => line === `0::${cgroupFor(uid, name, n)}`)) throw new Error(why);
}

/**
 * The file that starts. A bare name is the first file on the program's PATH that can run; a link
 * stays a link, because some programs look at the name of their call. Else it is a file of the
 * copy, with no link in its way.
 * @param {string[]} argv
 * @param {string} files the folder of the program copy
 * @param {string[]} path
 * @returns {string}
 */
function program(argv, files, path) {
  const rel = progFile(argv[0]);
  // The one file of the copy that matters here is the program, and the checks below are on disk.
  const bad = checkArgv(argv, files, new Set(rel === null ? [] : [rel]));
  if (bad) throw new Error(bad);
  if (rel === null) {
    const found = path.map((d) => join(d, argv[0])).find((p) => {
      try {
        accessSync(p, constants.X_OK);
        return statSync(p).isFile();
      } catch {
        return false;
      }
    });
    if (!found) throw new Error("the program is not on the PATH of a service");
    return found;
  }
  const file = join(files, rel);
  const missing = "the program cannot run: it is not in the copy, or it is not executable";
  // A link above <root> is good, so the copy folder is resolved too.
  const real = need(missing, () => [realpathSync(file), join(realpathSync(files), rel)]);
  if (real[0] !== real[1]) throw new Error("the program is a link");
  own("the program", file, "file");
  need(missing, () => accessSync(file, constants.X_OK));
  return file;
}

/**
 * A folder for the data of services; made when it is not there, closed to other accounts.
 * @param {string} path
 * @param {boolean} [close] also close a folder that was there
 */
function dataFolder(path, close = false) {
  const why = "the data folder of the service must be a folder of this account";
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch { /* it is there, or the next line says no */ }
  const st = need(why, () => lstatSync(path));
  if (!st.isDirectory() || st.uid !== uid) throw new Error(why);
  if (close && (st.mode & 0o7777) !== 0o700) need(why, () => chmodSync(path, 0o700));
}

/**
 * Start the program. With execve it takes the place of this process: the memory of the launcher
 * goes, and the signals and the exit code are the program's own. It is for setpriv only: node
 * aborts when execve fails, and a program that the kernel cannot start is then a line of setpriv.
 * Else (no setpriv, or a Node before 22.15, which has no execve) the program is a child, and this
 * process passes on TERM, INT and the end.
 * @param {string[]} cmd the file that starts, then its arguments
 * @param {Record<string, string>} env
 */
function start(cmd, env) {
  if (process.execve && cmd[0] === SETPRIV) process.execve(cmd[0], cmd, /** @type {any} */ (env));
  /** @type {NodeJS.Signals[]} */
  const forward = ["SIGTERM", "SIGINT"];
  // Before the start, so no signal comes in between. A listener runs only after this function.
  for (const s of forward) process.on(s, () => child.kill(s));
  // node adds its own NODE_V8_COVERAGE to the env of a child that does not name this key.
  const child = spawn(cmd[0], cmd.slice(1), { stdio: "inherit", env: /** @type {any} */ ({ ...env, NODE_V8_COVERAGE: undefined }) });
  child.on("error", () => fail(new Error("the program could not start")));
  child.on("exit", (code, signal) => {
    if (!signal) process.exit(code ?? 1);
    // End in the same way, so the unit shows the signal. node ignores some signals (PIPE) until a
    // listener comes and goes: then the signal has its usual effect again.
    if (signal !== "SIGKILL") process.once(signal, () => {});
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  });
}

/** @param {unknown} e */
function fail(e) {
  const why = (e instanceof Error ? e.message : "an error").split("\n")[0];
  console.error(`svc-run: ${why}`);
  process.exitCode = 1;
}

/** @param {string[]} args */
function main(args) {
  if (args.length !== 2 || !isAbsolute(args[0])) throw new Error("give the services folder (an absolute path) and the name of the service");
  const root = resolve(args[0]);
  const name = args[1];
  const badName = checkName(name);
  if (badName) throw new Error(badName);
  const { cgroup, home } = places();
  checkUnit(cgroup, name);

  const dir = join(root, name);
  const files = join(dir, "files");
  const runPath = join(dir, "service.run");
  const ownHome = join(root, ".home");
  own("the services folder", root, "folder");
  own("the folder of the service", dir, "folder");
  own("files", files, "folder");
  own("service.run", runPath, "file");
  own("HOME", ownHome, "folder");
  if (need("HOME cannot be read", () => readdirSync(ownHome)).length) throw new Error("HOME is not empty");

  if (need("service.run cannot be read", () => lstatSync(runPath)).size > RUN_FILE_MAX_BYTES) throw new Error(`service.run: larger than ${RUN_FILE_MAX_BYTES} bytes`);
  const { argv, settings } = parseRunFile(need("service.run cannot be read", () => readFileSync(runPath)));
  // Not the PATH of the user manager: it is not the same on each server. The folder of this node
  // comes first: a service of `node` then runs where node is in the home.
  const path = [...new Set([dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"])];
  const file = program(argv, files, path);

  // All checks are done: from here on the launcher changes something.
  if (!isAbsolute(home)) throw new Error("the home of this account is not known");
  const data = join(home, "services");
  // This home is the person's own: a "services" folder that was there keeps its mode.
  dataFolder(data);
  dataFolder(join(data, name), true);

  /** @type {Record<string, string>} */
  const env = { PATH: path.join(":"), HOME: ownHome };
  for (const k of ["LANG", "TZ"]) {
    const v = process.env[k];
    if (v && !/[\u0000-\u001f\u007f]/.test(v)) env[k] = v;
  }
  // The settings cannot name a key of the console: parseRunFile refuses it.
  Object.assign(env, { SERVICE_NAME: name, SERVICE_DATA: join(data, name) }, settings);

  need("files cannot be opened", () => process.chdir(files));
  const cmd = [file, ...argv.slice(1)];
  let setpriv = true;
  try {
    accessSync(SETPRIV, constants.X_OK);
  } catch {
    setpriv = false;
  }
  start(setpriv ? [SETPRIV, "--no-new-privs", "--", ...cmd] : cmd, env);
}

try {
  main(process.argv.slice(2));
} catch (e) {
  fail(e);
}
