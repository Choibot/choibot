// src/lib/areaFromRepo.ts — the lead's area name for a repo name: the repo name, cut to what an
// area name allows (server/chief/leads/areas.ts AREA_RE).
const MAX = 32;
export function areaFromRepo(repo: string): string {
  const name = repo.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX).replace(/-+$/, "");
  return name || "main";
}
