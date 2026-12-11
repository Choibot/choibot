import { afterEach, describe, expect, it, vi } from "vitest";
import { boxReady, CHECK_MS, FILES_PREFIX, makeComposerFiles, sendText } from "./composerFiles";
import { insertPaths, type UploadResult } from "./upload";

const file = (name: string, type: string): File => new File([new Uint8Array(3)], name, { type });
const png = (name = "shot.png") => file(name, "image/png");
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

// One browser: its storage stays over a reload (a new store).
function browser() {
  const m = new Map<string, string>();
  const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
  const urls: string[] = [], revoked: string[] = [], reads: string[] = [];
  const ends: { agentId: string; name: string; end: (r: UploadResult) => void }[] = [];
  let read: (src: string) => Promise<Response> = async () => new Response(null, { status: 404 });
  const open = (over: Parameters<typeof makeComposerFiles>[0] = {}) => makeComposerFiles({
    storage: () => storage,
    upload: (agentId, f) => new Promise((end) => { ends.push({ agentId, name: f.name, end }); }),
    read: (src) => { reads.push(src); return read(src); },
    createObjectURL: () => { const u = `blob:${urls.length}`; urls.push(u); return u; },
    revokeObjectURL: (u) => { revoked.push(u); },
    ...over,
  });
  return {
    m, urls, revoked, reads, open, saved: (id: string) => JSON.parse(m.get(FILES_PREFIX + id) ?? "null") as unknown,
    answer: (f: typeof read) => { read = f; },
    end: async (name: string, r: UploadResult) => { ends.find((x) => x.name === name)!.end(r); await flush(); },
  };
}
const look = (s: ReturnType<typeof makeComposerFiles>, id = "a1") => s.get(id).map((f) => [f.name, f.state, f.path ?? null]);

describe("the files of a message before the send", () => {
  it("a picture shows at once from the browser's own copy; the send waits for the upload; then its path is there", async () => {
    const b = browser(), s = b.open();
    const tell = vi.fn();
    s.subscribe(tell);
    s.add("a1", [png(), file("Plan.pdf", "application/pdf")]);
    expect(s.get("a1")).toMatchObject([{ name: "shot.png", picture: true, url: "blob:0", state: "up" }, { name: "Plan.pdf", picture: false, state: "up" }]);
    expect(s.get("a1")[1]!.url).toBeUndefined();
    expect(tell).toHaveBeenCalled();
    expect(boxReady("text", s.get("a1"))).toBe(false);
    expect(s.paths("a1")).toEqual([]);
    await b.end("Plan.pdf", { path: ".choibot/uploads/file-1-1.pdf" });
    expect(boxReady("text", s.get("a1"))).toBe(false);
    await b.end("shot.png", { path: ".choibot/uploads/screenshot-1-0.png" });
    expect(boxReady("", s.get("a1"))).toBe(true);
    expect(s.paths("a1")).toEqual([".choibot/uploads/screenshot-1-0.png", ".choibot/uploads/file-1-1.pdf"]); // the order of the row
    expect(s.get("a2")).toEqual([]);
  });
  it("a failed upload leaves the row; its reason is the line of that agent until the next change", async () => {
    const b = browser(), s = b.open();
    s.add("a1", [png("a.png"), png("b.png"), png("c.png")]);
    await b.end("b.png", { error: "too large (max 10 MB)" });
    expect(look(s).map((x) => x[0])).toEqual(["a.png", "c.png"]);
    expect(s.note("a1")).toBe("Not uploaded — b.png: too large (max 10 MB)");
    await b.end("a.png", { error: "HTTP 502" });
    expect(s.note("a1")).toBe("Not uploaded — a.png: HTTP 502; b.png: too large (max 10 MB)");
    expect(s.note("a2")).toBeNull();
    expect(b.revoked.sort()).toEqual(["blob:0", "blob:1"]);
    s.clearNote("a1");
    expect(s.note("a1")).toBeNull();
    await b.end("c.png", { path: "p/c.png" });
    expect(look(s)).toEqual([["c.png", "ok", "p/c.png"]]);
    expect(boxReady("", s.get("a1"))).toBe(true);
  });
  it("files with the same reason share one part of the line", async () => {
    const b = browser(), s = b.open();
    s.add("a1", [png("a.png"), png("b.png"), png("c.png")]);
    await b.end("c.png", { error: "too large (max 10 MB)" });
    await b.end("b.png", { error: "HTTP 502" });
    await b.end("a.png", { error: "too large (max 10 MB)" });
    expect(s.note("a1")).toBe("Not uploaded — a.png, c.png: too large (max 10 MB); b.png: HTTP 502");
  });
  it("remove takes the file out, also while its upload runs: its end then does nothing", async () => {
    const b = browser(), s = b.open();
    s.add("a1", [png("a.png"), png("b.png")]);
    s.remove("a1", s.get("a1")[0]!.key);
    await b.end("a.png", { error: "HTTP 502" });
    await b.end("b.png", { path: "p/b.png" });
    expect(look(s)).toEqual([["b.png", "ok", "p/b.png"]]);
    expect(s.note("a1")).toBeNull();
    s.remove("a1", s.get("a1")[0]!.key);
    s.remove("a1", "no-such-key");
    expect(s.get("a1")).toEqual([]);
    expect(b.saved("a1")).toBeNull();
    expect(b.revoked.sort()).toEqual(b.urls.sort());
  });
  it("the user is at another agent when the upload ends: the file is at its own agent", async () => {
    const b = browser(), s = b.open();
    s.load("a1");
    s.add("a1", [png()]);
    s.load("a2");
    await b.end("shot.png", { path: "p/1.png" });
    expect(s.get("a2")).toEqual([]);
    expect(look(s)).toEqual([["shot.png", "ok", "p/1.png"]]);
    s.load("a1"); // back at the agent: the same row, and no read
    expect(look(s)).toEqual([["shot.png", "ok", "p/1.png"]]);
    expect(b.reads).toEqual([]);
  });
  it("take (the send) gives the paths, empties the row and the storage, and releases each object URL", async () => {
    const b = browser(), s = b.open();
    s.add("a1", [png(), file("n.txt", "text/plain")]);
    await b.end("shot.png", { path: "p/1.png" });
    await b.end("n.txt", { path: "p/2.txt" });
    expect(b.saved("a1")).toEqual([{ path: "p/1.png", name: "shot.png" }, { path: "p/2.txt", name: "n.txt" }]);
    expect(s.take("a1")).toEqual(["p/1.png", "p/2.txt"]);
    expect(s.get("a1")).toEqual([]);
    expect(b.m.size).toBe(0);
    expect(b.revoked).toEqual(b.urls);
    expect(s.take("a1")).toEqual([]);
  });
  it("forget (the agent is gone) drops the row and what the browser kept, also of an agent that was not open", async () => {
    const b = browser(), s = b.open();
    s.add("a1", [png("a.png"), png("b.png")]);
    await b.end("a.png", { path: "p/1.png" });
    const other = b.open();
    other.forget("a1");
    expect(b.m.size).toBe(0);
    s.forget("a1");
    await b.end("b.png", { path: "p/2.png" });
    expect(s.get("a1")).toEqual([]);
    expect(b.m.size).toBe(0);
    expect(b.revoked.sort()).toEqual(b.urls.sort());
  });
  it("a blocked storage does not throw: the row works for this page", async () => {
    const b = browser();
    const s = b.open({ storage: () => ({ getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); }, removeItem: () => { throw new Error("no"); } }) });
    s.load("a1");
    s.add("a1", [png()]);
    await b.end("shot.png", { path: "p/1.png" });
    expect(s.take("a1")).toEqual(["p/1.png"]);
  });
});

describe("after a reload", () => {
  afterEach(() => vi.useRealTimers());
  const picture = () => new Response(new Blob([new Uint8Array(3)], { type: "image/png" }), { status: 200, headers: { "content-type": "image/png" } });
  const PIC = ".choibot/uploads/screenshot-1-0.png", PDF = "/home/uploads/a1/file-1-1.pdf";
  async function reloaded(answer: (src: string) => Promise<Response>) {
    const b = browser(), first = b.open();
    first.add("a1", [png(), file("Plan.pdf", "application/pdf"), png("late.png")]);
    await b.end("shot.png", { path: PIC });
    await b.end("Plan.pdf", { path: PDF });
    b.answer(answer); // late.png was not up yet: it is not in the browser's storage
    const s = b.open();
    return { b, s };
  }
  it("the ready files come back in their order; a picture is read through the route of its agent, one time", async () => {
    const { b, s } = await reloaded(async () => picture());
    expect(s.get("a1")).toEqual([]);
    s.load("a1");
    s.load("a1");
    // The send waits until it is known if the picture is still there.
    expect(look(s)).toEqual([["shot.png", "up", PIC], ["Plan.pdf", "ok", PDF]]);
    expect(b.reads).toEqual(["/api/agents/a1/upload/screenshot-1-0.png"]);
    expect(boxReady("text", s.get("a1"))).toBe(false);
    await flush(); await new Promise((r) => setTimeout(r, 5));
    expect(s.get("a1")[0]).toMatchObject({ state: "ok", picture: true, url: "blob:2" });
    expect(s.get("a1")[0]!.loading).toBeUndefined();
    expect(s.paths("a1")).toEqual([PIC, PDF]);
    s.take("a1");
    expect(b.revoked).toContain("blob:2");
  });
  it("404: the picture is gone. Its path is not in the message, and the text and the other files go", async () => {
    const { s } = await reloaded(async () => new Response(null, { status: 404 }));
    s.load("a1");
    await flush();
    expect(look(s)[0]).toEqual(["shot.png", "gone", PIC]);
    expect(s.paths("a1")).toEqual([PDF]);
    expect(boxReady("text", s.get("a1"))).toBe(true);
    s.remove("a1", s.get("a1")[1]!.key);
    expect(boxReady("", s.get("a1"))).toBe(false); // only a gone picture and no text
    expect(boxReady("text", s.get("a1"))).toBe(true);
    s.take("a1");
    expect(s.get("a1")).toEqual([]);
  });
  it("another failure: the file stays in the message, with its name and no picture", async () => {
    for (const answer of [async () => { throw new Error("offline"); }, async () => new Response(null, { status: 502 }), async () => new Response("<html>", { headers: { "content-type": "text/html" } })]) {
      const { s } = await reloaded(answer);
      s.load("a1");
      await flush(); await new Promise((r) => setTimeout(r, 5));
      expect(s.get("a1")[0]).toMatchObject({ name: "shot.png", state: "ok", path: PIC });
      expect([s.get("a1")[0]!.url, s.get("a1")[0]!.loading]).toEqual([undefined, undefined]);
      expect(s.paths("a1")).toEqual([PIC, PDF]);
    }
  });
  it("a server that does not answer holds the send for a short time only", async () => {
    const { s } = await reloaded(() => new Promise(() => {}));
    vi.useFakeTimers();
    s.load("a1");
    vi.advanceTimersByTime(CHECK_MS - 1);
    expect(boxReady("text", s.get("a1"))).toBe(false);
    vi.advanceTimersByTime(1);
    expect(boxReady("text", s.get("a1"))).toBe(true);
    expect(s.paths("a1")).toEqual([PIC, PDF]);
  });
  it("a picture that was removed while it was read makes no object URL", async () => {
    let end = (_: Response) => {};
    const { b, s } = await reloaded(() => new Promise((r) => { end = r; }));
    s.load("a1");
    s.remove("a1", s.get("a1")[0]!.key);
    end(picture());
    await flush(); await new Promise((r) => setTimeout(r, 5));
    expect(b.urls).toHaveLength(2);
    expect(look(s)).toEqual([["Plan.pdf", "ok", PDF]]);
  });
  it("a strange value in the storage is no file", () => {
    const b = browser();
    for (const v of ["{", "null", "{}", "[1,null,{\"path\":3,\"name\":\"x\"},{\"path\":\"p\"},{\"path\":\"\",\"name\":\"x\"}]"]) {
      b.m.set(FILES_PREFIX + "a1", v);
      const s = b.open();
      s.load("a1");
      expect(s.get("a1"), v).toEqual([]);
    }
  });
});

describe("the text that goes to the agent (sendText)", () => {
  it("is the text that an upload at the end of the text gave: the paths after it, a space between", () => {
    expect(sendText("see this", ["a.png", "b.pdf"])).toBe("see this a.png b.pdf ");
    expect(sendText("see this\n", ["a.png"])).toBe("see this\na.png ");
    expect(sendText("", ["a.png"])).toBe("a.png ");
    for (const t of ["x", "x ", "x\n", ""]) expect(sendText(t, ["p/1.png", "p/2.png"])).toBe(insertPaths(t, t.length, t.length, ["p/1.png", "p/2.png"]).text);
  });
  it("no file: the text as it is", () => {
    expect(sendText(" a text ", [])).toBe(" a text ");
  });
});

describe("what can go (boxReady)", () => {
  it("a text, or a file that is up", () => {
    expect(boxReady("", [])).toBe(false);
    expect(boxReady(" \n", [])).toBe(false);
    expect(boxReady("x", [])).toBe(true);
  });
});
