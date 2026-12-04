// server/secrets/rate.ts — a small rate limit for the secrets routes: at most `max` hits of one key
// in any window of `windowMs` (the times of the hits that counted, per key). In memory: a restart
// starts each count again.
//
// Memory has a bound: at most `max` times per key and RATE_KEYS_MAX keys. When the keys are full,
// the keys with no hit in the window go; if all are still live, a NEW key is refused (fail closed)
// and the known keys go on. The keys are a device's label or the caller of a use, so the bound is
// far above a real console's need.
export const RATE_KEYS_MAX = 2000;

export function makeRate(max: number, windowMs: number, now: () => number = Date.now): { hit(key: string): boolean } {
  const hits = new Map<string, number[]>();
  const live = (times: number[], t: number): number[] => times.filter((at) => at > t - windowMs);
  const sweep = (t: number): void => {
    for (const [key, times] of hits) {
      const kept = live(times, t);
      if (kept.length === 0) hits.delete(key);
      else hits.set(key, kept);
    }
  };
  return {
    // true = allowed (and counted); a refused hit does not count.
    hit(key: string): boolean {
      const t = now();
      let times = hits.get(key);
      if (times === undefined) {
        if (hits.size >= RATE_KEYS_MAX) sweep(t);
        if (hits.size >= RATE_KEYS_MAX) return false;
        times = [];
      } else {
        times = live(times, t);
      }
      if (times.length >= max) {
        hits.set(key, times);
        return false;
      }
      times.push(t);
      hits.set(key, times);
      return true;
    },
  };
}
