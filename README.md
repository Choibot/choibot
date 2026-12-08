# ChoiBot

ChoiBot is a self-hosted web console for running and supervising coding agents —
[Claude Code](https://claude.com/claude-code) or [Codex](https://developers.openai.com/codex) —
over your own repos. Spawn an agent into its own git worktree, watch its terminal live, read
the diff it is building, and drive the resulting pull request from the GitHub tab. There is no
public door: you reach the console over an SSH tunnel or your [Tailscale](https://tailscale.com) tailnet.

ChoiBot is not affiliated with Anthropic or OpenAI.

## Get it

### Hosted

[choibot.com](https://choibot.com): we run the server for you. The hosted service is not part of this repo.

### On a Linux server

Needs: Linux with systemd (Ubuntu 22.04 or newer, Debian 12 or newer; not WSL), x86-64 or 64-bit
ARM, 2 GB of memory, 3 GB of free disk, access to GitHub and Anthropic, and a normal user (not root).

```bash
CHOIBOT_SOURCE=<git address or archive file> sh install.sh
```

The one-line `curl … | sh` address is not there yet: `install.sh` has no default source, so copy
it to the server and give the source. It asks no question and never runs `sudo`. It ends with the
code that pairs your first device. Step by step: [docs/install.md](docs/install.md#one-line-on-a-new-server).

### On a Mac

```bash
curl -fsSL https://raw.githubusercontent.com/Choibot/choibot/main/deploy/local/mac/install-mac.sh | bash
```

Needs macOS 14 or newer, 8 GB of memory and 15 GB free on the disk. It asks for no sudo and no
password. ChoiBot runs in a Linux system of its own on the Mac; no folder of the Mac is shared with
it. All files go into `~/.choibot`, plus `~/Applications/ChoiBot.app`,
`~/Library/LaunchAgents/com.choibot.vm.plist` and the web data that macOS keeps for the app's
window (`com.choibot.launcher` in `~/Library`: WebKit, Caches, HTTPStorages, Cookies, Preferences,
Saved Application State). At the end, ChoiBot opens in its own window with the claim link of this
Mac; when its window cannot be made, the browser opens it. `~/.choibot/bin/choibot remove` takes
all of it away.

### From a clone

```bash
git clone <repo-url> choibot   # the URL of this repo or your fork
cd choibot
pnpm install
pnpm choibot setup
```

Needs Node ≥ 22, pnpm (`corepack enable`), git, and `build-essential` with `python3`. `setup` asks
its questions in a terminal; `pnpm choibot setup --auto` asks none. More: [docs/install.md](docs/install.md#by-hand-from-a-clone).

## First steps

1. **Pair your first device.** Open the console in the browser of that device and type the code
   from the end of the install. The code works one time, for 10 minutes; `choibot pair` prints a
   new one. On a Mac, the claim link at the end of the install pairs the ChoiBot window (or the
   browser, when the window cannot be made).
2. **Sign in to Claude** on the Set-up page of the console: a sign-in link and a code, no
   terminal. A paid plan is needed: Pro, Max, Team or Enterprise.
3. **Check the set-up** with `choibot doctor`.

## Daily commands

After `install.sh`, the command is `choibot` (short: `choi`). In a clone, it is `pnpm choibot`.

| Command | What it does |
| --- | --- |
| `choibot doctor` | The set-up steps and their state. `--details` adds the technical checks. |
| `choibot update` | Gets the new code, builds it, then restarts the console. The old console serves until the restart. |
| `choibot pair` | A new code for your first device. |
| `choibot access` | The SSH tunnel line; it turns the private address on when Tailscale is signed in. |
| `choibot repair` | The install agent: it explains a failed step, repairs it and runs the check again. |
| `choibot restart` | Restarts the console service. |

## More

- [Install](docs/install.md): requirements, `install.sh` step by step, the install agent, set-up
  by hand and with no question, uninstall.
- [Agents](docs/agents.md): the runtimes (Claude, Codex), several Claude accounts, the fleet
  master and the Coordinator, Cron.
- [Features](docs/features.md): Telegram notifications, Share outside, Secrets.
- [Operations](docs/operations.md): day-2 commands, an install that still uses the old names.
- [Development](docs/development.md): run it locally, the scripts, the project layout.
- [Runbook](deploy/RUNBOOK.md): the systemd paths behind the commands, and recovery.

## Licence

ChoiBot is released under the MIT licence: see [LICENSE](LICENSE).
