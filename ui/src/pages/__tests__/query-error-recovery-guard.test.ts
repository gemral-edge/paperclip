// GEM-2999 + GEM-3024: Bảo vệ 2 lớp cho Paperclip UI (R11):
// Mọi nhánh render lỗi query/fetch trong `paperclip/ui/src/{pages,components}/**/*.{tsx,jsx}` phải dùng `<QueryErrorState onRetry={...} />`
// hoặc có cả `role="alert"` và handler phục hồi (`refetch`/`reloadCompanies`/`fetchData`/`onRetry`/`handleRetry`/`setRetryCount`/`invalidateQueries`/`startConnect`).
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const UI_SRC_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

const EXPLICIT_QUERY_ERR_RX =
  /\b(?:\w*Query\.(?:isError|error)|query\.(?:isError|error)|isError|isScoresError|isSessionsError|loadError|fetchError|previewError|workspaceTabError|contributionsError|agentsError|agentError|channelError|instancesError|pluginError|messagesError|orgError|overviewError|budgetError|providerError|billerError|financeError|scoresError|sessionsError|companySkillsError|gem456Error)\b/;

const BARE_ERR_COND_RX =
  /(?:if\s*\(\s*error\b|\{\s*(?:!isLoading\s*&&\s*)?error\b[^}]*(?:\&\&|\?)|\)\s*:\s*error\s*(?:\?|\&\&))/;

const EXCLUDE_MUTATION_OR_LOG_RX =
  /(?:Mutation|Mut|saveMut|deleteMut|toggleMut|claimMutation|approveMutation|cancelMutation|installMutation|enableMutation|disableMutation|uninstallMutation|createRoutine|runMutation|saveMutation|resumeRun|retryRun|runClaudeLogin|runGeminiLogin|clearSessionsForTouchedIssues|actionError|formError|mutationError|attachmentError|sendError|uploadError|copyError|inviteError|setupError|logError|run\.error|lastError|stderrExcerpt|importPreview\.errors|parseStatus\?\.error|data\?\.error|error\s*\?\s*'border-destructive)/;

const RENDER_ERR_RX = /(?:text-destructive|text-danger|ErrorBanner|QueryErrorState)/;
const RECOVERY_RX =
  /(?:refetch|reloadCompanies|fetchData|onRetry|handleRetry|setRetryCount|invalidateQueries|startConnect)/;

const MUTATION_DECL_RX =
  /\bconst\s+(\w+)\s*=\s*(?:useMutation|use(?:Create|Update|Delete|Remove|Upsert|Save)\w*)\s*(?:<[^>]*>)?\s*\(/g;

/** Trả về danh sách dòng (1-based) có nhánh lỗi query/fetch thiếu `role="alert"` hoặc thiếu nút Retry/refetch. */
export function findUnrecoveredQueryErrors(source: string): number[] {
  if (!RENDER_ERR_RX.test(source)) return [];
  const lines = source.split("\n");
  const bad: number[] = [];
  const hasLocalErrorState = /\bconst\s+\[\s*error\s*,\s*setError\s*\]\s*=/.test(source);
  const hasDirectQueryError =
    /\{\s*[^{}]*(?<!:)\berror\b(?!\s*:)[^{}]*\}\s*=\s*(?:useQuery|useScripts|useCompany|useTimetable)\s*\(/.test(
      source,
    );
  const mutVars = Array.from(source.matchAll(MUTATION_DECL_RX), (m) => m[1]).filter(Boolean);
  const mutRefRx =
    mutVars.length > 0
      ? new RegExp(`\\b(?:${mutVars.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\.(?:isError|error)\\b`)
      : null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/\binstanceof\s+Error\b|\?\.message\b|\.error\.message\b|isNotConfigured/.test(line)) continue;
    const isExplicit = EXPLICIT_QUERY_ERR_RX.test(line);
    const isBare = BARE_ERR_COND_RX.test(line);
    if (!isExplicit && !isBare) continue;
    if (EXCLUDE_MUTATION_OR_LOG_RX.test(line)) continue;
    if (mutRefRx && mutRefRx.test(line)) continue;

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

const SESSION_QUERY_DECL_RE = /const\s+(\w+)\s*=\s*useQuery\s*\(/g;

/** GEM-3077: Phát hiện file gọi authApi.getSession qua useQuery và kiểm tra !<var>.data nhưng bỏ sót <var>.error / <var>.isError. */
export function findSilentSessionQueryErrors(source: string): number[] {
  if (!source.includes("authApi.getSession")) return [];
  const lines = source.split("\n");
  const bad: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    SESSION_QUERY_DECL_RE.lastIndex = 0;
    const m = SESSION_QUERY_DECL_RE.exec(line);
    if (!m) continue;
    const varName = m[1];
    if (!varName) continue;
    const declWindow = lines.slice(i, Math.min(lines.length, i + 8)).join("\n");
    if (!declWindow.includes("authApi.getSession")) continue;
    const checksMissingData = new RegExp(`!\\s*${varName}\\.data\\b`).test(source);
    const handlesError = new RegExp(`\\b${varName}\\.(?:error|isError)\\b`).test(source);
    if (checksMissingData && !handlesError) {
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

    expect(
      findUnrecoveredQueryErrors(
        `const { error } = useTimetable(companyId); if (error) return <div className="text-destructive">{error.message}</div>;`,
      ),
    ).toEqual([1]);

    expect(
      findUnrecoveredQueryErrors(
        `const [error, setError] = useState(null); const { error: queueError } = useQuery({ queryKey: ["q"] }); {error && <p role="alert" className="text-destructive">{error}</p>}`,
      ),
    ).toEqual([]);

    expect(
      findUnrecoveredQueryErrors(
        `const createIssue = useMutation({ mutationFn: async () => {} }); {createIssue.isError && <span className="text-destructive">fail</span>}`,
      ),
    ).toEqual([]);

    expect(
      findSilentSessionQueryErrors(
        `const sessionQuery = useQuery({ queryKey: ["s"], queryFn: () => authApi.getSession() });\nif (!sessionQuery.data) return <Navigate to="/auth" />;`,
      ),
    ).toEqual([1]);

    expect(
      findSilentSessionQueryErrors(
        `const sessionQuery = useQuery({ queryKey: ["s"], queryFn: () => authApi.getSession() });\nif (sessionQuery.error) return <QueryErrorState error={sessionQuery.error} onRetry={() => void sessionQuery.refetch()} />;\nif (!sessionQuery.data) return <Navigate to="/auth" />;`,
      ),
    ).toEqual([]);
  });

  it("không có file nào trong paperclip/ui/src/{App.tsx,pages,components} thiếu role=alert hoặc Retry trên nhánh query error", () => {
    const offenders: string[] = [];
    const appPath = join(UI_SRC_DIR, "App.tsx");
    const appSrc = readFileSync(appPath, "utf8");
    const appBad = [
      ...findUnrecoveredQueryErrors(appSrc),
      ...findSilentSessionQueryErrors(appSrc),
    ];
    if (appBad.length > 0) {
      offenders.push(`App.tsx:${appBad.join(",")}`);
    }
    for (const sub of ["pages", "components"] as const) {
      const baseDir = join(UI_SRC_DIR, sub);
      for (const f of walkPages(baseDir)) {
        const rel = relative(baseDir, f).replace(/\\/g, "/");
        const src = readFileSync(f, "utf8");
        const lines = [
          ...findUnrecoveredQueryErrors(src),
          ...findSilentSessionQueryErrors(src),
        ];
        if (lines.length > 0) {
          offenders.push(`${sub}/${rel}:${lines.join(",")}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
