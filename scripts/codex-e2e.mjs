#!/usr/bin/env node
// scripts/codex-e2e.mjs — a Codex worker on a test instance with the made-up `codex`
// (server/agents/testdata/fake-codex.cjs): the sign-in, start, send, interrupt, a console restart,
// and the reattach of a turn that runs through the restart. Never the live console.
//
//   R=/tmp/chief-<name>
//   AGENT_HEADLESS=1 CODEX_EXECUTABLE=$PWD/server/agents/testdata/fake-codex.cjs scripts/chief-instance.sh up $R
//   (pair a device: docs of scripts/chief-instance.sh; write {"token": …} to $R/pair.json)
//   node scripts/codex-e2e.mjs $R
//
// It prints one line for each step, and exits 1 at the first step that fails.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const R = process.argv[2] ?? "";
if (!/^\/tmp\/chief-[A-Za-z0-9._-]+$/.test(R)) { console.error("usage: node scripts/codex-e2e.mjs /tmp/chief-<name>"); process.exit(2); }
const env = Object.fromEntries(readFileSync(join(R, "cli.env"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const B = env.B;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(B ?? "") || B.endsWith(":3100")) { console.error(`refusing: B=${B}`); process.exit(2); }
const token = JSON.parse(readFileSync(join(R, "pair.json"), "utf8")).token;
const home = join(R, "codex-home");
const repo = join(R, "ws", "demo");

const call = async (method, path, body) => {
  const r = await fetch(`${B}${path}`, {
    method, headers: { "x-choibot-user": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
let seq = 0;
const send = (id, text) => call("POST", `/api/agents/${id}/input`, { text, msgId: `e2e-${Date.now().toString(36)}-${++seq}` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(250);
  }
}
let n = 0;
async function step(name, fn) {
  n++;
  try { await fn(); console.log(`ok   ${n} ${name}`); }
  catch (e) { console.log(`FAIL ${n} ${name}: ${e.message}`); process.exit(1); }
}
const must = (c, why) => { if (!c) throw new Error(why); };
const thread = async (id) => JSON.stringify((await call("GET", `/api/agents/${id}/thread`)).body ?? {});
const agent = async (id) => (await call("GET", `/api/agents/${id}`)).body;
const calls = () => (existsSync(join(home, "fake-calls.jsonl")) ? readFileSync(join(home, "fake-calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const restart = () => execFileSync("scripts/chief-instance.sh", ["restart", R], {
  env: { ...process.env, AGENT_HEADLESS: "1", CODEX_EXECUTABLE: join(process.cwd(), "server/agents/testdata/fake-codex.cjs") }, stdio: ["ignore", "ignore", "inherit"],
});

let id = "";
await step("a new start: signed out", async () => {
  rmSync(join(home, "fake-approve"), { force: true });
  const r = await call("POST", "/api/accounts/default/logout", { tool: "codex" });
  must(r.status === 200, JSON.stringify(r));
  await call("POST", "/api/accounts/login/cancel", { tool: "codex" });
});
await step("Codex is on and not signed in", async () => {
  const v = (await call("GET", "/api/accounts/login?tool=codex")).body;
  must(v?.on === true && v.signedIn === false && v.state === "idle", JSON.stringify(v));
});
await step("the sign-in shows the link and the code", async () => {
  const v = (await call("POST", "/api/accounts/default/login", { tool: "codex" })).body;
  must(v?.state === "waiting" && new URL(v.url).host === "auth.openai.com" && v.code === "WXYZ-98765", JSON.stringify(v));
});
await step("the sign-in ends well and Codex is signed in", async () => {
  writeFileSync(join(home, "fake-approve"), "");
  await until("done", async () => (await call("GET", "/api/accounts/login?tool=codex")).body?.state === "done");
  const v = (await call("GET", "/api/accounts/login?tool=codex")).body;
  must(v.signedIn === true, JSON.stringify(v));
  must(!readFileSync(join(R, "log", "server.log"), "utf8").includes("WXYZ-98765"), "the code is in the server log");
});
await step("a Codex worker starts with no terminal", async () => {
  const r = await call("POST", "/api/agents", { repo, runtime: "codex", prompt: "" });
  must((r.status === 200 || r.status === 202) && typeof r.body?.id === "string", JSON.stringify(r));
  id = r.body.id;
  const a = await until("the worker is ready", async () => { const v = await agent(id); return v?.status === "idle" || v?.status === "running" ? v : null; }, 60_000);
  must(a.runtime === "codex" && a.host === "headless", JSON.stringify({ runtime: a.runtime, host: a.host }));
});
await step("a message gets its answer in the thread", async () => {
  const r = await send(id, "hello there");
  must(r.status === 200, JSON.stringify(r));
  await until("the answer", async () => (await thread(id)).includes("did: hello there"));
});
await step("the second turn resumes the Codex thread", async () => {
  await send(id, "second one");
  await until("the answer", async () => (await thread(id)).includes("did: second one"));
  const execs = calls().filter((c) => c.args[0] === "exec");
  must(execs.length >= 2 && execs.at(-1).args[1] === "resume", JSON.stringify(execs.at(-1)?.args));
});
await step("no key reaches the program", async () => {
  must(calls().every((c) => c.keys.length === 0), JSON.stringify(calls().map((c) => c.keys)));
});
await step("an interrupt ends a running turn", async () => {
  await send(id, "SLOW one");
  await until("running", async () => (await agent(id)).status === "running");
  const r = await call("POST", `/api/agents/${id}/interrupt`);
  must(r.status === 200, JSON.stringify(r));
  await until("not running", async () => (await agent(id)).status !== "running");
});
await step("the model changes", async () => {
  const r = await call("POST", `/api/agents/${id}/model`, { model: "gpt-6.2-sol" });
  must(r.status === 200, JSON.stringify(r));
  await send(id, "on the new model");
  await until("the answer", async () => (await thread(id)).includes("did: on the new model"));
  const last = calls().filter((c) => c.args[0] === "exec").at(-1).args;
  must(last.includes("gpt-6.2-sol"), JSON.stringify(last));
});
let before = 0;
await step("a turn that runs keeps running through a console restart", async () => {
  await send(id, "SLOW two");
  await until("running", async () => (await agent(id)).status === "running");
  before = calls().filter((c) => c.args[0] === "exec").length;
  restart();
  const a = await until("the agent after the restart", async () => { const v = await agent(id); return v?.id === id ? v : null; }, 60_000);
  must(a.host === "headless" && a.runtime === "codex", JSON.stringify({ host: a.host, runtime: a.runtime }));
  must(calls().filter((c) => c.args[0] === "exec").length === before, "the restart started a new turn");
});
await step("after the restart: the interrupt reaches the same turn, and a new message works", async () => {
  const r = await call("POST", `/api/agents/${id}/interrupt`);
  must(r.status === 200, JSON.stringify(r));
  await until("not running", async () => (await agent(id)).status !== "running", 30_000);
  await send(id, "after the restart");
  await until("the answer", async () => (await thread(id)).includes("did: after the restart"), 30_000);
  must((await thread(id)).includes("did: hello there"), "the thread lost its first turn");
});
console.log(`all ${n} steps passed`);
