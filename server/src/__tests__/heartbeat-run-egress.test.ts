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
