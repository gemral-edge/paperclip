import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const PAGES_DIR = path.resolve(__dirname, "..");

function readPage(rel: string) {
  return fs.readFileSync(path.join(PAGES_DIR, rel), "utf8");
}

describe("Slot S3 Paperclip UI UX Audit Regression (2026-12-09)", () => {
  it("Goals.tsx renders h1 heading and enforces >=44px mobile touch targets on Retry and New Goal buttons", () => {
    const src = readPage("Goals.tsx");
    expect(src).toContain('<h1 className="text-xl font-semibold tracking-tight">Goals</h1>');
    expect(src).toContain('className="min-h-[44px] sm:min-h-0"');
    expect(src).toContain('aria-hidden="true"');
  });

  it("Routines.tsx adds aria-label on title textarea, guards tr keyboard Enter/Space target, and adds >=44px mobile targets", () => {
    const src = readPage("Routines.tsx");
    expect(src).toContain('aria-label="Routine title"');
    expect(src).toContain("if (e.target === e.currentTarget && (e.key === \"Enter\" || e.key === \" \"))");
    expect(src).toContain('min-h-[44px] min-w-[44px] sm:min-h-8 sm:min-w-8');
    expect(src).toContain('className="min-h-[44px] sm:min-h-0"');
  });
});
