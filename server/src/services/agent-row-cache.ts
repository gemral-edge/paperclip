import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { uuidAny } from "./sql-any.js";

type AgentRow = typeof agents.$inferSelect;
type CachedAgentRow = { version: string; row: AgentRow };
type AgentReader = Pick<Db, "select">;

// The scheduler tick read every agent row (~1.4KB each: adapter_config, runtime_config, metadata)
// through the Supabase pooler every 30s: ~115KB per tick, ~0.34GB/day of billed egress (measured
// 03/12/2026, 60k calls). Now each tick reads only (id, xmin) and downloads rows whose version is
// not already in memory. `xmin` changes on every committed write, including raw SQL from other
// processes, so nothing has to invalidate this. Same pattern as issue-row-cache.ts.
const cacheByDb = new WeakMap<object, Map<string, CachedAgentRow>>();

const rowVersion = sql<string>`${agents}.xmin::text || ':' || ${agents}.ctid::text`;

/** Same rows as `reader.select().from(agents)`. Callers must treat the rows as read-only. */
export async function selectAllAgentRows(db: Db, reader: AgentReader = db): Promise<AgentRow[]> {
  let cache = cacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    cacheByDb.set(db, cache);
  }
  const keys = await reader.select({ id: agents.id, version: rowVersion }).from(agents);

  const resolved = new Map<string, AgentRow>();
  const staleIds: string[] = [];
  for (const key of keys) {
    const hit = cache.get(key.id);
    if (hit && hit.version === key.version) resolved.set(key.id, hit.row);
    else staleIds.push(key.id);
  }

  if (staleIds.length > 0) {
    const fresh = await reader
      .select({ version: rowVersion, row: agents })
      .from(agents)
      .where(uuidAny(agents.id, staleIds));
    for (const entry of fresh) {
      cache.set(entry.row.id, entry);
      resolved.set(entry.row.id, entry.row);
    }
  }

  if (cache.size > keys.length) {
    const live = new Set(keys.map((key) => key.id));
    for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
  }

  return keys.flatMap((key) => resolved.get(key.id) ?? []);
}
