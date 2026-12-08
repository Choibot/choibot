# Agents

Back to the [README](../README.md).

## Agent runtimes

Each agent runs on one of two CLIs, picked in the launcher before you spawn it:

| Runtime | CLI | Auth |
| --- | --- | --- |
| Claude | `claude` | Claude Code subscription login |
| Codex | `codex` | ChatGPT subscription login (`codex login`) |

Claude is the default — an agent created without a runtime is a Claude agent, and
the runtime is fixed for that agent's life. Everything around the agent is shared:
the same worktree, diff, Changes rail, Docs tab and GitHub/PR flow, because those
read git and the filesystem rather than the agent. The usage meter shows your
ChatGPT limit windows next to the Claude ones whenever a Codex login is present.

**Codex agents borrow your Claude setup.** Codex has no `--settings` flag and no
`--append-system-prompt`; everything it knows comes from `CODEX_HOME`. So on every
spawn and resume the console builds a private `CODEX_HOME` for that one agent and
fills it from `~/.claude`:

- **Skills** — every skill folder in `~/.claude/skills`, plus the skills of every
  installed Claude plugin, symlinked in. Codex reads the same `SKILL.md` format, so
  nothing is converted. Your own skills keep their name; a plugin's are namespaced
  `<plugin>-<skill>` so two plugins shipping `review` do not collide. They are
  symlinks, so editing a skill's text reaches a running agent straight away; the
  farm is rebuilt per launch, so adding, removing or renaming one lands on the
  agent's next launch.
- **Instructions** — `~/.claude/CLAUDE.md` is written out as the agent's `AGENTS.md`,
  followed by whatever the console would have appended to Claude's system prompt
  (the docs-sharing rule for a worktree agent, a master's identity for that).
- **MCP servers** — the `.mcp.json` of each installed Claude plugin is translated
  into Codex config: stdio servers (`command`/`args`/`env`) and plain HTTP servers
  addressed by `url`. Codex cannot send custom headers, so a server that needs them
  is skipped rather than emitted half-working, and so is any entry in neither shape;
  the skipped names are printed to the console log at spawn. Only plugin-shipped
  servers are read — servers you added by hand to `~/.claude.json` or to a project's
  `.mcp.json` are not picked up.
- **Auth** — `~/.codex/auth.json` is symlinked, not copied, so a token refresh in
  your real Codex home is picked up by every running agent.

Status reporting needs one more piece. Codex hooks are plugin-scoped — a loose
hooks file in `CODEX_HOME` is silently ignored — so the console also generates a
one-plugin local marketplace inside the agent's home and installs it with
`codex plugin add`. That plugin's hooks POST each `SessionStart`/`UserPromptSubmit`/
`Stop`/`Notification` to the console, which is where the agent tiles get "running"
and "idle" from. Codex is launched with `--dangerously-bypass-hook-trust` for it,
without which hooks are skipped with no warning at all.

Codex agents also run with `--dangerously-bypass-approvals-and-sandbox`, the
counterpart of the `--dangerously-skip-permissions` the Claude agents get: the
console is already the trust boundary, and the inner restriction would only lock the
agent out of its own worktree.

The generated home lives inside the agent's worktree at `.choibot/codex-home`, which is
git-excluded, so it never shows up in the Changes rail and it dies with the worktree
on merge or discard. A workspace agent (no repo) gets one under
`$WORKSPACE_DIR/.choibot-agents/<id>/`, which the delete route cleans up.

## Several Claude accounts

One box can hold more than one Claude Code login, and each Claude agent is pinned
to one of them. `claude` keeps its login in its config dir (`~/.claude`, or
`$CLAUDE_CONFIG_DIR`), so an extra account is an extra config dir the console owns
under `~/.claude-accounts/<name>` (`CLAUDE_ACCOUNTS_DIR` to move it), and an agent
runs under it by being spawned with `CLAUDE_CONFIG_DIR` set. The box's own
`~/.claude` is the `default` account; an agent with no account uses it, so a
one-login console behaves exactly as before and never shows the account controls.

- **Add one** with *+ Add Claude account* in the launcher. The dir is a *shadow*
  of `~/.claude`: every entry — `settings.json`, `CLAUDE.md`, `plugins/`,
  `skills/`, `projects/` (transcripts and memory), `tasks/` — is a symlink back to
  the real one, and only the login itself (`.credentials.json`, `.claude.json`,
  `statsig/`) is private. So the second account has your whole setup from the
  start, and a transcript is reachable from either account.
- **Log in** on the page: Settings, Claude accounts, "Add a login" (or "Log in" on a login).
  The console shows the sign-in page of Claude and takes its code. No terminal. The launcher
  shows `not logged in` next to an account until then.
- **Switch a running agent** from the *Account* row in the right rail. `claude`
  reads `CLAUDE_CONFIG_DIR` once at start, so the console ends the agent's session
  and relaunches it under the new login with `--resume` — the conversation,
  worktree and plan carry over because they were shared all along. The turn in
  flight would be lost, so the control is disabled while the agent is running;
  switch when it is idle. A dead agent just records the new account and uses it
  on its next Resume.
- **Usage** shows one group of meters per logged-in account, labelled by email.
- **Remove** an account with `POST /api/accounts/<name>/delete` (refused while an
  agent still uses it). Deleting removes links, never the real `~/.claude` entries.

## Fleet master and Coordinator

With the chief of staff on (`CHIEF_ENABLED=1`), two persistent agents work for the whole
fleet:

- The **fleet master** is your chat (the Fleet master tab, and the Master topic in Telegram).
  It gets no event line. When you ask how things are, it reads the state at that moment
  (`pnpm choibot fleet`: open tickets, agents, leads and their last reports, cron jobs) and
  answers from that read. It gives orders to leads and it can hand a task to the Coordinator
  (`pnpm choibot coordinator tell`).
- The **Coordinator** works in the background and has no row in the sidebar. The console
  sends it the event digests (a failed or stuck agent, a crashed service, a ticket that a
  rule can match), every cron run and each lead report with a decision or a problem. It
  speaks to you only through the Queue: it adds a ticket, or it recommends on one. It can
  also write to a lead. The console refuses every other action from it: it never answers a
  ticket, merges, pairs a device, or starts, stops or deletes an agent.

Settings, Leads shows one row for the Coordinator: its state, its last activity and
"Open its thread". "Needs you" there means that Claude asks a question in its thread.
The Coordinator runs on a cheaper model: `COORDINATOR_MODEL` in
`server/coordinator/paths.ts` (one line; empty = the default model of the login).

The fleet master's chat hides what the console typed into it (the older event digests)
and its "(quiet)" replies. "Show activity" in the header of the chat shows them.

A console line never goes to an agent while Claude asks a question on its screen (a folder
trust question, a login or a limit menu): you answer in the card of that agent first.

## Cron

Scheduled headless claude runs, on the same box. The fleet master manages the jobs for
you — tell it what you want run and when, and it writes the spec; the **Cron** group of
the Agents list shows each job's schedule, next run and last result, and a click on a job
opens its run history. Every run also reaches the Coordinator (see above): it reads the
result and adds a queue item when the job found something you must act on. The
same jobs are scriptable directly with `pnpm choibot cron` (`list`, `show <name>`, `add`, `edit <name>`,
`rm <name>`, `enable|disable <name>`, `run <name>`); `add` and `edit` take a JSON spec
on stdin, and every job becomes one systemd user timer (`choibot-cron-<name>.timer`).
Specs and run history
live under `CRON_DATA_DIR` (default `~/.local/share/choibot/cron`). Results land in
the Cron group, and — if Telegram notifications are configured — on your phone, even when the
console is down.

Jobs run under the same Claude login as new agents: `CLAUDE_DEFAULT_ACCOUNT` from `.env`
(when that account dir exists). A spec can name its own `account` (`"default"` = the
box's own `~/.claude` login); a job that names a missing account fails instead of
falling back. A `CLAUDE_CONFIG_DIR` set in the job's environment beats
`CLAUDE_DEFAULT_ACCOUNT` but not a spec `account`.

