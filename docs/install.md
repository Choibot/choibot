# Install ChoiBot

Back to the [README](../README.md).

## Requirements

- **Linux with systemd** — the console runs as a systemd *user* service. It does not run on
  macOS itself: on a Mac, `deploy/local/mac/install-mac.sh` makes a Linux system for it (see
  [On a Mac](../README.md#on-a-mac)). WSL without a user bus is not supported.
- **Node ≥ 22**.
- **pnpm** — `corepack enable`. This is the one prerequisite setup cannot install for
  you, since setup is launched through pnpm.
- **git**. A repo with no GitHub ("Make the repo" in Set-up) needs git 2.38 or newer.
- **[Tailscale](https://tailscale.com)** — remote access runs over your tailnet
  (`tailscale serve`). Without it the console is loopback-only (SSH port-forward works
  in a pinch).
- **The `claude` CLI** — [Claude Code](https://claude.com/claude-code), installed and
  logged in.
- **The `codex` CLI** (optional) — [Codex](https://developers.openai.com/codex),
  installed and logged in (`codex login`). Only needed to launch Codex agents; the
  console runs on Claude alone without it. Setup records the resolved path as
  `CODEX_EXECUTABLE` when it finds one.
- **`gh`** (optional) — the GitHub tab needs it. Log in on the page: Settings, GitHub,
  "Connect GitHub" (a code that you type on github.com).
  Everything else works without it.

Setup handles the rest where it can: `dtach` plus the build toolchain
(`build-essential`, `python3` — needed to compile `node-pty`) are installed via
`apt-get` on Debian/Ubuntu hosts with passwordless sudo. Elsewhere setup prints the
exact package command and waits for you.

`pnpm choibot doctor` checks all of the above at any time.

The command is `pnpm choibot <command>`. `pnpm choi <command>` is the short form. The old
name `pnpm choibot <command>` still works.

These documents use the names of a new install: the service `choibot`, the data dir
`~/.local/share/choibot`, the folder `.choibot` in a repo. An install made before the rename
keeps its old names: see [Upgrading an install that still uses the old names](operations.md#upgrading-an-install-that-still-uses-the-old-names).

## One line, on a new server

On a new Linux server, logged in as a normal user (not root):

```bash
CHOIBOT_SOURCE=<git address or archive file> sh install.sh
```

**The public one-line address is not there yet.** It comes with the public release of ChoiBot:
then the line is one `curl … | sh`, and the source has a default. Until then, copy `install.sh`
to the server and give the source yourself: a git address that the server can reach (for a
private repo: with a key of its own), or a `.tar.gz` archive of the code that is on the server.

The script asks no question. It does this, in order:

1. It checks the server: Linux with systemd (Ubuntu 22.04 or newer, Debian 12 or newer; not
   macOS, not WSL), 2 GB of memory or more, 3 GB of free disk, GitHub and Anthropic reachable,
   and a user whose services stay on. When the server cannot work, it stops before it changes
   anything and says what works.
2. It puts ChoiBot into one folder, `~/choibot`: the code, and ChoiBot's **own Node** (one pinned
   version; the SHA-256 of the download is checked against the value in the script). The Node of
   the system is never touched.
   A server with no GitHub tool (`gh`) gets a pinned copy in the same folder, checked the same way.
3. It gets [Claude Code](https://code.claude.com/docs/en/setup) with its official installer. It
   does NOT ask you to log in to Claude: you do that in the browser, on the Set-up page of the
   console (a sign-in link and a code; a paid plan is needed: Pro, Max, Team or Enterprise).
   Only when a step of the install fails, it offers the login in the terminal, because the
   install agent needs it. Enter means no: the step then prints its own fix.
4. It runs `choibot setup --auto` (below): a free port, the settings, the build, the service.
5. It says how to open the console. There is no public door. One SSH tunnel line for your
   laptop works at once, with no account. For your phone too, it shows the commands for a
   private address with [Tailscale](https://tailscale.com).
6. It ends with the code that pairs your first device.

**It never runs `sudo`.** For the few things only root can do, it shows the exact command and
the reason, waits, and goes on when its check passes:

| Command | Why | When |
| --- | --- | --- |
| `sudo apt-get install -y dtach build-essential python3` | ChoiBot keeps agents alive with `dtach` and builds one part of itself. | Only for the tools that are not there. |
| `sudo loginctl enable-linger <user>` | The service starts with the server and stays on after you log out. | Only when the system refuses it without root. |
| `curl -fsSL https://tailscale.com/install.sh \| sh`, `sudo tailscale up --operator=<user>` | The private address for phone and laptop. | Only when you want Tailscale. |

On a server with a root login only, the script stops and shows the commands that make a user
for ChoiBot. It makes no user itself.

**It is harmless to run again.** A second run repairs what is missing and makes no second copy: the
Node, the code, the settings and the service of the first run are kept, and a console that runs
is not built or started again.

After the install, the command is `choibot` (short: `choi`), with no `pnpm`:

| Command | What it does |
| --- | --- |
| `choibot doctor` | The set-up steps and their state. |
| `choibot login` | Log in to Claude, then check that a request works. |
| `choibot access` | The SSH tunnel line; and it turns the private address on when Tailscale is signed in. |
| `choibot pair` | A new code for your first device. |
| `choibot repair` | The install agent (below). |
| `choibot port <n>` | Another port, when another program took the port of ChoiBot. Then `choibot restart`. |

### The install agent

When a step fails and Claude is logged in, the script offers the install agent: a Claude Code
session in your terminal that reads the failed step and its output, explains it in plain words,
repairs it, and runs the check again. Then the script goes on by itself. Later you start it
with `choibot repair`.

Before it starts, it says that it sends the output of the failed step to Claude (the model of
Anthropic), and it waits for Enter.

Its rules are fixed, and the settings of the session hold them (a hook that decides each tool
call, deny rules, the restricted mode of Claude Code), not only its prompt:

| | The install agent |
| --- | --- |
| With no question | reads the state of your server (versions, ports, disk, the log of ChoiBot); runs a check or a step again; gives ChoiBot another port (`choibot port <n>`); installs its parts and builds it again, and removes those; restarts ChoiBot's own service |
| Asks you first, with the exact command | each command with `sudo`; a system package; stopping a program that is not ChoiBot; swap; a firewall rule; a change of a file; every command that is not on its list |
| Never | opens a public port or address; deletes a file that ChoiBot did not make; reads keys or secrets (also not ChoiBot's own settings file); makes a pairing code, changes ChoiBot's data or the code of a check: only a check marks a step done |

One rule is stricter than "it changes files in ChoiBot's own folder": a direct edit of a file
asks first, because a changed file there can run as code in the next check.

What the rules cannot see: a command that hides its target (a variable, a `*`) is not known as
"never". Such a command is never run with no question: you see it and you decide.

With no Claude login, a plan at its limit or no terminal, there is no agent: the step prints its
own fix, and `choibot setup --auto` goes on where it stopped.

What you can give to the script:

| Variable | Meaning | Default |
| --- | --- | --- |
| `CHOIBOT_SOURCE` | A git address, or a `.tar.gz` file on the server. | None until the public release. |
| `CHOIBOT_RELEASE` | A release file that we built (`scripts/release/build.sh`): the full path of its `.tar.gz` on the server. It holds the code, its packages, its build, its Node and gh, so the server downloads and builds nothing. Ubuntu 24.04 on x86-64 or 64-bit ARM (the release of the server's chip), into a new folder only. Not with `CHOIBOT_SOURCE`. | None. |
| `CHOIBOT_RELEASE_INDEX` | The release's index (`index.json`, or `index-arm64.json` on 64-bit ARM): the file's name, size, SHA-256 and chip are checked against it before anything is unpacked. | None. |
| `CHOIBOT_HOME` | ChoiBot's own folder. | `~/choibot` |
| `CHOIBOT_PORT` | Where the search for a free port starts. | `3100` |

An install from an archive file has no git history: `choibot update` cannot get new code for it.
An install from a release gets a new release the same way (a hosted console: its Update ticket).

`scripts/install-test/run.sh` runs the script for real in a throwaway folder, with fakes for
`systemctl`, `sudo`, `tailscale` and the Claude login.

## By hand, from a clone

```bash
git clone <repo-url> choibot   # the URL of this repo or your fork
cd choibot
pnpm install
pnpm choibot setup
```

`setup` is an interactive installer — run it from a real terminal (it fails fast if stdin
is not a TTY). It runs the environment checks, walks you through `.env` — prompting for
anything still unset — resolves the missing prerequisites, builds the app, installs and
starts the `choibot` systemd user service, then waits until the console answers.
If `tailscale serve` is already configured it prints your tailnet URL; otherwise it
prints the two commands to set it up (`sudo tailscale set --operator=$USER`, then
`tailscale serve --bg --https=443 3100`).

Every step is idempotent, and re-running `setup` is the normal way to resume after a
failed step: completed steps are skipped, keys you have already set in `.env` are left
alone, and only missing keys are prompted for and appended — a fully populated `.env`
comes out of a re-run byte-for-byte unchanged. If a re-run does change `.env` or a unit
file, the affected services are restarted so the new configuration actually takes effect.

## Set-up with no question

```bash
pnpm choibot setup --auto
```

`setup --auto` asks nothing and needs no terminal, so a script can run it. It picks each value
itself: a free port (3100, or the next one that is free), a workspace folder outside the
console's folder, the Queue and the leads on, and agents that get only what they need to run.
It does not ask about Telegram, Tailscale or GitHub: those are later steps. It ends with the
list of set-up steps and their state, the list that `pnpm choibot doctor` prints.

Three optional values: `--port <n>` (where the search for a free port starts),
`--workspace <dir>` and `--url <address>` (the address you open the console at).

A new install has no paired device, so it shows only its pairing screen. `setup --auto` prints
a code for the first device at its end: open the console in the browser of that device and
type the code. The code works one time, for 10 minutes; `pnpm choibot pair` prints a new one. No
Telegram is needed. An install from before (one with the old names on the box) is never
locked and pairs as before.

A person who can reach the console on your network can end a code with 5 wrong tries, before
you type it. They cannot get in. Run `pnpm choibot pair` again for a new code.

It is harmless to run again. A value that is in `.env` is never changed, a `.env` from before never
gets the Queue turned on, and a console that runs and is built gets no new build (use
`pnpm choibot update` for new code). When a step fails, it prints the fix in plain words, and the
next run goes on where it stopped.

## Uninstall

```bash
systemctl --user disable --now choibot
rm ~/.config/systemd/user/choibot.service
systemctl --user daemon-reload
tailscale serve --https=443 off
# optional:
loginctl disable-linger $USER
```

Then delete the clone. Your workspace directory (`WORKSPACE_DIR`) and any agent
worktrees in it are left alone.

An install made by `install.sh`: the folder to delete is `~/choibot` (the code, its own Node
and, when the server had none, its own `gh`), and the links to it in `~/.local/bin`
(`choibot`, `choi`, and `gh` when it points into `~/choibot`).
