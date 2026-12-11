import { afterEach, describe, expect, it, vi } from "vitest";
import { ANSWER_ACCEPT, ANSWER_EXTS, ANSWER_IMAGES_MAX, ANSWER_TYPE_REFUSED, answerProblem, makeAnswerImages, ticketAt, ticketDrop, uploadAnswerImage, watchDragEnd } from "./answerImages";
import { MAX_FILE_BYTES, MAX_UPLOAD_BYTES } from "./upload";
import * as server from "../../server/chief/queue/answerImages";

const file = (name: string, type: string, size = 10): File => new File([new Uint8Array(size)], name, { type });
const flush = () => new Promise((r) => setTimeout(r, 0));

function store(answer: (id: string, f: File) => { name: string } | { error: string } | Promise<{ name: string } | { error: string }>) {
  const urls: string[] = [], revoked: string[] = [], ups: string[] = [];
  let n = 0;
  const s = makeAnswerImages({
    upload: async (id, f) => { ups.push(`${id}:${f.name}`); return answer(id, f); },
    createObjectURL: () => { const u = `blob:${n++}`; urls.push(u); return u; },
    revokeObjectURL: (u) => { revoked.push(u); },
  });
  return { s, urls, revoked, ups };
}

describe("the images of a reply (makeAnswerImages)", () => {
  it("adds pictures, PDFs and videos, at most four for one ticket, and says why a file was left out", async () => {
    const { s, ups, urls } = store((_id, f) => ({ name: `d-${f.name.padEnd(16, "0").slice(0, 16)}.png` }));
    expect(s.add("q1", [file("a", "image/png"), file("b.pdf", "application/pdf"), file("page.html", "text/html")])).toBe(`page.html: ${ANSWER_TYPE_REFUSED}`);
    expect(s.add("q1", [file("c.mov", "video/quicktime"), file("d", "image/webp"), file("e", "image/png")])).toBe(`At most ${ANSWER_IMAGES_MAX} files in one answer.`);
    expect(s.add("q1", [file("f", "image/heic")])).toBe(`f: ${ANSWER_TYPE_REFUSED}`);
    // Files with the same reason share one line; the count limit comes after.
    expect(s.add("q1", [file("g.zip", "application/zip"), file("h.exe", ""), file("i.png", "image/png", MAX_UPLOAD_BYTES + 1)]))
      .toBe(`g.zip, h.exe: ${ANSWER_TYPE_REFUSED}; i.png: too large (max 10 MB)`);
    expect(s.get("q1").map((a) => a.label)).toEqual(["a", "b.pdf", "c.mov", "d"]);
    // A picture has the browser's copy for its preview; a PDF or a video has its name only.
    expect(s.get("q1").map((a) => a.picture)).toEqual([true, false, false, true]);
    expect(s.get("q1").map((a) => a.url)).toEqual(["blob:0", undefined, undefined, "blob:1"]);
    expect(urls).toHaveLength(2);
    expect(ups).toEqual(["q1:a", "q1:b.pdf", "q1:c.mov", "q1:d"]);
    expect(s.get("q2")).toEqual([]);
    expect(s.blocked("q1")).toBe(true); // uploads still run
    await flush();
    expect(s.blocked("q1")).toBe(false);
    expect(s.names("q1")).toHaveLength(4);
  });
  it("says the limit of a file that is too large, and sends it not", () => {
    const { s, ups } = store(() => new Promise(() => {}));
    const big = (name: string, type: string, size: number) => ({ name, type, size }) as File;
    expect(s.add("q1", [big("shot.png", "image/png", MAX_UPLOAD_BYTES + 1), big("clip.mp4", "video/mp4", MAX_FILE_BYTES + 1)]))
      .toBe("shot.png: too large (max 10 MB); clip.mp4: too large (max 25 MB)");
    expect(s.add("q1", [big("clip.mp4", "video/mp4", MAX_FILE_BYTES)])).toBeNull();
    expect(ups).toEqual(["q1:clip.mp4"]);
  });
  it("a failed upload keeps the reply back until it is removed; remove and clear free the previews", async () => {
    const { s, urls, revoked } = store((_id, f) => (f.name === "bad" ? { error: "not a PNG, JPEG, GIF or WebP image" } : { name: "d-0123456789abcdef.png" }));
    s.add("q1", [file("good", "image/png"), file("bad", "image/png")]);
    await flush();
    expect(s.get("q1").map((a) => a.state)).toEqual(["ok", "err"]);
    expect(s.get("q1")[1]!.error).toBe("not a PNG, JPEG, GIF or WebP image");
    expect(s.blocked("q1")).toBe(true);
    s.remove("q1", s.get("q1")[1]!.key);
    expect(s.blocked("q1")).toBe(false);
    expect(s.names("q1")).toEqual(["d-0123456789abcdef.png"]);
    s.clear("q1");
    expect(s.get("q1")).toEqual([]);
    expect(revoked.sort()).toEqual(urls.sort());
  });
  it("the note: why the last add left a file out, per ticket; a clean add, a remove or a clear ends it", () => {
    const { s } = store(() => new Promise(() => {}));
    s.add("q1", [file("a.zip", "application/zip")]);
    expect(s.note("q1")).toBe(`a.zip: ${ANSWER_TYPE_REFUSED}`);
    expect(s.note("q2")).toBeNull();
    s.add("q1", [file("a", "image/png")]);
    expect(s.note("q1")).toBeNull();
    s.add("q1", [file("b", "image/png"), file("c", "image/png"), file("d", "image/png"), file("e", "image/png")]);
    expect(s.note("q1")).toBe(`At most ${ANSWER_IMAGES_MAX} files in one answer.`);
    s.remove("q1", s.get("q1")[0]!.key);
    s.add("q1", [file("x.zip", "application/zip"), file("y", "image/png"), file("z", "image/png")]);
    expect(s.note("q1")).toBe(`x.zip: ${ANSWER_TYPE_REFUSED}. At most ${ANSWER_IMAGES_MAX} files in one answer.`);
    s.remove("q1", s.get("q1")[0]!.key);
    expect(s.note("q1")).toBeNull();
    s.add("q1", [file("x.txt", "text/plain")]);
    s.clear("q1");
    expect(s.note("q1")).toBeNull();
    expect(s.get("q1")).toEqual([]);
  });
  it("an upload that ends after a remove changes nothing", async () => {
    let done!: (v: { name: string }) => void;
    const { s } = store(() => new Promise((r) => { done = r; }));
    s.add("q1", [file("a", "image/png")]);
    s.remove("q1", s.get("q1")[0]!.key);
    done({ name: "d-0123456789abcdef.png" });
    await flush();
    expect(s.get("q1")).toEqual([]);
  });
  it("the list keeps its identity until it changes (useSyncExternalStore)", () => {
    const { s } = store(() => new Promise(() => {}));
    let calls = 0;
    const off = s.subscribe(() => { calls++; });
    s.add("q1", [file("a", "image/png")]);
    expect(s.get("q1")).toBe(s.get("q1"));
    expect(calls).toBe(1);
    off();
  });
});

describe("uploadAnswerImage", () => {
  it("sends the bytes as application/octet-stream to the ticket's route and returns the draft name", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => { seen.push({ url, ...(init ? { init } : {}) }); return new Response(JSON.stringify({ name: "d-0123456789abcdef.png" }), { status: 200 }); }) as never;
    expect(await uploadAnswerImage("q1", file("a.png", "image/png"), { fetch })).toEqual({ name: "d-0123456789abcdef.png" });
    expect(seen[0]!.url).toBe("/api/queue/q1/answer-image");
    expect(seen[0]!.init?.method).toBe("POST");
    expect((seen[0]!.init?.headers as Record<string, string>)["content-type"]).toBe("application/octet-stream");
  });
  it("gives the server's reason, and says the size limit before the upload", async () => {
    const fetch = (async () => new Response(JSON.stringify({ error: "pair-required" }), { status: 403 })) as never;
    expect(await uploadAnswerImage("q1", file("a.png", "image/png"), { fetch })).toEqual({ error: "pair-required" });
    const never = (async () => { throw new Error("no call"); }) as never;
    expect(await uploadAnswerImage("q1", file("big.png", "image/png", MAX_UPLOAD_BYTES + 1), { fetch: never })).toEqual({ error: "too large (max 10 MB)" });
    expect(await uploadAnswerImage("q1", file("a.png", "image/png"), { fetch: never })).toEqual({ error: "no call" });
  });
  it("the limits and the types mirror the server's", () => {
    expect(ANSWER_TYPE_REFUSED).toBe(server.ANSWER_TYPE_REFUSED);
    expect(answerProblem({ name: "a.pdf", type: "application/pdf", size: MAX_FILE_BYTES })).toBeNull();
    expect(answerProblem({ name: "a.webm", type: "", size: 3 })).toBeNull();
    expect(answerProblem({ name: "a.txt", type: "text/plain", size: 3 })).toBe(ANSWER_TYPE_REFUSED);
    expect(ANSWER_EXTS).toEqual(["pdf", "mp4", "mov", "webm"]);
  });
  it("the file picker asks for the four picture types (an iPhone gives a JPEG for a HEIC photo), PDFs and videos", () => {
    expect(ANSWER_ACCEPT).toBe("image/png,image/jpeg,image/gif,image/webp,application/pdf,video/mp4,video/quicktime,video/webm,.pdf,.mp4,.mov,.webm");
  });
});

describe("a drop on the agent's pane (AgentPane's cover)", () => {
  const el = (attrs: Record<string, string> | null, parent: unknown = null) => ({
    dataset: attrs ?? {}, closest: (sel: string) => (sel === "[data-ticket-card]" ? (attrs && "ticketCard" in attrs ? el(attrs) : (parent as { closest?: (s: string) => unknown })?.closest?.(sel) ?? null) : null),
  });
  it("finds the ticket card under the point, through the cover, and whether it takes files", () => {
    const card = el({ ticketCard: "q1", answerImages: "" });
    const inner = el({}, card);
    const cover = el({});
    expect(ticketAt(1, 2, { elementsFromPoint: () => [cover, inner] as never })).toEqual({ id: "q1", takes: true });
    expect(ticketAt(1, 2, { elementsFromPoint: () => [cover, el({ ticketCard: "q2" })] as never })).toEqual({ id: "q2", takes: false });
    expect(ticketAt(1, 2, { elementsFromPoint: () => [cover] as never })).toBeNull();
  });
});

describe("a drop on an open ticket's pane (QueueView's Detail)", () => {
  const ev = (types: string[], files: File[] = []) => {
    const dt = { types, files, dropEffect: "move" } as unknown as DataTransfer;
    return { dataTransfer: dt, prevented: false, preventDefault() { this.prevented = true; } };
  };
  const pane = (takes: boolean) => {
    let n = 0;
    const added: File[][] = [];
    const d = ticketDrop({ takes, add: (f) => added.push(f), set: (f) => { n = f(n); } });
    return { d, added, count: () => n };
  };
  it("shows the drop state while files are over any part of it, and adds the dropped files", () => {
    const { d, added, count } = pane(true);
    d.onDragEnter(ev(["Files"]));
    d.onDragEnter(ev(["Files"])); // a child of the pane
    d.onDragLeave(ev(["Files"]));
    expect(count()).toBe(1);
    const over = ev(["Files"]);
    d.onDragOver(over);
    expect(over.prevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe("copy");
    const f = file("a.pdf", "application/pdf");
    const dropped = ev(["Files"], [f]);
    d.onDrop(dropped);
    expect(dropped.prevented).toBe(true);
    expect(added).toEqual([[f]]);
    expect(count()).toBe(0);
  });
  it("a ticket that takes no answer takes no drop, and the pointer says so", () => {
    const { d, added, count } = pane(false);
    d.onDragEnter(ev(["Files"]));
    expect(count()).toBe(1); // the pane says that it takes no files
    const over = ev(["Files"]);
    d.onDragOver(over);
    expect(over.dataTransfer.dropEffect).toBe("none");
    d.onDrop(ev(["Files"], [file("a.png", "image/png")]));
    expect(added).toEqual([]);
    expect(count()).toBe(0);
  });
  it("a drag of text is not a drop of files", () => {
    const { d, added, count } = pane(true);
    const text = ev(["text/plain"]);
    d.onDragEnter(text);
    d.onDragOver(text);
    d.onDrop(text);
    expect(text.prevented).toBe(false);
    expect(count()).toBe(0);
    expect(added).toEqual([]);
  });
});

describe("the end of a drag over an open ticket (watchDragEnd)", () => {
  // A page with the ticket's pane in it; `target` is where an event lands.
  function page() {
    const win = new EventTarget();
    const inside = { id: "in" }, outside = { id: "out" };
    const pane = { contains: (n: unknown) => n === inside } as unknown as Node;
    let resets = 0;
    const stop = watchDragEnd(() => pane, () => { resets++; }, win as unknown as Window);
    const fire = (type: string, target: object) => {
      const e = new Event(type);
      Object.defineProperty(e, "target", { value: target });
      win.dispatchEvent(e);
    };
    return { fire, stop, inside, outside, resets: () => resets };
  }
  it("a drag over another part of the page, a drop anywhere or the end of the drag ends the drop state", () => {
    const p = page();
    p.fire("dragover", p.inside);
    expect(p.resets()).toBe(0);
    p.fire("dragover", p.outside);
    p.fire("drop", p.inside);
    p.fire("dragend", p.outside);
    expect(p.resets()).toBe(3);
    p.stop();
  });
  it("stops listening when the drop state ends", () => {
    vi.useFakeTimers();
    const p = page();
    p.stop();
    p.fire("dragover", p.outside);
    p.fire("drop", p.inside);
    vi.advanceTimersByTime(5000);
    expect(p.resets()).toBe(0);
  });
  it("a drag that left the window (no dragover for a second) ends the drop state", () => {
    vi.useFakeTimers();
    const p = page();
    for (let t = 0; t < 6; t++) { vi.advanceTimersByTime(500); p.fire("dragover", p.inside); }
    expect(p.resets()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(p.resets()).toBe(1);
    p.stop();
  });
  afterEach(() => { vi.useRealTimers(); });
});
