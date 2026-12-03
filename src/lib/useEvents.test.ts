import { describe, expect, it, vi } from "vitest";
import { eventHub, type ConsoleEvent } from "./useEvents";

// A fake openEventStream: it records each open and gives the test the stream's handlers.
function fakeOpen() {
  const streams: { url: string; on: { event: (d: string) => void; open?: () => void }; closed: boolean }[] = [];
  const open = ((url: string, on: { event: (d: string) => void; open?: () => void }) => {
    const s = { url, on, closed: false };
    streams.push(s);
    return { close: () => { s.closed = true; } };
  }) as unknown as Parameters<typeof eventHub>[0];
  return { open, streams };
}

const tick = () => new Promise<void>((r) => queueMicrotask(r));
const ev = (e: ConsoleEvent) => JSON.stringify(e);

describe("eventHub", () => {
  it("opens one stream for many listeners, and each listener gets each event", () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    const a: ConsoleEvent[] = [], b: ConsoleEvent[] = [];
    hub.add({ event: (e) => a.push(e), open: () => {} });
    hub.add({ event: (e) => b.push(e), open: () => {} });
    hub.add({ event: () => {}, open: () => {} });
    expect(f.streams).toHaveLength(1);
    expect(f.streams[0].url).toBe("/api/events");
    f.streams[0].on.event(ev({ type: "work", area: "console" }));
    expect(a).toEqual([{ type: "work", area: "console" }]);
    expect(b).toEqual([{ type: "work", area: "console" }]);
  });

  it("say: an event of this page goes to each listener, with no stream open too", () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    const a: ConsoleEvent[] = [], b: ConsoleEvent[] = [];
    hub.say({ type: "agent-model", agentId: "a1", model: "haiku" });
    hub.add({ event: () => { throw new Error("x"); }, open: () => {} });
    hub.add({ event: (e) => a.push(e), open: () => {} });
    const off = hub.add({ event: (e) => b.push(e), open: () => {} });
    off();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    hub.say({ type: "agent-model", agentId: "a1", model: "opus" });
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
    expect(a).toEqual([{ type: "agent-model", agentId: "a1", model: "opus" }]);
    expect(b).toEqual([]);
  });

  it("calls open for each listener at each open of the stream", () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    let a = 0, b = 0;
    hub.add({ event: () => {}, open: () => a++ });
    hub.add({ event: () => {}, open: () => b++ });
    f.streams[0].on.open?.();
    f.streams[0].on.open?.(); // a reconnect
    expect([a, b]).toEqual([2, 2]);
  });

  it("gives a listener that comes after the open its open at once", async () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    hub.add({ event: () => {}, open: () => {} });
    let late = 0;
    hub.add({ event: () => {}, open: () => late++ });
    expect(late).toBe(0); // the stream is not open yet: the open comes with it
    f.streams[0].on.open?.();
    expect(late).toBe(1);
    let later = 0;
    hub.add({ event: () => {}, open: () => later++ });
    await tick();
    expect(later).toBe(1);
    expect(f.streams).toHaveLength(1);
  });

  it("gives no late open to a listener that left before it", async () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    hub.add({ event: () => {}, open: () => {} });
    f.streams[0].on.open?.();
    let n = 0;
    const off = hub.add({ event: () => {}, open: () => n++ });
    off();
    await tick();
    expect(n).toBe(0);
  });

  it("closes the stream with the last listener, and opens a new one for the next", () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    const off1 = hub.add({ event: () => {}, open: () => {} });
    const off2 = hub.add({ event: () => {}, open: () => {} });
    off1();
    expect(f.streams[0].closed).toBe(false);
    off1(); // a second call changes nothing
    expect(hub.size()).toBe(1);
    off2();
    expect(f.streams[0].closed).toBe(true);
    expect(hub.size()).toBe(0);
    hub.add({ event: () => {}, open: () => {} });
    expect(f.streams).toHaveLength(2);
    expect(f.streams[1].closed).toBe(false);
  });

  it("does not stop the other listeners when one throws, and ignores data that is not JSON", () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const got: ConsoleEvent[] = [];
    hub.add({ event: () => { throw new Error("listener"); }, open: () => { throw new Error("open"); } });
    hub.add({ event: (e) => got.push(e), open: () => {} });
    f.streams[0].on.open?.();
    f.streams[0].on.event("not json");
    f.streams[0].on.event(ev({ type: "reminders" }));
    expect(got).toEqual([{ type: "reminders" }]);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("does not give an event to a listener that a listener before it removed", () => {
    const f = fakeOpen();
    const hub = eventHub(f.open);
    let offB: () => void = () => {};
    const b: ConsoleEvent[] = [];
    hub.add({ event: () => offB(), open: () => {} });
    offB = hub.add({ event: (e) => b.push(e), open: () => {} });
    f.streams[0].on.event(ev({ type: "tour" }));
    expect(b).toEqual([]);
  });
});
