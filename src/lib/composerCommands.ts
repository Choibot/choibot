// src/lib/composerCommands.ts — the commands of the message box: the one list of them, which ones
// show for a text, and what a key does in the box. The console does not run a command: the text goes
// to the agent, and its Claude program takes it. (The model has its own button: components/ModelPick.)

export const COMPOSER_COMMANDS = [
  { name: "/compact", what: "Make the chat shorter" },
  { name: "/clear", what: "Start an empty chat" },
] as const;
export type ComposerCommand = (typeof COMPOSER_COMMANDS)[number];

const NONE: readonly ComposerCommand[] = [];

// The commands that start with the text. None for a complete command: the next Enter sends it.
// A phone's keyboard can write "/C".
export function commandMatches(text: string): readonly ComposerCommand[] {
  const typed = text.toLowerCase();
  if (!/^\/\S*$/.test(typed) || COMPOSER_COMMANDS.some((c) => c.name === typed)) return NONE;
  return COMPOSER_COMMANDS.filter((c) => c.name.startsWith(typed));
}

// A key with the list open: the row to mark next, or what to do. null: the key is for the text.
export function commandKey(key: string, index: number, count: number): number | "pick" | "close" | null {
  if (count === 0) return null;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return (index - 1 + count) % count;
  if (key === "Enter" || key === "Tab") return "pick";
  if (key === "Escape") return "close";
  return null;
}

// A key in the message box. `count`: the rows of the open list, 0 for no list. `composing`: an input
// method writes a character with it. `coarse`: a phone has no Shift+Enter, so there Enter is a new
// line and Send sends.
export function boxKey(
  k: { key: string; shift: boolean; mod: boolean; composing: boolean; coarse: boolean }, index: number, count: number,
): number | "pick" | "close" | "send" | null {
  if (k.composing) return null;
  const list = k.shift || k.mod ? null : commandKey(k.key, index, count);
  if (list !== null) return list;
  return k.key === "Enter" && !k.shift && !k.coarse ? "send" : null;
}
