import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const PAGES_DIR = path.resolve(__dirname, "..");

function readPage(name: string) {
  return fs.readFileSync(path.join(PAGES_DIR, name), "utf8");
}

describe("Slot S3 Paperclip UI UX Audit Regression (2026-12-07)", () => {
  it("ApprovalDetail invalidates sidebarBadges, sets region/status/aria-expanded landmarks, and keeps >=44px mobile toggle target", () => {
    const src = readPage("ApprovalDetail.tsx");
    expect(src).toContain("queryKeys.sidebarBadges(approval.companyId)");
    expect(src).toContain('role="region" aria-label="Approval detail"');
    expect(src).toContain('role="status"');
    expect(src).toContain('aria-live="polite"');
    expect(src).toContain("aria-expanded={showRawPayload}");
    expect(src).toContain("min-h-[44px] sm:min-h-0");
    expect(src).toContain('aria-hidden="true"');
  });

  it("Companies makes rename/action triggers visible and >=44px on mobile touchscreens, prevents input zoom, and adds alert role on delete confirmation", () => {
    const src = readPage("Companies.tsx");
    expect(src).toContain("min-h-[44px] sm:min-h-0 sm:h-7 text-base sm:text-sm");
    expect(src).toContain("min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0");
    expect(src).toContain("opacity-100 sm:opacity-0 sm:group-hover:opacity-100");
    expect(src).toContain("text-green-600 dark:text-green-400");
    expect(src).toContain('role="alert"');
    expect(src).toContain("flex-col sm:flex-row sm:items-center");
  });
});
