// server/settings/typesafe.test.ts — Settings > Add-ons > TypeSafe checks: off by default; only the
// paired user (gateUser) saves it, a strict body, through the one .env writer, at once; it cannot
// turn on when jev or its key is missing, and can always turn off.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../chief/auth.js";
import { makeGate } from "../chief/gate.js";
import type { JevMissing } from "../jev/jev.js";
import { readEnvFileKeys } from "./envfile.js";
import { registerTypeSafeSettings } from "./typesafe.js";

const rec: AgentRecord = { id: "a1", label: "a1", repo: "/ws/app", worktree: "/ws/wt", branch: "agent/a1", baseBranch: "main", sessionId: null, hookToken: "tok-a1", status: "idle", createdAt: 1 };
const ORIGINAL = "# mine\nPORT=3000\n";

describe("Settings: TypeSafe checks", () => {
  let dir: string;
  let app: FastifyInstance;
  let file: string;
  let user: Record<string, string>;
  let env: Record<string, string | undefined>;
  let logs: string[];
  let missing: JevMissing;
  const boot = async (withGate = true) => {
    const devices = new DeviceStore(join(dir, "devices.json"));
    user = { [USER_HEADER]: await devices.add("laptop") };
    const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents: { load: async (id: string) => (id === "a1" ? rec : null) } } });
    app = Fastify();
    registerTypeSafeSettings(app, { envFile: file, gate: withGate ? gate : undefined, env, missing: () => missing, log: (s) => logs.push(s) });
    await app.ready();
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "typesafe-settings-"));
    file = join(dir, ".env");
    writeFileSync(file, ORIGINAL, { mode: 0o600 });
    env = {};
    logs = [];
    missing = null;
    await boot();
  });
  afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = (payload: unknown, headers = user) => app.inject({ method: "POST", url: "/api/settings/typesafe", headers, payload: payload as object });
  const read = async () => (await app.inject({ method: "GET", url: "/api/settings/typesafe" })).json();

  it("GET: off when not set, on only when 1, and what is missing", async () => {
    expect(await read()).toEqual({ on: false, missing: null, canSave: true, why: null });
    env.TYPESAFE_CHECKS = "1";
    expect((await read()).on).toBe(true);
    missing = "program";
    expect(await read()).toMatchObject({ on: true, missing: "program" });
    missing = "key";
    expect((await read()).missing).toBe("key");
  });
  it("GET with no gate: cannot save, with the reason", async () => {
    await app.close();
    await boot(false);
    expect(await read()).toMatchObject({ canSave: false, why: "Saving needs a paired device: the chief of staff is off" });
  });
  it("a good POST writes 1 or 0, sets env, logs one line", async () => {
    let r = await post({ on: true });
    expect(r.json()).toEqual({ ok: true, on: true });
    expect(env.TYPESAFE_CHECKS).toBe("1");
    expect((await readEnvFileKeys(file)).TYPESAFE_CHECKS).toBe("1");
    r = await post({ on: false });
    expect(r.json()).toEqual({ ok: true, on: false });
    expect(env.TYPESAFE_CHECKS).toBe("0");
    expect(readFileSync(file, "utf8").startsWith(ORIGINAL)).toBe(true);
    expect(logs).toEqual([expect.stringContaining("[settings] typesafe checks on by device"), expect.stringContaining("[settings] typesafe checks off by device")]);
  });
  it("with no jev or no key: no turn-on (409), but a turn-off still works", async () => {
    for (const m of ["program", "key"] as const) {
      missing = m;
      const r = await post({ on: true });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toMatch(/^Not available: TypeSafe's jev is not ready on /);
    }
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    expect((await post({ on: false })).json()).toEqual({ ok: true, on: false });
  });
  it("a bad body or an extra field: 400, nothing written", async () => {
    for (const p of [{}, { on: "yes" }, { on: 1 }, { on: null }, { on: true, extra: 1 }]) expect((await post(p)).statusCode).toBe(400);
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    expect(env.TYPESAFE_CHECKS).toBeUndefined();
  });
  it("only the paired user saves (gateUser): an agent or no pairing gets 403", async () => {
    for (const h of [{}, { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" }] as Record<string, string>[]) expect((await post({ on: true }, h)).statusCode).toBe(403);
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    expect(env.TYPESAFE_CHECKS).toBeUndefined();
  });
});
