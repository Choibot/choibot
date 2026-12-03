// src/lib/sentFiles.ts — the files that went with a message. An upload goes to the agent as a path at
// the end of the text, and the session file has that text. The chat shows the files (SentFiles.tsx) in
// place of the paths. So a message from before this, and one that another browser sent, look the same.
import { FILE_EXTS } from "./upload";

// The names that the server gives (sentFiles.test.ts compares them): the per-repo folder of
// server/names.mjs, and the pictures' extensions of server/agents/upload.ts.
export const REPO_FOLDERS: readonly string[] = [".choibot"];
export const PICTURE_EXTS: readonly string[] = ["png", "jpg", "gif", "webp"];
const NAME = /^(screenshot|file)-\d+-\d+\.([a-z]+)$/;

// `label`: the words for the file where its picture is not.
export type SentFile = { path: string; name: string; picture: boolean; label: string };
export type Sent = { text: string; files: SentFile[] };

// One word of the text as an upload of this agent, or null. Its folder is `<repo folder>/uploads` (a
// path from the agent's own folder) or `/…/uploads/<agent id>` (strong protection). The path of another
// agent's file is only text: the server does not give that file here.
function sentFile(path: string, agentId: string): SentFile | null {
  const at = path.lastIndexOf("/");
  const name = path.slice(at + 1);
  const m = at > 0 ? NAME.exec(name) : null;
  if (!m) return null;
  const picture = m[1] === "screenshot";
  if (!(picture ? PICTURE_EXTS : FILE_EXTS).includes(m[2])) return null;
  const dir = path.slice(0, at);
  const own = REPO_FOLDERS.some((f) => dir === `${f}/uploads`) || (dir.startsWith("/") && dir.endsWith(`/uploads/${agentId}`));
  return own ? { path, name, picture, label: picture ? "Sent picture" : `${m[2].toUpperCase()} file` } : null;
}

const space = (text: string, at: number): boolean => /\s/.test(text[at]);

// The text with no upload paths at its end, and the files of those paths in their order. A path with
// text after it is a part of the sentence and stays. It walks back word by word and stops at the first
// word that is no upload: a long text costs nothing more.
export function splitSent(text: string, agentId: string): Sent {
  const files: SentFile[] = [];
  let cut = text.length;
  for (;;) {
    let end = cut;
    while (end > 0 && space(text, end - 1)) end--;
    let start = end;
    while (start > 0 && !space(text, start - 1)) start--;
    const file = sentFile(text.slice(start, end), agentId);
    if (!file) break;
    files.push(file);
    cut = start;
  }
  return files.length ? { text: text.slice(0, cut).trimEnd(), files: files.reverse() } : { text, files };
}
