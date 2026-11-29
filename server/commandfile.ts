// server/commandfile.ts — the command file that install.sh writes (write_command): BASE/bin/CLI,
// with the code folder at BASE/app. Its last line starts tsx. The installer's form of today
// gives tsx TSX_DISABLE_CACHE=1, so tsx reads and writes no cache. The form of the older
// installer did not. At its start, the console writes a file in the exact older form new, in
// today's form, as its own account. A file with any other text stays as it is; `doctor` names it.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { NEW_NAMES, OLD_NAMES, names } from "./names.mjs";

export type CommandForm = "old" | "new";
// The values of the file, as install.sh gives them: NAME, BASE and CLI. NODE_DIR is BASE/node
// and APP is BASE/app (install.sh derives them so).
export type CommandValues = { name: string; base: string; cli: string };

// The names of the command: choibot, and choibot on an install with the old names (server/names.mjs).
export const COMMAND_CLIS: readonly string[] = [NEW_NAMES, OLD_NAMES].map((n) => basename(n.cliEntry, ".ts"));

// The text of the file in a form, exactly as the here-document of install.sh writes it. The
// two forms differ only in the last line. Keep "new" the same as install.sh (install.test.ts
// runs write_command and compares).
export function commandFileText(v: CommandValues, form: CommandForm): string {
  const { name, base, cli } = v;
  const tsx = form === "new" ? "exec env TSX_DISABLE_CACHE=1 node_modules/.bin/tsx" : "exec node_modules/.bin/tsx";
  return [
    "#!/bin/sh",
    `# Written by the installer of ${name}. A new run of the installer writes it again.`,
    "# How a person types this command: the short name when their shell finds it, else this path.",
    'if [ -z "${CHOIBOT_CLI:-}" ]; then',
    `  CHOIBOT_CLI=${base}/bin/${cli}`,
    `  if [ -L "$HOME/.local/bin/${cli}" ] && [ "$(command -v ${cli} 2>/dev/null)" = "$HOME/.local/bin/${cli}" ]; then CHOIBOT_CLI=${cli}; fi`,
    "fi",
    "export CHOIBOT_CLI",
    `PATH="${base}/node/bin:$HOME/.local/bin:$PATH"`,
    "export PATH",
    'if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -S "/run/user/$(id -u)/bus" ]; then',
    "  XDG_RUNTIME_DIR=/run/user/$(id -u)",
    "  export XDG_RUNTIME_DIR",
    "fi",
    `cd "${base}/app" && ${tsx} bin/${cli}.ts "$@"`,
    "",
  ].join("\n");
}

// NAME, BASE and CLI from the lines of the file that hold them, or null. The form check below
// compares the whole text, so these values only select the text to compare with.
function commandValues(text: string): CommandValues | null {
  const lines = text.split("\n");
  const name = /^# Written by the installer of (.+)\. A new run of the installer writes it again\.$/.exec(lines[1] ?? "")?.[1];
  const m = /^ {2}CHOIBOT_CLI=(.+)\/bin\/([^/]+)$/.exec(lines[4] ?? "");
  if (name === undefined || m === null || !COMMAND_CLIS.includes(m[2])) return null;
  return { name, base: m[1], cli: m[2] };
}

// The form of a text: "old" or "new" only when the text is exactly that form of its own values.
export function commandFileForm(text: string): CommandForm | "other" {
  const v = commandValues(text);
  if (v === null) return "other";
  if (text === commandFileText(v, "new")) return "new";
  if (text === commandFileText(v, "old")) return "old";
  return "other";
}

// The new text for a text in the exact old form (the same values), else null.
export function newCommandText(text: string): string | null {
  const v = commandValues(text);
  return v !== null && text === commandFileText(v, "old") ? commandFileText(v, "new") : null;
}

// The file of this install: BASE/bin/CLI, with BASE the folder above the code folder.
export const commandFilePath = (appDir: string, cli: string = basename(names().cliEntry, ".ts")): string =>
  join(dirname(appDir), "bin", cli);

// A larger file is not the installer's.
const MAX_BYTES = 64 * 1024;

const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" ? code : e instanceof Error ? e.message : String(e);
};

export type CommandFileRead =
  | { state: "none" }
  | { state: "not-file" }
  | { state: "unreadable"; why: string }
  | { state: CommandForm | "other"; text: string; uid: number };

// What the file is now. A link or a special file is "not-file" (never followed, never opened).
export async function readCommandFile(path: string): Promise<CommandFileRead> {
  try {
    if (!(await lstat(path)).isFile()) return { state: "not-file" };
  } catch (e) {
    return codeOf(e) === "ENOENT" ? { state: "none" } : { state: "unreadable", why: codeOf(e) };
  }
  let fh: FileHandle;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = codeOf(e);
    if (code === "ENOENT") return { state: "none" };
    return code === "ELOOP" ? { state: "not-file" } : { state: "unreadable", why: code };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { state: "not-file" };
    if (st.size > MAX_BYTES) return { state: "other", text: "", uid: st.uid };
    const text = await fh.readFile("utf8");
    return { state: commandFileForm(text), text, uid: st.uid };
  } catch (e) {
    return { state: "unreadable", why: codeOf(e) };
  } finally {
    await fh.close().catch(() => {});
  }
}

export type CommandRewrite =
  | { done: "none" | "not-file" | "new" | "other" | "rewritten" }
  | { done: "failed"; why: string };

// Writes a file in the exact old form new, in the new form: only a regular file of this
// account (`uid`, a test seam). A temp file in the same folder (O_EXCL, mode 0755), then a
// rename over the file. Any other file: no change.
export async function rewriteOldCommandFile(path: string, uid: number = process.getuid?.() ?? -1): Promise<CommandRewrite> {
  const now = await readCommandFile(path);
  if (now.state === "unreadable") return { done: "failed", why: `not readable (${now.why})` };
  if (now.state !== "old") return { done: now.state };
  if (now.uid !== uid) return { done: "failed", why: `the older installer's form, not changed: the owner is uid ${now.uid}, not the console's account` };
  const next = newCommandText(now.text);
  if (next === null) return { done: "other" };
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let made = false;
  try {
    const out = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o700);
    made = true;
    try {
      await out.writeFile(next, "utf8");
      // The open mode goes through the umask: set the mode of the installer's file here.
      await out.chmod(0o755);
      await out.sync();
    } finally {
      await out.close();
    }
    await rename(tmp, path);
    made = false;
    return { done: "rewritten" };
  } catch (e) {
    return { done: "failed", why: `the older installer's form, not changed: ${codeOf(e)}` };
  } finally {
    if (made) await unlink(tmp).catch(() => {});
  }
}

// The boot step (server/index.ts): one log line when the file was written new, one warn line
// when that failed, nothing else. It never stops the boot.
export async function commandFileAtBoot(appDir: string, log: Pick<Console, "log" | "warn"> = console): Promise<void> {
  let path = "";
  try {
    path = commandFilePath(appDir);
    const r = await rewriteOldCommandFile(path);
    if (r.done === "rewritten") log.log(`[install] the command file ${path} was in the older installer's form: it now starts tsx with no cache`);
    else if (r.done === "failed") log.warn(`[install] the command file ${path}: ${r.why}`);
  } catch (e) {
    log.warn(`[install] the command file ${path}: not checked (${codeOf(e)})`);
  }
}
