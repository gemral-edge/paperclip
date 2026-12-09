import { describe, expect, it } from "vitest";
import {
  ALERT_COOLDOWN_MS,
  CLAUDE_AUTH_ALERT_COOLDOWN_MS,
  DUE_NO_ENQUEUE_ALERT_MS,
  RESTART_QUIET_MS,
  createClaudeAuthAlerts,
  createSchedulerHealthAlerts,
  isClaudeAuthFailure,
} from "../services/scheduler-health-alert.ts";

function setup(processStartMs = 0) {
  let t = processStartMs;
  const sent: string[] = [];
  const alerts = createSchedulerHealthAlerts({
    processStartMs,
    now: () => t,
    send: async (text) => {
      sent.push(text);
    },
  });
  return { alerts, sent, advance: (ms: number) => (t += ms) };
}

describe("scheduler health alerts (GEM-1443)", () => {
  it("2 timeouts in 30 min → no alert; 3rd → alert", () => {
    const { alerts, sent, advance } = setup();
    expect(alerts.recordTickTimeout()).toBe(false);
    advance(60_000);
    expect(alerts.recordTickTimeout()).toBe(false);
    advance(60_000);
    expect(alerts.recordTickTimeout()).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("timeouts spread over > 30 min do not alert", () => {
    const { alerts, sent, advance } = setup();
    alerts.recordTickTimeout();
    advance(20 * 60_000);
    alerts.recordTickTimeout();
    advance(20 * 60_000);
    alerts.recordTickTimeout();
    expect(sent).toHaveLength(0);
  });

  it("a long outage sends one message per cooldown", () => {
    const { alerts, sent, advance } = setup();
    for (let i = 0; i < 20; i++) {
      alerts.recordTickTimeout();
      advance(60_000);
    }
    expect(sent).toHaveLength(1);
    advance(ALERT_COOLDOWN_MS);
    alerts.recordTickTimeout();
    alerts.recordTickTimeout();
    alerts.recordTickTimeout();
    expect(sent).toHaveLength(2);
  });

  it("stale skip right after restart is expected → no alert", () => {
    const { alerts, sent, advance } = setup(1_000_000);
    advance(30_000);
    expect(alerts.recordStaleSkip(3)).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("stale skip long after start → alert", () => {
    const { alerts, sent, advance } = setup(1_000_000);
    advance(RESTART_QUIET_MS + 1);
    expect(alerts.recordStaleSkip(2)).toBe(true);
    expect(alerts.recordStaleSkip(0)).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("GEM-3119: agents due for 2h with 0 timer runs → one alert; any enqueue resets the clock", () => {
    const { alerts, sent, advance } = setup();
    const TICK = 30_000;
    // 1h59m of due-but-nothing-enqueued ticks → silent
    for (let i = 0; i < (DUE_NO_ENQUEUE_ALERT_MS - 60_000) / TICK; i++) {
      expect(alerts.recordTimerTick({ due: 5, enqueued: 0 })).toBe(false);
      advance(TICK);
    }
    // an enqueue resets → another 2h needed
    expect(alerts.recordTimerTick({ due: 5, enqueued: 1 })).toBe(false);
    advance(TICK);
    expect(alerts.recordTimerTick({ due: 4, enqueued: 0 })).toBe(false);
    advance(DUE_NO_ENQUEUE_ALERT_MS);
    expect(alerts.recordTimerTick({ due: 4, enqueued: 0 })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/không tạo lượt timer/);
  });

  it("GEM-3119: nothing due (fleet paused → paused agents are never due) never alerts", () => {
    const { alerts, sent, advance } = setup();
    for (let i = 0; i < 21 * 120; i++) {
      expect(alerts.recordTimerTick({ due: 0, enqueued: 0 })).toBe(false);
      advance(30_000);
    }
    expect(sent).toHaveLength(0);
  });

  it("GEM-3119: hourly fleet cap (≥1 enqueue/hour) never trips the due-quiet alert", () => {
    const { alerts, sent, advance } = setup();
    for (let i = 0; i < 6 * 120; i++) {
      alerts.recordTimerTick({ due: 13, enqueued: i % 120 === 0 ? 1 : 0 });
      advance(30_000);
    }
    expect(sent).toHaveLength(0);
  });

  it("send failure never throws into the scheduler", () => {
    const alerts = createSchedulerHealthAlerts({
      processStartMs: 0,
      now: () => RESTART_QUIET_MS * 2,
      send: async () => {
        throw new Error("boom");
      },
    });
    expect(() => alerts.recordStaleSkip(1)).not.toThrow();
  });
});

describe("Claude OAuth expiry alerts (GEM-3780)", () => {
  it("alerts immediately on first failure, suppresses duplicates in 60m cooldown, and lists other affected agents on next alert", () => {
    let t = 10_000;
    const sent: string[] = [];
    const alerts = createClaudeAuthAlerts({
      now: () => t,
      send: async (text) => {
        sent.push(text);
      },
    });

    expect(
      alerts.recordAuthFailure({
        agentId: "0d73f10b-de01-4392-920f-504eb5a2773d",
        agentName: "Gem Đối Tác Quỹ",
        runId: "02663a0a-8327-4a6b-a870-dc3e967ea90b",
        errorCode: "claude_auth_required",
        errorMessage: "Failed to authenticate: this login reached its time limit",
        agentStatus: "error",
      }),
    ).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("[Paperclip]");
    expect(sent[0]).toContain("Gem Đối Tác Quỹ (0d73f10b)");
    expect(sent[0]).toContain("run 02663a0a");
    expect(sent[0]).toContain("claude auth login");

    t += 5 * 60_000;
    expect(
      alerts.recordAuthFailure({
        agentId: "9b3a7c63-306c-4bc0-8619-58739dc76daf",
        agentName: "CEO",
        errorCode: "claude_auth_required",
        errorMessage: "Failed to authenticate: this login reached its time limit",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(1);

    t += CLAUDE_AUTH_ALERT_COOLDOWN_MS;
    expect(
      alerts.recordAuthFailure({
        agentId: "4a7824fb-cc02-4bf4-b0c2-9bc23f2e1ad6",
        agentName: "Gem Rà Nội Dung",
        errorCode: "claude_auth_required",
        errorMessage: "Failed to authenticate: this login reached its time limit",
      }),
    ).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("CEO");
  });

  it("recordRecovery() clears cooldown so a subsequent OAuth failure alerts immediately", () => {
    let t = 10_000;
    const sent: string[] = [];
    const alerts = createClaudeAuthAlerts({
      now: () => t,
      send: async (text) => {
        sent.push(text);
      },
    });

    expect(
      alerts.recordAuthFailure({
        agentId: "9b3a7c63-0000-0000-0000-000000000000",
        agentName: "CEO",
        errorCode: "claude_auth_required",
      }),
    ).toBe(true);
    alerts.recordRecovery();
    t += 1_000;
    expect(
      alerts.recordAuthFailure({
        agentId: "9b3a7c63-0000-0000-0000-000000000000",
        agentName: "CEO",
        errorCode: "claude_auth_required",
      }),
    ).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("rolls back cooldown when send() rejects so next failure retries instead of staying silent", async () => {
    let t = 10_000;
    const errors: unknown[] = [];
    let shouldFail = true;
    const sent: string[] = [];
    const alerts = createClaudeAuthAlerts({
      now: () => t,
      send: async (text) => {
        if (shouldFail) throw new Error("Telegram 502");
        sent.push(text);
      },
      onSendError: (err) => errors.push(err),
    });

    expect(
      alerts.recordAuthFailure({
        agentId: "9b3a7c63-0000-0000-0000-000000000000",
        agentName: "CEO",
        errorCode: "claude_auth_required",
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(errors).toHaveLength(1);

    shouldFail = false;
    t += 5_000;
    expect(
      alerts.recordAuthFailure({
        agentId: "0d73f10b-0000-0000-0000-000000000000",
        agentName: "Gem Đối Tác Quỹ",
        errorCode: "claude_auth_required",
      }),
    ).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("isClaudeAuthFailure classifies claude_auth_required and OAuth expiry while excluding weekly limit / non-claude", () => {
    expect(isClaudeAuthFailure({ adapterType: "claude_local", errorCode: "claude_auth_required" })).toBe(true);
    expect(
      isClaudeAuthFailure({
        adapterType: "claude_local",
        errorCode: "adapter_failed",
        errorMessage: "Failed to authenticate: this login reached its time limit",
      }),
    ).toBe(true);
    expect(isClaudeAuthFailure({ adapterType: "claude_local", errorCode: "claude_weekly_limit" })).toBe(false);
    expect(isClaudeAuthFailure({ adapterType: "claude_local", errorCode: "timeout" })).toBe(false);
    expect(isClaudeAuthFailure({ adapterType: "antigravity_local", errorCode: "adapter_failed", errorMessage: "unauthorized" })).toBe(false);
    expect(isClaudeAuthFailure({ adapterType: "claude_local", errorCode: "adapter_failed", errorMessage: "Process exited 1" })).toBe(false);
  });
});
