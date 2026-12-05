import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns, issues } from "@paperclipai/db";

export interface ActivityFilters {
  companyId: string;
  agentId?: string;
  entityType?: string;
  entityId?: string;
  /**
   * Named scope that expands to a predefined entityType set.
   * - "timetable" → timetable_note + timetable_manual_row
   * Scope and entityType are mutually exclusive; scope wins when both are set.
   */
  scope?: "timetable";
  limit?: number;
}

// Egress fix 2026-12-02: the unfiltered feed returned all ~38k rows (~20MB) on every dashboard
// refresh. Entity/agent/scope-filtered reads stay unbounded (orchestrator needs full pause history).
const DEFAULT_FEED_LIMIT = 500;

const SCOPE_ENTITY_TYPES: Record<NonNullable<ActivityFilters["scope"]>, string[]> = {
  timetable: ["timetable_note", "timetable_manual_row"],
};

// GEM-3450: IssueDetail polls GET /issues/:id/runs every 5s. The UI only sums tokens and cost from
// usage_json/result_json, yet the full objects (~8KB/run, 3.3MB for a 414-run issue) were shipped per
// poll. Keep only the keys IssueDetail's issueCostSummary reads, cut in SQL (trimming after the rows
// arrive saves no pooler egress). Add a key here if the cost summary starts reading a new one.
const RUN_USAGE_SUMMARY_KEYS = [
  "inputTokens",
  "input_tokens",
  "outputTokens",
  "output_tokens",
  "cachedInputTokens",
  "cached_input_tokens",
  "cache_read_input_tokens",
  "costUsd",
  "cost_usd",
  "total_cost_usd",
  "billingType",
] as const;
const RUN_RESULT_SUMMARY_KEYS = ["billingType", "costUsd", "cost_usd", "total_cost_usd"] as const;

function pickJsonKeysSql(
  column: typeof heartbeatRuns.usageJson | typeof heartbeatRuns.resultJson,
  keys: readonly string[],
) {
  return sql`case when jsonb_typeof(${column}) = 'object' then jsonb_strip_nulls(jsonb_build_object(${sql.join(
    keys.map((key) => sql`${sql.raw(`'${key}'`)}, ${column} -> ${sql.raw(`'${key}'`)}`),
    sql`, `,
  )})) end`.mapWith(column) as SQL<Record<string, unknown> | null>;
}

const runUsageSummarySql = pickJsonKeysSql(heartbeatRuns.usageJson, RUN_USAGE_SUMMARY_KEYS);
const runResultSummarySql = pickJsonKeysSql(heartbeatRuns.resultJson, RUN_RESULT_SUMMARY_KEYS);

export function activityService(db: Db) {
  const issueIdAsText = sql<string>`${issues.id}::text`;
  return {
    list: (filters: ActivityFilters) => {
      const conditions = [eq(activityLog.companyId, filters.companyId)];

      if (filters.agentId) {
        conditions.push(eq(activityLog.agentId, filters.agentId));
      }
      if (filters.scope) {
        const types = SCOPE_ENTITY_TYPES[filters.scope];
        conditions.push(inArray(activityLog.entityType, types));
      } else if (filters.entityType) {
        conditions.push(eq(activityLog.entityType, filters.entityType));
      }
      if (filters.entityId) {
        conditions.push(eq(activityLog.entityId, filters.entityId));
      }

      const isFiltered = Boolean(filters.agentId || filters.scope || filters.entityType || filters.entityId);
      const limit = filters.limit ?? (isFiltered ? undefined : DEFAULT_FEED_LIMIT);

      const query = db
        .select({ activityLog })
        .from(activityLog)
        .leftJoin(
          issues,
          and(
            eq(activityLog.entityType, sql`'issue'`),
            eq(activityLog.entityId, issueIdAsText),
          ),
        )
        .where(
          and(
            ...conditions,
            or(
              sql`${activityLog.entityType} != 'issue'`,
              isNull(issues.hiddenAt),
            ),
          ),
        )
        .orderBy(desc(activityLog.createdAt))
        .$dynamic();
      return (limit ? query.limit(limit) : query).then((rows) => rows.map((r) => r.activityLog));
    },

    forIssue: (issueId: string) =>
      db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issueId),
          ),
        )
        .orderBy(desc(activityLog.createdAt)),

    runsForIssue: (companyId: string, issueId: string) =>
      db
        .select({
          runId: heartbeatRuns.id,
          status: heartbeatRuns.status,
          agentId: heartbeatRuns.agentId,
          startedAt: heartbeatRuns.startedAt,
          finishedAt: heartbeatRuns.finishedAt,
          createdAt: heartbeatRuns.createdAt,
          invocationSource: heartbeatRuns.invocationSource,
          usageJson: runUsageSummarySql,
          resultJson: runResultSummarySql,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            // GEM-3450: `context ->> issueId OR exists(activity)` cannot use any index, so every poll
            // walked all company runs (13.6k rows, ~30k buffers). Build the run-id set from two
            // indexed branches instead: heartbeat_runs_company_context_issue_idx (migration 0053)
            // and activity_log_entity_type_id_idx. The expression must stay `context_snapshot ->> 'issueId'`
            // to match the index.
            sql`${heartbeatRuns.id} in (
              select hr.id
              from ${heartbeatRuns} hr
              where hr.company_id = ${companyId}
                and hr.context_snapshot ->> 'issueId' = ${issueId}
              union
              select a.run_id
              from ${activityLog} a
              where a.company_id = ${companyId}
                and a.entity_type = 'issue'
                and a.entity_id = ${issueId}
                and a.run_id is not null
            )`,
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt)),

    issuesForRun: async (runId: string) => {
      const run = await db
        .select({
          companyId: heartbeatRuns.companyId,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      if (!run) return [];

      const fromActivity = await db
        .selectDistinctOn([issueIdAsText], {
          issueId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
        })
        .from(activityLog)
        .innerJoin(issues, eq(activityLog.entityId, issueIdAsText))
        .where(
          and(
            eq(activityLog.companyId, run.companyId),
            eq(activityLog.runId, runId),
            eq(activityLog.entityType, "issue"),
            isNull(issues.hiddenAt),
          ),
        )
        .orderBy(issueIdAsText);

      const context = run.contextSnapshot;
      const contextIssueId =
        context && typeof context === "object" && typeof (context as Record<string, unknown>).issueId === "string"
          ? ((context as Record<string, unknown>).issueId as string)
          : null;
      if (!contextIssueId) return fromActivity;
      if (fromActivity.some((issue) => issue.issueId === contextIssueId)) return fromActivity;

      const fromContext = await db
        .select({
          issueId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, run.companyId),
            eq(issues.id, contextIssueId),
            isNull(issues.hiddenAt),
          ),
        )
        .then((rows) => rows[0] ?? null);

      if (!fromContext) return fromActivity;
      return [fromContext, ...fromActivity];
    },

    create: (data: typeof activityLog.$inferInsert) =>
      db
        .insert(activityLog)
        .values(data)
        .returning()
        .then((rows) => rows[0]),
  };
}
