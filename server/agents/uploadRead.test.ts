// server/agents/uploadRead.test.ts — the read of one picture that went to an agent: GET
// /api/agents/:id/upload/:name (agents/api.ts) and readUploadPicture (upload.ts). Over a real
// socket: the paths go out as written ("..", "%2F"), which app.inject and fetch would change.
// Each refusal is compared with the answer for an unknown agent: status, body and headers.
import { execFileSync } from "node:child_process";
import {
  appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { uploadSrc } from "../../src/lib/upload.js";
import { registerStrongAccess } from "../chief/access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, CONSOLE_HEADER, USER_HEADER } from "../chief/auth.js";
import { makeGate, type ChiefGate } from "../chief/gate.js";
import { registerCoordinatorGate } from "../coordinator/gate.js";
import { EventHub } from "../events.js";
import { NEW_NAMES, names, repoFoldersToRead } from "../names.mjs";
import { PICTURES_AT_ONCE, registerAgentApi } from "./api.js";
import { openDirIn } from "./nofollow.js";
import { SessionStore, type AgentRecord } from "./store.js";
import { MAX_UPLOAD_BYTES, readUploadPicture, saveAgentUpload } from "./upload.js";

// The real ones; a test can see the calls, make one fail, or be an install that reads both folders.
vi.mock("./nofollow.js", async (orig) => { const real = await orig<typeof import("./nofollow.js")>(); return { ...real, openDirIn: vi.fn(real.openDirIn) }; });
vi.mock("../names.mjs", async (orig) => { const real = await orig<typeof import("../names.mjs")>(); return { ...real, repoFoldersToRead: vi.fn(real.repoFoldersToRead) }; });

const FOLDER = names().repoFolder;
const body = Buffer.from("-the-bytes-of-the-picture");
const BYTES = {
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), body]),
  jpg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), body]),
  gif: Buffer.concat([Buffer.from("GIF89a"), body]),
  webp: Buffer.concat([Buffer.from("RIFF\x20\0\0\0WEBP", "latin1"), body]),
};
const TYPES = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as const;
const EXTS = ["png", "jpg", "gif", "webp"] as const;
const NAME = "screenshot-1764100000000-0.png";

const USER = { [USER_HEADER]: "user-token" };
const pass = (id: string, token = `tok-${id}`) => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: token });

let root: string;
let wt: string;
let store: SessionStore;
let apps: FastifyInstance[];
let log: string[];
let before: string[];

// The open files of this process below the test's folder: each one is closed after each request.
function openHere(): string[] {
  const out: string[] = [];
  for (const fd of readdirSync("/proc/self/fd")) {
    try { const p = readlinkSync(`/proc/self/fd/${fd}`); if (p.startsWith(root)) out.push(p); } catch { /* closed in between */ }
  }
  return out;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "upload-read-"));
  wt = join(root, "wt");
  mkdirSync(wt);
  mkdirSync(join(root, "records"));
  store = new SessionStore(join(root, "records"));
  apps = [];
  log = [];
  for (const k of ["log", "warn", "error"] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { log.push(a.map(String).join(" ")); });
  await store.save(rec("a1", wt));
  before = openHere();
});
afterEach(async () => {
  for (const a of apps) await a.close();
  const left = openHere();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(openDirIn).mockClear();
  rmSync(root, { recursive: true, force: true });
  expect(left).toEqual(before);
});

const rec = (id: string, worktree: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "", worktree, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
const gateOf = (misconfigured: string | null = null): ChiefGate => makeGate({
  misconfigured, userAuth: "log",
  deps: {
    devices: { verify: async (t) => (t === "user-token" ? { label: "phone", createdAt: 1, lastUsedAt: 1 } : null) },
    agents: { load: (id) => store.load(id) },
    consoleToken: { verify: (t) => t === "console-token" },
  },
});

type Answer = { status: number; headers: Record<string, unknown>; body: Buffer };
type Get = (path: string, headers?: Record<string, string>, method?: string) => Promise<Answer>;
async function serve(gate: ChiefGate | null = gateOf(), layers?: (app: FastifyInstance, gate: ChiefGate) => void): Promise<Get> {
  const app = Fastify();
  apps.push(app);
  if (gate) layers?.(app, gate);
  const terminals = { spawn() {}, kill() {}, has: () => false, write() {}, resize() {}, attach: () => null };
  registerAgentApi(app, { terminals: terminals as never, store, hub: new EventHub(), workspaceDir: root, ...(gate ? { chief: gate } : {}) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  return (path, headers = USER, method = "GET") => new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path, method, headers, agent: false, timeout: 4_000 }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => { const { date: _, ...rest } = res.headers; resolve({ status: res.statusCode!, headers: rest, body: Buffer.concat(parts) }); });
    });
    r.on("timeout", () => r.destroy(new Error(`no answer for ${path}`)));
    r.on("error", reject);
    r.end();
  });
}

// The one check of a refusal: the same answer as for an agent that does not exist.
async function expectRefused(get: Get, path: string, headers: Record<string, string> = USER): Promise<void> {
  const want = await get(`/api/agents/no-such-agent/upload/${NAME}`);
  expect({ status: want.status, body: want.body.toString() }).toEqual({ status: 404, body: '{"error":"not found"}' });
  const got = await get(path, headers);
  expect({ ...got, body: got.body.toString() }, path).toEqual({ ...want, body: want.body.toString() });
}

const ups = (worktree = wt, folder = FOLDER): string => join(worktree, folder, "uploads");
function put(name: string, data: string | Buffer = BYTES.png, dir = ups()): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, data);
  return p;
}
const addr = (name = NAME, id = "a1"): string => uploadSrc(id, name);

function expectPicture(r: Answer, ext: (typeof EXTS)[number], data: Buffer = BYTES[ext]): void {
  expect(r.status).toBe(200);
  expect(r.body.equals(data)).toBe(true);
  // All its headers: no cookie, no address, no range.
  expect(r.headers).toEqual({
    "content-type": TYPES[ext],
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "same-origin",
    "content-disposition": `inline; filename="picture.${ext}"`,
    "cache-control": "private, no-store",
    "content-length": String(data.length),
    connection: "close",
  });
}

// Separate users: the console's own uploads folder, one folder for each agent.
async function cloneLayout(id = "c1"): Promise<{ uploads: string; own: string; clone: string; name: string }> {
  const homes = join(root, "homes");
  for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242", AGENT_HOME_ROOT: homes })) vi.stubEnv(k, v);
  const uploads = join(homes, "uploads");
  const clone = join(homes, "clones", id);
  mkdirSync(uploads, { recursive: true });
  chmodSync(uploads, 0o750);
  mkdirSync(clone, { recursive: true });
  await store.save(rec(id, clone, { clone: true }));
  const path = await saveAgentUpload((await store.load(id))!, BYTES.png, "png");
  return { uploads, own: dirname(path), clone, name: basename(path) };
}

describe("a good picture", () => {
  it("each type, at the address that the page makes, for the paired user", async () => {
    const get = await serve();
    for (const ext of EXTS) {
      // Written by the upload's own function: the names and the folder are the real ones.
      const path = await saveAgentUpload(rec("a1", wt), BYTES[ext], ext);
      expectPicture(await get(addr(basename(path))), ext);
    }
    expect(log).toEqual([]);
  });

  it("the type comes from the bytes, not from the name", async () => {
    const get = await serve();
    put("screenshot-1-1.jpg", BYTES.png);
    expectPicture(await get(addr("screenshot-1-1.jpg")), "png");
  });

  it("a closed agent: its old chat still shows the picture", async () => {
    const get = await serve();
    put(NAME);
    await store.save(rec("a1", wt, { status: "done", closedAt: 5 }));
    expectPicture(await get(addr()), "png");
  });

  it("an install that reads both repo folders: a picture in each one", async () => {
    const [one, two] = [NEW_NAMES.repoFolder, ".before"];
    vi.mocked(repoFoldersToRead).mockReturnValue([one, two]);
    const get = await serve();
    put("screenshot-1-1.png", BYTES.png, ups(wt, one));
    put("screenshot-2-1.gif", BYTES.gif, ups(wt, two));
    expectPicture(await get(addr("screenshot-1-1.png")), "png");
    expectPicture(await get(addr("screenshot-2-1.gif")), "gif");
    // One folder that is refused does not hide the other one.
    renameSync(join(wt, one), join(root, "moved"));
    symlinkSync(join(root, "moved"), join(wt, one));
    expectPicture(await get(addr("screenshot-2-1.gif")), "gif");
    await expectRefused(get, addr("screenshot-1-1.png"));
  });

  it("separate users: the console's own folder of the agent, never the clone", async () => {
    const { clone, name } = await cloneLayout();
    const get = await serve();
    expectPicture(await get(addr(name, "c1")), "png");
    put(NAME, BYTES.png, ups(clone));
    await expectRefused(get, addr(NAME, "c1"));
  });

  it("a Range header: the whole file with 200; HEAD: the same headers with no body", async () => {
    const get = await serve();
    put(NAME);
    expectPicture(await get(addr(), { ...USER, range: "bytes=0-3", "if-none-match": "*" }), "png");
    const head = await get(addr(), USER, "HEAD");
    const whole = await get(addr());
    expect(head).toEqual({ ...whole, body: Buffer.alloc(0) });
  });

  it("a file of exactly the size limit", async () => {
    const get = await serve();
    const data = Buffer.alloc(MAX_UPLOAD_BYTES, 7);
    BYTES.png.copy(data);
    put(NAME, data);
    expectPicture(await get(addr()), "png", data);
  });

  it("chief off: open as the other agent routes, with the same answers", async () => {
    const get = await serve(null);
    put(NAME);
    expectPicture(await get(addr(), {}), "png");
    await expectRefused(get, addr("screenshot-9-9.png"), {});
  });
});

describe("who: only the paired user", () => {
  const CALLERS: [string, Record<string, string>][] = [
    ["nobody", {}],
    ["a device that is not paired", { [USER_HEADER]: "other" }],
    ["a worker", pass("w1")],
    ["the agent itself", pass("a1")],
    ["a lead", pass("lead-x")],
    ["the fleet master", pass("fleet-master")],
    ["the Coordinator", pass("coordinator")],
    ["an agent's pass that is wrong", pass("w1", "x")],
    ["an agent's pass beside the user's token", { ...USER, ...pass("w1") }],
    ["the console's own account", { [CONSOLE_HEADER]: "console-token" }],
  ];
  beforeEach(async () => {
    await store.save(rec("w1", wt));
    await store.save(rec("lead-x", wt, { kind: "lead" }));
    await store.save(rec("fleet-master", wt, { kind: "fleet-master" }));
    await store.save(rec("coordinator", wt, { kind: "coordinator" }));
    put(NAME);
  });

  it.each(CALLERS)("%s: the one 404, and nothing of the agent is read", async (_who, headers) => {
    const get = await serve();
    expectPicture(await get(addr()), "png"); // the picture is there
    await expectRefused(get, addr(), headers);
    const load = vi.spyOn(store, "load");
    vi.mocked(openDirIn).mockClear();
    await get(addr(), headers);
    // Only the record of the caller itself (its pass), never the one of the address.
    expect(load.mock.calls.flat()).toEqual(headers[AGENT_HEADER] ? [headers[AGENT_HEADER]] : []);
    expect(openDirIn).not.toHaveBeenCalled();
  });

  it("the settings of the chief are wrong: the one 404 for each caller, the user too", async () => {
    const want = await (await serve())("/api/agents/no-such-agent/upload/x");
    const get = await serve(gateOf("bad"));
    const load = vi.spyOn(store, "load");
    for (const headers of [USER, {}, pass("w1")]) {
      expect(want.status).toBe(404);
      expect(await get(addr(), headers)).toEqual(want); // its headers too
    }
    expect(load).not.toHaveBeenCalled();
    expect(openDirIn).not.toHaveBeenCalled();
  });

  it("strong protection: the Coordinator passes the two layers (it may read), and the route refuses it", async () => {
    const reached: string[] = [];
    const get = await serve(gateOf(), (app, gate) => {
      registerCoordinatorGate(app);
      registerStrongAccess(app, {
        gate, agents: store, queue: { get: async () => null }, pageRoute: "/*",
        env: { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" },
      });
      app.addHook("onRequest", async (req) => { reached.push(String(req.headers[AGENT_HEADER] ?? "user")); });
    });
    expectPicture(await get(addr()), "png");
    await expectRefused(get, addr(), pass("coordinator"));
    expect(reached).toContain("coordinator");
    // The other levels stop at the layer, with the same answer for each id and name.
    for (const headers of [pass("w1"), pass("a1"), pass("lead-x"), pass("fleet-master"), {}]) {
      const there = await get(addr(), headers);
      expect([401, 403]).toContain(there.status);
      expect(await get(addr("screenshot-9-9.png"), headers)).toEqual(there);
      expect(await get("/api/agents/no-such-agent/upload/x", headers)).toEqual(there);
    }
    expect(reached.filter((r) => r !== "user" && r !== "coordinator")).toEqual([]);
  });
});

describe("what: every refusal is the one 404", () => {
  it.each([
    "screenshot-9-9.png", // not there
    "notes.png", "screenshot-1-1.svg", "screenshot-1-1.html", "screenshot-1-1.png.bak", "screenshot-1-1.PNG", "file-1-1.png", "x",
    "file-1-1.pdf", "file-1-1.txt", // an upload, not a picture (its bytes are a picture here)
    "..", ".", "%2e%2e", "..%2Fuploads%2Fscreenshot-1-1.png", "%2e%2e%2fsecret%2fscreenshot-1-1.png", "x%2Fscreenshot-1-1.png",
    "%2Fscreenshot-1-1.png", "screenshot-1-1.png%00", "screenshot-1-1.png%0A", "%20screenshot-1-1.png", "screenshot-1-1.png%2F", "..%5Cscreenshot-1-1.png",
  ])("the name %s", async (name) => {
    const get = await serve();
    put("screenshot-1-1.png");
    put("screenshot-1-1.png", BYTES.png, join(wt, FOLDER, "secret"));
    put("screenshot-1-1.png", BYTES.png, join(ups(), "x"));
    for (const n of ["notes.png", "screenshot-1-1.svg", "screenshot-1-1.html", "screenshot-1-1.png.bak", "screenshot-1-1.PNG", "file-1-1.png", "file-1-1.pdf", "file-1-1.txt"]) put(n);
    await expectRefused(get, `/api/agents/a1/upload/${name}`);
  });

  it.each(["..", "%2e%2e", "a1%2F..%2Fa1", "..%2Frecords%2Fa1", "user", "a1.json"])("the agent id %s", async (id) => {
    const get = await serve();
    put(NAME);
    await expectRefused(get, `/api/agents/${id}/upload/${NAME}`);
  });

  it("what the router itself refuses (a part of more than 100 characters, a wrong % code) tells nothing about the agent", async () => {
    const get = await serve();
    put(NAME);
    for (const name of [`screenshot-1-${"1".repeat(100)}.png`, "%zz"]) {
      const [there, none] = [await get(`/api/agents/a1/upload/${name}`), await get(`/api/agents/a2/upload/${name}`)];
      expect(there.status).toBeGreaterThanOrEqual(400);
      expect({ ...there, body: there.body.toString().replaceAll("a1", "a2") }).toEqual({ ...none, body: none.body.toString() });
    }
  });

  it("a picture of another agent; an agent with no folder, or a relative one", async () => {
    const get = await serve();
    const other = join(root, "other");
    put(NAME, BYTES.png, ups(other));
    await store.save(rec("b1", other));
    await store.save(rec("none", ""));
    await store.save(rec("rel", relative(process.cwd(), other))); // it leads to the picture
    await store.save(rec("gone", join(root, "gone")));
    expectPicture(await get(addr(NAME, "b1")), "png");
    for (const id of ["a1", "none", "rel", "gone"]) await expectRefused(get, addr(NAME, id));
    expect(log).toEqual([]); // nothing there is no line
  });

  // What a program of the agent can put in its own folder.
  const PLANTED: [string, (p: string, outside: string) => void][] = [
    ["a symlink to a real picture outside", (p, outside) => symlinkSync(outside, p)],
    ["a symlink to a real picture in the same folder", (p) => { put("screenshot-2-2.png"); symlinkSync("screenshot-2-2.png", p); }],
    ["a hard link to a real picture outside", (p, outside) => linkSync(outside, p)],
    ["a FIFO", (p) => { execFileSync("mkfifo", [p]); }],
    ["a folder", (p) => mkdirSync(p)],
    ["an svg text", (p) => writeFileSync(p, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ["an html text", (p) => writeFileSync(p, "<!doctype html><script>alert(1)</script>")],
    ["an empty file", (p) => writeFileSync(p, "")],
    ["a file over the size limit", (p) => { writeFileSync(p, BYTES.png); truncateSync(p, MAX_UPLOAD_BYTES + 1); }],
    ["a file that the console cannot read", (p) => { writeFileSync(p, BYTES.png); chmodSync(p, 0); }],
  ];
  // Root reads a file of mode 0.
  it.each(PLANTED.filter(([what]) => process.getuid?.() !== 0 || !what.includes("cannot read")))("%s", async (_what, plant) => {
    const get = await serve();
    mkdirSync(ups(), { recursive: true });
    plant(join(ups(), NAME), put("real.png", BYTES.png, join(root, "outside")));
    await expectRefused(get, addr());
    expect(log).toEqual([]);
  });

  it("a socket file", async () => {
    const get = await serve();
    mkdirSync(ups(), { recursive: true });
    const s = createServer();
    await new Promise<void>((ok) => { s.listen(join(ups(), NAME), ok); });
    try { await expectRefused(get, addr()); } finally { await new Promise((ok) => s.close(ok)); }
  });

  it.each([["the uploads folder", `${FOLDER}/uploads`], ["the repo folder", FOLDER]])("%s is a symlink to a folder with the picture", async (_what, rel) => {
    const get = await serve();
    put(NAME);
    renameSync(join(wt, rel), join(root, "moved"));
    symlinkSync(join(root, "moved"), join(wt, rel));
    await expectRefused(get, addr());
    log.length = 0;
    await get(addr());
    // One line for the person, with no bytes of a file.
    expect(log).toEqual([`[uploads] a picture of agent a1 was not read: ${join(wt, rel)} is a symlink or not a dir; refused`]);
  });

  it("the worktree itself is a link to the worktree of another agent: no picture; the workspace folder can be a link", async () => {
    const get = await serve();
    const other = join(root, "other");
    put(NAME, BYTES.png, ups(other));
    renameSync(wt, join(root, "moved"));
    symlinkSync(other, wt);
    await expectRefused(get, addr());
    log.length = 0;
    expect(await readUploadPicture(rec("a1", wt), NAME, root)).toBeNull();
    expect(log).toEqual([`[uploads] a picture of agent a1 was not read: ${wt} is a symlink or not a dir; refused`]);
    // An agent with no repo works in the workspace folder, which the user can make a link.
    expect(await readUploadPicture(rec("a1", wt), NAME, `${wt}/`)).toEqual({ buf: BYTES.png, ext: "png" });
  });

  it("separate users: a folder that is not the console's alone", async () => {
    const { uploads, own, name } = await cloneLayout();
    const get = await serve();
    const good = async () => expectPicture(await get(addr(name, "c1")), "png");
    await good();
    for (const dir of [uploads, own]) {
      chmodSync(dir, 0o770); // the agents' group could write
      await expectRefused(get, addr(name, "c1"));
      chmodSync(dir, 0o750);
      await good();
      renameSync(dir, `${dir}-moved`);
      symlinkSync(`${dir}-moved`, dir);
      await expectRefused(get, addr(name, "c1"));
      rmSync(dir);
      renameSync(`${dir}-moved`, dir);
      await good();
    }
    // Another agent's folder, and no AGENT_HOME_ROOT.
    await store.save(rec("c2", join(root, "homes", "clones", "c2"), { clone: true }));
    await expectRefused(get, addr(name, "c2"));
    vi.stubEnv("AGENT_HOME_ROOT", "");
    await expectRefused(get, addr(name, "c1"));
  });
});

describe("a file or a folder that changes or fails in the middle", () => {
  // The class of an open file has no export: from an open one.
  async function handleClass(): Promise<FileHandle> {
    const fh = await open(root);
    await fh.close();
    return Object.getPrototypeOf(fh) as FileHandle;
  }

  // The file is looked at two times: by openProven, and for its size. `change` runs after look `n`.
  async function changeAfterLook(n: number, change: () => void): Promise<{ looks: number; bytes: number }> {
    const proto = await handleClass();
    const { stat, read } = proto;
    const seen = { looks: 0, bytes: 0 };
    vi.spyOn(proto, "stat").mockImplementation(async function (this: FileHandle) {
      const st = await stat.call(this);
      if (st.isFile() && ++seen.looks === n) change();
      return st;
    } as never);
    vi.spyOn(proto, "read").mockImplementation(async function (this: FileHandle, ...a: never[]) {
      const r = await (read as (...x: never[]) => Promise<{ bytesRead: number }>).apply(this, a);
      seen.bytes += r.bytesRead;
      return r;
    } as never);
    return seen;
  }

  it("the file grows by 10 MB: never more bytes than the size that was checked", async () => {
    const p = put(NAME);
    const seen = await changeAfterLook(2, () => appendFileSync(p, Buffer.alloc(MAX_UPLOAD_BYTES, 1)));
    expect(await readUploadPicture(rec("a1", wt), NAME, root)).toEqual({ buf: BYTES.png, ext: "png" });
    expect(seen).toEqual({ looks: 2, bytes: BYTES.png.length });
    // Now it is over the limit: not one byte.
    expect(await readUploadPicture(rec("a1", wt), NAME, root)).toBeNull();
    expect(seen).toEqual({ looks: 4, bytes: BYTES.png.length });
  });

  it("the folder is swapped for a link after its open: the file of the open folder, never the one behind the link", async () => {
    put(NAME);
    put(NAME, BYTES.gif, join(root, "outside"));
    vi.mocked(openDirIn).mockImplementationOnce(async (base, rel) => {
      const dir = await openDirIn(base, rel); // the real one: this replaces one call
      renameSync(ups(), join(root, "moved"));
      symlinkSync(join(root, "outside"), ups());
      return dir;
    });
    expect(await readUploadPicture(rec("a1", wt), NAME, root)).toEqual({ buf: BYTES.png, ext: "png" });
    expect(log).toEqual([]);
    // The next read starts at the link.
    expect(await readUploadPicture(rec("a1", wt), NAME, root)).toBeNull();
  });

  it("separate users: the check is of the open folder, not of what has its name by then", async () => {
    const { own, name } = await cloneLayout();
    const get = await serve();
    chmodSync(own, 0o770); // the agents' group could write
    vi.mocked(openDirIn).mockImplementationOnce(async (base, rel) => {
      const dir = await openDirIn(base, rel); // the real one: this replaces one call
      renameSync(own, join(root, "moved"));
      mkdirSync(own, { mode: 0o750 });
      put(name, BYTES.png, own);
      return dir;
    });
    await expectRefused(get, addr(name, "c1"));
    expect(log).toEqual([`[uploads] a picture of agent c1 was not read: ${own} is writable by its group or others`]);
    // The next read opens the good folder.
    expectPicture(await get(addr(name, "c1")), "png");
  });

  it("the file gets shorter: no picture", async () => {
    const p = put(NAME, Buffer.concat([BYTES.png, Buffer.alloc(1000)]));
    const seen = await changeAfterLook(2, () => truncateSync(p, BYTES.png.length));
    expect(await readUploadPicture(rec("a1", wt), NAME, root)).toBeNull();
    expect(seen.looks).toBe(2);
  });

  it("the read of the file, or the open of the folder, fails: the one 404, one line, no path and no stack in the answer", async () => {
    const get = await serve();
    put(NAME);
    const eio = () => Promise.reject(Object.assign(new Error(`EIO: i/o error, read '${wt}'`), { code: "EIO" }));
    const read = vi.spyOn(await handleClass(), "read").mockImplementation(eio as never);
    await expectRefused(get, addr());
    expect(log).toEqual(["[uploads] a picture of agent a1 was not read: EIO"]);
    read.mockRestore();
    vi.mocked(openDirIn).mockImplementationOnce(eio);
    const r = await get(addr());
    expect({ status: r.status, body: r.body.toString() }).toEqual({ status: 404, body: '{"error":"not found"}' });
    expect(log.length).toBe(2);
    expectPicture(await get(addr()), "png");
  });
});

describe("many pictures at once", () => {
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 2_000 && !ok(); i++) await new Promise((r) => setTimeout(r, 2));
    expect(ok()).toBe(true);
  };
  const still = (): Promise<void> => new Promise((r) => setTimeout(r, 60));
  // Each open of a folder waits for `free`.
  async function holdOpens(): Promise<{ most: () => number; free: () => void }> {
    const { openDirIn: real } = await vi.importActual<typeof import("./nofollow.js")>("./nofollow.js");
    let now = 0, most = 0, free = (): void => {};
    const go = new Promise<void>((r) => { free = r; });
    vi.mocked(openDirIn).mockImplementation(async (base, rel) => {
      most = Math.max(most, ++now);
      try { await go; return await real(base, rel); } finally { now--; }
    });
    onTestFinished(() => { vi.mocked(openDirIn).mockImplementation(real); });
    return { most: () => most, free };
  }

  it("a few are read at one time, the others wait, and each one gets its answer", async () => {
    const get = await serve();
    put(NAME);
    const opens = await holdOpens();
    const n = 3 * PICTURES_AT_ONCE;
    // Every third one is a picture that is not there: the same refusal, after its wait.
    const all = Array.from({ length: n }, (_, i) => get(addr(i % 3 === 2 ? "screenshot-1-1.png" : NAME)));
    await until(() => opens.most() === PICTURES_AT_ONCE);
    await still();
    expect(opens.most()).toBe(PICTURES_AT_ONCE);
    // Who is not the user does not wait, and takes no turn.
    expect((await get(addr(), {})).status).toBe(404);
    opens.free();
    const r = await Promise.all(all);
    r.forEach((a, i) => { if (i % 3 === 2) expect({ s: a.status, b: a.body.toString() }).toEqual({ s: 404, b: '{"error":"not found"}' }); else expectPicture(a, "png"); });
    expect(opens.most()).toBe(PICTURES_AT_ONCE);
    expectPicture(await get(addr()), "png");
  });

  it("a turn ends when the answer has gone out, or its browser is gone; a browser that left in the wait causes no read", async () => {
    const get = await serve();
    const big = Buffer.concat([BYTES.png, Buffer.alloc(MAX_UPLOAD_BYTES - BYTES.png.length)]);
    put(NAME, big);
    const port = (apps[0]!.server.address() as AddressInfo).port;
    // Browsers that take the headers and not the bytes: the picture stays in the console's memory.
    const slow = (): Promise<IncomingMessage> => new Promise((ok, no) => {
      request({ host: "127.0.0.1", port, path: addr(), headers: USER, agent: false }, ok).on("error", no).end();
    });
    const held = await Promise.all(Array.from({ length: PICTURES_AT_ONCE }, slow));
    const reads = (): number => vi.mocked(openDirIn).mock.calls.length;
    const before = reads();
    const left = request({ host: "127.0.0.1", port, path: addr(), headers: USER, agent: false }).on("error", () => {});
    left.end();
    await still();
    left.destroy();
    const next = get(addr());
    await still();
    expect(reads()).toBe(before);
    held[0]!.destroy();
    expectPicture(await next, "png", big);
    expect(reads()).toBe(before + (before / PICTURES_AT_ONCE)); // `next` only, not the one that left
    for (const h of held) h.destroy();
  });
});
