// The Lima template of the Mac (deploy/local/mac/choibot.yaml) as data: the host command renders it
// on a made-up Mac (`choibot set ports ...`), and the test reads the result with a small strict
// reader of the YAML forms that the template uses. Then the static check of the Mac scripts for
// the Mac's own bash (3.2) and for tools that only GNU systems have.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Mac, MAC, bareInstall, choibot, endMac, newMac } from "./mac-fake";

// ---- a strict reader of the template's YAML ----------------------------------------------------
// Full-line comments, maps by indent, lists ("- ") at the indent of their key, and these values:
// "quoted strings", numbers, true/false, [] and [a, b]. Any other form is an error, and so is a key
// two times in one map: the test reads the file as Lima reads it, or it fails.
type Line = { text: string; n: number };
export function readYaml(source: string): unknown {
  const lines: Line[] = source.split("\n").map((text, k) => ({ text, n: k + 1 })).filter((l) => l.text.trim() !== "" && !/^\s*#/.test(l.text));
  let i = 0;
  const ind = (l: Line) => l.text.length - l.text.trimStart().length;
  const item = (l: Line, at: number) => ind(l) === at && l.text.slice(at).startsWith("- ");
  const value = (v: string): unknown => {
    if (/^"[^"\\]*"$/.test(v)) return v.slice(1, -1);
    if (/^-?\d+$/.test(v)) return Number(v);
    if (v === "true" || v === "false") return v === "true";
    if (v === "[]") return [];
    if (/^\[[^[\]]+\]$/.test(v)) return v.slice(1, -1).split(",").map((x) => value(x.trim()));
    throw new Error(`not a value of the template's forms: ${v}`);
  };
  const block = (at: number): unknown => {
    if (item(lines[i], at)) {
      const list: unknown[] = [];
      while (i < lines.length && item(lines[i], at)) {
        lines[i] = { ...lines[i], text: " ".repeat(at + 2) + lines[i].text.slice(at + 2) };
        list.push(block(at + 2));
      }
      return list;
    }
    const map: Record<string, unknown> = {};
    while (i < lines.length && ind(lines[i]) === at && !item(lines[i], at)) {
      const l = lines[i];
      const m = /^([A-Za-z0-9_]+):(?: (.+))?$/.exec(l.text.slice(at));
      if (!m) throw new Error(`line ${l.n} is not read: ${l.text}`);
      if (m[1] in map) throw new Error(`line ${l.n}: ${m[1]} two times`);
      i++;
      if (m[2] !== undefined) map[m[1]] = value(m[2]);
      else if (i < lines.length && (ind(lines[i]) > at || item(lines[i], at))) map[m[1]] = block(ind(lines[i]));
      else throw new Error(`line ${l.n}: ${m[1]} has no value`);
    }
    return map;
  };
  const out = block(0);
  if (i !== lines.length) throw new Error(`line ${lines[i].n} is not read: ${lines[i].text}`);
  return out;
}

// ---- Lima's choice of a port-forward rule (pkg/hostagent, Lima 2.x) ----------------------------
// The rules are read in order, and Lima adds its own last rule (each port of 127.0.0.1). A rule
// matches a port of the guest when the port is in its range, the protocol is the same (or "any"),
// and one of these is true: the guest listens on 0.0.0.0 or ::; on the rule's guestIP (default
// 127.0.0.1); on ::1 and the rule's guestIP is 127.0.0.1; or the rule's guestIP is 0.0.0.0 and
// guestIPMustBeZero is false. An ignore rule with a guestIP that is not 0.0.0.0 does not stop a
// port of 0.0.0.0: Lima goes on to the next rule. The default protocol is taken as "any" here,
// the wider of the two, so that the test holds for both.
type Rule = Record<string, unknown>;
const LIMA_LAST: Rule = { guestIP: "127.0.0.1", guestPortRange: [1, 65535], hostIP: "127.0.0.1", lima: true };
const zero = (ip: string) => ip === "0.0.0.0" || ip === "::";
export function forward(rules: Rule[], ip: string, port: number, proto: "tcp" | "udp") {
  for (const r of [...rules, LIMA_LAST]) {
    const gip = String(r.guestIP ?? "127.0.0.1");
    const [lo, hi] = (r.guestPortRange as number[] | undefined) ?? [Number(r.guestPort), Number(r.guestPort)];
    if (port < lo || port > hi) continue;
    if (r.proto !== undefined && r.proto !== "any" && r.proto !== proto) continue;
    const ok = zero(ip) || ip === gip || (ip === "::1" && gip === "127.0.0.1") || (zero(gip) && r.guestIPMustBeZero !== true);
    if (!ok) continue;
    if (r.ignore === true) {
      if (zero(ip) && !zero(gip)) continue;
      return { to: null, rule: r };
    }
    const [hlo] = (r.hostPortRange as number[] | undefined) ?? (r.hostPort !== undefined ? [Number(r.hostPort)] : [lo]);
    return { to: `${String(r.hostIP ?? "127.0.0.1")}:${hlo + (port - lo)}`, rule: r };
  }
  return { to: null, rule: null };
}

const IPS = ["127.0.0.1", "0.0.0.0", "::1", "::", "192.168.5.15"];
const PORTS = [1, 22, 80, 443, 1023, 1024, 3000, 3099, 3100, 3101, 5173, 8080, 65535];
// Each port of the guest that comes to this Mac, as "ip port proto -> host address".
const reached = (rules: Rule[]) => {
  const out: string[] = [];
  for (const ip of IPS) for (const port of PORTS) for (const proto of ["tcp", "udp"] as const) {
    const f = forward(rules, ip, port, proto);
    expect(f.rule, `${ip} ${port} ${proto} reaches no rule`).not.toBeNull();
    expect((f.rule as Rule).lima, `${ip} ${port} ${proto} reaches Lima's own last rule`).toBeUndefined();
    if (f.to) out.push(`${ip} ${port} ${proto} -> ${f.to}`);
  }
  return out;
};
const each = (ports: number[], to = (p: number) => `127.0.0.1:${p}`, ips = ["127.0.0.1", "0.0.0.0", "::1", "::"]) =>
  ips.flatMap((ip) => ports.flatMap((p) => ["tcp", "udp"].map((proto) => `${ip} ${p} ${proto} -> ${to(p)}`)));

// ---- the rendered template ----------------------------------------------------------------------
const made: Mac[] = [];
afterAll(() => { for (const m of made) endMac(m); });

function rendered(chip: "x86_64" | "arm64", ports: string) {
  const m = newMac();
  made.push(m);
  const lock = bareInstall(m, chip);
  const env = chip === "arm64" ? { FAKE_ARM64: "1" } : {};
  const r = choibot(m, ["set", "ports", ports], { env });
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain("The new settings are in force.");
  const text = readFileSync(join(m.cb, "lima/choibot/lima.yaml"), "utf8");
  return { m, lock, text, y: readYaml(text) as Record<string, unknown> };
}

describe("the template, rendered by the host command", () => {
  let off: ReturnType<typeof rendered>;
  beforeAll(() => { off = rendered("x86_64", "off"); }, 60_000);

  it("has only the keys of a known form: no provision step, no shared folder, no network of the host", () => {
    expect(Object.keys(off.y).sort()).toEqual([
      "additionalDisks", "arch", "audio", "containerd", "cpus", "disk", "images", "memory", "mounts", "networkOpts",
      "portForwards", "propagateProxyEnv", "ssh", "user", "video", "vmOpts", "vmType",
    ]);
  });

  it("point 1: no folder of this Mac goes into the Linux system", () => {
    expect(off.y.mounts).toEqual([]);
  });

  it("the driver, the chip, the image and the size", () => {
    expect(off.y.vmType).toBe("vz");
    expect(off.y.arch).toBe("x86_64");
    expect(off.y.images).toEqual([{
      location: `~/.choibot/cache/${off.lock.image_url_x86_64.split("/").pop()}`,
      arch: "x86_64",
      digest: `sha256:${off.lock.image_sha256_x86_64}`,
    }]);
    expect(off.y.cpus).toBe(4);
    expect(off.y.memory).toBe("8GiB");
    expect(off.y.vmOpts).toEqual({ vz: { rosetta: { enabled: false, binfmt: false } } });
    expect(off.y.video).toEqual({ display: "none" });
    expect(off.y.audio).toEqual({ device: "none" });
  });

  it("the disks: a system disk and the data disk that the host command makes and keeps", () => {
    expect(off.y.disk).toBe("20GiB");
    expect(off.y.additionalDisks).toEqual([{ name: "choibot-data", format: true, fsType: "ext4" }]);
    // The host command makes this disk, and gives its mount (Lima: /mnt/lima-<name>) to the set-up.
    const tool = readFileSync(join(MAC, "choibot"), "utf8");
    expect(tool).toMatch(/^DISK=choibot-data\s/m);
    expect(tool).toMatch(/^GUEST_DATA=\/mnt\/lima-\$DISK$/m);
    expect(tool).toContain('lima disk create "$DISK" --size 100GiB --format raw');
    expect(tool).toContain('--data-disk "$GUEST_DATA"');
  });

  it("no key, agent, proxy or loopback of this Mac goes into the Linux system", () => {
    expect(off.y.ssh).toEqual({ loadDotSSHPubKeys: false, forwardAgent: false, forwardX11: false });
    expect(off.y.containerd).toEqual({ system: false, user: false });
    expect(off.y.user).toEqual({ name: "lima", comment: "ChoiBot engine" });
    expect(off.y.networkOpts).toEqual({ hostLoopback: false });
    expect(off.y.propagateProxyEnv).toBe(false);
  });

  it("holds no mark, no path of this Mac and no name of its user", () => {
    const values = off.text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    expect(values).not.toContain("@");
    expect(off.text).not.toContain(off.m.home);
    expect(off.text).not.toContain(off.m.T);
    expect(off.text).not.toMatch(/\/Users\/|\/home\//);
  });

  it("point 2: by default only the console's port comes to this Mac, on 127.0.0.1, with the same number", () => {
    const rules = off.y.portForwards as Rule[];
    expect(rules[0]).toEqual({ guestPort: 3100, hostPort: 3100, hostIP: "127.0.0.1" });
    expect(rules.slice(1)).toEqual([
      { guestPortRange: [1, 65535], proto: "any", ignore: true },
      { guestIP: "0.0.0.0", guestIPMustBeZero: false, guestPortRange: [1, 65535], proto: "any", ignore: true },
    ]);
    // Each port of the guest on each address: only the console's port comes, and Lima's own last
    // rule (each loopback port) is never reached.
    expect(reached(rules).sort()).toEqual(each([3100]).sort());
  });

  it("the simulation itself: with no rules of ours, Lima's last rule takes each loopback port", () => {
    expect(forward([], "127.0.0.1", 8080, "tcp")).toEqual({ to: "127.0.0.1:8080", rule: LIMA_LAST });
    // An ignore rule of 127.0.0.1 alone does not stop a port of 0.0.0.0: the second rule is needed.
    const first = (off.y.portForwards as Rule[]).slice(0, 2);
    expect(forward(first, "0.0.0.0", 8080, "tcp").rule).toBe(LIMA_LAST);
    // A port of another address of the guest matches no rule of 127.0.0.1 (Lima's either).
    expect(forward(first, "192.168.5.15", 8080, "tcp").rule).toBeNull();
  });

  it("set ports <list>: those ports also come, each with the same number, and nothing else", () => {
    const { y, text } = rendered("x86_64", "3000,5173");
    const rules = y.portForwards as Rule[];
    expect(rules.slice(0, 3)).toEqual([
      { guestPort: 3100, hostPort: 3100, hostIP: "127.0.0.1" },
      { guestPort: 3000, hostPort: 3000, hostIP: "127.0.0.1" },
      { guestPort: 5173, hostPort: 5173, hostIP: "127.0.0.1" },
    ]);
    expect(rules.slice(3).every((r) => r.ignore === true)).toBe(true);
    expect(reached(rules).sort()).toEqual(each([3000, 3100, 5173]).sort());
    expect(text.split("\n").filter((l) => !/^\s*#/.test(l) && l.includes("@"))).toEqual([]);
  }, 60_000);

  it("set ports all: each port from 1024, on 127.0.0.1 of this Mac; the ports below 1024 stay in", () => {
    const { y } = rendered("x86_64", "all");
    const rules = y.portForwards as Rule[];
    expect(rules[1]).toEqual({ guestPortRange: [1024, 65535], hostPortRange: [1024, 65535], hostIP: "127.0.0.1" });
    expect(reached(rules).sort()).toEqual(each(PORTS.filter((p) => p >= 1024)).sort());
    expect(reached(rules).every((l) => l.endsWith(`127.0.0.1:${l.split(" ")[1]}`))).toBe(true);
  }, 60_000);

  it("an Apple chip gets the arm64 image and the aarch64 Linux system", () => {
    const { y, lock } = rendered("arm64", "off");
    expect(y.arch).toBe("aarch64");
    expect(y.images).toEqual([{
      location: `~/.choibot/cache/${lock.image_url_arm64.split("/").pop()}`,
      arch: "aarch64",
      digest: `sha256:${lock.image_sha256_arm64}`,
    }]);
    expect(y.mounts).toEqual([]);
  }, 60_000);

  it("the reader refuses a form that it does not know", () => {
    expect(() => readYaml("a: b\n")).toThrow();
    expect(() => readYaml("a: 1\na: 2\n")).toThrow();
    expect(() => readYaml("a:\n")).toThrow();
    expect(readYaml("# c\na:\n- b: \"x\"\n  c: [1, 2]\nd: []\n")).toEqual({ a: [{ b: "x", c: [1, 2] }], d: [] });
  });
});

// ---- the Mac's own bash (3.2) and its own tools --------------------------------------------------
describe("the Mac scripts run on bash 3.2 with the tools of macOS", () => {
  const scripts = ["choibot", "install-mac.sh", "make-launcher.sh", "window/build.sh"];
  // The commands of a script: no comment line, and a line that ends with "\" joined to the next.
  const code = (f: string) => {
    const out: { t: string; n: number }[] = [];
    let open: { t: string; n: number } | null = null;
    readFileSync(join(MAC, f), "utf8").split("\n").forEach((t, k) => {
      if (!open && /^\s*#/.test(t)) return;
      open = open ? { t: `${open.t} ${t.trim()}`, n: open.n } : { t, n: k + 1 };
      if (!/\\$/.test(t)) { out.push(open); open = null; }
    });
    return out;
  };

  // Forms that bash 3.2 does not know.
  const bash4: [string, RegExp][] = [
    ["an associative array", /\b(declare|local|typeset)\s+-[a-zA-Z]*A/],
    ["a name reference", /\b(declare|local|typeset)\s+-[a-zA-Z]*n\b/],
    ["a change of case", /\$\{[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?(,,?|\^\^?)\}/],
    ["mapfile or readarray", /\b(mapfile|readarray)\b/],
    ["|&", /\|&/],
    ["&>>", /&>>/],
    ["a case fall-through", /;;&|[^;];&\s*$/],
    ["[[ -v ]]", /\[\[\s+-v\s/],
    ["wait -n", /\bwait\s+-n\b/],
    ["coproc", /\bcoproc\b/],
    ["a negative index", /\[-\d+\]\}/],
    ["a bash 4+ variable", /\$\{?(EPOCHSECONDS|EPOCHREALTIME|BASH_ARGV0|SRANDOM)\b/],
    ["a bash 4+ option", /\bshopt\s+-s\s+(globstar|lastpipe|inherit_errexit|autocd|direxpand)\b/],
    ["printf %()T", /%\([^)]*\)T/],
    ["read -i", /\bread\s+(-[a-zA-Z]+\s+)*-i\b/],
  ];
  // Tools or options of GNU systems that a Mac does not have. A command that runs in the Linux
  // system (gsh ...) may use them.
  const gnu: [string, RegExp][] = [
    ["sed -i", /\bsed\s+(-[a-zA-Z]+\s+)*-i\b/],
    ["date -d", /\bdate\s+(-[a-zA-Z]+\s+)*-d\b/],
    ["stat -c", /\bstat\s+(-[a-zA-Z]+\s+)*-c\b/],
    ["grep -P", /\bgrep\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*P/],
    ["readlink -f", /\breadlink\s+-f\b/],
    ["base64 -w", /\bbase64\s+(-[a-zA-Z]+\s+)*-w\b/],
    ["xargs -r", /\bxargs\s+(-[a-zA-Z]+\s+)*-r\b/],
    ["find -printf", /\bfind\b.*\s-printf\b/],
    ["sort -V", /\bsort\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*V/],
    ["timeout", /(^|[;&|(]|\$\()\s*timeout\s/],
    ["sha256sum", /\bsha256sum\b/],
    ["install", /(^|[;&|(]|\$\()\s*install\s+-/],
    ["numfmt", /\bnumfmt\b/],
    ["tac", /(^|[;&|(]|\$\()\s*tac\b/],
    ["head -n -N", /\bhead\s+-n\s+-\d/],
  ];

  it.each(scripts)("%s: bash -n, and the first line is /bin/bash", (f) => {
    const text = readFileSync(join(MAC, f), "utf8");
    expect(text.split("\n")[0]).toBe("#!/bin/bash");
    const r = spawnSync("bash", ["-n", join(MAC, f)], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it.each(scripts)("%s: no form of bash 4 or newer", (f) => {
    const hits = code(f).flatMap(({ t, n }) => bash4.filter(([, re]) => re.test(t)).map(([name]) => `${f}:${n} ${name}: ${t.trim()}`));
    expect(hits).toEqual([]);
  });

  it.each(scripts)("%s: no tool or option of GNU systems on the Mac's side", (f) => {
    const hits = code(f)
      .filter(({ t }) => !/(^|[;&|(]|\$\()\s*gsh\s/.test(t))
      .flatMap(({ t, n }) => gnu.filter(([, re]) => re.test(t)).map(([name]) => `${f}:${n} ${name}: ${t.trim()}`));
    expect(hits).toEqual([]);
  });

  it("the checks find the forms they look for", () => {
    const find = (list: [string, RegExp][], t: string) => list.filter(([, re]) => re.test(t)).map(([name]) => name);
    expect(find(bash4, 'declare -A seen')).toEqual(["an associative array"]);
    expect(find(bash4, 'x=${name,,}')).toEqual(["a change of case"]);
    expect(find(bash4, 'cmd |& tee log')).toEqual(["|&"]);
    expect(find(bash4, 'echo ${a[-1]}')).toEqual(["a negative index"]);
    expect(find(bash4, '  a) x ;&')).toEqual(["a case fall-through"]);
    expect(find(bash4, '  a) x ;;')).toEqual([]);
    expect(find(gnu, 'sed -i "s/a/b/" f')).toEqual(["sed -i"]);
    expect(find(gnu, 'x=$(timeout 5 curl a)')).toEqual(["timeout"]);
    expect(find(gnu, 'stat -c %s f')).toEqual(["stat -c"]);
    expect(find(gnu, 'say "Paste the install line again."')).toEqual([]);
  });
});
