import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PAGES_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const readPage = (rel: string) => readFileSync(join(PAGES_DIR, rel), "utf8");

describe("Slot S3 Paperclip UI SSOT UX Audit Regression (2026-12-06)", () => {
  it("Approvals invalidates detail + sidebar badges on approve/reject, marks accessible region, uses tabular-nums badge, and provides 44px mobile dismiss target", () => {
    const src = readPage("Approvals.tsx");
    expect(src).toContain("queryKeys.approvals.detail(id)");
    expect(src).toContain("queryKeys.sidebarBadges(selectedCompanyId!)");
    expect(src).toContain('role="region"');
    expect(src).toContain("tabular-nums");
    expect(src).toContain("min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0");
    expect(src).toContain('aria-hidden="true"');
  });

  it("CompanySettings uses >=16px mobile input font-size to avoid iOS auto-zoom, semantic contrast for Copied status, and aria-live status announcement", () => {
    const src = readPage("CompanySettings.tsx");
    expect(src).toContain("text-base sm:text-sm");
    expect(src).toContain('role="status"');
    expect(src).toContain('aria-live="polite"');
    expect(src).toContain("text-emerald-600 dark:text-emerald-400");
    expect(src).toContain('aria-hidden="true"');
  });
});
