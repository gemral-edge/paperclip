import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  detectClaudeLoginRequired,
  execute,
  isClaudeMaxTurnsResult,
} from "@paperclipai/adapter-claude-local/server";
import { parseClaudeStdoutLine } from "@paperclipai/adapter-claude-local/ui";
import { printClaudeStreamEvent } from "@paperclipai/adapter-claude-local/cli";

describe("claude_local max-turn detection", () => {
  it("detects max-turn exhaustion by subtype", () => {
    expect(
      isClaudeMaxTurnsResult({
        subtype: "error_max_turns",
        result: "Reached max turns",
      }),
    ).toBe(true);
  });

  it("detects max-turn exhaustion by stop_reason", () => {
    expect(
      isClaudeMaxTurnsResult({
        stop_reason: "max_turns",
      }),
    ).toBe(true);
  });

  it("returns false for non-max-turn results", () => {
    expect(
      isClaudeMaxTurnsResult({
        subtype: "success",
        stop_reason: "end_turn",
      }),
    ).toBe(false);
  });
});

describe("claude_local ui stdout parser", () => {
  it("maps assistant text, thinking, tool calls, and tool results into transcript entries", () => {
    const ts = "2026-03-29T00:00:00.000Z";

    expect(
      parseClaudeStdoutLine(
        JSON.stringify({
          type: "system",
          subtype: "init",
          model: "claude-sonnet-4-6",
          session_id: "claude-session-1",
        }),
        ts,
      ),
    ).toEqual([
      {
        kind: "init",
        ts,
        model: "claude-sonnet-4-6",
        sessionId: "claude-session-1",
      },
    ]);

    expect(
      parseClaudeStdoutLine(
        JSON.stringify({
          type: "assistant",
          session_id: "claude-session-1",
          message: {
            content: [
              { type: "text", text: "I will inspect the repo." },
              { type: "thinking", thinking: "Checking the adapter wiring" },
              { type: "tool_use", id: "tool_1", name: "bash", input: { command: "ls -1" } },
            ],
          },
        }),
        ts,
      ),
    ).toEqual([
      { kind: "assistant", ts, text: "I will inspect the repo." },
      { kind: "thinking", ts, text: "Checking the adapter wiring" },
      { kind: "tool_call", ts, name: "bash", toolUseId: "tool_1", input: { command: "ls -1" } },
    ]);

    expect(
      parseClaudeStdoutLine(
        JSON.stringify({
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool_1",
                content: [{ type: "text", text: "AGENTS.md\nREADME.md" }],
                is_error: false,
              },
            ],
          },
        }),
        ts,
      ),
    ).toEqual([
      {
        kind: "tool_result",
        ts,
        toolUseId: "tool_1",
        content: "AGENTS.md\nREADME.md",
        isError: false,
      },
    ]);
  });
});

function stripAnsi(value: string) {
  return value.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("claude_local cli formatter", () => {
  it("prints the user-visible and background transcript events from stream-json output", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      printClaudeStreamEvent(
        JSON.stringify({
          type: "system",
          subtype: "init",
          model: "claude-sonnet-4-6",
          session_id: "claude-session-1",
        }),
        false,
      );
      printClaudeStreamEvent(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "I will inspect the repo." },
              { type: "thinking", thinking: "Checking the adapter wiring" },
              { type: "tool_use", id: "tool_1", name: "bash", input: { command: "ls -1" } },
            ],
          },
        }),
        false,
      );
      printClaudeStreamEvent(
        JSON.stringify({
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool_1",
                content: [{ type: "text", text: "AGENTS.md\nREADME.md" }],
                is_error: false,
              },
            ],
          },
        }),
        false,
      );
      printClaudeStreamEvent(
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "Done",
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
          total_cost_usd: 0.00042,
        }),
        false,
      );

      const lines = spy.mock.calls
        .map((call) => call.map((value) => String(value)).join(" "))
        .map(stripAnsi);

      expect(lines).toEqual(
        expect.arrayContaining([
          "Claude initialized (model: claude-sonnet-4-6, session: claude-session-1)",
          "assistant: I will inspect the repo.",
          "thinking: Checking the adapter wiring",
          "tool_call: bash",
          '{\n  "command": "ls -1"\n}',
          "tool_result",
          "AGENTS.md\nREADME.md",
          "result:",
          "Done",
          "tokens: in=10 out=5 cached=2 cost=$0.000420",
        ]),
      );
    } finally {
      spy.mockRestore();
    }
  });
});

async function writeCrossPlatformFakeClaude(
  binDir: string,
  baseName: string,
  bodyJs: string,
): Promise<string> {
  const jsPath = path.join(binDir, `${baseName}.cjs`);
  await fs.writeFile(jsPath, bodyJs, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(binDir, `${baseName}.cmd`);
    await fs.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(binDir, baseName);
  await fs.writeFile(shPath, `#!/usr/bin/env node\n${bodyJs}`, "utf8");
  await fs.chmod(shPath, 0o755);
  return shPath;
}

describe("claude_local OAuth expiry detection (GEM-3780)", () => {
  const EXACT_2026_12_08_RESULT =
    "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";

  it("detects exact 2026-12-08 Claude CLI OAuth time-limit expiry", () => {
    const res = detectClaudeLoginRequired({
      parsed: {
        type: "result",
        subtype: "success",
        is_error: true,
        result: EXACT_2026_12_08_RESULT,
      },
      stdout: "",
      stderr: "",
    });
    expect(res.requiresLogin).toBe(true);
  });

  it("detects OAuth expiry variants and raw stderr when parsed is null", () => {
    for (const msg of [
      "OAuth token has expired. Please run `claude auth login`.",
      "Authentication error: invalid_grant (refresh token has been revoked)",
      "Invalid authentication credentials",
      "Use `claude setup-token` to configure unattended auth",
    ]) {
      expect(
        detectClaudeLoginRequired({ parsed: null, stdout: "", stderr: msg }).requiresLogin,
      ).toBe(true);
    }
  });

  it("ignores earlier tool_result lines in stdout when structured result is non-auth error", () => {
    const toolLine = JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", content: "Failed to authenticate: unauthorized" }],
      },
    });
    const res = detectClaudeLoginRequired({
      parsed: {
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        result: "Reached max turns",
      },
      stdout: `${toolLine}\n`,
      stderr: "",
    });
    expect(res.requiresLogin).toBe(false);
  });

  it("execute() returns errorCode='claude_auth_required' on 2026-12-08 OAuth expiry and on is_error=true exitCode=0", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gem3780-"));
    const workspace = path.join(root, "ws");
    const binDir = path.join(root, "bin");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });

    try {
      const oauthCmd = await writeCrossPlatformFakeClaude(
        binDir,
        "claude-oauth-fail",
        `
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-4-6" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, session_id: "s1", result: ${JSON.stringify(EXACT_2026_12_08_RESULT)} }));
process.exit(1);
`,
      );

      const res1 = await execute({
        runId: "run-oauth-1",
        agent: { id: "agent-ceo", companyId: "co-1", name: "CEO", adapterType: "claude_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: oauthCmd, cwd: workspace, promptTemplate: "ping" },
        context: {},
        authToken: "jwt-1",
        onLog: async () => {},
      });
      expect(res1.exitCode).toBe(1);
      expect(res1.errorCode).toBe("claude_auth_required");
      expect(res1.errorMessage).toMatch(/Failed to authenticate/i);

      const exitZeroCmd = await writeCrossPlatformFakeClaude(
        binDir,
        "claude-oauth-exit0",
        `
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, session_id: "s2", result: ${JSON.stringify(EXACT_2026_12_08_RESULT)} }));
process.exit(0);
`,
      );
      const res2 = await execute({
        runId: "run-oauth-2",
        agent: { id: "agent-ceo", companyId: "co-1", name: "CEO", adapterType: "claude_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: exitZeroCmd, cwd: workspace, promptTemplate: "ping" },
        context: {},
        authToken: "jwt-2",
        onLog: async () => {},
      });
      expect(res2.exitCode).toBe(0);
      expect(res2.errorCode).toBe("claude_auth_required");
      expect(res2.errorMessage).toMatch(/Failed to authenticate/i);

      const okCmd = await writeCrossPlatformFakeClaude(
        binDir,
        "claude-ok",
        `
console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "unauthorized" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s3", result: "All good" }));
process.exit(0);
`,
      );
      const res3 = await execute({
        runId: "run-ok",
        agent: { id: "agent-ceo", companyId: "co-1", name: "CEO", adapterType: "claude_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: okCmd, cwd: workspace, promptTemplate: "ping" },
        context: {},
        authToken: "jwt-3",
        onLog: async () => {},
      });
      expect(res3.exitCode).toBe(0);
      expect(res3.errorCode).toBeNull();
      expect(res3.errorMessage).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
