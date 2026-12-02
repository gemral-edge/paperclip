import { describe, expect, it } from "vitest";
import { shouldRetryOrphanedRun } from "../services/heartbeat.js";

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
});
