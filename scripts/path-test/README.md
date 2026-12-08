# The new-server test

One command runs the whole path of a new user on a clean install: from the install line to the
first pinned page (or the first merged ticket), then the optional steps. It says pass or fail
for each step. It is the release gate of the onboarding.

```
CHOIBOT_TEST_PLAYWRIGHT=<folder of playwright-core> pnpm test:path
```

- Exit code 0: each step passed. Exit code 1: one step or more failed. Exit code 2: the test
  could not start (no browser, no `openssl`).
- It prints one line for each step while it runs, then a table: the step, pass / fail / skipped
  (with the reason), and the time.
- For a failed step, the output folder holds a picture of each open page (`<step>-<page>.png`)
  and a text file (`<step>.log`) with the reason, the text of each page and the last lines of
  the logs. The test prints the path of the folder. A run with no failure removes the folder.
- Run time on the development server (8 processors): about 5 minutes. Three runs in a row gave
  the same result for each step.

Ctrl-C stops the run and removes its installs.

Options: `--out <folder>` (the output folder), `--shots <folder>` (pictures of some screens of the
path), `--until <step>` (stop after that step), `--only a`, `--only b` or `--only c` (one of the
three installs), `--keep` (leave the installs running to look at them; the test then prints how
to stop them), `--terminal` (installs from before: see below). `--headless-leads` has no effect:
each lead of the run with no option has no terminal. With `--terminal`, `--headless-leads` makes
the test exit with code 2. `--edition local-mac` runs path L in place of A, B and C (see below);
`--pictures <folder>` gives path L's pictures one more place.

## The run with no option: agents with no terminal

Each install is as set-up makes it: its settings file has `CLAUDE_ONE_SIGN_IN=1`,
`AGENT_HEADLESS=1`, `AGENT_HEADLESS_LEADS=1` and `AGENT_HEADLESS_CHIEF=1` (steps a1, b2 and c1 check the four lines). Each
lead and each helper runs as `claude -p` with a message stream. The fake agent is that session
(`fakes/agent`, in stream mode).

From “Make my lead” to the pin of the first page, the test checks these things for the lead:

- its record says that it has no terminal (host “headless”);
- its Claude has the message stream and no question tool (`--disallowedTools AskUserQuestion`);
- its scope (below);
- its pane has no Thread / Terminal switch, no terminal, and the ⋯ items of a lead with no
  terminal;
- the mission of the card S8 comes to its session through the stream, whole, one time;
- the helper starts from that turn (agent.log: `[lead-hello] helper started (stream): …`) and
  does its work (the page files and the pin ticket);
- no dialog shows: no folder trust card and no login card on the page. The fake of a terminal
  session never starts for the lead, and the lead gets no key of a terminal.

The test checks these things for each helper that the lead starts in steps a16, b12, b12a, b14m
and c6, and with `--terminal` in step s7:

- the helper is the one whose id the lead got from `agents spawn` (the last
  `helper started (stream)` line of the lead), and it is a new one;
- its Claude has the message stream;
- its record says that it has no terminal (host “headless”);
- its scope (below);
- the fake of a terminal session never started for it.

Each agent with no terminal runs in a REAL transient systemd scope of the user that runs the test.
The console starts it with `/usr/bin/systemd-run` by its full path
(`server/agents/headless/local.ts`), not from the `PATH` of fakes. Each console of the run has its
own tag (`CHIEF_TEST_UNIT_TAG`, `server/testseams.ts`: "pt" + the run's tag (6 random hex
characters) + the letter of the install), so the name is `agent-headless-<tag>-<agent id>.scope`,
for example `agent-headless-pt3f9a1ca-lead-hello.scope`. Two runs, or a run and a real console of
the machine, never use the same name, and they can run at the same time. A transient unit leaves
no unit file, and the lists of step z4 do not count it.

The tag is the only guard against a stop of a scope of another console. So:

- before each install, the test checks that the env of the console (`state/service-env`) has
  `CHIEF_TEST=1` and the tag of that install;
- the fake agent writes the unit that its session really runs in, from its cgroup
  (`claude-log/<id>.stream-scope`). The test checks that this name is the scope of the agent and
  that the scope is live. A name with no tag of this console stops the run at once: each console
  of the run stops, each later step is skipped, and the end steps run. The test does not stop
  that unit (its name can be the name of a scope of another console): it prints the name;
- step z3 waits up to 60 s until each scope that a step saw is gone (by its exact name). Then it
  lists the units of each console of the run by the exact prefix of its tag
  (`agent-headless-pt<tag>a-`, `…b-`, `…c-`; the list only reads) and requires none. The test
  never stops a unit by a pattern.

An error of `systemctl --user` (no user manager) is a failure, not "no scope". To clear a scope
that a stopped run left: `systemctl --user stop <its name>`.

The fake Claude answers `--version` with `2.1.332`, the floor of agents with no terminal
(`STREAM_MIN_CLAUDE` in `server/agents/launch.ts`). Below it, the console starts each new agent
in a terminal and Settings refuses the switches.

## `--terminal`: installs from before

```
CHOIBOT_TEST_PLAYWRIGHT=<folder of playwright-core> pnpm test:path --terminal
```

The state of an install from before. Set-up writes the four switches. Before the first start of
the console (used once; for B, at the first start that succeeds, step b2), the fake `systemctl`
removes the `CLAUDE_ONE_SIGN_IN` line (`state/drop-env`) and gives the three `AGENT_HEADLESS*`
keys the value 0 (`state/zero-env`): with no value they would be on. Steps a1, b2 and
c1 check that the file then has no sign-in line and the three keys = 0. Step a28 (a second run of the install line: the
SHA-256 of the settings file stays) proves that a second set-up run keeps that state. Leads and
helpers run in a terminal, as before. At the end, steps s1-s9 press the button of the row
“No terminal” (Settings, section “Agents with no terminal”) on install A (as the paired device):
the console writes the three switches, keeps each other line, and restarts; the
helper from before keeps its terminal and takes a message; the idle lead moves to no terminal at
the start of the console; a new helper has no terminal; a second save is “on already”; another
body is refused. With no option, these steps are skipped with the reason.

## What it needs

- Linux with `bash`, `git`, `python3`, `curl`, `tar`, `openssl`, `ss`, `script`, `dtach` and the build tools
  (`make`, `g++`): the same tools as the install line itself.
- Node 22 or newer for the test itself. The installs use the Node that the install line downloads.
- A headless browser: `playwright-core` with its Chromium. This repo does NOT depend on it (it
  is a large download and only this test uses it). Install it in a folder outside the repo
  (`npm install playwright-core && npx playwright-core install chromium`) and give that folder in
  `CHOIBOT_TEST_PLAYWRIGHT`.
- The internet for the install line: the Node archive and the GitHub tool archive (one download
  each, then they come from `/tmp/choibot-it-cache`), and the packages of the console.

## How it stays away from a console that runs on the same machine

The test is made for a machine that runs a live console under the same Linux user.

- Each install is in a throwaway folder `/tmp/choibot-it-<name>` with its own `HOME`. Its
  commands start with an empty environment and a `PATH` that holds only fakes and links to the
  plain tools of `/usr/bin` (scripts/install-test/run.sh). The real `systemctl`, `loginctl`,
  `sudo`, `tailscale`, `crontab`, `claude`, `gh` and `systemd-run` are not on that `PATH`. (An
  agent with no terminal runs in a real transient scope: see above.)
- The fakes: `systemctl` (it starts the console as a plain process), `systemd-run`, `loginctl`,
  `sudo` (it runs nothing and counts the calls), `tailscale`, `curl`, `claude` (the login, the
  model of the guide, the session of the install agent, the lead of the tour that starts a
  helper for each message, in a terminal or with a message stream, the helper: for the mission
  it writes a page and adds its pin ticket, for an own task it makes a commit and a ticket; in step b14m it also reads issue #1 and writes a comment with `issues show` and `issues comment`),
  `gh` (the GitHub tool and GitHub itself: bare git repos in the test folder, the pull requests and the issues as json files), a Telegram Bot API on 127.0.0.1 and the
  private address (a TLS listener on 127.0.0.1).
- The helper's mode `pin` (the page mission) takes each part from the prompt and the
  instructions: the three fenced files, the ticket line, `widget check`, `queue add` and a widget
  folder in the test folder. A part that is not there is a failure (exit 1, one line on stderr),
  never a default file or ticket.
- The hold files `state/lead-hold` and `state/pin-hold` make the lead or the pin helper wait in
  its turn (at most 120 s), so the test sees the states "sent" and "helper". After a hold, a test
  folder that is gone ends the fake: it makes nothing again.
- A guard in each Node process of the test (the console and the commands) refuses a connection
  that does not go to a port of the test. So the test cannot reach Anthropic, Telegram, GitHub,
  or the port of another console. What the product tried is written down and checked.
- The test proves it: before and after the run it lists `~/.config/systemd/user`,
  `systemctl --user list-unit-files`, the top level of `~/.local/share`, the crontab and the
  listening ports of the real user. It fails when a list differs. Transient units and ports of
  other work on the machine are not counted: they are named in `notes.txt` of the output folder.
- Each port of the test listens on 127.0.0.1 only (step z1). The folders are removed at the end.
- The test reads no settings file and no login file of the real user. Of its own installs it
  compares the settings file by checksum only.

Do not change `scripts/install-test/run.sh` or a fake while a run is in progress.

## The three installs

**A · phone and laptop (the happy path).** Tailscale is on the server and signed in (a fake).
The install line → the Claude login → the console under the new names → both addresses show
only the pairing screen → the first device pairs with the code of the script → the Set-up page
is the home → the guide welcomes and answers → Connect GitHub with a code → the commit name →
pick a repo → the lead with one press ("Step 7 of 9", then "Step 8 of 9": the stage line has no
title) → "Send" on the page mission: a second tab presses "Send" at the same time, and the lead gets ONE
message (its input log has the ask one time) → the card goes "sent" → "helper" → "page", with
no button while it runs, and a reload shows the same state → the pin card shows the page in its
frame (its stat and a row of its data.json) → "Pin": the fold "All steps" shows S8 and S9 done
with no reload → "Your page is pinned" → "Open my page" opens it, it is in Pages, all rooms are
open, and the home is the normal console → Add a device with one press (one code for each
press; a second browser, phone size) → Telegram (the token form, "Connect your chat", a ticket
card, a tap) → the step of the lead names its room → the home is the normal console → the
message box (the model, the commands, a long text, a picture to a helper) → the install line again.

**B · laptop only, and things go wrong.** No Tailscale: the SSH tunnel address. A failed install
step with no Claude login → the install line again with a login: the install agent (a fake
session, each call through the REAL rule hook) → a wrong pairing code and a spent one → no Claude
login: the guide is off and the rows work → the GitHub code runs out → the repo copy fails → the
plan limit closes the guide → "Send" on the mission, and the helper stops with no page (mode
`stop`): after the quiet window the card says "Your lead stopped with no page." with "Try
again" → "Try again": 2 tries, the lead gets the mission a second time and starts a new helper
→ "Skip" while that helper still makes the page: all rooms open → the pin ticket comes in the
Queue, "Pin" there → Settings > Set-up: S8 and S9 are done, the set-up ends with the tunnel
only, and the Set-up page shows the end card of the pinned page → a task typed to the lead: its
helper pushes a commit with the commit name of the step and opens a pull request on the fake
GitHub; "Merge PR #1" in the Queue squashes it into main and the ticket closes as merged → Add a device at the tunnel address
→ Tailscale comes later: "Add a device" at the tunnel address pairs this browser at the private address →
a hosted console: all devices are revoked and the test writes the first-start file that an image's
first-boot step writes; a link that is too old names the dashboard and shows no code field, a
wrong link is refused, the right link pairs a phone with one press ("This is my console"), the
console keeps nothing of the secret, and the same link does not pair again.

**C · no GitHub (the repo stays on the server).** No Tailscale, and GitHub is not connected (a gh
that has no login; each call is one line in its log). The install line → the first device pairs
→ the Claude login on the page → Connect GitHub shows the second way, "No GitHub? Keep the code
on your server." (at desktop and phone size) → a folder with the name is there: the card says so
and its button says "Try again" → the folder goes, "Try again" makes the repo: the branch main,
one empty first commit with the name ChoiBot, no remote; the steps Connect GitHub and Pick a
repo are done → the lead, and an own task typed to it in place of "Send" (the way of a pull
request): the helper commits on its branch and adds its branch ticket with the command of its
instructions (no push) → the card S9 says "Answer your first ticket" and is the merge card →
the set-up card and the Queue say "Branch …", with no GitHub words; the diff comes from git on the server → "Merge into main": the confirm
names the head, the merge request sends that head, main gets the helper's commit and the ticket
closes as "Branch merged" → the set-up is done → gh was called only to read the login, never for a repo,
a push or a pull request. With `--shots <folder>` it also saves pictures of these screens
(`nogh-<n>.png`) and one line for each in `nogh-captions.txt`.

## The local edition: path L

```
CHOIBOT_TEST_PLAYWRIGHT=<folder of playwright-core> pnpm test:path:local [--pictures <folder>]
```

`--edition local-mac` (the same as `pnpm test:path:local`) makes ONE install, L, in place of A, B
and C, then the end steps z1-z4. It is install C with the mark of the local edition: no Tailscale,
no GitHub login, and `CHOIBOT_EDITION=local-mac` in the env of the console (`state/service-env`).
The browser opens `http://localhost:<port>` with no map of names.

- l1: the install line; the console runs with the mark, and `GET /api/version` says `local-mac`.
- l2: requests with a set Host header (to 127.0.0.1): a foreign Host (`evil.example`, `127.0.0.2`,
  another port, no port) gets 403 and the line “Open ChoiBot at http://localhost:<port>.” on a
  page, an /api route, the event stream and a socket. `localhost`, `127.0.0.1` and `[::1]` with
  the port get the answer of before.
- l3: before the pairing, only the pairing screen; the routes of a paired device refuse.
- l4: the first device pairs at localhost, the Claude login on the page; with the device's token
  the three loopback Hosts open the event stream (200) and a socket (101).
- l5: the Set-up page says “this Mac”, never “your server”, and has no step of the private
  address or the phone.
- l6: Settings › Devices › Add a device says “Only a browser on this Mac can open the
  console.”, with no SSH tunnel and no Tailscale help.
- l7: an agent (the fake agent, no pull request) ends a turn; the test writes `slept` into its
  record as the store writes it. Its page shows “This computer slept.”; after “go on” (its next
  UserPromptSubmit hook) the line goes and the record has no `slept`.

Pictures (at 1280x900 and 390x844) go to the output folder and, with `--pictures <folder>`, to
that folder: `setup-1280.png`, `setup-390.png`, `settings-1280.png`, `settings-390.png`,
`agent-slept-1280.png`, `agent-slept-390.png`. A run with no failure removes the output folder.
The pictures hold test data only: after the login, l4 takes the made-up e-mail address out of the
test home's `.claude.json`, and a picture step fails if the page text has an e-mail address or
the name of the machine.

Path L does not prove: the console in a real Linux guest on a Mac (Lima) or a PC (WSL2), the
port forward from the host, a browser on the host, a real sleep and wake (the test writes the
mark; the wake check itself runs only in its unit test), a real page of another site that sends
requests to localhost, and `local-windows` (“this PC”).

## What this test can NOT prove on one machine, and the check a person does

Each line is a thing that a fake stands for. Do these checks on the first real server.

| Not proven here | The check on the first real server |
|---|---|
| A real Claude login (the link, the code that is pasted back, a wrong code, the wrong account) | In the install, open the link, approve, paste the code. Read the line “Logged in as … Plan: …”: it must name your account and your plan. |
| A real model: the guide, the install agent, the first agent | On the Set-up page, ask the guide “What is a ticket?”. Then make the lead, press “Send” on the page mission and wait for the pin card (3 to 6 minutes). Pin the page and open it. The install agent starts only when a step of the install fails: when that occurs on a real server, read what it asks before each command. There is no checked way to make a step fail on purpose. |
| A real service manager: start at boot, restart after a crash, the service after you log out, the restart after a save in Settings | Reboot the server. Wait 1 minute. Open the console: it must answer, and a running agent must be there again. Save the Telegram token in Settings: the page must come back after about 10 seconds. |
| A real Tailscale: its install, the sign-in link, the HTTPS switch of the account, the address on a phone | Run `choibot access`, follow its 2 commands, and open the printed address on the laptop and on the phone (Tailscale on, the same account). |
| A real GitHub: the code on github.com/login/device, an organisation that hides its repos, a repo that needs a review or has checks, a push that a branch rule refuses | Do the step “Connect GitHub” with your account. Pick a real repo. Give the lead an own task that changes code, open its pull request on github.com and check that the commit carries your name. Merge it from the Queue. |
| A real Telegram: BotFather, a wrong token, the Start button, the card on a phone | Make a bot with @BotFather, paste its token, press “Connect your chat”, press Start in Telegram. The test message must arrive. Add a ticket (ask an agent a question) and tap an answer on the phone. |
| sudo: the commands that only root can run (the tools, “stay on after logout”, Tailscale) | Use a server where `dtach` is not installed. The install line must show the one `sudo apt-get install` command, wait, and go on by itself after you run it in a second terminal. |
| A server with little memory (2 GB) and a slow disk | Install on a 2 GB server. The step “Building” must end. Note the time of the whole install. |
| A root login, and a shell that came in with `su` | Paste the install line as root: it must stop at once and show the commands that make the user. Then log in as that user and paste it again. |
| A phone browser (Safari on iOS, Chrome on Android): the camera, the code picture, the page inside another app | Press “Add a device”, scan the code picture with the camera of the phone, and pair. Open the link one time inside a chat app: the page must say to open it in Safari or Chrome. |
| A real claim link from a hosted dashboard (the first-start file of a real cloud server) | On the first real hosted server: open the link of the dashboard on a phone, press “This is my console”, then open the same link again: it must say that it does not work now. Then read the console's log: it must name the end time of the link and hold no part of the link. |
| A repo with no GitHub on a console with two accounts (strong protection): the agent's copy of the repo, its branch back in the user's repo, the merge | Not proven here: install C runs with one account. `server/gh/clonebranch.test.ts` proves it. On a real server with strong protection: press "Make the repo", start the first agent, and merge its branch ticket. `git log main` in the repo must have its commit. |
| No gh call at all on a console with no GitHub | Not proven here: install C allows the console to read the login (`gh api user`, `gh api user --jq .login`; gh says "not logged in"), and any other gh call fails the test. On a real server with no gh login: make the repo and merge a branch ticket. The console must not call gh for a repo, a push or a pull request. |
| The public download (the install line with no source) | When the repo is public: paste the public install line on a new server with nothing else. |
| A second person on the same network before the first pairing | From a second computer on the Tailscale network, open the address before you pair: it must show only the pairing screen. |

The test also uses 2 test switches of the console that a real install does not have: the address
of the fake Telegram, and (inside the console's Node process) the answer to “do I run in my own
service?” (scripts/path-test/fakes/preload.mjs). The second one makes the save in Settings
possible under the fake service manager.

## The one sign-in proofs (a separate command)

`scripts/path-test/onesignin.mjs` proves the one Claude sign-in of piece S on real console
processes: two isolated instances of `scripts/chief-instance.sh` with strong protection
(made-up uids), a fake root helper and the fake claude. It is not part of `pnpm test:path`,
and that command does not change.

```
CHOIBOT_TEST_PLAYWRIGHT=<folder of playwright-core> node scripts/path-test/onesignin.mjs [--shots <folder>] [--keep] [--out <folder>]
```

- Instance A uses the fake helper with the one sign-in verbs (`fakes/agent-exec-onesignin`).
  Instance B uses the fake helper of today (`fakes/agent-exec-old`). The switch
  `CLAUDE_ONE_SIGN_IN` and the root copy of Claude that the gate reads come from a node shim
  (`fakes/node-onesignin`, `fakes/onesignin-preload.mjs`, `fakes/root-claude`). The fake sudo
  (`fakes/agent-sudo`) runs the helper as the same user.
- The proofs, by name:
  1. instance: the marker token and the marker e-mail are in no log, event, scrollback or data file
  2. instance: kill -9 during a mint, then restart → no mint folder
  3. instance: an old helper with the new console keeps two sign-ins
  4. instance: probe output stays ok
  5. instance: after the mint, a new Claude launch uses the token verb
  6. instance: a lead with removedAt is never started by a mint
  7. instance: switch off → today's boot
  8. instance: Claude says the new token is not signed in (mint 3) → failed, both cleared, no
     record write, no logout (the knob `$FAKE_STATE/token-refused` of the fake helper)
- The fake helper's `spawn-claude` and `hspawn-claude` take only the forms of the piece H
  contract (`--resume=<uuid>`, `--append-system-prompt=<text>`, `-- <prompt>`), as the real
  helper's `claude_args` and the console's pre-check (`server/agents/launch.ts`). `FAKE_ARGV`
  must be unset or `contract`; any other value (also the old `today`) exits 2. Step f0 checks the
  contract mode on the fake alone, with `FAKE_ARGV` unset and with `contract`: the contract forms
  pass; the two-word `--resume <id>` and `--append-system-prompt <text>` and a bare last prompt
  are refused.
- `--shots` takes the pictures `one-sign-in-1.png` (the set-up card that waits for the code),
  `one-sign-in-1-390.png` (the same at phone width), `one-sign-in-2.png` (the done card with
  "Not my account"), `one-sign-in-3.png` (Claude accounts with the one row) and
  `one-sign-in-4.png` (a lead that waits for the sign-in).
- Exit code 0: each step passed. 1: a step failed (the output folder stays, with a `<step>.log`
  and the boot logs). 2: no browser, or a bad `FAKE_ARGV`. Run time: about 1 minute 30 seconds.

## The no-terminal proofs (a separate command)

`scripts/path-test/terminal-end.mjs` proves the fleet master, the Coordinator and the leads with
no terminal on real console processes, the fake claude (`claude -p` in stream mode and the fake
TUI), the fake helper and the fake Telegram. It is not part of `pnpm test:path`.

```
CHOIBOT_TEST_PLAYWRIGHT=<folder of playwright-core> node scripts/path-test/terminal-end.mjs [--only <1-4>] [--shots <folder>] [--keep] [--out <folder>]
```

- Instance N: strong protection with the one sign-in (as onesignin.mjs, made-up uids, the fake
  helper). Scene 1 (a page message, a Telegram line, a line that waits for the end of a turn, a
  ticket answer, an event digest of the Coordinator, a restart with `--resume`, the usage-limit
  stop) and scene 4 (the master's claude ends with an error at once, two times; the stopped line).
- Instance U: basic protection; the server runs in a transient user unit
  (`choibot-scratch-<tag>.service`, the dev server), so that the Settings press can restart it.
  Scene 2 (an update from the 0 lines of an older release: the agents move with the same
  sessions, each waiting message arrives one time, a lead in a turn moves when its turn ends), the
  Continue of the limit ticket (scene 1), and scene 3 ("Use terminals" waits for the end of a
  turn; "Turn on" moves the agents back).
- `--shots`: `<screen>-desktop.png` (1280x800) and `<screen>-phone.png` (390x844) for the screens
  lead-menu, master, coordinator, settings-on, settings-off, stopped-once, stopped-twice and
  terminal-still.
- `--keep`: the two instances stay up at the end, and so does the output folder (the last lines
  give their roots, ports and unit); stop them by their unit and `chief-instance.sh down`.
- The fake claude posts no hook: the test posts the UserPromptSubmit and Stop hooks that Claude
  posts, also for a line that the console writes (Telegram, a ticket answer).
- Exit code 0: each step passed. 1: a step failed (the output folder stays). 2: no browser.
