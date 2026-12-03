// server/setup/missionRecipe.ts — the first mission of the set-up: the ask, and a fixed recipe for ONE
// worker that makes the page `last-changes` (meta.json, parts.json and a refresh script). The
// browser imports this file: no node import.
//
// The refresh script reads the repo by its absolute path (POSIX sh + git + awk, local git data, no
// network), not the worker's own folder: a pinned page still updates after its worker is gone.

export const MISSION_WIDGET = "last-changes";
// What the page shows: the number of changes of the last MISSION_DAYS days, and the last
// MISSION_ROWS changes. The ask, the label of the number and the script take them from here.
export const MISSION_DAYS = 7;
export const MISSION_ROWS = 8;
// The words that the person sees and sends in the tour's step 8: one sentence that says what the
// page shows. It is line 1 of the message to the lead (missionText).
export const missionAsk = (repo: string): string =>
  `Make me a page for ${repo}: the number of changes in the last ${MISSION_DAYS} days and a table of the last ${MISSION_ROWS} changes.`;
export type RecipeFiles = { meta: string; parts: string; refresh: string }; // the text of each file

// A C0 control character or DEL.
const CONTROL = /[\u0000-\u001f\u007f]/;

// A value in single quotes for sh: a ' becomes '\''.
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

// The tested script; only the REPO line changes.
const refreshScript = (repoPath: string): string => String.raw`#!/bin/sh
# The last changes of the repo, from its local git data. No network.
REPO=${shQuote(repoPath)}
g() { git -c safe.directory="$REPO" -C "$REPO" "$@"; }
# The main line of the remote, as of the last fetch; with no remote, this checkout.
REF=refs/remotes/origin/HEAD
g rev-parse -q --verify "$REF" >/dev/null 2>&1 || REF=HEAD
WEEK=$(g rev-list --count --since='${MISSION_DAYS} days ago' "$REF") || exit 1
ROWS=$(g log -n ${MISSION_ROWS} --format='%at%x09%an%x09%s' "$REF") || exit 1
printf '%s\n' "$ROWS" | awk -F'\t' -v week="$WEEK" '
function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); gsub(/[\001-\037]/, " ", s); return s }
BEGIN { printf "{\"week\":%d,\"rows\":[", week }
{ s = $3; for (i = 4; i <= NF; i++) s = s " " $i
  printf "%s{\"what\":\"%s\",\"who\":\"%s\",\"at\":%d000}", (NR > 1 ? "," : ""), esc(s), esc($2), $1 }
END { print "]}" }'
`;

const PARTS = JSON.stringify({
  parts: [
    { type: "stats", items: [{ label: `Changes, last ${MISSION_DAYS} days`, from: "week" }] },
    {
      type: "table",
      title: "Last changes",
      from: "rows",
      columns: [
        { key: "what", label: "Change" },
        { key: "who", label: "By" },
        { key: "at", label: "Age", format: "age" },
      ],
    },
  ],
});

// The three files; null when the path is not absolute or a path or name holds a control character.
export function recipeFiles(o: { repoPath: string; repoName: string }): RecipeFiles | null {
  if (!o.repoPath.startsWith("/") || CONTROL.test(o.repoPath)) return null;
  if (!o.repoName.trim() || CONTROL.test(o.repoName)) return null;
  return {
    meta: JSON.stringify({ title: `${o.repoName} · last changes`, width: "wide", height: 320, autoRefresh: 300 }),
    parts: PARTS,
    refresh: refreshScript(o.repoPath),
  };
}

// A code fence longer than every run of backticks in the text.
function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

// The line of a send that did not go (mission.ts); the card of S8 says the same words.
export const SEND_FAILED = "Could not send. Try again.";

// The message to the lead: line 1 = the ask, a blank line, then the recipe that the lead gives to
// one worker with no change. The commands name only the verb, as in the agents' prompts.
export function missionText(o: { repoPath: string; repoName: string }): string | null {
  const files = recipeFiles(o);
  if (!files) return null;
  const w = MISSION_WIDGET;
  const ticket = JSON.stringify({
    kind: "question",
    title: "Pin your first page?",
    body: `The last changes in ${o.repoName}.`,
    pin: { widget: w },
  });
  return [
    missionAsk(o.repoName),
    "",
    'This is a console page (a live view for the sidebar). Spawn ONE worker with the title "Last changes page" and give it the text below as its prompt, with no change. Do not make the page yourself.',
    "",
    `In your widget folder (your instructions name it), make the folder \`${w}\` with these three files. Write each file with your file tool and change no character of its text.`,
    "meta.json:",
    fenced(files.meta),
    "parts.json:",
    fenced(files.parts),
    "refresh:",
    fenced(files.refresh),
    `Then, in the folder \`${w}\`:`,
    "1. Run `chmod +x refresh`.",
    "2. Run `./refresh > data.json` one time.",
    `3. Run \`widget check ${w}\`: it must print "ok".`,
    `4. Run \`queue add\` one time with this JSON on stdin: ${ticket}`,
    "Make no commit, no branch and no pull request. When a step fails, stop and say which step and its error. After step 4, stop.",
  ].join("\n");
}
