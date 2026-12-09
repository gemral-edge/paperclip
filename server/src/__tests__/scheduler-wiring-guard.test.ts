import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// GEM-1443: the helpers are unit-tested, but a refactor of tickTimers / startServer could
// silently stop calling them (old behaviour: cron slots missed during a tick outage were
// dropped as stale, nobody was told). These checks fail if the wiring disappears.
const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("scheduler wiring guard (GEM-1443)", () => {
  it("tickTimers decides overdue cron slots with classifyCronCatchUp, not a bare grace check", () => {
    const hb = src("services/heartbeat.ts");
    expect(hb).toMatch(/classifyCronCatchUp\(\{/);
    expect(hb).toMatch(/processStartMs:\s*SCHEDULER_PROCESS_STARTED_AT_MS/);
    expect(hb).toMatch(/decision === "skip_stale"/);
    expect(hb).not.toMatch(/if \(graceMs > 0 && lateMs > graceMs\)/);
  });

  it("tickTimers returns durationMs + phases and stale-skip count for the alert", () => {
    const hb = src("services/heartbeat.ts");
    expect(hb).toMatch(/staleSkipped:\s*staleResyncIds\.length/);
    expect(hb).toMatch(/durationMs,\s*\r?\n\s*phases,/);
  });

  it("startServer feeds tick timeouts and stale skips into the scheduler health alert", () => {
    const idx = src("index.ts");
    expect(idx).toMatch(/createSchedulerHealthAlerts\(/);
    expect(idx).toMatch(/schedulerAlerts\.recordStaleSkip\(/);
    expect(idx).toMatch(/schedulerAlerts\.recordTickTimeout\(\)/);
    expect(idx).toMatch(/"heartbeat timer tick slow"/);
  });

  it("GEM-3119: catch-up of a lost period + resume baseline + due-quiet watchdog stay wired", () => {
    const hb = src("services/heartbeat.ts");
    expect(hb).toMatch(/baselineMs:\s*baseline\.getTime\(\)/);
    expect(hb).toMatch(/due:\s*fireable\.length/);
    // one agent's enqueue error must not abort the tick for every agent after it
    expect(hb).toMatch(/timer enqueue failed for agent; continuing tick/);
    const agentsSvc = src("services/agents.ts");
    expect(agentsSvc).toMatch(/shouldKeepCronBaselineOnResume\(\{/);
    expect(agentsSvc).toMatch(/\.\.\.\(keepBaseline \? \{\} : \{ lastHeartbeatAt: now \}\)/);
    const idx = src("index.ts");
    expect(idx).toMatch(/schedulerAlerts\.recordTimerTick\(\{ due: result\.due, enqueued: result\.enqueued \}\)/);
  });

  it("GEM-1500: tickTimers and startServer wire per-agent hash jitter (including first post-restart tick) and tick job stagger", () => {
    const hb = src("services/heartbeat.ts");
    expect(hb).toMatch(/computeJitteredDueAtMs\(\{/);
    expect(hb).toMatch(/heartbeatJitterMs:\s*computeAgentHeartbeatJitterMs\(/);
    const idx = src("index.ts");
    expect(idx).toMatch(/computeSchedulerInitialTickDelayMs\(/);
    expect(idx).toMatch(/SCHEDULER_TICK_JOB_STAGGER_MS/);
  });
  it("blocked-only skip never silences cron routines (CEO wake 11/11: Edge X/Threads muted 2 days)", () => {
    const hb = src("services/heartbeat.ts");
    expect(hb).toMatch(/shouldSkipTimerForBlockedOnly\(\{\s*hasCron:\s*Boolean\(pending\.policy\.cron\)/);
    expect(hb).not.toMatch(/if \(!flags\.hasActionable && flags\.hasBlocked\)/);
  });

  it("GEM-3792: catchUpBeyondGrace stays parsed in heartbeat.ts and wired into classifyCronCatchUp + agents.resume", () => {
    const hb = src("services/heartbeat.ts");
    expect(hb).toMatch(/catchUpBeyondGrace:\s*asBoolean\(heartbeat\.catchUpBeyondGrace,\s*false\)/);
    expect(hb).toMatch(/catchUpBeyondGrace:\s*policy\.catchUpBeyondGrace/);
    const agentsSvc = src("services/agents.ts");
    expect(agentsSvc).toMatch(/catchUpBeyondGrace:\s*hasCatchUpBeyondGrace\(existing\.runtimeConfig\)/);
  });

  it("GEM-3780: Claude OAuth expiry detection + immediate Telegram alert stay wired in adapter, heartbeat, and channel router", () => {
    const parse = src("../../packages/adapters/claude-local/src/server/parse.ts");
    expect(parse).toMatch(/failed\\s\+to\\s\+authenticate/);
    expect(parse).toMatch(/login\\s\+reached\\s\+its\\s\+time\\s\+limit/);
    const idx = src("../../packages/adapters/claude-local/src/server/index.ts");
    expect(idx).toMatch(/detectClaudeLoginRequired/);
    const exec = src("../../packages/adapters/claude-local/src/server/execute.ts");
    expect(exec).toMatch(/parsed\.is_error === true/);
    expect(exec).toMatch(/failed && loginMeta\.requiresLogin/);
    const alert = src("services/scheduler-health-alert.ts");
    expect(alert).toMatch(/createClaudeAuthAlerts/);
    expect(alert).toMatch(/isClaudeAuthFailure/);
    expect(alert).toMatch(/getDefaultClaudeAuthAlerts/);
    const hb = src("services/heartbeat.ts");
    expect(hb).toMatch(/isClaudeAuthFailure\(/);
    expect(hb).toMatch(/claudeAuthAlerts\.recordAuthFailure\(/);
    expect(hb).toMatch(/claudeAuthAlerts\.recordRecovery\(/);
    const router = src("channels/router.ts");
    expect(router).toMatch(/detectClaudeLoginRequired\(/);
    expect(router).toMatch(/getDefaultClaudeAuthAlerts\(\)\.recordAuthFailure\(/);
  });
});
