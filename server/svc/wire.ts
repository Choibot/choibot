// server/svc/wire.ts — what the console's start (server/index.ts) gives the services of this
// server: the real calls of its user manager, and the folders, the helper and the limits for each
// kind of protection. Nothing here runs at import, and svcWiring reads no file and calls nothing.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { AGENT_EXEC_DEFAULTS } from "../chief/hardened.js";
import type { Run } from "./control.js";
import type { SvcHelper } from "./helper.js";
import type { SvcManagerOpts } from "./manager.js";
import { sliceLimits, type StrongRun } from "./units.js";

export const RUN_MS = 30_000;
const RUN_MAX_BYTES = 4 * 1024 * 1024;
const NEEDS_UPDATE = "the server needs an update before it can run services";

type ExecCb = (err: (Error & { code?: unknown }) | null, stdout: string, stderr: string) => void;
type Exec = (cmd: string, args: string[], opts: { timeout: number; maxBuffer: number; encoding: "utf8" }, cb: ExecCb) => unknown;

/**
 * A `Run` on an execFile. It never throws: an end with a code gives that code, and a program
 * that is not there, a signal or a call that took too long give code 1 with one line.
 */
export function runWith(exec: Exec): Run {
  return (cmd, args) => new Promise((resolve) => {
    try {
      exec(cmd, args, { timeout: RUN_MS, maxBuffer: RUN_MAX_BYTES, encoding: "utf8" }, (err, stdout, stderr) => {
        if (!err) resolve({ code: 0, stdout, stderr });
        else if (typeof err.code === "number") resolve({ code: err.code, stdout, stderr });
        else resolve({ code: 1, stdout, stderr: stderr || err.message });
      });
    } catch (e) {
      resolve({ code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** The user manager of this server: systemctl and journalctl of the PATH. Only server/index.ts passes it; no test calls it. */
export const systemRun: Run = runWith((cmd, args, opts, cb) => execFile(cmd, args, opts, cb));

/** The home folder of a local account, from the text of /etc/passwd; null: no entry, or no absolute path. */
export function homeOfUid(passwd: string, uid: number): string | null {
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f.length >= 7 && !f[0].startsWith("#") && f[2] === String(uid)) return f[5].startsWith("/") ? f[5] : null;
  }
  return null;
}

/**
 * Which protection the services have. It follows the config (the agents' account), not the check
 * of the helper: with the agents' account and a helper that gave no answer, the services stay
 * strong (each Start then says "needs an update") and no program runs as the console's account.
 * The paths are those of the helper's check in server/index.ts (the config, or AGENT_EXEC_DEFAULTS).
 */
export function strongOf(uid: number | null, probed: StrongRun | undefined, env: Record<string, string | undefined>): StrongRun | null {
  if (uid === null) return null;
  return probed ?? { sudo: env.AGENT_SUDO_BIN ?? AGENT_EXEC_DEFAULTS.sudo, helper: env.AGENT_EXEC_HELPER ?? AGENT_EXEC_DEFAULTS.helper, uid };
}

export type SvcWireIn = {
  /** Strong protection: the helper and the agents' uid (strongOf). null: basic protection. */
  strong: StrongRun | null;
  /** SERVICES_DIR of the console's config (the strong set-up writes it). */
  servicesDir: string | undefined;
  /** The text of /etc/passwd: the home of the agents' account. */
  passwd: string;
  /** The home and the data folder of the console's own account. */
  home: string;
  dataDir: string;
  node: string;
  repoDir: string;
  totalMem: number;
  cpus: number;
  helperOf: (x: StrongRun) => SvcHelper;
};

export type SvcWire = Pick<SvcManagerOpts, "helper" | "units" | "slice" | "dataRoot"> & { root: string };

/**
 * Basic protection: the programs' copies in the console's data folder, their data in the home of
 * the console's account, no helper. Strong protection: the services folder of the set-up, the
 * data in the home of the agents' account, the helper. Strong protection with a set-up from
 * before the services (no services folder in the config, or no home of the agents' account):
 * every Start and proposal answers "needs an update", and the folder of the set-up is not used.
 */
export function svcWiring(i: SvcWireIn): SvcWire {
  const slice = sliceLimits(i.totalMem, i.cpus);
  const own = join(i.dataDir, "service-units");
  if (!i.strong) {
    return { root: own, dataRoot: join(i.home, "services"), helper: null, units: { strong: null, basic: { node: i.node, repoDir: i.repoDir, root: own } }, slice };
  }
  const units = { strong: i.strong, basic: null };
  const agentsHome = homeOfUid(i.passwd, i.strong.uid);
  if (!i.servicesDir?.startsWith("/") || agentsHome === null) {
    const helper: SvcHelper = { version: async () => null, pack: () => { throw new Error(NEEDS_UPDATE); } };
    return { root: own, dataRoot: join(agentsHome ?? i.home, "services"), helper, units, slice };
  }
  return { root: i.servicesDir, dataRoot: join(agentsHome, "services"), helper: i.helperOf(i.strong), units, slice };
}
