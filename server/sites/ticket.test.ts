// server/sites/ticket.test.ts — the end of a site ticket: No, a withdraw or any other end deletes
// the offered copy; Keep and Replace do not; a kept site never goes.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../chief/queue/types.js";
import { openSiteIds, siteDropReason, watchSiteTickets } from "./ticket.js";
import { SiteStore } from "./store.js";

let dir: string, store: SiteStore;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sites-ticket-")); store = new SiteStore(join(dir, "sites")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const offer = async () => {
  const d = await store.begin();
  await d.add("index.html", Buffer.from("x"));
  return d.finish({ title: "T", agentId: "a1", agentName: "A", warnings: [] });
};
const ticket = (siteId: string, o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q00000001", kind: "site", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "r", area: "r",
  title: "T", body: "b", blocking: false, status: "open", createdAt: 1, updatedAt: 1, history: [], answerSeq: 0,
  site: { id: siteId, files: 1, bytes: 1, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 },
  ...o,
} as QueueItem);
const answered = (value: string) => ({ status: "answered" as const, answer: { value, by: "user" as const, via: "tab" as const, at: 2 } });

describe("the end of a site ticket", () => {
  it("why the copy goes: No, a withdraw, the agent gone; never while open, never after Keep or Replace", () => {
    expect(siteDropReason(ticket("s00000001"))).toBeNull();
    expect(siteDropReason(ticket("s00000001", { status: "snoozed" }))).toBeNull();
    expect(siteDropReason(ticket("s00000001", answered("keep")))).toBeNull();
    expect(siteDropReason(ticket("s00000001", answered("replace")))).toBeNull();
    expect(siteDropReason(ticket("s00000001", answered("no")))).toBe("no");
    expect(siteDropReason(ticket("s00000001", { status: "withdrawn" }))).toBe("withdrawn");
    expect(siteDropReason(ticket("s00000001", { status: "withdrawn", lastError: "agent-gone" }))).toBe("withdrawn: agent-gone");
    expect(siteDropReason({ ...ticket("s00000001", answered("no")), kind: "question" } as QueueItem)).toBeNull();
  });

  it("the hub listener deletes the offered copy on No; a kept site stays; other events are not read", async () => {
    const a = await offer();
    const b = await offer();
    await store.keep(b.id, "laptop");
    const on = watchSiteTickets(store);
    on({ type: "queue", item: ticket(a.id) });
    on({ type: "queue", item: ticket(b.id, answered("no")) });
    on({ type: "brain", updatedAt: 1, proposed: false });
    await vi.waitFor(async () => expect(await store.get(b.id)).toMatchObject({ state: "kept" }));
    expect(existsSync(join(store.root, a.id))).toBe(true);
    on({ type: "queue", item: ticket(a.id, answered("no")) });
    await vi.waitFor(() => expect(existsSync(join(store.root, a.id))).toBe(false));
    // A second event of the same closed ticket finds nothing to delete.
    on({ type: "queue", item: ticket(a.id, answered("no")) });
    expect(await store.get(b.id)).toMatchObject({ state: "kept" });
  });

  it("the open site tickets name the copies that the sweep at start keeps", async () => {
    const open = await offer();
    const orphan = await offer();
    const ids = openSiteIds([ticket(open.id), ticket(orphan.id, answered("no")), { ...ticket("s00000009"), kind: "question", site: undefined } as QueueItem]);
    expect([...ids]).toEqual([open.id]);
    expect(await store.sweep(ids)).toBe(1);
    expect(existsSync(join(store.root, open.id))).toBe(true);
    expect(existsSync(join(store.root, orphan.id))).toBe(false);
  });
});
