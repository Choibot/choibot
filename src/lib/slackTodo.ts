// src/lib/slackTodo.ts — the words of a Slack to-do's ticket (QueueView): its due day and its link.

const dayStart = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

// "due today", "due tomorrow", "due 12 Dec" (the browser's own day). `due`: Unix seconds.
export function slackDueWords(due: number, now: Date = new Date()): string {
  const at = new Date(due * 1000);
  const days = Math.round((dayStart(at) - dayStart(now)) / 86_400_000);
  if (days === 0) return "due today";
  if (days === 1) return "due tomorrow";
  return `due ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(at)}`;
}

// The link "Open in Slack": a slack.com address only (the server checks it too: cleanPermalink).
export function slackLink(permalink: string | undefined): string | null {
  if (!permalink) return null;
  try {
    const u = new URL(permalink);
    return u.protocol === "https:" && (u.hostname === "slack.com" || u.hostname.endsWith(".slack.com")) ? u.href : null;
  } catch {
    return null;
  }
}
