import { describe, expect, it } from "vitest";
import {
  MAX_SERVER_RESTART_PROCESS_LOSS_RETRIES,
  shouldRequeueUrgentInProgressIssue,
  shouldRetryOrphanedRun,
} from "../services/heartbeat.js";

describe("shouldRetryOrphanedRun (GEM-3226)", () => {
  it("retries pre-spawn process_lost run when processPid is null", () => {
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: null,
        processLossRetryCount: 0,
        errorCode: null,
      }),
    ).toBe(true);
  });

  it("retries run with recorded processPid when retryCount is 0", () => {
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: 12345,
        processLossRetryCount: 0,
        errorCode: null,
      }),
    ).toBe(true);
  });

  it("does not retry when retryCount >= 1", () => {
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: null,
        processLossRetryCount: 1,
        errorCode: null,
      }),
    ).toBe(false);
  });

  it("does not retry non-local adapters or previously detached runs", () => {
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: false,
        processPid: null,
        processLossRetryCount: 0,
        errorCode: null,
      }),
    ).toBe(false);
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: 12345,
        processLossRetryCount: 0,
        errorCode: "process_detached",
      }),
    ).toBe(false);
  });

  it("GEM-3298: exempts server-restart process_lost from self-death cap, up to crash-loop ceiling", () => {
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: 12345,
        processLossRetryCount: 1,
        errorCode: null,
        killedByServerRestart: true,
        serverRestartRetryCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: 12345,
        processLossRetryCount: 0,
        errorCode: null,
        killedByServerRestart: true,
        serverRestartRetryCount: MAX_SERVER_RESTART_PROCESS_LOSS_RETRIES - 1,
      }),
    ).toBe(true);
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: 12345,
        processLossRetryCount: 0,
        errorCode: null,
        killedByServerRestart: true,
        serverRestartRetryCount: MAX_SERVER_RESTART_PROCESS_LOSS_RETRIES,
      }),
    ).toBe(false);
    expect(
      shouldRetryOrphanedRun({
        tracksLocalChild: true,
        processPid: 12345,
        processLossRetryCount: 0,
        errorCode: "process_detached",
        killedByServerRestart: true,
        serverRestartRetryCount: 0,
      }),
    ).toBe(false);
  });
});

describe("shouldRequeueUrgentInProgressIssue (GEM-3298)", () => {
  const baseInput = {
    issue: {
      status: "in_progress",
      priority: "critical",
      assigneeAgentId: "agent-1",
      hiddenAt: null,
      scheduledWakeAt: null,
      originId: null,
    },
    agentInvokable: true,
    wakeOnDemand: true,
    hasActiveRun: false,
    hasPendingWakeup: false,
    hasPendingQuotaRetry: false,
    latestRun: {
      status: "failed",
      errorCode: "process_lost",
      processLossRetryCount: 1,
      contextSnapshot: { processLostCause: "server_restart", serverRestartRetryCount: 1 },
    },
  };

  it("requeues critical/high in_progress issues with 0 queued runs after process_lost or no prior run", () => {
    expect(shouldRequeueUrgentInProgressIssue(baseInput)).toBe(true);
    expect(
      shouldRequeueUrgentInProgressIssue({
        ...baseInput,
        issue: { ...baseInput.issue, priority: "high" },
        latestRun: null,
      }),
    ).toBe(true);
  });

  it("does not requeue issues that exhausted self-death retries, succeeded, detached, or are non-urgent", () => {
    expect(
      shouldRequeueUrgentInProgressIssue({
        ...baseInput,
        latestRun: {
          status: "failed",
          errorCode: "process_lost",
          processLossRetryCount: 1,
          contextSnapshot: { processLostCause: "self_died" },
        },
      }),
    ).toBe(false);
    expect(
      shouldRequeueUrgentInProgressIssue({
        ...baseInput,
        issue: { ...baseInput.issue, priority: "high" },
        latestRun: { status: "succeeded", errorCode: null },
      }),
    ).toBe(false);
    expect(
      shouldRequeueUrgentInProgressIssue({
        ...baseInput,
        latestRun: {
          status: "failed",
          errorCode: "process_lost",
          contextSnapshot: { processDetachedAt: "2026-12-03T12:00:00Z" },
        },
      }),
    ).toBe(false);
    expect(
      shouldRequeueUrgentInProgressIssue({
        ...baseInput,
        issue: { ...baseInput.issue, priority: "medium" },
      }),
    ).toBe(false);
    expect(shouldRequeueUrgentInProgressIssue({ ...baseInput, hasActiveRun: true })).toBe(false);
    expect(shouldRequeueUrgentInProgressIssue({ ...baseInput, agentInvokable: false })).toBe(false);
  });
});
