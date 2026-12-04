import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const OPS_DIR = path.resolve(__dirname, "..");
const TARGET_FILES = [
  "tabs/EmailPushTab.tsx",
  "tabs/PipelineTab.tsx",
  "CommandConsolePage.tsx",
];

const DEAD_REF_RE = /daily_pipeline_orchestrator\.py|process_email_queue\.py|\bdaily_push\b/;

describe("Paperclip ops UI dead script refs guard (GEM-3343)", () => {
  for (const rel of TARGET_FILES) {
    it(`${rel} contains no retired daily_pipeline_orchestrator.py / process_email_queue.py / daily_push refs`, () => {
      const fullPath = path.join(OPS_DIR, rel);
      const text = fs.readFileSync(fullPath, "utf8");
      const match = text.match(DEAD_REF_RE);
      expect(match, `${rel} still contains dead ref: ${match?.[0]}`).toBeNull();
    });
  }
});
