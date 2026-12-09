import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

const PAGES_DIR = path.resolve(__dirname, "..");

function readPage(rel: string) {
  return fs.readFileSync(path.join(PAGES_DIR, rel), "utf8");
}

describe("Slot S3 Paperclip UI UX Audit Regression (2026-12-10)", () => {
  it("Costs adds 44px mobile controls, aria-pressed on date presets, tabular-nums token counts, and 44px retry/tabs", () => {
    const src = readPage("Costs.tsx");
    expect(src).toContain("aria-pressed={preset === key}");
    expect(src).toContain("min-h-[44px] sm:min-h-0 sm:h-9");
    expect(src).toContain("shrink-0 min-h-[44px] sm:min-h-0");
    expect(src).toContain("text-xs text-muted-foreground tabular-nums");
    expect(src).toContain("flex min-h-[44px] sm:min-h-0 w-full items-start justify-between");
  });

  it("AgentDetail fixes h1/h2 heading hierarchy, labels icon-only buttons, enforces 44px mobile targets, and wraps leading metadata safely", () => {
    const src = readPage("AgentDetail.tsx");
    expect(src).toContain('<h1 className="text-2xl font-bold truncate">{agent.name}</h1>');
    expect(src).toContain('aria-label="Change agent icon"');
    expect(src).toContain('aria-label="Assign Task"');
    expect(src).toContain('aria-label="More agent actions"');
    expect(src).toContain("min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0");
    expect(src).toContain("flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-3 w-auto sm:w-[240px]");
  });
});
