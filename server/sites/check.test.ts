import { describe, expect, it } from "vitest";
import {
  SITE_MAX_BYTES, SITE_MAX_FILE_BYTES, SITE_MAX_FILES, checkSiteNames, fileTooLarge, scanSiteFile, siteContentType,
  siteSummary, siteTooLarge,
} from "./check.js";

const MB = 1024 * 1024;
const scan = (path: string, text: string) => scanSiteFile(path, Buffer.from(text));

describe("checkSiteNames: the list before any copy", () => {
  it("passes a usual site: index.html at the top, styles, scripts, pictures, fonts in folders", () => {
    expect(checkSiteNames(["index.html", "style.css", "app.js", "img/logo.png", "fonts/a.woff2", "about/index.html", "data.json",
      "robots.txt", "README.md", "favicon.ico", "doc.pdf", "site.webmanifest", "m.mjs", "a.htm", "b.jpeg", "c.jpg", "d.gif",
      "e.webp", "f.avif", "g.svg", "h.woff", "i.ttf", "j.otf", "Big_File-2.v1.css"])).toBeNull();
  });
  it("needs index.html at the top", () => {
    expect(checkSiteNames(["about.html", "pages/index.html"])).toBe("The site has no index.html at the top of its folder.");
    expect(checkSiteNames(["Index.html"])).toBe("The site has no index.html at the top of its folder.");
  });
  it("at most 200 files", () => {
    const list = ["index.html", ...Array.from({ length: SITE_MAX_FILES }, (_, i) => `p${i}.html`)];
    expect(checkSiteNames(list)).toBe("The site has 201 files. The limit is 200.");
    expect(checkSiteNames(list.slice(0, SITE_MAX_FILES))).toBeNull();
  });
  it("at most 8 folder levels", () => {
    expect(checkSiteNames(["index.html", "a/b/c/d/e/f/g/h/x.css"])).toBeNull();
    expect(checkSiteNames(["index.html", "a/b/c/d/e/f/g/h/i/x.css"])).toBe(`"a/b/c/d/e/f/g/h/i/x.css" is 9 folders deep. The limit is 8.`);
  });
  it("names of letters, digits, '.', '_', '-' only", () => {
    for (const bad of ["a b.css", "a$.css", "a:b.css", "a\\b.css", "a\nb.css", "img/a b/x.png", "a%20b.css"]) {
      expect(checkSiteNames(["index.html", bad]), bad).toBe(`${JSON.stringify(bad)}: a name may have only letters, digits, ".", "_" and "-".`);
    }
    expect(checkSiteNames(["index.html", "é.css"])).toBe(`"\\u00e9.css": a name may have only letters, digits, ".", "_" and "-".`);
  });
  it("no name that starts with a dot, no empty part, no absolute path", () => {
    for (const bad of [".env.txt", "img/.hidden.png", "../x.css", "a/../index.html", "./a.css", ".well-known/a.txt"]) {
      expect(checkSiteNames(["index.html", bad]), bad).toBe(`${JSON.stringify(bad)}: a name that starts with a dot is not part of a site.`);
    }
    for (const bad of ["/etc/passwd.txt", "a//b.css", "a/", ""]) {
      expect(checkSiteNames(["index.html", bad]), bad).toBe(`${JSON.stringify(bad)}: a name may have only letters, digits, ".", "_" and "-".`);
    }
  });
  it("a name of at most 255 bytes", () => {
    const long = `${"a".repeat(252)}.css`;
    expect(checkSiteNames(["index.html", long])).toBe(`"${"a".repeat(79)}…": a name is too long.`);
    expect(checkSiteNames(["index.html", `${"a".repeat(251)}.css`])).toBeNull();
  });
  it("each file once", () => {
    expect(checkSiteNames(["index.html", "a.css", "a.css"])).toBe(`"a.css" is in the list twice.`);
  });
  it("file types from the fixed list; source maps, archives, programs and videos say what they are", () => {
    const why: [string, string][] = [
      ["app.js.map", "source maps are not part of a site"], ["a.css.map", "source maps are not part of a site"],
      ["site.zip", "archives are not part of a site"], ["a.tar", "archives are not part of a site"], ["a.gz", "archives are not part of a site"],
      ["a.tgz", "archives are not part of a site"], ["a.7z", "archives are not part of a site"], ["a.rar", "archives are not part of a site"],
      ["run.exe", "programs are not part of a site"], ["run.sh", "programs are not part of a site"], ["a.dll", "programs are not part of a site"],
      ["a.so", "programs are not part of a site"], ["a.bin", "programs are not part of a site"], ["a.wasm", "programs are not part of a site"],
      ["a.php", "programs are not part of a site"], ["a.py", "programs are not part of a site"],
      ["clip.mp4", "videos are not part of a site"], ["clip.webm", "videos are not part of a site"], ["clip.mov", "videos are not part of a site"],
      ["a.docx", "this type of file is not part of a site"], ["Makefile", "this type of file is not part of a site"],
      ["a.mp3", "this type of file is not part of a site"], ["a.html.bak", "this type of file is not part of a site"],
    ];
    for (const [f, w] of why) expect(checkSiteNames(["index.html", f]), f).toBe(`${JSON.stringify(f)}: ${w}.`);
  });
  it("an ending in capitals counts as the same type", () => {
    expect(checkSiteNames(["index.html", "IMG_0001.JPG", "About.HTML"])).toBeNull();
  });
  it("refuses the first bad name, so the line names one file", () => {
    expect(checkSiteNames(["index.html", "a.zip", "b.exe"])).toBe(`"a.zip": archives are not part of a site.`);
  });
  it("a name with control text is quoted, so the line stays one line", () => {
    const r = checkSiteNames(["index.html", "a\u001b[31m.css"])!;
    expect(r).not.toContain("\u001b");
    expect(r.split("\n")).toHaveLength(1);
  });
});

describe("the size lines", () => {
  it("one file over 5 MB, the site over 25 MB", () => {
    expect(SITE_MAX_FILE_BYTES).toBe(5 * MB);
    expect(SITE_MAX_BYTES).toBe(25 * MB);
    expect(fileTooLarge("img/big.png")).toBe(`"img/big.png" is larger than 5 MB, the limit for one file.`);
    expect(siteTooLarge()).toBe("The site is larger than 25 MB, the limit for one site.");
  });
});

describe("siteContentType: the type of a file by its ending", () => {
  it("gives the type of each ending on the list, and null for any other", () => {
    expect(siteContentType("index.html")).toBe("text/html; charset=utf-8");
    expect(siteContentType("a/b.htm")).toBe("text/html; charset=utf-8");
    expect(siteContentType("s.css")).toBe("text/css; charset=utf-8");
    expect(siteContentType("a.js")).toBe("text/javascript; charset=utf-8");
    expect(siteContentType("a.mjs")).toBe("text/javascript; charset=utf-8");
    expect(siteContentType("a.json")).toBe("application/json");
    expect(siteContentType("a.txt")).toBe("text/plain; charset=utf-8");
    expect(siteContentType("a.md")).toBe("text/markdown; charset=utf-8");
    expect(siteContentType("a.svg")).toBe("image/svg+xml");
    expect(siteContentType("a.png")).toBe("image/png");
    expect(siteContentType("a.jpg")).toBe("image/jpeg");
    expect(siteContentType("a.jpeg")).toBe("image/jpeg");
    expect(siteContentType("a.ico")).toBe("image/x-icon");
    expect(siteContentType("a.woff2")).toBe("font/woff2");
    expect(siteContentType("a.pdf")).toBe("application/pdf");
    expect(siteContentType("site.webmanifest")).toBe("application/manifest+json");
    expect(siteContentType("IMG_1.JPG")).toBe("image/jpeg");
    for (const f of ["a.map", "a.zip", "a", "a.", "a.mp4", ".html", "img/.html"]) expect(siteContentType(f), f).toBeNull();
  });
});

describe("scanSiteFile: warnings, never a refusal", () => {
  it("a private key block", () => {
    expect(scan("a.txt", "x\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\n")).toEqual(["key"]);
    expect(scan("a.js", "const k = `-----BEGIN PRIVATE KEY-----`")).toEqual(["key"]);
    expect(scan("a.js", "-----BEGIN OPENSSH PRIVATE KEY-----")).toEqual(["key"]);
  });
  it("common token shapes", () => {
    const tokens = [
      "sk-proj-abcdefghijklmnopqrstuvwxyz012345", "sk-ant-api03-abcdefghijklmnopqrstuvwx", "sk_live_abcdefghijklmnop1234",
      "rk_test_abcdefghijklmnop1234", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "github_pat_11ABCDEFG0123456789_abcdefghij",
      "gho_abcdefghijklmnopqrstuvwxyz0123456789", "AKIAABCDEFGHIJKLMNOP", "xoxb-1234567890-abcdefghij", "glpat-abcdefghij0123456789",
      "AIzaSyA-abcdefghijklmnopqrstuvwxyz01234", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    ];
    for (const t of tokens) expect(scan("app.js", `const a = "${t}";`), t).toEqual(["key"]);
  });
  it("password assignments, quoted, in JSON, and password= in a text", () => {
    expect(scan("a.js", `const config = { password: "hunter22" };`)).toEqual(["password"]);
    expect(scan("a.json", `{"user": "x", "password": "hunter22"}`)).toEqual(["password"]);
    expect(scan("a.js", `let pwd = 'letmein1';`)).toEqual(["password"]);
    expect(scan("a.txt", "db password=hunter22\n")).toEqual(["password"]);
    expect(scan("a.html", `<a href="/x?password=hunter22">x</a>`)).toContain("password");
  });
  it("no password warning for a form field, an empty value or code that reads a field", () => {
    expect(scan("a.html", `<input type="password" name="password" placeholder="Password">`)).toEqual([]);
    expect(scan("a.js", `const s = { password: "" }; f({ password: p.value }); password = input.value;`)).toEqual([]);
    expect(scan("a.js", "if (password==confirm) ok();")).toEqual([]);
  });
  it("an e-mail address, but not the @2x of a picture name", () => {
    expect(scan("about.html", `<a href="mailto:anna@example.com">Mail</a>`)).toEqual(["email"]);
    expect(scan("a.txt", "Write to support.team+web@shop.mail.example today")).toEqual(["email"]);
    expect(scan("a.html", `<img src="img/logo@2x.png" srcset="img/logo@3x.webp 3x">`)).toEqual([]);
    expect(scan("a.css", "@media (max-width: 600px) { a { color: red } } @import url(b.css);")).toEqual([]);
  });
  it("links from the top in pages and styles, not '//' and not in scripts", () => {
    expect(scan("index.html", `<link rel="stylesheet" href="/style.css">`)).toEqual(["top-links"]);
    expect(scan("index.html", `<script src='/app.js'></script>`)).toEqual(["top-links"]);
    expect(scan("index.html", `<img src=/a.png>`)).toEqual(["top-links"]);
    expect(scan("index.html", `<a href="/">Home</a>`)).toEqual(["top-links"]);
    expect(scan("index.html", `<img srcset="/a.png 2x">`)).toEqual(["top-links"]);
    expect(scan("s.css", "body { background: url(/img/bg.png) }")).toEqual(["top-links"]);
    expect(scan("s.css", `body { background: url( "/img/bg.png" ) }`)).toEqual(["top-links"]);
    expect(scan("s.css", `@import "/base.css";`)).toEqual(["top-links"]);
    expect(scan("index.html", `<link href="//cdn.example/x.css"><img src="img/a.png"><a href="https://x.dev/">x</a><a href="#top">t</a>`)).toEqual([]);
    expect(scan("s.css", "a { background: url(img/a.png) } b { background: url(//cdn.example/a.png) }")).toEqual([]);
    expect(scan("app.js", `fetch("/api/x"); const a = '<a href="/x">';`)).toEqual([]);
  });
  it("one warning of each kind per file, in a fixed order, and never the value", () => {
    const w = scan("index.html", `<a href="/x">anna@example.com bob@example.com</a> password="hunter22" sk_live_abcdefghijklmnop1234`);
    expect(w).toEqual(["key", "password", "email", "top-links"]);
  });
  it("does not scan pictures, fonts or PDF files", () => {
    expect(scan("a.png", "anna@example.com -----BEGIN PRIVATE KEY-----")).toEqual([]);
    expect(scan("a.woff2", "anna@example.com")).toEqual([]);
    expect(scan("a.pdf", "anna@example.com")).toEqual([]);
    expect(scan("a.svg", "<text>anna@example.com</text>")).toEqual(["email"]);
  });
  it("a long run of the same text does not stall the scan", () => {
    const t0 = Date.now();
    scan("a.html", `${"password".repeat(200_000)} ${"a@".repeat(200_000)} ${"url(".repeat(200_000)} ${"-".repeat(500_000)}`);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  // The token and the address patterns start only where a run of their characters starts: a start
  // at each place inside one run read that run again from each place (10 s for "eyJ-" x 5 MB).
  it("a 5 MB file of one repeated piece scans in well under one second", () => {
    for (const unit of ["eyJ-", "a.", "a%", "-a", "npm_-", "eyJaaaaaaaa.eyJ-", "a@a.", "x" + "@y.png "]) {
      const text = unit.repeat(Math.ceil(SITE_MAX_FILE_BYTES / unit.length)).slice(0, SITE_MAX_FILE_BYTES);
      const t0 = Date.now();
      const w = scan("index.html", text);
      expect(Date.now() - t0, unit).toBeLessThan(1500);
      if (unit === "eyJ-" || unit === "a.") expect(w, unit).toEqual([]);
    }
  });
  it("still finds a token and an address at the start of a run", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
    for (const t of [jwt, `Bearer ${jwt}`, `token=${jwt}`, `{"t":"${jwt}"}`, `x\n${jwt}\n`]) expect(scan("a.txt", t), t).toEqual(["key"]);
    for (const t of ["anna@example.com", "(anna@example.com)", "<anna@example.com>", "mail: anna.b+web@example.org."]) expect(scan("a.txt", t), t).toEqual(["email"]);
  });
});

describe("siteSummary: the card's facts", () => {
  it("counts files and bytes; names pages, styles and scripts first with index.html first; counts pictures and fonts", () => {
    const files = ["app.js", "style.css", "index.html", "about.html", "img/a.png", "img/b.jpg", "f.woff2"].map((path, i) => ({ path, size: 100 * (i + 1) }));
    expect(siteSummary(files)).toEqual({ files: 7, bytes: 2800, names: ["index.html", "app.js", "style.css"], pictures: 2, fonts: 1 });
  });
  it("a site of pictures only names index.html", () => {
    expect(siteSummary([{ path: "index.html", size: 1 }, { path: "a.png", size: 1 }])).toEqual({ files: 2, bytes: 2, names: ["index.html"], pictures: 1, fonts: 0 });
  });
});
