import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_MORNING_NOTE_BYTES,
  extractMorningNoteBlock,
  loadAgentMorningNote,
  resolveAgentSlugFromInstructions,
} from "@paperclipai/adapter-utils/server-utils";
import { execute as executeAgy } from "@paperclipai/adapter-antigravity-local/server";
import { execute as executeGemini } from "@paperclipai/adapter-gemini-local/server";
import { execute as executeClaude } from "@paperclipai/adapter-claude-local/server";

async function writeFakeCliCommand(dir: string, baseName: string, nodeScriptBody: string): Promise<string> {
  const jsPath = path.join(dir, `${baseName}.cjs`);
  await fs.writeFile(jsPath, nodeScriptBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    await fs.writeFile(cmdPath, `@echo off\r\nnode "%~dp0${baseName}.cjs" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(dir, baseName);
  await fs.writeFile(shPath, `#!/usr/bin/env node\n${nodeScriptBody}`, "utf8");
  await fs.chmod(shPath, 0o755);
  return shPath;
}

describe("morning-note SSOT helper (GEM-3303)", () => {
  it("resolves agent slug from instructionsFilePath and blocks path traversal", () => {
    expect(resolveAgentSlugFromInstructions("C:\\proj\\agents\\yinyang-blog\\AGENTS.md")).toBe("yinyang-blog");
    expect(resolveAgentSlugFromInstructions("/repo/agents/comment-responder/AGENTS.md")).toBe("comment-responder");
    expect(resolveAgentSlugFromInstructions("", "gem-be")).toBe("gem-be");
    expect(resolveAgentSlugFromInstructions("AGENTS.md", "..")).toBeNull();
    expect(resolveAgentSlugFromInstructions("/repo/../AGENTS.md", "bad/slug")).toBeNull();
  });

  it("extracts only the Sáng nay nhớ block up to blank line or next heading and caps at 4KB UTF-8", () => {
    const md = [
      "# Agent",
      "",
      "## ☀️ Sáng nay nhớ (rà đêm 26/11)",
      "- Việc 1: kiểm tra 402 trước khi viết bài mới.",
      "- Việc 2: đăng T121 trước.",
      "",
      "- 2026-10-19: Born từ khuôn cũ — KHÔNG ĐƯỢC CHÈN DÒNG NÀY.",
      "",
      "## 📌 Bài gần đây",
      "- Không liên quan.",
    ].join("\n");

    const extracted = extractMorningNoteBlock(md);
    expect(extracted).not.toBeNull();
    expect(extracted!.content).toContain("## ☀️ Sáng nay nhớ (rà đêm 26/11)");
    expect(extracted!.content).toContain("Việc 1: kiểm tra 402");
    expect(extracted!.content).toContain("Việc 2: đăng T121 trước.");
    expect(extracted!.content).not.toContain("Born từ khuôn cũ");
    expect(extracted!.content).not.toContain("Bài gần đây");
    expect(extracted!.truncated).toBe(false);

    // Bullet mention without ## heading must return null
    const bulletOnly = "# Agent\n\n- 2026-12-04: lỗi lặp sau Sáng nay nhớ trong log.\n";
    expect(extractMorningNoteBlock(bulletOnly)).toBeNull();

    // Empty heading only must return null
    const emptyHeading = "# Agent\n\n## ☀️ Sáng nay nhớ\n\n- 2026-10-19: Born\n";
    expect(extractMorningNoteBlock(emptyHeading)).toBeNull();

    // >4KB UTF-8 truncation preserves valid UTF-8 and stays <= 4096 bytes
    const longLine = "- Tiếng Việt có dấu đầy đủ ☀️ " + "áàảãạăắằẳẵặâấầẩẫậ ".repeat(260);
    const hugeMd = `## ☀️ Sáng nay nhớ\n${longLine}\n\n- Old lesson`;
    const capped = extractMorningNoteBlock(hugeMd, { relativePath: "memory/agents/x/MEMORY.md" });
    expect(capped).not.toBeNull();
    expect(capped!.truncated).toBe(true);
    expect(Buffer.byteLength(capped!.content, "utf8")).toBeLessThanOrEqual(MAX_MORNING_NOTE_BYTES);
    expect(capped!.content).toContain("đã cắt ở trần 4KB");
    expect(capped!.content).not.toContain("\uFFFD");
  });

  it("matches real crypto-pattern-scanner memory/agents/*/MEMORY.md corpus cleanly", async () => {
    const repoRoot = path.resolve(process.cwd(), "..", "..", "crypto-pattern-scanner");
    if (!existsSync(path.join(repoRoot, "memory", "agents"))) {
      return;
    }
    // GEM-3488: khối "Sáng nay nhớ" là dữ liệu SỐNG — agent tự xoá khi xong việc (yinyang-blog 05/12 22:06).
    // Danh sách slug gán cứng đỏ mỗi lần agent dọn khối, nên so 2 chiều với chính file trên đĩa:
    // file có khối → loader trả note; file không có → loader trả null.
    const memRoot = path.join(repoRoot, "memory", "agents");
    let withNote = 0;
    for (const slug of await fs.readdir(memRoot)) {
      const memPath = path.join(memRoot, slug, "MEMORY.md");
      if (!existsSync(memPath) || !existsSync(path.join(repoRoot, "agents", slug, "AGENTS.md"))) continue;
      const expected = extractMorningNoteBlock(await fs.readFile(memPath, "utf8"));
      const note = await loadAgentMorningNote({
        cwd: repoRoot,
        instructionsFilePath: path.join(repoRoot, "agents", slug, "AGENTS.md"),
      });
      expect(note === null, `morning note presence mismatch for ${slug}`).toBe(expected === null);
      if (!note) continue;
      withNote += 1;
      expect(Buffer.byteLength(note.content, "utf8")).toBeLessThanOrEqual(MAX_MORNING_NOTE_BYTES);
      expect(note.content).not.toContain("Born từ khuôn");
    }
    expect(withNote, "corpus should contain at least one agent morning note").toBeGreaterThan(0);
    for (const nonMorningSlug of ["content-fleet-reviewer", "ops-fleet-reviewer"]) {
      const note = await loadAgentMorningNote({
        cwd: repoRoot,
        instructionsFilePath: path.join(repoRoot, "agents", nonMorningSlug, "AGENTS.md"),
      });
      expect(note).toBeNull();
    }
  });
});

describe("adapter morning-note prompt injection (antigravity-local, gemini-local, claude-local)", () => {
  it("injects morning note at top of memory/prompt when present and leaves prompt unchanged when absent", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-morning-note-"));
    const workspace = path.join(root, "workspace");
    const binDir = path.join(root, "bin");
    const agentWithNoteDir = path.join(workspace, "agents", "yinyang-blog");
    const agentNoNoteDir = path.join(workspace, "agents", "plain-agent");
    const memWithNoteDir = path.join(workspace, "memory", "agents", "yinyang-blog");
    const memNoNoteDir = path.join(workspace, "memory", "agents", "plain-agent");

    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(agentWithNoteDir, { recursive: true });
    await fs.mkdir(agentNoNoteDir, { recursive: true });
    await fs.mkdir(memWithNoteDir, { recursive: true });
    await fs.mkdir(memNoNoteDir, { recursive: true });
    await fs.mkdir(path.join(workspace, "memory"), { recursive: true });
    await fs.writeFile(path.join(workspace, "memory", "today.md"), "# Today\n- 00:10 test\n", "utf8");
    await fs.writeFile(path.join(agentWithNoteDir, "AGENTS.md"), "# Yinyang Blog\n", "utf8");
    await fs.writeFile(path.join(agentNoNoteDir, "AGENTS.md"), "# Plain Agent\n", "utf8");

    await fs.writeFile(
      path.join(memWithNoteDir, "MEMORY.md"),
      [
        "# Yinyang Blog Memory",
        "",
        "## ☀️ Sáng nay nhớ",
        "- Còn 402 thì không viết bài mới, giữ 2 bài dở T121/T103.",
        "",
        "- 2026-10-19: Born từ khuôn — BÀI CŨ KHÔNG ĐƯỢC CHÈN.",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(memNoNoteDir, "MEMORY.md"),
      "# Plain Agent Memory\n\n- 2026-10-19: Chỉ có bài cũ.\n",
      "utf8",
    );

    const agyCmd = await writeFakeCliCommand(
      binDir,
      "agy",
      `console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "agy-s1", result: "ok" }));`,
    );
    const geminiCmd = await writeFakeCliCommand(
      binDir,
      "gemini",
      `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "gem-s1", model: "gemini-2.5-pro" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "output_text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "gem-s1", result: "ok" }));`,
    );
    const claudeCmd = await writeFakeCliCommand(
      binDir,
      "claude",
      `const fs = require("node:fs");
const cap = process.env.PAPERCLIP_TEST_CAPTURE;
if (cap) fs.writeFileSync(cap, fs.readFileSync(0, "utf8"), "utf8");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cl-s1", model: "claude-sonnet" }));
console.log(JSON.stringify({ type: "assistant", session_id: "cl-s1", message: { content: [{ type: "text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "result", session_id: "cl-s1", result: "ok", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }));`,
    );

    const runIdsToClean: string[] = [];
    const baseAgent = { id: "a1", companyId: "c1", name: "Agent", adapterConfig: {} };
    const baseRuntime = { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null };

    try {
      // 1. antigravity-local: with vs without morning note
      let agyWithPrompt = "";
      let agyWithoutPrompt = "";
      const agyRunWith = `test-agy-with-${Date.now()}`;
      const agyRunWithout = `test-agy-without-${Date.now()}`;
      runIdsToClean.push(agyRunWith, agyRunWithout);

      await executeAgy({
        runId: agyRunWith,
        agent: { ...baseAgent, adapterType: "antigravity_local" },
        runtime: baseRuntime,
        config: {
          command: agyCmd,
          cwd: workspace,
          instructionsFilePath: path.join(agentWithNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { agyWithPrompt = m.prompt ?? ""; },
      });
      const agyPromptFile = await fs.readFile(path.join(os.tmpdir(), `agy_prompt_${agyRunWith}.md`), "utf8");
      expect(agyPromptFile).toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY — Sáng nay nhớ (memory/agents/yinyang-blog/MEMORY.md)");
      expect(agyPromptFile).toContain("Còn 402 thì không viết bài mới");
      expect(agyPromptFile).not.toContain("BÀI CŨ KHÔNG ĐƯỢC CHÈN");
      expect(agyPromptFile.indexOf("Sáng nay nhớ")).toBeLessThan(agyPromptFile.indexOf("TODAY (daily progress"));
      expect(agyWithPrompt).toContain("Còn 402 thì không viết bài mới");

      await executeAgy({
        runId: agyRunWithout,
        agent: { ...baseAgent, adapterType: "antigravity_local" },
        runtime: baseRuntime,
        config: {
          command: agyCmd,
          cwd: workspace,
          instructionsFilePath: path.join(agentNoNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { agyWithoutPrompt = m.prompt ?? ""; },
      });
      expect(agyWithoutPrompt).not.toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY");
      expect(agyWithoutPrompt).not.toContain("Sáng nay nhớ");

      // 2. gemini-local: with vs without morning note
      let gemWithPrompt = "";
      let gemWithoutPrompt = "";
      await executeGemini({
        runId: `test-gem-with-${Date.now()}`,
        agent: { ...baseAgent, adapterType: "gemini_local" },
        runtime: baseRuntime,
        config: {
          command: geminiCmd,
          cwd: workspace,
          instructionsFilePath: path.join(agentWithNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { gemWithPrompt = m.prompt ?? ""; },
      });
      expect(gemWithPrompt).toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY — Sáng nay nhớ (memory/agents/yinyang-blog/MEMORY.md)");
      expect(gemWithPrompt).toContain("Còn 402 thì không viết bài mới");
      expect(gemWithPrompt).not.toContain("BÀI CŨ KHÔNG ĐƯỢC CHÈN");
      expect(gemWithPrompt.indexOf("Sáng nay nhớ")).toBeLessThan(gemWithPrompt.indexOf("TODAY (daily progress"));

      await executeGemini({
        runId: `test-gem-without-${Date.now()}`,
        agent: { ...baseAgent, adapterType: "gemini_local" },
        runtime: baseRuntime,
        config: {
          command: geminiCmd,
          cwd: workspace,
          instructionsFilePath: path.join(agentNoNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { gemWithoutPrompt = m.prompt ?? ""; },
      });
      expect(gemWithoutPrompt).not.toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY");
      expect(gemWithoutPrompt).not.toContain("Sáng nay nhớ");

      // 3. claude-local: with vs without morning note (including stdin capture)
      const claudeCaptureWith = path.join(root, "claude-with.txt");
      const claudeCaptureWithout = path.join(root, "claude-without.txt");
      await executeClaude({
        runId: `test-cl-with-${Date.now()}`,
        agent: { ...baseAgent, adapterType: "claude_local" },
        runtime: baseRuntime,
        config: {
          command: claudeCmd,
          cwd: workspace,
          instructionsFilePath: path.join(agentWithNoteDir, "AGENTS.md"),
          env: { PAPERCLIP_TEST_CAPTURE: claudeCaptureWith },
          promptTemplate: "Run heartbeat.",
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
      });
      const claudeStdinWith = await fs.readFile(claudeCaptureWith, "utf8");
      expect(claudeStdinWith).toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY — Sáng nay nhớ (memory/agents/yinyang-blog/MEMORY.md)");
      expect(claudeStdinWith).toContain("Còn 402 thì không viết bài mới");
      expect(claudeStdinWith).not.toContain("BÀI CŨ KHÔNG ĐƯỢC CHÈN");
      expect(claudeStdinWith.indexOf("Sáng nay nhớ")).toBeLessThan(claudeStdinWith.indexOf("Run heartbeat."));

      await executeClaude({
        runId: `test-cl-without-${Date.now()}`,
        agent: { ...baseAgent, adapterType: "claude_local" },
        runtime: baseRuntime,
        config: {
          command: claudeCmd,
          cwd: workspace,
          instructionsFilePath: path.join(agentNoNoteDir, "AGENTS.md"),
          env: { PAPERCLIP_TEST_CAPTURE: claudeCaptureWithout },
          promptTemplate: "Run heartbeat.",
        },
        context: {},
        authToken: "t",
        onLog: async () => {},
      });
      const claudeStdinWithout = await fs.readFile(claudeCaptureWithout, "utf8");
      expect(claudeStdinWithout).toBe("Run heartbeat.");
    } finally {
      for (const rid of runIdsToClean) {
        await fs.rm(path.join(os.tmpdir(), `agy_prompt_${rid}.md`), { force: true }).catch(() => {});
      }
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }, 30_000);

  it("injects morning note when cwd is provided via workspace context without config.cwd (2-way)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-morning-note-ws-"));
    const workspace = path.join(root, "workspace");
    const binDir = path.join(root, "bin");
    const agentWithNoteDir = path.join(workspace, "agents", "yinyang-blog");
    const agentNoNoteDir = path.join(workspace, "agents", "plain-agent");
    const memWithNoteDir = path.join(workspace, "memory", "agents", "yinyang-blog");
    const memNoNoteDir = path.join(workspace, "memory", "agents", "plain-agent");

    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(agentWithNoteDir, { recursive: true });
    await fs.mkdir(agentNoNoteDir, { recursive: true });
    await fs.mkdir(memWithNoteDir, { recursive: true });
    await fs.mkdir(memNoNoteDir, { recursive: true });
    await fs.writeFile(path.join(agentWithNoteDir, "AGENTS.md"), "# Yinyang Blog\n", "utf8");
    await fs.writeFile(path.join(agentNoNoteDir, "AGENTS.md"), "# Plain Agent\n", "utf8");
    await fs.writeFile(
      path.join(memWithNoteDir, "MEMORY.md"),
      [
        "# Yinyang Blog Memory",
        "",
        "## ☀️ Sáng nay nhớ",
        "- Còn 402 thì không viết bài mới, giữ 2 bài dở T121/T103.",
        "",
        "- 2026-10-19: Born từ khuôn — BÀI CŨ KHÔNG ĐƯỢC CHÈN.",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(memNoNoteDir, "MEMORY.md"),
      "# Plain Agent Memory\n\n- 2026-10-19: Chỉ có bài cũ.\n",
      "utf8",
    );

    const agyCmd = await writeFakeCliCommand(
      binDir,
      "agy",
      `console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "agy-ws1", result: "ok" }));`,
    );
    const geminiCmd = await writeFakeCliCommand(
      binDir,
      "gemini",
      `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "gem-ws1", model: "gemini-2.5-pro" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "output_text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "gem-ws1", result: "ok" }));`,
    );

    const runIdsToClean: string[] = [];
    const baseAgent = { id: "a1", companyId: "c1", name: "Agent", adapterConfig: {} };
    const baseRuntime = { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null };
    const wsContext = { paperclipWorkspace: { cwd: workspace, source: "project_primary" } };

    try {
      let agyWithPrompt = "";
      let agyWithoutPrompt = "";
      const agyRunWith = `test-agy-ws-with-${Date.now()}`;
      const agyRunWithout = `test-agy-ws-without-${Date.now()}`;
      runIdsToClean.push(agyRunWith, agyRunWithout);

      await executeAgy({
        runId: agyRunWith,
        agent: { ...baseAgent, adapterType: "antigravity_local" },
        runtime: baseRuntime,
        config: {
          command: agyCmd,
          instructionsFilePath: path.join(agentWithNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: wsContext,
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { agyWithPrompt = m.prompt ?? ""; },
      });
      const agyPromptFile = await fs.readFile(path.join(os.tmpdir(), `agy_prompt_${agyRunWith}.md`), "utf8");
      expect(agyPromptFile).toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY — Sáng nay nhớ (memory/agents/yinyang-blog/MEMORY.md)");
      expect(agyPromptFile).toContain("Còn 402 thì không viết bài mới");
      expect(agyPromptFile).not.toContain("BÀI CŨ KHÔNG ĐƯỢC CHÈN");
      expect(agyWithPrompt).toContain("Còn 402 thì không viết bài mới");

      await executeAgy({
        runId: agyRunWithout,
        agent: { ...baseAgent, adapterType: "antigravity_local" },
        runtime: baseRuntime,
        config: {
          command: agyCmd,
          instructionsFilePath: path.join(agentNoNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: wsContext,
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { agyWithoutPrompt = m.prompt ?? ""; },
      });
      expect(agyWithoutPrompt).not.toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY");
      expect(agyWithoutPrompt).not.toContain("Sáng nay nhớ");

      let gemWithPrompt = "";
      let gemWithoutPrompt = "";
      await executeGemini({
        runId: `test-gem-ws-with-${Date.now()}`,
        agent: { ...baseAgent, adapterType: "gemini_local" },
        runtime: baseRuntime,
        config: {
          command: geminiCmd,
          instructionsFilePath: path.join(agentWithNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: wsContext,
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { gemWithPrompt = m.prompt ?? ""; },
      });
      expect(gemWithPrompt).toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY — Sáng nay nhớ (memory/agents/yinyang-blog/MEMORY.md)");
      expect(gemWithPrompt).toContain("Còn 402 thì không viết bài mới");
      expect(gemWithPrompt).not.toContain("BÀI CŨ KHÔNG ĐƯỢC CHÈN");

      await executeGemini({
        runId: `test-gem-ws-without-${Date.now()}`,
        agent: { ...baseAgent, adapterType: "gemini_local" },
        runtime: baseRuntime,
        config: {
          command: geminiCmd,
          instructionsFilePath: path.join(agentNoNoteDir, "AGENTS.md"),
          promptTemplate: "Run heartbeat.",
        },
        context: wsContext,
        authToken: "t",
        onLog: async () => {},
        onMeta: async (m) => { gemWithoutPrompt = m.prompt ?? ""; },
      });
      expect(gemWithoutPrompt).not.toContain("VIỆC PHẢI LÀM TRƯỚC HÔM NAY");
      expect(gemWithoutPrompt).not.toContain("Sáng nay nhớ");
    } finally {
      for (const rid of runIdsToClean) {
        await fs.rm(path.join(os.tmpdir(), `agy_prompt_${rid}.md`), { force: true }).catch(() => {});
      }
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }, 30_000);
});
