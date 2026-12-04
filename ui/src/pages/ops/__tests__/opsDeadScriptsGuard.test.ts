import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const OPS_DIR = path.resolve(__dirname, "..");
const OPS_ROUTES_PATH = path.resolve(OPS_DIR, "../../../../server/src/channels/ops-routes.ts");
const TARGET_FILES = [
  "tabs/EmailPushTab.tsx",
  "tabs/PipelineTab.tsx",
  "CommandConsolePage.tsx",
];

const DEAD_REF_RE =
  /daily_pipeline_orchestrator\.py|process_email_queue\.py|\bdaily_push\b|weekly_content_queue\.py|\bweekly_plan\b|\bweekly_queue\b|\bschedule_profile\b(?!_jennie)/;

describe("Paperclip ops UI dead script refs & SCRIPTS_CONFIG parity guard (GEM-3343, GEM-3391)", () => {
  for (const rel of TARGET_FILES) {
    it(`${rel} contains no retired script refs`, () => {
      const fullPath = path.join(OPS_DIR, rel);
      const text = fs.readFileSync(fullPath, "utf8");
      const match = text.match(DEAD_REF_RE);
      expect(match, `${rel} still contains dead ref: ${match?.[0]}`).toBeNull();
    });
  }

  it("matches every active script key in PipelineTab.tsx & ContentPipelinePage.tsx against ops-routes.ts SCRIPTS_CONFIG", () => {
    const opsRoutesSrc = fs.readFileSync(OPS_ROUTES_PATH, "utf8");
    const cfgMatch = opsRoutesSrc.match(/export\s+const\s+SCRIPTS_CONFIG[^=]*=\s*\{([\s\S]*?)\n\};/);
    expect(cfgMatch).not.toBeNull();
    const cfgKeys = new Set(
      [...cfgMatch![1].matchAll(/^\s*['"]([^'"]+)['"]\s*:/gm)].map((m) => m[1]),
    );
    expect(cfgKeys.size).toBeGreaterThan(0);

    const pipelineTabSrc = fs.readFileSync(path.join(OPS_DIR, "tabs/PipelineTab.tsx"), "utf8");
    const scriptsBlock = pipelineTabSrc.match(/const\s+SCRIPTS\s*=\s*\[([\s\S]*?)\];/);
    expect(scriptsBlock).not.toBeNull();
    for (const line of scriptsBlock![1].split(/\r?\n/)) {
      const m = line.match(/key:\s*["']([^"']+)["']/);
      if (!m) continue;
      if (line.includes('status: "disabled"')) continue;
      expect(cfgKeys.has(m[1]), `PipelineTab.tsx SCRIPTS active key '${m[1]}' missing in SCRIPTS_CONFIG`).toBe(true);
    }

    const stagesBlock = pipelineTabSrc.match(/const\s+STAGES\s*=\s*\[([\s\S]*?)\];/);
    expect(stagesBlock).not.toBeNull();
    for (const m of stagesBlock![1].matchAll(/script:\s*["']([^"']+)["']/g)) {
      expect(cfgKeys.has(m[1]), `PipelineTab.tsx STAGES script '${m[1]}' missing in SCRIPTS_CONFIG`).toBe(true);
    }

    const contentPipelineSrc = fs.readFileSync(path.join(OPS_DIR, "ContentPipelinePage.tsx"), "utf8");
    for (const m of contentPipelineSrc.matchAll(/execScript\(\s*["']([^"']+)["']\s*\)/g)) {
      expect(cfgKeys.has(m[1]), `ContentPipelinePage.tsx execScript('${m[1]}') missing in SCRIPTS_CONFIG`).toBe(true);
    }
  });
});
