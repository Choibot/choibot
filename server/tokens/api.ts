// server/tokens/api.ts — GET /api/usage/tokens?days=7|30: the numbers of the Usage page
// (report.ts). The same wall as GET /api/usage: the console's auth, and under strong protection
// the user's route only (no list of access.ts names it). A view asks the roll-up for a pass when
// the last one is more than a minute old; it does not wait for it.
import type { FastifyInstance } from "fastify";
import { dayOf as day, type RollupState } from "./rollup.js";
import { buildReport } from "./report.js";

export type TokensApiDeps = {
  rollup: { load(): Promise<RollupState>; poke(): void };
  counts: { ready(): Promise<void>; sum(fromDay: string, toDay: string): { wake: number; back: number } } | null;
  checksOn(): boolean;
  now?(): number;
};

const DAY_MS = 86_400_000;

export function registerTokensApi(app: FastifyInstance, d: TokensApiDeps): void {
  app.get("/api/usage/tokens", async (req, reply) => {
    const raw = (req.query as { days?: unknown } | undefined)?.days;
    if (raw !== undefined && raw !== "7" && raw !== "30") return reply.code(400).send({ error: "days must be 7 or 30" });
    const days = raw === "30" ? 30 : 7;
    const now = (d.now ?? Date.now)();
    const st = await d.rollup.load();
    d.rollup.poke();
    let checks = { wake: 0, back: 0 };
    if (d.counts) {
      await d.counts.ready();
      checks = d.counts.sum(day(now - (days - 1) * DAY_MS), day(now));
    }
    return buildReport(st, { days, now, checks, checksOn: d.checksOn() });
  });
}
