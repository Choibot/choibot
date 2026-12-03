// server/svc/units.ts — the text of a service's unit and of the slice that holds every service,
// for the console's own user manager. The text is a fixed template: only a checked name, numbers
// and paths of the console's config go in, never words of an agent.
import type { Names } from "../names.mjs";
import { checkName, MEMORY_MIN_MB, sliceChain } from "./rules.mjs";

// Strong protection: the helper runs and stops the program as the agents' account.
export type StrongRun = { sudo: string; helper: string; uid: number };
// Basic protection: the app's own launcher runs the program as the console's account.
export type BasicRun = { node: string; repoDir: string; root: string };

// A path of the console's config, as it goes into a unit line: absolute, and none of the
// characters that a unit file reads in a special way (space, quotes, %, $, \, ;).
const PATH_RE = /^\/[A-Za-z0-9._+@/-]*$/;

function confPath(what: string, p: string): string {
  if (typeof p !== "string" || !PATH_RE.test(p)) throw new Error(`service unit: ${what} is not a plain absolute path`);
  return p;
}

function checkedName(name: string): string {
  const bad = checkName(name);
  if (bad) throw new Error(`service unit: ${bad}`);
  return name;
}

const wholeAbove0 = (x: number): boolean => Number.isSafeInteger(x) && x > 0;

/** The unit file name of a service: <prefix><name>.service. */
export function unitName(name: string, n: Readonly<Names>): string {
  return `${n.svcUnitPrefix}${checkedName(name)}.service`;
}

export function renderServiceUnit(o: {
  name: string; memoryMb: number; n: Readonly<Names>; strong: StrongRun | null; basic: BasicRun | null;
}): string {
  const name = checkedName(o.name);
  if (!Number.isSafeInteger(o.memoryMb) || o.memoryMb < MEMORY_MIN_MB) throw new Error(`service unit: memory is a whole number of MB, at least ${MEMORY_MIN_MB}`);
  const { strong, basic } = o;
  let exec: string[];
  if (strong && !basic) {
    if (!Number.isSafeInteger(strong.uid) || strong.uid < 0) throw new Error("service unit: bad uid");
    const as = `${confPath("sudo", strong.sudo)} -n -u #${strong.uid} ${confPath("helper", strong.helper)}`;
    exec = [`ExecStart=${as} svc-run ${name}`, `ExecStop=${as} svc-stop`, `ExecStopPost=${as} svc-stop`];
  } else if (basic && !strong) {
    exec = [`ExecStart=${confPath("node", basic.node)} ${confPath("repoDir", basic.repoDir)}/bin/svc-run.mjs ${confPath("root", basic.root)} ${name}`];
  } else {
    throw new Error("service unit: give one of strong and basic");
  }
  return [
    "[Unit]",
    `Description=Service ${name}`,
    "StartLimitIntervalSec=600",
    "StartLimitBurst=5",
    "",
    "[Service]",
    ...exec,
    `Slice=${o.n.svcSlice}`,
    "Restart=always",
    "RestartSec=10s",
    "TimeoutStopSec=20s",
    `MemoryMax=${o.memoryMb}M`,
    "MemorySwapMax=0",
    "CPUQuota=50%",
    "TasksMax=64",
    "LogRateLimitIntervalSec=30s",
    "LogRateLimitBurst=200",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** The slice of all services: the console and the agents win (CPUWeight 20). */
export function renderServicesSlice(l: { memMb: number; cpuPercent: number }): string {
  if (!wholeAbove0(l.memMb) || !wholeAbove0(l.cpuPercent)) throw new Error("services slice: memory and CPU are whole numbers above 0");
  return [
    "[Unit]",
    "Description=Services",
    "",
    "[Slice]",
    `MemoryMax=${l.memMb}M`,
    `CPUQuota=${l.cpuPercent}%`,
    "CPUWeight=20",
    "",
  ].join("\n");
}

/**
 * The parent slice of the services slice (systemd nests <p>-services.slice in <p>.slice). A
 * CPUWeight counts only against siblings, so the weight that lets the console and the agents win
 * goes here too, where the slice competes with app.slice.
 */
export function renderParentSlice(n: Readonly<Names>): string {
  const chain = sliceChain(n.svcSlice);
  if (chain.length !== 2) throw new Error("parent slice: the services slice must be <prefix>-<word>.slice");
  return [
    "[Unit]",
    `Description=Parent of ${n.svcSlice}`,
    "",
    "[Slice]",
    "CPUWeight=20",
    "",
  ].join("\n");
}

const GIB = 1024 ** 3;

/**
 * The limits of the slice from the server's size: memory = a quarter of the RAM, from the RAM
 * rounded up to whole GiB (so a 2 GB server that shows 1.9 GiB gets 512 MB); CPU = half of all
 * CPUs. A CPU count below 1 counts as 1.
 */
export function sliceLimits(totalBytes: number, cpus: number): { memMb: number; cpuPercent: number } {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) throw new Error("services slice: the total memory must be above 0");
  const c = Number.isFinite(cpus) && cpus >= 1 ? Math.floor(cpus) : 1;
  return { memMb: Math.ceil(totalBytes / GIB) * 256, cpuPercent: 50 * c };
}
