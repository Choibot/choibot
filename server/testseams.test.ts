import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { describe, expect, it } from "vitest";
import { collectRoutes, readTestSeams, testUnitTag, writeRouteDump } from "./testseams.js";

describe("the test settings of the route walk", () => {
  it("are off when not set, and refused without CHIEF_TEST=1", () => {
    expect(readTestSeams({})).toEqual({ routeDump: null, proxyTest: null, updateDir: null });
    expect(readTestSeams({ CONSOLE_ROUTE_DUMP: "/tmp/x" })).toEqual({ refused: "CONSOLE_ROUTE_DUMP: a test setting, only with CHIEF_TEST=1" });
    expect(readTestSeams({ CONSOLE_PROXY_TEST_ADDRESS: "127.0.0.3,127.0.0.2", CHIEF_TEST: "0" })).toEqual({ refused: "CONSOLE_PROXY_TEST_ADDRESS: a test setting, only with CHIEF_TEST=1" });
    expect(readTestSeams({ CONSOLE_ROUTE_DUMP: "", CONSOLE_PROXY_TEST_ADDRESS: "" })).toEqual({ refused: "CONSOLE_ROUTE_DUMP and CONSOLE_PROXY_TEST_ADDRESS: a test setting, only with CHIEF_TEST=1" });
  });

  it("take a test address in 127.0.0.0/8 only, in canonical form, and an absolute dump path", () => {
    const t = { CHIEF_TEST: "1" };
    expect(readTestSeams({ ...t, CONSOLE_PROXY_TEST_ADDRESS: "127.0.0.3,127.0.0.2" })).toEqual({ routeDump: null, proxyTest: { address: "127.0.0.3", from: "127.0.0.2" }, updateDir: null });
    for (const bad of ["10.0.0.3,127.0.0.2", "127.0.0.3,10.0.0.2", "0.0.0.0,127.0.0.2", "127.0.0.3", "127.0.0.03,127.0.0.2", "127.0.0.3,127.0.0.2,127.0.0.4", "::1,127.0.0.2", ""]) {
      expect("refused" in readTestSeams({ ...t, CONSOLE_PROXY_TEST_ADDRESS: bad }), bad).toBe(true);
    }
    expect("refused" in readTestSeams({ ...t, CONSOLE_ROUTE_DUMP: "routes.json" })).toBe(true);
    expect(readTestSeams({ ...t, CONSOLE_ROUTE_DUMP: "/r/routes.json" })).toEqual({ routeDump: "/r/routes.json", proxyTest: null, updateDir: null });
  });

  it("dump every route, a WebSocket route as WS, methods and paths only, in one file of mode 0600", async () => {
    const app = Fastify();
    const routes = collectRoutes(app);
    await app.register(websocket);
    app.get("/api/a/:id", async () => "a");
    app.route({ method: ["POST", "DELETE"], url: "/api/b", handler: async () => "b" });
    app.register(async (child) => { child.get("/api/ws", { websocket: true }, () => {}); });
    await app.ready();
    const dir = mkdtempSync(join(tmpdir(), "seams-"));
    const file = join(dir, "routes.json");
    writeFileSync(file, "old", { mode: 0o644 });
    writeRouteDump(file, routes);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const got = JSON.parse(readFileSync(file, "utf8")) as string[];
    expect(got).toEqual(["DELETE /api/b", "GET /api/a/:id", "HEAD /api/a/:id", "POST /api/b", "WS /api/ws"]);
    // Never through a link.
    const link = join(dir, "link.json");
    symlinkSync(join(dir, "elsewhere.json"), link);
    expect(() => writeRouteDump(link, routes)).toThrow();
    expect(existsSync(join(dir, "elsewhere.json"))).toBe(false);
    await app.close();
  });

  it("take the update test folder (an absolute path) with CHIEF_TEST=1 only", () => {
    expect(readTestSeams({ CONSOLE_UPDATE_TEST_DIR: "/r/update" })).toEqual({ refused: "CONSOLE_UPDATE_TEST_DIR: a test setting, only with CHIEF_TEST=1" });
    expect(readTestSeams({ CHIEF_TEST: "1", CONSOLE_UPDATE_TEST_DIR: "r/update" })).toEqual({ refused: "CONSOLE_UPDATE_TEST_DIR: an absolute path" });
    expect(readTestSeams({ CHIEF_TEST: "1", CONSOLE_UPDATE_TEST_DIR: "/r/update" })).toEqual({ routeDump: null, proxyTest: null, updateDir: "/r/update" });
  });

  it("make the server refuse to start without CHIEF_TEST=1, before it writes or binds anything", () => {
    const dir = mkdtempSync(join(tmpdir(), "seams-start-"));
    const seams: Record<string, string>[] = [{ CONSOLE_ROUTE_DUMP: join(dir, "routes.json") }, { CONSOLE_PROXY_TEST_ADDRESS: "127.0.0.3,127.0.0.2" }];
    for (const env of seams) {
      const r = spawnSync(join(process.cwd(), "node_modules/.bin/tsx"), ["server/index.ts"], {
        cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
        env: { PATH: process.env.PATH, HOME: dir, CONSOLE_COOKIE_SECRET: "a".repeat(40), PORT: "1", HOST: "127.0.0.1", ...env } as unknown as NodeJS.ProcessEnv,
      });
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toMatch(/Refusing to start: CONSOLE_(ROUTE_DUMP|PROXY_TEST_ADDRESS): a test setting, only with CHIEF_TEST=1\./);
    }
    expect(existsSync(join(dir, "routes.json"))).toBe(false);
  }, 120_000);

  it("are in no file for users", () => {
    for (const f of ["README.md", ".env.example", "bin/lib/env.ts"]) {
      if (!existsSync(f)) continue;
      expect(readFileSync(f, "utf8"), f).not.toMatch(/CONSOLE_ROUTE_DUMP|CONSOLE_PROXY_TEST_ADDRESS/);
    }
  });
});

describe("the unit tag of a test instance (CHIEF_TEST_UNIT_TAG)", () => {
  it("is read only with CHIEF_TEST=1 and a tag of 1 to 16 small letters or digits; else null, never a refusal", () => {
    expect(testUnitTag({ CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "w3" })).toBe("w3");
    expect(testUnitTag({ CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "a".repeat(16) })).toBe("a".repeat(16));
    for (const gate of [undefined, "0", "true", " 1", "yes"]) expect(testUnitTag({ CHIEF_TEST: gate, CHIEF_TEST_UNIT_TAG: "w3" }), String(gate)).toBeNull();
    for (const bad of ["", "W3", "w-3", "w_3", "w.3", "../x", " w3", "w3\n", "a".repeat(17), "é"]) expect(testUnitTag({ CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: bad }), JSON.stringify(bad)).toBeNull();
    expect(testUnitTag({ CHIEF_TEST: "1" })).toBeNull();
    // The start check of the route walk does not know it: no refusal with or without the gate.
    expect(readTestSeams({ CHIEF_TEST_UNIT_TAG: "w3" })).toEqual({ routeDump: null, proxyTest: null, updateDir: null });
  });
});
