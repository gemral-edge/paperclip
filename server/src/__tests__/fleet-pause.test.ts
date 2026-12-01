import { describe, expect, it } from "vitest";
import { FLEET_PAUSE_EXEMPT_AGENT_IDS, hasHeartbeatSchedule, isFleetPausable } from "../services/fleet-pause.js";

describe("fleet pause eligibility", () => {
  it("counts cron or interval schedules, skips disabled/unscheduled", () => {
    expect(hasHeartbeatSchedule({ heartbeat: { cronExpression: "0 9 * * *" } })).toBe(true);
    expect(hasHeartbeatSchedule({ heartbeat: { intervalSec: 3600 } })).toBe(true);
    expect(hasHeartbeatSchedule({ heartbeat: { enabled: false, intervalSec: 3600 } })).toBe(false);
    expect(hasHeartbeatSchedule({ heartbeat: {} })).toBe(false);
    expect(hasHeartbeatSchedule(null)).toBe(false);
  });

  it("never pauses already-paused, terminated or pending agents", () => {
    const scheduled = { heartbeat: { intervalSec: 600 } };
    expect(isFleetPausable({ id: "a1", status: "idle", runtimeConfig: scheduled })).toBe(true);
    expect(isFleetPausable({ id: "a1", status: "running", runtimeConfig: scheduled })).toBe(true);
    expect(isFleetPausable({ id: "a1", status: "paused", runtimeConfig: scheduled })).toBe(false);
    expect(isFleetPausable({ id: "a1", status: "terminated", runtimeConfig: scheduled })).toBe(false);
    expect(isFleetPausable({ id: "a1", status: "pending_approval", runtimeConfig: scheduled })).toBe(false);
  });

  it("never pauses exempt agents (Trợ Lý NTP)", () => {
    const scheduled = { heartbeat: { intervalSec: 600 } };
    const ntp = "5eb93c7d-05f7-46b3-a637-598d4c86d126";
    expect(FLEET_PAUSE_EXEMPT_AGENT_IDS.has(ntp)).toBe(true);
    expect(isFleetPausable({ id: ntp, status: "idle", runtimeConfig: scheduled })).toBe(false);
    expect(isFleetPausable({ id: "other", status: "idle", runtimeConfig: scheduled })).toBe(true);
  });
});
