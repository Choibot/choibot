// server/agents/testdata/headless/helper-rig.ts — the fake helper of a test in one folder
// (<root>/helper): sudo (a link to fake-sudo.sh), keep (SUDO_ENV_KEEP), helper (it runs
// fake-helper.mjs), agent-exec.conf, run (HEADLESS_DIR), bin (AGENT_PATH: a link to node only, so
// a real tool of this machine is not on it), faults and calls.jsonl.
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SUDO_ENV_KEEP, type AgentExec } from "../../terminal.js";
import { HOLDER_SCRIPT } from "../../headless/local.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));

// One call of the fake helper (its CALL_LOG line).
export type HelperCall = { verb: string; args: string[]; cgroup: string; keys: string[] };

export type HelperRig = {
  dir: string;
  exec: AgentExec;
  runDir: string;                                      // HEADLESS_DIR
  bin: string;                                         // the first entry of AGENT_PATH
  node: string;                                        // node on AGENT_PATH (a tool command)
  conf(keys: Record<string, string>): void;            // more conf keys (they stay)
  fault(verb: string, ...lines: string[]): void;       // the next calls of verb take these lines
  calls(): HelperCall[];
};

export function helperRig(root: string, keys: Record<string, string> = {}): HelperRig {
  const dir = join(root, "helper");
  const bin = join(dir, "bin");
  const runDir = join(dir, "run");
  for (const d of [bin, join(dir, "faults"), join(dir, "home")]) mkdirSync(d, { recursive: true });
  mkdirSync(runDir, { mode: 0o700 });
  chmodSync(runDir, 0o700);
  symlinkSync(join(HERE, "fake-sudo.sh"), join(dir, "sudo"));
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(dir, "keep"), `${SUDO_ENV_KEEP.join("\n")}\n`);
  writeFileSync(join(dir, "helper"), `#!/bin/sh\nexec /usr/bin/env -u PWD '${process.execPath}' '${join(HERE, "fake-helper.mjs")}' "$@"\n`, { mode: 0o755 });
  let all: Record<string, string> = {
    HEADLESS_DIR: runDir, AGENT_PATH: `${bin}:/usr/bin:/bin`, AGENT_HOME: join(dir, "home"), HOLDER: HOLDER_SCRIPT,
    FAKE_LOG_DIR: root, CALL_LOG: join(dir, "calls.jsonl"), FAULTS: join(dir, "faults"), ...keys,
  };
  const write = () => writeFileSync(join(dir, "agent-exec.conf"), Object.entries(all).map(([k, v]) => `${k}=${v}\n`).join(""));
  write();
  return {
    dir, runDir, bin, node: join(bin, "node"),
    exec: { sudo: join(dir, "sudo"), helper: join(dir, "helper"), uid: process.getuid!() },
    conf(more) { all = { ...all, ...more }; write(); },
    fault(verb, ...lines) { writeFileSync(join(dir, "faults", verb), `${lines.join("\n")}\n`); },
    calls() {
      try {
        return readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as HelperCall);
      } catch { return []; }
    },
  };
}
