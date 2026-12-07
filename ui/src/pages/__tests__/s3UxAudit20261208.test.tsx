import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const PAGES_DIR = path.resolve(__dirname, "..");

function readPage(name: string) {
  return fs.readFileSync(path.join(PAGES_DIR, name), "utf8");
}

describe("Slot S3 Paperclip UI UX Audit Regression (2026-12-08)", () => {
  it("Activity sets region landmark, enforces >=44px mobile filter select & retry button, and prevents mobile select zoom", () => {
    const src = readPage("Activity.tsx");
    expect(src).toContain('role="region" aria-label="Activity"');
    expect(src).toContain("min-h-[44px] sm:min-h-0 sm:h-8 text-base sm:text-xs");
    expect(src).toMatch(/onClick=\{\(\) => refetch\(\)\}/);
    expect(src).toContain('className="min-h-[44px] sm:min-h-0" onClick={() => refetch()}');
  });

  it("Agents prevents mobile input auto-zoom, makes drag handle visible on touchscreens, adds aria-labels for compact actions, and enforces >=44px mobile targets", () => {
    const src = readPage("Agents.tsx");
    expect(src).toContain('aria-label="Search agents"');
    expect(src).toContain("min-h-[44px] sm:min-h-0 sm:h-8 text-base sm:text-xs");
    expect(src).toContain("min-h-[44px] sm:min-h-0 sm:h-7 text-base sm:text-xs");
    expect(src).toContain("opacity-100 sm:opacity-0 sm:group-hover:opacity-100");
    expect(src).toContain("aria-label={toggleLabel}");
    expect(src).toContain('aria-label="Run heartbeat"');
    expect(src).toContain("min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0");
  });
});
