# Operations

Back to the [README](../README.md).

## Day-2 ops

| Command | What it does |
| --- | --- |
| `pnpm choibot doctor` | The set-up steps and their state, in plain words. `--details` adds the technical checks (environment and config). Exits non-zero if a required technical check fails. |
| `pnpm choibot status` | `systemctl --user status` for the console service. |
| `pnpm choibot logs [console]` | Follow the unit's journal. |
| `pnpm choibot restart [console]` | Restart the console service. |
| `pnpm choibot stop` | Stops the console service. |
| `pnpm choibot update` | `git pull --ff-only`, install, build, refresh the installed unit file, then restart the console. |

Worth knowing:

- **`update` rebuilds before it restarts.** The old console keeps serving throughout the
  pull and build; the cutover is the restart at the end. If a step fails, the update
  aborts there and the running console is untouched. If the pull changed the unit
  template, the installed copy in `~/.config/systemd/user/` is re-rendered and systemd
  reloaded.

For the manual systemd paths behind these commands — and for recovery when something is
wedged — see [`deploy/RUNBOOK.md`](../deploy/RUNBOOK.md).

## Upgrading an install that still uses the old names

An install made before the product got the name ChoiBot keeps working with no change. It keeps
its old technical names, and nothing moves by itself:

| | Old install | New install |
| --- | --- | --- |
| systemd unit | `choibot.service` | `choibot.service` |
| cron job units | `choibot-cron-<name>.*` | `choibot-cron-<name>.*` |
| data dir | `~/.local/share/choibot` | `~/.local/share/choibot` |
| user token | `~/.config/choibot/user-token` | `~/.config/choibot/user-token` |
| env keys for agents | `CHOIBOT_AGENT_ID`, … | `CHOIBOT_AGENT_ID`, … |
| folder in a repo | `.choibot`, `.choibot-hooks.json` | `.choibot`, `.choibot-hooks.json` |
| agent sockets | `choibot-<id>.sock` in `choibot-dtach` | `choibot-<id>.sock` in `choibot-dtach` |

The console decides once, when it starts: it uses the old names when it finds the old data
dir, the old unit file, or (in an agent) the key `CHOIBOT_AGENT_ID`. If it finds none of them,
it uses the new names. `pnpm choibot names` prints the names of your install and the reason.
The server log has the same line at start.

On both kinds of install, `pnpm choibot`, `pnpm choi` and `pnpm choibot` are the same command,
and the CLI reads an env key under both spellings (`CHOIBOT_…` first, then `CHOIBOT_…`).

A command that moves an old install to the new names comes later. Do not rename the dirs or
the unit by hand: the console would then see a new install with no data.

