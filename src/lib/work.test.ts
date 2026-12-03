import { describe, it, expect, vi } from "vitest";
import { addWork, backWork, dropWork, fetchWork, firstWork, lateWord, makeItem, moveId, orderWork, readGate, refusedWork, renameWork, settledOrder, shownIds, sortWord, topWork, WorkRefused } from "./work";
import type { WorkView } from "../../server/chief/work/types";
import { Remembered } from "./viewCache";

const deps = (res: Response | (() => Response)) => {
  const fn = vi.fn(async () => (typeof res === "function" ? res() : res));
  return { fetch: fn as unknown as typeof fetch, storage: null, calls: fn.mock.calls as unknown as [string, RequestInit | undefined][] };
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const pair = () => json({ error: "pair-required", userAuth: "log" }, 403);

describe("moveId", () => {
  it("moves the dragged id to the place of the id it is over", () => {
    expect(moveId(["a", "b", "c", "d"], "a", "c")).toEqual(["b", "c", "a", "d"]);
    expect(moveId(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
  });
  it("returns the same order for the same id or an unknown id", () => {
    expect(moveId(["a", "b"], "a", "a")).toEqual(["a", "b"]);
    expect(moveId(["a", "b"], "x", "a")).toEqual(["a", "b"]);
    expect(moveId(["a", "b"], "a", "x")).toEqual(["a", "b"]);
  });
  it("does not change its input", () => {
    const ids = ["a", "b", "c"];
    moveId(ids, "a", "c");
    expect(ids).toEqual(["a", "b", "c"]);
  });
});

describe("lateWord / sortWord", () => {
  it("say the days, in the singular for one", () => {
    expect(lateWord(1)).toBe("no step for 1 day");
    expect(lateWord(2)).toBe("no step for 2 days");
    expect(sortWord(1)).toBe("not sorted for 1 day");
    expect(sortWord(5)).toBe("not sorted for 5 days");
  });
  it("say nothing when not late", () => {
    expect(lateWord(0)).toBe("");
    expect(sortWord(0)).toBe("");
  });
});

describe("fetchWork", () => {
  it("reads GET /api/work/:area and asks for the nest (nest=1: the user's page only)", async () => {
    const view = { area: "console", count: 0, waits: [], sort: [], work: [], next: [], done: [], notWork: [] };
    const d = deps(json(view));
    expect(await fetchWork("console", d)).toEqual(view);
    expect(d.calls[0][0]).toBe("/api/work/console?nest=1");
  });
  it("a refusal rejects with WorkRefused and the sentence", async () => {
    const e = await fetchWork("console", deps(pair())).catch((x) => x);
    expect(e).toBeInstanceOf(WorkRefused);
    expect((e as Error).message.length).toBeGreaterThan(5);
  });
  it("another failure rejects with the status", async () => {
    await expect(fetchWork("console", deps(new Response("", { status: 500 })))).rejects.toThrow("work: 500");
  });
});

describe("writes", () => {
  const body = (c: [string, RequestInit | undefined]) => JSON.parse(String(c[1]?.body));
  it("addWork posts the title", async () => {
    const d = deps(json({ item: {} }));
    expect(await addWork("console", "Do x", d)).toEqual({ ok: true });
    expect(d.calls[0][0]).toBe("/api/work/console/items");
    expect(d.calls[0][1]?.method).toBe("POST");
    expect(body(d.calls[0])).toEqual({ title: "Do x" });
  });
  it("renameWork posts the title to the item", async () => {
    const d = deps(json({ item: {} }));
    await renameWork("console", "w3", "New", d);
    expect(d.calls[0][0]).toBe("/api/work/console/items/w3");
    expect(body(d.calls[0])).toEqual({ title: "New" });
  });
  it("topWork, dropWork and backWork post with no body", async () => {
    for (const [fn, tail] of [[topWork, "top"], [dropWork, "drop"], [backWork, "back"]] as const) {
      const d = deps(json({ ok: true }));
      expect(await fn("console", "w3", d)).toEqual({ ok: true });
      expect(d.calls[0][0]).toBe(`/api/work/console/items/w3/${tail}`);
      expect(d.calls[0][1]?.method).toBe("POST");
      expect(d.calls[0][1]?.body).toBeUndefined();
    }
  });
  it("orderWork posts the ids", async () => {
    const d = deps(json({ ok: true }));
    await orderWork("console", ["w2", "w1"], d);
    expect(d.calls[0][0]).toBe("/api/work/console/order");
    expect(body(d.calls[0])).toEqual({ ids: ["w2", "w1"] });
  });
  it("makeItem posts the title to the ticket", async () => {
    const d = deps(json({ item: {} }));
    await makeItem("console", "q1a2b3c4d", "T", d);
    expect(d.calls[0][0]).toBe("/api/work/console/sorted/q1a2b3c4d/item");
    expect(body(d.calls[0])).toEqual({ title: "T" });
  });
  it("encodes the area and the id in the path", async () => {
    const d = deps(json({ ok: true }));
    await topWork("a/b", "w 1", d);
    expect(d.calls[0][0]).toBe("/api/work/a%2Fb/items/w%201/top");
  });
  it("a refusal gives the pair sentence; a 400 and a network error give the fixed line", async () => {
    const r = await addWork("console", "x", deps(pair()));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.text).not.toBe("Not saved — try again");
    expect(await addWork("console", "x", deps(json({ error: "bad" }, 400)))).toEqual({ ok: false, text: "Not saved — try again" });
    const bad = { fetch: (async () => { throw new Error("net"); }) as unknown as typeof fetch, storage: null };
    expect(await dropWork("console", "w1", bad)).toEqual({ ok: false, text: "Not saved — try again" });
  });
});

describe("shownIds", () => {
  it("shows the view's order with no pending order", () => {
    expect(shownIds(null, ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  });
  it("shows the pending order while it is pending, even when the view is older", () => {
    expect(shownIds(["c", "a", "b"], ["a", "b", "c"])).toEqual(["c", "a", "b"]);
  });
  it("drops pending ids the view no longer has and puts new view ids last", () => {
    expect(shownIds(["c", "a", "b"], ["a", "b", "d"])).toEqual(["a", "b", "d"]);
    expect(shownIds(["b", "a"], ["a", "b", "d"])).toEqual(["b", "a", "d"]);
  });
});

describe("settledOrder", () => {
  it("is true when the view has the pending order, or other ids than it", () => {
    expect(settledOrder(["b", "a"], ["b", "a"])).toBe(true);
    expect(settledOrder(["b", "a"], ["a", "b", "d"])).toBe(true);
  });
  it("is false while the view still has the old order of the same ids", () => {
    expect(settledOrder(["b", "a"], ["a", "b"])).toBe(false);
  });
});

describe("readGate", () => {
  it("takes an older reply while the newer read has not answered", () => {
    const g = readGate();
    const a = g.start(); const b = g.start();
    expect(g.take(a)).toBe(true);
    expect(g.take(b)).toBe(true);
  });
  it("drops a reply older than the last one taken", () => {
    const g = readGate();
    const a = g.start(); const b = g.start();
    expect(g.take(b)).toBe(true);
    expect(g.take(a)).toBe(false);
  });
  it("fresh() tells the same as take() but marks nothing", () => {
    const g = readGate();
    const a = g.start(); const b = g.start();
    expect(g.fresh(a)).toBe(true);
    expect(g.take(b)).toBe(true);
    expect(g.fresh(a)).toBe(false);
  });
});

describe("the remembered list of a lead", () => {
  const view = { area: "console", count: 1 } as WorkView;
  const store = () => { const st = new Remembered<WorkView>(2); st.set("console", view); return st; };
  it("a pane that opens again starts with the last list; a first open and no area start with none", () => {
    expect(firstWork(store(), "console")).toEqual({ area: "console", view, refusal: null, remembered: true });
    expect(firstWork(store(), "other").view).toBeNull();
    expect(firstWork(store(), null)).toEqual({ area: null, view: null, refusal: null, remembered: false });
  });
  it("a refused read takes a remembered list away and shows its sentence", () => {
    expect(refusedWork(firstWork(store(), "console"), "console", "Pair this browser.")).toEqual({ area: "console", view: null, refusal: "Pair this browser.", remembered: false });
  });
  it("a refused read keeps a list that this pane read itself", () => {
    const s = { area: "console", view, refusal: null, remembered: false };
    expect(refusedWork(s, "console", "Pair this browser.")).toBe(s);
  });
});
