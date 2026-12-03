// server/health/core.test.ts — the warning "a crash of Claude can leave its sign-in": it shows only
// when the crash reporter is a pipe or a socket and the helper's core-check does not pass.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { coreCheckOf, coreGuard, readPattern } from "./core.js";
import { CORE_NOT_SAFE, CORE_NOT_SAFE_ONE, CORE_NOT_SAFE_SOCKET, HOMES_TODO } from "./warn.js";

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(o: { pattern?: string | null; results?: (boolean | Error)[] } = {}) {
  let t = 0;
  let pattern: string | null = o.pattern === undefined ? "|/usr/share/apport/apport" : o.pattern;
  const results = [...(o.results ?? [true])];
  const logs: string[] = [];
  let calls = 0;
  const g = coreGuard({
    check: async () => {
      calls++;
      const r = results.length > 1 ? results.shift()! : results[0];
      if (r instanceof Error) throw r;
      return r;
    },
    pattern: () => pattern,
    now: () => t,
    log: (s) => logs.push(s),
  });
  return { g, logs, calls: () => calls, tick: (ms: number) => { t += ms; }, setPattern: (p: string | null) => { pattern = p; } };
}

describe("coreGuard", () => {
  it("a file pattern, or one that cannot be read: no warning, no check", async () => {
    for (const p of ["core", "/tmp/core.%p", "", null]) {
      const s = setup({ pattern: p });
      expect(s.g.warning()).toBeNull();
      await flush();
      expect(s.g.warning()).toBeNull();
      expect(s.calls()).toBe(0);
    }
  });

  it("a pipe: unknown first (one check starts), then ok = no warning and no new check for an hour", async () => {
    const s = setup({ results: [true] });
    expect(s.g.warning()).toBeNull();
    expect(s.g.warning()).toBeNull();
    expect(s.calls()).toBe(1);
    await flush();
    s.tick(10 * 60_000);
    expect(s.g.warning()).toBeNull();
    expect(s.calls()).toBe(1);
  });

  it("ok: a new check one time each hour, and the warning when that check does not pass", async () => {
    const s = setup({ results: [true, true, false] });
    s.g.warning();
    await flush();
    s.tick(59 * 60_000);
    expect(s.g.warning()).toBeNull();
    expect(s.calls()).toBe(1);
    s.tick(60_000);
    expect(s.g.warning()).toBeNull();
    expect(s.g.warning()).toBeNull();
    expect(s.calls()).toBe(2);
    await flush();
    expect(s.g.warning()).toBeNull();
    expect(s.calls()).toBe(2);
    s.tick(60 * 60_000);
    expect(s.g.warning()).toBeNull();
    await flush();
    expect(s.g.warning()).toEqual(CORE_NOT_SAFE);
    expect(s.calls()).toBe(3);
    expect(s.logs).toHaveLength(1);
  });

  it("a socket that is not ok: the warning, and a new check at most each 5 minutes", async () => {
    const s = setup({ pattern: "@/run/x", results: [false, false, true] });
    s.g.warning();
    await flush();
    expect(s.g.warning()).toEqual(CORE_NOT_SAFE_SOCKET);
    s.tick(4 * 60_000);
    expect(s.g.warning()).toEqual(CORE_NOT_SAFE_SOCKET);
    expect(s.calls()).toBe(1);
    s.tick(60_000);
    expect(s.g.warning()).toEqual(CORE_NOT_SAFE_SOCKET);
    expect(s.calls()).toBe(2);
    await flush();
    s.tick(5 * 60_000);
    expect(s.g.warning()).toEqual(CORE_NOT_SAFE_SOCKET);
    await flush();
    expect(s.g.warning()).toBeNull();
    expect(s.logs).toHaveLength(2);
  });

  it("one check at a time, and a check that throws is not ok", async () => {
    let release: (b: boolean) => void = () => {};
    let n = 0;
    const g = coreGuard({
      check: () => { n++; return new Promise<boolean>((r) => { release = r; }); },
      pattern: () => "|x", now: () => 0, log: () => {},
    });
    g.warning(); g.warning();
    expect(n).toBe(1);
    release(true);
    await flush();
    expect(g.warning()).toBeNull();
    const s = setup({ results: [new Error("boom")] });
    s.g.warning();
    await flush();
    expect(s.g.warning()).toEqual(CORE_NOT_SAFE);
  });

  it("a new pattern is checked again", async () => {
    const s = setup({ results: [true, false] });
    s.g.warning();
    await flush();
    expect(s.g.warning()).toBeNull();
    s.setPattern("@y");
    expect(s.g.warning()).toBeNull();
    await flush();
    expect(s.g.warning()).toEqual(CORE_NOT_SAFE_SOCKET);
    expect(s.calls()).toBe(2);
  });
});

it("each case names its own repair: the homes step, the repair by hand (one account), the pattern (a socket)", async () => {
  const of = async (pattern: string, oneAccount: boolean) => {
    const g = coreGuard({ check: async () => false, oneAccount, pattern: () => pattern, now: () => 0, log: () => {} });
    g.warning();
    await flush();
    return g.warning();
  };
  expect(await of("|x", false)).toEqual(CORE_NOT_SAFE);
  expect(await of("|x", true)).toEqual(CORE_NOT_SAFE_ONE);
  expect(await of("@x", false)).toEqual(CORE_NOT_SAFE_SOCKET);
  expect(await of("@x", true)).toEqual(CORE_NOT_SAFE_SOCKET);
  // The line goes when the helper passes: the repair itself names the agents that run.
  const again = " Then start each agent again: an agent that runs keeps its old limit.";
  expect(CORE_NOT_SAFE.todo).toBe(`${HOMES_TODO}${again}`);
  expect(CORE_NOT_SAFE_ONE.todo.endsWith(again)).toBe(true);
  expect(CORE_NOT_SAFE_ONE.todo).toContain("then copy the new helper");
  expect(CORE_NOT_SAFE_SOCKET.todo).toContain("change kernel.core_pattern");
});

it("readPattern takes away only the line end: a space before | is a file for the kernel", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-"));
  try {
    const of = (text: string) => { writeFileSync(join(dir, "p"), text); return readPattern(join(dir, "p")); };
    expect(of("|/usr/share/apport/apport %p\n")).toBe("|/usr/share/apport/apport %p");
    expect(of(" |x \n")).toBe(" |x ");
    expect(readPattern(join(dir, "none"))).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("coreCheckOf", () => {
  const x = (uid: number) => ({ sudo: "/usr/bin/sudo", helper: "/usr/local/bin/h", uid });
  it("runs core-check for each account and wants ok from all", async () => {
    const seen: string[][] = [];
    const run = (out: Record<number, { code: number; stdout: string }>) => async (c: string, a: string[]) => {
      seen.push([c, ...a]);
      const uid = Number(a[2].slice(1));
      return { ...out[uid], stderr: "" };
    };
    expect(await coreCheckOf([x(1), x(2)], run({ 1: { code: 0, stdout: "ok\n" }, 2: { code: 0, stdout: "ok\n" } }))()).toBe(true);
    expect(seen).toEqual([
      ["/usr/bin/sudo", "-n", "-u", "#1", "/usr/local/bin/h", "core-check"],
      ["/usr/bin/sudo", "-n", "-u", "#2", "/usr/local/bin/h", "core-check"],
    ]);
    expect(await coreCheckOf([x(1), x(2)], run({ 1: { code: 0, stdout: "ok" }, 2: { code: 2, stdout: "" } }))()).toBe(false);
    expect(await coreCheckOf([x(1)], run({ 1: { code: 0, stdout: "no" } }))()).toBe(false);
    expect(await coreCheckOf([x(1)], async () => { throw new Error("x"); })()).toBe(false);
    expect(await coreCheckOf([])()).toBe(false);
  });
});
