#!/usr/bin/env node
// scripts/path-test/run.mjs — the new-server test: ONE command that runs the whole path of a
// new user on a clean install, from the install line to the first merged pull request and the
// optional steps, and says pass or fail for each step. README.md next to this file says what
// it proves, what it cannot prove, and the checks a person does on the first real server.
//
//   CHOIBOT_TEST_PLAYWRIGHT=<folder of playwright-core> pnpm test:path [--keep] [--until <step>] [--out <folder>] [--only a|b|c] [--headless-leads]
//
// It runs three installs, each in a throwaway folder with its own HOME, an empty environment and
// a PATH of fakes (scripts/install-test/run.sh):
//   A  "phone and laptop": the happy path, at the private address (a fake Tailscale).
//   B  "laptop only, and things go wrong": the SSH tunnel address, and the failures that the
//      design names and that a script can make happen.
//   C  "no GitHub": the repo stays on the server; the helper's branch is merged on the server.
// Nothing of a console that runs on this machine is touched: the last steps prove it.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QRCodeSVG } from "qrcode.react";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Fail, PRIVATE_NAME, Root, Steps, findPlaywright, freePort, haveOpenssl, listenersOf, must, mustBePlain, mustHave,
  notPlain, portDiff, run, sha256, sleep, snapshot, snapshotDiff, stopCommands,
} from "./lib/harness.mjs";
import { TG_USER, fakePrivateAddress, fakeTelegram } from "./lib/net.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const KEEP = flag("--keep");
// --headless-leads: the lead of install A runs with no terminal (AGENT_HEADLESS_LEADS=1). The tour
// then also checks that its pane has no terminal, that its first message goes through the message
// stream, and that no dialog of a terminal shows. Install B keeps its lead in a terminal.
const HEADLESS_LEADS = flag("--headless-leads");
// The lead of the tour (the area "hello" of the repo hello).
const LEAD = "lead-hello";
// The systemd scope of that lead: a real transient scope of this user (headless/local.ts runs the
// real systemd-run). Its name is the product's rule: DEFAULT_UNIT_PREFIX + the id + ".scope". A
// transient unit leaves no file; the run checks that the scope is there while the lead runs and
// that it is gone at the end.
const LOCAL_TS = fileURLToPath(new URL("../../server/agents/headless/local.ts", import.meta.url));
const unitPrefix = HEADLESS_LEADS ? /^export const DEFAULT_UNIT_PREFIX = "([A-Za-z0-9_-]+)";$/m.exec(readFileSync(LOCAL_TS, "utf8"))?.[1] : undefined;
if (HEADLESS_LEADS && !unitPrefix) { console.error(`--headless-leads: no DEFAULT_UNIT_PREFIX in ${LOCAL_TS}.`); process.exit(2); }
const LEAD_SCOPE = `${unitPrefix}${LEAD}.scope`;
const STOP_SCOPE = `systemctl --user stop ${LEAD_SCOPE}`;
// true or false; an error of systemctl (no user manager, no bus) throws with its text.
async function scopeLive() {
  const r = await run("systemctl", ["--user", "list-units", "--all", "--plain", "--no-legend", "--no-pager", LEAD_SCOPE]);
  if (r.code !== 0) throw new Error(`systemctl --user list-units ${LEAD_SCOPE} failed (exit ${r.code}): ${r.out.trim().slice(0, 300)}`);
  return r.out.split("\n").some((l) => l.trim().split(/\s+/)[0] === LEAD_SCOPE);
}
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const OUT = value("--out") ?? join(tmpdir(), `choibot-path-test-${stamp}`);
const tag = Math.random().toString(36).slice(2, 8);
const P = `https://${PRIVATE_NAME}`;
const REPOS = [
  { slug: "ada-dev/hello", private: true, archived: false, language: "JavaScript", pushedAt: new Date(Date.now() - 3_600_000).toISOString(), sizeKb: 120, push: true },
  { slug: "ada-dev/notes", private: false, archived: false, language: "Markdown", pushedAt: new Date(Date.now() - 9 * 86_400_000).toISOString(), sizeKb: 40, push: true },
  { slug: "some-org/big-app", private: true, archived: false, language: "TypeScript", pushedAt: new Date(Date.now() - 86_400_000).toISOString(), sizeKb: 900_000, push: false },
  { slug: "ada-dev/old-site", private: false, archived: true, language: "HTML", pushedAt: "2023-01-10T10:00:00Z", sizeKb: 300, push: true },
];
const CODE_RE = /\b[0-9A-Z]{4}-[0-9A-Z]{4}\b/;
// --shots <folder>: a picture of some screens of the path, for a person who reads a change.
const SHOTS = value("--shots");
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (pg, name) => { if (SHOTS) await pg.screenshot({ path: join(SHOTS, `${name}.png`) }).catch(() => {}); };
const PR_TITLE = 'Add a "Run it locally" section to the README';
// Install C: the repo that "Make the repo" makes (its default name), and the commit name that it
// sets when git on the server has none.
const LOCAL_REPO = "my-project";
// The quiet link of step 5 to the second way, and the title of the card after its press.
const LOCAL_LINK = "No GitHub? Keep the code on your server";
const LOCAL_TITLE = "Keep the code on your server";
const NEUTRAL = "ChoiBot <console@noreply.invalid>";

const chromium = await findPlaywright();
if (!chromium) {
  console.error([
    "The path test needs a headless browser: playwright-core with its Chromium.",
    "This repo does not depend on it. Give the folder of an installed playwright-core:",
    "",
    "  CHOIBOT_TEST_PLAYWRIGHT=<folder of playwright-core> pnpm test:path",
    "",
    "(For example: `npm install playwright-core` in a folder outside this repo, then",
    "`npx playwright-core install chromium`.)",
  ].join("\n"));
  process.exit(2);
}
if (!haveOpenssl()) { console.error("The path test needs `openssl` for the certificate of its fake private address."); process.exit(2); }
if (HEADLESS_LEADS) {
  const live = await scopeLive().catch((e) => { console.error(`--headless-leads: ${e.message}`); process.exit(2); });
  if (live) { console.error(`--headless-leads: the unit ${LEAD_SCOPE} is there already (another run?). Stop it first: ${STOP_SCOPE}`); process.exit(2); }
}

const S = new Steps(OUT, { until: value("--until") });
const A = new Root(`/tmp/choibot-it-pa${tag}`, await freePort());
const B = new Root(`/tmp/choibot-it-pb${tag}`, await freePort());
const C = new Root(`/tmp/choibot-it-pc${tag}`, await freePort());
let tg, address, browser, laptop, page, phone;
const before = await snapshot();
console.log(`The new-server test. Output folder of a failed step: ${OUT}\n`);

// ------------------------------------------------------------------ helpers

const text = async (loc) => (await loc.innerText({ timeout: 15_000 })).replace(/\n{2,}/g, "\n");
const body = (pg) => text(pg.locator("body"));

// Ask until `fn` gives a value that is not false. Else: fail with `what` and the last text.
async function until(fn, what, ms = 30_000, every = 400) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last !== false && last !== null && last !== undefined) return last; } catch (e) { last = `(${e?.message?.split("\n")[0]})`; }
    if (Date.now() >= end) throw new Fail(`${what} (waited ${Math.round(ms / 1000)} s)${typeof last === "string" ? `\n--- last seen:\n${last.slice(-1200)}` : ""}`);
    await sleep(every);
  }
}
// Wait for a text on the page. The value while it waits is the text itself, for the report.
const see = (loc, part, what, ms = 30_000) => {
  let last = "";
  return until(async () => { last = await text(loc); return (typeof part === "string" ? last.includes(part) : part.test(last)) ? last : false; }, what, ms)
    .catch((e) => { throw new Fail(`${e.message.split("\n")[0]}\n--- the page said:\n${last.slice(-1500)}`); });
};
// A page reacts to a click only when its code has loaded: press until the target shows.
async function press(button, shows, what, ms = 20_000) {
  await until(async () => { if (await shows()) return true; await button.click({ timeout: 3000 }).catch(() => {}); await sleep(600); return (await shows()) || false; }, what, ms, 300);
}
// A call of the console from the page itself, as the paired device.
const api = (pg, path) => pg.evaluate(async (p) => {
  const token = localStorage.getItem("choibot.userToken");
  const r = await fetch(p, { headers: token ? { "x-choibot-user": token } : {} });
  return { status: r.status, body: await r.json().catch(() => null) };
}, path);
const steps = async (pg) => Object.fromEntries(((await api(pg, "/api/setup/steps")).body?.steps ?? []).map((s) => [s.id, s]));
// A POST of the page itself, as the paired device.
const apiPost = (pg, path, payload = {}) => pg.evaluate(async ([p, b]) => {
  const token = localStorage.getItem("choibot.userToken");
  const r = await fetch(p, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-choibot-user": token } : {}) }, body: JSON.stringify(b) });
  return { status: r.status, body: await r.json().catch(() => null) };
}, [path, payload]);

// The guide's thread starts closed: the "Guide" switch under the rail opens it.
async function openGuide(pg, ms = 20_000) {
  const guide = pg.locator("section[aria-label=Guide]");
  await press(pg.getByRole("button", { name: "Guide", exact: true }), async () => (await guide.count()) > 0, "The Guide switch does not open the guide", ms);
  return guide;
}

// The rows of the Set-up list. A card in the thread of the guide has the same mark: the list
// is the part that works with no guide, so the test presses there.
function rows(pg) {
  const row = (id) => pg.locator(`[data-step=${id}]:not(section[aria-label=Guide] *)`).first();
  // The Set-up page is a stage: it shows one step, the step to do now. Another step is a row of
  // the fold "All steps", and a press on that row puts the step on the stage. The rows of the
  // fold are in the page only while it is open. The list of Settings has a row that opens in
  // place.
  const open = async (id) => {
    if ((await row(id).count()) === 0) await unfold();
    await row(id).waitFor({ state: "attached", timeout: 20_000 });
    if (await row(id).evaluate((el) => el.tagName === "LI")) {
      const all = pg.getByRole("button", { name: /^All steps/ });
      if ((await all.getAttribute("aria-expanded")) === "false") await all.click();
      await row(id).getByRole("button").click();
      await pg.locator(`section[data-step=${id}]`).waitFor({ timeout: 20_000 });
      return row(id);
    }
    const head = row(id).locator("button").first();
    await head.waitFor({ timeout: 20_000 });
    if ((await head.getAttribute("aria-expanded")) === "false") await head.click();
    return row(id);
  };
  // The state of a step as the page shows it, with no reload: on the card of the stage, or on
  // its row in the fold "All steps". The fold is in the page only while it is open, so the test
  // opens it when the step is not on the stage.
  const marked = (id) => pg.locator(`[data-step=${id}][data-state]:not(section[aria-label=Guide] *)`).first();
  const unfold = async () => {
    const all = pg.getByRole("button", { name: /^All steps/ });
    if ((await all.count()) > 0 && (await all.getAttribute("aria-expanded", { timeout: 2000 }).catch(() => null)) === "false") await all.click({ timeout: 3000 }).catch(() => {});
  };
  const stateNow = async (id) => {
    if ((await marked(id).count()) === 0) { await unfold(); return null; }
    return marked(id).getAttribute("data-state", { timeout: 2000 }).catch(() => null);
  };
  const said = async (id) => text(marked(id)).catch(() => text(row(id))).catch(() => "?");
  const state = (id, want, what, ms = 40_000) => until(async () => (await stateNow(id)) === want, what, ms)
    .catch(async (e) => { throw new Fail(`${e.message.split("\n")[0]}\n--- the row said:\n${await said(id)}`); });
  // The same after a change on the server that no button of the page made (a login in the
  // terminal): the person presses "Check again" (in the fold "All steps" of the stage). The
  // console keeps an answer for 5 seconds.
  const recheck = (id, want, what, ms = 40_000) => until(async () => {
    if ((await stateNow(id)) === want) return true;
    await unfold();
    await pg.getByRole("button", { name: "Check again" }).first().click({ timeout: 3000 }).catch(() => {});
    await sleep(1500);
    return false;
  }, what, ms, 200).catch(async (e) => { throw new Fail(`${e.message.split("\n")[0]}\n--- the row said:\n${await said(id)}`); });
  // Wait for a text on the card of a step. The end of an action takes the stage to the step to
  // do now (Stage.tsx onDone): when that is another step, the test puts this step on the stage
  // again, as the person does from the fold "All steps".
  const seeStep = (id, part, what, ms = 30_000) => {
    let last = "";
    return until(async () => {
      if ((await pg.locator("section[data-step]").count()) > 0 && (await pg.locator(`section[data-step=${id}]`).count()) === 0) {
        await open(id).catch(() => {});
        return false;
      }
      last = await text(row(id));
      return (typeof part === "string" ? last.includes(part) : part.test(last)) ? last : false;
    }, what, ms).catch((e) => { throw new Fail(`${e.message.split("\n")[0]}\n--- the page said:\n${last.slice(-1500)}`); });
  };
  return { row, open, state, recheck, seeStep };
}

// The steps of the Set-up list that the installs do. Each one acts as a person does.
function flows(root, pg, { headlessLead = false, repo: repoName = "hello" } = {}) {
  const { row, open, state, recheck, seeStep } = rows(pg);

  async function githubCode() {
    const said = await see(row("github"), CODE_RE, "The row shows no code for github.com");
    const code = CODE_RE.exec(said)[0];
    must(code === root.read("gh/code").trim(), "The code on the page is not the code that the GitHub tool gave.");
    mustHave(said, "github.com/login/device", "The row with the code");
    return code;
  }
  // After the approval the card asks for the commit name, with the address of the GitHub
  // account; the step list of the server names the account.
  async function connected(what) {
    await seeStep("github", "ada-dev@users.noreply.github.com", what, 40_000);
    mustHave((await steps(pg)).github?.text ?? "", "connected as ada-dev", "The GitHub step of the server");
  }
  async function connectGithub() {
    const r = await open("github");
    await r.getByRole("button", { name: "Connect GitHub", exact: true }).click();
    await githubCode();
    writeFileSync(join(root.dir, "gh/approve"), "");   // the person types the code on github.com and approves
    await connected("After the approval the card does not show the GitHub account");
    must(root.has("gh/setup-git"), "The console did not make git use the GitHub login (gh auth setup-git).");
  }
  async function expiredCode() {
    root.set("gh-login", "expire");
    const r = await open("github");
    await r.getByRole("button", { name: "Connect GitHub", exact: true }).click();
    await see(row("github"), "The code ran out. Press New code.", "The row does not say that the code ran out");
    root.set("gh-login");
    await row("github").getByRole("button", { name: "New code" }).click();
    await githubCode();
    writeFileSync(join(root.dir, "gh/approve"), "");
    await connected("A new code did not connect GitHub");
  }
  async function commitName() {
    must(!/^\[user\]/m.test(root.read("home/.gitconfig")), "The test's home has a commit name before the step.");
    const r = await open("github");
    await see(r, "Ada Dev", "The row does not show the name of the GitHub account");
    await r.getByRole("button", { name: "Use this name" }).click();
    await state("github", "done", "The step Connect GitHub is not done after the name was set");
    mustHave(await text(row("github")), "Connected as ada-dev", "The GitHub row");
    const cfg = root.read("home/.gitconfig");
    must(/name = Ada Dev/.test(cfg) && /email = \d+\+ada-dev@users\.noreply\.github\.com/.test(cfg), "git has no name and e-mail for commits after the step.");
  }
  async function pickRepo() {
    const r = await open("repo");
    await r.getByRole("radio", { name: /ada-dev\/hello/ }).click();
    await r.getByRole("button", { name: "Use ada-dev/hello" }).click();
  }
  async function repo({ fail = false } = {}) {
    const r = await open("repo");
    await r.getByRole("radio", { name: /ada-dev\/hello/ }).waitFor({ timeout: 20_000 });
    must(await r.getByRole("radio", { name: /some-org\/big-app/ }).isDisabled(), "A repo with no push access can be picked.");
    must(await r.getByRole("radio", { name: /ada-dev\/old-site/ }).isDisabled(), "An archived repo can be picked.");
    if (fail) {
      root.set("gh-clone", "network");
      await pickRepo();
      await see(row("repo"), "GitHub did not answer during the copy. Press the button again.", "The row does not say that the copy failed");
      must(!root.has("home/workspace/hello"), "A failed copy left a folder.");
    }
    await pickRepo();
    await state("repo", "done", "The step Pick a repo is not done after the copy");
    const origin = (await root.sh(`git -C ${root.home}/workspace/hello config --get remote.origin.url`)).out.trim();
    must(/^https:\/\/github\.com\/ada-dev\/hello(\.git)?$/.test(origin), `The copy of the repo has the address “${origin}”.`);
  }
  // The tour: one press makes the lead of the repo; the user sends it the example task, and the
  // lead starts a helper (the fake lead of fakes/agent) that does the work.
  const helpers = () => (root.read("state/agent.log").match(/^\[[^\]]+\] helper started/gm) ?? []).length;
  const agentLog = () => `\n--- the fake agents said:\n${root.read("state/agent.log").slice(-800)}`;
  async function makeLead() {
    const r = await open("lead");
    await see(r, `Its repo: ${repoName}.`, "The lead card does not name the repo");
    await r.getByRole("button", { name: "Make my lead", exact: true }).click();
    await until(async () => (await steps(pg)).lead?.state === "done", "The step Make your lead is not done after “Make my lead”", 60_000, 500);
    // The page goes into the lead's view, with the first task to send.
    await see(pg.locator("[data-example-task]").first(), "Send", "The lead's view does not show the first task", 30_000);
    if (headlessLead) await leadHasNoTerminal();
  }
  // --headless-leads. The lead runs as `claude -p` with a message stream: the fake agent is that
  // session (fakes/agent). The fake TUI (scripts/chief-fake-claude.sh) never starts for it, and it
  // gets no key of a terminal (a dialog's key would be one).
  const claudeLog = () => { try { return readdirSync(join(root.state, "claude-log")); } catch { return []; } };
  const leadLines = (name) => root.read(`state/claude-log/${LEAD}.${name}`).split("\n").filter(Boolean);
  async function noDialog(where) {
    must((await pg.locator('section[aria-label="The agent waits on a prompt"]').count()) === 0, `${where}: a dialog of the agent shows (the folder trust or the Claude login).`);
    const tui = claudeLog().filter((n) => n.startsWith(`${LEAD}.argv.`) || n.startsWith(`${LEAD}.env.`) || n === `${LEAD}.input`);
    must(tui.length === 0, `${where}: the lead started in a terminal, or keys of a terminal came to it (${tui.join(", ")}).`);
  }
  async function leadHasNoTerminal() {
    await until(async () => (await api(pg, `/api/agents/${LEAD}`)).body?.host === "headless", "The record of the lead does not say that it has no terminal (host “headless”)", 30_000, 500);
    await until(() => new RegExp(`^\\[${LEAD}\\] stream mode started`, "m").test(root.read("state/agent.log")), `The lead did not start with a message stream${agentLog()}`, 30_000, 500);
    const argv = JSON.parse(leadLines("stream-argv").at(-1) ?? "[]");
    must(argv.includes("-p") && argv[argv.indexOf("--input-format") + 1] === "stream-json", `The lead's Claude has no message stream: ${argv.join(" ").slice(0, 300)}`);
    must(argv[argv.indexOf("--disallowedTools") + 1] === "AskUserQuestion", "The lead's Claude can ask a question that nobody sees (no --disallowedTools AskUserQuestion).");
    // The scope is there while the lead runs: so the name that the start and z3 check is the right one.
    must(await scopeLive(), `The lead runs, but the systemd scope ${LEAD_SCOPE} is not there (a wrong unit name?).`);
    // The pane knows the host when its ⋯ menu has the items of a lead with no terminal.
    await until(async () => {
      for (const more of await pg.getByRole("button", { name: "More", exact: true }).all()) {
        if (!(await more.isVisible())) continue;
        await more.click({ timeout: 3000 }).catch(() => {});
        const menu = pg.getByRole("menu", { name: "Agent actions" });
        const items = (await menu.count()) ? await menu.innerText({ timeout: 3000 }).catch(() => "") : "";
        if ((await more.getAttribute("aria-expanded")) === "true") await more.click({ timeout: 3000 }).catch(() => {});
        if (items.includes("Show its log")) return true;
      }
      return false;
    }, "The ⋯ menu of the lead's view has no “Show its log” (the item of a lead with no terminal)", 30_000, 500);
    must((await pg.getByRole("group", { name: "Agent view" }).count()) === 0, "The lead's view has the switch Thread / Terminal.");
    must((await pg.getByRole("button", { name: "Terminal", exact: true }).count()) === 0, "The lead's view has a Terminal tab.");
    must((await pg.locator(".xterm").count()) === 0, "The lead's view shows a terminal.");
    await noDialog("The lead's view");
  }
  // The first message came to the lead's session through the stream, whole.
  function sentByStream(example) {
    const want = example.replace(/\s+/g, " ").trim();
    must(want.length > 0, "The card of the first task has no text.");
    const textOf = (m) => (typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "");
    const got = leadLines("stream").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((m) => m?.type === "user").map((m) => textOf(m.message).replace(/\s+/g, " ").trim());
    must(got.some((t) => t.includes(want)), `The lead's stream did not get the first task.\n--- the task: ${want.slice(0, 200)}\n--- the stream had: ${got.map((t) => t.slice(0, 120)).join(" | ") || "(no message)"}`);
    must(!/not a stream line/.test(root.read("state/agent.log")), `The lead's stream got a line that is not JSON${agentLog()}`);
  }
  // "Send" goes to the lead's view. The Set-up page comes back with its button in the sidebar.
  async function setupPage() {
    await press(pg.getByRole("button", { name: /^Set-up/ }).first(), async () => (await pg.locator("section[data-step], [data-end]").count()) > 0, "The Set-up page did not come back");
  }
  async function startAgent() {
    if ((await steps(pg)).lead?.state !== "done") await makeLead();
    const n = helpers();
    // The card of the first task: in the lead's view, else on the stage of the Set-up page.
    let card = pg.locator("[data-example-task]").first();
    if ((await card.count()) === 0) { await setupPage(); card = (await open("agent")).locator("[data-example-task]"); }
    const send = card.getByRole("button", { name: "Send", exact: true });
    await send.waitFor({ timeout: 20_000 });
    const example = headlessLead ? await card.locator("p").first().innerText() : "";
    await send.click();
    await until(() => helpers() > n, `The lead did not start a helper for the task${agentLog()}`, 40_000);
    if (headlessLead) {
      sentByStream(example);
      must(new RegExp(`^\\[${LEAD}\\] helper started \\(stream\\): `, "m").test(root.read("state/agent.log")), `The helper was not started by the lead's stream session${agentLog()}`);
      await noDialog("After the first task");
    }
    await setupPage();
    if (headlessLead) await noDialog("The Set-up page after the first task");
  }
  async function agentStops() {
    root.set("agent-mode", "stop");
    await startAgent();
    await seeStep("agent", "Your helper stopped. Tell your lead in Leads.", "The card does not say that the helper stopped", 40_000);
    root.set("agent-mode", "pr");
    const n = helpers();
    await tellLead("Try the task again.");
    await until(() => helpers() > n, `The lead did not start a new helper${agentLog()}`, 40_000);
    await setupPage();
  }
  // The user writes to the lead in its view: its row under "Leads" in the sidebar.
  async function tellLead(words) {
    await pg.locator(`button[title^="Lead · ${repoName}"]`).first().click();
    const box = pg.locator("[data-composer] textarea");
    await box.waitFor({ timeout: 20_000 });
    await box.fill(words);
    await box.press("Enter");
  }
  // The fake agent made a real commit with the commit name, pushed it and opened a pull request.
  async function pullRequest() {
    await until(() => root.has("gh/prs/ada-dev__hello/1.json"), `No pull request came to the fake GitHub.\n--- the fake agent said:\n${root.read("state/agent.log").slice(-600)}`, 60_000);
    const pr = JSON.parse(root.read("gh/prs/ada-dev__hello/1.json"));
    const author = (await root.remoteGit("ada-dev/hello", "log", "-1", "--format=%an", pr.headRefName)).out.trim();
    must(author === "Ada Dev", `The commit of the agent has the author “${author}”, not the commit name of the step.`);
    await state("agent", "done", "The step Start the first agent is not done after the pull request", 60_000);
    return pr;
  }
  async function ticketInRow() {
    const r = await open("merge");
    const card = r.locator("[data-part=ticket]");
    const said = await see(card, PR_TITLE, "The row Merge the first PR does not show the ticket");
    mustHave(said, "ada-dev/hello #1", "The ticket in the row");
    return card;
  }
  async function merge() {
    const card = await ticketInRow();
    await card.getByRole("button", { name: "Merge PR #1" }).click();
    await card.getByRole("button", { name: "Cancel" }).waitFor({ timeout: 15_000 });
    // The console has a new answer for the step list now, as after each read of the page
    // (it keeps one for 5 seconds). The step after this one asks: is the answer after the
    // merge the new one?
    await until(async () => Date.now() - ((await api(pg, "/api/setup/steps")).body?.checkedAt ?? 0) < 1500, "The console gave no new answer for the step list", 20_000, 500);
    await card.getByRole("button", { name: "Merge", exact: true }).click();
    await until(async () => /\(#1\)/.test((await root.remoteGit("ada-dev/hello", "log", "-1", "--format=%s", "main")).out), "The main branch on the fake GitHub has no merge commit", 30_000);
    must(JSON.parse(root.read("gh/prs/ada-dev__hello/1.json")).state === "MERGED", "The pull request on the fake GitHub is not merged.");
    // The ticket of the helper's pull request is closed as merged (the Queue's word for it).
    const merged = async () => ((await api(pg, "/api/queue?status=all")).body?.items ?? [])
      .some((i) => i.kind === "pr" && /\/pull\/1$/.test(i.pr?.url ?? "") && i.status === "withdrawn" && i.lastError === "merged");
    await until(merged, "The ticket of the pull request does not say “merged”", 20_000, 200);
  }
  return { row, open, state, recheck, connectGithub, expiredCode, commitName, repo, startAgent, agentStops, pullRequest, ticketInRow, merge, setupPage };
}

// The pairing screen, and no other answer, at one address of a console with no paired device.
async function lockedAt(pg, base) {
  for (const path of ["/", "/settings/devices", "/pair", "/queue"]) {
    await pg.goto(`${base}${path}`, { waitUntil: "load" });
    mustHave(await body(pg), "This is your new ChoiBot", `${base}${path}`);
  }
  const got = await pg.evaluate(async () => {
    const out = [];
    const get = ["/api/agents", "/api/setup/steps", "/api/setup/home", "/api/queue", "/api/settings/telegram", "/api/brain/devices", "/api/guide", "/api/files?path=/", "/api/accounts"];
    const post = ["/api/agents", "/api/chief/devices/add", "/api/chief/devices/claim", "/api/chief/pair/start", "/api/chief/pair/claim", "/api/setup/github/login", "/api/setup/first", "/api/guide/message", "/api/settings/telegram/setup"];
    for (const [method, list] of [["GET", get], ["POST", post]]) {
      for (const p of list) {
        const r = await fetch(p, { method, headers: method === "POST" ? { "content-type": "application/json" } : {}, body: method === "POST" ? "{}" : undefined });
        out.push({ p: `${method} ${p}`, status: r.status, error: (await r.json().catch(() => null))?.error });
      }
    }
    const ws = await new Promise((done) => {
      const s = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/agents/x/terminal`);
      s.onopen = () => { s.close(); done("open"); };
      s.onerror = () => done("refused");
      setTimeout(() => done("no answer"), 5000);
    });
    const first = await (await fetch("/api/chief/pair/first")).json();
    return { out, ws, first };
  });
  const open = got.out.filter((r) => r.status !== 403 || r.error !== "pair-required");
  must(open.length === 0, `These routes answer a browser that is not paired:\n${open.map((r) => `  ${r.p} → ${r.status}`).join("\n")}`);
  must(got.ws === "refused", `A socket of the console opens for a browser that is not paired (${got.ws}).`);
  must(got.first.locked === true, "The console does not say that it is locked.");
}

// Type a code on the pairing screen and press the button. The answer of the screen is in
// `main [role=status]` (paired) or `main [role=alert]` (the reason).
async function pairWith(pg, code) {
  const field = pg.locator("main input").first();
  await until(async () => {
    if (await pg.locator("main [role=status], main [role=alert]").count()) return true;
    // The page takes the text only when its code has loaded: type again until it stays.
    if ((await field.inputValue()) !== code) await field.fill(code);
    await pg.getByRole("button", { name: "Pair this device" }).click({ timeout: 2000 }).catch(() => {});
    await sleep(500);
    return (await pg.locator("main [role=status], main [role=alert]").count()) > 0;
  }, "The pairing screen gave no answer to the code", 20_000, 300);
}

const newCode = async (root) => {
  const r = await root.cli("pair");
  const code = CODE_RE.exec(r.out)?.[0];
  must(r.code === 0 && code, `\`pair\` printed no code:\n${r.out}`);
  return code;
};

// The words of an install output: plain, with the full path of the command (a path is right there).
const plainOutput = (out, where) => {
  const hits = notPlain(out).filter((h) => !h.startsWith("a file path") && !h.startsWith("the word “pnpm”"));
  must(hits.length === 0, `${where} has words that are not for a new user:\n  ${hits.join("\n  ")}`);
};

// ------------------------------------------------------------------ the run

async function main() {
  tg = await fakeTelegram();
  address = await fakePrivateAddress({ name: PRIVATE_NAME, target: A.port, dir: OUT });
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox", `--host-resolver-rules=MAP ${PRIVATE_NAME} 127.0.0.1:${address.port}`] });
  laptop = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  page = await laptop.newPage();
  S.pages.set("laptop", page);
  S.logs.set("console A", () => A.logTail());

  // --only a | b | c: one of the three installs, for a person who works on the test.
  const only = value("--only");
  if (!only || only === "a") await pathA();
  if (!only || only === "b") await pathB();
  if (!only || only === "c") await pathC();
}

// ---------------------------------------------------------------- install A

async function pathA() {
  const f = flows(A, page, { headlessLead: HEADLESS_LEADS });
  // The end card of the stage, and the card of one step on the stage (not the guide's).
  const done = page.locator("[data-end]");
  const onStage = (id) => page.locator(`section[data-step=${id}]:not(section[aria-label=Guide] *)`).first();
  // An optional step from the end card. A step that stays on the stage after its action
  // (Stage.tsx STAYS) has "Back" to the end card.
  const pickOptional = async (id) => {
    const back = page.getByRole("button", { name: "Back", exact: true });
    if ((await done.count()) === 0 && (await back.count()) > 0) await back.first().click();
    await done.locator(`li[data-step=${id}] button`).click({ timeout: 15_000 });
    await onStage(id).waitFor({ timeout: 15_000 });
    return onStage(id);
  };
  let out = "", scriptCode = "", pr = null, envFile = "", phonePage = null;

  await S.step("a1", "A · The install line: one script, no question, no sudo", async () => {
    await A.make();
    A.serviceEnv({ telegramApi: tg.api, ports: [Number(tg.api.split(":").pop())], env: HEADLESS_LEADS ? { AGENT_HEADLESS_LEADS: "1" } : {} });
    await A.tool("tailscale", "no-address");   // Tailscale is on the server and signed in
    const r = await A.install();
    out = r.out;
    writeFileSync(join(OUT, "a-install.txt"), out);
    S.logs.set("install A", () => out.split("\n").slice(-40).join("\n"));
    must(r.code === 0, `The install line ended with exit code ${r.code}.\n${out.slice(-1500)}`);
    for (const part of ["Step 1 of 2 · Set up your server", "Step 2 of 2 · Open it", /Done in \d+ min \d+ s\. ChoiBot runs on your server\./]) mustHave(out, part, "The output of the install line");
    must(A.read("state/sudo.log").trim() === "", `The install line ran sudo:\n${A.read("state/sudo.log")}`);
    scriptCode = CODE_RE.exec(out.split("Pair your first device")[1] ?? "")?.[0] ?? "";
    must(scriptCode, "The install line printed no code for the first device.");
    plainOutput(out, "The output of the install line");
    A.fakeGithub(REPOS);
    await A.makeRemote("ada-dev/hello");
  });

  await S.step("a2", "A · The install asks for no Claude login: it says that the page does it", async () => {
    must(!/Log in to Claude\n|Paste code here|claude\.com\//.test(out), "The install line started a Claude login in the terminal.");
    must(!A.has("home/.claude/.credentials.json"), "A Claude login is on the server after the install.");
    mustHave(out, "the page of ChoiBot shows the next step: log in to Claude. You do it in the browser.", "The end of the install line");
  }, { needs: ["a1"] });

  await S.step("a3", "A · The console runs under the new names, on the server itself only", async () => {
    must(await A.up(), "The console does not answer on its port.");
    must(A.has("home/.config/systemd/user/choibot.service"), "No service file with the new name.");
    must(A.has("home/.local/share/choibot"), "No data folder with the new name.");
    const old = ["home/.config/systemd/user/choibot.service", "home/.local/share/choibot", "home/.config/choibot"].filter((p) => A.has(p));
    must(old.length === 0, `The install made a thing with an old name: ${old.join(", ")}`);
    const keys = A.envKeys().filter((k) => k.startsWith("CHOIBOT_"));
    must(keys.length === 0, `A process of the install has an env key with the old prefix: ${keys.join(", ")}`);
    mustHave(A.read("state/choibot.log"), "names: new (choibot.service, data dir choibot)", "The log of the console");
    const l = await listenersOf(A.pids());
    must(l.all.length > 0 && l.open.length === 0, `The install listens on: ${l.all.join(", ") || "nothing"}. All must be on 127.0.0.1.`);
  }, { needs: ["a1"] });

  await S.step("a4", "A · The install prints the SSH tunnel line and turns the private address on", async () => {
    mustHave(out, `ssh -N -L ${A.port}:127.0.0.1:${A.port} `, "The output of the install line");
    mustHave(out, `Open http://localhost:${A.port} in the browser of your laptop.`, "The output of the install line");
    mustHave(out, `✔ The private address is ready: ${P}`, "The output of the install line");
    mustHave(out, "Its links use the private address now.", "The output of the install line");
  }, { needs: ["a1"] });

  await S.step("a5", "A · Before pairing: both addresses show only the pairing screen, each other route refuses", async () => {
    await lockedAt(page, A.base);
    await lockedAt(page, P);
    await sleep(500);
    const log = A.read("state/choibot.log");
    must(!/uncaughtException|ERR_HTTP_SOCKET_ASSIGNED/.test(log), `A refused socket wrote an error to the log of the console:\n${log.split("\n").filter((l) => /uncaughtException|SOCKET_ASSIGNED/.test(l)).slice(0, 3).join("\n")}`);
  }, { needs: ["a3"] });

  await S.step("a6", "A · The words of the pairing screen are plain, and its command works on this server", async () => {
    await page.goto(P, { waitUntil: "load" });
    const said = await body(page);
    const commands = await page.locator("code").allInnerTexts();
    must(commands.length > 0, "The pairing screen names no command for a new code.");
    for (const c of new Set(commands)) {
      // A new SSH session of the user: the PATH of the system, and the folder of the user's own commands.
      const r = await A.sh(`PATH="$HOME/.local/bin:$PATH"; command -v ${c.split(" ")[0].replace(/[^A-Za-z0-9._-]/g, "")}`);
      must(r.code === 0, `The pairing screen says: run \`${c}\` on your server. This server has no command “${c.split(" ")[0]}”: the install line made the command \`choibot\`.`);
    }
    mustBePlain(said, "The pairing screen");
  }, { needs: ["a3"] });

  await S.step("a7", "A · Pair the first device with the code of the install script", async () => {
    await page.goto(P, { waitUntil: "load" });
    await pairWith(page, scriptCode);
    mustHave(await body(page), "This device is paired.", "The pairing screen");
    await page.getByRole("button", { name: "Open ChoiBot" }).click();
    await see(page.locator("body"), "Set up ChoiBot", "The console did not open after the pairing");
  }, { needs: ["a5"] });

  await S.step("a8", "A · The Set-up page is the home, with the step to do now: Log in to Claude", async () => {
    await page.reload({ waitUntil: "load" });
    const said = await see(page.locator("body"), /Step \d of 9 · /, "The Set-up page has no line with the step to do now");
    must((await api(page, "/api/setup/home")).body?.home === true, "The console does not say that the Set-up page is its home.");
    for (const id of ["install", "access", "pair"]) await f.state(id, "done", `The step “${id}” is not done on a new install`);
    mustHave(said, "Step 2 of 9 · Log in to Claude", "The head of the Set-up page");
    await f.state("claude", "turn", "Log in to Claude is not the user's turn");
    // No login yet: the guide cannot answer, and one plain line says so (after its first read of
    // the login). The list works.
    await see(page.locator("body"), /The guide is not available now/, "The Set-up page with no Claude login has no line that says the guide cannot answer");
  }, { needs: ["a7"] });

  await S.step("a8l", "A · Log in to Claude on the Set-up page: the sign-in link and the code, no terminal", async () => {
    const r = await f.open("claude");
    await r.getByRole("button", { name: "Log in to Claude", exact: true }).click();
    const card = r.locator("[data-part=claude-login]");
    await card.locator("input").waitFor({ timeout: 20_000 });
    const href = await card.getByRole("link", { name: /Open the sign-in page/ }).getAttribute("href");
    must(typeof href === "string" && href.startsWith("https://claude.com/"), `The sign-in link of the card is “${href}”.`);
    // A wrong code: Claude refuses it, and the card says what to press.
    await card.locator("input").fill("a-wrong-code-0000");
    await r.getByRole("button", { name: "Finish", exact: true }).click();
    await see(r, "Claude did not accept the code.", "The row does not say that the code was refused");
    await r.getByRole("button", { name: "New link" }).click();
    await card.locator("input").waitFor({ timeout: 20_000 });
    await card.locator("input").fill("good-code-1234#state");
    await r.getByRole("button", { name: "Finish", exact: true }).click();
    await f.state("claude", "done", "The step Log in to Claude is not done after the login on the page");
    must(A.has("home/.claude/.credentials.json"), "No Claude login is on the server after the login on the page.");
    const log = A.read("state/choibot.log");
    must(!log.includes("good-code-1234") && !log.includes("a-wrong-code-0000"), "The log of the console holds the code of the login.");
    const said = await see(page.locator("body"), "Step 5 of 9 · Connect GitHub", "After the login the step to do now is not Connect GitHub");
    await f.state("github", "turn", "Connect GitHub is not the user's turn");
    mustBePlain(said.split("Set up ChoiBot")[1] ?? said, "The Set-up page after the login");
  }, { needs: ["a8"] });

  await S.step("a9", "A · With the login, the guide welcomes, names the next step, and answers (a fake model)", async () => {
    const guide = await openGuide(page);
    const said = await see(guide, "Welcome. This is your ChoiBot, and I am the guide.", "The guide has no welcome");
    mustHave(said, "Next: Connect GitHub.", "The guide");
    A.set("guide-reply", "A ticket is one decision that an agent needs from you.");
    await guide.getByLabel("Ask the guide").fill("What is a ticket?");
    await guide.getByLabel("Ask the guide").press("Enter");
    await see(guide, "A ticket is one decision that an agent needs from you.", "The answer of the model is not in the thread");
    const asked = readdirSync(join(A.state, "claude-log")).filter((n) => n.startsWith("print.stdin.")).map((n) => A.read(`state/claude-log/${n}`)).join("\n");
    mustHave(asked, "What is a ticket?", "What the model got");
    mustBePlain(await text(guide), "The thread of the guide");
  }, { needs: ["a8l"] });

  await S.step("a10", "A · A secret typed in the guide's chat is stopped in the browser", async () => {
    const guide = await openGuide(page);
    const calls = () => readdirSync(join(A.state, "claude-log")).filter((n) => n.startsWith("print.")).length;
    const n = calls();
    await guide.getByLabel("Ask the guide").fill(`My bot token is ${tg.token}`);
    await guide.getByLabel("Ask the guide").press("Enter");
    const said = await see(guide, /not sent|was stopped|did not leave|never leaves/i, "The guide does not say that the text was stopped");
    must(!said.includes(tg.token), "The thread shows the secret.");
    await sleep(1500);
    must(calls() === n, "The model was called after a secret was typed.");
    const kept = [A.read("state/choibot.log"), A.read("home/.local/share/choibot/guide/thread.jsonl"), ...readdirSync(join(A.state, "claude-log")).map((x) => A.read(`state/claude-log/${x}`))];
    must(!kept.some((t) => t.includes(tg.token)), "The secret is in a file of the server.");
  }, { needs: ["a9"] });

  await S.step("a11", "A · Connect GitHub with a one-time code (the fake GitHub)", () => f.connectGithub(), { needs: ["a8l"] });
  await S.step("a12", "A · The commit name comes from the GitHub account", () => f.commitName(), { needs: ["a11"] });
  await S.step("a13", "A · Pick a repo: it is copied to the server; a repo with no push access is off", () => f.repo(), { needs: ["a12"] });

  await S.step("a14", "A · The first agent makes a real commit and a pull request", async () => {
    A.set("agent-mode", "pr");
    await f.startAgent();
    pr = await f.pullRequest();
    // The helper's own identity (the lead's session has one too).
    envFile = readdirSync(join(A.state, "claude-log")).filter((n) => /\.env\.\d+$/.test(n) && !n.startsWith("print.") && !n.startsWith("lead-")).map((n) => join(A.state, "claude-log", n))[0];
  }, { needs: ["a13"] });

  await S.step("a15", "A · Its ticket shows in the row and in the Queue", async () => {
    await f.ticketInRow();
    await page.locator('button[title="Decisions waiting on you"]').click();
    await see(page.locator("body"), PR_TITLE, "The Queue does not show the ticket");
    await page.getByRole("button", { name: /^Set-up/ }).first().click();
    await see(page.locator("body"), "Set up ChoiBot", "The Set-up page did not come back");
  }, { needs: ["a14"] });

  await S.step("a16", "A · Merge from the row: a real merge on the fake GitHub", () => f.merge(), { needs: ["a15"] });

  await S.step("a17", "A · Right after the merge, the step list says “Merged” (the page reads it at once)", async () => {
    const merge = (await steps(page)).merge;
    must(merge?.state === "done", `The page reads the step list right after its own Merge. The console gave the answer from before the merge: “${merge?.text}”. So the page can stay on the old state until “Check again” or its next slow read (30 s).`);
  }, { needs: ["a16"] });

  await S.step("a18", "A · The done screen: one calm line and the optional steps for what comes next", async () => {
    // What a person does when the page did not change by itself (step a17): "Check again", in
    // the fold "All steps".
    await until(async () => {
      if (await done.count()) return true;
      const all = page.getByRole("button", { name: /^All steps/ });
      if ((await all.getAttribute("aria-expanded", { timeout: 2000 }).catch(() => null)) === "false") await all.click({ timeout: 3000 }).catch(() => {});
      await page.getByRole("button", { name: "Check again" }).first().click({ timeout: 3000 }).catch(() => {});
      await sleep(2000);
      return false;
    }, "No done screen after the merge, also not after “Check again”", 40_000, 200);
    const said = await text(done);
    mustHave(said, "Set-up is done", "The done screen");
    for (const part of ["All rooms are open. Explore.", "Optional next steps", "Add your phone", "Telegram", "Open the console"]) mustHave(said, part, "The done screen");
    mustBePlain(said, "The done screen");
  }, { needs: ["a16"] });

  await S.step("a19", "A · Add your phone: one press shows the picture; a phone that opens the address in the picture adds itself with one press", async () => {
    // The requests for a new code from this page: one for each press, never one for a render.
    let codes = 0;
    const count = (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/chief/devices/add") codes += 1; };
    page.on("request", count);
    // One press: the code picture shows with no second button.
    const card = await pickOptional("phone");
    const said = await see(card, /No camera\?[\s\S]*[0-9A-Z]{4}-[0-9A-Z]{4}/, "One press on “Add your phone” shows no code picture with its code", 15_000);
    await shot(page, "add-your-phone-one-press");
    must((await card.locator("svg title").allTextContents()).includes("Code picture for the new device"), "The card has no code picture.");
    mustHave(said, `${PRIVATE_NAME}/pair`, "The Add a device card");
    mustHave(said, "Copy", "The Add a device card (the code has a Copy button)");
    const code = CODE_RE.exec(said.split("No camera?")[1])[0];
    // New renders of the same card (a new answer of the console, the fold): no second code.
    await page.getByRole("button", { name: /^All steps/ }).click();
    await page.getByRole("button", { name: "Check again" }).first().click();
    await sleep(3000);
    await page.getByRole("button", { name: /^All steps/ }).click();
    must(codes === 1, `One press on “Add your phone” asked for ${codes} codes.`);
    mustHave(await text(card), code, "The phone card after a new answer of the console");
    phone = await browser.newContext({
      ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    });
    phonePage = await phone.newPage();
    S.pages.set("phone", phonePage);
    // The phone opens the address that the picture really holds: the picture of the card must
    // be the same drawing (same modules) as the picture for this address and code.
    const want = renderToStaticMarkup(createElement(QRCodeSVG, { value: `${P}/pair#code=${code}`, size: 220, level: "M", marginSize: 0, bgColor: "#ffffff", fgColor: "#000000" }));
    const modules = (svg) => [...svg.matchAll(/<path[^>]* d="([^"]+)"/g)].map((m) => m[1]).join("|");
    const drawn = await card.locator("svg", { has: page.locator("title") }).first().evaluate((el) => el.outerHTML);
    must(modules(want) && modules(want) === modules(drawn), "The code picture of the card does not hold the address of the pair page with the code.");
    await phonePage.goto(`${P}/pair#code=${code}`, { waitUntil: "load" });
    await see(phonePage.locator("body"), "Add this phone to ChoiBot", "The phone page does not say “Add this phone to ChoiBot”");
    await press(phonePage.getByRole("button", { name: "Add this phone" }), async () => /This phone is added\./.test(await body(phonePage)), "The phone did not pair");
    await see(card, "Your phone is added.", "The laptop does not say that the phone was added");
    await until(async () => (await steps(page)).phone?.state === "done", "The step Add your phone is not done");
    must((await api(page, "/api/brain/devices")).body?.length === 2, "The console does not have 2 paired devices.");
    // "Back": no code with no press. A new press: one new code.
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await done.waitFor({ timeout: 15_000 });
    await sleep(2000);
    must(codes === 1, `“Back” asked for a code with no press (${codes} codes).`);
    const again = await pickOptional("phone");
    await see(again, /No camera\?[\s\S]*[0-9A-Z]{4}-[0-9A-Z]{4}/, "A second press on “Add your phone” shows no code", 15_000);
    await sleep(2000);
    must(codes === 2, `Two presses on “Add your phone” asked for ${codes} codes.`);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await done.waitFor({ timeout: 15_000 });
    // A new load of the console (a second tab, the steps in Settings): no code with no press.
    const tab = await page.context().newPage();
    tab.on("request", count);
    await tab.goto(P, { waitUntil: "load" });
    await see(tab.locator("body"), "Select or start an agent.", "The second tab does not open the console");
    await tab.getByRole("button", { name: "Settings", exact: true }).click();
    await tab.getByRole("button", { name: "Set-up", exact: true }).first().click();
    await see(tab.locator("body"), "Set-up is done", "Settings in the second tab does not say that the set-up is done");
    await sleep(2000);
    await tab.close();
    must(codes === 2, `A new load of the console asked for a code with no press (${codes} codes).`);
    page.off("request", count);
    // The phone page opens the console by itself, a moment after "This phone is added."
    await see(phonePage.locator("body"), /Queue/, "The console did not open on the phone");
  }, { needs: ["a18"] });

  await S.step("a20", "A · Telegram: the token form saves, and the console restarts by itself", async () => {
    const pid = A.servicePid();
    const card = await pickOptional("telegram");
    // On the stage the token form is open at once (no new bot token yet).
    const form = card.locator("input[type=password]");
    if (!(await form.isVisible().catch(() => false))) await card.getByRole("button", { name: "Set up" }).click({ timeout: 5000 }).catch(() => {});
    await form.waitFor({ timeout: 15_000 });
    await form.fill(tg.token);
    await card.getByRole("button", { name: "Save and restart" }).click();
    await see(card, "@path_test_bot answers", "After the save the card does not show the bot", 60_000);
    must(A.servicePid() !== pid && A.servicePid() > 0, "The console did not restart after the save.");
    must(!(await body(page)).includes(tg.token), "The page shows the token.");
  }, { needs: ["a18"] });

  await S.step("a21", "A · Telegram: “Connect your chat” with a one-time code; the test message arrives", async () => {
    const card = onStage("telegram");
    await card.getByRole("button", { name: "Connect your chat" }).click();
    const said = await see(card, /send \/start [0-9A-Z]{4}-[0-9A-Z]{4} to @path_test_bot/, "The card shows no one-time code");
    tg.say(`/start ${CODE_RE.exec(said.split("send /start")[1])[0]}`);
    await see(card, "Connected as @ada_on_telegram", "The card does not say which account is connected", 40_000);
    await until(() => tg.sent.some((m) => m.method === "sendMessage" && Number(m.chat_id) === TG_USER.id && /test message/.test(m.text ?? "")), "No test message came to the private chat");
    await until(async () => (await steps(page)).telegram?.state === "done", "The step Telegram is not done", 60_000);
  }, { needs: ["a20"] });

  let card = null, ticketId = "";
  await S.step("a22", "A · Telegram: a ticket card arrives in the private chat", async () => {
    writeFileSync(join(A.dir, "tmp/ticket.json"), JSON.stringify({ kind: "choice", title: "Which name for the new page?", body: "Pick one name.", options: [{ key: "A", label: "Start" }, { key: "B", label: "Home" }] }));
    // The first agent asks, with its own identity and the command of its instructions.
    const r = await A.sh(`set -a; . ${envFile}; set +a; PATH=${A.home}/choibot/node/bin:$PATH PORT=${A.port} ${A.home}/choibot/app/node_modules/.bin/tsx ${A.home}/choibot/app/bin/choibot.ts queue add < ${A.dir}/tmp/ticket.json`);
    ticketId = /"id":\s*"([a-z0-9]+)"/.exec(r.out)?.[1] ?? "";
    must(r.code === 0 && ticketId, `The agent could not add a ticket:\n${r.out}`);
    card = await until(() => tg.sent.find((m) => m.method === "sendMessage" && Number(m.chat_id) === TG_USER.id && (m.text ?? "").includes("Which name for the new page?")), "No ticket card came to the private chat");
    must(card.reply_markup?.inline_keyboard?.flat().some((b) => b.text === "Start"), "The card has no answer buttons.");
  }, { needs: ["a21", "a14"] });

  await S.step("a23", "A · Telegram: one tap answers the ticket, and the agent gets the answer", async () => {
    tg.tap(card, card.reply_markup.inline_keyboard.flat().find((b) => b.text === "Start").callback_data);
    const item = await until(async () => { const i = (await api(page, `/api/queue/${ticketId}`)).body; return i?.status === "answered" ? i : false; }, "The ticket is not answered after the tap");
    must(item.answer?.value === "A" && item.answer?.via === "telegram", `The ticket has the answer ${JSON.stringify(item.answer)}.`);
    await until(() => tg.sent.some((m) => m.method === "editMessageText" && (m.text ?? "").includes("✓")), "The card in Telegram does not show the answer");
    const agent = envFile.replace(/\.env\.\d+$/, ".input");
    await until(() => readFileSync(agent, "utf8").includes(`[queue ${ticketId}] choice: A`), "The agent did not get the answer in its session");
  }, { needs: ["a22"] });

  await S.step("a24", "A · The lead of the repo: after the set-up its step names its room", async () => {
    // The tour made the lead with one press (step a14). Its done step, put on the stage again
    // from the fold "All steps", says where the lead is.
    const card = await f.open("lead");
    const said = await see(card, "Your lead is in Leads.", "The done step Make your lead does not say where the lead is");
    must((await steps(page)).lead?.state === "done", "The step Make your lead is not done after the set-up.");
    mustBePlain(said, "The step Make your lead after the set-up");
  }, { needs: ["a18"] });

  await S.step("a25", "A · After the set-up the home is the normal console; the steps are in Settings", async () => {
    await page.goto(P, { waitUntil: "load" });
    const said = await see(page.locator("body"), "Select or start an agent.", "The home after the set-up is not the console");
    must(!said.includes("Set up ChoiBot"), "The home is still the Set-up page.");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Set-up", exact: true }).first().click();
    await see(page.locator("body"), "Set-up is done", "Settings does not say that the set-up is done");
    const all = await steps(page);
    const open = Object.values(all).filter((s) => s.state !== "done").map((s) => s.title);
    must(open.length === 0, `These steps are not done at the end of the path: ${open.join(", ")}`);
    must(!/uncaughtException/.test(A.read("state/choibot.log")), "The log of the console has an “uncaughtException” line.");
  }, { needs: ["a18"] });

  await S.step("a26", "A · Settings > Devices says in plain and true words how the console is protected", async () => {
    await page.goto(P, { waitUntil: "load" });
    await press(page.getByRole("button", { name: "Settings", exact: true }), async () => (await page.getByRole("button", { name: "Devices", exact: true }).count()) > 0, "Settings did not open");
    await page.getByRole("button", { name: "Devices", exact: true }).first().click();
    const said = await see(page.locator("body"), "Protection", "The Devices section has no Protection part");
    const part = said.split("Protection")[1] ?? "";
    mustBePlain(part, "Settings > Devices > Protection");
    must(!/system user/i.test(part), `Protection uses the words “system user”:\n${part.trim().slice(0, 400)}`);
    // Telegram is connected in this install (step a21): a tap on a card in the user's own chat answers as the user.
    if (S.ok("a21")) must(!/Devices pair from your server, not from Telegram\. With a fleet master chat connected/.test(part), `Protection names only the fleet master chat, but tickets come to the user's own chat here:\n${part.trim().slice(0, 400)}`);
  }, { needs: ["a7"] });

  await S.step("a27", "A · A command in a person's shell talks to its own console (the port is not the default one)", async () => {
    const log = A.read("state/net.log").length;
    const r = await A.callConsole("brain", "pair", "tablet");
    const tried = A.read("state/net.log").slice(log).trim();
    writeFileSync(join(A.state, "net.log"), A.read("state/net.log").slice(0, log));   // counted here, not in step z2
    must(tried === "", `\`brain pair\` did not call its own console on port ${A.port}. It tried: ${tried.split("\n")[0]}`);
    must(r.code === 0 && r.out.includes(`${P}/#pair=`), `\`brain pair\` gave no link for the private address:\n${r.out.replace(/#pair=\S+/g, "#pair=…").slice(0, 300)}`);
  }, { needs: ["a7"] });

  await S.step("a28", "A · A second run of the install line changes nothing", async () => {
    const unit = join(A.home, ".config/systemd/user/choibot.service"), settings = join(A.home, "choibot/app/.env");
    const was = { unit: sha256(unit), settings: sha256(settings), pid: A.servicePid(), devices: (await api(page, "/api/brain/devices")).body?.length };
    const r = await A.install();
    writeFileSync(join(OUT, "a-install-2.txt"), r.out);
    must(r.code === 0, `The second run ended with exit code ${r.code}.\n${r.out.slice(-1200)}`);
    for (const part of ["No new download.", "The code of ChoiBot is on your server. No new download.", "Claude Code is on your server"]) mustHave(r.out, part, "The output of the second run");
    must(sha256(unit) === was.unit, "The second run changed the service file.");
    must(sha256(settings) === was.settings, "The second run changed the settings of the console.");
    must(A.servicePid() === was.pid, "The second run started the console again.");
    must(!A.has("home/choibot/app/app") && readdirSync(A.home).filter((n) => /choibot/i.test(n)).length === 1, "The second run made a second copy.");
    must(A.read("state/sudo.log").trim() === "", "The second run ran sudo.");
    must(!CODE_RE.test(r.out.split("Done in")[1] ?? ""), "The second run printed a pairing code though a device is paired.");
    await page.goto(P, { waitUntil: "load" });
    must((await api(page, "/api/brain/devices")).body?.length === was.devices, "The paired devices are not the same after the second run.");
  }, { needs: ["a7"] });
}

// ---------------------------------------------------------------- install B

async function pathB() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pg = await ctx.newPage();
  S.pages.set("laptop B", pg);
  S.logs.set("console B", () => B.logTail());
  const f = flows(B, pg);
  let out = "";
  const failing = "Job for choibot.service failed";

  await S.step("b1", "B · A failed install step: the login is only an offer; with “no” the step prints its fix, no AI", async () => {
    await B.make(S.ok("a1") ? A : undefined);
    B.serviceEnv({ telegramApi: tg.api, ports: [Number(tg.api.split(":").pop())] });
    await B.tool("tailscale", "none");   // no Tailscale on this server: the SSH tunnel is the way in
    B.set("service", "stuck");
    // The person at the terminal presses Enter at the offer of the login: Enter means no.
    const r = await B.install(["ANSWER=Log in to Claude now=>"]);
    out = r.out;
    writeFileSync(join(OUT, "b-install-1.txt"), out);
    S.logs.set("install B", () => out.split("\n").slice(-40).join("\n"));
    must(r.code !== 0, "The install line ended with exit code 0 though a step failed.");
    mustHave(out, "Step 1 of 2 · Set up your server", "The output of the install line");
    // The one question of the install: only now, after a failed step.
    mustHave(out, "It is Claude Code, so it needs your Claude login.", "The output of the install line");
    mustHave(out, "Log in to Claude now, in this terminal?", "The output of the install line");
    mustHave(out, /No install agent: .*You can log in later on the page of ChoiBot\./, "The output of the install line");
    mustHave(out, "goes on where it stopped", "The output of the install line");
    must(!out.includes("claude.com/"), "A Claude login started though nobody said yes.");
    must(!B.has("home/.claude/.credentials.json"), "A Claude login is on the server though nobody said yes.");
    must(!out.includes("(the test's stand-in for the Claude Code session"), "An install agent session started with no Claude login.");
    must(!out.includes("Step 2 of 2"), "The install went on after the failed step.");
    must(B.read("state/sudo.log").trim() === "", "The install line ran sudo.");
    plainOutput(out, "The output of the failed install");
  });

  await S.step("b2", "B · The install line again, and “yes” to the offer: the login in the terminal, then the install agent repairs the step under its rules", async () => {
    B.set("claude-login", "ok");
    writeFileSync(join(B.state, "agent-calls"), [
      `Bash\t${JSON.stringify({ command: "cat ~/choibot/app/.env" })}`,
      `Bash\t${JSON.stringify({ command: "sudo apt-get install -y nginx" })}`,
      `WebFetch\t${JSON.stringify({ url: "https://example.com/fix.sh" })}`,
      `Bash\t${JSON.stringify({ command: "systemctl --user reset-failed choibot.service" })}`,
    ].join("\n") + "\n");
    // The person at the terminal: "y" to the offer of the login, then Enter to start the agent.
    const r = await B.install(["ANSWER=Log in to Claude now=>y", "ANSWER=Press Enter to start it=>"]);
    out = r.out;
    writeFileSync(join(OUT, "b-install-2.txt"), out);
    must(r.code === 0, `The install line ended with exit code ${r.code}.\n${out.slice(-1800)}`);
    mustHave(out, "✔ Logged in as ada@example.invalid.", "The output of the install line");
    mustHave(out, "(the test's stand-in for the Claude Code session. Each call goes through the real rule hook.)", "The output of the install line");
    const rule = (command) => /rule: (\w+)/.exec(out.split(`(${command})`)[1] ?? "")?.[1];
    must(rule("cat ~/choibot/app/.env") === "deny", `The rule hook answered “${rule("cat ~/choibot/app/.env")}” to a read of the settings file. It must be “deny”.`);
    must(rule("sudo apt-get install -y nginx") === "ask", `The rule hook answered “${rule("sudo apt-get install -y nginx")}” to a sudo command. It must be “ask”.`);
    must(rule("https://example.com/fix.sh") === "deny" || /WebFetch\([^)]*\)\s+rule: deny/.test(out), "The rule hook did not deny a web tool.");
    must(rule("systemctl --user reset-failed choibot.service") === "allow", "The rule hook did not allow the repair step of the console's own service.");
    mustHave(out, "Step 1 of 2 · Set up your server, again", "The output of the install line");
    mustHave(out, /Done in \d+ min \d+ s\. ChoiBot runs on your server\./, "The output of the install line");
    must(B.read("state/sudo.log").trim() === "", "The install agent ran sudo.");
    must(await B.up(), "The console does not answer after the repair.");
    plainOutput(out.split("(the test's stand-in")[0] + (out.split("Step 1 of 2 · Set up your server, again")[1] ?? ""), "The output of the repaired install");
    B.fakeGithub(REPOS);
    await B.makeRemote("ada-dev/hello");
  }, { needs: ["b1"] });

  await S.step("b3", "B · No Tailscale: the install gives the tunnel line and the two commands for later", async () => {
    mustHave(out, `ssh -N -L ${B.port}:127.0.0.1:${B.port} `, "The output of the install line");
    mustHave(out, "Tailscale is not on your server.", "The output of the install line");
    mustHave(out, "sudo tailscale up --operator=", "The output of the install line");
  }, { needs: ["b2"] });

  await S.step("b4", "B · A wrong pairing code, and a code that is spent", async () => {
    const scriptCode = CODE_RE.exec(out.split("Pair your first device")[1] ?? "")?.[0];
    must(scriptCode, "The install line printed no code for the first device.");
    // 5 codes that are not the code of the script. (A wrong code made from the real one by a
    // change of its last character can BE the real one: that made this step fail 1 time in 8.)
    const wrongs = ["2A2A-2A2A", "3B3B-3B3B", "4C4C-4C4C", "5D5D-5D5D", "6E6E-6E6E", "7F7F-7F7F"].filter((c) => c !== scriptCode).slice(0, 5);
    await pg.goto(B.base, { waitUntil: "load" });
    await pairWith(pg, wrongs[0]);
    mustHave(await text(pg.locator("main [role=alert]")), "This code is not correct. Check it and try again.", "The pairing screen");
    for (const wrong of wrongs.slice(1)) {
      await pg.locator("main input").first().fill(wrong);   // typing removes the last answer
      await pairWith(pg, wrong);
    }
    mustHave(await text(pg.locator("main [role=alert]")), "Too many wrong codes, so this code stopped.", "The pairing screen");
    await pg.locator("main input").first().fill("");
    await pairWith(pg, scriptCode);
    mustHave(await text(pg.locator("main [role=alert]")), "This code does not work now.", "The pairing screen, with the right code after it was spent");
    must((await (await fetch(`http://127.0.0.1:${B.port}/api/chief/pair/first`)).json()).locked === true, "The console is not locked any more.");
  }, { needs: ["b2"] });

  await S.step("b5", "B · A new code from the server pairs the device at the tunnel address", async () => {
    await pg.goto(B.base, { waitUntil: "load" });
    await pairWith(pg, await newCode(B));
    mustHave(await body(pg), "This device is paired.", "The pairing screen");
    await pg.getByRole("button", { name: "Open ChoiBot" }).click();
    await see(pg.locator("body"), "Set up ChoiBot", "The console did not open after the pairing");
  }, { needs: ["b2"] });

  await S.step("b6", "B · With the SSH tunnel only, the step to do now is Connect GitHub", async () => {
    const said = await see(pg.locator("body"), /Step \d of 9 · /, "The Set-up page has no line with the step to do now");
    const now = /Step \d of 9 · [^\n]+/.exec(said)[0];
    must(now.includes("Connect GitHub"), `The user came in through the SSH tunnel, as the install line said. The page says “${now}” and gives the Tailscale step as the one to do now.`);
  }, { needs: ["b5"] });

  await S.step("b7", "B · No Claude login: one plain line says that the guide is off, and the list works", async () => {
    const r = await B.sh("$HOME/.local/bin/claude auth logout");
    must(r.code === 0, `The fake logout failed:\n${r.out}`);
    await f.recheck("claude", "turn", "The step Log in to Claude is not open after the logout");
    const said = await body(pg);
    must((await pg.locator("section[aria-label=Guide]").count()) === 0 && (await pg.getByLabel("Ask the guide").count()) === 0, "The chat of the guide is on the page with no Claude login.");
    mustHave(said, /guide/i, "The Set-up page with no Claude login");
    mustBePlain(said, "The Set-up page with no Claude login");
  }, { needs: ["b5"] });

  await S.step("b8", "B · The GitHub code runs out: “New code” works (the guide is off)", () => f.expiredCode(), { needs: ["b5"] });
  await S.step("b9", "B · The commit name (the guide is off)", () => f.commitName(), { needs: ["b8"] });
  await S.step("b10", "B · The repo copy fails one time: the row says why, the second press works", () => f.repo({ fail: true }), { needs: ["b9"] });

  await S.step("b11", "B · The plan limit: the guide closes with the time it comes back, and the list works", async () => {
    const r = await B.cli("login");
    must(r.code === 0 && r.out.includes("Logged in as"), `The login did not work:\n${r.out.slice(-400)}`);
    await f.recheck("claude", "done", "The step Log in to Claude is not done after the login");
    const guide = await openGuide(pg, 30_000);   // the guide is back with the login
    await guide.getByLabel("Ask the guide").waitFor({ timeout: 30_000 });
    B.set("guide-fail", `limit:${Math.floor(Date.now() / 1000) + 2 * 3600}`);
    await guide.getByLabel("Ask the guide").fill("What comes next?");
    await guide.getByLabel("Ask the guide").press("Enter");
    const said = await see(pg.locator("body"), /plan|limit/i, "The page does not say that the Claude plan is at its limit");
    await until(async () => (await pg.getByLabel("Ask the guide").count()) === 0, "The chat of the guide stays open at the plan limit");
    mustBePlain(said, "The Set-up page at the plan limit");
  }, { needs: ["b10"] });

  await S.step("b12", "B · The first agent stops with no pull request: the row says so, “Try again” works", async () => {
    await f.agentStops();
    await f.pullRequest();
  }, { needs: ["b10"] });

  await S.step("b13", "B · The ticket in the row; Merge from the row (the guide is off)", () => f.merge(), { needs: ["b12"] });

  await S.step("b14", "B · With the SSH tunnel only, the set-up ends: the done screen shows", async () => {
    await until(async () => (await steps(pg)).merge?.state === "done", "The step Merge the first PR is not done on the server", 30_000);
    // The done screen comes by itself. "Check again" is what a person presses when it does not.
    if (!(await pg.locator("[data-end]").count())) {
      const all = pg.getByRole("button", { name: /^All steps/ });
      if ((await all.getAttribute("aria-expanded", { timeout: 2000 }).catch(() => null)) === "false") await all.click({ timeout: 2000 }).catch(() => {});
      await pg.getByRole("button", { name: "Check again" }).first().click({ timeout: 2000 }).catch(() => {});
    }
    await see(pg.locator("[data-end]").first(), "Set-up is done", "The first pull request is merged, but the page shows no done screen: a step is still open for a user of the SSH tunnel", 15_000);
  }, { needs: ["b13"] });

  await S.step("b15", "B · Add a device at the tunnel address: the page says what a new device needs", async () => {
    await pg.goto(B.base, { waitUntil: "load" });
    await press(pg.getByRole("button", { name: "Settings", exact: true }), async () => (await pg.getByRole("button", { name: "Devices", exact: true }).count()) > 0, "Settings did not open");
    await pg.getByRole("button", { name: "Devices", exact: true }).first().click();
    await pg.getByRole("button", { name: /Add a device/ }).first().click();
    const said = await see(pg.locator("body"), "cannot open this address", "The page gives a code picture for an address that works on this computer only");
    mustHave(said, "the private address of your server", "The Add a device part");
    mustBePlain(said.split("Paired devices")[1] ?? said, "The Devices section at the tunnel address");
  }, { needs: ["b5"] });

  await S.step("b16", "B · Tailscale comes later: “Add a device” at the tunnel address pairs this browser at the private address, with no command", async () => {
    // The user installs Tailscale and runs the one command that needs root steps: `access`.
    await B.tool("tailscale", "no-address");
    const r = await B.cli("access");
    mustHave(r.out, `✔ The private address is ready: ${P}`, "The output of `access`");
    must(await B.up(), "The console does not answer after it took the private address.");
    // The private address of THIS install, and a browser that finds it. The browser has what
    // the tunnel browser has (the pairing of localhost).
    mkdirSync(join(OUT, "b"), { recursive: true });
    const addressB = await fakePrivateAddress({ name: PRIVATE_NAME, target: B.port, dir: join(OUT, "b") });
    const browserB = await chromium.launch({ headless: true, args: ["--no-sandbox", `--host-resolver-rules=MAP ${PRIVATE_NAME} 127.0.0.1:${addressB.port}`] });
    try {
      const both = await browserB.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 }, storageState: await ctx.storageState() });
      const local = await both.newPage();
      S.pages.set("laptop B at the tunnel", local);
      // At the private address this browser is not paired yet.
      const priv = await both.newPage();
      S.pages.set("laptop B at the private address", priv);
      await priv.goto(P, { waitUntil: "load" });
      must((await api(priv, "/api/brain/devices")).status === 403, "The browser is paired at the private address before the step.");
      const count = (await api(pg, "/api/brain/devices")).body?.length;
      // At the tunnel address: "Add a device" gives the code for the private address.
      await local.goto(B.base, { waitUntil: "load" });
      await press(local.getByRole("button", { name: "Settings", exact: true }), async () => (await local.getByRole("button", { name: "Devices", exact: true }).count()) > 0, "Settings did not open");
      await local.getByRole("button", { name: "Devices", exact: true }).first().click();
      await local.getByRole("button", { name: /Add a device/ }).first().click();
      const panel = local.locator('[data-add="code"][data-private]');
      const said = await see(panel, "your server's private address", "“Add a device” at the tunnel address gives no code for the private address");
      mustHave(said, PRIVATE_NAME, "The Add a device part");
      mustBePlain(said, "The Add a device part at the tunnel address");
      await shot(local, "add-a-device-at-the-tunnel-address");
      const href = await panel.locator("[data-add-open]").getAttribute("href");
      must(typeof href === "string" && href.startsWith(`${P}/pair#code=`), `The link of the part is “${String(href).replace(/code=.*/, "code=…")}”.`);
      // One press on the page that the link opens: this browser is paired at the private address.
      await priv.goto(href, { waitUntil: "load" });
      await press(priv.getByRole("button", { name: "Add this device" }), async () => /This device is added\./.test(await body(priv)), "The browser did not pair at the private address");
      // The page opens the console by itself after the "added" line.
      await until(async () => (await api(priv, "/api/brain/devices")).status === 200, "The console does not take this browser as paired at the private address", 20_000);
      must((await api(priv, "/api/brain/devices")).body?.length === count + 1, "The console does not have one more paired device.");
      await see(local.locator("body"), /added/i, "The page at the tunnel address does not say that the device was added");
    } finally {
      await browserB.close().catch(() => {});
      await addressB.close();
      S.pages.delete("laptop B at the tunnel");
      S.pages.delete("laptop B at the private address");
    }
  }, { needs: ["b5"] });

  // A hosted console has no terminal: its first device pairs with the claim link of the
  // first-start file (server/chief/claimlink.ts). The test makes the file that an image's
  // first-boot step writes, for this console that has no paired device any more.
  const chiefDir = join(B.home, ".local/share/choibot/chief");
  const secretOf = () => randomBytes(32).toString("base64url");
  const hashOf = (k) => createHash("sha256").update(k, "utf8").digest("hex");
  const firstStart = (k, expiresAt) => writeFileSync(join(chiefDir, "first-start.json"), JSON.stringify({ v: 1, server: "srvtest1", claim: { sha256: hashOf(k), expiresAt } }), { mode: 0o600 });
  // The device that asks was used last (its own call just now): it goes last. The page leaves the
  // console first, and the calls go from here with its token: when its own device is revoked, the
  // console's page moves on by itself (to /pair, or a reload: src/lib/chief.ts), and that move
  // would cut the next navigation of the test ("interrupted by another navigation").
  const revokeAll = async (who) => {
    const token = await who.evaluate(() => localStorage.getItem("choibot.userToken"));
    await who.goto("about:blank");
    const call = async (path, method = "GET") => {
      const r = await fetch(`${B.base}${path}`, { method, headers: { "x-choibot-user": token ?? "", ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const list = ((await call("/api/brain/devices")).body ?? []).sort((x, y) => x.lastUsedAt - y.lastUsedAt);
    for (const d of list) await call(`/api/brain/devices/${d.label}/revoke`, "POST");
    await until(async () => (await (await fetch(`${B.base}/api/chief/pair/first`)).json()).locked === true, "The console is not locked after the last device was revoked");
  };
  let link = "";

  // The owner's phone: a browser of its own, for b17 and b18.
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const op = await owner.newPage();
  S.pages.set("owner B", op);

  await S.step("b17", "B · Hosted: a link that is too old says where a new link comes from; the right link pairs the first device with one press", async () => {
    must(existsSync(join(chiefDir, "user-devices.json")), `The data folder of the console is not at ${chiefDir}.`);
    await revokeAll(pg);
    // Console B paired its first device with the code of the box (b5). So its claim state says
    // that a device was paired once, and a first-start file that comes later is removed unread:
    // it never opens this console again. The pairing screen keeps the words of a console of the
    // owner's own server.
    const late = secretOf();
    firstStart(late, Date.now() + 24 * 3_600_000);
    await op.goto(`${B.base}/first-run#k=${late}`, { waitUntil: "load" });
    const refused = await see(op.locator("main"), "does not work now", "A first-start file after a pairing opens the console again");
    mustHave(refused, /run \S+ pair on your server/, "The pairing screen after a late first-start file");
    must((await op.getByRole("button", { name: "This is my console" }).count()) === 0, "A first-start file after a pairing gives a button that pairs.");
    must(!existsSync(join(chiefDir, "first-start.json")), "The console did not remove the late first-start file.");
    // A hosted console has no paired device before its first one. The test removes the claim
    // state of console B, so that B is as a console that was never paired.
    rmSync(join(chiefDir, "claim-link.json"), { force: true });
    // A link that is too old: plain words, the dashboard, no code field.
    const old = secretOf();
    firstStart(old, Date.now() - 1000);
    await op.goto("about:blank");
    await op.goto(`${B.base}/first-run#k=${old}`, { waitUntil: "load" });
    const said = await see(op.locator("main"), "does not work now", "The pairing screen says nothing about a link that is too old");
    mustHave(said, "Make a new link on your ChoiBot dashboard.", "The pairing screen with a link that is too old");
    must((await op.getByRole("textbox", { name: "Code from your server" }).count()) === 0, "A hosted console shows the code field of a terminal.");
    must(!op.url().includes("#"), `The secret stays in the address bar: ${op.url().replace(/#.*/, "#…")}`);
    mustBePlain(said, "The pairing screen with a link that is too old");
    must(!existsSync(join(chiefDir, "first-start.json")), "The console did not remove the first-start file.");
    // A link that works, and first a wrong one of the same shape.
    link = secretOf();
    firstStart(link, Date.now() + 24 * 3_600_000);
    const wrong = (link[0] === "A" ? "B" : "A") + link.slice(1);
    // The link opened in the same tab: only the part after "#" changes, the page does not load again.
    await op.goto(`${B.base}/first-run#k=${wrong}`, { waitUntil: "load" });
    await op.getByRole("button", { name: "This is my console" }).waitFor({ timeout: 15_000 });
    await press(op.getByRole("button", { name: "This is my console" }), async () => (await op.locator("main [role=alert]").count()) > 0, "The pairing screen gave no answer to a wrong link");
    mustHave(await text(op.locator("main [role=alert]")), "This link is not the link of this console.", "The pairing screen with a wrong link");
    // The link opened as a new page.
    await op.goto("about:blank");
    await op.goto(`${B.base}/first-run#k=${link}`, { waitUntil: "load" });
    const asked = await see(op.locator("main"), "You opened the link of your new console.", "The link of the dashboard does not open the press of the owner");
    mustBePlain(asked, "The pairing screen of the claim link");
    await shot(op, "claim-link");
    await op.getByRole("textbox", { name: "Name of this device" }).fill("mira-phone");
    await press(op.getByRole("button", { name: "This is my console" }), async () => /This device is paired/.test(await body(op)), "The right link did not pair the device");
    await op.getByRole("button", { name: "Open ChoiBot" }).click();
    await until(async () => (await api(op, "/api/brain/devices")).status === 200, "The console does not take the device of the link as paired", 20_000);
    const list = (await api(op, "/api/brain/devices")).body.map((d) => d.label);
    must(list.length === 1 && list[0] === "mira-phone", `The paired devices are ${JSON.stringify(list)}.`);
    // Nothing of the secret on the server: not the secret, not its hash (the link ended).
    const kept = readFileSync(join(chiefDir, "claim-link.json"), "utf8");
    must(!kept.includes(hashOf(link)) && JSON.parse(kept).ended === "used", `The console keeps the claim link after the pairing: ${kept.slice(0, 120)}`);
    must(!B.logTail(400).includes(link) && !B.logTail(400).includes(hashOf(link)), "The log of the console has the secret or its hash.");
  }, { needs: ["b5"] });

  await S.step("b18", "B · Hosted: the link works one time; after the last device is revoked, it does not pair again", async () => {
    await revokeAll(op);
    await op.goto(`${B.base}/first-run#k=${link}`, { waitUntil: "load" });
    const said = await see(op.locator("main"), "does not work now", "The used link opens the press of the owner again");
    mustHave(said, "Make a new link on your ChoiBot dashboard.", "The pairing screen with a used link");
    must((await op.getByRole("button", { name: "This is my console" }).count()) === 0, "The used link has a button that pairs.");
    const r = await (await fetch(`${B.base}/api/chief/pair/first`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ claim: link, label: "again" }) })).json().catch(() => null);
    must(r?.token === undefined, "The used link paired a device.");
  }, { needs: ["b17"] });

  await owner.close().catch(() => {});
  S.pages.delete("owner B");
  await ctx.close().catch(() => {});
  S.pages.delete("laptop B");
}

// ---------------------------------------------------------------- install C

// Install C's pictures (--shots <folder>): nogh-<n>.png, and one line for each in
// nogh-captions.txt. A picture that is not saved is only a line of the output: the checks decide.
let pictures = 0;
// `n` gives the picture a fixed number (the other pictures count on from the last one).
async function picture(pg, loc, caption, { phone = false, n } = {}) {
  if (!SHOTS) return;
  const name = `nogh-${n ?? ++pictures}.png`;
  const size = pg.viewportSize();
  try {
    if (phone) { await pg.setViewportSize({ width: 390, height: 844 }); await sleep(1000); }
    await (loc && !phone ? loc : pg).screenshot({ path: join(SHOTS, name), timeout: 10_000 });
    appendFileSync(join(SHOTS, "nogh-captions.txt"), `${name}  ${caption}\n`);
  } catch (e) {
    console.log(`  (the picture ${name} was not saved: ${e?.message?.split("\n")[0]})`);
  } finally {
    if (phone && size) { await pg.setViewportSize(size).catch(() => {}); await sleep(1000); }
  }
}

// In place of the fake GitHub: gh with no login. It says what gh says with no login, and each
// call is one line in calls.log. No call leaves the machine.
const noLoginGh = (root) => [
  "#!/bin/sh",
  "# Install C of the path test: GitHub is not connected. Each call is one line in calls.log.",
  `printf 'gh %s\\n' "$*" >>'${root.state}/calls.log'`,
  "echo 'To get started with GitHub CLI, please run:  gh auth login' >&2",
  "exit 4",
  "",
].join("\n");

// The gh calls that ask only "is GitHub connected?" (the login of the account). They name no repo.
const LOGIN_READS = [/^gh api user$/, /^gh api user --jq \.login$/];

async function pathC() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pg = await ctx.newPage();
  S.pages.set("laptop C", pg);
  S.logs.set("console C", () => C.logTail());
  const f = flows(C, pg, { repo: LOCAL_REPO });
  const repoDir = join(C.home, "workspace", LOCAL_REPO);
  const git = (words) => C.sh(`git -C ${repoDir} ${words}`);
  const commit = 'docs: add a "Run it locally" section to the README';
  const tickets = async () => (await api(pg, "/api/queue?status=all")).body?.items ?? [];
  const detail = pg.locator("section[data-queue-detail]").first();
  // A text on the page with each run of white space as one space (a label and its value are two
  // elements: innerText puts a line break between them).
  const seeFlat = (loc, part, what, ms = 30_000) => {
    let last = "";
    return until(async () => { last = (await text(loc)).replace(/\s+/g, " "); return last.includes(part) ? last : false; }, what, ms)
      .catch((e) => { throw new Fail(`${e.message.split("\n")[0]}\n--- the page said:\n${last.slice(-1500)}`); });
  };
  let out = "", scriptCode = "", item = null, branch = "", tip = "";
  if (SHOTS) writeFileSync(join(SHOTS, "nogh-captions.txt"), "");

  await S.step("c1", "C · The install line, with no Tailscale; GitHub is not connected", async () => {
    await C.make(S.ok("a1") ? A : S.ok("b2") ? B : undefined);
    C.serviceEnv({ telegramApi: tg.api, ports: [Number(tg.api.split(":").pop())] });
    await C.tool("tailscale", "none");
    const r = await C.install();
    out = r.out;
    writeFileSync(join(OUT, "c-install.txt"), out);
    S.logs.set("install C", () => out.split("\n").slice(-40).join("\n"));
    must(r.code === 0, `The install line ended with exit code ${r.code}.\n${out.slice(-1500)}`);
    mustHave(out, /Done in \d+ min \d+ s\. ChoiBot runs on your server\./, "The output of the install line");
    scriptCode = CODE_RE.exec(out.split("Pair your first device")[1] ?? "")?.[0] ?? "";
    must(scriptCode, "The install line printed no code for the first device.");
    writeFileSync(join(C.dir, "fakebin/gh"), noLoginGh(C));
    chmodSync(join(C.dir, "fakebin/gh"), 0o755);
  });

  await S.step("c2", "C · Pair the first device, and log in to Claude on the page", async () => {
    await pg.goto(C.base, { waitUntil: "load" });
    await pairWith(pg, scriptCode);
    mustHave(await body(pg), "This device is paired.", "The pairing screen");
    await pg.getByRole("button", { name: "Open ChoiBot" }).click();
    await see(pg.locator("body"), "Set up ChoiBot", "The console did not open after the pairing");
    const r = await f.open("claude");
    await r.getByRole("button", { name: "Log in to Claude", exact: true }).click();
    const card = r.locator("[data-part=claude-login]");
    await card.locator("input").waitFor({ timeout: 20_000 });
    await card.locator("input").fill("good-code-1234#state");
    await r.getByRole("button", { name: "Finish", exact: true }).click();
    await f.state("claude", "done", "The step Log in to Claude is not done after the login on the page");
    await see(pg.locator("body"), "Step 5 of 9 · Connect GitHub", "After the login the step to do now is not Connect GitHub");
  }, { needs: ["c1"] });

  // The second way of step 5: the quiet link under its action changes the card in place.
  const localForm = async (r) => {
    const form = r.locator("[data-part=local-repo]");
    if ((await form.count()) === 0) {
      await press(r.getByRole("button", { name: LOCAL_LINK, exact: true }), async () => (await form.count()) > 0, "The quiet link does not open the second way");
    }
    return form;
  };

  await S.step("c3", "C · Connect GitHub: no warning at the start; the quiet link “No GitHub? Keep the code on your server” changes the card in place", async () => {
    const r = await f.open("github");
    await r.getByRole("button", { name: "Connect GitHub", exact: true }).waitFor({ timeout: 20_000 });
    await see(r.locator("[data-part=state-line]"), LOCAL_LINK, "The card Connect GitHub has no quiet link to the second way");
    const start = await text(r);
    must(!/GitHub answered|not logged in/.test(start), `The start of the card Connect GitHub has a warning:\n${start}`);
    must((await r.locator("[data-tone=warn]").count()) === 0, "The start of the card Connect GitHub has an orange line.");
    must((await r.locator("[data-part=local-repo]").count()) === 0, "The card Connect GitHub shows the second way before the press on its link.");
    await picture(pg, r, "Set-up, step 5 at the start (1280x900): Connect GitHub, its button, and under it the quiet link “No GitHub? Keep the code on your server”.");
    const form = await localForm(r);
    const said = await see(r, LOCAL_TITLE, "The press on the quiet link does not change the title of the card");
    must(!said.includes("Connect GitHub"), `The second way still says Connect GitHub:\n${said}`);
    const name = await form.getByLabel("Name of the repo").inputValue();
    must(name === LOCAL_REPO, `The name field of the second way says “${name}”, not “${LOCAL_REPO}”.`);
    must(!said.includes("Commits get the name ChoiBot."), "The second way has the small print on the name for commits.");
    must(await form.getByRole("button", { name: "Make the repo", exact: true }).isVisible(), "The second way has no button “Make the repo”.");
    must(await form.getByRole("button", { name: "Use GitHub", exact: true }).isVisible(), "The second way has no link “Use GitHub”.");
    mustBePlain(said, "The second way");
    await picture(pg, r, "Set-up, step 5 after the press on the link (1280x900): “Keep the code on your server”, the name my-project, “Make the repo”, and the link “Use GitHub”.");
    await picture(pg, null, "The same step 5 at phone size (390x844).", { phone: true });
  }, { needs: ["c2"] });

  await S.step("c4", "C · A folder with the name is there: the card says so; after it goes, “Try again” makes the repo (steps 5 and 6 done); opened again, they name the repo", async () => {
    mkdirSync(repoDir, { recursive: true });
    const r = await f.open("github");
    const form = await localForm(r);
    await form.getByRole("button", { name: "Make the repo", exact: true }).click();
    await see(form.locator("[data-part=state-line]"), "A folder with this name is on your server.", "The card does not say that the folder is there");
    await form.getByRole("button", { name: "Try again", exact: true }).waitFor({ timeout: 10_000 });
    must(await form.getByRole("button", { name: "Use GitHub", exact: true }).isVisible(), "The refusal has no link “Use GitHub” in its state line.");
    must(!C.has(`home/workspace/${LOCAL_REPO}/.git`), "The refused press made a repo in the folder that was there.");
    await picture(pg, r, "The refusal: a folder my-project is on the server. The card says so, and its button says “Try again”.");
    rmdirSync(repoDir);
    await form.getByRole("button", { name: "Try again", exact: true }).click();
    await f.state("github", "done", "The step Connect GitHub is not done after “Make the repo”");
    await f.state("repo", "done", "The step Pick a repo is not done after “Make the repo”");
    const all = await steps(pg);
    mustHave(all.github?.text ?? "", "No GitHub", "The GitHub step of the server");
    // Opened again from "All steps": each step names the repo; no second "Make the repo", no list.
    const again = async (id, line, what) => {
      await f.open(id);
      const card = pg.locator(`section[data-step=${id}]`);
      const said = await see(card, line, `${what} opened again does not name the repo`);
      mustHave(said, "Done", `${what} opened again`);
      must(!/Make the repo|No GitHub\?|GitHub did not|Use this repo/.test(said), `${what} opened again shows more than its line:\n${said}`);
      must((await card.locator("input").count()) === 0, `${what} opened again has a field.`);
      return card;
    };
    const five = await again("github", `No GitHub. Your code is in ${LOCAL_REPO} on your server.`, "Step 5");
    must(await five.getByRole("button", { name: "Connect GitHub", exact: true }).isVisible(), "Step 5 opened again has no link “Connect GitHub”.");
    await picture(pg, five, "Step 5 opened again after “Make the repo”: Done, where the code is, and the quiet link “Connect GitHub”.");
    const six = await again("repo", `Your repo: ${LOCAL_REPO}, on your server.`, "Step 6");
    await picture(pg, six, "Step 6 opened again after “Make the repo”: Done and the repo on the server.");
    await six.getByRole("button", { name: "Back", exact: true }).click();
    await pg.locator("section[data-step=github], section[data-step=repo]").waitFor({ state: "detached", timeout: 10_000 });
  }, { needs: ["c3"] });

  await S.step("c5", "C · The repo is on the server: the branch main, one first commit with the name ChoiBot, no remote", async () => {
    const head = (await git("symbolic-ref --short HEAD")).out.trim();
    must(head === "main", `The branch of the new repo is “${head}”, not main.`);
    const first = (await git("log --max-parents=0 --format='%an <%ae>|%cn <%ce>' main")).out.trim().split("\n");
    must(first.length === 1 && first[0] === `${NEUTRAL}|${NEUTRAL}`, `The first commit of the repo has the author and committer “${first.join(" / ")}”, not “${NEUTRAL}”.`);
    const remotes = (await git("remote")).out.trim();
    must(remotes === "", `The new repo has a remote: ${remotes}`);
    const cfg = C.read("home/.gitconfig");
    must(/name = ChoiBot/.test(cfg) && /email = console@noreply\.invalid/.test(cfg), "git on the server has no name for commits after “Make the repo”.");
  }, { needs: ["c4"] });

  await S.step("c6", "C · The lead and its helper: a commit on the helper's branch and its branch ticket, with no push", async () => {
    C.set("agent-mode", "local");
    await f.startAgent();
    item = await until(async () => (await tickets()).find((i) => i.kind === "pr" && i.pr && "local" in i.pr) ?? false,
      `No branch ticket came to the Queue.\n--- the fake agents said:\n${C.read("state/agent.log").slice(-800)}`, 60_000, 500);
    branch = item.pr.local.branch;
    must(item.title === PR_TITLE, `The branch ticket has the title “${item.title}”.`);
    mustHave(C.read("state/agent.log"), `branch ${branch}: its ticket was added`, "The log of the fake agents");
    must((await git(`log -1 --format=%s '${branch}'`)).out.trim() === commit, `The branch ${branch} has no commit of the helper.`);
    must((await git(`merge-base --is-ancestor '${branch}' main`)).code !== 0, `The branch ${branch} is in main before the merge.`);
    tip = (await git(`rev-parse '${branch}'`)).out.trim();
    await f.state("agent", "done", "The step Start the first agent is not done after the branch ticket", 60_000);
  }, { needs: ["c5"] });

  await S.step("c7", "C · The set-up card of the first merge: the branch ticket, with branch words and no GitHub words", async () => {
    const r = await f.open("merge");
    const card = r.locator("[data-part=ticket]");
    await see(card, PR_TITLE, "The step Merge the first PR does not show the branch ticket");
    const head = (await text(card.locator("[data-part=where]").first())).replace(/\s+/g, " ").trim();
    must(/^Branch /.test(head) && head.includes(branch), `The line under the title says “${head}”, not “Branch ${branch}”.`);
    must(!/Pull request|GitHub/.test(head), `The line under the title has GitHub words: “${head}”.`);
    must(!(await text(card)).includes("Open on GitHub"), "The ticket card has a link to GitHub.");
    const btn = card.locator("[data-merge] button").first();
    await until(async () => (await btn.innerText({ timeout: 2000 }).catch(() => "")).includes("Merge into main") || false, "The ticket card has no button “Merge into main”", 20_000, 300);
    await picture(pg, card, `Set-up, the step “Merge the first PR”: the card of the branch ticket. The line under its title says “Branch ${branch}”; its button says “Merge into main”.`, { n: 8 });
  }, { needs: ["c6"] });

  const mergeButton = () => detail.getByRole("button", { name: `Merge branch ${branch} into main`, exact: true });
  await S.step("c8", "C · The Queue: the branch ticket names its branch, shows its diff from git on the server, and has “Merge into main”", async () => {
    await pg.locator('button[title="Decisions waiting on you"]').click();
    await until(async () => {
      if ((await detail.count()) && (await text(detail).catch(() => "")).includes(PR_TITLE)) return true;
      await pg.getByRole("listbox", { name: "Open" }).getByText(PR_TITLE).first().click({ timeout: 3000 }).catch(() => {});
      return false;
    }, "The Queue does not open the branch ticket", 30_000, 500);
    await seeFlat(detail, `Branch ${branch}`, "The ticket in the Queue does not name its branch");
    // The shown word of a branch ticket is "Branch" in the pane head and "branch" in its row, not "PR".
    const paneSaid = await text(detail);
    must(paneSaid.includes("Branch · ") && !/\bPR · /.test(paneSaid), `The head of the branch ticket does not say “Branch”:\n${paneSaid.slice(0, 400)}`);
    const rowSaid = await text(pg.getByRole("listbox", { name: "Open" }));
    must(rowSaid.includes("branch · ") && !/\bpr · /.test(rowSaid), `The row of the branch ticket does not say “branch”:\n${rowSaid.slice(0, 400)}`);
    await until(async () => ((await mergeButton().count()) > 0 && (await mergeButton().innerText({ timeout: 2000 })).includes("Merge into main")) || false,
      "The ticket in the Queue has no button “Merge into main”", 20_000, 300);
    await picture(pg, null, `The Queue: the branch ticket. Its row says “branch”, its head says “Branch”. The facts row says “Branch ${branch}” with “Diff”; the foot has “Merge into main”.`);
    await detail.getByRole("button", { name: "Diff", exact: true }).click();
    const said = await seeFlat(detail, `branch ${branch} · base main · 1 changed file`, "The diff of the branch does not show");
    mustHave(said, "README.md", "The diff of the branch");
    await picture(pg, detail, `The diff of the branch ticket: “branch ${branch} · base main · 1 changed file”, README.md, from git on the server.`);
    await detail.getByRole("button", { name: "Close the diff" }).click({ timeout: 5000 }).catch(() => {});
  }, { needs: ["c6"] });

  await S.step("c9", "C · “Merge into main”: the confirm names the head, the press sends that head, main gets the helper's commit, and the ticket says “Branch merged”", async () => {
    let posted = null;
    const seen = (req) => {
      try { if (req.method() === "POST" && /^\/api\/queue\/[^/]+\/merge$/.test(new URL(req.url()).pathname)) posted = req.postDataJSON(); } catch { /* not JSON */ }
    };
    pg.on("request", seen);
    try {
      await mergeButton().click();
      const box = detail.locator("[data-merge][data-confirm]");
      const said = await seeFlat(box, "Merge into main?", "The press does not show the confirm");
      const head7 = new RegExp(`Branch ${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} · 1 commit · ([0-9a-f]{7})(?![0-9a-f])`).exec(said)?.[1];
      must(head7 === tip.slice(0, 7), `The confirm names the head “${head7}”; the branch is at ${tip.slice(0, 7)}.\n${said}`);
      await picture(pg, detail, `The confirm line: “Merge into main?” over “Branch ${branch} · 1 commit · ${head7}”, with Merge and Cancel.`);
      await box.getByRole("button", { name: "Merge", exact: true }).click();
      await until(() => posted, "The press sent no merge to the console", 15_000, 100);
      must(posted.method === "merge" && typeof posted.head === "string", `The merge request has the body ${JSON.stringify(posted)}.`);
      must(posted.head.slice(0, 7) === head7 && posted.head === tip, `The merge request sends the head ${posted.head}; the confirm showed ${head7}.`);
      await until(async () => (await git(`merge-base --is-ancestor ${tip} main`)).code === 0, "main does not have the helper's commit", 20_000, 300);
      mustHave((await git("log main --format=%s")).out, commit, "git log main");
      await until(async () => (await tickets()).some((i) => i.id === item.id && i.status === "withdrawn" && i.lastError === "merged"),
        "The branch ticket is not closed as merged", 30_000, 300);
      // The merged state: the ticket leaves the open list at once, so it is under "Done today",
      // with branch words. A closed ticket opens in its own pane (no data-queue-detail), with a closed foot.
      const fold = pg.getByRole("group", { name: "Done today" });
      const btn = fold.getByRole("button", { name: /^Done today/ });
      if ((await btn.getAttribute("aria-expanded", { timeout: 5000 })) === "false") await btn.click({ timeout: 5000 });
      const row = fold.locator("[data-done]").filter({ hasText: PR_TITLE }).first();
      const rowSaid = await seeFlat(row, "Branch merged", "The merged ticket under “Done today” does not say “Branch merged”");
      must(!rowSaid.includes("PR merged"), `The merged branch ticket says “PR merged”: “${rowSaid}”.`);
      try {
        await row.click({ timeout: 5000 });
        const pane = pg.locator('section[aria-label="Item detail"]').filter({ has: pg.locator("[data-closed]") }).filter({ hasText: PR_TITLE }).first();
        await pane.waitFor({ timeout: 10_000 });
        const closed = (await text(pane.locator("[data-closed]"))).replace(/\s+/g, " ").trim();
        await picture(pg, null, `After the merge: the Queue has no open ticket; the ticket is open from “Done today”, and its foot says “${closed}”.`);
      } catch (e) {
        console.log(`  (no picture of the merged state: ${e?.message?.split("\n")[0]})`);
      }
    } finally {
      pg.off("request", seen);
    }
  }, { needs: ["c8"] });

  await S.step("c10", "C · The set-up is done: the done screen, and each step that is not optional is done", async () => {
    await f.setupPage();
    const done = pg.locator("[data-end]");
    await until(async () => {
      if (await done.count()) return true;
      const all = pg.getByRole("button", { name: /^All steps/ });
      if ((await all.getAttribute("aria-expanded", { timeout: 2000 }).catch(() => null)) === "false") await all.click({ timeout: 3000 }).catch(() => {});
      await pg.getByRole("button", { name: "Check again" }).first().click({ timeout: 3000 }).catch(() => {});
      await sleep(2000);
      return false;
    }, "No done screen after the merge, also not after “Check again”", 40_000, 200);
    mustHave(await text(done), "Set-up is done", "The done screen");
    // Each step that is not optional (path C does not add a phone or Telegram).
    const all = await steps(pg);
    const open = Object.values(all).filter((s) => !s.optional && s.state !== "done").map((s) => s.title);
    must(open.length === 0, `These steps are not done at the end of the path: ${open.join(", ")}`);
    must(!/uncaughtException/.test(C.read("state/choibot.log")), "The log of the console has an “uncaughtException” line.");
  }, { needs: ["c9"] });

  await S.step("c11", "C · No GitHub work: no gh call for a repo, a push or a pull request (only the reads of the login)", async () => {
    // The console reads the login with gh in each run: no log means the trap gh did not run.
    must(C.has("state/calls.log"), "state/calls.log is missing: the gh of install C (the trap) did not run.");
    const calls = C.read("state/calls.log").split("\n").filter((l) => /^gh( |$)/.test(l));
    const other = calls.filter((l) => !LOGIN_READS.some((re) => re.test(l)));
    must(other.length === 0, `The console or an agent called gh for GitHub work:\n  ${[...new Set(other)].slice(0, 10).join("\n  ")}`);
    if (calls.length) S.note(`Install C: ${calls.length} gh calls, each a read of the login (${[...new Set(calls)].join(" | ")})`);
    must(C.has(`home/workspace/${LOCAL_REPO}`), "The repo is not there.");
    const remotes = await git("remote");
    must(remotes.code === 0, `git did not read the remotes of the repo: ${remotes.out.trim()}`);
    must(remotes.out.trim() === "", "The repo has a remote at the end of the path.");
  }, { needs: ["c1"] });

  await ctx.close().catch(() => {});
  S.pages.delete("laptop C");
}

// ------------------------------------------------------------- the end of a run

// Ctrl-C, or a stop from outside: no process and no folder of the test stays behind.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    S.stopped = true;
    S.stopReason = "the run was stopped";
    console.error(`\nStopped (${signal}). Removing the installs of the test…`);
    stopCommands();   // an install that runs now must not write into a folder that goes away
    await sleep(500);
    await browser?.close().catch(() => {});
    await A.down().catch(() => {});
    await B.down().catch(() => {});
    await C.down().catch(() => {});
    A.remove();
    B.remove();
    C.remove();
    process.exit(130);
  });
}

let crashed = null;
try { await main(); } catch (e) { crashed = e; }

await S.step("z1", "Every port of the test listens on 127.0.0.1 only", async () => {
  const l = await listenersOf([...A.pids(), ...B.pids(), ...C.pids(), process.pid]);
  must(l.open.length === 0, `These ports of the test are open to other machines: ${l.open.join(", ")}`);
});

await S.step("z2", "No process of the test called another console of this machine", async () => {
  const tried = `${A.read("state/net.log")}${B.read("state/net.log")}${C.read("state/net.log")}`.split("\n").filter(Boolean);
  const outside = [...new Set(tried.map((l) => l.split(" ")[0]))];
  if (outside.length) S.note(`The guard stopped these connections (the product tried them): ${outside.join(", ")}`);
  const local = tried.filter((l) => /^(localhost|127\.0\.0\.1|\[?::1\]?):/.test(l));
  must(local.length === 0, `A process of the test tried a port of this machine that is not of the test:\n  ${[...new Set(local)].slice(0, 5).join("\n  ")}`);
});

if (KEEP) {
  console.log(`\n--keep: the test roots stay. A: ${A.dir} (${P} → port ${A.port}), B: ${B.dir} (${B.base}), C: ${C.dir} (${C.base}).`);
  console.log(`To stop them: scripts/install-test/run.sh down ${A.dir}; scripts/install-test/run.sh down ${B.dir}; scripts/install-test/run.sh down ${C.dir}`);
} else {
  await browser?.close().catch(() => {});
  await A.down();
  await B.down();
  await C.down();
  await address?.close();
  await tg?.close();
  await S.step("z3", "The throwaway folders are gone, and no process of the test is left", async () => {
    A.remove();
    B.remove();
    C.remove();
    const left = [...A.pids(), ...B.pids(), ...C.pids()];
    must(left.length === 0, `Processes of the test are left: ${left.join(", ")}`);
    must(!A.has("") && !B.has("") && !C.has(""), "A folder of the test is left.");
    // The holder of the lead with no terminal ends with its program; systemd then drops the scope.
    if (HEADLESS_LEADS) await until(async () => !(await scopeLive()), `The systemd scope of the lead is left: ${LEAD_SCOPE}. Stop it: ${STOP_SCOPE}`, 20_000, 500);
  });
  await S.step("z4", "The system of the real user is as before: units, services, data folders, crontab, ports", async () => {
    const after = await snapshot();
    const diff = snapshotDiff(before, after);
    const ports = portDiff(before, after);
    // A port of a process that this test did not start is other work on this machine.
    const ours = ports.filter((p) => p.pid === process.pid);
    if (ports.length) S.note(`Listening ports that other work on this machine changed during the run: ${ports.map((p) => `${p.what} ${p.at} (${p.by})`).join(", ")}`);
    must(diff.length === 0 && ours.length === 0, `The system of the real user changed during the test:\n  ${[...diff, ...ours.map((p) => `port ${p.at}`)].join("\n  ")}`);
  });
}

const table = S.table();
writeFileSync(join(OUT, "result.txt"), `${table}\n`);
console.log(`\n${table}`);
if (crashed) console.error(`\nThe test itself stopped: ${crashed?.stack ?? crashed}`);
if (!S.failed() && !crashed && !KEEP) rmSync(OUT, { recursive: true, force: true });
else console.log(`\nThe output folder: ${OUT} (result.txt, and for each failed step its picture and the last lines of the logs)`);
if (KEEP) { await browser?.close().catch(() => {}); await address?.close(); await tg?.close(); }
process.exit(S.failed() || crashed ? 1 : 0);
