// server/settings/typesafe.ts — Settings > Add-ons > TypeSafe checks: whether the console asks jev
// (server/jev) before a wake for a choice or a question, and before it adds a ticket. Off by default.
// When it is on, ticket and rule text goes to TypeSafe: so only the person may turn it on.
//   GET  /api/settings/typesafe   any session: { on, missing, canSave, why }
//                                 missing: "program" (no jev), "key" (jev has no key) or null.
//   POST /api/settings/typesafe   USER (gateUser, a paired device of the person): { on: boolean }.
//                                 "1" or "0" is written through the one .env writer (envfile.ts)
//                                 and used at once (the checks read the env at each call).
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { CHECKS_KEY, checksOn, jevMissing, type JevMissing } from "../jev/jev.js";
import { envFileWritable, envWriteBusy, EnvWriteError, writeEnvFile } from "./envfile.js";
import { NEEDS_CHIEF } from "./api.js";
import { computerWord } from "../edition.js";

export type TypeSafeSettingsDeps = {
  envFile?: string;
  gate?: ChiefGate;
  // The env the checks read (process.env in production): a save changes it in place.
  env?: Record<string, string | undefined>;
  // Tests: where jev is looked for (the default: jevMissing on this env and home).
  missing?: () => JevMissing;
  log?: (s: string) => void;
};

const saveBody = z.object({ on: z.boolean() }).strict();

export function registerTypeSafeSettings(app: FastifyInstance, d: TypeSafeSettingsDeps): void {
  const env = d.env ?? process.env;
  const log = d.log ?? ((s: string) => console.warn(s));
  const missing = d.missing ?? (() => jevMissing(env));

  app.get("/api/settings/typesafe", async () => {
    const file = d.envFile ? await envFileWritable(d.envFile) : { ok: false as const, why: "the console has no settings file (.env)" };
    return {
      on: checksOn(env),
      missing: missing(),
      canSave: !!d.gate && file.ok,
      why: !d.gate ? "Saving needs a paired device: the chief of staff is off" : file.ok ? null : `Saving is off: ${file.why}`,
    };
  });

  app.post("/api/settings/typesafe", async (req, reply) => {
    if (!d.envFile) return reply.code(404).send({ error: "not found" });
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const b = saveBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "The request was not understood." });
    const { on } = b.data;
    // A turn-off is always allowed; a turn-on needs jev and its key on this computer.
    if (on && missing() !== null) {
      return reply.code(409).send({ error: `Not available: TypeSafe's jev is not ready on ${computerWord()}.` });
    }
    if (envWriteBusy()) return reply.code(409).send({ error: "Another save is running. Try again in a moment." });
    const file = await envFileWritable(d.envFile);
    if (!file.ok) return reply.code(409).send({ error: `Saving is off: ${file.why}` });
    const value = on ? "1" : "0";
    try {
      await writeEnvFile(d.envFile, { [CHECKS_KEY]: value });
    } catch (e) {
      log(`[settings] typesafe checks not saved: ${e instanceof EnvWriteError ? e.message : "the write failed"}`);
      return reply.code(500).send({ error: `Not saved: the settings file of ${computerWord()} could not be written.` });
    }
    env[CHECKS_KEY] = value;
    log(`[settings] typesafe checks ${on ? "on" : "off"} by device ${caller.device ?? "?"}`);
    return { ok: true, on };
  });
}
