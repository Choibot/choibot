// server/chief/leads/arealock.ts — one lock per area, in this process. The removal and the
// restore of a lead (remove.ts), the purge of one removed area (purge.ts) and the start of a lead
// (lead.ts doEnsure) run under the lock of their area, one after the other: a step of one never
// runs between two steps of another. Two areas do not wait on each other.
//
// The lock is not reentrant: a holder that calls a function that takes the lock of the same area
// waits for itself. A holder releases the lock before such a call (restoreLead → ensureLead).

const tails = new Map<string, Promise<void>>();

// Runs fn when each earlier holder of the area's lock is done (a failure too), and gives fn's
// result or failure.
export function withAreaLock<T>(area: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(area) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(() => {}, () => {});
  tails.set(area, tail);
  void tail.then(() => { if (tails.get(area) === tail) tails.delete(area); });
  return run;
}
