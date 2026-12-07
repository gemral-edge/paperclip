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

    const uiSrcRoot = path.resolve(OPS_DIR, "../..");
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name !== "__tests__" && ent.name !== "node_modules") walk(p, out);
        } else if (/\.(ts|tsx|js|jsx)$/.test(ent.name) && !/\.(test|spec)\./.test(ent.name)) {
          out.push(p);
        }
      }
      return out;
    };

    const getExecuteRe = /(?:window\.open\s*\(|new\s+EventSource\s*\(|\bhref\s*=\s*)[^\n;]*?\/api\/ops\/content-pipeline\/execute\//;
    const staticKeyRe = /\/api\/ops\/content-pipeline\/execute\/([A-Za-z0-9_-]+)/g;
    for (const filePath of walk(uiSrcRoot)) {
      const rel = path.relative(uiSrcRoot, filePath).replace(/\\/g, "/");
      const src = fs.readFileSync(filePath, "utf8");
      expect(src, `${rel} must not call POST-only /api/ops/content-pipeline/execute/ via GET (window.open/EventSource/href)`).not.toMatch(getExecuteRe);
      for (const m of src.matchAll(staticKeyRe)) {
        expect(cfgKeys.has(m[1]), `${rel} references unknown script key '${m[1]}' not in SCRIPTS_CONFIG`).toBe(true);
      }
    }
  });

  it("ui/src has zero non-comment hardcoded legacy port 3101 references (GEM-3627)", () => {
    const uiSrcRoot = path.resolve(OPS_DIR, "../..");
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name !== "__tests__" && ent.name !== "node_modules") walk(p, out);
        } else if (/\.(ts|tsx|js|jsx)$/.test(ent.name) && !/\.(test|spec)\./.test(ent.name)) {
          out.push(p);
        }
      }
      return out;
    };

    const hits: string[] = [];
    for (const filePath of walk(uiSrcRoot)) {
      const raw = fs.readFileSync(filePath, "utf8");
      const cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      if (
        /(?:127\.0\.0\.1|localhost):3101\b/.test(cleaned) ||
        /\b(?:port|PAPERCLIP_LISTEN_PORT|PORT)\s*(?:\|\||\?\?)\s*['"]?3101\b/i.test(cleaned)
      ) {
        hits.push(path.relative(uiSrcRoot, filePath).replace(/\\/g, "/"));
      }
    }
    expect(hits, `Legacy port 3101 found in ui/src: ${hits.join(", ")}`).toEqual([]);
  });
});
