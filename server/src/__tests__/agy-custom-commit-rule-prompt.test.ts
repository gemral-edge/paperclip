import { describe, expect, it } from "vitest";
import { renderPaperclipSkillPointer } from "@paperclipai/adapter-antigravity-local/server";

describe("antigravity-local commit guard prompt (GEM-3226 / C49)", () => {
  it("injects .tmp/*commit* prohibition and push_via_worktree.py rule", () => {
    const out = renderPaperclipSkillPointer(
      { PAPERCLIP_API_URL: "http://127.0.0.1:3100" },
      "agents/gem-engineer/AGENTS.md",
    );
    expect(out).toContain(".tmp/*commit*");
    expect(out).toContain("push_via_worktree.py");
    expect(out).toContain("git commit --only");
    expect(out).toContain("GIT_INDEX_FILE");
    expect(out).toContain("manage_task");
  });
});
