// server/headers.test.ts — the card of "Add your phone" shows a frame of the account site, and
// that frame asks for a passkey. The frame's `allow` attribute gives it that one feature. A
// Permissions-Policy header of the console page would take the feature away from the frame, so the
// console sends none: not from Next (next.config.mjs, a middleware in src/, a route handler in
// src/app), not from its own server (server/**).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The source files of the server: no test, no folder of packages.
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) && !/\.test\.(ts|mjs)$/.test(e.name) ? [p] : [];
  });
}

// The files of Next in src/ that can set a header: a middleware (src/middleware.ts) and each route
// handler (src/app/**/route.ts). A file or folder that is not there is no fail: the list is then empty.
const NEXT_FILE = /^(middleware|proxy)\.(ts|tsx|js|mjs)$/;
const ROUTE_FILE = /^route\.(ts|tsx|js|mjs)$/;
function nextFiles(src: string): string[] {
  const top = existsSync(src) ? readdirSync(src, { withFileTypes: true }).filter((e) => e.isFile() && NEXT_FILE.test(e.name)).map((e) => join(src, e.name)) : [];
  const routes = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : routes(p);
    return ROUTE_FILE.test(e.name) ? [p] : [];
  });
  return [...top, ...routes(join(src, "app"))];
}

describe("the headers of the console page", () => {
  it("the console sends no Permissions-Policy", () => {
    const files = [join(ROOT, "next.config.mjs"), ...sources(join(ROOT, "server")), ...nextFiles(join(ROOT, "src"))];
    // The scan reads the server: a wrong folder would pass with nothing read.
    expect(files.length).toBeGreaterThan(50);
    const named = files.filter((f) => /permissions-policy|feature-policy/i.test(readFileSync(f, "utf8")));
    expect(named.map((f) => f.slice(ROOT.length))).toEqual([]);
  });

  it("the scan of src/ finds a middleware and the route handlers, and a folder with none gives no fail", () => {
    const dir = mkdtempSync(join(tmpdir(), "headers-"));
    try {
      expect(nextFiles(join(dir, "src"))).toEqual([]);
      mkdirSync(join(dir, "src", "app", "api", "x"), { recursive: true });
      expect(nextFiles(join(dir, "src"))).toEqual([]);
      for (const f of ["middleware.ts", "app/api/x/route.ts", "app/page.tsx", "app/api/x/helper.ts"]) writeFileSync(join(dir, "src", f), "");
      expect(nextFiles(join(dir, "src")).map((f) => f.slice(dir.length)).sort()).toEqual(["/src/app/api/x/route.ts", "/src/middleware.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
