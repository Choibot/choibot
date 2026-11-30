import { afterEach, describe, expect, it, vi } from "vitest";
import { PagesOff, type OtherPage, type PageView } from "./pages";
import { holdPages, MOVE_TIMEOUT_MS, movePage, PAGES_POLL_MS, pagesPolling, pagesState, reloadPages, resetPages } from "./usePages";

const page = (id: string): PageView => ({
  id, agentId: "a1", widgetId: "sales", title: "Sales today", agentTitle: "Shop numbers",
  pinnedAt: 1, device: "laptop", order: 0, agentGone: false, widget: null,
});

afterEach(() => resetPages());

describe("the shared list of pages", () => {
  it("is off and not known before the first answer", () => {
    expect(pagesState()).toEqual({ on: false, known: false, list: [], others: [] });
  });

  it("the first answer: on, known, the list", async () => {
    await reloadPages(async () => [page("p123456789")]);
    expect(pagesState()).toMatchObject({ on: true, known: true });
    expect(pagesState().list.map((p) => p.id)).toEqual(["p123456789"]);
  });

  it("the same list again keeps its identity", async () => {
    await reloadPages(async () => [page("p123456789")]);
    const before = pagesState().list;
    await reloadPages(async () => [page("p123456789")]);
    expect(pagesState().list).toBe(before);
  });

  it("no chief: off, known, no page", async () => {
    await reloadPages(async () => [page("p123456789")]);
    await reloadPages(async () => { throw new PagesOff(); });
    expect(pagesState()).toEqual({ on: false, known: true, list: [], others: [] });
  });

  it("a failed read keeps the last list, and a failed first read is not known", async () => {
    await reloadPages(async () => { throw new Error("offline"); });
    expect(pagesState().known).toBe(false);
    await reloadPages(async () => [page("p123456789")]);
    await reloadPages(async () => { throw new Error("offline"); });
    expect(pagesState().list.map((p) => p.id)).toEqual(["p123456789"]);
  });

  it("an older answer that comes late is dropped", async () => {
    let late: (l: PageView[]) => void = () => {};
    const first = reloadPages(() => new Promise((r) => { late = r; }));
    await reloadPages(async () => [page("p987654321")]);
    late([page("p123456789")]);
    await first;
    expect(pagesState().list.map((p) => p.id)).toEqual(["p987654321"]);
  });
});

describe("movePage", () => {
  const ids = () => pagesState().list.map((p) => p.id);
  const three = () => [page("p000000001"), page("p000000002"), page("p000000003")];
  const later = <T,>() => {
    let done: (v: T) => void = () => {};
    let fail: (e: unknown) => void = () => {};
    const promise = new Promise<T>((res, rej) => { done = res; fail = rej; });
    return { promise, done, fail };
  };

  it("shows the new order at once, sends the index, then reads the server's order", async () => {
    await reloadPages(async () => three());
    const sent = later<PageView>();
    const patch = vi.fn(() => sent.promise);
    const read = vi.fn(async () => [page("p000000003"), page("p000000001"), page("p000000002")]);
    const moving = movePage("p000000003", 0, patch, read);
    expect(ids()).toEqual(["p000000003", "p000000001", "p000000002"]);
    expect(patch).toHaveBeenCalledWith("p000000003", { order: 0 }, expect.any(AbortSignal));
    expect(read).not.toHaveBeenCalled();
    sent.done(page("p000000003"));
    await moving;
    expect(read).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(["p000000003", "p000000001", "p000000002"]);
  });

  it("a refused move: the read puts back the server's order", async () => {
    await reloadPages(async () => three());
    const read = vi.fn(async () => three());
    await movePage("p000000001", 2, async () => { throw new Error("offline"); }, read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(["p000000001", "p000000002", "p000000003"]);
  });

  it("a read that ends while the move is in flight does not put back the old order", async () => {
    await reloadPages(async () => three());
    const sent = later<PageView>();
    const moving = movePage("p000000002", 0, () => sent.promise, async () => [page("p000000002"), page("p000000001"), page("p000000003")]);
    await reloadPages(async () => three());
    expect(ids()).toEqual(["p000000002", "p000000001", "p000000003"]);
    sent.done(page("p000000002"));
    await moving;
    expect(ids()).toEqual(["p000000002", "p000000001", "p000000003"]);
  });

  it("an unknown page, or no change of place: nothing is sent", async () => {
    await reloadPages(async () => three());
    const patch = vi.fn(async () => page("p000000001"));
    await movePage("p999999999", 0, patch);
    await movePage("p000000002", 1, patch);
    expect(patch).not.toHaveBeenCalled();
  });

  it("stops a move with no answer after the time limit, then reads the server's order", async () => {
    vi.useFakeTimers();
    try {
      await reloadPages(async () => three());
      let signal: AbortSignal | undefined;
      const patch = vi.fn((_id: string, _p: { order: number }, s: AbortSignal) => {
        signal = s;
        return new Promise<never>((_, fail) => s.addEventListener("abort", () => fail(s.reason)));
      });
      const read = vi.fn(async () => three());
      const moving = movePage("p000000003", 0, patch, read);
      await vi.advanceTimersByTimeAsync(MOVE_TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      expect(read).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await moving;
      expect(signal?.aborted).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
      expect(ids()).toEqual(["p000000001", "p000000002", "p000000003"]);
      // The move is over: the next read is taken.
      await reloadPages(async () => [page("p000000002"), page("p000000001"), page("p000000003")]);
      expect(ids()).toEqual(["p000000002", "p000000001", "p000000003"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a move with an answer leaves no timer", async () => {
    vi.useFakeTimers();
    try {
      await reloadPages(async () => three());
      await movePage("p000000003", 0, async () => page("p000000003"), async () => three());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the poll", () => {
  const shownTab = () => {
    const doc = { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal("document", doc);
    return doc;
  };
  afterEach(() => {
    resetPages();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads at once and each 5 s while a holder is mounted, and stops with the last release", async () => {
    vi.useFakeTimers();
    shownTab();
    let reads = 0;
    const read = async () => { reads += 1; return [page("p123456789")]; };
    const releaseA = holdPages(read);
    const releaseB = holdPages(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(PAGES_POLL_MS * 2);
    expect(reads).toBe(3);
    releaseA();
    expect(pagesPolling()).toBe(true);
    releaseB();
    expect(pagesPolling()).toBe(false);
    await vi.advanceTimersByTimeAsync(PAGES_POLL_MS * 2);
    expect(reads).toBe(3);
  });

  it("reads the other widgets after the list on each tick; a failed read of them keeps the last ones", async () => {
    vi.useFakeTimers();
    shownTab();
    const order: string[] = [];
    let fail = false;
    const other = { agentId: "a2", agentTitle: "Ads", widget: { id: "ads" } } as OtherPage;
    const release = holdPages(
      async () => { order.push("list"); return [page("p123456789")]; },
      async () => { order.push("others"); if (fail) throw new Error("offline"); return [other]; },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["list", "others"]);
    expect(pagesState().others).toEqual([other]);
    fail = true;
    await vi.advanceTimersByTimeAsync(PAGES_POLL_MS);
    expect(order).toEqual(["list", "others", "list", "others"]);
    expect(pagesState().others).toEqual([other]);
    release();
  });

  it("no chief: the poll stops and a new holder does not start it again", async () => {
    vi.useFakeTimers();
    const doc = shownTab();
    let reads = 0;
    const read = async (): Promise<PageView[]> => { reads += 1; throw new PagesOff(); };
    const release = holdPages(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    expect(pagesPolling()).toBe(false);
    expect(doc.removeEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    await vi.advanceTimersByTimeAsync(PAGES_POLL_MS * 3);
    expect(reads).toBe(1);
    release();
    const again = holdPages(read);
    await vi.advanceTimersByTimeAsync(PAGES_POLL_MS * 3);
    expect(reads).toBe(1);
    expect(pagesPolling()).toBe(false);
    expect(pagesState()).toEqual({ on: false, known: true, list: [], others: [] });
    again();
  });

  it("a failed read that is not \"no chief\" keeps the poll", async () => {
    vi.useFakeTimers();
    shownTab();
    let reads = 0;
    const release = holdPages(async () => { reads += 1; throw new Error("offline"); });
    await vi.advanceTimersByTimeAsync(PAGES_POLL_MS);
    expect(reads).toBe(2);
    expect(pagesPolling()).toBe(true);
    release();
  });
});
