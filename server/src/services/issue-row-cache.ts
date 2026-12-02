import { and, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import { uuidAny } from "./sql-any.js";

type IssueRow = typeof issues.$inferSelect;
type CachedIssueRow = { version: string; row: IssueRow };

// The issue list is refetched by every live-update event and every orchestrator script, and used to
// pull ~2,600 full rows (~1.4KB each, mostly `description`) through the Supabase pooler per call:
// ~4GB/day of billed egress (GEM-3129). Now each list reads only (id, xmin) and downloads the rows
// whose row version is not already in memory. `xmin` changes on EVERY committed write, including
// raw SQL from other processes and updates that leave `updated_at` alone, so no invalidation needed.
const MAX_CACHED_ROWS = 20_000;
const cacheByDb = new WeakMap<object, Map<string, CachedIssueRow>>();

const rowVersion = sql<string>`${issues}.xmin::text || ':' || ${issues}.ctid::text`;

function cacheFor(db: Db): Map<string, CachedIssueRow> {
  let cache = cacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    cacheByDb.set(db, cache);
  }
  return cache;
}

/** Same rows and order as `db.select().from(issues).where(where).orderBy(...orderBy)[.limit(limit)]`. */
export async function selectIssueRows(
  db: Db,
  where: SQL | undefined,
  orderBy: SQL[],
  limit?: number,
): Promise<IssueRow[]> {
  const cache = cacheFor(db);
  const keyQuery = db
    .select({ id: issues.id, version: rowVersion })
    .from(issues)
    .where(where)
    .orderBy(...orderBy);
  const keys = await (limit === undefined ? keyQuery : keyQuery.limit(limit));

  const resolved = new Map<string, IssueRow>();
  const staleIds: string[] = [];
  for (const key of keys) {
    const hit = cache.get(key.id);
    if (hit && hit.version === key.version) resolved.set(key.id, hit.row);
    else staleIds.push(key.id);
  }

  if (staleIds.length > 0) {
    // Re-apply `where`: a row that stopped matching between the two reads must not leak into the list.
    const fresh = await db
      .select({ version: rowVersion, row: issues })
      .from(issues)
      .where(and(where, uuidAny(issues.id, staleIds)));
    if (cache.size + fresh.length > MAX_CACHED_ROWS) cache.clear();
    for (const entry of fresh) {
      cache.set(entry.row.id, entry);
      resolved.set(entry.row.id, entry.row);
    }
  }

  return keys.flatMap((key) => resolved.get(key.id) ?? []);
}
