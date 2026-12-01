/**
 * GEM-3119 selftest: a 21h silence (30/11 16:48 → 01/12 13:36 local) must give every
 * daily cron agent EXACTLY ONE catch-up run — in both shapes the silence can take:
 *   A. fleet pause → resume (server up the whole time; resume used to reset baselines)
 *   B. server down → restart (slots before process start, beyond catchUpGraceSec 6h)
 * Short pauses must keep the old "no instant fire on resume" behaviour.
 *
 * The simulator mirrors tickTimers' cron branch (nextCronTick from lastHeartbeatAt →
 * classifyCronCatchUp → fire sets baseline=now / skip_stale resyncs baseline=now).
 * Fleet cap / jitter only delay a fire, they never add one, so they are not modelled.
 * Times are built with local-time Date constructors because cron is local-TZ.
 */
import { describe, expect, it } from "vitest";
import { nextCronTick, parseCron } from "../services/cron.ts";
import {
  classifyCronCatchUp,
  hasValidCronSchedule,
  shouldKeepCronBaselineOnResume,
  CRON_PERIOD_LOSS_CATCHUP_MS,
} from "../services/cron-catch-up.ts";

const MIN = 60_000;
const H = 60 * MIN;
const GRACE_6H = 6 * H;

// The 13 daily agents of the incident (cron as configured in Paperclip, local TZ).
const INCIDENT_CRONS: Record<string, string> = {
  "gem-nguoi-dung": "0 1 * * *",
  "edge-substack": "35 0 * * *",
  "moon-keeper-operator": "15 1 * * *",
  "gem-ra-dieu-hanh": "40 2 * * *",
  "app-growth-officer": "25 4 * * *",
  "kiem-dinh-ux": "50 5 * * *",
  "gem-doanh-thu": "20 6 * * *",
  "mcp-directory-officer": "45 7 * * *",
  "yinyang-comment-responder": "25 8 * * *",
  "gem-canh-lich-chay": "0 10 * * *",
  "kiem-dinh-van-hanh": "10 10 * * *",
  "jennie-comment-responder": "0 12 * * *",
  "feed-2-source-scout": "15 2,13 * * *",
};

type SimAgent = { cron: ReturnType<typeof parseCron>; baselineMs: number; paused: boolean; runs: number[] };

/** Each agent ran its last slot of 30/11 (≤ 16:48) — the incident's state before the pause. */
function seedAgents(): Record<string, SimAgent> {
  const out: Record<string, SimAgent> = {};
  for (const [slug, expr] of Object.entries(INCIDENT_CRONS)) {
    const cron = parseCron(expr);
    let last = new Date(2026, 10, 29, 23, 59).getTime();
    const pauseAt = new Date(2026, 10, 30, 16, 48).getTime();
    for (;;) {
      const next = nextCronTick(cron, new Date(last))!.getTime();
      if (next > pauseAt) break;
      last = next;
    }
    out[slug] = { cron, baselineMs: last, paused: false, runs: [] };
  }
  return out;
}

function tick(agents: Record<string, SimAgent>, nowMs: number, processStartMs: number, useBaselineRule: boolean) {
  for (const a of Object.values(agents)) {
    if (a.paused) continue;
    const next = nextCronTick(a.cron, new Date(a.baselineMs))!.getTime();
    if (nowMs < next) continue;
    const d = classifyCronCatchUp({
      nextMs: next,
      nowMs,
      graceMs: GRACE_6H,
      processStartMs,
      baselineMs: useBaselineRule ? a.baselineMs : undefined,
    });
    if (d !== "skip_stale") a.runs.push(nowMs);
    a.baselineMs = nowMs; // fire: claim at enqueue · skip_stale: resync
  }
}

function resume(a: SimAgent, nowMs: number, newRule: boolean) {
  a.paused = false;
  const keep = newRule && shouldKeepCronBaselineOnResume({ hasCron: true, lastHeartbeatAtMs: a.baselineMs, nowMs });
  if (!keep) a.baselineMs = nowMs;
}

const PAUSE = new Date(2026, 10, 30, 16, 48).getTime();
const RESUME = new Date(2026, 11, 1, 13, 36).getTime();
/** first regular slot after RESUME for each agent — runs before it are catch-ups */
const catchUpsBeforeNextRegular = (a: SimAgent) => {
  const nextRegular = nextCronTick(a.cron, new Date(RESUME))!.getTime();
  return a.runs.filter((t) => t >= RESUME && t < nextRegular).length;
};

function runScenario(kind: "fleet_pause" | "server_down", newRule: boolean) {
  const agents = seedAgents();
  const processStart = kind === "server_down" ? RESUME : PAUSE - 24 * H;
  if (kind === "fleet_pause") for (const a of Object.values(agents)) a.paused = true;
  // During the silence: fleet pause → ticks run but agents are paused; server down → no ticks.
  if (kind === "fleet_pause") {
    for (let t = PAUSE; t < RESUME; t += 5 * MIN) tick(agents, t, processStart, newRule);
    for (const a of Object.values(agents)) resume(a, RESUME, newRule);
  }
  for (let t = RESUME; t <= RESUME + 30 * H; t += 30_000) tick(agents, t, processStart, newRule);
  return agents;
}

describe("GEM-3119 selftest — 21h silence, each daily agent caught up exactly once", () => {
  for (const kind of ["fleet_pause", "server_down"] as const) {
    it(`${kind}: new rule → every one of the 13 daily agents gets exactly 1 catch-up run`, () => {
      const agents = runScenario(kind, true);
      const counts = Object.fromEntries(Object.entries(agents).map(([k, a]) => [k, catchUpsBeforeNextRegular(a)]));
      expect(Object.keys(counts)).toHaveLength(13);
      for (const [slug, n] of Object.entries(counts)) expect({ slug, n }).toEqual({ slug, n: 1 });
      // and the regular schedule continues afterwards (no double fire, no lost next slot)
      for (const a of Object.values(agents)) {
        const nextRegular = nextCronTick(a.cron, new Date(RESUME))!.getTime();
        expect(a.runs.filter((t) => t >= nextRegular && t < nextRegular + 30_000)).toHaveLength(1);
      }
    });
  }

  it("old behaviour reproduces the incident: fleet resume → 0 catch-ups for all 13", () => {
    const agents = runScenario("fleet_pause", false);
    for (const a of Object.values(agents)) expect(catchUpsBeforeNextRegular(a)).toBe(0);
  });

  it("old behaviour after a 21h server outage drops the slots beyond 6h grace", () => {
    const agents = runScenario("server_down", false);
    const lost = Object.values(agents).filter((a) => catchUpsBeforeNextRegular(a) === 0);
    expect(lost.length).toBeGreaterThan(0);
  });

  it("short pause (2h across a slot) keeps the old no-instant-fire behaviour", () => {
    const cron = parseCron("0 9,19 * * *");
    const a: SimAgent = { cron, baselineMs: new Date(2026, 11, 1, 9, 0).getTime(), paused: true, runs: [] };
    const resumeAt = new Date(2026, 11, 1, 20, 0).getTime(); // missed 19:00, last run 11h ago
    resume(a, resumeAt, true);
    tick({ a }, resumeAt + 30_000, resumeAt - 48 * H, true);
    expect(a.runs).toHaveLength(0);
    expect(a.baselineMs).toBe(resumeAt);
  });
});

describe("GEM-3119 helpers", () => {
  it("classifyCronCatchUp: slot before restart beyond grace fires late only when the period is lost", () => {
    const processStart = 100 * H;
    const base = { nextMs: 90 * H, nowMs: 100 * H + MIN, graceMs: GRACE_6H, processStartMs: processStart };
    expect(classifyCronCatchUp({ ...base, baselineMs: base.nowMs - CRON_PERIOD_LOSS_CATCHUP_MS })).toBe("fire_late");
    expect(classifyCronCatchUp({ ...base, baselineMs: base.nowMs - 12 * H })).toBe("skip_stale");
    expect(classifyCronCatchUp(base)).toBe("skip_stale"); // legacy callers unchanged
  });

  it("shouldKeepCronBaselineOnResume", () => {
    const now = 1_000 * H;
    expect(shouldKeepCronBaselineOnResume({ hasCron: true, lastHeartbeatAtMs: now - 25 * H, nowMs: now })).toBe(true);
    expect(shouldKeepCronBaselineOnResume({ hasCron: true, lastHeartbeatAtMs: now - 23 * H, nowMs: now })).toBe(false);
    expect(shouldKeepCronBaselineOnResume({ hasCron: false, lastHeartbeatAtMs: now - 72 * H, nowMs: now })).toBe(false);
    expect(shouldKeepCronBaselineOnResume({ hasCron: true, lastHeartbeatAtMs: null, nowMs: now })).toBe(false);
  });

  it("hasValidCronSchedule mirrors parseHeartbeatPolicy (cronExpression | cron, must validate)", () => {
    expect(hasValidCronSchedule({ heartbeat: { cronExpression: "0 12 * * *" } })).toBe(true);
    expect(hasValidCronSchedule({ heartbeat: { cron: "15 2,13 * * *" } })).toBe(true);
    expect(hasValidCronSchedule({ heartbeat: { cronExpression: "not a cron" } })).toBe(false);
    expect(hasValidCronSchedule({ heartbeat: { intervalSec: 3600 } })).toBe(false);
    expect(hasValidCronSchedule(null)).toBe(false);
  });
});
