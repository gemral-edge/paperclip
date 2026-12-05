import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  QUOTA_RETRY_MAX_ATTEMPTS,
  countPriorRetryFailures,
  isRetryableErrorCode,
  quotaRetryTarget,
} from "../services/quota-retry.ts";
import { scheduleTicketRetry } from "../services/ticket-quota-retry.ts";
import { scheduledIssueWakeupService } from "../services/scheduled-issue-wakeups.ts";

const QUOTA = "antigravity_quota_exhausted";

describe("GEM-3466 retry target + budget (pure)", () => {
  it("ticket runs retry on the ticket, heartbeat-thread / ticketless runs keep the agent slot", () => {
    expect(quotaRetryTarget({ issueId: "i1", heartbeatThread: false })).toBe("issue");
    expect(quotaRetryTarget({ issueId: "i1", heartbeatThread: true })).toBe("agent");
    expect(quotaRetryTarget({ issueId: null, heartbeatThread: false })).toBe("agent");
  });

  it("counts only the leading streak of same-family failures", () => {
    const q = { status: "failed", errorCode: QUOTA };
    expect(countPriorRetryFailures([], QUOTA)).toBe(0);
    expect(countPriorRetryFailures([q, q], QUOTA)).toBe(2);
    expect(countPriorRetryFailures([q, { status: "succeeded", errorCode: null }, q], QUOTA)).toBe(1);
    expect(countPriorRetryFailures([{ status: "failed", errorCode: "claude_weekly_limit" }, q], QUOTA)).toBe(2);
    // transient family is a separate budget
    expect(countPriorRetryFailures([q], "antigravity_transient_disconnect")).toBe(0);
    expect(countPriorRetryFailures([{ status: "failed", errorCode: "adapter_failed" }, q], QUOTA)).toBe(0);
  });

  it("only quota / transient codes are retryable", () => {
    expect(isRetryableErrorCode(QUOTA)).toBe(true);
    expect(isRetryableErrorCode("antigravity_invalid_request")).toBe(true);
    expect(isRetryableErrorCode("adapter_failed")).toBe(false);
    expect(isRetryableErrorCode(null)).toBe(false);
  });

  it("heartbeat.ts never writes a ticket id into the shared agent slot (regression guard)", () => {
    const src = readFileSync(new URL("../services/heartbeat.ts", import.meta.url), "utf8");
    const body = src.split("async function syncQuotaRetryAfterRun")[1]?.split("async function computeTimerWakeBudget")[0] ?? "";
    expect(body).toContain("scheduleTicketRetry(db");
    // The old one-slot bug: the agent-slot plan carried the ticket id, so the next ticket overwrote it.
    expect(body).not.toMatch(/issueId:\s*context\.heartbeatThread\s*===\s*true\s*\?\s*null\s*:\s*input\.issueId/);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping embedded Postgres ticket-quota-retry tests: ${embeddedPostgresSupport.reason ?? "unsupported"}`);
}

describeEmbeddedPostgres("GEM-3466 scheduleTicketRetry (embedded Postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let counter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ticket-quota-retry-");
    db = createDb(tempDb.connectionString);
  }, 240_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Gem Ky Su",
      role: "engineer",
      status: "idle",
      adapterType: "antigravity_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedIssue(companyId: string, agentId: string, status: "todo" | "in_progress" = "in_progress") {
    const id = randomUUID();
    counter += 1;
    await db.insert(issues).values({
      id,
      companyId,
      title: `ticket ${counter}`,
      status,
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: counter,
      identifier: `Q-${counter}`,
    });
    return id;
  }

  async function seedFailedRun(companyId: string, agentId: string, issueId: string, createdAt: Date, errorCode = QUOTA) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      errorCode,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      createdAt,
      startedAt: createdAt,
      finishedAt: createdAt,
    });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id));
    return run!;
  }

  it("two tickets of one agent failing back-to-back are BOTH scheduled (05/12 overwrite case)", async () => {
    const { companyId, agentId } = await seedAgent();
    const now = new Date("2026-12-05T02:00:00.000Z");
    const ticketA = await seedIssue(companyId, agentId);
    const ticketB = await seedIssue(companyId, agentId, "todo");
    const runA = await seedFailedRun(companyId, agentId, ticketA, new Date("2026-12-05T01:00:00.000Z"));
    const runB = await seedFailedRun(companyId, agentId, ticketB, new Date("2026-12-05T01:10:00.000Z"));

    const a = await scheduleTicketRetry(db, { run: runA, agentId, issueId: ticketA, errorCode: QUOTA, contextAttempts: 0, now, random: () => 0 });
    const b = await scheduleTicketRetry(db, { run: runB, agentId, issueId: ticketB, errorCode: QUOTA, contextAttempts: 0, now, random: () => 0 });
    expect(a).toMatchObject({ parked: true, plan: { attempt: 1, issueId: ticketA } });
    expect(b).toMatchObject({ parked: true, plan: { attempt: 1, issueId: ticketB } });

    const rows = await db.select().from(issues);
    for (const row of rows) {
      expect(row.status).toBe("backlog");
      expect(row.scheduledWakeAt?.toISOString()).toBe("2026-12-05T02:30:00.000Z");
    }
  });

  it("uses the provider reset time when the adapter reports one", async () => {
    const { companyId, agentId } = await seedAgent();
    const ticket = await seedIssue(companyId, agentId);
    const run = await seedFailedRun(companyId, agentId, ticket, new Date("2026-12-05T01:00:00.000Z"));
    const res = await scheduleTicketRetry(db, {
      run, agentId, issueId: ticket, errorCode: QUOTA, contextAttempts: 0,
      errorMeta: { resetsAt: "2026-12-05T05:00:00.000Z" },
      now: new Date("2026-12-05T01:01:00.000Z"), random: () => 0,
    });
    expect(res.plan?.retryAt).toBe("2026-12-05T05:02:00.000Z");
  });

  it("stops after the retry budget: the ticket stays open and visible", async () => {
    const { companyId, agentId } = await seedAgent();
    const ticket = await seedIssue(companyId, agentId);
    for (let i = 0; i < QUOTA_RETRY_MAX_ATTEMPTS; i += 1) {
      await seedFailedRun(companyId, agentId, ticket, new Date(Date.UTC(2026, 11, 5, i, 0)));
    }
    const run = await seedFailedRun(companyId, agentId, ticket, new Date(Date.UTC(2026, 11, 5, 9, 0)));
    const res = await scheduleTicketRetry(db, { run, agentId, issueId: ticket, errorCode: QUOTA, contextAttempts: 0 });
    expect(res).toEqual({ plan: null, parked: false });
    const [row] = await db.select().from(issues).where(eq(issues.id, ticket));
    expect(row?.status).toBe("in_progress");
    expect(row?.scheduledWakeAt).toBeNull();
  });

  it("does not park a ticket that is closed, reassigned or held by a promoted run", async () => {
    const { companyId, agentId } = await seedAgent();
    const done = await seedIssue(companyId, agentId);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, done));
    const held = await seedIssue(companyId, agentId);
    const run = await seedFailedRun(companyId, agentId, held, new Date("2026-12-05T01:00:00.000Z"));
    await db.update(issues).set({ executionRunId: run.id }).where(eq(issues.id, held));

    const r1 = await scheduleTicketRetry(db, { run, agentId, issueId: done, errorCode: QUOTA, contextAttempts: 0 });
    const r2 = await scheduleTicketRetry(db, { run, agentId, issueId: held, errorCode: QUOTA, contextAttempts: 0 });
    expect(r1.parked).toBe(false);
    expect(r2.parked).toBe(false);
    const statuses = (await db.select().from(issues)).map((r) => r.status).sort();
    expect(statuses).toEqual(["done", "in_progress"]);
  });

  it("the parked ticket is woken by the scheduled-issue scheduler at retry time", async () => {
    const { companyId, agentId } = await seedAgent();
    const ticket = await seedIssue(companyId, agentId);
    const run = await seedFailedRun(companyId, agentId, ticket, new Date("2026-12-05T01:00:00.000Z"));
    const res = await scheduleTicketRetry(db, {
      run, agentId, issueId: ticket, errorCode: QUOTA, contextAttempts: 0,
      now: new Date("2026-12-05T01:01:00.000Z"), random: () => 0,
    });
    const woken: string[] = [];
    const svc = scheduledIssueWakeupService(db, {
      heartbeat: { wakeup: async (id) => { woken.push(id); return null; } },
    });
    expect((await svc.tickScheduledIssueWakeups(new Date("2026-12-05T01:20:00.000Z"))).due).toBe(0);
    const fired = await svc.tickScheduledIssueWakeups(new Date(Date.parse(res.plan!.retryAt) + 1000));
    expect(fired).toEqual({ due: 1, woken: 1 });
    expect(woken).toEqual([agentId]);
    const [row] = await db.select().from(issues).where(eq(issues.id, ticket));
    expect(row?.status).toBe("todo");
  });
});
