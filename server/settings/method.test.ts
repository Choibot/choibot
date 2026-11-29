// server/settings/method.test.ts — Settings > Build method: the switch of the build method.
// Only the paired user saves it, a strict body, through the one .env writer, at once.
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../chief/auth.js";
import { makeGate } from "../chief/gate.js";
import { registerMethodSettings } from "./method.js";

const rec: AgentRecord = { id: "a1", label: "a1", repo: "/ws/app", worktree: "/ws/wt", branch: "agent/a1", baseBranch: "main", sessionId: null, hookToken: "tok-a1", status: "idle", createdAt: 1 };
const ORIGINAL = "# mine\nPORT=3000\n";

describe("Settings: Build method", () => {
  let dir: string;
  let app: FastifyInstance;
  let file: string;
  let user: Record<string, string>;
  let env: Record<string, string | undefined>;
  let logs: string[];
  const boot = async (withGate = true) => {
    const devices = new DeviceStore(join(dir, "devices.json"));
    user = { [USER_HEADER]: await devices.add("laptop") };
    const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents: { load: async (id: string) => (id === "a1" ? rec : null) } } });
    app = Fastify();
    registerMethodSettings(app, { envFile: file, gate: withGate ? gate : undefined, env, log: (s) => logs.push(s) });
    await app.ready();
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "method-settings-"));
    file = join(dir, ".env");
    writeFileSync(file, ORIGINAL, { mode: 0o600 });
    env = {};
    logs = [];
    await boot();
  });
  afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = (payload: unknown, headers = user) => app.inject({ method: "POST", url: "/api/settings/method", headers, payload: payload as object });
  const read = async () => (await app.inject({ method: "GET", url: "/api/settings/method" })).json();

  it("GET: on when not set, off when 0, on when 1", async () => {
    expect(await read()).toEqual({ on: true, canSave: true, why: null });
    env.AGENT_SPEC_FIRST = "0";
    expect(await read()).toEqual({ on: false, canSave: true, why: null });
    env.AGENT_SPEC_FIRST = "1";
    expect((await read()).on).toBe(true);
  });
  it("GET with no gate: cannot save, with the reason", async () => {
    await app.close();
    await boot(false);
    expect(await read()).toEqual({ on: true, canSave: false, why: "Saving needs a paired device: the chief of staff is off" });
  });
  it("a good POST writes 1 or 0, sets env, logs one line", async () => {
    let r = await post({ on: false });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, on: false });
    expect(readFileSync(file, "utf8")).toContain("AGENT_SPEC_FIRST=0\n");
    expect(env.AGENT_SPEC_FIRST).toBe("0");
    expect((await read()).on).toBe(false);
    r = await post({ on: true });
    expect(r.json()).toEqual({ ok: true, on: true });
    expect(readFileSync(file, "utf8")).toContain("AGENT_SPEC_FIRST=1\n");
    expect(env.AGENT_SPEC_FIRST).toBe("1");
    expect(readFileSync(file, "utf8").startsWith(ORIGINAL)).toBe(true);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain("[settings] build method off");
    expect(logs[1]).toContain("[settings] build method on");
  });
  it("a bad body or an extra field: 400, nothing written", async () => {
    for (const p of [{}, { on: "yes" }, { on: 1 }, { on: null }, { on: true, extra: 1 }]) expect((await post(p)).statusCode).toBe(400);
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    expect(env.AGENT_SPEC_FIRST).toBeUndefined();
  });
  it("only the paired user saves: an agent or no pairing gets 403", async () => {
    for (const h of [{}, { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" }] as Record<string, string>[]) expect((await post({ on: false }, h)).statusCode).toBe(403);
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
  });
  it("a settings file that is a symlink: 409, nothing written", async () => {
    const link = join(dir, "link.env");
    symlinkSync(file, link);
    await app.close();
    file = link;
    await boot();
    const r = await post({ on: false });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("Saving is off: the settings file is a symlink");
    expect(env.AGENT_SPEC_FIRST).toBeUndefined();
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(ORIGINAL);
    expect(await read()).toMatchObject({ canSave: false, why: "Saving is off: the settings file is a symlink" });
  });
  it("a busy writer: 409, nothing written", async () => {
    const { writeEnvFile } = await import("./envfile.js");
    const slow = writeEnvFile(file, { SHARE_TOOL: "/bin/true" });
    const r = await post({ on: false });
    await slow;
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("Another save is running. Try again in a moment.");
    expect(env.AGENT_SPEC_FIRST).toBeUndefined();
  });
});
