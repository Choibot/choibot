// server/settings/method.ts — Settings > Build method: whether code workers write a spec and a
// plan first and make one pull request (agents/method.ts, the key AGENT_SPEC_FIRST).
//   GET  /api/settings/method   any session: { on, canSave, why }
//   POST /api/settings/method   USER (gateUser): { on: boolean }. "1" or "0" is written through the
//                               one .env writer (envfile.ts) and used at once: the next start reads it.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SPEC_FIRST_KEY, specFirst } from "../agents/method.js";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { envFileWritable, envWriteBusy, EnvWriteError, writeEnvFile } from "./envfile.js";
import { NEEDS_CHIEF } from "./api.js";
import { computerWord } from "../edition.js";

export type MethodSettingsDeps = {
  envFile?: string;
  gate?: ChiefGate;
  // The env the agents' starts read (process.env in production): a save changes it in place.
  env?: Record<string, string | undefined>;
  log?: (s: string) => void;
};

const saveBody = z.object({ on: z.boolean() }).strict();

export function registerMethodSettings(app: FastifyInstance, d: MethodSettingsDeps): void {
  const env = d.env ?? process.env;
  const log = d.log ?? ((s: string) => console.warn(s));

  app.get("/api/settings/method", async () => {
    const file = d.envFile ? await envFileWritable(d.envFile) : { ok: false as const, why: "the console has no settings file (.env)" };
    return {
      on: specFirst(env),
      canSave: !!d.gate && file.ok,
      why: !d.gate ? "Saving needs a paired device: the chief of staff is off" : file.ok ? null : `Saving is off: ${file.why}`,
    };
  });

  app.post("/api/settings/method", async (req, reply) => {
    if (!d.envFile) return reply.code(404).send({ error: "not found" });
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const b = saveBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "The request was not understood." });
    const { on } = b.data;
    if (envWriteBusy()) return reply.code(409).send({ error: "Another save is running. Try again in a moment." });
    const file = await envFileWritable(d.envFile);
    if (!file.ok) return reply.code(409).send({ error: `Saving is off: ${file.why}` });
    const value = on ? "1" : "0";
    try {
      await writeEnvFile(d.envFile, { [SPEC_FIRST_KEY]: value });
    } catch (e) {
      log(`[settings] build method not saved: ${e instanceof EnvWriteError ? e.message : "the write failed"}`);
      return reply.code(500).send({ error: `Not saved: the settings file of ${computerWord()} could not be written.` });
    }
    env[SPEC_FIRST_KEY] = value;
    log(`[settings] build method ${on ? "on" : "off"} by device ${caller.device ?? "?"}`);
    return { ok: true, on };
  });
}
