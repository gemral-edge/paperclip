import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Regression guard for the 2026-12-02 Supabase egress lockout (HTTP 402): the shared pooler carried
// ~85% of egress, driven by pollers re-reading whole heartbeat_runs rows (~35-44KB each).
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const between = (src: string, start: string, end: string) => {
  const from = src.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  return src.slice(from, src.indexOf(end, from));
};

describe("heartbeat run egress", () => {
  const heartbeat = read("../services/heartbeat.ts");
  const agentRoutes = read("../routes/agents.ts");

  it("summary projection carries no large column", () => {
    const summary = between(heartbeat, "const heartbeatRunSummaryColumns = {", "} as const;");
    expect(summary).not.toMatch(/stdoutExcerpt|resultJson|usageJson|contextSnapshot/);
  });

  it("full list trims stdout and result_json in SQL", () => {
    const list = between(heartbeat, "const heartbeatRunListColumns = {", "} as const;");
    expect(list).toMatch(/stdoutExcerpt: sql/);
    expect(list).toMatch(/resultJson: runResultSummarySql/);
  });

  it.each(["events", "log", "workspace-operations"])("polled /%s route never loads the full run", (path) => {
    const route = between(agentRoutes, `router.get("/heartbeat-runs/:runId/${path}"`, "\n  });");
    expect(route).toContain("heartbeat.getRunAccess(runId)");
    expect(route).not.toContain("heartbeat.getRun(");
  });

  it("readLog does not re-read the run", () => {
    const readLog = between(heartbeat, "    readLog: async (", "\n    },");
    expect(readLog).not.toMatch(/getRun\(/);
  });

  it("unfiltered activity feed is bounded", () => {
    expect(read("../services/activity.ts")).toMatch(/isFiltered \? undefined : DEFAULT_FEED_LIMIT/);
  });

  it("dashboard stops polling logs of finished runs", () => {
    const hook = read("../../../ui/src/components/transcript/useLiveRunTranscripts.ts");
    expect(hook).toMatch(/>= FINISHED_RUN_FINAL_READS\) return/);
  });
});

// 2026-12-02 follow-up: the ~40 older heavy reads found by audit_heavy_db_read.py.
describe("heavy read debt stays paid", () => {
  const heartbeat = read("../services/heartbeat.ts");

  it("core projection nulls the three log blobs", () => {
    const core = between(heartbeat, "const heartbeatRunCoreColumns = {", "};");
    expect(core).toMatch(/stdoutExcerpt: sql/);
    expect(core).toMatch(/stderrExcerpt: sql/);
    expect(core).toMatch(/resultJson: sql/);
  });

  it("only getRun loads the full row", () => {
    expect(heartbeat.match(/\.select\(\)\s*\.from\(heartbeatRuns\)/g) ?? []).toHaveLength(1);
    expect(heartbeat.match(/:\s*heartbeatRuns(?![.\w])/g) ?? []).toHaveLength(0);
  });

  it("issue pages ask for the live run only", () => {
    expect(read("../routes/issues.ts")).not.toContain("heartbeat.getRun(");
    const active = between(read("../routes/agents.ts"), 'router.get("/issues/:issueId/active-run"', "\n  });");
    expect(active).toContain("heartbeat.getLiveRun(");
  });
});

// GEM-3450: IssueDetail polls GET /issues/:id/runs every 5s (runsForIssue).
describe("issue runs poll stays light", () => {
  const activity = read("../services/activity.ts");
  const runsForIssue = between(activity, "    runsForIssue: (", "\n    issuesForRun:");
  const keyList = (name: string) =>
    [...between(activity, `const ${name} = [`, "] as const;").matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  it("ships only the cost-summary keys of usage_json/result_json", () => {
    expect(runsForIssue).toMatch(/usageJson: runUsageSummarySql/);
    expect(runsForIssue).toMatch(/resultJson: runResultSummarySql/);
    expect(runsForIssue).not.toMatch(/heartbeatRuns\.(usageJson|resultJson)\b/);
  });

  it("projection keeps every key the IssueDetail cost summary reads", () => {
    const issueDetail = read("../../../ui/src/pages/IssueDetail.tsx");
    const costBlock = between(issueDetail, "const issueCostSummary = useMemo(", "}, [linkedRuns]);");
    const usageRead = [...costBlock.matchAll(/usageNumber\(\s*usage,([^)]*)\)/g)].flatMap((m) =>
      [...m[1].matchAll(/"([^"]+)"/g)].map((k) => k[1]),
    );
    const utils = read("../../../ui/src/lib/utils.ts");
    const costLoop = between(utils, "function readRunCostUsd(", "\n}").match(/for \(const key of \[([^\]]*)\]/);
    const costKeys = [...(costLoop?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(usageRead.length).toBeGreaterThanOrEqual(7);
    expect(costKeys.length).toBeGreaterThanOrEqual(3);
    const usageKeys = keyList("RUN_USAGE_SUMMARY_KEYS");
    const resultKeys = keyList("RUN_RESULT_SUMMARY_KEYS");
    for (const key of [...usageRead, ...costKeys, "billingType"]) expect(usageKeys).toContain(key);
    for (const key of [...costKeys, "billingType"]) expect(resultKeys).toContain(key);
  });

  it("finds runs through indexed branches, not an OR over every company run", () => {
    expect(runsForIssue).not.toMatch(/\bor\(/);
    expect(runsForIssue).toMatch(/hr\.context_snapshot ->> 'issueId' = /);
    expect(runsForIssue).toMatch(/\bunion\b/);
    const migration = read("../../../packages/db/src/migrations/0053_heartbeat_runs_context_issue_idx.sql");
    expect(migration).toMatch(/\("company_id", \(\("context_snapshot" ->> 'issueId'\)\)\)/);
    expect(read("../../../packages/db/src/migrations/meta/_journal.json")).toContain(
      '"0053_heartbeat_runs_context_issue_idx"',
    );
  });

  it("timetable (30s poll) ships only what summarizeResultJson reads", () => {
    const timetable = read("../services/timetable.ts");
    const fetchRuns = between(timetable, "async function fetchHeartbeatRuns(", "\n}\n");
    expect(fetchRuns).toMatch(/resultJson: timetableResultSummarySql/);
    expect(fetchRuns).not.toMatch(/heartbeatRuns\.resultJson\b/);
    const summarize = between(timetable, "function summarizeResultJson(", "\n}\n");
    const projection = between(timetable, "const timetableResultSummarySql = sql`", "`.mapWith");
    for (const key of summarize.matchAll(/"(\w+)" in result/g)) expect(projection).toContain(`'${key[1]}'`);
  });
});
