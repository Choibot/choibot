// scripts/path-test/fakes/onesignin-preload.mjs — one stand-in INSIDE the console process of the
// one sign-in instance proofs (scripts/path-test/onesignin.mjs). The proofs load it with
// NODE_OPTIONS=--import (through the node shim, node-onesignin); nothing of the product loads it.
//
// One fact of the machine: the gate of the one sign-in reads `--version` of the root-owned copy
// of Claude (server/agents/onesignin.ts, <tools dir>/bin/claude, made by the root step). An
// instance cannot make that root path. So an execFile of exactly ONESIGNIN_ROOT_CLAUDE_FROM runs
// ONESIGNIN_ROOT_CLAUDE (a fake of the run) in its place, with the same args and options. Every
// other call is not changed. Without both values, nothing is changed.
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const from = process.env.ONESIGNIN_ROOT_CLAUDE_FROM ?? "";
const to = process.env.ONESIGNIN_ROOT_CLAUDE ?? "";
if (from.startsWith("/") && to.startsWith("/")) {
  const real = cp.execFile;
  const patched = function execFile(file, ...rest) {
    return real.call(this, file === from ? to : file, ...rest);
  };
  // promisify(execFile) keeps its own form ({ stdout, stderr }) for every other caller.
  patched[promisify.custom] = real[promisify.custom];
  cp.execFile = patched;
  syncBuiltinESMExports();
}
