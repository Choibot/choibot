// server/agents/turns.ts — at most `max` of one kind of work at one time. The others wait, the first
// one first. Work that fails gives its turn to the next one too.
import type { ServerResponse } from "node:http";

export function turns(max: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (active < max) active++;
    else await new Promise<void>((go) => { waiting.push(go); }); // the turn of one that ends is handed over
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

// The answer has gone out, or its connection is closed. Its bytes are in memory until then. Not longer
// than `maxMs`: a phone that lost its network reads nothing and closes nothing.
export function answerGone(raw: ServerResponse, maxMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (raw.destroyed || raw.writableFinished) { resolve(); return; }
    const end = (): void => { clearTimeout(timer); raw.off("finish", end).off("close", end); resolve(); };
    const timer = setTimeout(end, maxMs);
    timer.unref?.();
    raw.on("finish", end).on("close", end);
  });
}
