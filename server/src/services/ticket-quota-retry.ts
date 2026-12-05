import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns, issues } from "@paperclipai/db";
import {
  QUOTA_RETRY_MAX_ATTEMPTS,
  countPriorRetryFailures,
  isRetryableErrorCode,
  planQuotaRetry,
  type QuotaRetryPlan,
} from "./quota-retry.js";

/**
 * GEM-3466 — retryable failure (quota wall / transient) of a TICKET-bound run.
 *
 * The agent-wide slot `agent_runtime_state.state_json.quotaRetry` holds one plan, so
 * consecutive ticket runs of one on-demand agent overwrote each other's plan and only
 * the last ticket was ever retried (05/12: 16 quota-failed tickets → 2 retried).
 * Here the plan lives on the ticket itself: `backlog + scheduledWakeAt` — the same
 * one-shot wake `pc.py update --scheduled-wake-at` uses, fired by
 * `scheduled-issue-wakeups.ts` (flip to `todo` + wake the assignee). Same agent, same
 * model/provider; only the time moves.
 *
 * Budget: a scheduler-fired wake carries no `quotaRetryAttempt`, so the spent attempts
 * are the streak of same-family failures of this agent on this ticket right before the
 * run. After `QUOTA_RETRY_MAX_ATTEMPTS` the plan is null and the ticket stays open and
 * visible (on-demand stranded sensor), never looping silently.
 */
export async function scheduleTicketRetry(
  db: Db,
  input: {
    run: { id: string; companyId: string; createdAt: Date; invocationSource: string | null };
    agentId: string;
    issueId: string;
    errorCode: string | null | undefined;
    errorMeta?: Record<string, unknown> | null;
    contextAttempts: number;
    now?: Date;
    random?: () => number;
  },
): Promise<{ plan: QuotaRetryPlan | null; parked: boolean }> {
  const { run, agentId, issueId, errorCode } = input;
  if (!isRetryableErrorCode(errorCode)) return { plan: null, parked: false };

  const recent = await db
    .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, run.companyId),
      eq(heartbeatRuns.agentId, agentId),
      // Same expression as index 0053 (company_id, (context_snapshot ->> 'issueId')).
      sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId') = ${issueId}`,
      lt(heartbeatRuns.createdAt, run.createdAt),
    ))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(QUOTA_RETRY_MAX_ATTEMPTS + 1);

  const plan = planQuotaRetry({
    errorCode,
    errorMeta: input.errorMeta ?? null,
    priorAttempts: Math.max(input.contextAttempts, countPriorRetryFailures(recent, errorCode)),
    runId: run.id,
    issueId,
    fromTimer: run.invocationSource === "timer",
    now: input.now ?? new Date(),
    random: input.random,
  });
  if (!plan) return { plan: null, parked: false };

  // Only while the ticket is still this agent's open work and no promoted run holds it
  // (releaseIssueExecutionAndPromote runs before this and clears/reassigns executionRunId).
  const parked = await db
    .update(issues)
    .set({ status: "backlog", scheduledWakeAt: new Date(plan.retryAt), updatedAt: new Date() })
    .where(and(
      eq(issues.id, issueId),
      eq(issues.companyId, run.companyId),
      eq(issues.assigneeAgentId, agentId),
      inArray(issues.status, ["todo", "in_progress"]),
      isNull(issues.hiddenAt),
      isNull(issues.executionRunId),
    ))
    .returning({ id: issues.id });

  return { plan, parked: parked.length > 0 };
}
