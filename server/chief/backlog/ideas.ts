// server/chief/backlog/ideas.ts — the user's ideas in the Backlog: short notes the user keeps for
// later and may give to a lead (api.ts). No agent route reads them; Give to a lead copies the text to
// a work item. One JSON file (<chief root>/backlog-ideas.json, { ideas: Idea[] }); each change is one
// read-modify-write on the file's chain (files.ts onChain + atomicWrite). A missing or torn file
// reads as no ideas; a torn one is kept as backlog-ideas.json.bad (one copy) before a write
// replaces it (the same as work/store.ts).
import { randomInt } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { oneLine } from "../../text.js";
import { atomicWrite, onChain } from "../files.js";
import { TITLE_MAX } from "../work/ops.js";

export const IDEAS_FILE = "backlog-ideas.json";
export const IDEA_ID_RE = /^i[0-9a-z]{8}$/;
// One work title (work/ops.ts): Give to a lead takes the whole text as the item's title.
export const IDEA_MAX = TITLE_MAX;
export const IDEAS_MAX = 200;
export const IDEA_ERR = {
  text: `an idea is 1 to ${IDEA_MAX} characters`,
  full: `there are ${IDEAS_MAX} ideas: delete one first`,
  none: "no idea with this id",
} as const;

export type Idea = { id: string; text: string; at: number; updatedAt: number };

type Opts = { file: string; onChange?: () => void; now?: () => number; log?: (s: string) => void };
// A step on the chain: the answer, and the next list when the file changes.
type Step<T> = { out: T; next?: Idea[] };

const B36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);

// An entry every reader can open: a hand-edited file with a bad entry loses only that entry.
function goodIdea(v: unknown): v is Idea {
  const i = v as Partial<Idea> | null;
  return !!i && typeof i === "object" && typeof i.id === "string" && IDEA_ID_RE.test(i.id)
    && typeof i.text === "string" && num(i.at) && num(i.updatedAt);
}

// One line, 1 to IDEA_MAX characters; null when it does not fit.
function textOf(raw: string): string | null {
  const t = oneLine(raw);
  return t.length >= 1 && t.length <= IDEA_MAX ? t : null;
}

function newIdeaId(taken: Idea[]): string {
  for (;;) {
    let id = "i";
    for (let n = 0; n < 8; n++) id += B36[randomInt(36)];
    if (!taken.some((i) => i.id === id)) return id;
  }
}

export class IdeaStore {
  private readonly now: () => number;
  constructor(private readonly o: Opts) {
    this.now = o.now ?? Date.now;
  }

  // `bad.is` is set when the file is there but does not read (torn, or not { ideas: [...] }).
  // Any other read error (EMFILE, EIO, EACCES) throws: a write must not replace good ideas.
  private async read(bad?: { is: boolean }): Promise<Idea[]> {
    let text: string;
    try {
      text = await readFile(this.o.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    try {
      const f = JSON.parse(text) as { ideas?: unknown } | null;
      if (f && typeof f === "object" && Array.isArray(f.ideas)) return f.ideas.filter(goodIdea);
    } catch { /* torn: falls through */ }
    if (bad) bad.is = true;
    return [];
  }

  // Newest first.
  async list(): Promise<Idea[]> {
    return (await this.read()).sort((a, b) => b.at - a.at);
  }

  // One change on the file's chain; onChange only after a write.
  private async write<T>(fn: (cur: Idea[]) => Step<T>): Promise<T> {
    const step = await onChain(this.o.file, async () => {
      const bad = { is: false };
      const s = fn(await this.read(bad));
      if (!s.next) return s;
      // A file that did not read is kept as backlog-ideas.json.bad (one copy) before the write
      // replaces it: the user's ideas in it can still be put back by hand.
      if (bad.is) {
        try {
          await rename(this.o.file, `${this.o.file}.bad`);
          (this.o.log ?? console.error)(`[backlog] the old ideas file did not read: it is kept as ${IDEAS_FILE}.bad`);
        } catch { /* the write goes on */ }
      }
      await atomicWrite(this.o.file, JSON.stringify({ ideas: s.next }, null, 2));
      return s;
    });
    if (step.next) this.o.onChange?.();
    return step.out;
  }

  add(raw: string): Promise<Idea | { error: string }> {
    const text = textOf(raw);
    if (text === null) return Promise.resolve({ error: IDEA_ERR.text });
    return this.write<Idea | { error: string }>((cur) => {
      if (cur.length >= IDEAS_MAX) return { out: { error: IDEA_ERR.full } };
      const t = this.now();
      const idea: Idea = { id: newIdeaId(cur), text, at: t, updatedAt: t };
      return { out: idea, next: [...cur, idea] };
    });
  }

  set(id: string, raw: string): Promise<Idea | { error: string }> {
    const text = textOf(raw);
    return this.write<Idea | { error: string }>((cur) => {
      const old = cur.find((i) => i.id === id);
      if (!old) return { out: { error: IDEA_ERR.none } };
      if (text === null) return { out: { error: IDEA_ERR.text } };
      const idea: Idea = { ...old, text, updatedAt: this.now() };
      return { out: idea, next: cur.map((i) => (i.id === id ? idea : i)) };
    });
  }

  remove(id: string): Promise<boolean> {
    return this.write((cur) => {
      if (!cur.some((i) => i.id === id)) return { out: false };
      return { out: true, next: cur.filter((i) => i.id !== id) };
    });
  }

  // Give to a lead (api.ts): the idea goes only when it is still the one that was read (the same
  // text and updatedAt). An edit or a delete in between keeps what the user has now: false.
  removeIf(seen: Pick<Idea, "id" | "text" | "updatedAt">): Promise<boolean> {
    return this.write((cur) => {
      const now = cur.find((i) => i.id === seen.id);
      if (!now || now.text !== seen.text || now.updatedAt !== seen.updatedAt) return { out: false };
      return { out: true, next: cur.filter((i) => i.id !== seen.id) };
    });
  }
}
