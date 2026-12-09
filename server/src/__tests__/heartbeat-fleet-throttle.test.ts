import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { runningProcesses } from "../adapters/index.ts";
import { heartbeatService, obsoleteAssignmentRunReason } from "../services/heartbeat.ts";
import {
  SCHEDULER_TICK_JOB_STAGGER_MS,
  computeAgentHeartbeatJitterMs,
  computeAgentHeartbeatJitterSec,
  computeJitteredDueAtMs,
  coalescedTimerPromotion,
  computeSchedulerInitialTickDelayMs,
  effectiveQueuedRunTimestampMs,
  evaluateFleetClaim,
  fleetWindowStart,
  isQueuedRunStarved,
  orderAgentQueueByIssuePriority,
  orderQueuedRunsForClaim,
  orderTimerCandidatesFairly,
  readFleetThrottleConfig,
  isRestartDrainActive,
  restartDrainFlagPath,
} from "../services/fleet-throttle.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const FLEET_ENV_KEYS = [
  "PAPERCLIP_FLEET_MAX_RUNNING",
  "PAPERCLIP_FLEET_STARTS_PER_10MIN",
  "PAPERCLIP_FLEET_TIMER_WAKES_PER_HOUR",
  "PAPERCLIP_FLEET_TIMER_EXEMPT_AGENTS",
  "PAPERCLIP_FLEET_TIMER_PRIORITY",
  "PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS",
  "PAPERCLIP_HEARTBEAT_JITTER_MAX_SEC",
  "PAPERCLIP_FLEET_FAIR_ORDER",
  "PAPERCLIP_FLEET_FAIR_WAIT_MAX_MIN",
  "PAPERCLIP_FLEET_MIN_FREE_MEM_MB",
  "PAPERCLIP_RESTART_DRAIN_FLAG",
  "PAPERCLIP_RESTART_DRAIN_FLAG_TTL_SEC",
] as const;

function setFleetEnv(values: Partial<Record<(typeof FLEET_ENV_KEYS)[number], string>>) {
  for (const key of FLEET_ENV_KEYS) delete process.env[key];
  // Rule 1b reads real host RAM in claims — off by default so DB tests stay deterministic.
  Object.assign(process.env, { PAPERCLIP_FLEET_MIN_FREE_MEM_MB: "0" }, values);
}

describe("fleet throttle pure helpers", () => {
  it("GEM-1764: restart drain flag holds claims only while fresh", () => {
    const env = { PAPERCLIP_RESTART_DRAIN_FLAG: "/x/drain.flag" } as NodeJS.ProcessEnv;
    expect(restartDrainFlagPath(env)).toBe("/x/drain.flag");
    expect(restartDrainFlagPath({} as NodeJS.ProcessEnv)).toBe(path.join(os.homedir(), ".paperclip", "restart-drain.flag"));
    const now = 1_000_000_000;
    const at = (mtime: number) => () => mtime;
    expect(isRestartDrainActive(now, env, at(now - 5_000))).toBe(true);
    expect(isRestartDrainActive(now, env, at(now - 119_000))).toBe(true);
    expect(isRestartDrainActive(now, env, at(now - 121_000))).toBe(false); // worker died → stop holding
    expect(isRestartDrainActive(now, env, at(now + 3_600_000))).toBe(false); // far-future mtime ignored
    expect(isRestartDrainActive(now, env, () => { throw new Error("ENOENT"); })).toBe(false);
    expect(isRestartDrainActive(now, { ...env, PAPERCLIP_RESTART_DRAIN_FLAG_TTL_SEC: "0" }, at(now))).toBe(false);
  });

  it("defaults to 5 running / 3 starts per 10 min / 3 timer wakes per hour / 30s jitter / 60m fairWaitMaxMin", () => {
    const cfg = readFleetThrottleConfig({});
    expect(cfg.maxRunning).toBe(5);
    expect(cfg.minFreeMemMb).toBe(2048);
    expect(cfg.startsPerWindow).toBe(3);
    expect(cfg.timerWakesPerHour).toBe(3);
    expect(cfg.timerExemptAgents.size).toBe(0);
    expect(cfg.heartbeatJitterMaxSec).toBe(30);
    expect(cfg.fairWaitMaxMin).toBe(60);
    expect(readFleetThrottleConfig({ PAPERCLIP_FLEET_FAIR_WAIT_MAX_MIN: "45" }).fairWaitMaxMin).toBe(45);
    expect(readFleetThrottleConfig({ PAPERCLIP_FLEET_FAIR_WAIT_MAX_MIN: "0" }).fairWaitMaxMin).toBe(0);
  });

  it("GEM-2211: effectiveQueuedRunTimestampMs and orderQueuedRunsForClaim yield batch backlogs after agent finish", () => {
    const cfg = readFleetThrottleConfig({});
    const nowMs = Date.parse("2026-11-14T10:30:00Z");

    // Agent A received 5 assignments in a batch (08:27Z..09:33Z) and finished run 1 at 10:15Z.
    // Agent B received an assignment at 09:55Z and has not started since 07:00Z.
    const runs = [
      {
        id: "batch-a2",
        invocationSource: "assignment",
        createdAt: new Date("2026-11-14T08:40:00Z"),
        agentLastStartedAt: new Date("2026-11-14T09:50:00Z"),
        agentLastFinishedAt: new Date("2026-11-14T10:15:00Z"),
      },
      {
        id: "batch-a3",
        invocationSource: "assignment",
        createdAt: new Date("2026-11-14T09:33:00Z"),
        agentLastStartedAt: new Date("2026-11-14T09:50:00Z"),
        agentLastFinishedAt: new Date("2026-11-14T10:15:00Z"),
      },
      {
        id: "other-b1",
        invocationSource: "assignment",
        createdAt: new Date("2026-11-14T09:55:00Z"),
        agentLastStartedAt: new Date("2026-11-14T07:00:00Z"),
        agentLastFinishedAt: new Date("2026-11-14T07:20:00Z"),
      },
    ];

    expect(effectiveQueuedRunTimestampMs(runs[0]!)).toBe(Date.parse("2026-11-14T10:15:00Z"));
    expect(effectiveQueuedRunTimestampMs(runs[2]!)).toBe(Date.parse("2026-11-14T09:55:00Z"));
    expect(isQueuedRunStarved(runs[2]!, cfg, Date.parse("2026-11-14T11:00:00Z"))).toBe(true);
    expect(isQueuedRunStarved(runs[0]!, cfg, Date.parse("2026-11-14T11:00:00Z"))).toBe(false);

    // Agent B must go ahead of Agent A's remaining batch runs, not behind A2 (08:40Z) and A3 (09:33Z).
    expect(orderQueuedRunsForClaim(cfg, runs, nowMs).map((r) => r.id)).toEqual([
      "other-b1",
      "batch-a2",
      "batch-a3",
    ]);

    // When both are starved (>= 60m idle wait), agent whose lastStartedAt is oldest (or null) goes first.
    const lateNowMs = Date.parse("2026-11-14T12:00:00Z");
    const starvedTie = [
      {
        id: "recent-start-earlier-finish",
        invocationSource: "automation",
        createdAt: new Date("2026-11-14T09:40:00Z"),
        agentLastStartedAt: new Date("2026-11-14T09:30:00Z"),
        agentLastFinishedAt: new Date("2026-11-14T09:40:00Z"),
      },
      {
        id: "never-started-later-queue",
        invocationSource: "assignment",
        createdAt: new Date("2026-11-14T10:00:00Z"),
        agentLastStartedAt: null,
        agentLastFinishedAt: null,
      },
    ];
    expect(orderQueuedRunsForClaim(cfg, starvedTie, lateNowMs).map((r) => r.id)).toEqual([
      "never-started-later-queue",
      "recent-start-earlier-finish",
    ]);
  });

  it("aligns windows to Asia/Ho_Chi_Minh wall clock", () => {
    // 2026-10-05 17:47:13 +07:00 → 10-min window 17:40 local, hour window 17:00 local
    const now = new Date("2026-10-05T10:47:13.000Z");
    expect(fleetWindowStart(now, 10 * 60 * 1000).toISOString()).toBe("2026-10-05T10:40:00.000Z");
    expect(fleetWindowStart(now, 60 * 60 * 1000).toISOString()).toBe("2026-10-05T10:00:00.000Z");
  });

  it("rule 1b (GEM-1996): low free RAM holds new starts unless nothing runs; 0 disables", () => {
    const cfg = readFleetThrottleConfig({ PAPERCLIP_FLEET_MIN_FREE_MEM_MB: "2048" });
    expect(evaluateFleetClaim(cfg, { running: 2, startsInWindow: 0, freeMemMb: 1500 }, { invocationSource: "timer", pendingTimerRuns: 0 }))
      .toMatchObject({ ok: false, reason: "memory_low" });
    expect(evaluateFleetClaim(cfg, { running: 0, startsInWindow: 0, freeMemMb: 500 }).ok).toBe(true);
    expect(evaluateFleetClaim(cfg, { running: 2, startsInWindow: 0, freeMemMb: 4096 }).ok).toBe(true);
    expect(evaluateFleetClaim(cfg, { running: 2, startsInWindow: 0 }).ok).toBe(true);
    const off = readFleetThrottleConfig({ PAPERCLIP_FLEET_MIN_FREE_MEM_MB: "0" });
    expect(evaluateFleetClaim(off, { running: 2, startsInWindow: 0, freeMemMb: 100 }).ok).toBe(true);
  });

  it("blocks on running cap before start-window cap", () => {
    const cfg = readFleetThrottleConfig({ PAPERCLIP_FLEET_MAX_RUNNING: "2", PAPERCLIP_FLEET_STARTS_PER_10MIN: "2" });
    expect(evaluateFleetClaim(cfg, { running: 1, startsInWindow: 1 }).ok).toBe(true);
    expect(evaluateFleetClaim(cfg, { running: 2, startsInWindow: 0 })).toMatchObject({ ok: false, reason: "max_running" });
    expect(evaluateFleetClaim(cfg, { running: 0, startsInWindow: 2 })).toMatchObject({ ok: false, reason: "start_window" });
    const off = readFleetThrottleConfig({ PAPERCLIP_FLEET_MAX_RUNNING: "0", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    expect(evaluateFleetClaim(off, { running: 50, startsInWindow: 50 }).ok).toBe(true);
  });

  it("rule 4: non-timer claim yields the last free slot to a waiting timer run, timer claim never does", () => {
    const cfg = readFleetThrottleConfig({ PAPERCLIP_FLEET_MAX_RUNNING: "2" });
    expect(cfg.timerPriority).toBe(true);
    const counts = { running: 1, startsInWindow: 0 };
    expect(evaluateFleetClaim(cfg, counts, { invocationSource: "automation", pendingTimerRuns: 1 })).toMatchObject({
      ok: false,
      reason: "timer_priority",
    });
    expect(evaluateFleetClaim(cfg, counts, { invocationSource: "timer", pendingTimerRuns: 3 }).ok).toBe(true);
    // Two free slots, one timer waiting → the automation run may take the other slot.
    expect(evaluateFleetClaim(cfg, { running: 0, startsInWindow: 0 }, { invocationSource: "automation", pendingTimerRuns: 1 }).ok).toBe(true);
    expect(evaluateFleetClaim(cfg, counts, { invocationSource: "automation", pendingTimerRuns: 0 }).ok).toBe(true);
    const off = readFleetThrottleConfig({ PAPERCLIP_FLEET_TIMER_PRIORITY: "0" });
    expect(evaluateFleetClaim(off, counts, { invocationSource: "automation", pendingTimerRuns: 1 }).ok).toBe(true);
  });

  it("rule 4: reserved slot keeps non-timer runs to maxRunning - 1, timers may use it", () => {
    const cfg = readFleetThrottleConfig({ PAPERCLIP_FLEET_MAX_RUNNING: "2" });
    expect(cfg.timerReservedSlots).toBe(1);
    const oneLongEngineerRun = { running: 1, startsInWindow: 0, runningNonTimer: 1 };
    expect(evaluateFleetClaim(cfg, oneLongEngineerRun, { invocationSource: "automation", pendingTimerRuns: 0 })).toMatchObject({
      ok: false,
      reason: "timer_reserved",
    });
    expect(evaluateFleetClaim(cfg, oneLongEngineerRun, { invocationSource: "timer", pendingTimerRuns: 0 }).ok).toBe(true);
    // A timer holding one slot does not count against the non-timer share.
    expect(
      evaluateFleetClaim(cfg, { running: 1, startsInWindow: 0, runningNonTimer: 0 }, { invocationSource: "automation", pendingTimerRuns: 0 }).ok,
    ).toBe(true);
    // maxRunning 1 → nothing to reserve; 0 → disabled.
    const single = readFleetThrottleConfig({ PAPERCLIP_FLEET_MAX_RUNNING: "1" });
    expect(evaluateFleetClaim(single, { running: 0, startsInWindow: 0, runningNonTimer: 0 }, { invocationSource: "automation", pendingTimerRuns: 0 }).ok).toBe(true);
    const off = readFleetThrottleConfig({ PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0" });
    expect(evaluateFleetClaim(off, oneLongEngineerRun, { invocationSource: "automation", pendingTimerRuns: 0 }).ok).toBe(true);
  });

  it("issue priority orders one agent's queue: timer, critical, high, then the incoming order", () => {
    const nowMs = Date.parse("2026-12-03T05:00:00Z");
    const createdAt = new Date(nowMs - 60 * 60_000);
    const runs = [
      { id: "medium-old", invocationSource: "assignment", createdAt },
      { id: "no-issue", invocationSource: "automation", createdAt },
      { id: "high", invocationSource: "assignment", createdAt },
      { id: "critical-new", invocationSource: "assignment", createdAt },
      { id: "timer", invocationSource: "timer", createdAt },
    ];
    const priorities = new Map([["medium-old", "medium"], ["high", "high"], ["critical-new", "critical"], ["timer", "low"]]);
    expect(orderAgentQueueByIssuePriority({ timerPriority: true }, runs, priorities, nowMs).map((r) => r.id)).toEqual([
      "timer", "critical-new", "high", "medium-old", "no-issue",
    ]);
    expect(orderAgentQueueByIssuePriority({ timerPriority: true }, runs, new Map(), nowMs).map((r) => r.id)).toEqual([
      "timer", "medium-old", "no-issue", "high", "critical-new",
    ]);
    // Aging: a day-old low-priority run is no longer overtaken by urgent tickets.
    const aged = [{ id: "aged", invocationSource: "assignment", createdAt: new Date(nowMs - 25 * 3_600_000) }, ...runs];
    expect(orderAgentQueueByIssuePriority({ timerPriority: true }, aged, priorities, nowMs).map((r) => r.id)).toEqual([
      "timer", "aged", "critical-new", "high", "medium-old", "no-issue",
    ]);
  });

  it("GEM-1996 rule 5: a non-timer claim yields free slots to older claimable runs of other agents", () => {
    const cfg = readFleetThrottleConfig({ PAPERCLIP_FLEET_MAX_RUNNING: "3", PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0" });
    expect(cfg.fairOrder).toBe(true);
    const twoFree = { running: 1, startsInWindow: 0, runningNonTimer: 1 };
    // 1 older run, 2 free slots → this claim may take the other slot.
    expect(evaluateFleetClaim(cfg, twoFree, { invocationSource: "assignment", pendingTimerRuns: 0, olderClaimableRuns: 1 }).ok).toBe(true);
    // 2 older runs fill both free slots → hold.
    expect(evaluateFleetClaim(cfg, twoFree, { invocationSource: "assignment", pendingTimerRuns: 0, olderClaimableRuns: 2 })).toMatchObject({
      ok: false,
      reason: "fair_order",
    });
    // Timers and older runs share the free slots.
    expect(evaluateFleetClaim(cfg, twoFree, { invocationSource: "automation", pendingTimerRuns: 1, olderClaimableRuns: 1 })).toMatchObject({
      ok: false,
      reason: "fair_order",
    });
    // Timer claims never yield to non-timer runs.
    expect(evaluateFleetClaim(cfg, twoFree, { invocationSource: "timer", pendingTimerRuns: 0, olderClaimableRuns: 5 }).ok).toBe(true);
    const off = readFleetThrottleConfig({ PAPERCLIP_FLEET_MAX_RUNNING: "3", PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0", PAPERCLIP_FLEET_FAIR_ORDER: "0" });
    expect(evaluateFleetClaim(off, twoFree, { invocationSource: "assignment", pendingTimerRuns: 0, olderClaimableRuns: 5 }).ok).toBe(true);
  });

  it("GEM-1515: a timer wake coalescing into a queued non-timer run promotes it to timer", () => {
    expect(coalescedTimerPromotion({ status: "queued", invocationSource: "automation" }, "timer")).toEqual({
      invocationSource: "timer",
    });
    expect(coalescedTimerPromotion({ status: "running", invocationSource: "automation" }, "timer")).toBeNull();
    expect(coalescedTimerPromotion({ status: "queued", invocationSource: "timer" }, "timer")).toBeNull();
    expect(coalescedTimerPromotion({ status: "queued", invocationSource: "automation" }, "assignment")).toBeNull();
  });

  it("rule 4: claim order puts timer runs first, then oldest first", () => {
    const cfg = readFleetThrottleConfig({});
    const runs = [
      { id: "auto-old", invocationSource: "automation", createdAt: new Date("2026-10-13T04:25:00Z") },
      { id: "timer-new", invocationSource: "timer", createdAt: new Date("2026-10-13T06:00:00Z") },
      { id: "auto-mid", invocationSource: "automation", createdAt: new Date("2026-10-13T05:00:00Z") },
    ];
    expect(orderQueuedRunsForClaim(cfg, runs).map((r) => r.id)).toEqual(["timer-new", "auto-old", "auto-mid"]);
    const off = readFleetThrottleConfig({ PAPERCLIP_FLEET_TIMER_PRIORITY: "0" });
    expect(orderQueuedRunsForClaim(off, runs).map((r) => r.id)).toEqual(["auto-old", "auto-mid", "timer-new"]);
  });

  it("orders timer candidates oldest-finished first, never-finished before all", () => {
    const ordered = orderTimerCandidatesFairly(
      [
        { id: "recent", at: new Date("2026-10-05T10:00:00Z") },
        { id: "never", at: null },
        { id: "old", at: new Date("2026-10-04T10:00:00Z") },
      ],
      (c) => c.at,
    );
    expect(ordered.map((c) => c.id)).toEqual(["never", "old", "recent"]);
  });

  it("GEM-1500: computes deterministic per-agent hash jitter in 0..29s across restarts and spreads fleet IDs", () => {
    const idA = "99841cec-b00c-4305-a2b8-efb53562c780";
    const sec1 = computeAgentHeartbeatJitterSec(idA, 30);
    const sec2 = computeAgentHeartbeatJitterSec(`  ${idA.toUpperCase()}  `, 30);
    expect(sec1).toBe(sec2);
    expect(sec1).toBeGreaterThanOrEqual(0);
    expect(sec1).toBeLessThan(30);
    expect(computeAgentHeartbeatJitterMs(idA, 30)).toBe(sec1 * 1000);
    expect(computeAgentHeartbeatJitterMs(idA, 0)).toBe(0);
    expect(computeAgentHeartbeatJitterMs("", 30)).toBe(0);

    // Check distribution across 24 distinct agent UUIDs: must occupy multiple distinct second buckets.
    const sampleIds = Array.from({ length: 24 }, (_, idx) =>
      `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    );
    const distinctBuckets = new Set(sampleIds.map((id) => computeAgentHeartbeatJitterSec(id, 30)));
    expect(distinctBuckets.size).toBeGreaterThanOrEqual(10);
  });

  it("GEM-1500: offsets BOTH recurring slots AND the first post-restart catch-up slot by agent hash jitter", () => {
    // Pick an agent ID that hashes to a non-zero offset in 0..29s.
    const agentId = "99841cec-b00c-4305-a2b8-efb53562c780";
    const jitterMs = computeAgentHeartbeatJitterMs(agentId, 30);
    expect(jitterMs).toBeGreaterThan(0);

    const processStartMs = Date.parse("2026-10-18T09:00:40.000Z");
    // 1. Recurring slot AFTER process start (09:30:00Z): due at 09:30:00Z + jitterMs.
    const recurringSlotMs = Date.parse("2026-10-18T09:30:00.000Z");
    expect(
      computeJitteredDueAtMs({
        baseDueAtMs: recurringSlotMs,
        agentId,
        maxJitterSec: 30,
        processStartMs,
      }),
    ).toBe(recurringSlotMs + jitterMs);

    // 2. First slot AFTER restart where baseDueAtMs (09:00:00Z) fell while server was restarting:
    // Without post-restart anchoring, 09:00:00Z + jitterMs (<= 09:00:29Z) would already be <= processStartMs (09:00:40Z),
    // firing every agent on the very first tick at 09:00:40Z. With post-restart anchoring, it waits until processStartMs + jitterMs.
    const preRestartSlotMs = Date.parse("2026-10-18T09:00:00.000Z");
    expect(
      computeJitteredDueAtMs({
        baseDueAtMs: preRestartSlotMs,
        agentId,
        maxJitterSec: 30,
        processStartMs,
      }),
    ).toBe(processStartMs + jitterMs);

    // 3. Staggers initial scheduler tick delay and 4 periodic tick jobs.
    const initialDelay = computeSchedulerInitialTickDelayMs(30_000, "paperclip-prod-1", 30);
    expect(initialDelay).toBeGreaterThanOrEqual(1_000);
    expect(initialDelay).toBeLessThanOrEqual(30_000);
    expect(SCHEDULER_TICK_JOB_STAGGER_MS).toEqual({
      timers: 0,
      wakeups: 2_500,
      routines: 5_000,
      recovery: 7_500,
    });
  });
});

describeEmbeddedPostgres("heartbeat fleet throttle (company-wide)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let svc!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-fleet-");
    db = createDb(tempDb.connectionString);
    svc = heartbeatService(db);
  }, 240_000);

  afterEach(async () => {
    const live = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.status, "running"));
    for (const run of live) {
      await svc.cancelRun(run.id).catch(() => undefined);
    }
    runningProcesses.clear();
    // Executed runs create side rows (company_skills, workspaces...) — cascade wipes all.
    // Cancelled runs still finalize in the background; their writes can deadlock the
    // truncate (40P01), so retry instead of failing an unrelated test.
    for (let attempt = 0; ; attempt++) {
      try {
        await db.execute(sql`truncate table companies cascade`);
        break;
      } catch (err) {
        const pgCode =
          (err as { code?: string; cause?: { code?: string } })?.code ??
          (err as { cause?: { code?: string } })?.cause?.code;
        if (pgCode !== "40P01" || attempt >= 6) throw err;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    setFleetEnv({});
  }, 60_000);

  afterAll(async () => {
    setFleetEnv({});
    runningProcesses.clear();
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Fleet",
      issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string, heartbeat: Record<string, unknown> = {}) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      // Long sleeper so claimed runs stay `running` for the duration of the assertion.
      adapterConfig: { command: process.execPath, args: ["-e", "setTimeout(() => {}, 60000)"] },
      runtimeConfig: { heartbeat: { enabled: true, catchUpGraceSec: 0, ...heartbeat } },
      permissions: {},
      lastHeartbeatAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    return agentId;
  }

  async function seedQueuedRun(
    companyId: string,
    agentId: string,
    invocationSource = "assignment",
    createdAt?: Date,
  ) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource,
      ...(createdAt ? { createdAt } : {}),
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {},
    });
    return runId;
  }

  async function statusCounts(companyId: string) {
    const rows = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.companyId, companyId));
    return {
      running: rows.filter((r) => r.status === "running").length,
      queued: rows.filter((r) => r.status === "queued").length,
    };
  }

  it("rule 1: 5 agents due at once → only 2 running, the rest stay queued (even with racing claimers)", async () => {
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "2",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0",
    });
    const companyId = await seedCompany();
    for (let i = 0; i < 5; i++) {
      const agentId = await seedAgent(companyId, `Agent ${i}`);
      await seedQueuedRun(companyId, agentId);
    }

    await Promise.all([svc.resumeQueuedRuns(), svc.resumeQueuedRuns(), svc.resumeQueuedRuns()]);

    expect(await statusCounts(companyId)).toEqual({ running: 2, queued: 3 });
  }, 60_000);

  it("GEM-1764: while a restart drain flag is fresh, queued runs stay queued; removing it releases them", async () => {
    const flag = path.join(os.tmpdir(), `paperclip-drain-${randomUUID()}.flag`);
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "3", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0", PAPERCLIP_RESTART_DRAIN_FLAG: flag });
    const companyId = await seedCompany();
    for (let i = 0; i < 2; i++) await seedQueuedRun(companyId, await seedAgent(companyId, `Drain ${i}`));
    fs.writeFileSync(flag, "{}");
    try {
      await svc.resumeQueuedRuns();
      expect(await statusCounts(companyId)).toEqual({ running: 0, queued: 2 });
    } finally {
      fs.rmSync(flag, { force: true });
    }
    await svc.resumeQueuedRuns();
    expect(await statusCounts(companyId)).toEqual({ running: 2, queued: 0 });
  }, 60_000);

  it("rule 2: third start inside the same 10-minute window is deferred", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "0", PAPERCLIP_FLEET_STARTS_PER_10MIN: "2" });
    const companyId = await seedCompany();
    const agentIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const agentId = await seedAgent(companyId, `Starter ${i}`);
      agentIds.push(agentId);
      await seedQueuedRun(companyId, agentId);
    }

    await svc.resumeQueuedRuns();
    expect(await statusCounts(companyId)).toEqual({ running: 2, queued: 1 });

    // Simulate the window rolling over: the two earlier starts move to the previous window.
    const previousWindow = new Date(fleetWindowStart(new Date(), 10 * 60 * 1000).getTime() - 60_000);
    await db
      .update(heartbeatRuns)
      .set({ startedAt: previousWindow })
      .where(eq(heartbeatRuns.status, "running"));
    await svc.resumeQueuedRuns();
    expect(await statusCounts(companyId)).toEqual({ running: 3, queued: 0 });
  }, 60_000);

  it("rule 3: 4 timer wakes due in one hour → 4th is skipped (not queued) and oldest-finished agents win", async () => {
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "0",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_WAKES_PER_HOUR: "3",
    });
    const companyId = await seedCompany();
    const finishedAt = [
      new Date("2026-10-01T00:00:00Z"),
      new Date("2026-10-02T00:00:00Z"),
      new Date("2026-10-03T00:00:00Z"),
      new Date("2026-10-04T00:00:00Z"), // most recently finished → loses the fair pick
    ];
    const agentIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const agentId = await seedAgent(companyId, `Timer ${i}`, { cronExpression: "* * * * *" });
      agentIds.push(agentId);
      await db.insert(heartbeatRuns).values({
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: {},
        startedAt: finishedAt[i],
        finishedAt: finishedAt[i],
      });
    }

    const first = await svc.tickTimers(new Date());
    expect(first.enqueued).toBe(3);
    expect(first.deferredByFleet).toBe(1);

    const timerRuns = await db
      .select({ agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.invocationSource, "timer"));
    expect(timerRuns.map((r) => r.agentId).sort()).toEqual(agentIds.slice(0, 3).sort());

    // Skipped agent keeps its old baseline (re-evaluated later), and a second tick in the
    // same hour still does not let it through — nothing is stacked in the queue.
    const [skipped] = await db.select().from(agents).where(eq(agents.id, agentIds[3]!));
    expect(skipped?.lastHeartbeatAt?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    const second = await svc.tickTimers(new Date());
    expect(second.enqueued).toBe(0);
    const timerRunsAfter = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.invocationSource, "timer"));
    expect(timerRunsAfter).toHaveLength(3);
  }, 60_000);

  it("rule 4: a timer run queued behind 5 older automation runs is claimed first", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "1", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    const companyId = await seedCompany();
    const backlog = await seedAgent(companyId, "Backlog Engineer", { maxConcurrentRuns: 5 });
    const poster = await seedAgent(companyId, "Timer Poster");
    for (let i = 0; i < 5; i++) {
      await seedQueuedRun(companyId, backlog, "automation", new Date(Date.now() - (180 - i) * 60_000));
    }
    const timerRunId = await seedQueuedRun(companyId, poster, "timer", new Date());

    await svc.resumeQueuedRuns();

    const running = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(running.map((r) => r.id)).toEqual([timerRunId]);
    expect(await statusCounts(companyId)).toEqual({ running: 1, queued: 5 });
  }, 60_000);

  it("rule 4: a backlog run finishing cannot hand its freed slot to its own automation run while a timer waits", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "1", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    const companyId = await seedCompany();
    const backlog = await seedAgent(companyId, "Backlog Engineer");
    const poster = await seedAgent(companyId, "Timer Poster");
    await seedQueuedRun(companyId, backlog, "automation", new Date(Date.now() - 120 * 60_000));
    const timerRunId = await seedQueuedRun(companyId, poster, "timer", new Date());

    // The backlog agent's own drain path (what runs when its previous run finishes)
    // must hold its automation run instead of taking the only free slot.
    await svc.wakeup(backlog, { source: "automation", triggerDetail: "system" }).catch(() => undefined);
    const afterOwnDrain = await db
      .select({ id: heartbeatRuns.id, source: heartbeatRuns.invocationSource })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(afterOwnDrain.filter((r) => r.source !== "timer")).toEqual([]);

    await svc.resumeQueuedRuns();
    const running = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(running.map((r) => r.id)).toEqual([timerRunId]);
  }, 60_000);

  it("rule 4: with one long engineering run in flight, a second one waits and the timer gets the free slot", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "2", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    const companyId = await seedCompany();
    const engineerA = await seedAgent(companyId, "Engineer A");
    const engineerB = await seedAgent(companyId, "Engineer B");
    const poster = await seedAgent(companyId, "Timer Poster");
    await seedQueuedRun(companyId, engineerA, "assignment", new Date(Date.now() - 90 * 60_000));
    await svc.resumeQueuedRuns();
    expect(await statusCounts(companyId)).toEqual({ running: 1, queued: 0 });

    const engineerBRun = await seedQueuedRun(companyId, engineerB, "automation", new Date(Date.now() - 60 * 60_000));
    await svc.resumeQueuedRuns();
    const [held] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, engineerBRun));
    expect(held?.status).toBe("queued");

    const timerRunId = await seedQueuedRun(companyId, poster, "timer", new Date());
    await svc.resumeQueuedRuns();
    const [timer] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, timerRunId));
    expect(timer?.status).toBe("running");
    expect(await statusCounts(companyId)).toEqual({ running: 2, queued: 1 });
  }, 60_000);

  it("GEM-1515: a timer wake coalesced into a held process_lost_retry run takes the reserved slot", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "2", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    const companyId = await seedCompany();
    const engineer = await seedAgent(companyId, "Engineer");
    const poster = await seedAgent(companyId, "Edge Threads");
    await seedQueuedRun(companyId, engineer, "assignment", new Date(Date.now() - 90 * 60_000));
    await svc.resumeQueuedRuns();
    expect(await statusCounts(companyId)).toEqual({ running: 1, queued: 0 });

    // Retry from a lost child process: non-timer, attached to the agent's evergreen
    // heartbeat thread (as in prod), so the reserved timer slot holds it.
    const threadIssueId = randomUUID();
    await db.insert(issues).values({
      id: threadIssueId,
      companyId,
      title: "Heartbeat Thread — Edge Threads",
      status: "in_progress",
      priority: "low",
      assigneeAgentId: poster,
    });
    await db.update(agents).set({ heartbeatThreadIssueId: threadIssueId }).where(eq(agents.id, poster));
    const retryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: retryRunId,
      companyId,
      agentId: poster,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      createdAt: new Date(Date.now() - 7 * 60 * 60_000),
      contextSnapshot: { issueId: threadIssueId, taskId: threadIssueId, taskKey: threadIssueId, heartbeatThread: true },
    });
    await svc.resumeQueuedRuns();
    const [held] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, retryRunId));
    expect(held?.status).toBe("queued");

    // The 19:20 timer slot coalesces into the held retry — it must not be swallowed.
    await svc.wakeup(poster, { source: "timer", triggerDetail: "system", reason: "heartbeat_timer" });
    const [promoted] = await db
      .select({ status: heartbeatRuns.status, source: heartbeatRuns.invocationSource })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, retryRunId));
    expect(promoted).toEqual({ status: "running", source: "timer" });
    expect(await statusCounts(companyId)).toEqual({ running: 2, queued: 0 });
  }, 60_000);

  it("GEM-1996 rule 5: an agent finishing a run cannot drain its own new run ahead of an older run of another agent", async () => {
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "1",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0",
    });
    const companyId = await seedCompany();
    const chain = await seedAgent(companyId, "Chain Engineer");
    const waiter = await seedAgent(companyId, "Waiting Responder");
    const waiterRunId = await seedQueuedRun(companyId, waiter, "on_demand", new Date(Date.now() - 120 * 60_000));

    // The chain agent's own drain path (wakeup → startNextQueuedRunForAgent) must hold
    // its brand-new run instead of taking the only free slot.
    await svc.wakeup(chain, { source: "assignment", triggerDetail: "system" }).catch(() => undefined);
    const afterOwnDrain = await db
      .select({ agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(afterOwnDrain.filter((r) => r.agentId === chain)).toEqual([]);

    await svc.resumeQueuedRuns();
    const running = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.status, "running"));
    expect(running.map((r) => r.id)).toEqual([waiterRunId]);
  }, 60_000);

  it("a critical issue jumps its own agent's queue without deadlocking against another agent", async () => {
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "1",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0",
    });
    const companyId = await seedCompany();
    const engineer = await seedAgent(companyId, "Busy Engineer");
    const other = await seedAgent(companyId, "Other Agent");
    const seedIssueRun = async (priority: string, minsAgo: number) => {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId, companyId, title: `${priority} ticket`, status: "todo", priority, assigneeAgentId: engineer,
      });
      const id = randomUUID();
      await db.insert(heartbeatRuns).values({
        id, companyId, agentId: engineer, invocationSource: "assignment", triggerDetail: "system", status: "queued",
        createdAt: new Date(Date.now() - minsAgo * 60_000), contextSnapshot: { issueId, taskId: issueId },
      });
      return id;
    };
    await seedIssueRun("medium", 50);
    const criticalRunId = await seedIssueRun("critical", 5);
    // Waits longer than the critical run but less than the engineer's oldest run.
    await seedQueuedRun(companyId, other, "assignment", new Date(Date.now() - 25 * 60_000));

    await svc.resumeQueuedRuns();
    const running = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.status, "running"));
    expect(running.map((r) => r.id)).toEqual([criticalRunId]);
  }, 60_000);

  it("GEM-3281: an assignment run is cancelled when its issue was reassigned; a mention run is kept", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "5", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    const companyId = await seedCompany();
    const previous = await seedAgent(companyId, "Previous Assignee");
    const current = await seedAgent(companyId, "Current Assignee");
    const seedRun = async (agentId: string, wakeReason: string) => {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId, companyId, title: "moved ticket", status: "todo", priority: "critical", assigneeAgentId: current,
      });
      const id = randomUUID();
      await db.insert(heartbeatRuns).values({
        id, companyId, agentId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
        contextSnapshot: { issueId, taskId: issueId, wakeReason },
      });
      await db.update(issues).set({ executionRunId: id }).where(eq(issues.id, issueId));
      return { id, issueId };
    };
    const stale = await seedRun(previous, "issue_assigned");
    const valid = await seedRun(current, "issue_assigned");
    await svc.resumeQueuedRuns();
    const statusOf = async (id: string) =>
      (await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]?.status;
    expect(await statusOf(stale.id)).toBe("cancelled");
    expect(await statusOf(valid.id)).toBe("running");
    const [released] = await db.select({ lock: issues.executionRunId }).from(issues).where(eq(issues.id, stale.issueId));
    expect(released?.lock).not.toBe(stale.id);

    const commentRun = await seedRun(previous, "issue_comment_mentioned");
    await svc.resumeQueuedRuns();
    expect(await statusOf(commentRun.id)).toBe("running");
  }, 60_000);

  it("GEM-3112: an assignment run is cancelled when its issue was closed or rescheduled while it waited", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "20", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    const companyId = await seedCompany();
    const later = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const earlier = new Date(Date.now() - 60 * 1000);
    const seedRun = async (
      issue: Partial<typeof issues.$inferInsert>,
      context: Record<string, unknown> = {},
    ) => {
      // One agent per run: the agent's own concurrency cap must not decide the outcome.
      const agentId = await seedAgent(companyId, `Agent ${randomUUID()}`);
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId, companyId, title: "waiting ticket", status: "todo", priority: "medium", assigneeAgentId: agentId, ...issue,
      });
      const id = randomUUID();
      await db.insert(heartbeatRuns).values({
        id, companyId, agentId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
        contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned", ...context },
      });
      await db.update(issues).set({ executionRunId: id }).where(eq(issues.id, issueId));
      return { id, issueId };
    };
    const closed = await seedRun({ status: "done" });
    const rescheduled = await seedRun({ status: "backlog", scheduledWakeAt: later });
    const due = await seedRun({ status: "todo", scheduledWakeAt: earlier });
    const withComment = await seedRun({ status: "backlog", scheduledWakeAt: later }, { wakeCommentId: randomUUID() });
    const thread = await seedRun({ status: "done", originId: "heartbeat-thread:x" });

    await svc.resumeQueuedRuns();

    const runOf = async (id: string) =>
      (await db.select({ status: heartbeatRuns.status, error: heartbeatRuns.error }).from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0];
    expect(await runOf(closed.id)).toEqual({ status: "cancelled", error: expect.stringContaining("closed") });
    expect(await runOf(rescheduled.id)).toEqual({ status: "cancelled", error: expect.stringContaining("rescheduled") });
    for (const kept of [due, withComment, thread]) expect((await runOf(kept.id))?.status).toBe("running");

    // The later wake must survive, and the lock must be free for the run the scheduler queues then.
    const [parked] = await db
      .select({ lock: issues.executionRunId, status: issues.status, wake: issues.scheduledWakeAt })
      .from(issues)
      .where(eq(issues.id, rescheduled.issueId));
    expect(parked).toEqual({ lock: null, status: "backlog", wake: later });
  }, 60_000);

  it("GEM-3112: 'run now' from the board still starts a rescheduled ticket, never a reassigned one", () => {
    const now = new Date();
    const issue = {
      status: "backlog", originId: null, assigneeAgentId: "a", scheduledWakeAt: new Date(now.getTime() + 60_000),
    };
    const base = { agentId: "a", context: {}, now };
    expect(obsoleteAssignmentRunReason({ ...base, issue, requestedByBoard: false })).toMatch(/rescheduled/);
    expect(obsoleteAssignmentRunReason({ ...base, issue, requestedByBoard: true })).toBeNull();
    expect(
      obsoleteAssignmentRunReason({ ...base, issue: { ...issue, assigneeAgentId: "b" }, requestedByBoard: true }),
    ).toMatch(/reassigned/);
    expect(obsoleteAssignmentRunReason({ ...base, issue: null, requestedByBoard: false })).toBeNull();
  });

  it("GEM-2211 rule 5: agent with a 5-assignment batch yields slot after finishing run 1 instead of starving later agent", async () => {
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "1",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0",
      PAPERCLIP_FLEET_FAIR_WAIT_MAX_MIN: "60",
    });
    const companyId = await seedCompany();
    const batchAgent = await seedAgent(companyId, "Batch Engineer");
    const otherAgent = await seedAgent(companyId, "Pinterest Pin Officer");

    const nowMs = Date.now();
    // Run 1 of the batch ran from now-30m to now-2m (succeeded).
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: batchAgent,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "succeeded",
      createdAt: new Date(nowMs - 100 * 60_000),
      startedAt: new Date(nowMs - 30 * 60_000),
      finishedAt: new Date(nowMs - 2 * 60_000),
      contextSnapshot: {},
    });
    // Remaining 4 batch runs were created early (now-95m..now-50m), BEFORE otherAgent's assignment (now-25m).
    for (const minsAgo of [95, 80, 65, 50]) {
      await seedQueuedRun(companyId, batchAgent, "assignment", new Date(nowMs - minsAgo * 60_000));
    }
    const otherRunId = await seedQueuedRun(companyId, otherAgent, "assignment", new Date(nowMs - 25 * 60_000));

    // Direct self-drain on batchAgent (wakeup → startNextQueuedRunForAgent) must yield to otherAgent,
    // because batchAgent just finished at now-2m while otherAgent has been idle-waiting since now-25m.
    await svc.wakeup(batchAgent, { source: "assignment", triggerDetail: "system" }).catch(() => undefined);
    const afterSelfDrain = await db
      .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(afterSelfDrain.filter((r) => r.agentId === batchAgent)).toEqual([]);

    // Recovery / queue resume must claim otherAgent's run into the free slot first.
    await svc.resumeQueuedRuns();
    const afterResume = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(afterResume.map((r) => r.id)).toEqual([otherRunId]);

    // Starvation ceiling tie-break: when two idle agents have waited >= fairWaitMaxMin (60m),
    // the never-started (or oldest-started) agent claims ahead of an agent that started more recently
    // even if the more-recently-started agent's effective timestamp is slightly earlier.
    await svc.cancelRun(otherRunId).catch(() => undefined);
    runningProcesses.clear();
    const recentlyStartedAgent = await seedAgent(companyId, "Recent Starved");
    const neverStartedAgent = await seedAgent(companyId, "Never Started Starved");
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: recentlyStartedAgent,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "succeeded",
      createdAt: new Date(nowMs - 120 * 60_000),
      startedAt: new Date(nowMs - 90 * 60_000),
      finishedAt: new Date(nowMs - 80 * 60_000),
      contextSnapshot: {},
    });
    const recentStarvedRunId = await seedQueuedRun(
      companyId,
      recentlyStartedAgent,
      "assignment",
      new Date(nowMs - 110 * 60_000),
    );
    const neverStartedRunId = await seedQueuedRun(
      companyId,
      neverStartedAgent,
      "assignment",
      new Date(nowMs - 70 * 60_000),
    );
    // Pause batchAgent & otherAgent so only the two starved candidates compete here.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, batchAgent));
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, otherAgent));

    // Self-drain on recentlyStartedAgent must yield to neverStartedAgent under fairWaitMaxMin ceiling.
    await svc.wakeup(recentlyStartedAgent, { source: "assignment", triggerDetail: "system" }).catch(() => undefined);
    const runningAfterRecentWake = await db
      .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(runningAfterRecentWake.filter((r) => r.agentId === recentlyStartedAgent)).toEqual([]);

    await svc.resumeQueuedRuns();
    const winner = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(winner.map((r) => r.id)).toEqual([neverStartedRunId]);
    expect(recentStarvedRunId).not.toBe(neverStartedRunId);
  }, 60_000);

  it("GEM-1996 rule 5: an older run of a BUSY agent does not block other agents", async () => {
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "2",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_RESERVED_SLOTS: "0",
    });
    const companyId = await seedCompany();
    const busy = await seedAgent(companyId, "Busy SEO");
    const other = await seedAgent(companyId, "Other Agent");
    await seedQueuedRun(companyId, busy, "assignment", new Date(Date.now() - 90 * 60_000));
    await svc.resumeQueuedRuns();
    expect(await statusCounts(companyId)).toEqual({ running: 1, queued: 0 });
    // Busy agent's backlog (older) cannot run now — it must not hold the free slot.
    await seedQueuedRun(companyId, busy, "assignment", new Date(Date.now() - 80 * 60_000));
    const otherRunId = await seedQueuedRun(companyId, other, "assignment", new Date());
    await svc.resumeQueuedRuns();
    const [o] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, otherRunId));
    expect(o?.status).toBe("running");
  }, 60_000);

  it("rule 4: a timer whose agent is paused does not block the fleet", async () => {
    setFleetEnv({ PAPERCLIP_FLEET_MAX_RUNNING: "1", PAPERCLIP_FLEET_STARTS_PER_10MIN: "0" });
    const companyId = await seedCompany();
    const backlog = await seedAgent(companyId, "Backlog Engineer");
    const poster = await seedAgent(companyId, "Paused Poster");
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, poster));
    const autoRunId = await seedQueuedRun(companyId, backlog, "automation", new Date(Date.now() - 60 * 60_000));
    await seedQueuedRun(companyId, poster, "timer", new Date());

    await svc.resumeQueuedRuns();
    const [auto] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, autoRunId));
    expect(auto?.status).toBe("running");
  }, 60_000);

  it("rule 3: exempt agents bypass the hourly timer cap", async () => {
    const companyId = await seedCompany();
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "0",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_WAKES_PER_HOUR: "1",
      PAPERCLIP_FLEET_TIMER_EXEMPT_AGENTS: "VIP Bot",
    });
    await seedAgent(companyId, "Plain A", { cronExpression: "* * * * *" });
    await seedAgent(companyId, "Plain B", { cronExpression: "* * * * *" });
    await seedAgent(companyId, "VIP Bot", { cronExpression: "* * * * *" });

    const result = await svc.tickTimers(new Date());
    expect(result.enqueued).toBe(2);
    expect(result.deferredByFleet).toBe(1);
  }, 60_000);

  it("GEM-1500: tickTimers delays the FIRST tick after restart by each agent's deterministic hash jitter", async () => {
    const companyId = await seedCompany();
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "0",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_WAKES_PER_HOUR: "0",
      PAPERCLIP_HEARTBEAT_JITTER_MAX_SEC: "30",
    });
    // Create an agent whose deterministic hash jitter is > 0s (retry UUID until jitterSec >= 5).
    let agentId = await seedAgent(companyId, "Jittered Agent", { cronExpression: "* * * * *", catchUpGraceSec: 3600 });
    while (computeAgentHeartbeatJitterSec(agentId, 30) < 5) {
      agentId = await seedAgent(companyId, "Jittered Agent", { cronExpression: "* * * * *", catchUpGraceSec: 3600 });
    }
    // Keep only the chosen agent in this company.
    await db.execute(sql`delete from agents where company_id = ${companyId} and id <> ${agentId}`);
    const jitterMs = computeAgentHeartbeatJitterMs(agentId, 30);

    // Baseline at 08:59:00Z → next cron tick is 09:00:00Z; server restarts at 09:00:40Z.
    await db
      .update(agents)
      .set({ lastHeartbeatAt: new Date("2026-10-18T08:59:00.000Z") })
      .where(eq(agents.id, agentId));
    const processStartMs = Date.parse("2026-10-18T09:00:40.000Z");

    // Immediately at server boot + 1s (before processStartMs + jitterMs): MUST NOT fire yet.
    const tooEarly = await svc.tickTimers(new Date(processStartMs + 1_000), { processStartMs });
    expect(tooEarly.enqueued).toBe(0);

    // At processStartMs + jitterMs: fires on the first eligible post-restart tick.
    const onOffset = await svc.tickTimers(new Date(processStartMs + jitterMs), { processStartMs });
    expect(onOffset.enqueued).toBe(1);
  }, 60_000);

  it("GEM-3792: catchUpBeyondGrace fires exactly 1 late timer run at lateMs=2h while default agent skips", async () => {
    const companyId = await seedCompany();
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "0",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_WAKES_PER_HOUR: "0",
      PAPERCLIP_HEARTBEAT_JITTER_MAX_SEC: "0",
    });
    const ceoId = await seedAgent(companyId, "CEO Coordinator", {
      cronExpression: "20 11,21 * * *",
      catchUpGraceSec: 3600,
      catchUpBeyondGrace: true,
    });
    const plainId = await seedAgent(companyId, "Plain Twice Daily", {
      cronExpression: "20 11,21 * * *",
      catchUpGraceSec: 3600,
    });

    // Previous slot ran 2026-12-08 21:20 local; next slot is 2026-12-09 11:20 local.
    // Server starts at 13:16 and ticks at 13:20 -> lateMs=2h (> 1h grace), silence=16h (< 24h).
    const baseline = new Date(2026, 11, 8, 21, 20, 0);
    await db
      .update(agents)
      .set({ lastHeartbeatAt: baseline })
      .where(sql`${agents.id} in (${ceoId}, ${plainId})`);
    const processStartMs = new Date(2026, 11, 9, 13, 16, 0).getTime();
    const now = new Date(2026, 11, 9, 13, 20, 0);

    const first = await svc.tickTimers(now, { processStartMs });
    expect(first.enqueued).toBe(1);
    expect(first.staleSkipped).toBe(1);

    const timerRuns = await db
      .select({
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.invocationSource, "timer")));
    expect(timerRuns).toHaveLength(1);
    expect(timerRuns[0]?.agentId).toBe(ceoId);
    expect((timerRuns[0]?.contextSnapshot as Record<string, unknown>)?.late).toBe(true);
    expect((timerRuns[0]?.contextSnapshot as Record<string, unknown>)?.reason).toBe(
      "cron_elapsed_late:20 11,21 * * *",
    );

    const updatedAgents = await db
      .select({ id: agents.id, lastHeartbeatAt: agents.lastHeartbeatAt })
      .from(agents)
      .where(sql`${agents.id} in (${ceoId}, ${plainId})`);
    for (const row of updatedAgents) {
      expect(row.lastHeartbeatAt?.getTime()).toBe(now.getTime());
    }

    // Second tick 1 minute later must NOT stack another run (BufferOne).
    const second = await svc.tickTimers(new Date(now.getTime() + 60_000), { processStartMs });
    expect(second.enqueued).toBe(0);

    const runsAfterSecond = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.invocationSource, "timer")));
    expect(runsAfterSecond).toHaveLength(1);
  }, 60_000);

  it("GEM-3792: catchUpBeyondGrace collapses multiple missed slots into 1 run (BufferOne)", async () => {
    const companyId = await seedCompany();
    setFleetEnv({
      PAPERCLIP_FLEET_MAX_RUNNING: "0",
      PAPERCLIP_FLEET_STARTS_PER_10MIN: "0",
      PAPERCLIP_FLEET_TIMER_WAKES_PER_HOUR: "0",
      PAPERCLIP_HEARTBEAT_JITTER_MAX_SEC: "0",
    });
    const ceoId = await seedAgent(companyId, "CEO Multi Missed", {
      cronExpression: "20 11,21 * * *",
      catchUpGraceSec: 3600,
      catchUpBeyondGrace: true,
    });

    // Missed 3 slots: 08/12 11:20, 08/12 21:20, 09/12 11:20.
    const baseline = new Date(2026, 11, 7, 21, 20, 0);
    await db.update(agents).set({ lastHeartbeatAt: baseline }).where(eq(agents.id, ceoId));
    const processStartMs = new Date(2026, 11, 9, 13, 16, 0).getTime();
    const now = new Date(2026, 11, 9, 13, 20, 0);

    const first = await svc.tickTimers(now, { processStartMs });
    expect(first.enqueued).toBe(1);
    const second = await svc.tickTimers(new Date(now.getTime() + 60_000), { processStartMs });
    expect(second.enqueued).toBe(0);

    const timerRuns = await db
      .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.invocationSource, "timer")));
    expect(timerRuns).toHaveLength(1);
    expect(timerRuns[0]?.agentId).toBe(ceoId);
  }, 60_000);
});
