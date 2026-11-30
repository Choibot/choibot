// server/chief/leads/arealock.test.ts
import { describe, expect, it } from "vitest";
import { withAreaLock } from "./arealock.js";

function deferred() {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const turns = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => { setImmediate(r); }); };

describe("withAreaLock", () => {
  it("runs the holders of one area one after the other, in order", async () => {
    const log: string[] = [];
    const gate = deferred();
    const a = withAreaLock("app", async () => { log.push("a in"); await gate.promise; log.push("a out"); return 1; });
    const b = withAreaLock("app", async () => { log.push("b"); return 2; });
    await turns();
    expect(log).toEqual(["a in"]);
    gate.resolve();
    expect(await Promise.all([a, b])).toEqual([1, 2]);
    expect(log).toEqual(["a in", "a out", "b"]);
  });

  it("a failure gives the failure to its caller and releases the lock", async () => {
    const gate = deferred();
    const a = withAreaLock("app", async () => { await gate.promise; });
    const b = withAreaLock("app", async () => "b");
    gate.reject(new Error("busy"));
    await expect(a).rejects.toThrow("busy");
    expect(await b).toBe("b");
  });

  it("two areas do not wait on each other", async () => {
    const gate = deferred();
    const held = withAreaLock("app", async () => { await gate.promise; return "app"; });
    expect(await withAreaLock("web", async () => "web")).toBe("web");
    gate.resolve();
    expect(await held).toBe("app");
  });
});
