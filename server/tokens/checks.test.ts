import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckCounts } from "./checks.js";

let tmp: string[] = [];
afterEach(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); tmp = []; });

describe("CheckCounts", () => {
  it("counts per UTC day, sums a span, and keeps the counts over a new start (0600 file)", async () => {
    const d = mkdtempSync(join(tmpdir(), "usage-checks-"));
    tmp.push(d);
    const file = join(d, "usage", "checks.json");
    let now = Date.parse("2026-12-08T23:59:00Z");
    const c = new CheckCounts(file, () => now);
    await c.ready();
    expect(c.sum("2026-12-01", "2026-12-31")).toEqual({ wake: 0, back: 0 });
    c.add("wake");
    now = Date.parse("2026-12-09T00:01:00Z");
    c.add("wake");
    c.add("back");
    expect(c.sum("2026-12-09", "2026-12-09")).toEqual({ wake: 1, back: 1 });
    expect(c.sum("2026-12-01", "2026-12-10")).toEqual({ wake: 2, back: 1 });
    await c.flush();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ v: 1, days: { "2026-12-08": [1, 0], "2026-12-09": [1, 1] } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const again = new CheckCounts(file, () => now);
    await again.ready();
    expect(again.sum("2026-12-01", "2026-12-31")).toEqual({ wake: 2, back: 1 });
  });
});
