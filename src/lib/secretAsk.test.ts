// src/lib/secretAsk.test.ts — the page's side of a secret ticket: the one POST of a save (its body,
// and error texts that never quote the value), the save from the field (emptied when the server
// took it), the link between the field and the buttons outside it (two facts, never the value),
// and no storage or draft for the value in the files of the ticket.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { bindSecretField, postSecret, pressSecretSave, saveFromField, secretFieldFacts, type SecretSave } from "./secretAsk";

const VALUE = "example-value";
const item = { id: "q1", kind: "question", secret: { name: "WEATHER_API_KEY" } } as QueueItem;
const reply = (status: number, body: unknown, json = true) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => { if (!json) throw new Error(`not JSON: ${VALUE}`); return body; } }) as Response;

describe("postSecret: the one POST of a save", () => {
  it("sends the value to the ticket's own route: {value}, or {value, replace: true}", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return reply(200, item); }) as never;
    expect(await postSecret("q1", VALUE, false, fetcher)).toEqual({ ok: true, item });
    expect(await postSecret("q/1", VALUE, true, fetcher)).toEqual({ ok: true, item });
    expect(calls.map((c) => [c.url, c.init.method, JSON.parse(String(c.init.body))])).toEqual([
      ["/api/queue/q1/secret", "POST", { value: VALUE }],
      ["/api/queue/q%2F1/secret", "POST", { value: VALUE, replace: true }],
    ]);
  });

  it("a refusal gives the server's own text; a failed request a fixed text: never the value", async () => {
    const r409 = await postSecret("q1", VALUE, false, (async () => reply(409, { error: "nameInUse" })) as never);
    expect(r409).toEqual({ ok: false, status: 409, error: "nameInUse" });
    const answered = await postSecret("q1", VALUE, false, (async () => reply(409, { error: "already answered", item })) as never);
    expect(answered).toEqual({ ok: false, status: 409, error: "already answered", item });
    const results: SecretSave[] = [
      r409, answered,
      await postSecret("q1", VALUE, false, (async () => reply(502, null, false)) as never),
      await postSecret("q1", VALUE, false, (async () => { throw new Error(`refused: ${VALUE}`); }) as never),
    ];
    expect(results[2]).toEqual({ ok: false, status: 502, error: "Saving the secret failed (HTTP 502)" });
    expect(results[3]).toEqual({ ok: false, status: 0, error: "The console did not answer" });
    for (const r of results) expect(JSON.stringify(r)).not.toContain(VALUE);
  });
});

describe("saveFromField: the value is read one time, and the field is emptied after the save", () => {
  it("an empty field gets the focus, and nothing is sent", async () => {
    const el = { value: "", focus: vi.fn() };
    const onSave = vi.fn();
    expect(await saveFromField(el, false, onSave)).toBe("empty");
    expect(el.focus).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  });
  it("a save the server took empties the field; a refusal keeps the text for a new try", async () => {
    const el = { value: VALUE, focus: vi.fn() };
    const refused = vi.fn(async (): Promise<SecretSave> => ({ ok: false, status: 409, error: "nameInUse" }));
    expect(await saveFromField(el, false, refused)).toEqual({ ok: false, status: 409, error: "nameInUse" });
    expect(refused).toHaveBeenCalledWith(VALUE, false);
    expect(el.value).toBe(VALUE);
    const took = vi.fn(async (): Promise<SecretSave> => ({ ok: true, item }));
    expect(await saveFromField(el, true, took)).toEqual({ ok: true, item });
    expect(took).toHaveBeenCalledWith(VALUE, true);
    expect(el.value).toBe("");
  });
});

describe("the link between the field and the buttons outside it", () => {
  it("a press goes to the field on screen; with no field, nothing happens", () => {
    const press = vi.fn();
    expect(pressSecretSave("q1")).toBe(false);
    const link = bindSecretField("q1", press);
    link.set({ filled: true });
    expect(pressSecretSave("q1")).toBe(true);
    expect(press).toHaveBeenCalledOnce();
    link.end();
    expect(pressSecretSave("q1")).toBe(false);
    expect(secretFieldFacts("q1")).toEqual({ filled: false, inUse: false });
    // An old link that ends after a new one leaves the new one.
    const old = bindSecretField("q1", press);
    const next = bindSecretField("q1", vi.fn());
    old.end();
    expect(pressSecretSave("q1")).toBe(true);
    next.end();
    expect(pressSecretSave("q1")).toBe(false);
  });
  it("the same ticket in two fields: the facts are per field; the press and s go to the field with text, typed in last", () => {
    const queue = vi.fn();
    const card = vi.fn();
    const q = bindSecretField("q2", queue);
    const c = bindSecretField("q2", card);
    q.set({ inUse: true });
    c.set({ inUse: true });
    // Text in the first field: the button is on, and the press goes there, not to the empty field bound last.
    q.set({ filled: true });
    expect(secretFieldFacts("q2")).toEqual({ filled: true, inUse: true });
    pressSecretSave("q2");
    expect([queue.mock.calls.length, card.mock.calls.length]).toEqual([1, 0]);
    // Text in both: the field typed in last.
    c.set({ filled: true });
    pressSecretSave("q2");
    expect([queue.mock.calls.length, card.mock.calls.length]).toEqual([1, 1]);
    c.set({ filled: false });
    pressSecretSave("q2");
    expect([queue.mock.calls.length, card.mock.calls.length]).toEqual([2, 1]);
    // The field with text goes: the other field's own facts stay (empty), and the press goes to it.
    q.end();
    expect(secretFieldFacts("q2")).toEqual({ filled: false, inUse: true });
    pressSecretSave("q2");
    expect([queue.mock.calls.length, card.mock.calls.length]).toEqual([2, 2]);
    // The empty field goes, the one with text stays: the button stays on.
    const q2 = bindSecretField("q2", queue);
    q2.set({ filled: true });
    c.end();
    expect(secretFieldFacts("q2")).toEqual({ filled: true, inUse: false });
    q2.end();
    expect(secretFieldFacts("q2")).toEqual({ filled: false, inUse: false });
    expect(pressSecretSave("q2")).toBe(false);
  });
  it("holds two facts only: the link takes no value", () => {
    const link = bindSecretField("q3", vi.fn());
    // @ts-expect-error The link has no place for a value.
    link.set({ value: VALUE });
    link.end();
    const src = readFileSync(new URL("./secretAsk.ts", import.meta.url), "utf8");
    expect(src).toContain("export type FieldFacts = { filled: boolean; inUse: boolean };");
  });
});

describe("no storage and no draft for the value", () => {
  it("the files of the ticket use no browser storage, no draft store and no state for the value", () => {
    for (const f of ["./secretAsk.ts", "../components/SecretAsk.tsx"]) {
      // The code only: the comments name what the file does not do.
      const src = readFileSync(new URL(f, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect(src, f).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|[Dd]raft/);
    }
    const ui = readFileSync(new URL("../components/SecretAsk.tsx", import.meta.url), "utf8");
    // The field is not controlled: no value prop and no state that holds it.
    expect(ui).not.toMatch(/\svalue=\{/);
    expect(ui).toContain('defaultValue=""');
    expect(ui).not.toMatch(/useState\(""\)|useState<string/);
  });
});
