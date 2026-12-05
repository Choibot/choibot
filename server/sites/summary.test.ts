import { describe, expect, it } from "vitest";
import type { SiteWarning } from "../chief/queue/types.js";
import { siteAskLine, siteChecksLine, siteCountText, siteFilesLine, siteHeadline, siteSharedReplaceLine, siteSizeText, siteTopLinksLine } from "./summary.js";

const w = (file: string, kind: SiteWarning["kind"]): SiteWarning => ({ file, kind });

describe("the words of a site's facts", () => {
  it("sizes", () => {
    expect(siteSizeText(900)).toBe("900 B");
    expect(siteSizeText(340 * 1024 + 100)).toBe("340 KB");
    expect(siteSizeText(Math.round(1.24 * 1024 * 1024))).toBe("1.2 MB");
  });
  it("the files line of the card", () => {
    expect(siteFilesLine({ files: 12, bytes: 340 * 1024, names: ["index.html", "style.css", "app.js"], pictures: 9, fonts: 0 }))
      .toBe("12 files · 340 KB · index.html, style.css, app.js, 9 pictures");
    expect(siteFilesLine({ files: 1, bytes: 10, names: ["index.html"], pictures: 0, fonts: 0 })).toBe("1 file · 10 B · index.html");
    expect(siteFilesLine({ files: 8, bytes: 2048, names: ["index.html", "a.html", "b.html"], pictures: 1, fonts: 2 }))
      .toBe("8 files · 2 KB · index.html, a.html, b.html, 1 picture, 2 fonts, 2 more files");
    expect(siteCountText({ files: 12, bytes: 340 * 1024 })).toBe("12 files · 340 KB");
  });
  it("the checks line names the file and the kind", () => {
    expect(siteChecksLine({ warnings: [], checks: 0, topLinks: 0 })).toBeNull();
    expect(siteChecksLine({ warnings: [w("about.html", "email")], checks: 1, topLinks: 0 }))
      .toBe("1 thing to check before you share: an e-mail address in about.html");
    expect(siteChecksLine({ warnings: [w("index.html", "top-links"), w("app.js", "key"), w("c.json", "password"), w("about.html", "email"), w("x.txt", "email")], checks: 7, topLinks: 1 }))
      .toBe("7 things to check before you share: a key in app.js; a password in c.json; an e-mail address in about.html; and 4 more");
  });
  // A new version of a shared site (Sharing.replace): one line in place of the checks line.
  it("the line of a new version of a shared site: the link opens it, or Replace stops the sharing", () => {
    expect(siteSharedReplaceLine({ warnings: [], checks: 0, topLinks: 0 })).toBe("This site is shared: the link will open the new version.");
    expect(siteSharedReplaceLine({ warnings: [w("about.html", "email")], checks: 1, topLinks: 0 }))
      .toBe("This site is shared: Replace stops the sharing. 1 thing to check: an e-mail address in about.html");
    expect(siteSharedReplaceLine({ warnings: [w("index.html", "top-links")], checks: 0, topLinks: 1 })).toBe("This site is shared: Replace stops the sharing.");
  });
  it("the line of links from the top", () => {
    expect(siteTopLinksLine({ warnings: [w("about.html", "email")], checks: 1, topLinks: 0 })).toBeNull();
    expect(siteTopLinksLine({ warnings: [w("index.html", "top-links")], checks: 0, topLinks: 1 }))
      .toBe("This site uses links from the top (/…) in index.html. Build it with relative links.");
    const many = ["a.html", "b.html", "c.css", "d.css", "e.css"].map((f) => w(f, "top-links"));
    expect(siteTopLinksLine({ warnings: many, checks: 0, topLinks: 6 }))
      .toBe("This site uses links from the top (/…) in a.html, b.html, c.css and 3 more files. Build it with relative links.");
  });
  it("the head line and the ask line", () => {
    expect(siteHeadline("Shop front", {})).toBe(`Site from agent "Shop front"`);
    expect(siteHeadline("Shop front", { replaces: "s12345678", replacesTitle: "Landing page" })).toBe(`New version of site "Landing page"`);
    expect(siteAskLine("Landing page", "The new landing page, ready to look at.")).toBe("Landing page: the new landing page, ready to look at.");
    expect(siteAskLine("Landing page", "API docs as a site.")).toBe("Landing page: API docs as a site.");
    expect(siteAskLine("Landing page", "")).toBe("Landing page");
  });
});
