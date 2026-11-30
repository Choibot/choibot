// src/lib/menuKey.ts — keys of a small menu: the row to focus next, or what to do.
// "close" (Escape): the menu closes and the focus goes back to its button; the key does nothing more.
// "leave" (Tab, Shift+Tab): the menu closes, the focus goes back to its button, and the browser's
// own Tab then moves on from the button (the caller must not prevent the key's default).
export function menuKey(key: string, index: number, count: number): number | "activate" | "close" | "leave" | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown": return (index + 1) % count;
    case "ArrowUp": return (index - 1 + count) % count;
    case "Home": return 0;
    case "End": return count - 1;
    case "Enter":
    case " ": return "activate";
    case "Escape": return "close";
    case "Tab": return "leave";
    default: return null;
  }
}
