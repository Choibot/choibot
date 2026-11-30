// server/chief/leads/areas.ts — areas.json: which repos belong to which lead's area
// (spec §13). A leaf lock: set uses updateJson and takes no other lock. A missing or
// torn file reads as {}, so every item's area is its repo and all routes to the master.
import { avatarVariant } from "../../../src/lib/leadAvatar.js";
import { isPersistentKind, type AgentRecord } from "../../agents/store.js";
import { readJson, updateJson } from "../files.js";
import { chiefActive, chiefPaths, resolveChiefDataDir, type Env } from "../paths.js";
import { roleById, type Role, type RoleId } from "./roles.js";

// `avatar`: the user's "Change avatar" pick for the area's lead (lib/leadAvatar; absent = 0, the
// name's own creature). `role`: the job of a lead that owns no code (roles.ts); such an area has
// no repos (the mix is refused on write and dropped on read).
// `removedAt`: the time the user removed the lead (read() hides such an entry; it is kept for a
// restore). `deleteFailedAt` and `deleteError`: the last failed purge of a removed entry.
// `homeLeftAt`: the time the purge deleted the records and left the lead's home folder (an old
// helper has no home-remove); such an entry is not brought back and its name stays blocked.
export type Areas = Record<string, { repos: string[]; leadId?: string; avatar?: number; role?: RoleId; removedAt?: number; deleteFailedAt?: number; deleteError?: string; homeLeftAt?: number }>;

// A removed area, as listed for a restore.
export type RemovedArea = { area: string; repos: string[]; leadId?: string; avatar?: number; role?: RoleId; removedAt: number; deleteFailedAt?: number; homeLeftAt?: number };

// How long a removed lead is kept before the purge.
export const REMOVED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const REMOVED_NAME_ERR = "A removed lead has this name. Bring it back, or pick another name.";
export const LEFT_NAME_ERR = "A removed lead has this name. Pick another name.";
export const LEAD_REMOVED_ERR = "This lead is removed. Bring it back in Settings → Leads.";
// The same refusal when the purge left the home (homeLeftAt): no Bring back exists then.
export const LEAD_LEFT_ERR = "This lead is removed.";

export const ROLE_REPOS_ERR = "a role area has no repos";
// An area never changes kind: a role is refused for an area that exists with none.
export const AREA_KIND_ERR = "the name is in use by another lead: pick another name";
export const AREA_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// The lead record id of an area (spec §13). AREA_RE keeps it inside the dtach
// helper's socket charset [A-Za-z0-9._-] after agentSessionName.
export function leadId(area: string): string {
  return `lead-${area}`;
}

const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

// The entry's avatar pick as a field to spread: nothing for 0 or a bad value.
const avatarOf = (e: unknown): { avatar?: number } => {
  const v = avatarVariant((e as { avatar?: unknown } | null | undefined)?.avatar);
  return v ? { avatar: v } : {};
};

// The entry's known role as a field to spread: nothing for no role, an unknown id or a value
// that is not a string.
const roleField = (e: unknown): { role?: RoleId } => {
  const r = roleById((e as { role?: unknown } | null | undefined)?.role);
  return r ? { role: r.id } : {};
};

// The refusal text of a write to a removed name, or null when the area is not removed.
const goneError = (cur: Areas, area: string): string | null => {
  if (!Object.hasOwn(cur, area) || !isTime(cur[area]?.removedAt)) return null;
  return isTime(cur[area].homeLeftAt) ? LEFT_NAME_ERR : REMOVED_NAME_ERR;
};

export class AreaStore {
  constructor(private readonly file: string, private readonly deps: { exists: (agentId: string) => Promise<boolean> }) {}

  // Every well-formed entry, removed ones too, with the removal fields kept. Used by the writers'
  // checks and by removed(); read() filters it.
  private async readRaw(): Promise<Areas> {
    return this.parse(await readJson<unknown>(this.file));
  }

  // Only well-formed entries that are not removed: an area name, a string array of repos and, when
  // present, the area's own lead id. Anything else is dropped (its repos map to
  // themselves, its lead is not a lead). A bad avatar pick reads as none. A bad role
  // (unknown, not a string, or beside repos) reads as none: the entry stays a code area.
  async read(): Promise<Areas> {
    const out: Areas = Object.create(null) as Areas;
    for (const [area, e] of Object.entries(await this.readRaw())) {
      if (e.removedAt !== undefined) continue;
      const { deleteFailedAt: _f, deleteError: _e, homeLeftAt: _h, ...rest } = e;
      out[area] = rest;
    }
    return out;
  }

  private parse(v: unknown): Areas {
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Areas = Object.create(null) as Areas;
    for (const [area, e] of Object.entries(v as Record<string, unknown>)) {
      if (!AREA_RE.test(area) || !e || typeof e !== "object") continue;
      const { repos, leadId: lead } = e as { repos?: unknown; leadId?: unknown };
      if (!isStringArray(repos)) continue;
      if (lead !== undefined && lead !== leadId(area)) continue;
      const { removedAt, deleteFailedAt, deleteError, homeLeftAt } = e as { removedAt?: unknown; deleteFailedAt?: unknown; deleteError?: unknown; homeLeftAt?: unknown };
      out[area] = {
        repos, ...(lead === undefined ? {} : { leadId: lead }), ...avatarOf(e), ...(repos.length ? {} : roleField(e)),
        ...(isTime(removedAt) ? { removedAt } : {}), ...(isTime(deleteFailedAt) ? { deleteFailedAt } : {}),
        ...(typeof deleteError === "string" ? { deleteError } : {}), ...(isTime(homeLeftAt) ? { homeLeftAt } : {}),
      };
    }
    return out;
  }

  // The removed areas, oldest removal first.
  async removed(): Promise<RemovedArea[]> {
    const out: RemovedArea[] = [];
    for (const [area, e] of Object.entries(await this.readRaw())) {
      if (e.removedAt === undefined) continue;
      const { deleteError: _e, ...rest } = e;
      out.push({ area, ...rest, removedAt: e.removedAt });
    }
    return out.sort((a, b) => a.removedAt - b.removedAt);
  }

  async isRemoved(area: string): Promise<boolean> {
    const all = await this.readRaw();
    return Object.hasOwn(all, area) && all[area].removedAt !== undefined;
  }

  // The refusal text for a start of this area's lead: null when the area is not removed.
  async startError(area: string): Promise<string | null> {
    const gone = goneError(await this.readRaw(), area);
    return gone === null ? null : gone === LEFT_NAME_ERR ? LEAD_LEFT_ERR : LEAD_REMOVED_ERR;
  }

  // The refusal text for a new lead with this name: null when no removed entry has it.
  async nameError(area: string): Promise<string | null> {
    return goneError(await this.readRaw(), area);
  }

  // Marks an area that exists as removed (false: no such area). An earlier mark stays.
  async markRemoved(area: string, at: number): Promise<boolean> {
    if (!AREA_RE.test(area)) return false;
    let found = false;
    await updateJson<Areas>(this.file, {}, (cur) => {
      const e = Object.hasOwn(cur, area) ? cur[area] : undefined;
      if (!e || !isStringArray(e.repos)) return cur;
      found = true;
      if (isTime(e.removedAt)) return cur;
      return { ...cur, [area]: { ...e, removedAt: at } };
    });
    return found;
  }

  // Brings a removed area back: drops the removal and failure marks (false: no such area, an
  // area that is not removed, or the home was left: nothing changes).
  async clearRemoved(area: string): Promise<boolean> {
    if (!AREA_RE.test(area)) return false;
    let found = false;
    await updateJson<Areas>(this.file, {}, (cur) => {
      const e = Object.hasOwn(cur, area) ? cur[area] : undefined;
      if (!e || !isStringArray(e.repos) || !isTime(e.removedAt)) return cur;
      if (isTime(e.homeLeftAt)) return cur;
      found = true;
      const { removedAt: _r, deleteFailedAt: _f, deleteError: _e, ...rest } = e;
      return { ...cur, [area]: rest };
    });
    return found;
  }

  // Records that the purge deleted the records and left the home (false: no removed entry). An
  // earlier time stays. The failure marks go in the same write.
  async markHomeLeft(area: string, at: number): Promise<boolean> {
    if (!AREA_RE.test(area)) return false;
    let found = false;
    await updateJson<Areas>(this.file, {}, (cur) => {
      const e = Object.hasOwn(cur, area) ? cur[area] : undefined;
      if (!e || !isTime(e.removedAt)) return cur;
      found = true;
      const { deleteFailedAt: _f, deleteError: _e, ...rest } = e;
      return { ...cur, [area]: { ...rest, homeLeftAt: isTime(e.homeLeftAt) ? e.homeLeftAt : at } };
    });
    return found;
  }

  // Records a failed purge of a removed area (false: no removed entry; nothing changes).
  async markDeleteFailed(area: string, at: number, error: string): Promise<boolean> {
    if (!AREA_RE.test(area)) return false;
    let found = false;
    await updateJson<Areas>(this.file, {}, (cur) => {
      const e = Object.hasOwn(cur, area) ? cur[area] : undefined;
      if (!e || !isTime(e.removedAt)) return cur;
      found = true;
      return { ...cur, [area]: { ...e, deleteFailedAt: at, deleteError: error } };
    });
    return found;
  }

  // Drops the entry of an area for good.
  async deleteEntry(area: string): Promise<void> {
    if (!AREA_RE.test(area)) return;
    await updateJson<Areas>(this.file, {}, (cur) => {
      if (!Object.hasOwn(cur, area)) return cur;
      const { [area]: _gone, ...rest } = cur;
      return rest;
    });
  }

  // Keeps the area's avatar pick, and its role when v gives none (a role is never dropped by a
  // write that does not name it). A role with repos, or a role for an area that exists with no
  // role, rejects and writes nothing.
  async set(area: string, v: { repos: string[]; leadId?: string; role?: RoleId }): Promise<void> {
    if (!AREA_RE.test(area)) throw new Error(`bad area name: ${area}`);
    await updateJson<Areas>(this.file, {}, (cur) => {
      const gone = goneError(cur, area);
      if (gone) throw new Error(gone);
      const had = Object.hasOwn(cur, area) ? roleField(cur[area]) : null;
      if (v.role !== undefined && had && !had.role) throw new Error(AREA_KIND_ERR);
      const role = v.role !== undefined ? roleField(v) : (had ?? {});
      if (role.role && v.repos.length) throw new Error(ROLE_REPOS_ERR);
      const { role: _given, ...rest } = v;
      return { ...cur, [area]: { ...rest, ...avatarOf(cur[area]), ...role } };
    });
  }

  // Sets the repos in one updateJson call and keeps the area's lead id (a start
  // of a running area must not drop it) and its avatar pick. A role area has no
  // repos to set: it rejects and writes nothing.
  async setRepos(area: string, repos: string[]): Promise<void> {
    if (!AREA_RE.test(area)) throw new Error(`bad area name: ${area}`);
    await updateJson<Areas>(this.file, {}, (cur) => {
      const gone = goneError(cur, area);
      if (gone) throw new Error(gone);
      if (roleField(cur[area]).role) throw new Error(ROLE_REPOS_ERR);
      const lead = cur[area]?.leadId;
      return { ...cur, [area]: { repos, ...(lead === undefined ? {} : { leadId: lead }), ...avatarOf(cur[area]) } };
    });
  }

  // The start of a lead with a role, in one updateJson call: the area gets the role and no
  // repos, and keeps its lead id and avatar pick. An area that exists with no role, a bad name
  // or an unknown role rejects and writes nothing.
  async setRole(area: string, role: RoleId): Promise<void> {
    if (!AREA_RE.test(area)) throw new Error(`bad area name: ${area}`);
    if (!roleById(role)) throw new Error(`unknown role: ${String(role)}`);
    await updateJson<Areas>(this.file, {}, (cur) => {
      const gone = goneError(cur, area);
      if (gone) throw new Error(gone);
      const e = Object.hasOwn(cur, area) ? cur[area] : undefined;
      if (e && !roleField(e).role) throw new Error(AREA_KIND_ERR);
      const lead = e?.leadId;
      return { ...cur, [area]: { repos: [], ...(lead === undefined ? {} : { leadId: lead }), ...avatarOf(e), role } };
    });
  }

  // The user's avatar pick for an area that exists (false: no such area). 0 removes the pick.
  async setAvatar(area: string, variant: number): Promise<boolean> {
    if (!AREA_RE.test(area)) return false;
    let found = false;
    await updateJson<Areas>(this.file, {}, (cur) => {
      const e = Object.hasOwn(cur, area) ? cur[area] : undefined;
      if (!e || !isStringArray(e.repos) || isTime(e.removedAt)) return cur;
      found = true;
      const { avatar: _old, ...rest } = e;
      return { ...cur, [area]: { ...rest, ...avatarOf({ avatar: variant }) } };
    });
    return found;
  }

  async areaOf(repo: string): Promise<string> {
    const areas = await this.read();
    for (const [name, a] of Object.entries(areas)) if (a.repos.includes(repo)) return name;
    return repo;
  }

  // The area's role, or null (no such area, no role, or a bad one).
  async roleOf(area: string): Promise<Role | null> {
    const areas = await this.read();
    return Object.hasOwn(areas, area) ? roleById(areas[area].role) : null;
  }

  async leadFor(area: string): Promise<string | undefined> {
    return (await this.read())[area]?.leadId;
  }

  async isLiveLead(agentId: string): Promise<boolean> {
    const areas = await this.read();
    return Object.values(areas).some((a) => a.leadId === agentId) && this.deps.exists(agentId);
  }

  // The area of a worker with no repo that the lead of an area started (leads with a role), and
  // the area's role: its tickets and its lines carry the area, its prompt is the role's. `live`
  // asks that the lead still exists. null for every other record: a worker with a repo, one of the
  // user or the fleet master, a lead, a persistent agent.
  async workerArea(rec: Pick<AgentRecord, "repo" | "kind" | "spawnedBy">, o: { live: boolean }): Promise<{ area: string; role: Role | null } | null> {
    const by = rec.spawnedBy;
    if (rec.repo || isPersistentKind(rec.kind) || typeof by !== "string") return null;
    for (const [area, a] of Object.entries(await this.read())) {
      if (a.leadId !== by) continue;
      if (o.live && !(await this.deps.exists(by))) return null;
      return { area, role: roleById(a.role) };
    }
    return null;
  }
}

// The queue add path's workerArea (live leads only): an areas.json that cannot be read gives
// null (the item keeps "workspace"), with one log line, so it never blocks an add.
export function workerAreaOrNone(
  areas: Pick<AreaStore, "workerArea">, log: (s: string) => void = (s) => console.warn(s),
): (rec: Pick<AgentRecord, "id" | "repo" | "kind" | "spawnedBy">) => Promise<string | null> {
  return async (rec) => {
    try {
      return (await areas.workerArea(rec, { live: true }))?.area ?? null;
    } catch (e) {
      log(`[chief] areas.json not read (${e instanceof Error ? e.message : String(e)}); the item of ${rec.id} keeps the label workspace`);
      return null;
    }
  };
}

// The queue add path's areaOf: an areas.json that cannot be read (EACCES, EIO)
// maps the item to its repo, with one log line, so it never blocks an add.
export function areaOfOrRepo(
  areas: Pick<AreaStore, "areaOf">, log: (s: string) => void = (s) => console.warn(s),
): (repo: string) => Promise<string> {
  return async (repo) => {
    try {
      return await areas.areaOf(repo);
    } catch (e) {
      log(`[chief] areas.json not read (${e instanceof Error ? e.message : String(e)}); item area = its repo ${repo}`);
      return repo;
    }
  };
}

// The role of a worker's lead, for the worker's prompt at each launch (agents/spawn.ts,
// recovery.ts): with the chief active, for a worker with no repo that a lead started. A lead
// that is gone keeps its worker's role (no live check). An areas.json that cannot be read
// throws, so the launch fails: a role worker never starts with the code prompt.
export async function workerRoleFor(
  rec: Pick<AgentRecord, "repo" | "kind" | "spawnedBy">, env: Env = process.env,
): Promise<Role | null> {
  return (await workerAreaFor(rec, env))?.role ?? null;
}

// The area and the role of such a worker's lead (workdir.ts workerLaunchRole), the same rules.
export async function workerAreaFor(
  rec: Pick<AgentRecord, "repo" | "kind" | "spawnedBy">, env: Env = process.env,
): Promise<{ area: string; role: Role | null } | null> {
  if (!chiefActive(env) || rec.repo || typeof rec.spawnedBy !== "string" || !rec.spawnedBy.startsWith("lead-")) return null;
  const store = new AreaStore(chiefPaths(resolveChiefDataDir(env)).areas, { exists: async () => true });
  return store.workerArea(rec, { live: false });
}
