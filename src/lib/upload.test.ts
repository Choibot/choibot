import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_EXTS, IMAGE_TYPES, MAX_FILE_BYTES, MAX_UPLOAD_BYTES, TYPE_REFUSED, UPLOAD_ACCEPT, VIDEO_EXTS, fileExt, guardFileDrops, hasFiles, insertPaths, pastedFile, reasonLine, uploadFile, uploadPath, uploadProblem, uploadSrc } from "./upload";
import * as server from "../../server/agents/upload";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const file = (name: string, type: string, size = 3) => new File([new Uint8Array(size)], name, { type });

describe("upload limits", () => {
  it("mirror the server's", () => {
    expect(MAX_UPLOAD_BYTES).toBe(server.MAX_UPLOAD_BYTES);
    expect(MAX_FILE_BYTES).toBe(server.MAX_FILE_BYTES);
    expect(IMAGE_TYPES).toEqual(Object.keys(server.EXT_BY_TYPE));
    expect(FILE_EXTS).toEqual([...server.FILE_EXTS]);
    expect(VIDEO_EXTS).toEqual([...server.VIDEO_EXTS]);
  });

  it("the picker offers pictures, PDFs and videos, and no page or drawing", () => {
    const accept = UPLOAD_ACCEPT.split(",");
    for (const a of ["image/*", ".pdf", "video/mp4", "video/quicktime", "video/webm", ".mp4", ".mov", ".webm"]) expect(accept).toContain(a);
    expect(UPLOAD_ACCEPT).not.toMatch(/html|svg/);
  });
});

describe("uploadProblem", () => {
  const f = (name: string, type: string, size = 3) => ({ name, type, size });
  it("takes a picture up to 10 MB, and a PDF or a video up to 25 MB", () => {
    expect(uploadProblem(f("a.png", "image/png", MAX_UPLOAD_BYTES))).toBeNull();
    expect(uploadProblem(f("a.png", "image/png", MAX_UPLOAD_BYTES + 1))).toBe("too large (max 10 MB)");
    expect(uploadProblem(f("a.pdf", "application/pdf", MAX_FILE_BYTES))).toBeNull();
    expect(uploadProblem(f("clip.MOV", "video/quicktime", MAX_FILE_BYTES))).toBeNull();
    expect(uploadProblem(f("clip.webm", "video/webm", MAX_FILE_BYTES + 1))).toBe("too large (max 25 MB)");
  });
  it("refuses a type that is not in the list, with the list", () => {
    for (const [name, type] of [["a.html", "text/html"], ["a.svg", "image/svg+xml"], ["a.heic", "image/heic"], ["a.mkv", "video/x-matroska"], ["a", ""]]) {
      expect(uploadProblem(f(name!, type!)), name).toBe(TYPE_REFUSED);
    }
  });
  it("names each reason one time, after the files that have it", () => {
    expect(reasonLine([{ name: "a.zip", why: TYPE_REFUSED }, { name: "b.png", why: "too large (max 10 MB)" }, { name: "c.exe", why: TYPE_REFUSED }]))
      .toBe(`a.zip, c.exe: ${TYPE_REFUSED}; b.png: too large (max 10 MB)`);
    expect(TYPE_REFUSED).toContain("PDF");
    expect(TYPE_REFUSED).toContain("MP4, MOV or WebM");
  });
  it("finds the extension by the name, else by the type", () => {
    expect(fileExt(f("Report v2.PDF", ""))).toBe("pdf");
    expect(fileExt(f("blob", "video/mp4"))).toBe("mp4");
    expect(fileExt(f("", "video/quicktime"))).toBe("mov");
    expect(fileExt(f("x.exe", "video/mp4"))).toBe("mp4");
    expect(fileExt(f("x.exe", ""))).toBe("exe");
  });
});

describe("uploadFile", () => {
  const fetchMock = vi.fn();
  afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset(); });
  const call = () => fetchMock.mock.calls[0] as [string, RequestInit];
  const type = () => new Headers(call()[1].headers).get("content-type");

  it("sends a known image as its own type and returns the path", async () => {
    vi.stubGlobal("fetch", fetchMock.mockResolvedValue(json(200, { path: ".choibot/uploads/screenshot-1-0.png" })));
    expect(await uploadFile(uploadPath("a/1"), file("shot.png", "image/png"))).toEqual({ path: ".choibot/uploads/screenshot-1-0.png" });
    expect(call()[0]).toBe("/api/agents/a%2F1/upload");
    expect(type()).toBe("image/png");
  });

  it("sends another file as bytes with the extension of its name", async () => {
    vi.stubGlobal("fetch", fetchMock.mockResolvedValue(json(200, { path: ".choibot/uploads/file-1-0.pdf" })));
    await uploadFile("/api/agents/a/upload", file("Report v2.PDF", "application/pdf"));
    expect(call()[0]).toBe("/api/agents/a/upload?ext=pdf");
    expect(type()).toBe("application/octet-stream");
  });

  it("sends a video the same way", async () => {
    vi.stubGlobal("fetch", fetchMock.mockResolvedValue(json(200, { path: ".choibot/uploads/file-1-0.mov" })));
    expect(await uploadFile("/u", file("IMG_0001.MOV", "video/quicktime"))).toEqual({ path: ".choibot/uploads/file-1-0.mov" });
    expect(call()[0]).toBe("/u?ext=mov");
    expect(type()).toBe("application/octet-stream");
  });

  it("sends at most two files at one time", async () => {
    const ends: (() => void)[] = [];
    vi.stubGlobal("fetch", fetchMock.mockImplementation(() => new Promise((go) => { ends.push(() => go(json(200, { path: "p" }))); })));
    const all = Promise.all([1, 2, 3].map((i) => uploadFile("/u", file(`${i}.pdf`, "application/pdf"))));
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    ends.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const end of ends.splice(0)) end();
    expect(await all).toEqual([{ path: "p" }, { path: "p" }, { path: "p" }]);
  });

  it("returns the server's reason for a refused file", async () => {
    vi.stubGlobal("fetch", fetchMock.mockResolvedValue(json(415, { error: "file type not allowed (allowed: png)" })));
    expect(await uploadFile("/u", file("a.txt", "text/plain"))).toEqual({ error: "file type not allowed (allowed: png)" });
    fetchMock.mockResolvedValue(json(413, { error: "Payload Too Large", message: "Request body is too large" }));
    expect(await uploadFile("/u", file("a.png", "image/png"))).toEqual({ error: "Request body is too large" });
    fetchMock.mockResolvedValue(new Response("oops", { status: 502 }));
    expect(await uploadFile("/u", file("a.png", "image/png"))).toEqual({ error: "HTTP 502" });
    fetchMock.mockRejectedValue(new Error("Failed to fetch"));
    expect(await uploadFile("/u", file("a.png", "image/png"))).toEqual({ error: "Failed to fetch" });
  });

  it("refuses a file over the cap with no request", async () => {
    vi.stubGlobal("fetch", fetchMock);
    expect(await uploadFile("/u", file("big.png", "image/png", MAX_UPLOAD_BYTES + 1))).toEqual({ error: "too large (max 10 MB)" });
    expect(await uploadFile("/u", file("page.html", "text/html"))).toEqual({ error: TYPE_REFUSED });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("uploadSrc", () => {
  it("is the address of one picture that went to an agent, with both parts encoded", () => {
    expect(uploadSrc("agent-1", "screenshot-1-0.png")).toBe("/api/agents/agent-1/upload/screenshot-1-0.png");
    expect(uploadSrc("a/1", "../x y.png")).toBe("/api/agents/a%2F1/upload/..%2Fx%20y.png");
  });
});

describe("insertPaths", () => {
  it("puts the paths at the cursor with a space between and after", () => {
    expect(insertPaths("", 0, 0, ["a.png", "b.pdf"])).toEqual({ text: "a.png b.pdf ", cursor: 12 });
    expect(insertPaths("see ", 4, 4, ["a.png"])).toEqual({ text: "see a.png ", cursor: 10 });
  });
  it("adds a space when the path would touch a word, and replaces the selection", () => {
    expect(insertPaths("look at", 7, 7, ["a.png"])).toEqual({ text: "look at a.png ", cursor: 14 });
    expect(insertPaths("fix THIS now", 4, 8, ["a.png"])).toEqual({ text: "fix a.png now", cursor: 9 });
  });
  it("changes nothing with no path", () => {
    expect(insertPaths("abc", 1, 2, [])).toEqual({ text: "abc", cursor: 2 });
  });
});

describe("guardFileDrops", () => {
  const listen = () => {
    const handlers = new Map<string, (e: DragEvent) => void>();
    const off = guardFileDrops({
      addEventListener: (name: string, fn: unknown) => { handlers.set(name, fn as (e: DragEvent) => void); },
      removeEventListener: (name: string) => { handlers.delete(name); },
    } as unknown as Window);
    return { handlers, off };
  };
  const event = (types: string[], defaultPrevented = false) => {
    const e = { defaultPrevented, dataTransfer: { types, dropEffect: "copy" }, preventDefault: vi.fn() };
    return e as unknown as DragEvent & { preventDefault: ReturnType<typeof vi.fn> };
  };

  it("stops a file drop that nothing took, and leaves text and taken drops alone", () => {
    const { handlers, off } = listen();
    const stray = event(["Files"]);
    handlers.get("drop")!(stray);
    expect(stray.preventDefault).toHaveBeenCalled();
    expect(stray.dataTransfer!.dropEffect).toBe("none");
    const text = event(["text/plain"]);
    handlers.get("dragover")!(text);
    expect(text.preventDefault).not.toHaveBeenCalled();
    const taken = event(["Files"], true);
    handlers.get("dragover")!(taken);
    expect(taken.dataTransfer!.dropEffect).toBe("copy");
    off();
    expect(handlers.size).toBe(0);
  });

  it("hasFiles reads the drag types", () => {
    expect(hasFiles({ types: ["Files"] } as unknown as DataTransfer)).toBe(true);
    expect(hasFiles({ types: ["text/uri-list"] } as unknown as DataTransfer)).toBe(false);
    expect(hasFiles(null)).toBe(false);
  });
});

describe("pastedFile", () => {
  const item = (kind: string, f: File | null) => ({ kind, getAsFile: () => f });
  it("takes the file of a paste, a PDF or a video as well as a picture", () => {
    const pdf = new File(["%PDF"], "brief.pdf", { type: "application/pdf" });
    const mov = new File(["x"], "clip.mov", { type: "video/quicktime" });
    expect(pastedFile([item("string", null), item("file", pdf)])).toBe(pdf);
    expect(pastedFile([item("file", mov)])).toBe(mov);
  });
  it("a paste of text has no file", () => {
    expect(pastedFile([item("string", null)])).toBeNull();
    expect(pastedFile([item("file", null)])).toBeNull();
    expect(pastedFile(null)).toBeNull();
  });
});
