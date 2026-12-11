// server/tokens/testkit.ts — made-up record lines for the tests of the Usage page. Each text in
// them holds MARK: a test proves that no output holds it.
export const MARK = "MARKER-7f3a";

// A made-up record line of an answer of the model. With cw1h, the line has the split of the cache
// write by lifetime (cache_creation), as the API gives it.
export function answer(o: { id: string; ts?: string; model?: string; i?: number; cw?: number; cw1h?: number; cr?: number; out?: number; side?: boolean; text?: string }): string {
  const cw = o.cw ?? 0;
  return JSON.stringify({
    parentUuid: null, isSidechain: o.side ?? false, cwd: `/tmp/${MARK}/folder`, sessionId: "s1", type: "assistant",
    message: {
      id: o.id, type: "message", role: "assistant", model: o.model ?? "claude-opus-5-5",
      content: [{ type: "text", text: o.text ?? `an answer ${MARK}` }, { type: "tool_use", id: "t1", name: "Bash", input: { command: `echo ${MARK}` } }],
      usage: {
        input_tokens: o.i ?? 0, cache_creation_input_tokens: cw, cache_read_input_tokens: o.cr ?? 0, output_tokens: o.out ?? 0,
        ...(o.cw1h !== undefined ? { cache_creation: { ephemeral_5m_input_tokens: cw - o.cw1h, ephemeral_1h_input_tokens: o.cw1h } } : {}),
      },
    },
    uuid: `u-${o.id}-${Math.random()}`, timestamp: o.ts ?? "2026-12-09T10:00:00.000Z",
  });
}

export const prompt = (ts = "2026-12-09T09:59:00.000Z", extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: `please ${MARK}` }, uuid: `p-${Math.random()}`, timestamp: ts, ...extra });

export const toolResult = (content: string, ts = "2026-12-09T10:00:01.000Z"): string =>
  JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content }] }, uuid: `r-${Math.random()}`, timestamp: ts });
