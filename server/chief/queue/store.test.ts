import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sortOpen } from "./priority.js";
import type { QueueItem } from "./types.js";
import { QueueStore, type NewItem } from "./store.js";
import { configureMask } from "../../secrets/mask.js";
import { SecretStore, secretsDirOf } from "../../secrets/store.js";

const PR_URL = "https://github.com/example-org/app-shop/pull/3";
const pr = (o: Partial<NewItem> = {}): NewItem => ({
  kind: "pr", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app-shop", area: "app-shop",
  title: "PR #3", body: "", blocking: false, pr: { url: PR_URL, number: 3 }, ...o,
});
const local = (repo: string, branch: string): NewItem =>
  pr({ repo, area: repo, pr: { local: { repo, branch } } });
const choice = (o: Partial<NewItem> = {}): NewItem => ({
  kind: "choice", agentId: "a2", createdBy: { agentId: "a2", kind: "worker" }, repo: "app-shop", area: "app-shop",
  title: "Pick", body: "b", blocking: true, choice: { options: [{ key: "A", label: "a" }, { key: "B", label: "b" }] }, ...o,
});

let root: string;
let qdir: string;
let clock: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chief-queue-store-"));
  qdir = join(root, "queue");
  clock = 1_000_000;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const mkStore = (opts: ConstructorParameters<typeof QueueStore>[1] = {}) =>
  new QueueStore(qdir, { now: () => clock, log: () => {}, ...opts });

// Set the status of an item the way later tasks do: under its item lock.
async function setStatus(s: QueueStore, id: string, status: QueueItem["status"], extra: Partial<QueueItem> = {}) {
  await s.withItem(id, async () => {
    const it = await s.get(id);
    if (!it) throw new Error("missing");
    await s.write({ ...it, status, ...extra });
  });
}

describe("QueueStore.add", () => {
  it("makes a new open item: id q + 8 base36, answerSeq 0, empty history, file 0600", async () => {
    const s = mkStore();
    const r = await s.add(choice());
    expect(r.created).toBe(true);
    expect(r.id).toMatch(/^q[0-9a-z]{8}$/);
    const it = await s.get(r.id);
    expect(it).toMatchObject({ id: r.id, status: "open", history: [], answerSeq: 0, createdAt: clock, updatedAt: clock, title: "Pick" });
    const file = join(qdir, `${r.id}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(qdir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(it);
  });

  it("store-owned fields win over the input", async () => {
    const s = mkStore();
    const sneaky = { ...choice(), id: "qzzzzzzzz", status: "answered", answerSeq: 7, history: [{}] } as unknown as NewItem;
    const r = await s.add(sneaky);
    expect(r.id).not.toBe("qzzzzzzzz");
    expect(await s.get(r.id)).toMatchObject({ status: "open", answerSeq: 0, history: [] });
  });

  it("two concurrent adds of one PR URL (relay and agent) give one item", async () => {
    const s = mkStore();
    const [a, b] = await Promise.all([
      s.add(pr({ createdBy: { agentId: "a1", kind: "relay" } })),
      s.add(pr({ createdBy: { agentId: "a1", kind: "worker" } })),
    ]);
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    expect(await s.list()).toHaveLength(1);
  });

  it("a snoozed item with that URL blocks a new one like an open one", async () => {
    const s = mkStore();
    const a = await s.add(pr());
    await setStatus(s, a.id, "snoozed", { snoozedUntil: clock + 60_000 });
    expect(await s.add(pr())).toEqual({ id: a.id, created: false });
    expect(await s.list()).toHaveLength(1);
  });

  it.each(["answered", "auto", "undone", "withdrawn"] as const)("an %s item with that URL does not block a new one", async (status) => {
    const s = mkStore();
    const a = await s.add(pr());
    await setStatus(s, a.id, status);
    const b = await s.add(pr());
    expect(b.created).toBe(true);
    expect(b.id).not.toBe(a.id);
    expect(await s.list()).toHaveLength(2);
  });

  it("dedups a local pr by repo + branch", async () => {
    const s = mkStore();
    const a = await s.add(local("choibot", "agent/x"));
    expect(await s.add(local("choibot", "agent/x"))).toEqual({ id: a.id, created: false });
    expect((await s.add(local("choibot", "agent/y"))).created).toBe(true);
    expect((await s.add(local("other", "agent/x"))).created).toBe(true);
    expect((await s.add(pr())).created).toBe(true);
    expect(await s.list()).toHaveLength(4);
  });

  it("never dedups non-pr items", async () => {
    const s = mkStore();
    const a = await s.add(choice());
    const b = await s.add(choice());
    expect(b.created).toBe(true);
    expect(b.id).not.toBe(a.id);
  });

  it("draws a new id when newId returns one that is taken", async () => {
    const ids = ["qaaaaaaaa", "qaaaaaaaa", "qbbbbbbbb"];
    const s = mkStore({ newId: () => ids.shift()! });
    expect((await s.add(choice())).id).toBe("qaaaaaaaa");
    expect((await s.add(choice())).id).toBe("qbbbbbbbb");
    expect(await s.list()).toHaveLength(2);
  });

  it("emits onChange once per created item, with its file on disk; onChange can call withItem without deadlock", async () => {
    const seen: { item: QueueItem; onDisk: boolean; viaLock: Promise<QueueItem | null> }[] = [];
    const s: QueueStore = mkStore({
      onChange: (item) => {
        seen.push({
          item, onDisk: existsSync(join(qdir, `${item.id}.json`)),
          viaLock: s.withItem(item.id, () => s.get(item.id)),
        });
      },
    });
    const r = await s.add(choice());
    expect(seen).toHaveLength(1);
    expect(seen[0].item).toMatchObject({ id: r.id, status: "open", answerSeq: 0 });
    expect(seen[0].onDisk).toBe(true);
    expect(await seen[0].viaLock).toEqual(seen[0].item);
    // a dedup hit writes nothing and emits nothing
    const p = await s.add(pr());
    await s.add(pr());
    expect(seen.map((x) => x.item.id)).toEqual([r.id, p.id]);
  });

  it("a throwing onChange does not fail the add (logged)", async () => {
    const log = vi.fn();
    const s = mkStore({ onChange: () => { throw new Error("hub down"); }, log });
    const r = await s.add(choice());
    expect(r.created).toBe(true);
    expect(await s.get(r.id)).not.toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("hub down"));
  });
});

describe("QueueStore item lock and writes", () => {
  it("withItem serializes two writers on one item", async () => {
    const s = mkStore();
    const { id } = await s.add(choice());
    const bump = () => s.withItem(id, async () => {
      const it = (await s.get(id))!;
      await new Promise((r) => setTimeout(r, 10));
      await s.write({ ...it, answerSeq: it.answerSeq + 1 });
    });
    await Promise.all([bump(), bump()]);
    expect((await s.get(id))!.answerSeq).toBe(2);
  });

  it("write sets updatedAt and calls onChange", async () => {
    const onChange = vi.fn();
    const s = mkStore({ onChange });
    const { id } = await s.add(choice());
    onChange.mockClear();
    clock += 5_000;
    await s.withItem(id, async () => {
      const it = (await s.get(id))!;
      await s.write({ ...it, status: "answered" });
    });
    const saved = await s.get(id);
    expect(saved).toMatchObject({ status: "answered", updatedAt: clock, createdAt: clock - 5_000 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(saved);
  });

  it("write sets updatedAt on the caller's object only after the file is written", async () => {
    const onChange = vi.fn();
    const s = mkStore({ onChange });
    const { id } = await s.add(choice());
    onChange.mockClear();
    const it = (await s.get(id))!;
    clock += 5_000;
    // a dir where the tmp file must go makes the write fail (works as any user)
    mkdirSync(join(qdir, `${id}.json.tmp-${process.pid}`));
    await expect(s.withItem(id, () => s.write(it))).rejects.toThrow();
    expect(it.updatedAt).toBe(clock - 5_000);
    expect(onChange).not.toHaveBeenCalled();
    rmSync(join(qdir, `${id}.json.tmp-${process.pid}`), { recursive: true });
    await s.withItem(id, () => s.write(it));
    expect(it.updatedAt).toBe(clock);
  });

  it("remove deletes the item file", async () => {
    const s = mkStore();
    const { id } = await s.add(choice());
    await s.withItem(id, () => s.remove(id));
    expect(await s.get(id)).toBeNull();
    expect(await s.list()).toEqual([]);
  });

  it("remove also deletes the item's media folder", async () => {
    const s = mkStore();
    const { id } = await s.add(choice());
    const other = await s.add(choice());
    for (const i of [id, other.id]) { mkdirSync(join(qdir, "media", i), { recursive: true }); writeFileSync(join(qdir, "media", i, "1.png"), "x"); }
    await s.withItem(id, () => s.remove(id));
    expect(existsSync(join(qdir, "media", id))).toBe(false);
    expect(existsSync(join(qdir, "media", other.id, "1.png"))).toBe(true);
  });

  it("add takes a pre-assigned id, and refuses one that is taken or malformed", async () => {
    const s = mkStore();
    expect(await s.add(choice(), { id: "q12345678" })).toEqual({ id: "q12345678", created: true });
    expect((await s.get("q12345678"))!.id).toBe("q12345678");
    await expect(s.add(choice(), { id: "q12345678" })).rejects.toThrow(/taken/);
    await expect(s.add(choice(), { id: "../x" })).rejects.toThrow(/bad queue item id/);
  });

  it("refuses a path-like id", async () => {
    const s = mkStore();
    expect(await s.get("../x")).toBeNull();
    const it = { ...(await s.get((await s.add(choice())).id))!, id: "../evil" };
    await expect(s.write(it)).rejects.toThrow(/bad queue item id/);
    await expect(s.remove("../evil")).rejects.toThrow(/bad queue item id/);
  });
});

// At start: the media folders of crashed adds (no item file) go; every item keeps its own.
describe("QueueStore.sweepOrphans", () => {
  it("keeps the folder of each item in any state (also a bad file) and a folder of less than 10 min; removes an older one with no item file; leaves other names", async () => {
    const lines: string[] = [];
    const s = mkStore({ log: (l) => lines.push(l) });
    expect(await s.sweepOrphans()).toBe(0); // no media folder yet
    const open = (await s.add(choice({ files: [{ name: "a.mp4", bytes: 1 }] }))).id;
    const answered = (await s.add(choice())).id;
    await setStatus(s, answered, "answered", { closedAt: clock });
    const closed = (await s.add(choice({ files: [{ name: "b.pdf", bytes: 1 }] }))).id;
    await setStatus(s, closed, "withdrawn", { closedAt: clock - 29 * 86_400_000 });
    const shared = (await s.add({ ...choice(), kind: "doc", doc: { name: "d.md", bytes: 1 } })).id;
    await setStatus(s, shared, "answered", { closedAt: clock, share: { docId: "d1", link: "https://x/d1", at: clock, device: "phone", checked: true } });
    const bad = "qbad00000";
    writeFileSync(join(qdir, `${bad}.json`), "{ torn");
    const orphans = ["qorphan01", "qorphan02"];
    const young = "qorphan03"; // no item file yet: an add in progress (also of a second process)
    const kept = [open, answered, closed, shared, bad, young];
    for (const id of [...kept, ...orphans]) {
      mkdirSync(join(qdir, "media", id, "files"), { recursive: true });
      writeFileSync(join(qdir, "media", id, "files", "0"), "x");
    }
    // Folder ages on the store's clock (in seconds): 11 min old goes; 9 min old stays.
    for (const id of [...kept, ...orphans]) utimesSync(join(qdir, "media", id), (clock - 11 * 60_000) / 1000, (clock - 11 * 60_000) / 1000);
    utimesSync(join(qdir, "media", young), (clock - 9 * 60_000) / 1000, (clock - 9 * 60_000) / 1000);
    mkdirSync(join(qdir, "media", "not-an-id"));
    writeFileSync(join(qdir, "media", "Q12345678"), "x");
    expect(await s.sweepOrphans()).toBe(2);
    for (const id of kept) expect(existsSync(join(qdir, "media", id, "files", "0")), id).toBe(true);
    for (const id of orphans) expect(existsSync(join(qdir, "media", id)), id).toBe(false);
    expect(existsSync(join(qdir, "media", "not-an-id"))).toBe(true);
    expect(existsSync(join(qdir, "media", "Q12345678"))).toBe(true);
    expect(lines).toEqual(["queue: removed 2 media folder(s) with no ticket (crashed adds)"]);
    expect(await s.sweepOrphans()).toBe(0);
    expect(lines).toHaveLength(1); // no line when nothing goes
  });
});

describe("QueueStore.list (Review Focus 2)", () => {
  it("is empty when the dir does not exist yet", async () => {
    expect(await mkStore().list()).toEqual([]);
  });

  it("skips a torn or hand-edited file, logs it once, and returns the good items", async () => {
    const log = vi.fn();
    const s = mkStore({ log });
    const a = await s.add(choice());
    clock += 1;
    const b = await s.add(pr());
    writeFileSync(join(qdir, "qbad00000.json"), "{tor");
    writeFileSync(join(qdir, "qbad00001.json"), JSON.stringify({ id: "qbad00001", title: "hand-edited" }));
    writeFileSync(join(qdir, "qbad00002.json"), JSON.stringify({ ...(await s.get(a.id)), id: "qother000" }));
    writeFileSync(join(qdir, `${a.id}.json.tmp-123`), "{half");
    writeFileSync(join(qdir, "notes.txt"), "x");
    expect((await s.list()).map((i) => i.id)).toEqual([a.id, b.id]);
    expect(await s.list()).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(3);
    expect(log.mock.calls.flat().join("\n")).toMatch(/qbad00000\.json/);
    expect(await s.get("qbad00000")).toBeNull();
    expect(await s.get("qbad00002")).toBeNull();
  });
});

describe("QueueStore shape guard (Review Focus 2)", () => {
  // Plant queue/<id>.json: a valid stored item of `kind`, with `patch` on top
  // (an undefined value drops the field).
  async function plant(s: QueueStore, id: string, kind: "pr" | "choice", patch: Record<string, unknown>) {
    const src = (await s.add(kind === "pr" ? pr({ pr: { url: `${PR_URL}0`, number: 30 } }) : choice())).id;
    const base = JSON.parse(readFileSync(join(qdir, `${src}.json`), "utf8")) as Record<string, unknown>;
    rmSync(join(qdir, `${src}.json`));
    writeFileSync(join(qdir, `${id}.json`), JSON.stringify({ ...base, id, ...patch }));
  }

  it("an open pr item with \"pr\": {} is skipped (logged) and a later pr add still works", async () => {
    const log = vi.fn();
    const s = mkStore({ log });
    await plant(s, "qbad00001", "pr", { pr: {} });
    expect(await s.list()).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("qbad00001.json"));
    const r = await s.add(pr());
    expect(r.created).toBe(true);
    expect((await s.add(pr())).id).toBe(r.id);
  });

  it("a doc item keeps the name and the size of its document; one with no document, or a document that is not name and size, is skipped (logged)", async () => {
    const log = vi.fn();
    const s = mkStore({ log });
    const doc: NewItem = { ...choice(), kind: "doc", choice: undefined, blocking: false, doc: { name: "notes.md", bytes: 8 } };
    const a = await s.add(doc);
    expect((await s.get(a.id))?.doc).toEqual({ name: "notes.md", bytes: 8 });
    await plant(s, "qbad00003", "choice", { kind: "doc", choice: undefined });
    await plant(s, "qbad00004", "choice", { kind: "doc", choice: undefined, doc: { name: "a.md" } });
    await plant(s, "qbad00005", "choice", { kind: "doc", choice: undefined, doc: "x" });
    await plant(s, "qbad00006", "choice", { kind: "doc", choice: undefined, doc: { name: "a.md", bytes: -1 } });
    expect((await s.list()).map((i) => i.id)).toEqual([a.id]);
    for (const id of ["qbad00003", "qbad00004", "qbad00005", "qbad00006"]) expect(log).toHaveBeenCalledWith(expect.stringContaining(`${id}.json`));
  });
  it("the text of a doc item is a file beside its media (media/<id>/doc.md); remove deletes it", async () => {
    const s = mkStore();
    const { id } = await s.add({ ...choice(), kind: "doc", choice: undefined, blocking: false, doc: { name: "notes.md", bytes: 8 } });
    expect(s.docPath(id)).toBe(join(qdir, "media", id, "doc.md"));
    expect(() => s.docPath("../evil")).toThrow(/bad queue item id/);
    mkdirSync(join(qdir, "media", id), { recursive: true });
    writeFileSync(s.docPath(id), "# Notes\n");
    expect(await s.docText(id)).toBe("# Notes\n");
    await s.withItem(id, () => s.remove(id));
    expect(existsSync(s.docPath(id))).toBe(false);
    expect(await s.docText(id)).toBeNull();
  });

  it("a bad telegram field is skipped (logged); the good item still lists with its card id", async () => {
    const log = vi.fn();
    const s = mkStore({ log });
    const a = await s.add(choice());
    await setStatus(s, a.id, "open", { telegram: { cardMessageId: 101 } });
    await plant(s, "qbad00002", "choice", { telegram: { mediaMessageIds: 5 } });
    expect((await s.list()).map((i) => [i.id, i.telegram?.cardMessageId])).toEqual([[a.id, 101]]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("qbad00002.json"));
  });

  it("an old snoozed file with no backlog field loads, and wakes when due", async () => {
    const s = mkStore();
    const until = clock + 3_600_000;
    // The file as a console before the backlog wrote it: written by hand, no `backlog` key.
    mkdirSync(qdir, { recursive: true, mode: 0o700 });
    writeFileSync(join(qdir, "qold00001.json"), JSON.stringify({
      id: "qold00001", kind: "choice", status: "snoozed", snoozedUntil: until,
      agentId: "a2", createdBy: { agentId: "a2", kind: "worker" }, repo: "app-shop", area: "app-shop",
      title: "Pick", body: "b", createdAt: 1, updatedAt: 1, blocking: true,
      choice: { options: [{ key: "A", label: "a" }, { key: "B", label: "b" }] }, history: [], answerSeq: 0,
    }));
    const [it] = await s.list();
    expect(it).toMatchObject({ id: "qold00001", status: "snoozed", snoozedUntil: until });
    expect("backlog" in it!).toBe(false);
    expect(sortOpen(await s.list(), until - 1)).toEqual([]);
    expect(sortOpen(await s.list(), until).map((i) => i.id)).toEqual(["qold00001"]);
  });

  it("a ticket with the backlog mark loads; one whose mark is not { at: number } is skipped like a torn file", async () => {
    const log = vi.fn();
    const s = mkStore({ log });
    await plant(s, "qheld0001", "choice", { status: "snoozed", backlog: { at: 5 } });
    await plant(s, "qbad00007", "choice", { status: "snoozed", backlog: "x" });
    await plant(s, "qbad00008", "choice", { status: "snoozed", backlog: { at: "5" } });
    await plant(s, "qbad00009", "choice", { status: "snoozed", backlog: null });
    expect((await s.list()).map((i) => [i.id, i.backlog])).toEqual([["qheld0001", { at: 5 }]]);
    for (const id of ["qbad00007", "qbad00008", "qbad00009"]) expect(log).toHaveBeenCalledWith(expect.stringContaining(`${id}.json`));
    expect(log).toHaveBeenCalledTimes(3);
  });

  it("a \"pr\": \"x\" file does not break list() + sortOpen", async () => {
    const s = mkStore();
    const a = await s.add(pr());
    await plant(s, "qbad00003", "pr", { pr: "x" });
    expect(sortOpen(await s.list(), clock).map((i) => i.id)).toEqual([a.id]);
  });

  it.each<[string, "pr" | "choice", Record<string, unknown>]>([
    ["pr null", "pr", { pr: null }],
    ["pr without pr", "pr", { pr: undefined }],
    ["pr url not a string", "pr", { pr: { url: 5, number: 3 } }],
    ["pr number missing", "pr", { pr: { url: PR_URL } }],
    ["local pr without branch", "pr", { pr: { local: { repo: "r" } } }],
    ["local pr null", "pr", { pr: { local: null } }],
    ["telegram null", "choice", { telegram: null }],
    ["cardMessageId a string", "choice", { telegram: { cardMessageId: "1" } }],
    ["mediaMessageIds with a string", "choice", { telegram: { mediaMessageIds: [1, "2"] } }],
    ["extraMessageIds not an array", "choice", { telegram: { extraMessageIds: 5 } }],
    ["extraMessageIds with a string", "choice", { telegram: { extraMessageIds: [1, "2"] } }],
    ["postFailed a string", "choice", { telegram: { postFailed: "yes" } }],
    ["renderHash a number", "choice", { telegram: { renderHash: 5 } }],
    ["autoMessageId a string", "choice", { telegram: { autoMessageId: "9" } }],
    ["autoCleared a string", "choice", { telegram: { autoCleared: "yes" } }],
    ["mediaFailed a string", "choice", { telegram: { mediaFailed: "yes" } }],
    ["choice without choice", "choice", { choice: undefined }],
    ["choice options not an array", "choice", { choice: { options: "x" } }],
    ["choice option key a number", "choice", { choice: { options: [{ key: 1, label: "a" }] } }],
    ["choice option null", "choice", { choice: { options: [null] } }],
    ["history with null", "choice", { history: [null] }],
    ["answer a string", "choice", { answer: "B" }],
    ["delivery null", "choice", { delivery: null }],
    ["withdrawal without msgId", "choice", { withdrawal: { state: "pending", attempts: 0 } }],
    ["recommend ruleIds not an array", "choice", { recommend: { value: "A", why: "w", ruleIds: "r", by: "m", at: 1 } }],
    ["createdBy null", "choice", { createdBy: null }],
  ])("skips an item with %s", async (_name, kind, patch) => {
    const log = vi.fn();
    const s = mkStore({ log });
    await plant(s, "qbad00004", kind, patch);
    expect(await s.list()).toEqual([]);
    expect(await s.get("qbad00004")).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("keeps an item with every optional field set as later tasks write them", async () => {
    const s = mkStore();
    const ans = { value: "B", text: "t", by: "user" as const, via: "tab" as const, at: 2, ruleIds: ["r_abcde"], confidence: 0.9 };
    const full = await s.add(choice({
      closedAt: 9, snoozedUntil: 8, lastError: "agent-gone",
      recommend: { value: "A", why: "w", ruleIds: ["r_abcde"], by: "fleet-master", at: 1 },
      answer: ans, delivery: { msgId: "q-1", state: "held", deliverAfter: 3, attempts: 1, lastError: "x", at: 4 },
      withdrawal: { msgId: "q-w1", state: "pending", attempts: 0, afterMsgId: "q-1" },
      telegram: { cardMessageId: 1, mediaMessageIds: [2, 3], extraMessageIds: [4], awaiting: "changes", postFailed: true, renderHash: "ab12", autoMessageId: 5, autoCleared: true, mediaFailed: true },
    }));
    await setStatus(s, full.id, "answered", { history: [ans], answerSeq: 1 });
    const checked = await s.add(pr({ pr: { url: PR_URL, number: 3, checks: "success", mergeable: "MERGEABLE" } }));
    const loc = await s.add(pr({ pr: { local: { repo: "choibot", branch: "agent/x", aheadAtAdd: true } } }));
    const prev = await s.add({ ...choice({ choice: undefined }), kind: "preview", preview: { images: ["a.png"], url: "https://x.dev" } });
    const q = await s.add({ ...choice({ choice: undefined }), kind: "question" });
    expect((await s.list()).map((i) => i.id).sort()).toEqual([full.id, checked.id, loc.id, prev.id, q.id].sort());
  });
});

describe("QueueStore: the mask of secrets", () => {
  const V = "fake-rpc-value-0001";
  const TOKEN = "[secret HELIUS_RPC_URL]";
  let secrets: string;
  beforeEach(async () => {
    secrets = secretsDirOf(mkdtempSync(join(process.env.CHIEF_DATA_DIR ?? tmpdir(), "queue-store-secrets-")));
    await new SecretStore(secrets).add({ name: "HELIUS_RPC_URL", value: V, by: "device:Test phone" });
  });
  afterEach(() => configureMask(null));
  const withValue = (): NewItem => choice({
    title: `Use ${V}?`, body: `The key ${V} works.`,
    choice: { options: [{ key: "A", label: `Keep ${V}`, detail: `It is ${V}` }, { key: "B", label: "Drop it" }] },
    preview: { images: [], url: `https://rpc.example/?key=${V}` },
  });

  it("add masks the title, the body, the option texts and the preview address; the file and the event have the token", async () => {
    configureMask(secrets);
    const events: QueueItem[] = [];
    const s = mkStore({ onChange: (i) => events.push(i) });
    const { id } = await s.add(withValue());
    const file = readFileSync(join(qdir, `${id}.json`), "utf8");
    expect(file).not.toContain(V);
    expect(await s.get(id)).toMatchObject({
      title: `Use ${TOKEN}?`, body: `The key ${TOKEN} works.`,
      choice: { options: [{ key: "A", label: `Keep ${TOKEN}`, detail: `It is ${TOKEN}` }, { key: "B", label: "Drop it" }] },
      preview: { url: `https://rpc.example/?key=${TOKEN}` },
    });
    expect(JSON.stringify(events)).not.toContain(V);
  });

  it("add masks the note of a secret ticket (a save copies it to Settings), keeps the name, and cuts a note that the token makes long", async () => {
    configureMask(secrets);
    const s = mkStore();
    const ask = (note: string): NewItem => ({ ...choice({ choice: undefined }), kind: "question", secret: { name: "NEW_KEY", note } });
    const { id } = await s.add(ask(`Like ${V}`));
    expect(readFileSync(join(qdir, `${id}.json`), "utf8")).not.toContain(V);
    expect((await s.get(id))!.secret).toEqual({ name: "NEW_KEY", note: `Like ${TOKEN}` });
    // 100 + 19 characters: in the limit of 120; with the token, 123: the store's limit cuts it.
    const long = await s.add(ask(`${"x".repeat(100)}${V}`));
    expect((await s.get(long.id))!.secret!.note).toBe(`${"x".repeat(100)}${TOKEN}`.slice(0, 120));
  });

  it("write masks a recommendation and the master's answer, never the user's own answer", async () => {
    configureMask(secrets);
    const s = mkStore();
    const { id } = await s.add(choice());
    await setStatus(s, id, "open", { recommend: { value: "A", why: `It uses ${V}`, ruleIds: [], by: "fleet-master", at: 1 } });
    expect((await s.get(id))!.recommend!.why).toBe(`It uses ${TOKEN}`);
    await setStatus(s, id, "auto", { answer: { value: "A", text: `Auto ${V}`, by: "master", via: "cli", at: 2 } });
    expect((await s.get(id))!.answer!.text).toBe(`Auto ${TOKEN}`);
    await setStatus(s, id, "answered", { answer: { value: "other", text: `My own ${V}`, by: "user", via: "tab", at: 3 } });
    expect((await s.get(id))!.answer!.text).toBe(`My own ${V}`);
  });

  it("with the mask off, add and write store the item as given", async () => {
    const s = mkStore();
    const input = withValue();
    const { id } = await s.add(input);
    const it = (await s.get(id))!;
    expect(it).toEqual({ ...input, id, createdAt: clock, updatedAt: clock, status: "open", history: [], answerSeq: 0 });
    const recommend = { value: "A", why: `It uses ${V}`, ruleIds: [], by: "fleet-master", at: 1 };
    const answer = { value: "A", text: `Auto ${V}`, by: "master" as const, via: "cli" as const, at: 2 };
    await setStatus(s, id, "auto", { recommend, answer });
    expect(await s.get(id)).toEqual({ ...it, status: "auto", recommend, answer });
  });
});
