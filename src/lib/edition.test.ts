// src/lib/edition.test.ts — the page's edition: read once from GET /api/version, "server" until
// then and when the read fails; the words follow it. firstSay and some lib texts per edition.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computerWord, currentEdition, loadEdition, resetEdition, RETRY_MS, subscribeEdition, thisWord } from "./edition";
import { firstSay, loginProblem, type FirstView } from "./setupActions";
import { noGithubLine } from "./setup";

const answer = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response;

beforeEach(() => resetEdition());
afterEach(() => resetEdition());

describe("loadEdition", () => {
  it("reads /api/version once and keeps the edition", async () => {
    const f = vi.fn(async () => answer({ kind: "checkout", edition: "local-mac" }));
    const [a, b] = await Promise.all([loadEdition({ fetch: f as never }), loadEdition({ fetch: f as never })]);
    expect(a).toBe("local-mac");
    expect(b).toBe("local-mac");
    await loadEdition({ fetch: f as never });
    expect(f).toHaveBeenCalledTimes(1);
    expect(currentEdition()).toBe("local-mac");
    expect(computerWord()).toBe("this Mac");
    expect(computerWord({ start: true })).toBe("This Mac");
  });

  it("stays on server when the answer has no edition or the read fails", async () => {
    expect(await loadEdition({ fetch: (async () => answer({ kind: "checkout" })) as never })).toBe("server");
    expect(computerWord()).toBe("your server");
    resetEdition();
    expect(await loadEdition({ fetch: (async () => { throw new Error("down"); }) as never })).toBe("server");
    resetEdition();
    expect(await loadEdition({ fetch: (async () => answer({}, false)) as never })).toBe("server");
    expect(computerWord({ start: true })).toBe("Your server");
  });

  it("reads again after a failed read, not before RETRY_MS", async () => {
    vi.useFakeTimers();
    try {
      let up = false;
      const f = vi.fn(async () => { if (!up) throw new Error("restart"); return answer({ edition: "local-mac" }); });
      expect(await loadEdition({ fetch: f as never })).toBe("server");
      up = true;
      expect(await loadEdition({ fetch: f as never })).toBe("server");
      expect(f).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      // No component shows the edition: no read by itself.
      expect(f).toHaveBeenCalledTimes(1);
      expect(await loadEdition({ fetch: f as never })).toBe("local-mac");
      expect(f).toHaveBeenCalledTimes(2);
      expect(thisWord()).toBe("this Mac");
    } finally {
      vi.useRealTimers();
    }
  });

  it("with a component that shows it, reads again by itself after a failed read", async () => {
    vi.useFakeTimers();
    try {
      let up = false;
      const f = vi.fn(async () => { if (!up) throw new Error("restart"); return answer({ edition: "local-windows" }); });
      const seen: string[] = [];
      const stop = subscribeEdition(() => seen.push(currentEdition()));
      await loadEdition({ fetch: f as never });
      up = true;
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      expect(f).toHaveBeenCalledTimes(2);
      expect(seen).toEqual(["local-windows"]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a windows edition", async () => {
    await loadEdition({ fetch: (async () => answer({ edition: "local-windows" })) as never });
    expect(computerWord()).toBe("this PC");
  });
});

const working = (ms: number): FirstView =>
  ({ now: 10_000_000, agent: { state: "working", startedAt: 10_000_000 - ms } }) as unknown as FirstView;

describe("texts per edition", () => {
  const SLEEP = "Agents work while this Mac is awake. Close the lid and they wait. Open it and they go on.";
  it("firstSay: the server edition is as before", () => {
    expect(firstSay(working(1000)).hint).toBeUndefined();
    expect(firstSay(working(60 * 60_000)).hint).toBe("You can close this page: the agent keeps working.");
  });

  it("firstSay: a local edition gives the sleep line in both cases", async () => {
    await loadEdition({ fetch: (async () => answer({ edition: "local-mac" })) as never });
    expect(firstSay(working(1000)).hint).toBe(SLEEP);
    expect(firstSay(working(60 * 60_000)).hint).toBe(SLEEP);
  });

  it("lib texts take the word of the edition", async () => {
    expect(noGithubLine("shop")).toBe("No GitHub. Your code is in shop on your server.");
    await loadEdition({ fetch: (async () => answer({ edition: "local-mac" })) as never });
    expect(noGithubLine("shop")).toBe("No GitHub. Your code is in shop on this Mac.");
    expect(loginProblem("no-answer")).toContain("Check the internet connection of this Mac.");
  });
});
