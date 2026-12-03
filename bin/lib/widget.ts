// bin/lib/widget.ts — `widget parts | html | check <id>`: the texts and the check an agent uses
// before it tells the user about a widget.
import { lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { widgetsDataDir, settingsFile } from "../../server/layout.js";
import { envRead } from "../../server/names.mjs";
import { isWidgetId } from "../../server/widgets/paths.js";
import { PARTS_CAPS, PARTS_TOO_BIG, checkPartsText, declaredActions, firstProblem } from "../../server/widgets/parts.js";
import { htmlReference, partsReference } from "../../server/widgets/reference.js";
import { readCapped } from "../../server/widgets/files.js";
import { resolveRunnable } from "../../server/widgets/runner.js";
import { WidgetError } from "../../server/widgets/errors.js";
import { parseEnv } from "./env.js";
import { INSTALL_DIR } from "./client.js";

type WEnv = Record<string, string | undefined>;
export type WidgetDeps = {
  env?: WEnv;
  appDir?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  // Text of a file, or null when it is missing or cannot be read.
  readFile?: (p: string) => string | null;
  // Reads parts.json with the size cap and never through a link, as the console does (null = missing or
  // not a regular file; throws WidgetError 413 when too big).
  readParts?: (p: string) => Promise<string | null>;
  exists?: (p: string) => boolean;
  // Any entry at the name (a file, a folder, a link), not followed.
  entry?: (p: string) => boolean;
};

const USAGE = [
  "Usage: widget parts          the parts.json rules and an example",
  "       widget html           the widget.html rules and the frame API",
  "       widget check <id>     check parts.json of a widget (or a folder path)",
].join("\n");

const read = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
const isEntry = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };

export async function runWidget(sub: string | undefined, rest: string[], deps: WidgetDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => { process.stdout.write(`${s}\n`); });
  const err = deps.err ?? ((s: string) => { process.stderr.write(`${s}\n`); });
  if (sub === "parts") { out(partsReference()); return 0; }
  if (sub === "html") { out(htmlReference()); return 0; }
  if (sub !== "check") { err(USAGE); return 2; }

  const arg = rest[0];
  const readFile = deps.readFile ?? read;
  const exists = deps.exists ?? isFile;
  const env: WEnv = deps.env ?? (process.env as WEnv);
  const appDir = deps.appDir ?? INSTALL_DIR;
  let folder: string;
  if (arg !== undefined && arg.includes("/")) folder = arg;
  else {
    if (arg === undefined || !isWidgetId(arg)) { err("Give a widget id or a folder: widget check <id>"); return 2; }
    const agentId = envRead(env, "AGENT_ID");
    if (!agentId) { err("Give the widget folder: widget check /path/to/folder"); return 2; }
    // The agent env may not carry WIDGETS_DATA_DIR: then the settings file of this install gives it (only that key).
    let dataDir = env.WIDGETS_DATA_DIR;
    if (!dataDir?.trim()) {
      const text = readFile(settingsFile(appDir));
      dataDir = text === null ? undefined : parseEnv(text).get("WIDGETS_DATA_DIR");
    }
    folder = join(widgetsDataDir({ ...env, ...(dataDir ? { WIDGETS_DATA_DIR: dataDir } : {}) }, appDir), agentId, arg);
  }

  const file = join(folder, "parts.json");
  let text: string | null;
  try { text = await (deps.readParts ?? ((p) => readCapped(p, PARTS_CAPS.bytes, { noFollow: true })))(file); }
  catch (e) {
    if (e instanceof WidgetError && e.code === 413) { out(PARTS_TOO_BIG); return 1; }
    out(`cannot read parts.json in ${folder}`); return 1;
  }
  // A parts.json that is there but not a regular file (a folder, a link) makes the widget a parts
  // widget with the "missing or not readable" problem, in the console too.
  if (text === null && !(deps.entry ?? isEntry)(file)) { out(`no parts.json in ${folder}`); return 1; }
  // The console ignores widget.html whenever parts.json is there, so the line also follows a problem.
  const checked = checkPartsText(text);
  const problem = firstProblem(checked);
  out(problem ?? "ok");
  if (exists(join(folder, "widget.html"))) out("widget.html is ignored: parts.json is there.");
  // A note, not a problem: the agent can add the file after parts.json. The rule is the one of a press.
  for (const name of declaredActions(checked)) {
    if ((await resolveRunnable(folder, join("actions", name))) === null) {
      out(`actions/${name} is not an executable file: a press cannot run it.`);
    }
  }
  return problem === null ? 0 : 1;
}
