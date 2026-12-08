# Features

Back to the [README](../README.md).

## Optional features

It is offered during `setup` as a `y/N` prompt and skipped by default; you can also
add the keys to `.env` later and restart the console.

- **Telegram notifications** when an agent finishes — `TELEGRAM_BOT_TOKEN`,
  `TELEGRAM_CHAT_ID` (bot from [@BotFather](https://t.me/BotFather)).

See `.env.example` for the full key list.

## Share outside

A page an agent writes for you stays in its Queue ticket. To give a ticket to another person,
press **Share outside** on the ticket. The console shows what goes out and what your share tool
found that can be private (each hit needs a tick), and sends the page only after your confirm.
You get one link with the password in it. **Stop sharing** takes the page down. Only a paired
device can do this: agents, leads, the fleet master and the Coordinator cannot.

The console knows no share service. It runs one program of yours, the share tool. Set its full
path in Settings, Share outside (kept as `SHARE_TOOL`). With no tool, a ticket can only be
downloaded as one HTML file.

The contract. The console runs the tool with a fixed argument list (no shell), a time limit,
your home folder as its folder and only `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`,
`LC_CTYPE`, `TZ` and `TMPDIR` from its env:

| Call | The tool does | The console reads |
|---|---|---|
| `scan FILE.html` | looks for private text | each stdout line `BLOCKED <text>` or `warning <text>` is one hit; exit 0, or 1 with at least one hit |
| `add FILE.html [--allow-sensitive]` | puts the page online behind a password (`--allow-sensitive`: the user ticked each hit) | one `link: https://…` line; optional `one-tap: https://…#…` (the same address, the password after `#`) and `password: …`. A tool may exit 1 after the `link:` line when its own check failed: the console then opens the link once itself |
| `remove ID` | takes the page down | exit 0. `ID` is the last part of the link's path |

`FILE.html` is one self-contained page (the console's style and fonts inside, no script, no
outside request), built from the ticket's stored and checked copy. The console keeps the link,
the page id, the time and the device; never the password. No other output of the tool is shown
as a link.

## Secrets

Keep API keys and other secret values in Settings, **Secrets**. An agent, a recurring task or
a widget script uses a secret by its name: `choibot secret run NAME -- command` gives the value
to the command as the env variable `NAME`. The page shows the name, the note and the last use of
each secret, and never shows a value. Only a paired device can add, replace or delete a secret
on the page and through the console. On an install with no strong protection, the agents run in
the console's own account: an agent can read and change the file of the secrets, and the console
keeps no line for that.

The console changes each exact value into `[secret NAME]` in these places:

- the output of `secret run` (`--raw` stops this for one run);
- the thread of an agent;
- a Queue ticket when the console keeps it, and a share of that ticket;
- each text message to Telegram;
- the result of a recurring task;
- the error text of a widget script;
- the text of a pull request or a comment that the console sends.

An agent that can use a secret can also read it and can send it out. The console does not
change these:

- what an agent sends by itself (`git push`, `gh`, `curl`, a file, a share page);
- the terminal view, the agent's session file and what goes to the model provider;
- branch names, commits, pictures, files and widget data;
- the views that only your own paired browser reads. Examples are an agent's log, its changed
  files and the messages between agents;
- a value in a changed form: a part, base64, URL encoding, other letter case, a line break in it;
- an old value after Replace or Delete;
- a ticket that the console kept before you added the secret. It keeps the value in the Queue.

A value must have 8 characters or more. It must not start or end with a space. A note must not
contain the value.

If the file of the secrets is damaged, the page says so when you open it, and no agent gets a
value. The console then changes the values of its last good read of the file, until the file is
good again. After a restart of the console with a damaged file, it has no such values.

With strong protection, agents cannot open the file of the secrets. They get a value only when
they ask for it by name. The console keeps a record of the uses: one line for each name and
caller in 60 seconds, and only the last 5000 lines. On a hosted server, the operator of the
server and the server provider's backups can read the secrets.

