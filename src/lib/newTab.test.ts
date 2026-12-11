import { describe, expect, it, vi } from "vitest";
import { startNewTab } from "./newTab";

const KEY = "a".repeat(64);
const ORIGIN = "https://console.example";

// A made-up tab: an empty page with a body, and the link the console puts in it.
const fakeTab = () => {
  const links: { href: string; rel: string; click: ReturnType<typeof vi.fn> }[] = [];
  const tab = {
    opener: {} as unknown,
    closed: false,
    close: vi.fn(() => { tab.closed = true; }),
    document: {
      body: { appendChild: vi.fn() },
      documentElement: { appendChild: vi.fn() },
      createElement: vi.fn(() => {
        const a = { href: "", rel: "", click: vi.fn() };
        links.push(a);
        return a;
      }),
    },
  };
  return { tab, links };
};
const win = (tab: unknown) => ({ open: vi.fn(() => tab), location: { href: `${ORIGIN}/?view=queue&item=q1`, origin: ORIGIN } });

describe("startNewTab", () => {
  it("opens an empty tab in the press and cuts its opener at once", () => {
    const { tab } = fakeTab();
    const w = win(tab);
    expect(startNewTab(w as never)).not.toBeNull();
    expect(w.open).toHaveBeenCalledWith("about:blank", "_blank");
    expect(tab.opener).toBeNull();
  });

  it("sends the tab to the console's own address with a noreferrer link, then lets go", () => {
    const { tab, links } = fakeTab();
    const t = startNewTab(win(tab) as never)!;
    expect(t.go(`/page-tab/${KEY}`)).toBe(true);
    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe(`${ORIGIN}/page-tab/${KEY}`);
    expect(links[0]!.rel.split(" ")).toEqual(expect.arrayContaining(["noreferrer", "noopener"]));
    expect(links[0]!.click).toHaveBeenCalledOnce();
    expect(tab.close).not.toHaveBeenCalled();
    // The console holds no handle: a second go and a close do nothing.
    expect(t.go(`/page-tab/${KEY}`)).toBe(false);
    t.close();
    expect(tab.close).not.toHaveBeenCalled();
    expect(links).toHaveLength(1);
  });

  it("a blocked tab is null, also when the browser throws", () => {
    expect(startNewTab(win(null) as never)).toBeNull();
    expect(startNewTab({ open: () => { throw new Error("blocked"); }, location: { href: ORIGIN, origin: ORIGIN } } as never)).toBeNull();
  });

  it("an address of another place: no link, and the empty tab closes", () => {
    // A tab or a line end after the first "/": a URL parser drops it, and the address is "//example.com".
    for (const url of ["//example.com/x", "/\\example.com", "/\t/example.com", "/\n/example.com", "/\r/example.com", "/\t\\example.com",
      "https://example.com/", "javascript:alert(1)", "data:text/html,x", "page-tab/x", ""]) {
      const { tab, links } = fakeTab();
      const t = startNewTab(win(tab) as never)!;
      expect(t.go(url), url).toBe(false);
      expect(links, url).toHaveLength(0);
      expect(tab.close, url).toHaveBeenCalledOnce();
    }
  });

  it("no key from the console: close shuts the empty tab", () => {
    const { tab } = fakeTab();
    startNewTab(win(tab) as never)!.close();
    expect(tab.close).toHaveBeenCalledOnce();
  });

  it("a tab the person closed before the key came: no link", () => {
    const { tab, links } = fakeTab();
    const t = startNewTab(win(tab) as never)!;
    tab.closed = true;
    expect(t.go(`/page-tab/${KEY}`)).toBe(false);
    expect(links).toHaveLength(0);
  });
});
