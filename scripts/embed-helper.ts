// Writes the console's own copies into deploy/choibot-agent-exec: the helper runs as another account
// and reads no file of the console, so it holds each text itself. Each copy sits between
// "# BEGIN <NAME>" and "# END <NAME>" as a quoted heredoc that `read -d ''` takes whole.
// server/chief/agent-exec.test.ts fails while a copy differs from its source.
//   ONBOARD_JS  server/agents/runtimes/claude-trust.ts (the onboard step of spawn-claude)
//   HOLDER_SH   server/agents/headless/holder.sh (the holder of hspawn and hspawn-claude)
// Run: pnpm exec tsx scripts/embed-helper.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ONBOARD_JS } from "../server/agents/runtimes/claude-trust.js";

const HELPER = join(import.meta.dirname, "..", "deploy", "choibot-agent-exec");

// The lines between the marks: `IFS= read -r -d '' <NAME> <<'<NAME>_END' || :`, the text, the end word.
export function heredocBlock(name: string, text: string): string {
  const end = `${name}_END`;
  if (!text.endsWith("\n")) throw new Error(`${name}: the text must end with a newline`);
  if (text.includes("\0")) throw new Error(`${name}: the text holds a NUL byte`);
  if (text.split("\n").includes(end)) throw new Error(`${name}: the text holds the line ${end}`);
  return `IFS= read -r -d '' ${name} <<'${end}' || :\n${text}${end}\n`;
}

export function replaceBlock(src: string, name: string, body: string): string {
  const begin = `# BEGIN ${name}\n`;
  const endMark = `# END ${name}\n`;
  const i = src.indexOf(begin);
  if (i < 0 || src.indexOf(begin, i + 1) >= 0) throw new Error(`${name}: not exactly one begin mark`);
  const j = src.indexOf(endMark, i);
  if (j < 0) throw new Error(`${name}: no end mark`);
  return src.slice(0, i + begin.length) + body + src.slice(j);
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const src = readFileSync(HELPER, "utf8");
  const holder = readFileSync(join(import.meta.dirname, "..", "server", "agents", "headless", "holder.sh"), "utf8");
  let out = replaceBlock(src, "ONBOARD_JS", heredocBlock("ONBOARD_JS", ONBOARD_JS));
  out = replaceBlock(out, "HOLDER_SH", heredocBlock("HOLDER_SH", holder));
  if (out === src) {
    console.log("deploy/choibot-agent-exec: no change");
  } else {
    writeFileSync(HELPER, out);
    console.log("deploy/choibot-agent-exec: copies written");
  }
}
