import { describe, expect, it } from "vitest";
import {
  classifyCronCatchUp,
  hasCatchUpBeyondGrace,
  shouldDeferForTickBudget,
  shouldKeepCronBaselineOnResume,
  shouldSkipTimerForBlockedOnly,
} from "../services/cron-catch-up.ts";

const H = 3_600_000;
const GRACE = H;

describe("classifyCronCatchUp (GEM-1443)", () => {
  it("fires on time when within grace", () => {
    expect(classifyCronCatchUp({ nextMs: 0, nowMs: 30_000, graceMs: GRACE, processStartMs: 0 })).toBe("fire");
  });

  it("long restart: slot before process start, overdue beyond grace → still skipped", () => {
    // slot 07:00, server down until 12:00, first tick 12:00:30
    const next = 7 * H;
    const processStart = 12 * H;
    expect(
      classifyCronCatchUp({ nextMs: next, nowMs: processStart + 30_000, graceMs: GRACE, processStartMs: processStart }),
    ).toBe("skip_stale");
  });

  it("ticks blocked 70 minutes while server up → slot still fires (late when beyond grace)", () => {
    const processStart = 2 * H;
    // last good tick 10:43, slot 11:00, ticks fail until 11:53 → 53 min late, within grace
    expect(
      classifyCronCatchUp({ nextMs: 11 * H, nowMs: 11 * H + 53 * 60_000, graceMs: GRACE, processStartMs: processStart }),
    ).toBe("fire");
    // slot 10:50, ticks fail until 12:00 (70 min outage, late 70 min > grace) → fire_late, not dropped
    expect(
      classifyCronCatchUp({ nextMs: 10 * H + 50 * 60_000, nowMs: 12 * H, graceMs: GRACE, processStartMs: processStart }),
    ).toBe("fire_late");
  });

  it("fire deferred by fleet cap / tick budget past grace while server up → fire_late", () => {
    expect(
      classifyCronCatchUp({ nextMs: 9 * H, nowMs: 10.5 * H, graceMs: GRACE, processStartMs: 1 * H }),
    ).toBe("fire_late");
  });

  it("grace 0 disables the guard", () => {
    expect(classifyCronCatchUp({ nextMs: 0, nowMs: 10 * H, graceMs: 0, processStartMs: 5 * H })).toBe("fire");
  });
});

describe("shouldDeferForTickBudget (GEM-1443)", () => {
  it("never defers the first enqueue, even when the budget is already spent", () => {
    expect(shouldDeferForTickBudget({ enqueuedInThisTick: 0, loopStartedAtMs: 0, nowMs: 60_000 })).toBe(false);
  });

  it("defers once the budget is spent", () => {
    expect(shouldDeferForTickBudget({ enqueuedInThisTick: 3, loopStartedAtMs: 0, nowMs: 6_000, budgetMs: 6_000 })).toBe(true);
  });

  it("keeps enqueuing within the budget", () => {
    expect(shouldDeferForTickBudget({ enqueuedInThisTick: 2, loopStartedAtMs: 0, nowMs: 4_100, budgetMs: 6_000 })).toBe(false);
  });
});

describe("shouldSkipTimerForBlockedOnly (cron agents not silenced by blocked issues)", () => {
  it("cron agent with only blocked issues still fires", () => {
    expect(shouldSkipTimerForBlockedOnly({ hasCron: true, hasActionable: false, hasBlocked: true })).toBe(false);
  });
  it("interval agent with only blocked issues is skipped (GEM-316 kept)", () => {
    expect(shouldSkipTimerForBlockedOnly({ hasCron: false, hasActionable: false, hasBlocked: true })).toBe(true);
  });
  it("interval agent with actionable work fires", () => {
    expect(shouldSkipTimerForBlockedOnly({ hasCron: false, hasActionable: true, hasBlocked: true })).toBe(false);
  });
  it("no issues at all fires", () => {
    expect(shouldSkipTimerForBlockedOnly({ hasCron: false, hasActionable: false, hasBlocked: false })).toBe(false);
  });
});

describe("catchUpBeyondGrace (GEM-3792)", () => {
  it("fires late beyond grace when catchUpBeyondGrace=true even if silence < 24h; otherwise skips stale", () => {
    const processStart = 18 * H;
    const next = 16 * H; // slot 2h before now (beyond 1h grace, before processStart)
    const now = 18 * H;
    const baseline = now - 16 * H; // < 24h (e.g. 2x/day CEO cron)
    expect(
      classifyCronCatchUp({
        nextMs: next,
        nowMs: now,
        graceMs: GRACE,
        processStartMs: processStart,
        baselineMs: baseline,
        catchUpBeyondGrace: true,
      }),
    ).toBe("fire_late");
    expect(
      classifyCronCatchUp({
        nextMs: next,
        nowMs: now,
        graceMs: GRACE,
        processStartMs: processStart,
        baselineMs: baseline,
        catchUpBeyondGrace: false,
      }),
    ).toBe("skip_stale");
    expect(
      classifyCronCatchUp({
        nextMs: next,
        nowMs: now,
        graceMs: GRACE,
        processStartMs: processStart,
        baselineMs: baseline,
      }),
    ).toBe("skip_stale");
  });

  it("still fires normally (not marked late) when within grace", () => {
    const processStart = 18 * H;
    const next = 17 * H + 40 * 60_000; // 20m late <= 1h grace
    expect(
      classifyCronCatchUp({
        nextMs: next,
        nowMs: 18 * H,
        graceMs: GRACE,
        processStartMs: processStart,
        baselineMs: 2 * H,
        catchUpBeyondGrace: true,
      }),
    ).toBe("fire");
  });

  it("hasCatchUpBeyondGrace only accepts literal boolean true", () => {
    expect(hasCatchUpBeyondGrace({ heartbeat: { catchUpBeyondGrace: true } })).toBe(true);
    expect(hasCatchUpBeyondGrace({ heartbeat: { catchUpBeyondGrace: "true" } })).toBe(false);
    expect(hasCatchUpBeyondGrace({ heartbeat: { catchUpBeyondGrace: 1 } })).toBe(false);
    expect(hasCatchUpBeyondGrace({ heartbeat: { catchUpBeyondGrace: false } })).toBe(false);
    expect(hasCatchUpBeyondGrace({})).toBe(false);
    expect(hasCatchUpBeyondGrace(null)).toBe(false);
  });

  it("shouldKeepCronBaselineOnResume preserves baseline across short pauses when catchUpBeyondGrace=true", () => {
    const now = 1_000 * H;
    expect(
      shouldKeepCronBaselineOnResume({
        hasCron: true,
        lastHeartbeatAtMs: now - 16 * H,
        nowMs: now,
        catchUpBeyondGrace: true,
      }),
    ).toBe(true);
    expect(
      shouldKeepCronBaselineOnResume({
        hasCron: true,
        lastHeartbeatAtMs: now - 16 * H,
        nowMs: now,
        catchUpBeyondGrace: false,
      }),
    ).toBe(false);
    expect(
      shouldKeepCronBaselineOnResume({
        hasCron: false,
        lastHeartbeatAtMs: now - 16 * H,
        nowMs: now,
        catchUpBeyondGrace: true,
      }),
    ).toBe(false);
  });
});
