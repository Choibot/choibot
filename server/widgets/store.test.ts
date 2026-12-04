// server/widgets/store.test.ts — WidgetStore list, read, state, ui and delete; the run pass of a script.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kitSource } from "./kit.js";
import { WidgetStore, type StoreOpts } from "./store.js";
import { PARTS_CAPS, checkPartsText } from "./parts.js";
import { DRAIN_MS, KILL_GRACE_MS, SCRIPT_TIMEOUT_MS, scriptEnv } from "./runner.js";
import { PASS_RE, RunPassFull, RunPassStore, WIDGET_PASSES_PER_AGENT } from "../secrets/pass.js";
import { SecretStore } from "../secrets/store.js";
import { configureMask } from "../secrets/mask.js";

let base: string;
let root: string;
let store: WidgetStore;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "widget-store-"));
  root = join(base, "root");
  await mkdir(root);
  store = new WidgetStore(root);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

// A widget folder with exactly these files.
async function folder(agentId: string, wid: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, agentId, wid);
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), body);
  }
  return dir;
}
const widget = (agentId: string, wid: string, files: Record<string, string> = {}): Promise<string> =>
  folder(agentId, wid, { "widget.html": "<p>hi</p>", ...files });
const PARTS_OK = JSON.stringify({ parts: [{ type: "state", from: "state" }] });
const historyLines = async (dir: string) =>
  existsSync(join(dir, "history.jsonl"))
    ? (await readFile(join(dir, "history.jsonl"), "utf8")).split("\n").filter(Boolean)
    : [];

describe("list", () => {
  it("is empty for an agent with no folder and for a malformed agent id", async () => {
    expect(await store.list("a1")).toEqual([]);
    expect(await store.list("..")).toEqual([]);
  });
  it("lists folders with widget.html and a valid id, sorted, with meta and ui applied", async () => {
    await widget("a1", "b", { "meta.json": JSON.stringify({ title: "Beta", order: 2 }) });
    await widget("a1", "a", {
      "meta.json": JSON.stringify({ title: "Alpha", order: 2, width: 300 }),
      "ui.json": JSON.stringify({ width: "wide" }),
    });
    await widget("a1", "c", { "meta.json": JSON.stringify({ order: 1 }) });
    await widget("a1", "Bad.Name");
    await mkdir(join(root, "a1", "nohtml"), { recursive: true });
    const list = await store.list("a1");
    expect(list.map((w) => w.id)).toEqual(["c", "a", "b"]);
    expect(list[1]).toMatchObject({
      id: "a", kind: "html", title: "Alpha", width: "wide", height: 180, chrome: true, autoRefresh: null, order: 2,
      hasRefresh: false, dataMtime: null, status: null,
    });
    expect(typeof list[1].htmlMtime).toBe("number");
    expect(list[0].title).toBe("c");
  });
  it("reports hasRefresh when a refresh file exists", async () => {
    await widget("a1", "w", { refresh: "#!/bin/sh\necho '{}'\n" });
    expect((await store.list("a1"))[0].hasRefresh).toBe(true);
  });
  it("ingests agent-written data.json once, with an agent-mode ok status", async () => {
    const dir = await widget("a1", "w", { "data.json": '{"n":1}' });
    const [w] = await store.list("a1");
    expect(typeof w.dataMtime).toBe("number");
    expect(w.status).toMatchObject({ ok: true, mode: "agent" });
    await store.list("a1");
    expect(await historyLines(dir)).toHaveLength(1);
  });
  it("two parallel scans add the entry once", async () => {
    const dir = await widget("a1", "w", { "data.json": '{"n":1}' });
    await Promise.all([store.list("a1"), store.list("a1"), store.list("a1")]);
    expect(await historyLines(dir)).toHaveLength(1);
  });
  it("info is null for an unknown widget or a bad id", async () => {
    expect(await store.info("a1", "nope")).toBeNull();
    expect(await store.info("a1", "../x")).toBeNull();
  });
});

describe("get", () => {
  it("returns html, data, history and state", async () => {
    await widget("a1", "w", {
      "data.json": '{"n":3}',
      "history.jsonl": '{"at":1,"data":1}\n{"at":2,"data":2}\n',
      "state.json": '{"tab":"x"}',
    });
    expect(await store.get("a1", "w")).toEqual({
      kind: "html", html: "<p>hi</p>", data: { n: 3 }, history: [{ at: 1, data: 1 }, { at: 2, data: 2 }], state: { tab: "x" },
    });
  });
  it("with since: leaves out html and older history", async () => {
    await widget("a1", "w", { "history.jsonl": '{"at":1,"data":1}\n{"at":2,"data":2}\n' });
    const p = await store.get("a1", "w", 1);
    expect(p).toEqual({ data: null, history: [{ at: 2, data: 2 }], state: {} });
  });
  it("is null for an unknown widget and 413 for widget.html over 1 MB", async () => {
    expect(await store.get("a1", "nope")).toBeNull();
    await widget("a1", "big", { "widget.html": "x".repeat(1024 * 1024 + 1) });
    await expect(store.get("a1", "big")).rejects.toMatchObject({ code: 413 });
  });
});

describe("parts widgets", () => {
  it("a folder with only parts.json is a parts widget: htmlMtime is the parts.json mtime, GET sends the checked parts and no html", async () => {
    const dir = await folder("a1", "p", { "parts.json": PARTS_OK, "data.json": '{"state":"ok"}' });
    const [w] = await store.list("a1");
    expect(w).toMatchObject({ id: "p", kind: "parts" });
    expect(w.htmlMtime).toBe((await stat(join(dir, "parts.json"))).mtimeMs);
    expect(await store.info("a1", "p")).toMatchObject({ kind: "parts", htmlMtime: w.htmlMtime });
    const p = await store.get("a1", "p");
    expect(p).toMatchObject({ kind: "parts", data: { state: "ok" }, state: {} });
    expect(p?.parts).toEqual({ ok: true, columns: 1, parts: [{ ok: true, part: { type: "state", from: "state" } }] });
    expect(p && "html" in p).toBe(false);
  });
  it("parts.json wins over widget.html, even when it is wrong: its problem, and no html", async () => {
    const dir = await widget("a1", "p", { "parts.json": "{" });
    const info = await store.info("a1", "p");
    expect(info?.kind).toBe("parts");
    expect(info?.htmlMtime).toBe((await stat(join(dir, "parts.json"))).mtimeMs);
    const p = await store.get("a1", "p");
    expect(p?.kind).toBe("parts");
    expect(p?.parts).toEqual({ ok: false, problem: "parts.json: not JSON" });
    expect(p && "html" in p).toBe(false);
  });
  it("only widget.html: kind html, html as before, no parts", async () => {
    const dir = await widget("a1", "h");
    const info = await store.info("a1", "h");
    expect(info?.kind).toBe("html");
    expect(info?.htmlMtime).toBe((await stat(join(dir, "widget.html"))).mtimeMs);
    const p = await store.get("a1", "h");
    expect(p).toMatchObject({ kind: "html", html: "<p>hi</p>" });
    expect(p && "parts" in p).toBe(false);
  });
  it("a parts.json over 64 KB gives the check's own over-64 KB problem, not a 413", async () => {
    await folder("a1", "big", { "parts.json": "x".repeat(70 * 1024) });
    const p = await store.get("a1", "big");
    expect(p?.parts).toMatchObject({ ok: false, problem: expect.stringMatching(/64 KB/) });
    expect(p?.parts).toEqual(checkPartsText("x".repeat(PARTS_CAPS.bytes + 1)));
  });
  it("with since: no kind, no parts and no html, as for an html widget", async () => {
    await folder("a1", "p", { "parts.json": PARTS_OK, "history.jsonl": '{"at":1,"data":1}\n{"at":2,"data":2}\n' });
    expect(await store.get("a1", "p", 1)).toEqual({ data: null, history: [{ at: 2, data: 2 }], state: {} });
  });
  it("setState, setUi, remove and the refresh script work on a parts-only folder", async () => {
    const dir = await folder("a1", "p", { "parts.json": PARTS_OK, refresh: "#!/bin/sh\necho '{\"n\":1}'\n" });
    await chmod(join(dir, "refresh"), 0o755);
    expect(await store.setState("a1", "p", { tab: "y" })).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "state.json"), "utf8"))).toEqual({ tab: "y" });
    expect(await store.setUi("a1", "p", { width: 400 })).toBe(true);
    expect((await store.info("a1", "p"))?.width).toBe(400);
    const r = await store.refreshScript("a1", "p", base, undefined);
    expect(r).toMatchObject({ data: { n: 1 }, status: { ok: true, mode: "script" } });
    expect(JSON.parse(await readFile(join(dir, "data.json"), "utf8"))).toEqual({ n: 1 });
    expect(await store.remove("a1", "p")).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });
  it("a folder named parts.json: kind parts with the not-readable problem, its own mtime, never the html", async () => {
    const dir = await widget("a1", "p");
    await mkdir(join(dir, "parts.json"));
    const info = await store.info("a1", "p");
    expect(info).toMatchObject({ kind: "parts", htmlMtime: (await lstat(join(dir, "parts.json"))).mtimeMs });
    const p = await store.get("a1", "p");
    expect(p?.kind).toBe("parts");
    expect(p?.parts).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect(p && "html" in p).toBe(false);
  });
  it("a link named parts.json: kind parts with the not-readable problem; the file it points to is never read", async () => {
    const good = join(base, "good-parts.json");
    await writeFile(good, PARTS_OK);
    const dir = await widget("a1", "p");
    await symlink(good, join(dir, "parts.json"));
    const info = await store.info("a1", "p");
    expect(info).toMatchObject({ kind: "parts", htmlMtime: (await lstat(join(dir, "parts.json"))).mtimeMs });
    const p = await store.get("a1", "p");
    expect(p?.parts).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect(p && "html" in p).toBe(false);
    // A link to nowhere: the same.
    const gone = await folder("a1", "q", {});
    await symlink(join(base, "nope.json"), join(gone, "parts.json"));
    expect((await store.info("a1", "q"))?.kind).toBe("parts");
    expect((await store.get("a1", "q"))?.parts).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect((await store.list("a1")).map((w) => [w.id, w.kind])).toEqual([["p", "parts"], ["q", "parts"]]);
  });
  it("parts(): the checked parts.json; its problem for an html widget; null for a bad id or no widget", async () => {
    await folder("a1", "p", { "parts.json": PARTS_OK });
    await widget("a1", "h");
    expect(await store.parts("a1", "p")).toEqual({ ok: true, columns: 1, parts: [{ ok: true, part: { type: "state", from: "state" } }] });
    expect(await store.parts("a1", "h")).toEqual({ ok: false, problem: "parts.json: missing or not readable" });
    expect(await store.parts("a1", "nope")).toBeNull();
    expect(await store.parts("a1", "../p")).toBeNull();
    expect(await store.parts("..", "p")).toBeNull();
  });
  it("a folder with neither file is not a widget: info and get null, writes false", async () => {
    await folder("a1", "none", { "data.json": "{}" });
    expect(await store.info("a1", "none")).toBeNull();
    expect(await store.get("a1", "none")).toBeNull();
    expect(await store.setState("a1", "none", {})).toBe(false);
  });
});

describe("the kit of a widget", () => {
  const KIT = JSON.stringify({ kit: 1 });
  it("meta.json has \"kit\": 1: the list says it, and a full GET has the kit's text next to the html", async () => {
    await widget("a1", "w", { "meta.json": KIT });
    expect((await store.list("a1"))[0].kit).toBe(1);
    expect((await store.info("a1", "w"))?.kit).toBe(1);
    const own = await kitSource(1);
    expect(await store.get("a1", "w")).toEqual({ kind: "html", html: "<p>hi</p>", kit: own, data: null, history: [], state: {} });
  });
  it("no kit, or a value that is not the number 1: kit null in the list, and no key in the payload", async () => {
    for (const [wid, meta] of Object.entries({ a: "{}", b: '{"kit":"1"}', c: '{"kit":2}', d: '{"kit":true}', e: "{nope" })) {
      await widget("a1", wid, { "meta.json": meta });
      expect((await store.info("a1", wid))?.kit, meta).toBeNull();
      const p = await store.get("a1", wid);
      expect(p && "kit" in p, meta).toBe(false);
    }
    await widget("a1", "none");
    expect((await store.info("a1", "none"))?.kit).toBeNull();
  });
  it("never with since", async () => {
    await widget("a1", "w", { "meta.json": KIT });
    expect(await store.get("a1", "w", 0)).toEqual({ data: null, history: [], state: {} });
  });
  it("a parts widget has no kit, also when its meta.json asks for one", async () => {
    await widget("a1", "p", { "parts.json": PARTS_OK, "meta.json": KIT });
    expect(await store.info("a1", "p")).toMatchObject({ kind: "parts", kit: null });
    const p = await store.get("a1", "p");
    expect(p?.kind).toBe("parts");
    expect(p && "kit" in p).toBe(false);
  });
  it("a kit in the widget's own folder is not used, and ui.json cannot ask for one", async () => {
    await widget("a1", "w", { "meta.json": KIT, "kit.css": "MINE", "kit.js": "MINE", "kit/1/kit.css": "MINE", "kit/1/kit.js": "MINE" });
    expect((await store.get("a1", "w"))?.kit).toEqual(await kitSource(1));
    await widget("a1", "u", { "ui.json": KIT });
    expect((await store.info("a1", "u"))?.kit).toBeNull();
  });
  it("\"kit\" set later, with the same widget.html: the list and the next full GET have it", async () => {
    const dir = await widget("a1", "w", { "meta.json": "{}" });
    const before = await store.info("a1", "w");
    await writeFile(join(dir, "meta.json"), KIT);
    const after = await store.info("a1", "w");
    expect([before?.kit, after?.kit]).toEqual([null, 1]);
    expect(after?.htmlMtime).toBe(before?.htmlMtime);
    expect((await store.get("a1", "w"))?.kit).toBeDefined();
  });
});

describe("state and ui", () => {
  it("setState writes state.json; over 64 KB is 413; unknown widget is false", async () => {
    const dir = await widget("a1", "w");
    expect(await store.setState("a1", "w", { tab: "y" })).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "state.json"), "utf8"))).toEqual({ tab: "y" });
    await expect(store.setState("a1", "w", "x".repeat(70_000))).rejects.toMatchObject({ code: 413 });
    expect(await store.setState("a1", "nope", {})).toBe(false);
  });
  it("setUi merges into ui.json and the list shows it", async () => {
    await widget("a1", "w", { "meta.json": JSON.stringify({ autoRefresh: 60 }) });
    expect(await store.setUi("a1", "w", { width: 400 })).toBe(true);
    expect(await store.setUi("a1", "w", { autoRefresh: null })).toBe(true);
    const [w] = await store.list("a1");
    expect(w).toMatchObject({ width: 400, autoRefresh: null });
  });
});

describe("remove and removeAgent", () => {
  it("remove deletes the widget folder once", async () => {
    const dir = await widget("a1", "w");
    expect(await store.remove("a1", "w")).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(await store.remove("a1", "w")).toBe(false);
  });
  it("removeAgent removes the agent folder and ignores malformed ids", async () => {
    await widget("a1", "w");
    await writeFile(join(base, "keep.txt"), "keep");
    await store.removeAgent("..");
    await store.removeAgent(".");
    await store.removeAgent("");
    expect(existsSync(root)).toBe(true);
    expect(existsSync(join(base, "keep.txt"))).toBe(true);
    await store.removeAgent("a1");
    expect(existsSync(join(root, "a1"))).toBe(false);
  });

  it("removeAgent keeps the pinned folders", async () => {
    const asked: string[] = [];
    const kept = new WidgetStore(root, { keep: async (id) => { asked.push(id); return new Set(["a"]); } });
    const a = await widget("a1", "a", { "meta.json": "{}", "data.json": "{\"n\":1}", "sub/x.txt": "x" });
    const b = await widget("a1", "b");
    await writeFile(join(root, "a1", "stray.txt"), "s");
    await kept.removeAgent("a1");
    expect(asked).toEqual(["a1"]);
    expect([existsSync(join(a, "widget.html")), existsSync(join(a, "meta.json")), existsSync(join(a, "data.json")), existsSync(join(a, "sub", "x.txt"))]).toEqual([true, true, true, true]);
    expect(existsSync(b)).toBe(false);
    expect(existsSync(join(root, "a1", "stray.txt"))).toBe(false);
    expect(existsSync(join(root, "a1"))).toBe(true);
  });

  it("removeAgent removes the agent folder when nothing is kept", async () => {
    const kept = new WidgetStore(root, { keep: async () => new Set(["other"]) });
    await widget("a1", "a");
    await widget("a1", "b");
    await kept.removeAgent("a1");
    expect(existsSync(join(root, "a1"))).toBe(false);
  });

  it("removeAgent keeps every folder when the keep lookup fails", async () => {
    const kept = new WidgetStore(root, { keep: async () => { throw new Error("unreadable"); } });
    const a = await widget("a1", "a");
    const b = await widget("a1", "b");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await kept.removeAgent("a1");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("a1");
    } finally { warn.mockRestore(); }
    expect([existsSync(a), existsSync(b)]).toEqual([true, true]);
  });
});

// The run pass of the secrets (spec §2.6): each refresh or action script gets a pass for its
// widget in its env (with the console's PORT) and the pass ends after the run, on each exit path.
describe("run pass of the secrets", () => {
  const DUMP = 'cat /proc/$$/environ > "$CHOIBOT_WIDGET_DIR/environ"';
  const WINDOW = SCRIPT_TIMEOUT_MS + DRAIN_MS + KILL_GRACE_MS;
  type Made = { owner: string; ttlMs: number; pass: string };
  let passes: RunPassStore;
  let made: Made[];
  let ended: string[];
  let runPass: NonNullable<StoreOpts["runPass"]>;
  let logs: ReturnType<typeof vi.spyOn>[];

  beforeEach(() => {
    passes = new RunPassStore();
    made = [];
    ended = [];
    runPass = {
      make(owner, ttlMs) { const pass = passes.make(owner, ttlMs); made.push({ owner, ttlMs, pass }); return pass; },
      end(pass) { ended.push(pass); return passes.end(pass); },
    };
    logs = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    vi.stubEnv("PORT", "4123");
  });
  afterEach(() => {
    // Never a pass in a log line.
    const text = JSON.stringify(logs.map((s) => s.mock.calls));
    for (const m of made) expect(text).not.toContain(m.pass);
    for (const s of logs) s.mockRestore();
    vi.unstubAllEnvs();
  });

  async function scripted(wid: string, scripts: Record<string, string>, agentId = "a1"): Promise<string> {
    const dir = await widget(agentId, wid);
    for (const [name, body] of Object.entries(scripts)) {
      await mkdir(join(dir, name, ".."), { recursive: true });
      await writeFile(join(dir, name), body.startsWith("#!") ? body : `#!/bin/sh\n${body}\n`);
      await chmod(join(dir, name), 0o755);
    }
    return dir;
  }
  async function envOf(dir: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const kv of (await readFile(join(dir, "environ"), "utf8")).split("\0")) {
      const eq = kv.indexOf("=");
      if (eq > 0) out[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
    return out;
  }
  const keysWithout = (dir: string) => Object.keys(scriptEnv(dir, "a1")).sort();

  it("a refresh: a pass for widget:a1/<id> that lasts the time limit + drain + kill grace; the script gets it and PORT; it ends after the run", async () => {
    const s = new WidgetStore(root, { runPass });
    const dir = await scripted("w", { refresh: `${DUMP}\necho '{"n":1}'` });
    expect((await s.refreshScript("a1", "w", base, undefined)).status).toMatchObject({ ok: true });
    expect(made).toEqual([{ owner: "widget:a1/w", ttlMs: WINDOW, pass: expect.stringMatching(PASS_RE) }]);
    const env = await envOf(dir);
    expect(env).toMatchObject({ CHOIBOT_AGENT_PASS: made[0].pass, PORT: "4123", CHOIBOT_AGENT_ID: "a1", CHOIBOT_WIDGET_DIR: dir });
    expect(Object.keys(env).sort()).toEqual([...keysWithout(dir), "CHOIBOT_AGENT_PASS", "PORT"].sort());
    expect(ended).toEqual([made[0].pass]);
    expect(passes.ownerOf(made[0].pass)).toBeNull();
  });

  it("the pass lasts the store's own time limit and drain when it has them", async () => {
    const s = new WidgetStore(root, { runPass, timeoutMs: 1_000, drainMs: 100 });
    await scripted("w", { refresh: "echo '{}'" });
    await s.refreshScript("a1", "w", base, undefined);
    expect(made.map((m) => m.ttlMs)).toEqual([1_000 + 100 + KILL_GRACE_MS]);
  });

  it("the pass ends after a script that fails", async () => {
    const s = new WidgetStore(root, { runPass });
    await scripted("w", { refresh: "echo nope >&2\nexit 3" });
    expect((await s.refreshScript("a1", "w", base, undefined)).status).toMatchObject({ ok: false, error: "exit 3: nope" });
    expect(made).toHaveLength(1);
    expect(ended).toEqual([made[0].pass]);
  });

  it("the pass ends after a script that is killed at its time limit", async () => {
    const s = new WidgetStore(root, { runPass, timeoutMs: 200, drainMs: 100 });
    const dir = await scripted("w", { refresh: `${DUMP}\nsleep 30` });
    expect((await s.refreshScript("a1", "w", base, undefined)).status).toMatchObject({ ok: false, error: "timed out after 0.2 s" });
    expect(made).toEqual([{ owner: "widget:a1/w", ttlMs: 200 + 100 + KILL_GRACE_MS, pass: expect.any(String) }]);
    expect((await envOf(dir)).CHOIBOT_AGENT_PASS).toBe(made[0].pass);
    expect(ended).toEqual([made[0].pass]);
  });

  it("the pass ends after a spawn error (the script's interpreter does not exist)", async () => {
    const s = new WidgetStore(root, { runPass });
    await scripted("w", { refresh: "#!/nonexistent/test-interpreter\n" });
    const r = await s.refreshScript("a1", "w", base, undefined);
    expect(r.status.ok).toBe(false);
    expect(r.status.error).toMatch(/^spawn failed/);
    expect(r.status.error).not.toContain(made[0].pass);
    expect(ended).toEqual([made[0].pass]);
  });

  it("the pass ends when the run throws (args that are not JSON), for a refresh and for an action", async () => {
    const s = new WidgetStore(root, { runPass, timeoutMs: 1_000 });
    await scripted("w", { refresh: "echo '{}'", "actions/go": "echo '{}'" });
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    await expect(s.refreshScript("a1", "w", base, loop)).rejects.toThrow(TypeError);
    await expect(s.action("a1", "w", "go", base, loop)).rejects.toThrow(TypeError);
    expect(made).toHaveLength(2);
    expect(ended).toEqual(made.map((m) => m.pass));
    // The action count went back to 0: two more actions run.
    expect(await Promise.all([s.action("a1", "w", "go", base, {}), s.action("a1", "w", "go", base, {})])).toEqual([{}, {}]);
  });

  it("a second run gets a different pass", async () => {
    const s = new WidgetStore(root, { runPass });
    const dir = await scripted("w", { refresh: `${DUMP}\necho '{}'` });
    await s.refreshScript("a1", "w", base, undefined);
    const first = (await envOf(dir)).CHOIBOT_AGENT_PASS;
    await s.refreshScript("a1", "w", base, undefined);
    const second = (await envOf(dir)).CHOIBOT_AGENT_PASS;
    expect(made).toHaveLength(2);
    expect([first, second]).toEqual(made.map((m) => m.pass));
    expect(first).not.toBe(second);
    expect(ended).toEqual([first, second]);
  });

  it("an action: a pass for its widget; it ends after the action, also after one that fails", async () => {
    const s = new WidgetStore(root, { runPass });
    const dir = await scripted("w", { "actions/go": `${DUMP}\ncat`, "actions/bad": "exit 4" });
    expect(await s.action("a1", "w", "go", base, { a: 1 })).toEqual({ a: 1 });
    expect((await envOf(dir)).CHOIBOT_AGENT_PASS).toBe(made[0].pass);
    await expect(s.action("a1", "w", "bad", base, {})).rejects.toMatchObject({ code: 500, message: "exit 4" });
    expect(made.map((m) => [m.owner, m.ttlMs])).toEqual([["widget:a1/w", WINDOW], ["widget:a1/w", WINDOW]]);
    expect(ended).toEqual(made.map((m) => m.pass));
  });

  it("no pass when the script does not run: not runnable, or a hardened console with no helper", async () => {
    const s = new WidgetStore(root, { runPass });
    await scripted("w", { "actions/go": "echo '{}'" });
    await expect(s.refreshScript("a1", "w", base, undefined)).rejects.toMatchObject({ code: 400 });
    for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" })) vi.stubEnv(k, v);
    await expect(s.action("a1", "w", "go", base, {})).rejects.toMatchObject({ code: 503 });
    expect(made).toEqual([]);
  });

  it("the live passes of a1's widgets are at the limit of one agent: a1's refresh and action run with no pass, no crash, no error, one log line each with no pass in it", async () => {
    const full = new RunPassStore();
    const filler: string[] = [];
    for (let i = 0; i < WIDGET_PASSES_PER_AGENT; i++) filler.push(full.make("widget:a1/other", 60_000));
    expect(() => full.make("widget:a1/w", 60_000)).toThrow(RunPassFull);
    let ends = 0;
    const s = new WidgetStore(root, { runPass: { make: (o, t) => full.make(o, t), end: (p) => { ends++; return full.end(p); } } });
    const dir = await scripted("w", { refresh: `${DUMP}\necho '{"n":2}'`, "actions/go": `${DUMP}\ncat` });
    const r = await s.refreshScript("a1", "w", base, undefined);
    expect([r.status.ok, r.status.error, r.data]).toEqual([true, undefined, { n: 2 }]);
    expect(Object.keys(await envOf(dir)).sort()).toEqual(keysWithout(dir));
    expect(await s.action("a1", "w", "go", base, { a: 1 })).toEqual({ a: 1 });
    expect(Object.keys(await envOf(dir)).sort()).toEqual(keysWithout(dir));
    expect(ends).toBe(0);
    const warn = logs[2];
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [line] of warn.mock.calls) {
      expect(String(line)).toContain("widget:a1/w");
      expect(String(line)).toContain("too many live run passes");
      expect(String(line)).not.toMatch(/[A-Za-z0-9_-]{43}/);
    }
    const text = JSON.stringify(logs.map((l) => l.mock.calls));
    for (const p of filler) expect(text).not.toContain(p);
  });

  it("a1 at its limit: the script of a2 still gets a pass", async () => {
    for (let i = 0; i < WIDGET_PASSES_PER_AGENT; i++) passes.make("widget:a1/other", 60_000);
    const s = new WidgetStore(root, { runPass });
    const one = await scripted("w", { refresh: `${DUMP}\necho '{}'` });
    const two = await scripted("w", { refresh: `${DUMP}\necho '{}'` }, "a2");
    expect((await s.refreshScript("a1", "w", base, undefined)).status.ok).toBe(true);
    expect(made).toEqual([]);
    expect(Object.keys(await envOf(one)).sort()).toEqual(keysWithout(one));
    expect((await s.refreshScript("a2", "w", base, undefined)).status.ok).toBe(true);
    expect(made).toEqual([{ owner: "widget:a2/w", ttlMs: WINDOW, pass: expect.stringMatching(PASS_RE) }]);
    expect(await envOf(two)).toMatchObject({ CHOIBOT_AGENT_ID: "a2", CHOIBOT_AGENT_PASS: made[0].pass, PORT: "4123" });
    expect(ended).toEqual([made[0].pass]);
  });

  it("a script that prints its env on stderr: the status file and an action's error hold `[run pass]`, no file of the widget holds the pass", async () => {
    const s = new WidgetStore(root, { runPass });
    const PRINT = "env >&2\nexit 5";
    const dir = await scripted("w", { refresh: PRINT, "actions/go": PRINT });
    const r = await s.refreshScript("a1", "w", base, undefined);
    expect(r.status).toMatchObject({ ok: false, error: expect.stringMatching(/^exit 5: .*CHOIBOT_AGENT_PASS=\[run pass\]/s) });
    const e: unknown = await s.action("a1", "w", "go", base, {}).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 500, message: expect.stringContaining("CHOIBOT_AGENT_PASS=[run pass]") });
    expect(made).toHaveLength(2);
    const status = await readFile(join(dir, "status.json"), "utf8");
    expect(status).toContain("CHOIBOT_AGENT_PASS=[run pass]");
    // A failed run writes no history line.
    expect(await historyLines(dir)).toEqual([]);
    const files = (await readdir(dir, { recursive: true })).map(String);
    const texts = [r.status.error ?? "", (e as Error).message, ...await Promise.all(files.map((f) => readFile(join(dir, f), "utf8").catch(() => "")))];
    for (const m of made) for (const t of texts) expect(t).not.toContain(m.pass);
    expect(ended).toEqual(made.map((m) => m.pass));
  });

  it("a script that prints a secret's value on stderr: the status, the status file and an action's error hold `[secret NAME]`, with and with no pass", async () => {
    const VALUE = "fake-rpc-value-0001";
    const secrets = join(base, "secrets-of-the-test");
    await new SecretStore(secrets).add({ name: "HELIUS_RPC_URL", value: VALUE, by: "device:test" });
    configureMask(secrets);
    try {
      const PRINT = `echo "the url is ${VALUE}" >&2\nexit 6`;
      for (const s of [new WidgetStore(root, { runPass }), new WidgetStore(root)]) {
        const dir = await scripted("w", { refresh: PRINT, "actions/go": PRINT });
        const r = await s.refreshScript("a1", "w", base, undefined);
        expect(r.status).toMatchObject({ ok: false, error: "exit 6: the url is [secret HELIUS_RPC_URL]" });
        const e: unknown = await s.action("a1", "w", "go", base, {}).catch((x: unknown) => x);
        expect(e).toMatchObject({ code: 500, message: "exit 6: the url is [secret HELIUS_RPC_URL]" });
        const status = await readFile(join(dir, "status.json"), "utf8");
        expect(status).toContain("[secret HELIUS_RPC_URL]");
        expect(status).not.toContain(VALUE);
      }
    } finally {
      configureMask(null);
    }
  });

  it("no runPass: the script's env is as before, with no pass key and no PORT", async () => {
    const s = new WidgetStore(root);
    const dir = await scripted("w", { refresh: `${DUMP}\necho '{}'`, "actions/go": `${DUMP}\necho '{}'` });
    await s.refreshScript("a1", "w", base, undefined);
    expect(Object.keys(await envOf(dir)).sort()).toEqual(keysWithout(dir));
    await s.action("a1", "w", "go", base, {});
    expect(Object.keys(await envOf(dir)).sort()).toEqual(keysWithout(dir));
    expect(keysWithout(dir)).not.toContain("PORT");
  });
});
