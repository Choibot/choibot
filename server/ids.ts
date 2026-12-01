// server/ids.ts — the one pattern for record ids that become a path segment
// (a store file name, a widgets folder, a dtach socket name): no dots, no
// separators, at most 64 chars. Agent ids (UUIDs, `fleet-master`,
// `cron-master`) and service ids (`svc-<uuid>`, the seed ids) all match it.
const RECORD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// The words that a message names a party with (`--to master`, `--to lead`, the user level's
// `from: "user"`, chief/messages): never the id of an agent, so a record cannot pose as one of
// them. `coordinator` is not here: it is the Coordinator's own id (COORDINATOR_ID), so the word
// and the id name the same agent.
const RESERVED_AGENT_IDS = new Set(["user", "master", "lead"]);

export function isAgentId(v: unknown): v is string {
  return typeof v === "string" && RECORD_ID_RE.test(v) && !RESERVED_AGENT_IDS.has(v.toLowerCase());
}

export function isServiceId(v: unknown): v is string {
  return typeof v === "string" && RECORD_ID_RE.test(v);
}
