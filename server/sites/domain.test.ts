// server/sites/domain.test.ts — the own domain's files: the form of a token, the rule of a name, the
// Host of a request, the token file (0600 in a 0700 folder, new file each time), the names file.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LINKS, TOKEN_MAX, commitToken, deleteToken, dnsName, dropTokenNext, hostOf, logTunnel, readNames, requestHost, tokenFormatOk, tokenPaths,
  tokenSaved, writeNames, writeTokenNext,
} from "./domain.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sites-domain-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
const TOKEN = b64({ a: "0123456789abcdef0123456789abcdef", t: "00000000-0000-0000-0000-000000000000", s: "c2VjcmV0" });
const mode = (p: string) => statSync(p).mode & 0o777;

describe("the form of a token", () => {
  it("base64 of {a, t, s}; anything else is refused", () => {
    expect(tokenFormatOk(TOKEN)).toBe(true);
    expect(tokenFormatOk(TOKEN.replace(/=+$/, ""))).toBe(true);
    for (const bad of [
      "", "x", "not a token", b64({ a: "x", t: "y" }), b64({ a: "x", t: "y", s: "" }), b64({ a: 1, t: "y", s: "z" }), b64([1, 2]),
      b64("text"), `${TOKEN} `, `${TOKEN}\n`, "A".repeat(TOKEN_MAX + 1), `cloudflared service install ${TOKEN}`,
    ]) expect(tokenFormatOk(bad), bad.slice(0, 40)).toBe(false);
  });
});

describe("the rule of a name", () => {
  it("a public DNS name in lower case; the input is trimmed and lowered", () => {
    expect(hostOf("sites.example.com")).toBe("sites.example.com");
    expect(hostOf("  WWW.Example.COM ")).toBe("www.example.com");
    expect(hostOf("example.com")).toBe("example.com");
    expect(hostOf("a-b.c-d.example.co.uk")).toBe("a-b.c-d.example.co.uk");
    expect(hostOf(`${"a".repeat(63)}.example.com`)).toBe(`${"a".repeat(63)}.example.com`);
    const max = `${Array.from({ length: 50 }, () => "abcd").join(".")}.com`;
    expect(max.length).toBe(253);
    expect(hostOf(max)).toBe(max);
  });

  it("refused: no dot, an IP address, a port, a wildcard, a path or scheme, a bad label, too long, a trycloudflare.com name", () => {
    const long = `${Array.from({ length: 51 }, () => "abcd").join(".")}.com`;
    expect(long.length).toBeGreaterThan(253);
    for (const bad of [
      "", "localhost", "com", "127.0.0.1", ["10", "0", "0", "1"].join("."), ["1", "2", "3", "4"].join("."), "[::1]", "::1", "example.com:443", "*.example.com", "https://example.com",
      "example.com/x", "-a.example.com", "a-.example.com", "a..example.com", ".example.com", "example.com.", "a_b.example.com",
      "exämple.com", `${"a".repeat(64)}.example.com`, long, "x.trycloudflare.com", "trycloudflare.com", "A.TRYCLOUDFLARE.COM", "a b.example.com",
    ]) expect(hostOf(bad), bad).toBeNull();
    expect(hostOf(42)).toBeNull();
    expect(dnsName("x.trycloudflare.com")).toBe("x.trycloudflare.com");
    expect(dnsName("127.0.0.1")).toBeNull();
    // A last label that starts with a digit: the URL parser can read the name as an IPv4 address.
    for (const bad of ["0x7f.0x1", "a.0x7f000001", "example.1com"]) expect(dnsName(bad), bad).toBeNull();
    expect(hostOf(undefined)).toBeNull();
  });

  it("the Host of a request: lower case, no port, no last dot; else no name", () => {
    expect(requestHost("Sites.Example.com")).toBe("sites.example.com");
    expect(requestHost("sites.example.com:443")).toBe("sites.example.com");
    expect(requestHost("sites.example.com.")).toBe("sites.example.com");
    expect(requestHost("sites.example.com.:8080")).toBe("sites.example.com");
    // A quick tunnel's name is a DNS name: the listener takes it only in the quick mode.
    expect(requestHost("Words-1.trycloudflare.com")).toBe("words-1.trycloudflare.com");
    for (const bad of [undefined, "", "127.0.0.1", "localhost", "[::1]:80", "sites.example.com:x", "a b.example.com", "sites.example.com:123456"]) {
      expect(requestHost(bad), String(bad)).toBeNull();
    }
  });
});

describe("the token file", () => {
  it("token.new first (0600, folder 0700), then the token; a drop, a delete", async () => {
    const p = tokenPaths(dir);
    expect(p).toEqual({ dir: join(dir, "tunnel"), file: join(dir, "tunnel", "token"), next: join(dir, "tunnel", "token.new") });
    expect(await tokenSaved(dir)).toBe(false);
    mkdirSync(p.dir, { mode: 0o755 });
    expect(await writeTokenNext(dir, TOKEN)).toBe(p.next);
    expect(mode(p.dir)).toBe(0o700);
    expect(mode(p.next)).toBe(0o600);
    expect(readFileSync(p.next, "utf8")).toBe(TOKEN);
    expect(await tokenSaved(dir)).toBe(false);
    await commitToken(dir);
    expect(await tokenSaved(dir)).toBe(true);
    expect(existsSync(p.next)).toBe(false);
    expect(mode(p.file)).toBe(0o600);
    // A second token.new while the first is saved; a drop leaves the saved one.
    await writeTokenNext(dir, "other");
    await dropTokenNext(dir);
    expect(readFileSync(p.file, "utf8")).toBe(TOKEN);
    await deleteToken(dir);
    expect(existsSync(p.file)).toBe(false);
    expect(await tokenSaved(dir)).toBe(false);
  });

  it("token.new as a link: replaced by a new file, the target is not written; a token that is a link does not count", async () => {
    const p = tokenPaths(dir);
    mkdirSync(p.dir, { mode: 0o700 });
    writeFileSync(join(dir, "target"), "keep");
    symlinkSync(join(dir, "target"), p.next);
    await writeTokenNext(dir, TOKEN);
    expect(lstatSync(p.next).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, "target"), "utf8")).toBe("keep");
    symlinkSync(join(dir, "target"), p.file);
    expect(await tokenSaved(dir)).toBe(false);
  });

  it("the tunnel folder as a link: refused", async () => {
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dir, "tunnel"));
    await expect(writeTokenNext(dir, TOKEN)).rejects.toThrow();
    expect(existsSync(join(dir, "elsewhere", "token.new"))).toBe(false);
  });
});

describe("the names file and the tunnel's log", () => {
  it("written and read; a bad entry is left out; no token in the tunnel's log", async () => {
    const good = [
      { host: "sites.example.com", site: LINKS, until: null, addedAt: 1, device: "laptop" },
      { host: "www.example.com", site: "s00000001", until: null, index: true as const, addedAt: 2, device: "phone" },
      { host: "promo.example.com", site: "s00000002", until: 99, addedAt: 3, device: "phone" },
    ];
    await writeNames(dir, good);
    expect(await readNames(dir)).toEqual(good);
    writeFileSync(join(dir, "domain.json"), JSON.stringify({ names: [
      ...good,
      { host: "WWW.example.com", site: "s00000001", until: null, addedAt: 1, device: "d" },
      { host: "www.example.com", site: "s00000003", until: null, addedAt: 1, device: "d" },
      { host: "x.example.com", site: LINKS, until: 5, addedAt: 1, device: "d" },
      { host: "y.example.com", site: "../etc", until: null, addedAt: 1, device: "d" },
      { host: "z.example.com", site: "s00000004", until: "soon", addedAt: 1, device: "d" },
      { host: "127.0.0.1", site: "s00000004", until: null, addedAt: 1, device: "d" },
      { host: "links.example.com", site: LINKS, until: null, index: true, addedAt: 1, device: "d" },
      null, 5,
    ] }));
    expect(await readNames(dir)).toEqual([...good, { host: "links.example.com", site: LINKS, until: null, addedAt: 1, device: "d" }]);
    writeFileSync(join(dir, "domain.json"), "{");
    expect(await readNames(dir)).toEqual([]);
    await logTunnel(dir, "connected", "laptop", 7);
    expect(readFileSync(join(dir, "domain.jsonl"), "utf8").trim()).toBe('{"at":7,"event":"connected","device":"laptop"}');
    expect(mode(join(dir, "domain.jsonl"))).toBe(0o600);
  });
});
