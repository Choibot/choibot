import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NEW_NAMES, OLD_NAMES } from "../names.mjs";
import { renderParentSlice, renderServicesSlice, renderServiceUnit, sliceLimits, unitName } from "./units.js";

const golden = (f: string): string => readFileSync(new URL(`./testdata/${f}`, import.meta.url), "utf8");
const GIB = 1024 ** 3;

const strongNew = { name: "price-bot", memoryMb: 256, n: NEW_NAMES, strong: { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 }, basic: null };
const strongOld = { ...strongNew, n: OLD_NAMES, strong: { ...strongNew.strong, helper: "/usr/local/bin/choibot-agent-exec" } };
const basicNew = { name: "price-bot", memoryMb: 512, n: NEW_NAMES, strong: null, basic: { node: "/usr/bin/node", repoDir: "/home/u/choibot", root: "/home/u/.local/share/choibot/service-units" } };
const basicOld = { ...basicNew, n: OLD_NAMES, basic: { node: "/usr/bin/node", repoDir: "/home/u/choibot", root: "/home/u/.local/share/choibot/service-units" } };

const lines = (text: string, key: string): string[] => text.split("\n").filter((l) => l.startsWith(`${key}=`)).map((l) => l.slice(key.length + 1));
const section = (text: string, name: string): string[] => {
  const all = text.split("\n");
  const from = all.indexOf(`[${name}]`);
  expect(from, name).toBeGreaterThanOrEqual(0);
  const rest = all.slice(from + 1);
  const end = rest.findIndex((l) => l.startsWith("["));
  return end < 0 ? rest : rest.slice(0, end);
};

describe("renderServiceUnit (R3, R6)", () => {
  it("gives the golden text of each tree, byte for byte", () => {
    expect(renderServiceUnit(strongNew)).toBe(golden("unit-strong-new.service"));
    expect(renderServiceUnit(strongOld)).toBe(golden("unit-strong-old.service"));
    expect(renderServiceUnit(basicNew)).toBe(golden("unit-basic-new.service"));
    expect(renderServiceUnit(basicOld)).toBe(golden("unit-basic-old.service"));
  });

  it("strong: the helper runs the program and stops it, as the agents' account", () => {
    const t = renderServiceUnit(strongNew);
    expect(lines(t, "ExecStart")).toEqual(["/usr/bin/sudo -n -u #1001 /usr/local/bin/choibot-agent-exec svc-run price-bot"]);
    expect(lines(t, "ExecStop")).toEqual(["/usr/bin/sudo -n -u #1001 /usr/local/bin/choibot-agent-exec svc-stop"]);
    expect(lines(t, "ExecStopPost")).toEqual(["/usr/bin/sudo -n -u #1001 /usr/local/bin/choibot-agent-exec svc-stop"]);
  });

  it("basic: the app's launcher runs the program, with no stop lines", () => {
    const t = renderServiceUnit(basicNew);
    expect(lines(t, "ExecStart")).toEqual(["/usr/bin/node /home/u/choibot/bin/svc-run.mjs /home/u/.local/share/choibot/service-units price-bot"]);
    expect(lines(t, "ExecStop")).toEqual([]);
    expect(lines(t, "ExecStopPost")).toEqual([]);
  });

  it("holds the limits of the plan, in their sections", () => {
    for (const o of [strongNew, strongOld, basicNew, basicOld]) {
      const t = renderServiceUnit(o);
      expect(section(t, "Unit")).toEqual(expect.arrayContaining([`Description=Service ${o.name}`, "StartLimitIntervalSec=600", "StartLimitBurst=5"]));
      expect(section(t, "Service")).toEqual(expect.arrayContaining([
        `Slice=${o.n.svcSlice}`, "Restart=always", "RestartSec=10s", "TimeoutStopSec=20s", `MemoryMax=${o.memoryMb}M`, "MemorySwapMax=0",
        "CPUQuota=50%", "TasksMax=64", "LogRateLimitIntervalSec=30s", "LogRateLimitBurst=200",
      ]));
      expect(section(t, "Install")).toEqual(expect.arrayContaining(["WantedBy=default.target"]));
    }
    expect(lines(renderServiceUnit({ ...strongNew, memoryMb: 32 }), "MemoryMax")).toEqual(["32M"]);
  });

  it("refuses a name the rules refuse, so no agent text reaches the unit", () => {
    for (const name of ["x\n", "a%b", "a/b", "..x", "A", "price_bot", "a b", "agents", "choibot"]) {
      expect(() => renderServiceUnit({ ...strongNew, name }), JSON.stringify(name)).toThrow();
      expect(() => renderServiceUnit({ ...basicNew, name }), JSON.stringify(name)).toThrow();
    }
  });

  it("throws on a config path with a space, %, $ or \\, or one that is not absolute", () => {
    for (const bad of ["/usr/bin/su do", "/usr/bin/%n", "/usr/bin/$HOME", "/usr/bin/a\\b", "usr/bin/sudo", "", "/a\nb", "/a;b", "/a\"b", "/a'b"]) {
      expect(() => renderServiceUnit({ ...strongNew, strong: { ...strongNew.strong, sudo: bad } }), `sudo ${JSON.stringify(bad)}`).toThrow();
      expect(() => renderServiceUnit({ ...strongNew, strong: { ...strongNew.strong, helper: bad } }), `helper ${JSON.stringify(bad)}`).toThrow();
      expect(() => renderServiceUnit({ ...basicNew, basic: { ...basicNew.basic, node: bad } }), `node ${JSON.stringify(bad)}`).toThrow();
      expect(() => renderServiceUnit({ ...basicNew, basic: { ...basicNew.basic, repoDir: bad } }), `repoDir ${JSON.stringify(bad)}`).toThrow();
      expect(() => renderServiceUnit({ ...basicNew, basic: { ...basicNew.basic, root: bad } }), `root ${JSON.stringify(bad)}`).toThrow();
    }
  });

  it("throws on a bad uid, a bad memory, or not exactly one of strong and basic", () => {
    for (const uid of [-1, 1.5, Number.NaN]) expect(() => renderServiceUnit({ ...strongNew, strong: { ...strongNew.strong, uid } })).toThrow();
    for (const memoryMb of [31, 0, 256.5, Number.NaN]) expect(() => renderServiceUnit({ ...strongNew, memoryMb })).toThrow();
    expect(() => renderServiceUnit({ ...strongNew, strong: null })).toThrow();
    expect(() => renderServiceUnit({ ...strongNew, basic: basicNew.basic })).toThrow();
  });
});

describe("unitName", () => {
  it("is <prefix><name>.service of the tree", () => {
    expect(unitName("price-bot", NEW_NAMES)).toBe("choibot-svc-price-bot.service");
    expect(unitName("price-bot", OLD_NAMES)).toBe("choibot-svc-price-bot.service");
    expect(() => unitName("a/b", NEW_NAMES)).toThrow();
  });
});

describe("the services slice (R6)", () => {
  it("sliceLimits: a quarter of the RAM (rounded up to whole GiB) and half of the CPUs", () => {
    expect(sliceLimits(1.9 * GIB, 1)).toEqual({ memMb: 512, cpuPercent: 50 });
    expect(sliceLimits(3.8 * GIB, 2)).toEqual({ memMb: 1024, cpuPercent: 100 });
    expect(sliceLimits(7.7 * GIB, 4)).toEqual({ memMb: 2048, cpuPercent: 200 });
    expect(sliceLimits(2 * GIB, 0)).toEqual({ memMb: 512, cpuPercent: 50 });
    expect(() => sliceLimits(0, 1)).toThrow();
    expect(() => sliceLimits(Number.NaN, 1)).toThrow();
  });

  it("gives the golden slice text", () => {
    expect(renderServicesSlice(sliceLimits(1.9 * GIB, 1))).toBe(golden("slice-small.slice"));
    const t = renderServicesSlice({ memMb: 1024, cpuPercent: 100 });
    expect(section(t, "Slice")).toEqual(["MemoryMax=1024M", "CPUQuota=100%", "CPUWeight=20", ""]);
  });

  it("gives the golden text of the parent slice, which holds the CPU weight against app.slice", () => {
    expect(renderParentSlice(NEW_NAMES)).toBe(golden("parent-slice-new.slice"));
    expect(renderParentSlice(OLD_NAMES)).toBe(golden("parent-slice-old.slice"));
    expect(section(renderParentSlice(NEW_NAMES), "Slice")).toEqual(["CPUWeight=20", ""]);
  });

  it("the parent slice throws when the services slice has no parent", () => {
    expect(() => renderParentSlice({ ...NEW_NAMES, svcSlice: "services.slice" })).toThrow();
    expect(() => renderParentSlice({ ...NEW_NAMES, svcSlice: "a b-services.slice" })).toThrow();
  });

  it("throws on numbers that are not whole and above 0", () => {
    for (const l of [{ memMb: 0, cpuPercent: 50 }, { memMb: 512, cpuPercent: 0 }, { memMb: 1.5, cpuPercent: 50 }, { memMb: 512, cpuPercent: Number.NaN }]) {
      expect(() => renderServicesSlice(l), JSON.stringify(l)).toThrow();
    }
  });
});
