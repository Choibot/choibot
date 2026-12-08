# Development

Back to the [README](../README.md).

## How to run

Prerequisites: Node ≥ 22, [pnpm](https://pnpm.io) (`corepack enable`) and git. `pnpm install`
compiles `node-pty`, so a C toolchain and `python3` (`build-essential`) must be present.

```bash
pnpm install
export CONSOLE_COOKIE_SECRET="$(openssl rand -hex 32)"   # required, 32+ chars
pnpm server                                              # dev server, listens on PORT (default 3000)
pnpm dev                                                 # Next.js UI dev server
pnpm test                                                # vitest
pnpm typecheck                                           # tsc --noEmit
```

For production, `pnpm build && pnpm start`. The server does not read `.env` itself, so
export the keys of [`.env.example`](../.env.example) in your shell first. Besides
`CONSOLE_COOKIE_SECRET`, the useful ones are `PORT`, `HOST` (default `0.0.0.0`; set
`127.0.0.1` to keep it loopback-only) and `WORKSPACE_DIR` (the folder agents work in). For a full install with the
systemd service, see [Install](install.md).

Once it is up, open `http://localhost:3000` (or your `PORT`). If the server exits with
`Refusing to start: set CONSOLE_COOKIE_SECRET to a strong, non-default value.`, the variable is
unset or still a placeholder (`change-me`, `dev-secret`): export a fresh one as above.

## Run it locally (development)

For work on the console itself, without the systemd service. Needs Node ≥ 22 and pnpm
(see [Requirements](install.md#requirements)).

```bash
pnpm install
pnpm server      # tsx watch server/index.ts: the API and the pages (Next in dev mode), restarts on change
```

The server does not read `.env` itself (the systemd unit loads it with `EnvironmentFile=`),
so put the keys of [`.env.example`](../.env.example) in your shell first. It refuses to start
without a strong `CONSOLE_COOKIE_SECRET`, and listens on `PORT` (3000 when unset).

Other scripts from `package.json`:

| Command | What it does |
| --- | --- |
| `pnpm test` | The unit tests (`vitest run`). |
| `pnpm typecheck` | `tsc --noEmit`. |
| `pnpm build` | `next build`, the production build. |
| `pnpm start` | The production server (`NODE_ENV=production tsx server/index.ts`). |

## Project layout

| Folder | What is in it |
| --- | --- |
| `server/` | The Fastify server (`server/index.ts`) and its parts: agents, chief, cron, setup, GitHub and more. Tests sit next to the code as `*.test.ts`. |
| `src/` | The Next.js pages (`src/app`), React components (`src/components`) and shared browser code (`src/lib`). |
| `bin/` | The CLI behind `pnpm choibot` (`bin/choibot.ts`), the old `choibot` name, and the cron runner. |
| `deploy/` | systemd units, the hardened agent-exec helper and examples, and the operations runbook (`deploy/RUNBOOK.md`). |
| `scripts/` | Test harnesses, the watchdog, release and public-export tools. |
| `docs/` | These documents, plans and specs. |

`install.sh` at the root is the one-line installer.

