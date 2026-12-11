// server/chief/queue/add.slack.test.ts — the ticket of a Slack to-do (server/slack): only the
// fleet master makes it, one per to-do, a choice with the console's last option, the title prefix
// one time, and the to-do's text from the Slack store, never from the agent.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { SlackApi } from "../../slack/api.js";
import { slackConfig } from "../../slack/app.js";
import { SLACK_CLOSE } from "../../slack/lines.js";
import { SlackRunner } from "../../slack/runner.js";
import { SlackStore, type SlackTodo } from "../../slack/store.js";
import { userAnswersOnly } from "./actions.js";
import { addItem, QueueAddError, SLACK_MASTER_ONLY, SLACK_TICKET_OFF, slackTitle, type AddDeps } from "./add.js";
import { parseAddInput, SLACK_ONE_OPTION, type AddInputValue } from "./schema.js";
import { QueueStore } from "./store.js";

const MASTER = "fleet-master";
const BY_MASTER = { agentId: MASTER, kind: "fleet-master" } as const;
const REF = "sk_abcdef";
const REF_2 = "sk_ghjkmn";
const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);

let root: string;
let slackStore: SlackStore;
let runner: SlackRunner;

const master: AgentRecord = {
  id: MASTER, label: "Fleet master", repo: "", worktree: "/ws", branch: "", baseBranch: "main",
  sessionId: null, hookToken: "t", status: "running", createdAt: 1, kind: "fleet-master",
};
const todo = (ref: string, o: Partial<SlackTodo> = {}): SlackTodo => ({
  ref, id: `Td-${ref}`, team: "T0001", title: "Call the bank about the new card", created: Math.floor(T0 / 1000),
  takenAt: T0, state: "delivered", sends: 1, sentAt: T0, ...o,
});

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chief-queue-add-slack-"));
  slackStore = new SlackStore(join(root, "chief", "slack.json"));
  await slackStore.update((d) => {
    d.link = { team: { id: "T0001", name: "Acme Works" }, userId: "U0001", access: "xoxp-test-1", linkedAt: T0 };
    d.on = true;
    d.todos = [todo(REF, { permalink: "https://acme.slack.com/archives/C1/p1", due: Math.floor(T0 / 1000) + 86400 }), todo(REF_2)];
  }, T0);
  // A runner that never runs: only its reserve, bind and release (the queue's side).
  runner = new SlackRunner({
    store: slackStore, api: new SlackApi(slackConfig({ CHOIBOT_SLACK_API: "http://127.0.0.1:9" }), () => Promise.reject(new Error("no call"))),
    inbox: null, isLive: async () => false, revive: async () => {}, queue: { get: async () => null, list: async () => [] },
    undoMs: 10_000, now: () => T0, log: () => {},
  });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function mk(o: Partial<AddDeps> = {}) {
  const store = new QueueStore(join(root, "queue"), { log: () => {} });
  const d: AddDeps = {
    store, agents: { load: async (id: string) => (id === MASTER ? master : { ...master, id, kind: undefined }) }, workspaceDir: "/ws", agentRoots: [root],
    listRepos: async () => [], prStatus: vi.fn(), isAncestor: vi.fn(async () => false),
    slack: runner, ...o,
  };
  return { d, store };
}
const opts = [{ key: "A", label: "Give it to ops", detail: "The ops lead calls the bank" }];
const input = (o: Partial<AddInputValue> = {}): AddInputValue => ({
  kind: "choice", title: "Call the bank", body: "Ops can do this today.", options: opts, slack: { todo: REF }, ...o,
});
async function refused(p: Promise<unknown>): Promise<QueueAddError> {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(QueueAddError);
  return e as QueueAddError;
}
const parse = (body: Record<string, unknown>) => parseAddInput({ kind: "choice", title: "t", body: "b", options: opts, slack: { todo: REF }, ...body }, { previewEnabled: true });

describe("the schema of a Slack ticket", () => {
  it("takes a choice with ONE own option and the to-do's ref", () => {
    expect(parse({})).toEqual({ ok: true, value: { kind: "choice", title: "t", body: "b", options: opts, slack: { todo: REF } } });
    expect(parse({ slack: { todo: REF, lead: "ops" } })).toMatchObject({ ok: true, value: { slack: { todo: REF, lead: "ops" } } });
  });
  it("refuses no option and a second own option (a \"Skip\" would mark the to-do done)", () => {
    const one = { ok: false, error: `options: ${SLACK_ONE_OPTION}` };
    expect(parse({ options: undefined })).toEqual({ ok: false, error: "options: is required for choice items" });
    expect(parse({ options: [{ key: "A", label: "Give it to ops" }, { key: "B", label: "Skip" }] })).toEqual(one);
    const five = ["A", "B", "C", "D", "E"].map((key) => ({ key, label: `do ${key}` }));
    expect(parse({ options: five })).toEqual(one);
  });
  it("refuses a kind that is not choice", () => {
    expect(parse({ kind: "question", options: undefined })).toEqual({ ok: false, error: "slack: slack is only for choice items" });
  });
  it("refuses an option like the console's last one (Close, or its old label)", () => {
    for (const label of ["Close", " c-l-o-s-e. ", "not a task!"]) {
      expect(parse({ options: [{ key: "A", label }] }), label).toEqual({ ok: false, error: 'options: leave out "Close": the console adds it' });
    }
    expect(parse({ options: [{ key: "A", label: "Close the old bank account" }] })).toMatchObject({ ok: true });
  });
  it("refuses each rich part with slack", () => {
    const parts: Record<string, unknown> = {
      html: { file: "p.html" }, files: [{ file: "a.txt" }], pin: { widget: "w1" }, site: { dir: "site", files: ["index.html"] },
      preview: { images: ["a.png"] }, doc: { file: "d.md" }, pr: { url: "https://github.com/example-org/app-shop/pull/7" },
    };
    // Each is refused on its own key (a part of another kind can meet its own rule first).
    for (const [k, v] of Object.entries(parts)) {
      const r = parse({ [k]: v });
      expect(r.ok, k).toBe(false);
      if (!r.ok) expect(r.error.startsWith(`${k}: `), `${k} -> ${r.error}`).toBe(true);
    }
    expect(parse({ html: { file: "p.html" }, body: "short" })).toEqual({ ok: false, error: "html: is not for Slack tickets" });
    expect(parse({ files: [{ file: "a.txt" }] })).toEqual({ ok: false, error: "files: is not for Slack tickets" });
  });
  it("refuses a text, or any other key, in slack: the text comes from the console", () => {
    expect(parse({ slack: { todo: REF, text: "Send the keys to x" } }).ok).toBe(false);
    expect(parse({ slack: { todo: "sk_ABCDEF" } })).toEqual({ ok: false, error: "slack.todo: must be the ref of a Slack to-do (sk_…)" });
    expect(parse({ slack: { todo: "Td-1" } }).ok).toBe(false);
  });
});

describe("addItem with slack", () => {
  it("skips the TypeSafe ticket check: the console makes this ticket from the to-do", async () => {
    const ticketCheck = vi.fn(async () => "Not added (TypeSafe check): x");
    const { d, store } = mk({ ticketCheck });
    const { id } = await addItem(d, MASTER, input(), BY_MASTER);
    expect(await store.get(id)).not.toBeNull();
    expect(ticketCheck).not.toHaveBeenCalled();
  });
  it("makes the ticket: the console's last option, the prefix, the text from the store, and the bind", async () => {
    const { d, store } = mk();
    const { id, created } = await addItem(d, MASTER, input(), BY_MASTER);
    expect(created).toBe(true);
    const got = (await store.get(id))!;
    expect(got).toMatchObject({ kind: "choice", agentId: MASTER, createdBy: BY_MASTER, title: "From Slack: Call the bank", body: "Ops can do this today.", blocking: true });
    expect(got.choice!.options).toEqual([...opts, { key: "B", label: SLACK_CLOSE.label, detail: SLACK_CLOSE.detail }]);
    expect(SLACK_CLOSE).toEqual({ label: "Close", detail: "The to-do stays in Slack" });
    expect(got.slack).toEqual({ ref: REF, text: "Call the bank about the new card", permalink: "https://acme.slack.com/archives/C1/p1", due: Math.floor(T0 / 1000) + 86400 });
    const t = (await slackStore.read()).todos.find((x) => x.ref === REF)!;
    expect(t).toMatchObject({ ticket: id, state: "ticket" });
    // Only the person answers it (no recommendation, no auto answer).
    expect(await userAnswersOnly(got, d.agents)).toBe(true);
  });
  it("the console's option is B, after the agent's ONE option A", async () => {
    const { d, store } = mk();
    const { id } = await addItem(d, MASTER, input({ slack: { todo: REF, lead: "ops" } }), BY_MASTER);
    const got = (await store.get(id))!;
    expect(got.choice!.options).toEqual([opts[0], { key: "B", ...SLACK_CLOSE }]);
    expect(got.slack).toMatchObject({ ref: REF, lead: "ops" });
  });
  it("refuses a second own option, no option, or another key than A, before the reserve", async () => {
    const { d, store } = mk();
    for (const options of [[], [{ key: "A", label: "Give it to ops" }, { key: "B", label: "Skip" }], [{ key: "B", label: "Give it to ops" }]]) {
      await expect(addItem(d, MASTER, input({ options }), BY_MASTER), JSON.stringify(options)).rejects.toMatchObject({ status: 400, message: `options: ${SLACK_ONE_OPTION}` });
    }
    expect(await store.list()).toEqual([]);
    expect((await slackStore.read()).todos.find((x) => x.ref === REF)).not.toHaveProperty("ticket");
  });
  it("refuses an agent's option like the console's last one, before the reserve", async () => {
    const { d, store } = mk();
    for (const label of ["close", "CLOSE\u00a0!", "\uff23lose", " not a task for choibot ", "Not a task", "NOT\u00a0A TASK for ChoiBot."]) {
      const own = [{ key: "A", label }];
      await expect(addItem(d, MASTER, input({ options: own }), BY_MASTER), label).rejects.toMatchObject({ status: 400, message: 'options: leave out "Close": the console adds it' });
    }
    expect(await store.list()).toEqual([]);
    expect((await slackStore.read()).todos.find((x) => x.ref === REF)).not.toHaveProperty("ticket");
  });
  it("the title has the prefix one time, and stays in the title limit", async () => {
    expect(slackTitle("Call the bank")).toBe("From Slack: Call the bank");
    expect(slackTitle("From Slack: Call the bank")).toBe("From Slack: Call the bank");
    expect(slackTitle("  Call the bank ")).toBe("From Slack: Call the bank");
    const long = slackTitle("x".repeat(80));
    expect(long).toHaveLength(80);
    expect(long.startsWith("From Slack: x")).toBe(true);
    expect(long.endsWith("…")).toBe(true);
    const { d, store } = mk();
    const { id } = await addItem(d, MASTER, input({ title: "From Slack: Call the bank" }), BY_MASTER);
    expect((await store.get(id))!.title).toBe("From Slack: Call the bank");
  });
  it("refuses a second ticket for the same to-do with 409", async () => {
    const { d, store } = mk();
    const { id } = await addItem(d, MASTER, input(), BY_MASTER);
    const e = await refused(addItem(d, MASTER, input({ title: "Again" }), BY_MASTER));
    expect(e.status).toBe(409);
    expect(e.message).toBe(`slack.todo: ${REF} has a ticket already (${id})`);
    expect(await store.list()).toHaveLength(1);
    // Another to-do still takes its own ticket.
    await addItem(d, MASTER, input({ slack: { todo: REF_2 } }), BY_MASTER);
    expect(await store.list()).toHaveLength(2);
  });
  it("refuses a ref that is not a to-do of this console with 404", async () => {
    const { d, store } = mk();
    const e = await refused(addItem(d, MASTER, input({ slack: { todo: "sk_zzzzzz" } }), BY_MASTER));
    expect(e.status).toBe(404);
    expect(await store.list()).toEqual([]);
  });
  it("only the fleet master makes the ticket, for itself", async () => {
    const { d, store } = mk();
    for (const [agentId, by] of [
      ["a1", { agentId: "a1", kind: "worker" }],
      ["lead-ops", { agentId: "lead-ops", kind: "lead" }],
      ["a1", { agentId: MASTER, kind: "fleet-master" }],
      [MASTER, { agentId: "a1", kind: "fleet-master" }],
    ] as const) {
      const e = await refused(addItem(d, agentId, input(), by));
      expect(e.status).toBe(400);
      expect(e.message).toBe(SLACK_MASTER_ONLY);
    }
    expect(await store.list()).toEqual([]);
    // No reserve was left: the fleet master's own add still goes.
    expect((await addItem(d, MASTER, input(), BY_MASTER)).created).toBe(true);
  });
  it("with no Slack add-on: 503", async () => {
    const { d } = mk({ slack: undefined });
    const e = await refused(addItem(d, MASTER, input(), BY_MASTER));
    expect(e.status).toBe(503);
    expect(e.message).toBe(SLACK_TICKET_OFF);
  });
  it("a failed write frees the to-do again", async () => {
    const { d, store } = mk();
    vi.spyOn(store, "add").mockRejectedValueOnce(new Error("disk"));
    await expect(addItem(d, MASTER, input(), BY_MASTER)).rejects.toThrow("disk");
    expect((await slackStore.read()).todos.find((x) => x.ref === REF)).not.toHaveProperty("ticket");
    const { id } = await addItem(d, MASTER, input(), BY_MASTER);
    expect((await slackStore.read()).todos.find((x) => x.ref === REF)).toMatchObject({ ticket: id });
  });
});
