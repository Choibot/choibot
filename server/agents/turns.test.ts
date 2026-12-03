// server/agents/turns.test.ts — at most N of one kind of work at one time, and the end of an answer.
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerGone, turns } from "./turns.js";

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
afterEach(() => { vi.useRealTimers(); });

describe("turns", () => {
  it("not more than the number at one time; the first that waits is the next", async () => {
    const turn = turns(2);
    const began: number[] = [];
    const ends: (() => void)[] = [];
    const all = [0, 1, 2, 3, 4].map((n) => turn(() => new Promise<number>((r) => { began.push(n); ends[n] = () => r(n); })));
    await tick();
    expect(began).toEqual([0, 1]);
    ends[1]!();
    await tick();
    expect(began).toEqual([0, 1, 2]);
    ends[0]!(); ends[2]!();
    await tick();
    expect(began).toEqual([0, 1, 2, 3, 4]);
    ends[3]!(); ends[4]!();
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3, 4]);
  });
  it("work that fails gives its turn to the next one, and no turn is lost or made", async () => {
    const turn = turns(1);
    const fails = (): Promise<never> => turn(async () => { throw new Error("no"); });
    const r = await Promise.allSettled([fails(), fails(), turn(async () => "ok")]);
    expect(r.map((x) => x.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    let now = 0, most = 0;
    await Promise.all([1, 2, 3].map(() => turn(async () => { most = Math.max(most, ++now); await tick(); now--; })));
    expect(most).toBe(1);
  });
});

describe("answerGone", () => {
  const answer = (o: object = {}): ServerResponse => Object.assign(new EventEmitter(), { destroyed: false, writableFinished: false }, o) as never;
  const ended = async (p: Promise<void>): Promise<boolean> => { let yes = false; void p.then(() => { yes = true; }); await tick(); return yes; };

  it.each(["finish", "close"])("ends at %s, and leaves no timer and no listener", async (event) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const raw = answer();
    const p = answerGone(raw, 1000);
    expect(await ended(p)).toBe(false);
    raw.emit(event);
    expect(await ended(p)).toBe(true);
    expect([vi.getTimerCount(), raw.listenerCount("finish"), raw.listenerCount("close")]).toEqual([0, 0, 0]);
  });
  it.each([{ destroyed: true }, { writableFinished: true }])("an answer that is gone already: %o", async (o) => {
    expect(await ended(answerGone(answer(o), 1000))).toBe(true);
  });
  it("a connection that stands still: not longer than the limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const raw = answer();
    const p = answerGone(raw, 1000);
    vi.advanceTimersByTime(999);
    expect(await ended(p)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await ended(p)).toBe(true);
    expect(raw.listenerCount("close")).toBe(0);
  });
});
