// src/lib/phoneCardRun.test.ts — the card of "Add your phone" at work: its requests in one order,
// its timers, the look at the device list each 2 s, and the way through the account page and back.
// The requests, the clock and the page's store are stand-ins; the steps are the ones of lib/phoneCard.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Device } from "./brain";
import { frameSrc, PASSKEY_MS, READY_MS, wayB } from "./phoneCard";
import { BEFORE_KEY, KEPT_MS, phoneCardRun, POLL_MS, type CardDeps, type CardView } from "./phoneCardRun";

const ACCOUNT = "https://app.example.com/";
const T0 = 1_700_000_000_000;
const FIRST: Device[] = [{ label: "computer", createdAt: 1 }];
const PHONE: Device = { label: "phone", createdAt: 9 };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

// The store of one tab (sessionStorage).
function tabStore() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}

// A card with stand-ins. `account`: the account address of each code's answer (null: none).
function card(o: { account?: string | null; address?: string | null; place?: "setup" | "settings"; store?: ReturnType<typeof tabStore> | null } & Partial<CardDeps> = {}) {
  const { account = ACCOUNT, address = null, place = "setup", store = tabStore(), ...deps } = o;
  const w = {
    list: [...FIRST] as Device[] | null,
    codes: 0,
    theme: "dark" as "dark" | "light",
    views: [] as CardView[],
    log: [] as string[],
    mint: vi.fn(async () => {
      w.log.push("mint");
      w.codes += 1;
      return { ok: true as const, code: `AAAA-000${w.codes}`, ttlMs: 300_000, address, account };
    }),
    cancel: vi.fn(async () => { w.log.push("cancel"); }),
    devices: vi.fn(async () => { w.log.push("devices"); return w.list; }),
    assign: vi.fn((_url: string) => {}),
    added: vi.fn(),
    noAddress: vi.fn(),
    store,
  };
  const run = phoneCardRun({
    place, theme: () => w.theme, onView: (v) => { w.views.push(v); }, onAdded: w.added, onNoAddress: w.noAddress,
    mint: w.mint, cancel: w.cancel, devices: w.devices, assign: w.assign, store, ...deps,
  });
  return { run, w };
}
const frameSays = (run: ReturnType<typeof phoneCardRun>, step: "ready" | "opened" | "approved" | "expired" | "page") => run.send({ kind: "message", step });

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

describe("a press on the step", () => {
  it("asks for the device list, then for one code, and mounts the frame with the code, the time left and the theme", async () => {
    const { run, w } = card();
    expect(w.log).toEqual([]);
    expect(run.view().s.open).toBe(false);
    run.open();
    expect(run.view().s).toMatchObject({ open: true, at: "wait", minting: true });
    await tick();
    expect(w.log).toEqual(["devices", "mint"]);
    const v = run.view();
    expect(v.s).toMatchObject({ at: "wait", frame: true, code: "AAAA-0001", account: ACCOUNT, pictures: 1 });
    expect(v.src).toBe(frameSrc(ACCOUNT, "AAAA-0001", 300_000, "dark"));
    expect(v.until).toBe(T0 + 300_000);
    expect(w.views.at(-1)).toBe(v);
    // A second press while it is open asks for nothing.
    run.open();
    await tick();
    expect(w.mint).toHaveBeenCalledTimes(1);
  });

  it("a console with no account site: the picture is the console's own, with no frame", async () => {
    const { run } = card({ account: null });
    run.open();
    await tick();
    expect(run.view().s).toMatchObject({ at: "picture", frame: false, code: "AAAA-0001", account: null });
    expect(run.view().src).toBeNull();
    expect(run.view().ttlMs).toBe(300_000);
    // No frame: no wait for "ready", and no way through an account page.
    await tick(READY_MS + 1);
    expect(run.view().s.at).toBe("picture");
  });

  it("a hidden document asks for nothing until it shows", async () => {
    const { run, w } = card({ hidden: true });
    run.open();
    await tick(10_000);
    expect(w.log).toEqual([]);
    run.send({ kind: "visible" });
    await tick();
    expect(w.log).toEqual(["devices", "mint"]);
  });

  it("the device list cannot be read: no code request, the reason, and a press asks again", async () => {
    const { run, w } = card();
    w.list = null;
    run.open();
    await tick();
    expect(w.mint).not.toHaveBeenCalled();
    expect(run.view().s).toMatchObject({ at: "again", why: "no-code" });
    expect(run.view().error).toBe("The console did not give the device list");
    w.list = [...FIRST];
    run.send({ kind: "showNew" });
    expect(run.view().error).toBe("");
    await tick();
    expect(run.view().s).toMatchObject({ at: "wait", code: "AAAA-0001" });
  });

  it("the code request fails: the reason of the console shows", async () => {
    const { run } = card({ mint: async () => ({ ok: false as const, error: "The console did not answer" }) });
    run.open();
    await tick();
    expect(run.view().s).toMatchObject({ at: "again", why: "no-code", code: null });
    expect(run.view().error).toBe("The console did not answer");
  });

  it("a browser at an address of this computer needs the private address: with none, no code stays and the card is closed", async () => {
    const { run, w } = card({ account: null, address: null });
    run.open({ needAddress: true });
    await tick();
    expect(w.log).toEqual(["devices", "mint", "cancel"]);
    expect(run.view().s.open).toBe(false);
    expect(w.noAddress).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // With a private address: the code is for it.
    const b = card({ account: null, address: "https://box.tail1234.ts.net" });
    b.run.open({ needAddress: true });
    await tick();
    expect(b.run.view()).toMatchObject({ address: "https://box.tail1234.ts.net", s: { at: "picture" } });
    expect(b.w.noAddress).not.toHaveBeenCalled();
    // A browser at another address: the private address has no use.
    const c = card({ account: null, address: "https://box.tail1234.ts.net" });
    c.run.open();
    await tick();
    expect(c.run.view().address).toBeNull();
  });
});

describe("the requests go one after the other", () => {
  it("cancel then mint: the cancel ends before the new code request starts", async () => {
    let done: () => void = () => {};
    const { run, w } = card({ account: null });
    run.open();
    await tick();
    w.cancel.mockImplementationOnce(() => { w.log.push("cancel starts"); return new Promise<void>((ok) => { done = () => { w.log.push("cancel ends"); ok(); }; }); });
    run.close();
    run.open();
    await tick(5_000);
    // The cancel has no answer yet: the new request waits.
    expect(w.log).toEqual(["devices", "mint", "cancel starts"]);
    expect(run.view().s).toMatchObject({ open: true, at: "wait", minting: true });
    done();
    await tick();
    expect(w.log).toEqual(["devices", "mint", "cancel starts", "cancel ends", "devices", "mint"]);
    expect(run.view().s).toMatchObject({ at: "picture", code: "AAAA-0002" });
  });

  it("a code that comes after the close does not stay", async () => {
    const { run, w } = card();
    run.open();
    run.close();
    await tick();
    expect(w.log).toEqual(["devices", "mint", "cancel"]);
    expect(run.view().s).toMatchObject({ open: false, code: null });
    expect(run.view().src).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the timers of an open card", () => {
  it("the device list is read each 2 s from the first code until the close", async () => {
    expect(POLL_MS).toBe(2_000);
    const { run, w } = card({ account: null });
    await tick(10_000);
    expect(w.devices).not.toHaveBeenCalled();
    run.open();
    await tick();
    expect(w.devices).toHaveBeenCalledTimes(1);
    await tick(POLL_MS);
    expect(w.devices).toHaveBeenCalledTimes(2);
    await tick(3 * POLL_MS);
    expect(w.devices).toHaveBeenCalledTimes(5);
    run.close();
    await tick(10 * POLL_MS);
    expect(w.devices).toHaveBeenCalledTimes(5);
  });

  it("a new device in the list: the end, one call of the place, and no more reads", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    frameSays(run, "ready");
    w.list = [...FIRST, PHONE];
    await tick(POLL_MS);
    expect(run.view().s).toMatchObject({ at: "added", frame: false, code: null });
    expect(run.view().device).toEqual(PHONE);
    expect(run.view().src).toBeNull();
    expect(w.added).toHaveBeenCalledTimes(1);
    const reads = w.devices.mock.calls.length;
    await tick(400_000);
    expect(w.devices).toHaveBeenCalledTimes(reads);
    expect(w.mint).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the phone comes in while the card says Show a new picture: the end shows", async () => {
    const { run, w } = card({ account: null });
    run.open();
    await tick();
    // 3 pictures, each for the life of its code.
    await tick(300_000);
    await tick(300_000);
    expect(w.mint).toHaveBeenCalledTimes(3);
    await tick(300_000);
    expect(run.view().s).toMatchObject({ at: "again", code: null });
    expect(w.mint).toHaveBeenCalledTimes(3);
    w.list = [...FIRST, PHONE];
    await tick(POLL_MS);
    expect(run.view().s.at).toBe("added");
  });

  it("the code's time ends: a new code by itself, with a new frame address", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    frameSays(run, "ready");
    const first = run.view();
    await tick(299_999);
    expect(w.mint).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(w.mint).toHaveBeenCalledTimes(2);
    const next = run.view();
    expect(next.s).toMatchObject({ at: "wait", code: "AAAA-0002", pictures: 2 });
    expect(next.s.key).toBeGreaterThan(first.s.key);
    expect(next.src).toBe(frameSrc(ACCOUNT, "AAAA-0002", 300_000, "dark"));
    // The device list of the press stays the one to compare with: no new read for a new picture.
    expect(w.log.filter((x) => x === "mint" || x === "cancel")).toEqual(["mint", "mint"]);
  });

  it("the phone opened the picture: the code's time makes no new picture, the frame says the end", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    frameSays(run, "ready");
    frameSays(run, "opened");
    await tick(400_000);
    expect(w.mint).toHaveBeenCalledTimes(1);
    expect(run.view().s.at).toBe("digits");
    run.send({ kind: "message", step: "ended", why: "wrong-number" });
    await tick();
    expect(w.mint).toHaveBeenCalledTimes(2);
    expect(run.view().s).toMatchObject({ at: "wait", why: "wrong-number", code: "AAAA-0002" });
  });

  it("the frame says nothing after the phone opened the picture: the picture stops at the code's time left and the passkey time", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    frameSays(run, "ready");
    await tick(100_000);
    frameSays(run, "opened");
    await tick(200_000 + PASSKEY_MS - 1);
    expect(run.view().s.at).toBe("digits");
    await tick(1);
    expect(run.view()).toMatchObject({ src: null, s: { at: "again", frame: false, code: null, why: "stopped" } });
    await tick(400_000);
    // The code is cancelled, and no new picture comes by itself.
    expect(w.log.filter((x) => x === "mint" || x === "cancel")).toEqual(["mint", "cancel"]);
    // The close after it: no timer stays.
    run.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the close after the phone opened the picture: no timer stays", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    frameSays(run, "ready");
    frameSays(run, "opened");
    run.close();
    expect(vi.getTimerCount()).toBe(0);
    await tick(300_000 + PASSKEY_MS);
    expect(w.log.filter((x) => x === "mint" || x === "cancel")).toEqual(["mint", "cancel"]);
  });

  it("a theme change makes no new frame address; the next picture takes the new theme", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    frameSays(run, "ready");
    const src = run.view().src;
    w.theme = "light";
    await tick(60_000);
    expect(run.view().src).toBe(src);
    expect(w.mint).toHaveBeenCalledTimes(1);
    frameSays(run, "expired");
    await tick();
    expect(run.view().src).toBe(frameSrc(ACCOUNT, "AAAA-0002", 300_000, "light"));
  });

  it("the close with a frame on the page: no timer stays, the code ends, and no way to the account page", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    run.close();
    expect(vi.getTimerCount()).toBe(0);
    await tick(400_000);
    expect(w.log).toEqual(["devices", "mint", "cancel"]);
    expect(w.assign).not.toHaveBeenCalled();
    expect(run.view()).toMatchObject({ src: null, device: null, error: "", back: false, s: { open: false, frame: false, code: null } });
  });
});

describe("the way through the account page", () => {
  it("the frame says nothing for 4 s: the tab goes to the account page with the code and the time left", async () => {
    const { run, w } = card({ place: "settings" });
    run.open();
    await tick();
    await tick(READY_MS - 1);
    expect(w.assign).not.toHaveBeenCalled();
    await tick(1);
    expect(w.assign.mock.calls).toEqual([[wayB(ACCOUNT, "AAAA-0001", 300_000 - READY_MS, "settings")]]);
    expect(run.view().s).toMatchObject({ at: "b", frame: false, code: "AAAA-0001" });
    expect(run.view().back).toBe(false);
    // The code stays good for the account page.
    expect(w.cancel).not.toHaveBeenCalled();
  });

  it("the frame says page: the same way, at once", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    frameSays(run, "ready");
    await tick(1_000);
    frameSays(run, "page");
    expect(w.assign.mock.calls).toEqual([[wayB(ACCOUNT, "AAAA-0001", 299_000, "setup")]]);
  });

  // The person comes back on a new load of the page (lib/phoneBack): the card of that place
  // opens with no code and finds the phone by the device list of before.
  it.each(["setup", "settings"] as const)("the way back to %s: the card finds the phone that came in on the account page", async (place) => {
    const store = tabStore();
    const first = card({ place, store });
    first.run.open();
    await tick();
    await tick(READY_MS);
    expect(first.w.assign).toHaveBeenCalledTimes(1);
    expect(first.w.assign.mock.calls[0][0]).toContain(`&back=${place}`);
    // What the tab keeps: the devices of before, by name and time. No code.
    expect([...store.m.keys()]).toEqual([BEFORE_KEY]);
    expect(store.m.get(BEFORE_KEY)).toBe(JSON.stringify({ at: T0 + READY_MS, ids: FIRST }));

    // The new load, 90 s later: the phone is in the list.
    vi.setSystemTime(T0 + 90_000);
    const next = card({ place, store });
    next.w.list = [...FIRST, PHONE];
    expect(next.run.view().s.open).toBe(false);
    next.run.back();
    expect(next.run.view()).toMatchObject({ back: true, s: { open: true, at: "b", code: null } });
    await tick();
    expect(next.run.view().s.at).toBe("added");
    expect(next.run.view().device).toEqual(PHONE);
    expect(next.w.added).toHaveBeenCalledTimes(1);
    expect(next.w.mint).not.toHaveBeenCalled();
    expect(next.w.cancel).not.toHaveBeenCalled();
    expect(store.m.size).toBe(0);
  });

  it("the way back before the phone is in: the list is read each 2 s, and a second call changes nothing", async () => {
    const store = tabStore();
    const first = card({ store });
    first.run.open();
    await tick();
    await tick(READY_MS);
    const next = card({ store });
    next.run.back();
    next.run.back();
    await tick();
    expect(next.run.view()).toMatchObject({ back: true, s: { at: "b" } });
    expect(next.w.devices).toHaveBeenCalledTimes(1);
    await tick(POLL_MS);
    expect(next.w.devices).toHaveBeenCalledTimes(2);
    // The mount of the card can run two times (the close of the first, then the second).
    next.run.close();
    next.run.back();
    expect(next.run.view()).toMatchObject({ back: true, s: { open: true, at: "b" } });
    next.w.list = [...FIRST, PHONE];
    await tick(POLL_MS);
    expect(next.run.view().s.at).toBe("added");
    // A press on "Show a new picture" there: a new code, and the devices of before stay.
    const third = card({ store: first.w.store });
    first.w.store?.setItem(BEFORE_KEY, JSON.stringify({ at: Date.now(), ids: FIRST }));
    third.run.back();
    third.run.send({ kind: "showNew" });
    await tick();
    expect(third.w.log.filter((x) => x === "mint")).toEqual(["mint"]);
    expect(third.run.view()).toMatchObject({ back: false, s: { at: "wait", code: "AAAA-0001" } });
  });

  it("with no devices of before, the card stays closed: the step shows its button", async () => {
    for (const kept of [null, "", "no json", JSON.stringify({ at: T0, ids: [{ label: 7 }] }), JSON.stringify({ at: T0 - KEPT_MS - 1, ids: FIRST })]) {
      const store = tabStore();
      if (kept !== null) store.setItem(BEFORE_KEY, kept);
      const { run, w } = card({ store });
      run.back();
      await tick(POLL_MS);
      expect(run.view().s.open, String(kept)).toBe(false);
      expect(w.log, String(kept)).toEqual([]);
    }
    // A browser that gives no store to the page.
    const none = card({ store: null });
    none.run.open();
    await tick();
    await tick(READY_MS);
    expect(none.w.assign).toHaveBeenCalledTimes(1);
    const after = card({ store: null });
    after.run.back();
    expect(after.run.view().s.open).toBe(false);
    // A store that refuses: the way to the account page still works.
    const refuses = card({ store: { ...tabStore(), setItem: () => { throw new Error("no"); } } as ReturnType<typeof tabStore> });
    refuses.run.open();
    await tick();
    await tick(READY_MS);
    expect(refuses.w.assign).toHaveBeenCalledTimes(1);
  });

  it("the person comes back with the browser's Back to the same page: the card looks for the phone", async () => {
    const { run, w } = card();
    run.open();
    await tick();
    await tick(READY_MS);
    expect(run.view()).toMatchObject({ back: false, s: { at: "b" } });
    run.returned();
    expect(run.view()).toMatchObject({ back: true, s: { at: "b" } });
    w.list = [...FIRST, PHONE];
    await tick(POLL_MS);
    expect(run.view().s.at).toBe("added");
    // On a card that is not on that way, it changes nothing.
    const other = card({ account: null });
    other.run.open();
    await tick();
    other.run.returned();
    expect(other.run.view().back).toBe(false);
  });
});
