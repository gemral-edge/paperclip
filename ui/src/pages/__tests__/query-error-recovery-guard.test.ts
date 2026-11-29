// GEM-2999: Bảo vệ 2 lớp cho Paperclip UI (R11):
// Mọi nhánh render lỗi query/fetch trong `paperclip/ui/src/pages/**/*.{tsx,jsx}` phải dùng `<QueryErrorState onRetry={...} />`
// hoặc có cả `role="alert"` và handler phục hồi (`refetch`/`reloadCompanies`/`fetchData`/`onRetry`/`handleRetry`/`setRetryCount`/`invalidateQueries`/`startConnect`).
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PAGES_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..");

const EXPLICIT_QUERY_ERR_RX =
  /\b(?:\w*Query\.(?:isError|error)|query\.(?:isError|error)|isError|isScoresError|isSessionsError|loadError|fetchError|previewError|workspaceTabError|contributionsError|agentsError|agentError|channelError|instancesError|pluginError|messagesError|orgError|overviewError|budgetError|providerError|billerError|financeError|scoresError|sessionsError|companySkillsError|gem456Error)\b/;

const BARE_ERR_COND_RX =
  /(?:if\s*\(\s*error\b|\{\s*(?:!isLoading\s*&&\s*)?error\b[^}]*(?:\&\&|\?)|\)\s*:\s*error\s*(?:\?|\&\&))/;

const EXCLUDE_MUTATION_OR_LOG_RX =
  /(?:Mutation|Mut|saveMut|deleteMut|toggleMut|claimMutation|approveMutation|cancelMutation|installMutation|enableMutation|disableMutation|uninstallMutation|createRoutine|runMutation|saveMutation|resumeRun|retryRun|runClaudeLogin|runGeminiLogin|clearSessionsForTouchedIssues|actionError|formError|mutationError|attachmentError|sendError|uploadError|copyError|inviteError|setupError|logError|run\.error|lastError|stderrExcerpt|importPreview\.errors|parseStatus\?\.error|data\?\.error|error\s*\?\s*'border-destructive)/;

const RENDER_ERR_RX = /(?:text-destructive|text-danger|ErrorBanner|QueryErrorState)/;
const RECOVERY_RX =
  /(?:refetch|reloadCompanies|fetchData|onRetry|handleRetry|setRetryCount|invalidateQueries|startConnect)/;

/** Trả về danh sách dòng (1-based) có nhánh lỗi query/fetch thiếu `role="alert"` hoặc thiếu nút Retry/refetch. */
export function findUnrecoveredQueryErrors(source: string): number[] {
  if (!RENDER_ERR_RX.test(source)) return [];
  const lines = source.split("\n");
  const bad: number[] = [];
  const hasLocalErrorState = /\bconst\s+\[\s*error\s*,\s*setError\s*\]\s*=/.test(source);
  const hasDirectQueryError = /\{\s*[^}]*(?<!:)\berror\b(?!\s*:)[^}]*\}\s*=\s*(?:useQuery|useScripts|useCompany)\s*\(/.test(source);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/\binstanceof\s+Error\b|\?\.message\b|\.error\.message\b|isNotConfigured/.test(line)) continue;
    const isExplicit = EXPLICIT_QUERY_ERR_RX.test(line);
    const isBare = BARE_ERR_COND_RX.test(line);
    if (!isExplicit && !isBare) continue;
    if (EXCLUDE_MUTATION_OR_LOG_RX.test(line)) continue;

    if (!isExplicit && isBare) {
      if (hasLocalErrorState && !hasDirectQueryError) continue;
      if (/\bconst\s+error\s*=/.test(source) && !hasDirectQueryError) continue;
      const fnHead = lines.slice(Math.max(0, i - 35), i).join("\n");
      if (/function\s+\w+\s*\([^)]*\berror\b/.test(fnHead)) continue;
    }

    const windowText = lines.slice(i, Math.min(lines.length, i + 28)).join("\n");
    if (!RENDER_ERR_RX.test(windowText)) continue;

    if (windowText.includes("<QueryErrorState") || windowText.includes("<ErrorBanner")) {
      if (!windowText.includes("onRetry")) {
        bad.push(i + 1);
      }
      continue;
    }

    const hasAlert = /role=["']alert["']/.test(windowText);
    const hasRetry = RECOVERY_RX.test(windowText);
    if (!hasAlert || !hasRetry) {
      bad.push(i + 1);
    }
  }
  return bad;
}

function walkPages(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "node_modules" || name === "__tests__") continue;
    if (statSync(p).isDirectory()) walkPages(p, out);
    else if (/\.(tsx|jsx)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

describe("GEM-2999: Query error recovery guard (R11)", () => {
  it("findUnrecoveredQueryErrors bắt đúng lỗi thiếu role=alert / Retry và thả dạng hợp lệ", () => {
    expect(
      findUnrecoveredQueryErrors(
        `if (error) return <p className="text-sm text-destructive">{error.message}</p>;`,
      ),
    ).toEqual([1]);

    expect(
      findUnrecoveredQueryErrors(
        `{error && <div role="alert" className="text-sm text-destructive">{error.message}</div>}`,
      ),
    ).toEqual([1]);

    expect(
      findUnrecoveredQueryErrors(
        `if (error) return <QueryErrorState error={error} />;`,
      ),
    ).toEqual([1]);

    expect(
      findUnrecoveredQueryErrors(
        `if (error) return <QueryErrorState error={error} onRetry={() => void refetch()} />;`,
      ),
    ).toEqual([]);

    expect(
      findUnrecoveredQueryErrors(
        `{error && <div role="alert" className="text-sm text-destructive">{error.message}<button onClick={() => refetch()}>Retry</button></div>}`,
      ),
    ).toEqual([]);

    expect(
      findUnrecoveredQueryErrors(
        `{saveMutation.isError && <div className="text-xs text-destructive">{saveMutation.error.message}</div>}`,
      ),
    ).toEqual([]);

    expect(
      findUnrecoveredQueryErrors(
        `<Button variant="ghost" className="text-destructive" onClick={onDelete}><Trash2 /></Button>`,
      ),
    ).toEqual([]);
  });

  it("không có trang nào trong paperclip/ui/src/pages thiếu role=alert hoặc Retry trên nhánh query error", () => {
    const offenders: string[] = [];
    for (const f of walkPages(PAGES_DIR)) {
      const rel = relative(PAGES_DIR, f).replace(/\\/g, "/");
      const lines = findUnrecoveredQueryErrors(readFileSync(f, "utf8"));
      if (lines.length > 0) {
        offenders.push(`${rel}:${lines.join(",")}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
