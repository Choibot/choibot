// src/lib/useIdeas.test.ts — the client of the user's ideas (server/chief/backlog): the list order,
// the routes and bodies of the writes, the words of a refusal, and the limit kept the same as the server's.
import { describe, expect, it, vi } from "vitest";
import { IDEA_MAX as SERVER_IDEA_MAX, type Idea } from "../../server/chief/backlog/ideas";
import { giveTicket } from "./queue";
import { NOT_SAVED } from "./work";
import { addIdea, fetchIdeas, giveIdea, IDEA_MAX, removeIdea, setIdea, withIdea, withoutIdea } from "./useIdeas";

const idea = (id: string, at: number, text = `idea ${id}`): Idea => ({ id, text, at, updatedAt: at });
type Call = { url: string; method: string; body: unknown };
function fake(status: number, body: unknown) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, deps: { fetch, storage: null } };
}
const down = { fetch: (async () => { throw new TypeError("network"); }) as unknown as typeof fetch, storage: null };

describe("IDEA_MAX", () => {
  it("is the server's limit (server/chief/backlog/ideas.ts): the field stops where the server does", () => {
    expect(IDEA_MAX).toBe(SERVER_IDEA_MAX);
  });
});

describe("withIdea / withoutIdea: the list order", () => {
  it("a new idea goes first: the newest first", () => {
    const list = [idea("i00000002", 20), idea("i00000001", 10)];
    expect(withIdea(list, idea("i00000003", 30)).map((x) => x.id)).toEqual(["i00000003", "i00000002", "i00000001"]);
  });
  it("a changed idea keeps its place (its first time) and gets its new text", () => {
    const list = [idea("i00000002", 20), idea("i00000001", 10)];
    const next = withIdea(list, { ...idea("i00000001", 10, "new words"), updatedAt: 99 });
    expect(next.map((x) => x.id)).toEqual(["i00000002", "i00000001"]);
    expect(next[1].text).toBe("new words");
  });
  it("withoutIdea drops that one only", () => {
    const list = [idea("i00000002", 20), idea("i00000001", 10)];
    expect(withoutIdea(list, "i00000002").map((x) => x.id)).toEqual(["i00000001"]);
    expect(withoutIdea(list, "i0000000z")).toEqual(list);
  });
});

describe("fetchIdeas", () => {
  it("404 (no backlog route) is no idea; 200 is the list; another failure rejects", async () => {
    expect(await fetchIdeas(fake(404, { error: "x" }).deps)).toEqual([]);
    const list = [idea("i00000001", 10)];
    expect(await fetchIdeas(fake(200, { ideas: list }).deps)).toEqual(list);
    await expect(fetchIdeas(fake(500, {}).deps)).rejects.toThrow();
  });
});

describe("the writes", () => {
  it("add, change, delete and give: their routes and bodies", async () => {
    const a = fake(200, { idea: idea("i00000001", 10, "x") });
    expect(await addIdea("x", a.deps)).toEqual({ ok: true, idea: idea("i00000001", 10, "x") });
    expect(a.calls).toEqual([{ url: "/api/backlog/ideas", method: "POST", body: { text: "x" } }]);
    const s = fake(200, { idea: idea("i00000001", 10, "y") });
    expect((await setIdea("i00000001", "y", s.deps)).ok).toBe(true);
    expect(s.calls).toEqual([{ url: "/api/backlog/ideas/i00000001", method: "POST", body: { text: "y" } }]);
    const r = fake(200, { ok: true });
    expect(await removeIdea("i00000001", r.deps)).toEqual({ ok: true });
    expect(r.calls).toEqual([{ url: "/api/backlog/ideas/i00000001", method: "DELETE", body: undefined }]);
    const g = fake(200, { item: { id: "w1" } });
    expect(await giveIdea("i00000001", "app", g.deps)).toEqual({ ok: true });
    expect(g.calls).toEqual([{ url: "/api/backlog/ideas/i00000001/give", method: "POST", body: { area: "app" } }]);
    const t = fake(200, { item: { id: "w1" } });
    expect(await giveTicket("q1", "app", t.deps)).toEqual({ ok: true });
    expect(t.calls).toEqual([{ url: "/api/backlog/tickets/q1/give", method: "POST", body: { area: "app" } }]);
  });
  it("a refusal of the server is said in its words, with a capital", async () => {
    expect(await addIdea("x", fake(400, { error: "there are 200 ideas: delete one first" }).deps)).toEqual({ ok: false, text: "There are 200 ideas: delete one first" });
    expect(await addIdea("x", fake(429, { error: "at most 30 changes a minute: try again soon" }).deps)).toEqual({ ok: false, text: "At most 30 changes a minute: try again soon" });
    expect(await giveIdea("i00000001", "gone", fake(404, { error: "no lead with this name" }).deps)).toEqual({ ok: false, text: "No lead with this name" });
    expect(await setIdea("i00000001", "y", fake(404, { error: "no idea with this id" }).deps)).toEqual({ ok: false, text: "No idea with this id" });
  });
  it("no answer, a 500 or a code word: Not saved — try again", async () => {
    expect(await addIdea("x", down)).toEqual({ ok: false, text: NOT_SAVED });
    expect(await addIdea("x", fake(500, { error: "the backlog could not be read or written" }).deps)).toEqual({ ok: false, text: NOT_SAVED });
    expect(await giveTicket("q1", "app", fake(409, { error: "not-gone-held" }).deps)).toEqual({ ok: false, text: NOT_SAVED });
    expect(await giveIdea("i00000001", "app", down)).toEqual({ ok: false, text: NOT_SAVED });
  });
  it("an unpaired device gets the pairing sentence", async () => {
    const r = await addIdea("x", fake(403, { error: "pair-required", userAuth: "log" }).deps);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.text).toMatch(/^Changing the backlog needs a paired device/);
  });
  it("a delete of an idea that is gone already is done", async () => {
    expect(await removeIdea("i00000001", fake(404, { error: "no idea with this id" }).deps)).toEqual({ ok: true });
  });
});
