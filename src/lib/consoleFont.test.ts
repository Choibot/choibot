// src/lib/consoleFont.test.ts — the console's own letters for a frame: the @font-face rule of each
// face with a data: address, one read for each face in a session, and "" when a face cannot be read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../app/fonts", () => ({
  geistSans: { style: { fontFamily: "'sansX', 'sansX Fallback'" }, variable: "" },
  geistMono: { style: { fontFamily: "'monoX', 'monoX Fallback'" }, variable: "" },
}));
const net = vi.hoisted(() => ({ chiefFetch: vi.fn() }));
vi.mock("./chief", () => net);

class Face {
  constructor(private family: string, private src: string) {}
  style = { getPropertyValue: (p: string): string => (p === "font-family" ? this.family : this.src) };
}
class Reader {
  result = ""; error = null; onload = () => {}; onerror = () => {};
  readAsDataURL(b: { data: string }) { this.result = b.data; this.onload(); }
}
const sheets = (...rules: unknown[]) => [
  // A sheet of another origin: its rules cannot be read.
  { get cssRules(): unknown { throw new Error("SecurityError"); } },
  { cssRules: rules },
];
const answer = (data: string, ok = true) => ({ ok, blob: async () => ({ data }) });
const face = (name: string, data: string) =>
  `@font-face{font-family:"${name}";src:url(${data}) format("woff2");font-weight:100 900;font-display:block}`;

// A fresh module for each test: the kept faces belong to one page load.
const fresh = async () => { vi.resetModules(); return (await import("./consoleFont")).consoleFontFace; };

beforeEach(() => {
  vi.stubGlobal("CSSFontFaceRule", Face);
  vi.stubGlobal("FileReader", Reader);
  vi.stubGlobal("document", { styleSheets: sheets(
    {}, new Face("other", "url(/other.woff2)"),
    new Face('"sansX"', 'url("/_next/sans.woff2") format("woff2")'), new Face("monoX", "url(/_next/mono.woff2)"),
  ) });
  net.chiefFetch.mockImplementation(async (url: string) => answer(url.includes("sans") ? "data:font/woff2;base64,U0FOUw==" : "data:font/woff2;base64,TU9OTw=="));
});
afterEach(() => { vi.unstubAllGlobals(); net.chiefFetch.mockReset(); });

describe("consoleFontFace", () => {
  it("gives the face under the console's name, read from the console's own style sheets", async () => {
    const consoleFontFace = await fresh();
    expect(await consoleFontFace("Console Sans")).toBe(face("Console Sans", "data:font/woff2;base64,U0FOUw=="));
    expect(await consoleFontFace("Console Mono")).toBe(face("Console Mono", "data:font/woff2;base64,TU9OTw=="));
    expect(net.chiefFetch.mock.calls.map(([u]) => u)).toEqual(["/_next/sans.woff2", "/_next/mono.woff2"]);
  });

  it("one read for each face, also for two calls at the same time; the other face is not read", async () => {
    const consoleFontFace = await fresh();
    const [a, b] = await Promise.all([consoleFontFace("Console Sans"), consoleFontFace("Console Sans")]);
    expect(await consoleFontFace("Console Sans")).toBe(a);
    expect(b).toBe(a);
    expect(net.chiefFetch).toHaveBeenCalledTimes(1);
  });

  it('"" when the face cannot be read; the other face is still there', async () => {
    net.chiefFetch.mockImplementation(async (url: string) => {
      if (url.includes("sans")) throw new Error("offline");
      return answer("data:font/woff2;base64,TU9OTw==");
    });
    const consoleFontFace = await fresh();
    expect(await consoleFontFace("Console Sans")).toBe("");
    expect(await consoleFontFace("Console Mono")).toBe(face("Console Mono", "data:font/woff2;base64,TU9OTw=="));
  });

  it('"" for a bad answer, for data that is not plain base64, for an address of another server and with no document', async () => {
    net.chiefFetch.mockResolvedValueOnce(answer("data:font/woff2;base64,AA==", false));
    expect(await (await fresh())("Console Sans")).toBe("");
    net.chiefFetch.mockResolvedValueOnce(answer("data:font/woff2;base64,AA==)}</style><script>"));
    expect(await (await fresh())("Console Sans")).toBe("");
    net.chiefFetch.mockClear();
    vi.stubGlobal("document", { styleSheets: sheets(new Face("sansX", "url(//far.example/a.woff2)")) });
    expect(await (await fresh())("Console Sans")).toBe("");
    vi.stubGlobal("document", undefined);
    expect(await (await fresh())("Console Sans")).toBe("");
    expect(net.chiefFetch).not.toHaveBeenCalled();
  });
});
