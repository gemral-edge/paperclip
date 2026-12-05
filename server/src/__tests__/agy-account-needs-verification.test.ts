import { describe, expect, it } from "vitest";
import {
  checkAntigravityPoolPreflight,
  detectAntigravityAccountDisabled,
  detectAntigravityAccountNeedsVerification,
  detectAntigravityAuthRequired,
  detectAntigravityTransientDisconnect,
  findReadyAntigravityAccountByPlan,
  markAntigravityAccountNeedsVerification,
  shouldAntigravityFallback,
  type AntigravityPoolAccount,
} from "@paperclipai/adapter-antigravity-local/server";

// GEM-3488 — stderr nguyên văn lượt be8e41de (Gem Kỹ Sư, 05/12 14:31, tài khoản maow390@).
const REAL_STDERR = [
  "error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.",
  "",
  "Alternatively, try signing in with another personal Google account.",
  "",
  "Please verify your account in your browser to continue:",
  "https://accounts.google.com/v3/signin/continue?plt=x&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser",
  "",
].join("\n");
const NOW = new Date("2026-12-05T08:00:00Z");

describe("GEM-3488 tài khoản Antigravity bị Google đòi xác minh", () => {
  it("nhận ra câu 'not eligible … Verify your account' từ stderr thật", () => {
    const r = detectAntigravityAccountNeedsVerification({ stderr: REAL_STDERR });
    expect(r.needsVerification).toBe(true);
    expect(r.line).toContain("not eligible for Antigravity");
  });

  it("chiều ngược: lỗi Eligibility 5xx/EOF vẫn là đứt kết nối tạm, KHÔNG phải đòi xác minh", () => {
    const transient = [
      "error: Eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable.",
      'error: Eligibility check failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": EOF',
    ];
    for (const line of transient) {
      expect(detectAntigravityAccountNeedsVerification({ stderr: `${line}\n` }).needsVerification).toBe(false);
      expect(detectAntigravityTransientDisconnect({ stderr: `${line}\n` }).transient).toBe(true);
    }
    expect(detectAntigravityTransientDisconnect({ stderr: REAL_STDERR }).transient).toBe(false);
  });

  it("không nhầm với khoá ToS / đăng nhập / quota / dòng [paperclip] của chính adapter", () => {
    expect(detectAntigravityAccountDisabled({ stderr: REAL_STDERR }).disabled).toBe(false);
    expect(detectAntigravityAuthRequired({ stdout: "", stderr: REAL_STDERR }).requiresAuth).toBe(false);
    expect(
      detectAntigravityAccountNeedsVerification({
        stderr: "error: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted\n",
      }).needsVerification,
    ).toBe(false);
    expect(
      detectAntigravityAccountNeedsVerification({
        stderr: '[paperclip] Tài khoản "x" bị Google đòi xác minh (not eligible for Antigravity)\n',
      }).needsVerification,
    ).toBe(false);
  });

  it("đòi xác minh KHÔNG kích hoạt vòng xoay quota, kể cả khi stderr lẫn chữ quota", () => {
    expect(shouldAntigravityFallback({ stderr: REAL_STDERR })).toBe(false);
    expect(shouldAntigravityFallback({ stderr: `${REAL_STDERR}warn: quota check skipped\n` })).toBe(false);
  });

  it("tài khoản needs_verification không được chọn là sẵn sàng (ULTRA + preflight)", () => {
    const pool: AntigravityPoolAccount[] = [
      { email: "verify@x.com", plan: "ultra", status: "needs_verification", cooldownUntil: null },
      { email: "u1@x.com", plan: "ultra", status: "cooldown", cooldownUntil: "2026-12-05T12:00:00Z" },
    ];
    expect(findReadyAntigravityAccountByPlan("ultra", { accounts: pool, now: NOW }).email).toBeNull();
    const pre = checkAntigravityPoolPreflight(pool, NOW);
    expect(pre.readyAccounts).toBe(0);
    expect(pre.blocked).toBe(true);
  });

  it("markAntigravityAccountNeedsVerification đọc kết quả switcher (email thật + tài khoản mới)", async () => {
    const calls: string[][] = [];
    const runner = async (_cmd: string, args: string[]) => {
      calls.push(args);
      return {
        exitCode: 0,
        stderr: "",
        stdout:
          'log line\n{"ok": true, "email": "maow390@gmail.com", "newly_flagged": true, "rotated": true, "new_email": "jenniesub1@gmail.com", "ready_accounts": 9}\n',
      };
    };
    const r = await markAntigravityAccountNeedsVerification("jessiepham369@gmail.com", {
      runId: "run-1",
      reason: "not eligible",
      runner,
    });
    expect(r).toMatchObject({ ok: true, email: "maow390@gmail.com", rotated: true, newEmail: "jenniesub1@gmail.com", readyAccounts: 9 });
    expect(calls[0]).toContain("mark-needs-verification");
    expect(calls[0]).toContain("--run-id");

    const bad = await markAntigravityAccountNeedsVerification("a@x.com", {
      runner: async () => ({ exitCode: 1, stdout: "not json", stderr: "boom" }),
    });
    expect(bad.ok).toBe(false);
    expect(bad.rotated).toBe(false);
  });
});
