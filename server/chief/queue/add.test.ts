import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import type { Caller } from "../auth.js";
import { QueueStore } from "./store.js";
import { ALREADY_PAGE } from "../../pages/store.js";
import { SiteStore } from "../../sites/store.js";
import { addItem, createdByOf, LIVE_EXAMPLE_OFF, LOCAL_PR_OWN_BRANCH, QueueAddError, type AddDeps } from "./add.js";
import { FILE_HELPER_MAX_BYTES, FILE_MAX_BYTES, withFileLock } from "./files.js";
import { setCloneExec, type Run } from "../../agents/agentclone.js";
import { createHash } from "node:crypto";

const URL1 = "https://github.com/example-org/app-shop/pull/7";
const rec = (o: Partial<AgentRecord> = {}): AgentRecord => ({
  id: "a1", label: "x", repo: "/ws/app-shop", worktree: "/ws/wt", branch: "agent/x", baseBranch: "main",
  sessionId: null, hookToken: "t", status: "running", createdAt: 1, ...o,
});
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "chief-queue-add-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);
function mk(o: { rec?: AgentRecord | null } & Partial<AddDeps> = {}) {
  const store = new QueueStore(join(root, "queue"), { log: () => {} });
  const r = o.rec === undefined ? rec() : o.rec;
  const prStatus = vi.fn(async () => ({
    prState: "OPEN", mergeable: "MERGEABLE", reviewDecision: "", url: URL1,
    checks: { total: 1, passed: 1, failed: 0, pending: 0, rollup: "success" as const },
  }));
  const isAncestor = vi.fn(async () => false);
  const d: AddDeps = {
    store, agents: { load: async () => r }, workspaceDir: "/ws", agentRoots: [root],
    listRepos: async () => [{ name: "app-shop", slug: "example-org/app-shop", path: "/ws/app-shop" }],
    prStatus, isAncestor, ...o,
  };
  return { d, store, prStatus, isAncestor };
}
const base = { title: "t", body: "b" };

describe("addItem", () => {
  it("stores checks and mergeable for a known slug", async () => {
    const { d, store, prStatus } = mk();
    const { id, created } = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, { agentId: "a1", kind: "worker" });
    expect(created).toBe(true);
    expect(prStatus).toHaveBeenCalledWith("/ws/app-shop", 7);
    const got = (await store.get(id))!;
    expect(got).toMatchObject({ agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, kind: "pr", title: "t", body: "b" });
    expect(got.pr).toEqual({ url: URL1, number: 7, checks: "success", mergeable: "MERGEABLE" });
    expect(got.repo).toBe("app-shop");
    expect(got.area).toBe("app-shop");
    expect(got.blocking).toBe(false);
  });
  it("a pr add for a PR with an open ticket skips the TypeSafe check: the dedup answers with that ticket", async () => {
    const ticketCheck = vi.fn(async (): Promise<string | null> => null);
    const { d } = mk({ ticketCheck });
    const first = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, { agentId: "a1", kind: "worker" });
    expect(ticketCheck).toHaveBeenCalledTimes(1);
    ticketCheck.mockResolvedValue("Not added (TypeSafe check): x");
    const again = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, { agentId: "a1", kind: "worker" });
    expect(again).toMatchObject({ id: first.id, created: false });
    expect(ticketCheck).toHaveBeenCalledTimes(1);
  });
  it("unknown slug gives url and number only", async () => {
    const { d, store, prStatus } = mk({ listRepos: async () => [] });
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, { agentId: "a1", kind: "worker" });
    expect((await store.get(id))!.pr).toEqual({ url: URL1, number: 7 });
    expect(prStatus).not.toHaveBeenCalled();
  });
  it("gh failure stores no checks", async () => {
    const { d, store } = mk({ prStatus: async () => { throw new Error("gh down"); } });
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, { agentId: "a1", kind: "worker" });
    expect((await store.get(id))!.pr).toEqual({ url: URL1, number: 7 });
  });
  it("local branch uses the record repo basename and aheadAtAdd", async () => {
    const { d, store, isAncestor } = mk();
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" } }, { agentId: "a1", kind: "worker" });
    expect(isAncestor).toHaveBeenCalledWith("/ws/app-shop", "agent/x", "main");
    expect((await store.get(id))!.pr).toEqual({ local: { repo: "app-shop", branch: "agent/x", aheadAtAdd: true } });
  });
  it("aheadAtAdd is false when the branch is an ancestor of the base", async () => {
    const { d, store } = mk({ isAncestor: async () => true });
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" } }, { agentId: "a1", kind: "worker" });
    expect((await store.get(id))!.pr).toEqual({ local: { repo: "app-shop", branch: "agent/x", aheadAtAdd: false } });
  });
  it("a git failure leaves aheadAtAdd unset", async () => {
    const { d, store } = mk({ isAncestor: async () => { throw new Error("git"); } });
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" } }, { agentId: "a1", kind: "worker" });
    expect((await store.get(id))!.pr).toEqual({ local: { repo: "app-shop", branch: "agent/x" } });
  });
  it("no repo with a branch is an error", async () => {
    const { d } = mk({ rec: rec({ repo: "" }) });
    const e = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" } }, { agentId: "a1", kind: "worker" }).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 400, message: "no repo for a local pr" });
  });
  it("a branch that is not the filer's own record branch is an error, nothing stored", async () => {
    const { d, store, isAncestor } = mk();
    for (const branch of ["agent/other", "main", "agent/x2"]) {
      const e = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch } }, { agentId: "a1", kind: "worker" }).catch((x) => x);
      expect(e).toBeInstanceOf(QueueAddError);
      expect(e).toMatchObject({ status: 400, message: LOCAL_PR_OWN_BRANCH });
    }
    expect(isAncestor).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);
  });
  it("a lead (a record with no repo) that names its worker's branch: no branch ticket, as before", async () => {
    const lead = rec({ id: "lead-1", kind: "lead", repo: "", branch: "", baseBranch: "", area: "ops" });
    const { d, store } = mk({ rec: lead });
    const e = await addItem(d, "lead-1", { kind: "pr", ...base, pr: { branch: "agent/x" } }, { agentId: "lead-1", kind: "lead" }).catch((x) => x);
    expect(e).toMatchObject({ status: 400, message: "no repo for a local pr" });
    expect(await store.list()).toEqual([]);
  });
  it("unknown agent is an error", async () => {
    const { d } = mk({ rec: null });
    const e = await addItem(d, "a1", { kind: "question", ...base }, { agentId: "a1", kind: "worker" }).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 404, message: "unknown agent" });
  });
  it("blocking defaults per kind and can be overridden", async () => {
    mkdirSync(join(root, "wt", ".choibot", "previews"), { recursive: true });
    writeFileSync(join(root, "wt", ".choibot", "previews", "a.png"), PNG);
    const { d, store } = mk({ rec: rec({ cwd: join(root, "wt") }) });
    const cb = { agentId: "a1", kind: "worker" as const };
    const opts = [{ key: "A", label: "a" }, { key: "B", label: "b" }];
    const q = await addItem(d, "a1", { kind: "question", ...base }, cb);
    const c = await addItem(d, "a1", { kind: "choice", ...base, options: opts }, cb);
    const o = await addItem(d, "a1", { kind: "choice", ...base, options: opts, blocking: false }, cb);
    const v = await addItem(d, "a1", { kind: "preview", ...base, preview: { images: [".choibot/previews/a.png"] } }, cb);
    expect((await store.get(q.id))!.blocking).toBe(true);
    expect((await store.get(c.id))!.blocking).toBe(true);
    expect((await store.get(o.id))!.blocking).toBe(false);
    expect((await store.get(v.id))!.blocking).toBe(false);
    expect((await store.get(c.id))!.choice).toEqual({ options: opts });
    expect((await store.get(v.id))!.preview).toEqual({ images: ["1.png"] });
  });
  it("a workspace agent gets repo workspace", async () => {
    const { d, store } = mk({ rec: rec({ repo: "" }) });
    const { id } = await addItem(d, "a1", { kind: "question", ...base }, { agentId: "a1", kind: "worker" });
    expect((await store.get(id))!.repo).toBe("workspace");
  });
  it("uses areaOf when given", async () => {
    const { d, store } = mk({ areaOf: async (r) => `area-${r}` });
    const { id } = await addItem(d, "a1", { kind: "question", ...base }, { agentId: "a1", kind: "worker" });
    expect((await store.get(id))!.area).toBe("area-app-shop");
  });
  it("matches the slug case-insensitively", async () => {
    const { d, store } = mk({ listRepos: async () => [{ name: "app-shop", slug: "Example-Org/App-shop", path: "/ws/app-shop" }] });
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, { agentId: "a1", kind: "worker" });
    expect((await store.get(id))!.pr).toMatchObject({ checks: "success" });
  });
  it("a repeated URL dedups", async () => {
    const { d } = mk();
    const cb = { agentId: "a1", kind: "worker" as const };
    const a = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, cb);
    const b = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 } }, cb);
    expect(b).toEqual({ id: a.id, created: false });
  });
});

describe("addItem preview", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const shot = (rel: string) => {
    const p = join(root, "wt", rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, PNG);
  };
  const mediaOf = (id: string) => join(root, "queue", "media", id);
  const withCwd = () => (mkdirSync(join(root, "wt"), { recursive: true }), mk)({ rec: rec({ cwd: join(root, "wt"), worktree: join(root, "other") }) });

  it("a pr item with screenshots (decision 65): one item with the pr and the copied images", async () => {
    shot(".choibot/previews/a-1.png");
    shot(".choibot/previews/a-2.png");
    const { d, store } = withCwd();
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" }, preview: { images: [".choibot/previews/a-1.png", ".choibot/previews/a-2.png"] } }, cb);
    const it = (await store.get(id))!;
    expect(it.kind).toBe("pr");
    expect(it.pr).toMatchObject({ local: { branch: "agent/x" } });
    expect(it.preview).toEqual({ images: ["1.png", "2.png"] });
    expect(readdirSync(mediaOf(id))).toEqual(["1.png", "2.png"]);
    expect(await store.list()).toHaveLength(1);
  });
  it("a pr item whose screenshot is outside the agent's folder is refused, and no item is made", async () => {
    const { d, store } = withCwd();
    const e = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" }, preview: { images: ["../../etc/passwd"] } }, cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(await store.list()).toEqual([]);
  });

  it("copies a PNG from the agent cwd into the media folder", async () => {
    shot(".choibot/previews/a-1.png");
    const { d, store } = withCwd();
    const { id } = await addItem(d, "a1", { kind: "preview", ...base, preview: { images: [".choibot/previews/a-1.png"], url: "https://x.dev" } }, cb);
    expect((await store.get(id))!.preview).toEqual({ images: ["1.png"], url: "https://x.dev" });
    expect(readdirSync(mediaOf(id))).toEqual(["1.png"]);
  });
  it("falls back to the worktree when the record has no cwd", async () => {
    const { d, store } = mk({ rec: rec({ worktree: join(root, "wt") }) });
    shot("a.png");
    const { id } = await addItem(d, "a1", { kind: "preview", ...base, preview: { images: ["a.png"] } }, cb);
    expect((await store.get(id))!.preview!.images).toEqual(["1.png"]);
  });
  it("a bad path is a 400 with the reason, and no item or media is left", async () => {
    const { d, store } = withCwd();
    const e = await addItem(d, "a1", { kind: "preview", ...base, preview: { images: ["../../etc/passwd"] } }, cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 400 });
    expect(e.message).toContain("../../etc/passwd");
    expect(await store.list()).toEqual([]);
    expect(existsSync(join(root, "queue", "media")) ? readdirSync(join(root, "queue", "media")) : []).toEqual([]);
  });
  it("an agent whose cwd is outside the agent roots is a 400, and no item or media is left", async () => {
    shot("a.png");
    mkdirSync(join(root, "elsewhere"));
    const { d, store } = mk({ rec: rec({ cwd: join(root, "wt") }), agentRoots: [join(root, "elsewhere")] });
    const e = await addItem(d, "a1", { kind: "preview", ...base, preview: { images: ["a.png"] } }, cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 400, message: "agent folder outside the agent roots" });
    expect(await store.list()).toEqual([]);
    expect(existsSync(join(root, "queue", "media"))).toBe(false);
  });
  it("removes the media when the store write fails", async () => {
    shot("a.png");
    const { d, store } = withCwd();
    vi.spyOn(store, "add").mockRejectedValue(new Error("disk full"));
    await expect(addItem(d, "a1", { kind: "preview", ...base, preview: { images: ["a.png"] } }, cb)).rejects.toThrow("disk full");
    expect(readdirSync(join(root, "queue", "media"))).toEqual([]);
  });
  it("a media cleanup that fails after a failed store write logs one line with the item id and errno", async () => {
    shot("a.png");
    const { d, store } = withCwd();
    const media = join(root, "queue", "media");
    let id = "";
    vi.spyOn(store, "add").mockImplementation(async (_input, o) => {
      id = o!.id!;
      chmodSync(media, 0o500); // the media folder can no longer lose an entry
      throw new Error("disk full");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(addItem(d, "a1", { kind: "preview", ...base, preview: { images: ["a.png"] } }, cb)).rejects.toThrow("disk full");
    } finally {
      chmodSync(media, 0o700);
    }
    expect(warn.mock.calls).toEqual([[`[chief] queue add: media cleanup failed for ${id}: EACCES`]]);
    warn.mockRestore();
  });
});

describe("addItem doc (the document ticket)", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const wt = () => join(root, "wt");
  const write = (rel: string, text: string | Buffer) => {
    const p = join(wt(), rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
  };
  const doc = (file: string) => ({ kind: "doc" as const, title: "Notes", body: "What it is; answer Looks good or ask for changes.", doc: { file } });
  const noFolders = () => !existsSync(join(root, "queue", "media")) || readdirSync(join(root, "queue", "media")).length === 0;

  it("stores the name and the size in the item and a copy of the text in a file beside it (0600); not blocking by default", async () => {
    const TEXT = "# Plan\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nÜber\n";
    write("notes/plan.md", TEXT);
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const { id, created } = await addItem(d, "a1", doc("notes/plan.md"), cb);
    expect(created).toBe(true);
    expect(await store.get(id)).toMatchObject({ kind: "doc", blocking: false, doc: { name: "plan.md", bytes: Buffer.byteLength(TEXT) } });
    expect((await store.get(id))!.html).toBeUndefined();
    expect(readdirSync(join(root, "queue", "media", id))).toEqual(["doc.md"]);
    expect(readFileSync(store.docPath(id), "utf8")).toBe(TEXT);
    expect(statSync(store.docPath(id)).mode & 0o777).toBe(0o600);
    // The item's own file has no text of the document.
    expect(readFileSync(join(root, "queue", `${id}.json`), "utf8")).not.toContain("Über");
  });
  it("the store's add fails: the document's file is removed", async () => {
    write("plan.md", "# Plan");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const add = vi.spyOn(store, "add").mockRejectedValueOnce(new Error("disk full"));
    await expect(addItem(d, "a1", doc("plan.md"), cb)).rejects.toThrow("disk full");
    expect(add).toHaveBeenCalledTimes(1);
    expect(noFolders()).toBe(true);
  });
  it("a later change of the file does not change the item; a second add of the same file makes a second item", async () => {
    write("plan.md", "# One");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const first = await addItem(d, "a1", doc("plan.md"), cb);
    write("plan.md", "# Two");
    expect(await store.docText(first.id)).toBe("# One");
    const second = await addItem(d, "a1", doc("plan.md"), cb);
    expect(second.created).toBe(true);
    expect(second.id).not.toBe(first.id);
    expect(await store.docText(second.id)).toBe("# Two");
    expect(await store.docText(first.id)).toBe("# One");
    rmSync(join(wt(), "plan.md"));
    expect(await store.docText(first.id)).toBe("# One");
  });
  it("an agent with a repo (its worktree) and one with none (its own folder)", async () => {
    write("a.md", "# From the worktree");
    const withRepo = mk({ rec: rec({ worktree: wt(), cwd: undefined }) });
    const a = await addItem(withRepo.d, "a1", doc("a.md"), cb);
    expect(await withRepo.store.get(a.id)).toMatchObject({ repo: "app-shop", doc: { name: "a.md", bytes: 19 } });
    expect(await withRepo.store.docText(a.id)).toBe("# From the worktree");
    const home = join(root, "lead-home");
    mkdirSync(home);
    writeFileSync(join(home, "b.md"), "# From the lead's folder");
    const noRepo = mk({ rec: rec({ id: "lead-1", repo: "", worktree: home, cwd: home, branch: "", baseBranch: "", area: "ops" }) });
    const b = await addItem(noRepo.d, "lead-1", doc("b.md"), { agentId: "lead-1", kind: "worker" });
    expect(await noRepo.store.get(b.id)).toMatchObject({ repo: "workspace", area: "ops", doc: { name: "b.md", bytes: 24 } });
    expect(await noRepo.store.docText(b.id)).toBe("# From the lead's folder");
  });
  it("each refused file: 400 \"doc: <reason>\", and nothing is stored", async () => {
    mkdirSync(wt(), { recursive: true });
    writeFileSync(join(root, "secret.md"), "# Secret");
    write("real.md", "# Real");
    symlinkSync(join(wt(), "real.md"), join(wt(), "in-link.md"));
    symlinkSync(join(root, "secret.md"), join(wt(), "out-link.md"));
    mkdirSync(join(wt(), "dir.md"));
    execFileSync("mkfifo", [join(wt(), "pipe.md")]);
    write("empty.md", "");
    write("big.md", "a".repeat(300 * 1024 + 1));
    write("utf16.md", Buffer.from([0xff, 0xfe, 0x23, 0x00]));
    write("x.txt", "# Text");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const cases: [string, string][] = [
      ["in-link.md", 'doc: "in-link.md": is a symlink'],
      ["out-link.md", 'doc: "out-link.md": outside the agent folder'],
      ["../secret.md", 'doc: "../secret.md": outside the agent folder'],
      ["dir.md", 'doc: "dir.md": not a regular file'],
      ["pipe.md", 'doc: "pipe.md": not a regular file'],
      ["empty.md", 'doc: "empty.md": is empty'],
      ["big.md", 'doc: "big.md": larger than 300 KB (the limit of a document)'],
      ["utf16.md", 'doc: "utf16.md": is not UTF-8 text'],
      ["x.txt", 'doc: "x.txt": is not a .md file'],
    ];
    for (const [file, msg] of cases) {
      const e = await addItem(d, "a1", doc(file), cb).catch((x) => x);
      expect(e, file).toBeInstanceOf(QueueAddError);
      expect(e.status, file).toBe(400);
      expect(e.message, file).toBe(msg);
    }
    expect(await store.list()).toEqual([]);
    expect(noFolders()).toBe(true);
  });
  it("a document too slow to render (the real check, 2 s): 400, and nothing is stored", async () => {
    write("slow.md", "**a ".repeat(10_000));
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const e = await addItem(d, "a1", doc("slow.md"), cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect([e.status, e.message]).toEqual([400, "doc: too slow to render: make it shorter or simpler"]);
    expect(await store.list()).toEqual([]);
    expect(noFolders()).toBe(true);
  }, 30_000);
  it("the check gets the text of the file; a check that did not run refuses with 503", async () => {
    write("plan.md", "# Plan");
    const seen: string[] = [];
    const { d, store } = mk({
      rec: rec({ cwd: wt() }),
      docCheck: async (text) => { seen.push(text); return { ok: false, status: 503, error: "the check of the document did not run: try again" }; },
    });
    const e = await addItem(d, "a1", doc("plan.md"), cb).catch((x) => x);
    expect([e.status, e.message]).toEqual([503, "doc: the check of the document did not run: try again"]);
    expect(seen).toEqual(["# Plan"]);
    expect(await store.list()).toEqual([]);
    expect(noFolders()).toBe(true);
  });
});

describe("createdByOf", () => {
  const c = (level: Caller["level"]): Caller => ({ level, agentHeaders: true, agentId: "a1" });
  it("maps the caller", () => {
    expect(createdByOf(c("agent"), rec({ kind: "issue" }))).toEqual({ agentId: "a1", kind: "issue" });
    expect(createdByOf(c("lead"), rec())).toEqual({ agentId: "a1", kind: "lead" });
    expect(createdByOf(c("master"), rec({ kind: "fleet-master" }))).toEqual({ agentId: "a1", kind: "fleet-master" });
    expect(createdByOf(c("agent"), rec())).toEqual({ agentId: "a1", kind: "worker" });
    expect(createdByOf(c("agent"), null)).toEqual({ agentId: "a1", kind: "worker" });
    expect(() => createdByOf({ level: "agent", agentHeaders: true }, null)).toThrow("no agent id");
  });
});

describe("addItem with a rich part (html)", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const wt = () => join(root, "wt");
  const write = (rel: string, text: string | Buffer) => {
    const p = join(wt(), rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
  };
  const withCwd = () => (mkdirSync(wt(), { recursive: true }), mk)({ rec: rec({ cwd: wt() }) });
  const pageOf = (id: string) => join(root, "queue", "media", id, "page.html");
  const noFolders = () => !existsSync(join(root, "queue", "media")) || readdirSync(join(root, "queue", "media")).length === 0;
  const opts = [{ key: "A", label: "a" }, { key: "B", label: "b" }];
  const PAGE = `<style>.x{color:var(--ink-0)}</style><h2 class="x">Plan</h2><table><tr><td>1</td></tr></table>`;

  it("any kind carries one page: the item says so and the copy is in the queue's own store", async () => {
    write(".choibot/tickets/plan.html", PAGE);
    const { d, store } = withCwd();
    const c = await addItem(d, "a1", { kind: "choice", ...base, options: opts, html: { file: ".choibot/tickets/plan.html", height: 300 } }, cb);
    const q = await addItem(d, "a1", { kind: "question", ...base, html: { file: ".choibot/tickets/plan.html" } }, cb);
    expect((await store.get(c.id))!.html).toEqual({ bytes: Buffer.byteLength(PAGE), height: 300 });
    expect((await store.get(q.id))!.html).toEqual({ bytes: Buffer.byteLength(PAGE) });
    expect(readFileSync(pageOf(c.id), "utf8")).toBe(PAGE);
    expect(store.pagePath(c.id)).toBe(pageOf(c.id));
    // The ticket keeps its copy when the agent's file changes or goes.
    write(".choibot/tickets/plan.html", "<p>changed</p>");
    expect(readFileSync(pageOf(c.id), "utf8")).toBe(PAGE);
  });
  it("the TypeSafe ticket check gets the page text; a refusal writes no file and keeps no item", async () => {
    write(".choibot/tickets/plan.html", PAGE);
    const ticketCheck = vi.fn(async () => "Not added (TypeSafe check): x");
    const { d, store } = (mkdirSync(wt(), { recursive: true }), mk)({ rec: rec({ cwd: wt() }), ticketCheck });
    const e = await addItem(d, "a1", { kind: "choice", ...base, options: opts, html: { file: ".choibot/tickets/plan.html" } }, cb).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 409, message: "Not added (TypeSafe check): x" });
    expect(ticketCheck).toHaveBeenCalledWith({ kind: "choice", title: "t", body: "b", by: cb, page: PAGE });
    expect(await store.list()).toEqual([]);
    expect(noFolders()).toBe(true);
  });
  it("a pr item with screenshots and a page: both in the one folder", async () => {
    write(".choibot/previews/a-1.png", PNG);
    write("t.html", PAGE);
    const { d, store } = withCwd();
    const { id } = await addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" }, preview: { images: [".choibot/previews/a-1.png"] }, html: { file: "t.html" } }, cb);
    expect((await store.get(id))!).toMatchObject({ preview: { images: ["1.png"] }, html: { bytes: Buffer.byteLength(PAGE) } });
    expect(readdirSync(join(root, "queue", "media", id)).sort()).toEqual(["1.png", "page.html"]);
  });
  it("a refused page: 400 with the plain reason, no item and no folder", async () => {
    const { d, store } = withCwd();
    const bad: [string, string | Buffer, RegExp][] = [
      ["s.html", `<p>x</p><script>fetch("https://evil.example/")</script>`, /^html: <script> is not allowed: no script runs in a ticket page$/],
      ["h.html", `<img src="data:image/png;base64,AA" onerror="x()">`, /^html: the event handler "onerror"/],
      ["m.html", `<meta http-equiv="refresh" content="0;url=https://evil.example/">`, /^html: <meta> is not allowed/],
      ["big.html", `<p>${"a".repeat(300 * 1024)}</p>`, /^html: "big.html": larger than 300 KB \(the limit of a ticket page\)$/],
      ["bin.html", Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe]), /^html: the file is not UTF-8 text$/],
    ];
    for (const [name, text, re] of bad) {
      write(name, text);
      const e = await addItem(d, "a1", { kind: "question", ...base, html: { file: name } }, cb).catch((x) => x);
      expect(e).toBeInstanceOf(QueueAddError);
      expect(e.status).toBe(400);
      expect(e.message).toMatch(re);
    }
    expect(await store.list()).toEqual([]);
    expect(noFolders()).toBe(true);
  });
  it("the file has the boundary of an image: not outside the agent folder, not a symlink, not missing", async () => {
    writeFileSync(join(root, "secret.html"), "<p>secret</p>");
    const { d, store } = withCwd();
    symlinkSync(join(root, "secret.html"), join(wt(), "link.html"));
    for (const [file, re] of [["../secret.html", /outside the agent folder/], ["link.html", /outside the agent folder|is a symlink/], ["none.html", /not found/], [join(root, "secret.html"), /outside the agent folder/]] as const) {
      const e = await addItem(d, "a1", { kind: "question", ...base, html: { file } }, cb).catch((x) => x);
      expect(e).toBeInstanceOf(QueueAddError);
      expect(e.message).toMatch(re);
    }
    expect(await store.list()).toEqual([]);
    expect(noFolders()).toBe(true);
  });
  it("a refused page stops the add before any image is copied", async () => {
    write(".choibot/previews/a-1.png", PNG);
    write("s.html", "<script>1</script>");
    const { d } = withCwd();
    await expect(addItem(d, "a1", { kind: "pr", ...base, pr: { branch: "agent/x" }, preview: { images: [".choibot/previews/a-1.png"] }, html: { file: "s.html" } }, cb)).rejects.toThrow(/<script> is not allowed/);
    expect(noFolders()).toBe(true);
  });
  it("a second add for an open PR makes no item and leaves no folder", async () => {
    write("t.html", PAGE);
    const { d } = withCwd();
    const first = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 }, html: { file: "t.html" } }, cb);
    const again = await addItem(d, "a1", { kind: "pr", ...base, pr: { url: URL1 }, html: { file: "t.html" } }, cb);
    expect(again).toEqual({
      id: first.id, created: false,
      note: `An open ticket for this PR exists (${first.id}): this add made no ticket, and its page was not taken. To give it, withdraw ${first.id} (queue withdraw ${first.id}), then add the pr item again.`,
    });
    expect(readdirSync(join(root, "queue", "media"))).toEqual([first.id]);
  });
});

// A pin ticket (server/pages): the agent asks the person to keep one of its own widgets as a page.
describe("addItem: a pin ticket", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const ask = { kind: "question" as const, ...base, pin: { widget: "sales" } };

  it("stores the widget id when the check passes", async () => {
    const pinCheck = vi.fn(async () => null);
    const { d, store } = mk({ pinCheck });
    const { id } = await addItem(d, "a1", ask, cb);
    expect(pinCheck).toHaveBeenCalledWith("a1", "sales");
    expect(await store.get(id)).toMatchObject({ kind: "question", pin: { widget: "sales" }, blocking: true, status: "open" });
  });
  it("a question with no pin does not ask the check", async () => {
    const pinCheck = vi.fn(async () => null);
    const { d, store } = mk({ pinCheck });
    const { id } = await addItem(d, "a1", { kind: "question", ...base }, cb);
    expect(pinCheck).not.toHaveBeenCalled();
    expect((await store.get(id))!.pin).toBeUndefined();
  });
  it("a pin ticket needs a widget of the agent", async () => {
    const { d, store } = mk({ pinCheck: async () => 'no widget "sales" in your widget folder' });
    const e = await addItem(d, "a1", ask, cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 400, message: 'no widget "sales" in your widget folder' });
    expect(await store.list()).toEqual([]);
  });
  it("a pinned widget cannot be asked again", async () => {
    const { d, store } = mk({ pinCheck: async () => ALREADY_PAGE });
    expect(ALREADY_PAGE).toBe("This widget is already a page.");
    const e = await addItem(d, "a1", ask, cb).catch((x) => x);
    expect(e).toMatchObject({ status: 409, message: ALREADY_PAGE });
    expect(await store.list()).toEqual([]);
  });
  it("refuses when the check fails or is not there", async () => {
    const thrown = mk({ pinCheck: async () => { throw new Error("pin list unreadable"); } });
    await expect(addItem(thrown.d, "a1", ask, cb)).rejects.toThrow("pin list unreadable");
    expect(await thrown.store.list()).toEqual([]);
    const none = mk();
    const e = await addItem(none.d, "a1", ask, cb).catch((x) => x);
    expect(e).toMatchObject({ status: 503 });
    expect(await none.store.list()).toEqual([]);
  });
});

describe("addItem files (files for the user to save)", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const wt = () => join(root, "wt");
  const write = (rel: string, data: string | Buffer) => {
    const p = join(wt(), rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, data);
  };
  const q = (...files: string[]) => ({ kind: "question" as const, title: "The video", body: "The MP4 of the post.", files: files.map((file) => ({ file })) });
  const noFolders = () => !existsSync(join(root, "queue", "media")) || readdirSync(join(root, "queue", "media")).length === 0;
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.from([0xff, 0x00, 0xfe])]);

  it("stores each name and size in the item and a copy of the bytes beside it (0600), by index", async () => {
    write("out/My post.mp4", MP4);
    write("notes.pdf", "%PDF-1.7");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const { id, created } = await addItem(d, "a1", q("out/My post.mp4", "notes.pdf"), cb);
    expect(created).toBe(true);
    expect((await store.get(id))!.files).toEqual([{ name: "My_post.mp4", bytes: MP4.length }, { name: "notes.pdf", bytes: 8 }]);
    expect(readdirSync(join(root, "queue", "media", id, "files")).sort()).toEqual(["0", "1"]);
    expect(readFileSync(store.filePath(id, 0)).equals(MP4)).toBe(true);
    expect(readFileSync(store.filePath(id, 1), "utf8")).toBe("%PDF-1.7");
    expect(statSync(store.filePath(id, 0)).mode & 0o777).toBe(0o600);
  });
  it("the copy does not change when the agent's file changes or goes", async () => {
    write("post.mp4", MP4);
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const { id } = await addItem(d, "a1", q("post.mp4"), cb);
    writeFileSync(join(wt(), "post.mp4"), "other");
    expect(readFileSync(store.filePath(id, 0)).equals(MP4)).toBe(true);
    rmSync(join(wt(), "post.mp4"));
    expect(readFileSync(store.filePath(id, 0)).equals(MP4)).toBe(true);
  });
  it("goes with a document and with screenshots in one ticket; a removed item takes its files with it", async () => {
    write("plan.md", "# Plan");
    write("shot.png", PNG);
    write("post.mp4", MP4);
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const a = await addItem(d, "a1", { kind: "doc", title: "t", body: "b", doc: { file: "plan.md" }, files: [{ file: "post.mp4" }] }, cb);
    expect(await store.get(a.id)).toMatchObject({ doc: { name: "plan.md" }, files: [{ name: "post.mp4" }] });
    const b = await addItem(d, "a1", { kind: "preview", title: "t", body: "b", preview: { images: ["shot.png"] }, files: [{ file: "post.mp4" }] }, cb);
    expect(readdirSync(join(root, "queue", "media", b.id)).sort()).toEqual(["1.png", "files"]);
    await store.withItem(b.id, () => store.remove(b.id));
    expect(existsSync(join(root, "queue", "media", b.id))).toBe(false);
  });
  it("each refused file: 400 \"files.<n>: <reason>\", and nothing is stored (not the files before it either)", async () => {
    mkdirSync(wt(), { recursive: true });
    writeFileSync(join(root, "secret.bin"), "secret");
    write("ok.mp4", MP4);
    symlinkSync(join(wt(), "ok.mp4"), join(wt(), "in-link.mp4"));
    symlinkSync(join(root, "secret.bin"), join(wt(), "out-link.mp4"));
    symlinkSync(root, join(wt(), "up"));
    mkdirSync(join(wt(), "dir.mp4"));
    execFileSync("ln", [join(wt(), "ok.mp4"), join(root, "hard.mp4")]);
    write("alone.mp4", MP4);
    write("empty.mp4", "");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const cases: [string[], string][] = [
      [["in-link.mp4"], 'files.0: "in-link.mp4": is a symlink'],
      [["alone.mp4", "out-link.mp4"], 'files.1: "out-link.mp4": outside the agent folder'],
      [["../secret.bin"], 'files.0: "../secret.bin": outside the agent folder'],
      [[join(root, "secret.bin")], `files.0: ${JSON.stringify(join(root, "secret.bin"))}: outside the agent folder`],
      [["up/secret.bin"], 'files.0: "up/secret.bin": outside the agent folder'],
      [["dir.mp4"], 'files.0: "dir.mp4": not a regular file'],
      [["ok.mp4"], 'files.0: "ok.mp4": has other hard links'],
      [["alone.mp4", "alone.mp4", "empty.mp4"], 'files.2: "empty.mp4": is empty'],
      [["gone.mp4"], 'files.0: "gone.mp4": not found'],
    ];
    for (const [files, msg] of cases) {
      const e = await addItem(d, "a1", q(...files), cb).catch((x) => x);
      expect(e, msg).toBeInstanceOf(QueueAddError);
      expect(e.status, msg).toBe(400);
      expect(e.message).toBe(msg);
      expect(noFolders(), msg).toBe(true);
    }
    expect(await store.list()).toEqual([]);
  });
  it("the size limit: 50 MB passes, one byte more is refused", async () => {
    write("max.bin", Buffer.alloc(FILE_MAX_BYTES, 1));
    write("big.bin", Buffer.alloc(FILE_MAX_BYTES + 1, 1));
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const { id } = await addItem(d, "a1", q("max.bin"), cb);
    expect((await store.get(id))!.files).toEqual([{ name: "max.bin", bytes: FILE_MAX_BYTES }]);
    expect(statSync(store.filePath(id, 0)).size).toBe(FILE_MAX_BYTES);
    const e = await addItem(d, "a1", q("big.bin"), cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e.message).toBe('files.0: "big.bin": larger than 50 MB (the limit of a file)');
    expect(readdirSync(join(root, "queue", "media"))).toEqual([id]);
  });
  it("the store's add fails: the copies are removed", async () => {
    write("post.mp4", MP4);
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    vi.spyOn(store, "add").mockRejectedValue(new Error("disk full"));
    await expect(addItem(d, "a1", q("post.mp4"), cb)).rejects.toThrow("disk full");
    expect(noFolders()).toBe(true);
  });

  const MB = 1024 * 1024;
  const NO_ROOM = (n: number, path: string, used: string, size: string) =>
    `files.${n}: ${JSON.stringify(path)}: no room: the files of all tickets may use 1 GB; ${used} are in use and this file has ${size}. ` +
    "Send a smaller file, or name its path in the body. Room comes back when old tickets with files go (30 days after their close).";

  it("the cap of all tickets' files: 507 with the sizes, and no copy of this add stays (the files before it count too)", async () => {
    write("a.bin", Buffer.alloc(MB, 1));
    write("b.bin", Buffer.alloc(MB, 2));
    write("c.bin", Buffer.alloc(1.5 * MB, 3));
    const { d, store } = mk({ rec: rec({ cwd: wt() }), filesMaxBytes: 3 * MB });
    const first = await addItem(d, "a1", q("a.bin"), cb);
    const e = await addItem(d, "a1", q("b.bin", "c.bin"), cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e.status).toBe(507);
    expect(e.message).toBe(NO_ROOM(1, "c.bin", "2.0 MB", "1.5 MB"));
    expect(readdirSync(join(root, "queue", "media"))).toEqual([first.id]);
    expect((await store.list()).map((i) => i.id)).toEqual([first.id]);
    // Exactly at the cap: room.
    write("d.bin", Buffer.alloc(2 * MB, 4));
    const { id } = await addItem(d, "a1", q("d.bin"), cb);
    expect((await store.get(id))!.files).toEqual([{ name: "d.bin", bytes: 2 * MB }]);
  });

  it("an add that waits past the limit for another copy: 503, and nothing is kept", async () => {
    write("post.mp4", MP4);
    const { d, store } = mk({ rec: rec({ cwd: wt() }), fileLockWaitMs: 50 });
    let release!: () => void;
    const holder = withFileLock(() => new Promise<void>((r) => { release = r; }));
    try {
      const e = await addItem(d, "a1", q("post.mp4"), cb).catch((x) => x);
      expect(e).toBeInstanceOf(QueueAddError);
      expect(e.status).toBe(503);
      expect(e.message).toBe("files.0: another ticket's files are being copied, and this add waited 0.05 s. Nothing was kept: run the same add again in a minute.");
      expect(noFolders()).toBe(true);
      expect(await store.list()).toEqual([]);
    } finally {
      release();
      await holder;
    }
    expect((await addItem(d, "a1", q("post.mp4"), cb)).created).toBe(true);
  });

  it("a pr add on an open PR ticket: no ticket, and a note that names the parts not taken", async () => {
    write("post.mp4", MP4);
    write("shot.png", PNG);
    write("t.html", "<p>The change.</p>");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const pr = { kind: "pr" as const, ...base, pr: { url: URL1 } };
    const first = await addItem(d, "a1", pr, cb);
    const plain = await addItem(d, "a1", pr, cb);
    expect(plain).toEqual({ id: first.id, created: false });
    expect(plain).not.toHaveProperty("note");
    const note = (what: string) =>
      `An open ticket for this PR exists (${first.id}): this add made no ticket, and its ${what} were not taken. To give them, withdraw ${first.id} (queue withdraw ${first.id}), then add the pr item again.`;
    expect(await addItem(d, "a1", { ...pr, files: [{ file: "post.mp4" }] }, cb)).toEqual({ id: first.id, created: false, note: note("files") });
    expect(await addItem(d, "a1", { ...pr, files: [{ file: "post.mp4" }], preview: { images: ["shot.png"] } }, cb))
      .toEqual({ id: first.id, created: false, note: note("files and screenshots") });
    expect(await addItem(d, "a1", { ...pr, files: [{ file: "post.mp4" }], preview: { images: ["shot.png"] }, html: { file: "t.html" } }, cb))
      .toEqual({ id: first.id, created: false, note: note("files, screenshots and page") });
    expect(noFolders()).toBe(true);
    expect((await store.list()).map((i) => i.id)).toEqual([first.id]);
  });
  it("a pr add on an open PR ticket copies no file: no 507 at the cap, the note", async () => {
    write("post.mp4", MP4);
    const { d, store } = mk({ rec: rec({ cwd: wt() }), filesMaxBytes: 1 });
    const pr = { kind: "pr" as const, ...base, pr: { url: URL1 } };
    const first = await addItem(d, "a1", pr, cb);
    const r = await addItem(d, "a1", { ...pr, files: [{ file: "post.mp4" }] }, cb);
    expect(r).toMatchObject({ id: first.id, created: false });
    expect(r.note).toContain("its files were not taken");
    expect(noFolders()).toBe(true);
    expect((await store.list()).map((i) => i.id)).toEqual([first.id]);
  });
});

// Strong protection: the console opens no path in the agent's folder; the helper reads each file
// as the agent and gives at most 8 MB in one answer.
describe("addItem files with strong protection (read through the helper)", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const wt = () => join(root, "wt");
  const asked: string[][] = [];
  // The helper's read-file verb: argv is -n -u #uid helper read-file <path> <max>.
  const fakeRun: Run = (_bin, args, _o, done) => {
    const [, , , , verb, path, max] = args;
    asked.push([verb, path, max]);
    if (verb !== "read-file") return done(new Error("exit 2"), Buffer.alloc(0), Buffer.from("choibot-agent-exec: unknown verb\n"));
    const data = readFileSync(path);
    if (data.length > Number(max)) return done(new Error("exit 1"), Buffer.alloc(0), Buffer.from(`choibot-agent-exec: read-file: larger than ${max} bytes\n`));
    done(null, data, Buffer.alloc(0));
  };
  beforeEach(() => {
    asked.length = 0;
    mkdirSync(wt(), { recursive: true });
    setCloneExec({ sudo: "/usr/bin/sudo", helper: "/x/choibot-agent-exec", uid: 4242 }, fakeRun);
  });
  afterEach(() => { setCloneExec(null); });
  const q = (...files: string[]) => ({ kind: "question" as const, title: "The video", body: "The MP4 of the post.", files: files.map((file) => ({ file })) });
  const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
  const mediaDirs = () => existsSync(join(root, "queue", "media")) ? readdirSync(join(root, "queue", "media")) : [];

  it("a copy that does not end in its turn is stopped: 503, no folder, the next add runs, and no late file comes", async () => {
    writeFileSync(join(wt(), "slow.bin"), Buffer.alloc(4096, 3));
    writeFileSync(join(wt(), "ok.bin"), Buffer.alloc(4096, 4));
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    // The read of slow.bin hangs (a slow or special file) until release().
    setCloneExec({ sudo: "/usr/bin/sudo", helper: "/x/choibot-agent-exec", uid: 4242 }, (bin, args, o, done) => {
      if (args[5] === join(wt(), "slow.bin")) { void held.then(() => fakeRun(bin, args, o, done)); return; }
      return fakeRun(bin, args, o, done);
    });
    const { d, store } = mk({ rec: rec({ cwd: wt() }), fileCopyMaxMs: 50 });
    const e = await addItem(d, "a1", q("slow.bin"), cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e.status).toBe(503);
    expect(e.message).toBe("files.0: the copy of this file did not end in 0.05 s, so it was stopped. Nothing was kept: " +
      "run the same add again; if it fails again, name the file's path in the body.");
    expect(mediaDirs()).toEqual([]);
    const next = await addItem(d, "a1", q("ok.bin"), cb); // the line is free while the read still hangs
    expect((await store.get(next.id))!.files).toEqual([{ name: "ok.bin", bytes: 4096 }]);
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(mediaDirs()).toEqual([next.id]);
    expect(readdirSync(join(root, "queue", "media", next.id, "files"))).toEqual(["0"]);
  });

  it("8 MB passes with the same bytes (0600); 8 MB and one byte is refused with the 8 MB text", async () => {
    const max = Buffer.alloc(FILE_HELPER_MAX_BYTES, 7);
    max.write("start", 0);
    max.write("end", FILE_HELPER_MAX_BYTES - 3);
    writeFileSync(join(wt(), "max.bin"), max);
    writeFileSync(join(wt(), "big.bin"), Buffer.alloc(FILE_HELPER_MAX_BYTES + 1, 1));
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    const { id } = await addItem(d, "a1", q("max.bin"), cb);
    expect(asked).toEqual([["read-file", join(wt(), "max.bin"), String(FILE_HELPER_MAX_BYTES)]]);
    expect((await store.get(id))!.files).toEqual([{ name: "max.bin", bytes: FILE_HELPER_MAX_BYTES }]);
    expect(sha(readFileSync(store.filePath(id, 0)))).toBe(sha(max));
    expect(statSync(store.filePath(id, 0)).mode & 0o777).toBe(0o600);
    const e = await addItem(d, "a1", q("big.bin"), cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e.status).toBe(400);
    expect(e.message).toBe('files.0: "big.bin": larger than 8 MB (the limit of a file on a console with strong protection)');
    expect(readdirSync(join(root, "queue", "media"))).toEqual([id]);
  });

  it("the cap of all tickets' files applies too", async () => {
    writeFileSync(join(wt(), "a.bin"), Buffer.alloc(FILE_HELPER_MAX_BYTES, 1));
    writeFileSync(join(wt(), "b.bin"), Buffer.alloc(1024 * 1024, 2));
    const { d } = mk({ rec: rec({ cwd: wt() }), filesMaxBytes: FILE_HELPER_MAX_BYTES + 1024 });
    const first = await addItem(d, "a1", q("a.bin"), cb);
    const e = await addItem(d, "a1", q("b.bin"), cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e.status).toBe(507);
    expect(e.message).toBe('files.0: "b.bin": no room: the files of all tickets may use 1 GB; 8.0 MB are in use and this file has 1.0 MB. ' +
      "Send a smaller file, or name its path in the body. Room comes back when old tickets with files go (30 days after their close).");
    expect(readdirSync(join(root, "queue", "media"))).toEqual([first.id]);
  });
});

// A site ticket (server/sites): the agent offers a folder of files; the console copies it into a
// new offered copy inside the request.
describe("addItem: a site ticket", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const wt = () => join(root, "wt");
  const put = (rel: string, data: string | Buffer) => {
    mkdirSync(join(wt(), "out", rel, ".."), { recursive: true });
    writeFileSync(join(wt(), "out", rel), data);
  };
  const sites = () => new SiteStore(join(root, "sites"));
  const copies = () => existsSync(join(root, "sites")) ? readdirSync(join(root, "sites")).filter((n) => n !== "log.jsonl") : [];
  const ask = (files: string[], replaces?: string) => ({
    kind: "site" as const, title: "Landing page", body: "The new landing page, ready to look at.",
    site: { dir: "out", files, ...(replaces ? { replaces } : {}) },
  });
  beforeEach(() => { mkdirSync(join(wt(), "out"), { recursive: true }); });

  it("copies the files into an offered copy; the ticket carries the summary and the answer names the site", async () => {
    put("index.html", "<p>Mail ann@example.com</p>");
    put("img/a.png", PNG);
    const store = sites();
    const { d, store: queue } = mk({ rec: rec({ cwd: wt(), label: "Shop front" }), sites: store });
    const r = await addItem(d, "a1", ask(["index.html", "img/a.png"]), cb);
    expect(r).toMatchObject({ created: true, site: expect.stringMatching(/^s[0-9a-z]{8}$/) });
    const site = (await store.get(r.site!))!;
    expect(site).toMatchObject({ state: "offered", title: "Landing page", agentId: "a1", agentName: "Shop front" });
    expect(readFileSync(join(store.filesDir(site), "img", "a.png"))).toEqual(PNG);
    expect(await queue.get(r.id)).toMatchObject({
      kind: "site", status: "open", blocking: false,
      site: { id: site.id, files: 2, names: ["index.html"], pictures: 1, warnings: [{ file: "index.html", kind: "email" }], checks: 1, topLinks: 0 },
    });
  });

  it("a refused copy: 400, no ticket, no part copy", async () => {
    put("index.html", "x");
    symlinkSync(join(wt(), "out", "index.html"), join(wt(), "out", "b.html"));
    const { d, store } = mk({ rec: rec({ cwd: wt() }), sites: sites() });
    const e = await addItem(d, "a1", ask(["index.html", "b.html"]), cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 400, message: 'site: "b.html": is a symlink' });
    const named = await addItem(d, "a1", ask(["about.html"]), cb).catch((x) => x);
    expect(named).toMatchObject({ status: 400, message: "site: The site has no index.html at the top of its folder." });
    expect(await store.list()).toEqual([]);
    expect(copies()).toEqual([]);
  });

  it("over the time limit: refused with the spec's words, no part copy", async () => {
    put("index.html", "x");
    put("a.css", "p{}");
    let t = 0;
    const { d, store } = mk({ rec: rec({ cwd: wt() }), sites: sites(), siteNow: () => (t += 40_000) });
    const e = await addItem(d, "a1", ask(["index.html", "a.css"]), cb).catch((x) => x);
    expect(e).toMatchObject({ status: 400, message: "site: The site is too large to copy." });
    expect(await store.list()).toEqual([]);
    expect(copies()).toEqual([]);
  });

  it("a new version names a kept site: its title rides on the ticket; any other id is refused before a copy", async () => {
    put("index.html", "v2");
    const store = sites();
    const old = await store.begin();
    await old.add("index.html", Buffer.from("v1"));
    const first = await old.finish({ title: "Shop", agentId: "a1", agentName: "Shop front", warnings: [] });
    const { d, store: queue } = mk({ rec: rec({ cwd: wt() }), sites: store });
    const offered = await addItem(d, "a1", ask(["index.html"], first.id), cb).catch((x) => x);
    expect(offered).toMatchObject({ status: 400, message: `site.replaces: ${first.id} is not a kept site` });
    await store.keep(first.id, "laptop");
    const r = await addItem(d, "a1", ask(["index.html"], first.id), cb);
    expect((await queue.get(r.id))!.site).toMatchObject({ replaces: first.id, replacesTitle: "Shop" });
    expect((await store.get(r.site!))!.replaces).toBe(first.id);
    const none = await addItem(d, "a1", ask(["index.html"], "s99999999"), cb).catch((x) => x);
    expect(none).toMatchObject({ status: 400, message: "site.replaces: s99999999 is not a kept site" });
    expect(copies().sort()).toEqual([first.id, r.site!].sort());
  });

  it("no sites store: 503 and no read", async () => {
    put("index.html", "x");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    expect(await addItem(d, "a1", ask(["index.html"]), cb).catch((x) => x)).toMatchObject({ status: 503, message: "site tickets are not available on this console" });
    expect(await store.list()).toEqual([]);
  });

  it("the queue store fails: the offered copy is deleted", async () => {
    put("index.html", "x");
    const { d, store } = mk({ rec: rec({ cwd: wt() }), sites: sites() });
    vi.spyOn(store, "add").mockRejectedValueOnce(new Error("disk full"));
    await expect(addItem(d, "a1", ask(["index.html"]), cb)).rejects.toThrow("disk full");
    expect(copies()).toEqual([]);
  });

  it("with strong protection each file is read as the agent", async () => {
    put("index.html", "<h1>x</h1>");
    put("css/a.css", "p{}");
    const asked: string[] = [];
    setCloneExec({ sudo: "/usr/bin/sudo", helper: "/x/choibot-agent-exec", uid: 4242 }, (_bin, args, _o, done) => {
      asked.push(`${args[4]} ${args[5]} ${args[6]}`);
      done(null, readFileSync(args[5]!), Buffer.alloc(0));
    });
    try {
      const store = sites();
      const { d } = mk({ rec: rec({ cwd: wt() }), sites: store });
      const r = await addItem(d, "a1", ask(["index.html", "css/a.css"]), cb);
      expect(asked).toEqual([`read-file ${join(wt(), "out", "index.html")} 5242880`, `read-file ${join(wt(), "out", "css", "a.css")} 5242880`]);
      expect(readFileSync(join(store.filesDir((await store.get(r.site!))!), "css", "a.css"), "utf8")).toBe("p{}");
    } finally {
      setCloneExec(null);
    }
  });
});

// A live example (server/sites): a folder on a ticket of another kind, copied as a site's into an
// offered copy. The item carries its id and file count; the copy goes with a ticket that is not made.
describe("addItem: a live example", () => {
  const cb = { agentId: "a1", kind: "worker" as const };
  const wt = () => join(root, "wt");
  const put = (rel: string, data: string | Buffer) => {
    mkdirSync(join(wt(), rel, ".."), { recursive: true });
    writeFileSync(join(wt(), rel), data);
  };
  const sites = () => new SiteStore(join(root, "sites"));
  const copies = () => existsSync(join(root, "sites")) ? readdirSync(join(root, "sites")).filter((n) => n !== "log.jsonl") : [];
  const noFolders = () => !existsSync(join(root, "queue", "media")) || readdirSync(join(root, "queue", "media")).length === 0;
  const live = (files: string[]) => ({ dir: "demo", files });
  const q = (files: string[]) => ({ kind: "question" as const, title: "Which motion?", body: "Open the example, then answer.", live: live(files) });

  it("copies the folder into an offered copy with the ticket's title; the item carries its id and file count", async () => {
    put("demo/index.html", "<p>x</p>");
    put("demo/app.js", "1");
    const store = sites();
    const { d, store: queue } = mk({ rec: rec({ cwd: wt(), label: "Motion" }), sites: store });
    const r = await addItem(d, "a1", q(["index.html", "app.js"]), cb);
    expect(r).toEqual({ id: r.id, created: true });
    const item = (await queue.get(r.id))!;
    expect(item).toMatchObject({ kind: "question", status: "open", live: { id: expect.stringMatching(/^s[0-9a-z]{8}$/), files: 2 } });
    expect(item.site).toBeUndefined();
    const copy = (await store.get(item.live!.id))!;
    expect(copy).toMatchObject({ state: "offered", title: "Which motion?", agentId: "a1", agentName: "Motion" });
    expect(readFileSync(join(store.filesDir(copy), "app.js"), "utf8")).toBe("1");
  });

  it("a refused copy: 400 with the live prefix, no ticket, no part copy, no media folder", async () => {
    put("demo/about.html", "x");
    put("clip.mp4", "mp4");
    const { d, store } = mk({ rec: rec({ cwd: wt() }), sites: sites() });
    const e = await addItem(d, "a1", { ...q(["about.html"]), files: [{ file: "clip.mp4" }] }, cb).catch((x) => x);
    expect(e).toBeInstanceOf(QueueAddError);
    expect(e).toMatchObject({ status: 400, message: "live: The site has no index.html at the top of its folder." });
    expect(await store.list()).toEqual([]);
    expect(copies()).toEqual([]);
    expect(noFolders()).toBe(true);
  });

  it("no sites store: 503 before any read, as a site ticket", async () => {
    put("demo/index.html", "x");
    const { d, store } = mk({ rec: rec({ cwd: wt() }) });
    expect(await addItem(d, "a1", q(["index.html"]), cb).catch((x) => x)).toMatchObject({ status: 503, message: LIVE_EXAMPLE_OFF });
    expect(LIVE_EXAMPLE_OFF).toBe("live examples are not available on this console");
    expect(await store.list()).toEqual([]);
  });

  it("the queue store fails: the copy and the media folder are deleted", async () => {
    put("demo/index.html", "x");
    put("clip.mp4", "mp4");
    const { d, store } = mk({ rec: rec({ cwd: wt() }), sites: sites() });
    vi.spyOn(store, "add").mockRejectedValueOnce(new Error("disk full"));
    await expect(addItem(d, "a1", q(["index.html"]), cb)).rejects.toThrow("disk full");
    await expect(addItem(d, "a1", { ...q(["index.html"]), files: [{ file: "clip.mp4" }] }, cb)).resolves.toMatchObject({ created: true });
    vi.spyOn(store, "add").mockRejectedValueOnce(new Error("disk full"));
    await expect(addItem(d, "a1", { ...q(["index.html"]), files: [{ file: "clip.mp4" }] }, cb)).rejects.toThrow("disk full");
    const items = await store.list();
    expect(copies()).toEqual([items[0]!.live!.id]);
    expect(readdirSync(join(root, "queue", "media"))).toEqual([items[0]!.id]);
  });

  it("a pr add on an open PR ticket makes no copy; the note names the live example", async () => {
    put("demo/index.html", "x");
    const { d, store } = mk({ rec: rec({ cwd: wt() }), sites: sites() });
    const pr = { kind: "pr" as const, title: "t", body: "b", pr: { url: URL1 } };
    const first = await addItem(d, "a1", pr, cb);
    const r = await addItem(d, "a1", { ...pr, live: live(["index.html"]) }, cb);
    expect(r).toEqual({ id: first.id, created: false,
      note: `An open ticket for this PR exists (${first.id}): this add made no ticket, and its live example was not taken. To give it, withdraw ${first.id} (queue withdraw ${first.id}), then add the pr item again.` });
    expect(copies()).toEqual([]);
    expect((await store.list()).map((i) => i.id)).toEqual([first.id]);
  });

  it("the store's own dedup after the copy: the copy goes", async () => {
    put("demo/index.html", "x");
    const { d, store } = mk({ rec: rec({ cwd: wt() }), sites: sites() });
    const pr = { kind: "pr" as const, title: "t", body: "b", pr: { url: URL1 } };
    vi.spyOn(store, "openPrId").mockResolvedValueOnce(null);
    vi.spyOn(store, "add").mockResolvedValueOnce({ id: "q00000001", created: false });
    const r = await addItem(d, "a1", { ...pr, live: live(["index.html"]) }, cb);
    expect(r).toMatchObject({ id: "q00000001", created: false });
    expect(copies()).toEqual([]);
  });
});
