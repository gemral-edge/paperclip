import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { runningProcesses } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat recovery tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function spawnAliveProcess() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
}

describeEmbeddedPostgres("heartbeat orphaned process recovery", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const childProcesses = new Set<ChildProcess>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-recovery-");
    db = createDb(tempDb.connectionString);
  }, 240_000);

  afterEach(async () => {
    runningProcesses.clear();
    for (const child of childProcesses) {
      child.kill("SIGKILL");
    }
    childProcesses.clear();
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    for (const child of childProcesses) {
      child.kill("SIGKILL");
    }
    childProcesses.clear();
    runningProcesses.clear();
    await tempDb?.cleanup();
  });

  async function seedRunFixture(input?: {
    adapterType?: string;
    agentStatus?: string;
    issuePriority?: string;
    runStatus?: "running" | "queued" | "failed" | "succeeded";
    processPid?: number | null;
    processLossRetryCount?: number;
    includeIssue?: boolean;
    runErrorCode?: string | null;
    runError?: string | null;
    contextExtra?: Record<string, unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: input?.agentStatus ?? "paused",
      adapterType: input?.adapterType ?? "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: input?.includeIssue === false ? {} : { issueId },
      status: "claimed",
      runId,
      claimedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: input?.runStatus ?? "running",
      wakeupRequestId,
      contextSnapshot: {
        ...(input?.includeIssue === false ? {} : { issueId }),
        ...(input?.contextExtra ?? {}),
      },
      processPid: input?.processPid ?? null,
      processLossRetryCount: input?.processLossRetryCount ?? 0,
      errorCode: input?.runErrorCode ?? null,
      error: input?.runError ?? null,
      startedAt: now,
      updatedAt: new Date("2026-03-19T00:00:00.000Z"),
    });

    if (input?.includeIssue !== false) {
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Recover local adapter after lost process",
        status: "in_progress",
        priority: input?.issuePriority ?? "medium",
        assigneeAgentId: agentId,
        checkoutRunId: runId,
        executionRunId: runId,
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      });
    }

    return { companyId, agentId, runId, wakeupRequestId, issueId };
  }

  it("keeps a local run active when the recorded pid is still alive", async () => {
    const child = spawnAliveProcess();
    childProcesses.add(child);
    expect(child.pid).toBeTypeOf("number");

    const { runId, wakeupRequestId } = await seedRunFixture({
      processPid: child.pid ?? null,
      includeIssue: false,
    });
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(0);

    const run = await heartbeat.getRun(runId);
    expect(run?.status).toBe("running");
    expect(run?.errorCode).toBe("process_detached");
    expect(run?.error).toContain(String(child.pid));

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("claimed");
  });

  it("queues exactly one retry when the recorded local pid is dead", async () => {
    const { agentId, runId, issueId } = await seedRunFixture({
      processPid: 999_999_999,
    });
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);

    const failedRun = runs.find((row) => row.id === runId);
    const retryRun = runs.find((row) => row.id !== runId);
    expect(failedRun?.status).toBe("failed");
    expect(failedRun?.errorCode).toBe("process_lost");
    expect(retryRun?.status).toBe("queued");
    expect(retryRun?.retryOfRunId).toBe(runId);
    expect(retryRun?.processLossRetryCount).toBe(1);

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBe(retryRun?.id ?? null);
    expect(issue?.checkoutRunId).toBe(runId);
  });

  // 2026-09-29: antigravity_local thiếu khỏi SESSIONED_LOCAL_ADAPTERS → lượt agy mất tiến trình
  // khi server restart KHÔNG được retry (7 agent content lỡ slot sáng 29/09).
  it("queues one retry for antigravity_local when the recorded pid is dead", async () => {
    const { agentId, runId } = await seedRunFixture({
      adapterType: "antigravity_local",
      processPid: 999_999_999,
    });
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    const retryRun = runs.find((row) => row.id !== runId);
    expect(retryRun?.status).toBe("queued");
    expect(retryRun?.retryOfRunId).toBe(runId);
  });

  it("does not retry a run that was previously detached (may have finished external work)", async () => {
    const { agentId } = await seedRunFixture({
      adapterType: "antigravity_local",
      processPid: 999_999_999,
      runErrorCode: "process_detached",
      runError: "Lost in-memory process handle, but child pid 999999999 is still alive",
    });
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("failed");
  });

  it("does not retry after detach → activity clears warning → child exits (lifecycle)", async () => {
    const child = spawnAliveProcess();
    childProcesses.add(child);
    const { agentId, runId } = await seedRunFixture({
      adapterType: "antigravity_local",
      processPid: child.pid ?? null,
      includeIssue: false,
    });
    const heartbeat = heartbeatService(db);

    await heartbeat.reapOrphanedRuns();
    expect((await heartbeat.getRun(runId))?.errorCode).toBe("process_detached");

    await heartbeat.reportRunActivity(runId);
    expect((await heartbeat.getRun(runId))?.errorCode).toBeNull();

    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    childProcesses.delete(child);

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("failed");
  });

  it("does not retry when only the atomic processDetachedAt marker survives (event insert lost)", async () => {
    const { agentId } = await seedRunFixture({
      adapterType: "antigravity_local",
      processPid: 999_999_999,
      contextExtra: { processDetachedAt: "2026-09-29T02:14:00.000Z" },
    });
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
  });

  it("does not queue a second retry after the first process-loss retry was already used", async () => {
    const { agentId, runId, issueId } = await seedRunFixture({
      processPid: 999_999_999,
      processLossRetryCount: 1,
    });
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.reapOrphanedRuns();
    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("failed");

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBeNull();
    // GEM-317 (4412f06ff): run kết thúc thì release xoá luôn checkoutRunId.
    expect(issue?.checkoutRunId).toBeNull();
  });

  it("reaps a run when the runningProcesses Map entry is stale and the recorded pid is dead", async () => {
    // Repro: child crashes externally (kill -9 / OOM / Windows TaskKill) — `child.on('close')`
    // never fires for stdio drain reasons, leaving an orphan entry in `runningProcesses`.
    // The reaper used to skip such runs forever because Map.has(runId) short-circuited
    // before the OS-level pid check. With OS truth winning, the run must be reaped.
    const { runId, agentId, issueId } = await seedRunFixture({
      processPid: 999_999_999,
    });

    const exitedChild = spawn(process.execPath, ["-e", "process.exit(0)"]);
    childProcesses.add(exitedChild);
    await new Promise<void>((resolve) => exitedChild.once("exit", () => resolve()));
    runningProcesses.set(runId, { child: exitedChild, graceSec: 5 });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.reapOrphanedRuns();

    expect(result.reaped).toBe(1);
    expect(result.runIds).toEqual([runId]);
    expect(runningProcesses.has(runId)).toBe(false);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    const failedRun = runs.find((row) => row.id === runId);
    expect(failedRun?.status).toBe("failed");
    expect(failedRun?.errorCode).toBe("process_lost");

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    // Lock either released (executionRunId null) or pointed at a queued retry — never the dead run.
    expect(issue?.executionRunId).not.toBe(runId);
  });

  it("clears the detached warning when the run reports activity again", async () => {
    const { runId } = await seedRunFixture({
      includeIssue: false,
      runErrorCode: "process_detached",
      runError: "Lost in-memory process handle, but child pid 123 is still alive",
    });
    const heartbeat = heartbeatService(db);

    const updated = await heartbeat.reportRunActivity(runId);
    expect(updated?.errorCode).toBeNull();
    expect(updated?.error).toBeNull();

    const run = await heartbeat.getRun(runId);
    expect(run?.errorCode).toBeNull();
    expect(run?.error).toBeNull();
  });

  it("GEM-3298: 2 consecutive server restarts still leave 1 queued run without consuming self-death cap", async () => {
    const { agentId, runId: run1Id, issueId } = await seedRunFixture({
      issuePriority: "critical",
      processPid: 999_999_999,
      processLossRetryCount: 0,
    });
    const heartbeat = heartbeatService(db);

    const reap1 = await heartbeat.reapOrphanedRuns({ serverRestart: true });
    expect(reap1.reaped).toBe(1);

    let runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    const run1 = runs.find((r) => r.id === run1Id);
    const run2 = runs.find((r) => r.id !== run1Id);
    expect(run1?.status).toBe("failed");
    expect(run1?.error).toContain("retrying once");
    expect((run1?.contextSnapshot as Record<string, unknown>)?.processLostCause).toBe("server_restart");
    expect(run2?.status).toBe("queued");
    expect(run2?.processLossRetryCount).toBe(0);
    expect((run2?.contextSnapshot as Record<string, unknown>)?.serverRestartRetryCount).toBe(1);

    await db
      .update(heartbeatRuns)
      .set({ status: "running", processPid: 999_999_998, startedAt: new Date() })
      .where(eq(heartbeatRuns.id, run2!.id));

    const reap2 = await heartbeat.reapOrphanedRuns({ serverRestart: true });
    expect(reap2.reaped).toBe(1);

    runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(3);
    const queuedRuns = runs.filter((r) => r.status === "queued");
    expect(queuedRuns).toHaveLength(1);
    const run3 = queuedRuns[0]!;
    expect(run3.retryOfRunId).toBe(run2!.id);
    expect(run3.processLossRetryCount).toBe(0);
    expect((run3.contextSnapshot as Record<string, unknown>)?.serverRestartRetryCount).toBe(2);

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBe(run3.id);
  });

  it("GEM-3298: self-death 2 times stops retrying and stays stopped across subsequent startup recovery", async () => {
    const { agentId, runId: run1Id, issueId } = await seedRunFixture({
      agentStatus: "paused",
      issuePriority: "critical",
      processPid: 999_999_999,
      processLossRetryCount: 0,
    });
    const heartbeat = heartbeatService(db);

    const reap1 = await heartbeat.reapOrphanedRuns();
    expect(reap1.reaped).toBe(1);
    let runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    const run2 = runs.find((r) => r.id !== run1Id)!;
    expect(run2.status).toBe("queued");
    expect(run2.processLossRetryCount).toBe(1);

    await db
      .update(heartbeatRuns)
      .set({ status: "running", processPid: 999_999_998, startedAt: new Date() })
      .where(eq(heartbeatRuns.id, run2.id));

    const reap2 = await heartbeat.reapOrphanedRuns();
    expect(reap2.reaped).toBe(1);

    runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(2);
    expect(runs.filter((r) => r.status === "queued")).toHaveLength(0);
    const run2After = runs.find((r) => r.id === run2.id)!;
    expect(run2After.status).toBe("failed");
    expect((run2After.contextSnapshot as Record<string, unknown>)?.processLostCause).toBe("self_died");

    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBeNull();

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId));
    const urgent = await heartbeat.requeueOrphanedUrgentIssues();
    expect(urgent.requeued).toBe(0);
  });

  it("GEM-3298: requeueOrphanedUrgentIssues requeues only eligible critical/high in_progress issues with 0 queued runs", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const now = new Date("2026-12-03T14:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "T3298",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "GemBE",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const criticalLostId = randomUUID();
    const highNoRunId = randomUUID();
    const highSucceededId = randomUUID();
    const mediumLostId = randomUUID();

    await db.insert(issues).values([
      {
        id: criticalLostId,
        companyId,
        title: "Critical lost",
        status: "in_progress",
        priority: "critical",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: "T3298-1",
      },
      {
        id: highNoRunId,
        companyId,
        title: "High no run",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        issueNumber: 2,
        identifier: "T3298-2",
      },
      {
        id: highSucceededId,
        companyId,
        title: "High succeeded",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        issueNumber: 3,
        identifier: "T3298-3",
      },
      {
        id: mediumLostId,
        companyId,
        title: "Medium lost",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 4,
        identifier: "T3298-4",
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        invocationSource: "automation",
        status: "failed",
        errorCode: "process_lost",
        processLossRetryCount: 1,
        contextSnapshot: { issueId: criticalLostId },
        createdAt: now,
        updatedAt: now,
      },
      {
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        contextSnapshot: { issueId: highSucceededId },
        createdAt: now,
        updatedAt: now,
      },
      {
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "process_lost",
        contextSnapshot: { issueId: mediumLostId },
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const heartbeat = heartbeatService(db);
    const first = await heartbeat.requeueOrphanedUrgentIssues();
    expect(first.requeued).toBe(2);

    const queuedRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "queued"));
    expect(queuedRuns).toHaveLength(2);
    const queuedIssueIds = queuedRuns.map((r) => (r.contextSnapshot as Record<string, unknown>)?.issueId);
    expect(queuedIssueIds).toContain(criticalLostId);
    expect(queuedIssueIds).toContain(highNoRunId);
    expect(queuedIssueIds).not.toContain(highSucceededId);
    expect(queuedIssueIds).not.toContain(mediumLostId);

    const second = await heartbeat.requeueOrphanedUrgentIssues();
    expect(second.requeued).toBe(0);
  });
});
