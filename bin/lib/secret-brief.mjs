// @ts-check
// bin/lib/secret-brief.mjs — the text that tells an agent how to use a secret. Plain node, so a
// script that starts with a bare node can use it too.

/**
 * The secrets block of an agent's brief.
 * @param {string} cli the command of the console CLI, as the agent types it
 */
export function secretsBrief(cli) {
  return [
    "Secrets: the user keeps secrets (API keys, RPC addresses) in Settings › Secrets.",
    `\`${cli} secret list\` shows the names and notes. \`${cli} secret run NAME [NAME…] -- <command>\``,
    "runs the command with each NAME as an env variable. Use `$NAME` inside the command's script,",
    "or in `sh -c '…'` with single quotes: your own shell does not have the value. Never print a",
    "value, never write it to a file, a commit, a ticket or a message. If a secret is missing, ask",
    'for it in a question ticket with `"secret":{"name":"NAME"}`. Never ask for a value in the chat.',
  ].join("\n");
}

/**
 * The line of the widget brief about a key.
 * @param {string} cli
 */
export function widgetKeyLine(cli) {
  return `for a key, start the work with \`${cli} secret run NAME -- …\``;
}
