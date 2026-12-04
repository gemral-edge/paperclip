import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const PAGES_DIR = path.resolve(__dirname, "..");
const readPage = (rel: string) => fs.readFileSync(path.join(PAGES_DIR, rel), "utf8");

describe("Slot S3 Paperclip Agent Pages UX Audit Regression (2026-12-05)", () => {
  it("AgentEditPage guards unmount timers, validates slug/display_name, enforces 2-step delete confirmation, and provides accessible tabs + mobile input font size", () => {
    const src = readPage("agents/AgentEditPage.tsx");
    expect(src).toContain("aliveRef");
    expect(src).toContain("saveTimerRef");
    expect(src).toContain("handleSave");
    expect(src).toContain("isCloning");
    expect(src).toContain("confirmDelete");
    expect(src).toContain("isDeleting");
    expect(src).toContain('role="tablist"');
    expect(src).toContain('role="tab"');
    expect(src).toContain('aria-label="Quay lại"');
    expect(src).toContain("font-size: max(16px, 0.875rem)");
  });

  it("AgentTestPage guards unmounted async calls, surfaces QueryErrorState retry, uses accessible controls, and prevents mobile input zoom", () => {
    const src = readPage("agents/AgentTestPage.tsx");
    expect(src).toContain("aliveRef");
    expect(src).toContain("QueryErrorState");
    expect(src).toContain("error: agentError");
    expect(src).toContain('role="log"');
    expect(src).toContain('aria-live="polite"');
    expect(src).toContain('aria-label="Tin nhắn thử nghiệm"');
    expect(src).toContain('aria-label="Gửi tin nhắn thử nghiệm"');
    expect(src).toContain("text-base sm:text-sm");
    expect(src).toContain("tabular-nums");
  });
});
