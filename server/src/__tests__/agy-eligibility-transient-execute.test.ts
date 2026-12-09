import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execute } from "@paperclipai/adapter-antigravity-local/server";
import { planQuotaRetry } from "../services/quota-retry.js";

/**
 * GEM-2818 — Kiểm tra xuyên tầng execute() của adapter antigravity-local:
 * tiến trình con phát stderr thật từ Google Eligibility check và thoát mã 1
 * -> toResult() trả đúng errorCode để heartbeat.ts ghi DB và quota-retry hẹn chạy lại.
 */
async function runStubExecute(stderrText: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-agy-elig-"));
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace, { recursive: true });

  const stderrFile = path.join(root, "stderr.txt");
  await fs.writeFile(stderrFile, stderrText, "utf8");

  const stubJs = path.join(root, "stub.cjs");
  await fs.writeFile(
    stubJs,
    [
      'const fs = require("node:fs");',
      "const msg = fs.readFileSync(process.env.FAKE_AGY_STDERR_FILE, \"utf8\");",
      "process.stderr.write(msg);",
      "process.exit(1);",
      "",
    ].join("\n"),
    "utf8",
  );

  let cmdPath: string;
  if (process.platform === "win32") {
    cmdPath = path.join(root, "fake-agy.cmd");
    await fs.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${stubJs}"\r\n`, "utf8");
  } else {
    cmdPath = path.join(root, "fake-agy");
    await fs.writeFile(cmdPath, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}"\n`, "utf8");
    await fs.chmod(cmdPath, 0o755);
  }

  const runId = `elig-test-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevSwitcher = process.env.AGY_ACCOUNT_SWITCHER_SCRIPT;

  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.AGY_ACCOUNT_SWITCHER_SCRIPT = "";

  try {
    return await execute({
      runId,
      agent: {
        id: "agent-elig-test",
        companyId: "co-1",
        name: "Elig Test",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: cmdPath,
        cwd: workspace,
        model: "Gemini 4 Hydrogen (High)",
        promptTemplate: "test",
        env: {
          FAKE_AGY_STDERR_FILE: stderrFile,
        },
      },
      context: {},
      authToken: "test-token",
      onLog: async () => {},
    });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevSwitcher === undefined) delete process.env.AGY_ACCOUNT_SWITCHER_SCRIPT;
    else process.env.AGY_ACCOUNT_SWITCHER_SCRIPT = prevSwitcher;

    await fs.rm(path.join(os.tmpdir(), `agy_prompt_${runId}.md`), { force: true }).catch(() => {});
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

describe("GEM-2818 execute() end-to-end Eligibility check classification", () => {
  const transientSamples: Array<[string, string]> = [
    [
      "userinfo EOF",
      'error: Eligibility check failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": EOF\n',
    ],
    [
      "connection reset by peer",
      'error: Eligibility check failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": read tcp 10.0.0.2:5123->142.250.4.95:443: wsarecv: connection reset by peer\n',
    ],
    [
      "i/o timeout",
      'error: Eligibility check failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": dial tcp: lookup www.googleapis.com: i/o timeout\n',
    ],
    [
      "UNAVAILABLE code 503",
      "error: Eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable.\n",
    ],
  ];

  for (const [label, stderr] of transientSamples) {
    it(
      `chiều dương (${label}): execute() trả antigravity_transient_disconnect và vào quota-retry 10p`,
      { timeout: 25_000 },
      async () => {
        const result = await runStubExecute(stderr);
        expect(result.exitCode, stderr).toBe(1);
        expect(result.errorCode, stderr).toBe("antigravity_transient_disconnect");

        const plan = planQuotaRetry({
          runId: "r1",
          issueId: null,
          fromTimer: true,
          now: new Date("2026-12-09T02:41:00Z"),
          random: () => 0,
          errorCode: result.errorCode!,
          priorAttempts: 0,
        });
        expect(plan, stderr).not.toBeNull();
        expect(plan?.attempt).toBe(1);
        expect(plan?.retryAt).toBe("2026-12-09T02:51:00.000Z");
      },
    );
  }

  const clientErrorSamples: Array<[string, string]> = [
    ["401", "error: Eligibility check failed: 401\n"],
    [
      "PERMISSION_DENIED code 403",
      "error: Eligibility check failed: PERMISSION_DENIED (code 403): caller does not have permission\n",
    ],
  ];

  for (const [label, stderr] of clientErrorSamples) {
    it(
      `chiều âm 4xx (${label}): execute() giữ errorCode=null (heartbeat ghi adapter_failed), không retry ngắn`,
      { timeout: 25_000 },
      async () => {
        const result = await runStubExecute(stderr);
        expect(result.exitCode, stderr).toBe(1);
        expect(result.errorCode, stderr).toBeNull();

        const plan = planQuotaRetry({
          runId: "r1",
          issueId: null,
          fromTimer: true,
          now: new Date("2026-12-09T02:41:00Z"),
          random: () => 0,
          errorCode: result.errorCode ?? "adapter_failed",
          priorAttempts: 0,
        });
        expect(plan, stderr).toBeNull();
      },
    );
  }

  it(
    "chiều âm thực tế 05/12 & 07/12: đòi xác minh tài khoản trả antigravity_account_needs_verification, không rơi vào transient",
    { timeout: 25_000 },
    async () => {
      const result = await runStubExecute(
        "error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n",
      );
      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("antigravity_account_needs_verification");
    },
  );
});
