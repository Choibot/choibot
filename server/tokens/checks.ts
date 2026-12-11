// server/tokens/checks.ts — the counts of the TypeSafe checks for the Usage page, per UTC day:
// "wake", a wake-up of the Coordinator and a lead that a rule check found not needed (one per
// ticket, jev/rulefit.ts), and "back", a ticket that the ticket check sent back to be fixed
// (jev/ticketcheck.ts). Numbers only. One small JSON file in the console's own data folder (0600
// in a 0700 folder), written 2 s after the last count.
import { readFile } from "node:fs/promises";
import { atomicWrite } from "../chief/files.js";

const KEEP_DAYS = 62;
const FLUSH_MS = 2000;
type Day = [number, number]; // [wake, back]
type CountsFile = { v: 1; days: Record<string, Day> };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

export class CheckCounts {
  private days: Record<string, Day> = {};
  private loaded: Promise<void>;
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(private file: string, private now: () => number = Date.now) {
    this.loaded = this.load();
  }

  private async load(): Promise<void> {
    try {
      const v = JSON.parse(await readFile(this.file, "utf8")) as CountsFile;
      if (v?.v !== 1 || typeof v.days !== "object" || !v.days) return;
      for (const [day, c] of Object.entries(v.days)) {
        if (!DAY_RE.test(day) || !Array.isArray(c)) continue;
        const have = this.days[day] ?? [0, 0];
        this.days[day] = [have[0] + n(c[0]), have[1] + n(c[1])];
      }
    } catch { /* no file yet, or a broken one: from zero */ }
  }

  ready(): Promise<void> { return this.loaded; }

  add(k: "wake" | "back"): void {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const c = (this.days[day] ??= [0, 0]);
    c[k === "wake" ? 0 : 1]++;
    this.dirty = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  // The sums of the days [fromDay, toDay] (UTC days, both in).
  sum(fromDay: string, toDay: string): { wake: number; back: number } {
    let wake = 0;
    let back = 0;
    for (const [day, c] of Object.entries(this.days)) if (day >= fromDay && day <= toDay) { wake += c[0]; back += c[1]; }
    return { wake, back };
  }

  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.loaded;
    if (!this.dirty) return;
    this.dirty = false;
    const cut = new Date(this.now() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const day of Object.keys(this.days)) if (day < cut) delete this.days[day];
    const out: CountsFile = { v: 1, days: this.days };
    await atomicWrite(this.file, JSON.stringify(out)).catch(() => { this.dirty = true; });
  }
}
