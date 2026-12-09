/**
 * GEM-1443: decide what to do with an overdue cron slot.
 *
 * The 2026-06-10 staleness guard skipped any slot overdue beyond `catchUpGraceSec`
 * so a 07:00 brief would not run at 14:00 after a long restart. But the same guard
 * also dropped slots when the server was UP the whole time and only the scheduler
 * tick was failing (DB starvation → "timer tick timed out" for 2h on 14/10): the
 * slot passed while ticks failed, then the first successful tick saw it as stale.
 *
 * Rule: a slot that fell while THIS process was running was missed by us (failing
 * ticks, tick time budget, hourly fleet cap) → fire it, flagged late so the agent can
 * judge its own time window. Only slots that passed before the process started
 * (server down / restart) keep the old grace rule.
 *
 * Why process start and not "last successful tick": a fire deferred by the tick
 * budget or the fleet cap is re-evaluated on a LATER tick, after a successful tick
 * has already moved that marker past the slot — it would then be dropped as stale.
 *
 * GEM-3119: the grace rule also dropped a WHOLE day. A daily agent whose last run is
 * ≥ 24h old has lost its period; skipping again pushes it to tomorrow (2 days dark).
 * Such a slot fires once, flagged late (one run only: enqueue moves the baseline to
 * now, so nextCronTick lands on the next future slot — Temporal "BufferOne").
 *
 * GEM-3792 (IMP-1209-W187-01): per-agent opt-in `catchUpBeyondGrace` (for multi-slot
 * coordinators like CEO running 2x/day, where <24h silence skips the missed slot)
 * allows catching up once (`fire_late`, BufferOne) beyond `catchUpGraceSec` after
 * server downtime instead of dropping the slot.
 */
import { validateCron } from "./cron.js";

export type CronCatchUpDecision = "fire" | "fire_late" | "skip_stale";

/** Gap since the last run after which a missed cron slot is always caught up once. */
export const CRON_PERIOD_LOSS_CATCHUP_MS = 24 * 60 * 60 * 1000;

/** GEM-3792: strict boolean check mirroring parseHeartbeatPolicy.catchUpBeyondGrace. */
export function hasCatchUpBeyondGrace(runtimeConfig: unknown): boolean {
  const rc = runtimeConfig && typeof runtimeConfig === "object" ? (runtimeConfig as Record<string, unknown>) : {};
  const hb = rc.heartbeat && typeof rc.heartbeat === "object" ? (rc.heartbeat as Record<string, unknown>) : {};
  return hb.catchUpBeyondGrace === true;
}

export function classifyCronCatchUp(input: {
  nextMs: number;
  nowMs: number;
  graceMs: number;
  /** when the scheduler process started (slots before it passed while the server was down) */
  processStartMs: number;
  /** agent lastHeartbeatAt (last run / enqueue); omitted = legacy grace-only rule */
  baselineMs?: number;
  /** GEM-3792: per-agent opt-in to catch up once beyond grace after downtime (BufferOne) */
  catchUpBeyondGrace?: boolean;
}): CronCatchUpDecision {
  const { nextMs, nowMs, graceMs, processStartMs, baselineMs, catchUpBeyondGrace } = input;
  const lateMs = nowMs - nextMs;
  if (graceMs <= 0 || lateMs <= graceMs) return "fire";
  if (nextMs >= processStartMs) return "fire_late";
  if (catchUpBeyondGrace === true) return "fire_late";
  if (baselineMs !== undefined && nowMs - baselineMs >= CRON_PERIOD_LOSS_CATCHUP_MS) return "fire_late";
  return "skip_stale";
}

/**
 * GEM-3119: should agent resume (fleet "Chạy lại toàn đội" or single resume) keep the
 * scheduler baseline instead of resetting it to now?
 *
 * Resume used to reset lastHeartbeatAt for every agent so a pause across a slot does not
 * fire instantly on resume. After the 21h fleet pause 30/11→01/12 that reset erased the
 * missed day of 13 daily agents. Keep the baseline only for cron agents that already lost
 * a whole period (last run ≥ 24h ago): tickTimers then fires that ONE missed slot (late),
 * paced by the fleet hourly cap. Multi-slot cron agents and interval agents still reset,
 * so a short pause never produces a burst.
 */
/** Same cron rule as heartbeat parseHeartbeatPolicy: cronExpression (or cron) set AND valid. */
export function hasValidCronSchedule(runtimeConfig: unknown): boolean {
  const rc = runtimeConfig && typeof runtimeConfig === "object" ? (runtimeConfig as Record<string, unknown>) : {};
  const hb = rc.heartbeat && typeof rc.heartbeat === "object" ? (rc.heartbeat as Record<string, unknown>) : {};
  const raw = hb.cronExpression ?? hb.cron;
  const expr = typeof raw === "string" ? raw.trim() : "";
  return expr.length > 0 && validateCron(expr) === null;
}

export function shouldKeepCronBaselineOnResume(input: {
  hasCron: boolean;
  lastHeartbeatAtMs: number | null;
  nowMs: number;
  catchUpBeyondGrace?: boolean;
}): boolean {
  if (!input.hasCron || input.lastHeartbeatAtMs === null) return false;
  if (input.catchUpBeyondGrace === true) return true;
  return input.nowMs - input.lastHeartbeatAtMs >= CRON_PERIOD_LOSS_CATCHUP_MS;
}

/**
 * GEM-1443: wall-clock budget for the enqueue loop of one tick. The 2s stagger between
 * enqueues (Gemini burst guard) made a tick with N due agents last 2·(N-1)s on top of
 * DB time — after an outage ~18 agents are due at once → 34s+ and the 60s job timeout
 * fired. Stop enqueuing once the budget is spent; the rest stay due (baseline untouched)
 * and are picked up by the next tick 30s later.
 */
export const TIMER_TICK_ENQUEUE_BUDGET_MS = 6_000;

export function shouldDeferForTickBudget(input: {
  enqueuedInThisTick: number;
  loopStartedAtMs: number;
  nowMs: number;
  budgetMs?: number;
}): boolean {
  const budget = input.budgetMs ?? TIMER_TICK_ENQUEUE_BUDGET_MS;
  // Always allow the first enqueue so a slow DB can never starve the loop entirely.
  if (input.enqueuedInThisTick === 0) return false;
  return input.nowMs - input.loopStartedAtMs >= budget;
}

/**
 * GEM-316 skips a timer wake when every assigned issue is `blocked` (agent has nothing
 * it can progress). That premise only holds for interval timers, whose wake exists to
 * pick up issue work. A cron schedule is the agent's own routine (post at 09:00, daily
 * brief…) and does not depend on issues — skipping it silenced Edge X / Edge Threads
 * for 2 days because each held only blocked hand-off issues (CEO wake 11/11).
 */
export function shouldSkipTimerForBlockedOnly(input: {
  hasCron: boolean;
  hasActionable: boolean;
  hasBlocked: boolean;
}): boolean {
  if (input.hasCron) return false;
  return !input.hasActionable && input.hasBlocked;
}
