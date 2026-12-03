// server/svc/wire.test.ts — what the console's start gives the services: the folders, the helper
// and the limits of each kind of protection, and the shape of the real calls of the user manager.
// No test calls a real program: runWith gets a fake of execFile, and the helper is a fake.
import { describe, expect, it } from "vitest";
import type { SvcHelper } from "./helper.js";
import { homeOfUid, RUN_MS, runWith, strongOf, svcWiring, type SvcWireIn } from "./wire.js";

const GIB = 1024 ** 3;
const PASSWD = [
  "root:x:0:0:root:/root:/bin/bash",
  "# a note",
  "console:x:1000:1000::/home/console:/bin/bash",
  "agent:x:1001:1001:the agents:/home/agent:/bin/bash",
  "odd:x:1002:1002::relative/home:/bin/sh",
  "short:x:1003",
  "",
].join("\n");
const STRONG = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 };
const HELPER: SvcHelper = { version: async () => 1, pack: () => { throw new Error("not in this test"); } };

const input = (o: Partial<SvcWireIn> = {}): SvcWireIn => ({
  strong: null, servicesDir: undefined, passwd: PASSWD, home: "/home/console", dataDir: "/home/console/.local/share/app",
  node: "/usr/bin/node", repoDir: "/home/console/app", totalMem: 1.9 * GIB, cpus: 1, helperOf: () => HELPER, ...o,
});

describe("homeOfUid", () => {
  it("gives the home folder of an account, and null for no entry or a home that is no absolute path", () => {
    expect(homeOfUid(PASSWD, 1001)).toBe("/home/agent");
    expect(homeOfUid(PASSWD, 0)).toBe("/root");
    expect(homeOfUid(PASSWD, 1002)).toBeNull();
    expect(homeOfUid(PASSWD, 1003)).toBeNull();
    expect(homeOfUid(PASSWD, 2000)).toBeNull();
    expect(homeOfUid("", 1001)).toBeNull();
  });
});

describe("strongOf", () => {
  const probed = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/agent-exec", uid: 1200 };

  it("no agents' account: basic protection", () => {
    expect(strongOf(null, undefined, {})).toBeNull();
  });

  it("the agents' account and a helper that passed its check: that helper", () => {
    expect(strongOf(1200, probed, {})).toBe(probed);
  });

  it("the agents' account and a helper that gave no answer: still strong, never a run as the console's account", () => {
    expect(strongOf(1200, undefined, {})).toEqual({ sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1200 });
    expect(strongOf(1200, undefined, { AGENT_SUDO_BIN: "/opt/sudo", AGENT_EXEC_HELPER: "/opt/helper" })).toEqual({ sudo: "/opt/sudo", helper: "/opt/helper", uid: 1200 });
  });
});

describe("svcWiring", () => {
  it("basic protection: the folders of the console's own account, and no helper", () => {
    const w = svcWiring(input({ servicesDir: "/srv/app/services" }));
    expect(w).toEqual({
      root: "/home/console/.local/share/app/service-units", dataRoot: "/home/console/services", helper: null,
      units: { strong: null, basic: { node: "/usr/bin/node", repoDir: "/home/console/app", root: "/home/console/.local/share/app/service-units" } },
      slice: { memMb: 512, cpuPercent: 50 },
    });
  });

  it("strong protection: the services folder of the set-up, the home of the agents' account and the helper", () => {
    const asked: unknown[] = [];
    const w = svcWiring(input({ strong: STRONG, servicesDir: "/srv/app/services", totalMem: 7.7 * GIB, cpus: 4, helperOf: (x) => { asked.push(x); return HELPER; } }));
    expect(w).toEqual({
      root: "/srv/app/services", dataRoot: "/home/agent/services", helper: HELPER,
      units: { strong: STRONG, basic: null }, slice: { memMb: 2048, cpuPercent: 200 },
    });
    expect(asked).toEqual([STRONG]);
  });

  it("strong protection with a set-up from before the services: the server needs an update, and no helper is called", async () => {
    for (const o of [{ servicesDir: undefined }, { servicesDir: "" }, { servicesDir: "srv/services" }, { servicesDir: "/srv/app/services", passwd: "" }]) {
      const w = svcWiring(input({ strong: STRONG, helperOf: () => { throw new Error("the helper must not be made"); }, ...o }));
      expect(w.units).toEqual({ strong: STRONG, basic: null });
      // Not the folder of the set-up: nothing is written there before the set-up ran again.
      expect(w.root).toBe("/home/console/.local/share/app/service-units");
      expect(w.helper).not.toBeNull();
      expect(await w.helper!.version()).toBeNull();
      expect(() => w.helper!.pack("/home/agent/app")).toThrow("the server needs an update before it can run services");
    }
  });
});

describe("runWith", () => {
  type Cb = (err: (Error & { code?: unknown }) | null, stdout: string, stderr: string) => void;
  const fake = (answer: (cb: Cb) => void) => {
    const calls: unknown[][] = [];
    const run = runWith((cmd, args, opts, cb) => { calls.push([cmd, args, opts]); answer(cb); });
    return { run, calls };
  };

  it("gives the code and the texts of a call that ends well, with a time limit", async () => {
    const { run, calls } = fake((cb) => cb(null, "ActiveState=active\n", ""));
    expect(await run("systemctl", ["--user", "show", "x.service"])).toEqual({ code: 0, stdout: "ActiveState=active\n", stderr: "" });
    expect(calls).toEqual([["systemctl", ["--user", "show", "x.service"], { timeout: RUN_MS, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }]]);
    expect(RUN_MS).toBe(30_000);
  });

  it("a call that ends with a code gives that code and does not throw", async () => {
    const { run } = fake((cb) => cb(Object.assign(new Error("Command failed: systemctl"), { code: 5 }), "", "Unit x.service not found.\n"));
    expect(await run("systemctl", ["--user", "stop", "x.service"])).toEqual({ code: 5, stdout: "", stderr: "Unit x.service not found.\n" });
  });

  it("a program that is not there, or a call that took too long, is code 1 with one line", async () => {
    const gone = fake((cb) => cb(Object.assign(new Error("spawn journalctl ENOENT"), { code: "ENOENT" }), "", ""));
    expect(await gone.run("journalctl", ["--user", "-n", "5"])).toEqual({ code: 1, stdout: "", stderr: "spawn journalctl ENOENT" });
    const slow = fake((cb) => cb(Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM", code: null }), "part", ""));
    expect(await slow.run("systemctl", ["--user", "daemon-reload"])).toEqual({ code: 1, stdout: "part", stderr: "Command failed" });
    const thrown = runWith(() => { throw new Error("no such thing"); });
    expect(await thrown("systemctl", ["--user", "daemon-reload"])).toEqual({ code: 1, stdout: "", stderr: "no such thing" });
  });
});
