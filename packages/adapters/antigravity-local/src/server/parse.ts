import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asNumber, asString, parseJson, parseObject } from "@paperclipai/adapter-utils/server-utils";

// ── Output parsing ──────────────────────────────────────────────────────────
// Antigravity CLI (`agy`) prints the assistant reply as PLAIN TEXT on stdout in
// print mode (`-p`), NOT stream-json (unlike Gemini CLI). So the reply is simply
// the stdout text. We still strip a few known banner/diagnostic lines that agy
// may emit (MCP warnings, "Loaded ... brain", etc.) so the summary stays clean.

// Lines agy may print around the actual answer that are noise, not reply content.
const AGY_NOISE_LINE_RE =
  /^(?:\[?(?:info|warn|warning|debug)\]?[:\s]|loaded\s|using\s+conversation\b|mcp\s+issues\s+detected|connecting\s+to\s+mcp|starting\s+antigravity|✦\s*$)/i;

export interface AntigravityParseResult {
  summary: string;
  leaked: boolean;
}

export function parseAntigravityStdout(stdout: string): AntigravityParseResult {
  const lines = (stdout ?? "").split(/\r?\n/);
  const kept: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (line.trim().length === 0) {
      kept.push("");
      continue;
    }
    if (AGY_NOISE_LINE_RE.test(line.trim())) continue;
    kept.push(line);
  }
  const summary = kept.join("\n").trim();
  return { summary, leaked: looksLikeSystemPromptLeak(summary) };
}

// Leak-guard: if agy echoes the injected context file back (instead of acting on
// it), the reply will contain these unmistakable internal markers. The heartbeat
// runtime can use `leaked` to avoid posting raw system context as a comment.
const SYSTEM_PROMPT_LEAK_MARKERS = [
  "QUAN TRỌNG: KỸ NĂNG PAPERCLIP",
  "BỐI CẢNH BẮT BUỘC PHẢI GREP",
  "MEMORY CONTEXT (auto-injected",
  "CÁCH GỌI MCP TOOLS (QUAN TRỌNG",
  "Paperclip runtime note:",
];

export function looksLikeSystemPromptLeak(text: string): boolean {
  if (!text) return false;
  return SYSTEM_PROMPT_LEAK_MARKERS.some((marker) => text.includes(marker));
}

// ── Usage / cost (best-effort, optional) ────────────────────────────────────
// agy does not stream usage. After the run it writes a transcript to
//   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl
// We read that file (if present) and tolerantly accumulate token usage. Any
// failure → zero usage (usage is optional, never fails the run).

export interface AntigravityUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

function accumulateUsage(target: AntigravityUsage, usageRaw: unknown): void {
  const usage = parseObject(usageRaw);
  const usageMetadata = parseObject(usage.usageMetadata);
  const source = Object.keys(usageMetadata).length > 0 ? usageMetadata : usage;
  target.inputTokens += asNumber(
    source.input_tokens,
    asNumber(source.inputTokens, asNumber(source.promptTokenCount, 0)),
  );
  target.cachedInputTokens += asNumber(
    source.cached_input_tokens,
    asNumber(source.cachedInputTokens, asNumber(source.cachedContentTokenCount, 0)),
  );
  target.outputTokens += asNumber(
    source.output_tokens,
    asNumber(source.outputTokens, asNumber(source.candidatesTokenCount, 0)),
  );
}

export function antigravityTranscriptPath(conversationId: string): string {
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

// CRITICAL (Windows TTY trap — lesson evolution-log/08-windows.md, 2026-06-15):
// agy is a TTY-engine CLI; on Windows it prints the reply straight to CONOUT$,
// BYPASSING the subprocess stdout pipe → proc.stdout is EMPTY. The real reply
// MUST be read from the brain transcript (PLANNER_RESPONSE from the MODEL).
//
// The brain is REUSED across turns, so we must return ONLY this run's answer, not
// a stale prior turn. We locate the USER_INPUT whose content contains `turnMarker`
// (the unique per-run temp prompt filename, e.g. agy_prompt_<runId>.md) and gather
// every non-empty MODEL/PLANNER_RESPONSE AFTER it. If that USER_INPUT is not in the
// file yet (agy still flushing), found=false → the caller polls/retries.
function parseReplyOnce(
  raw: string,
  turnMarker: string,
): { reply: string; found: boolean } {
  const entries: Array<{ type: string; source: string; content: string }> = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const data = parseJson(line);
    if (!data) continue;
    entries.push({
      type: asString(data.type, "").trim(),
      source: asString(data.source, "").trim(),
      content: asString(data.content, ""),
    });
  }

  // Index of the USER_INPUT that belongs to this run.
  let startIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.type !== "USER_INPUT") continue;
    if (turnMarker ? e.content.includes(turnMarker) : true) startIdx = i;
  }
  if (startIdx < 0) return { reply: "", found: false };

  const responses: string[] = [];
  for (let i = startIdx + 1; i < entries.length; i++) {
    const e = entries[i];
    // A later USER_INPUT means our turn ended — stop (defensive; shouldn't happen
    // when turnMarker matches the latest run).
    if (e.type === "USER_INPUT") break;
    if (e.source === "MODEL" && e.type === "PLANNER_RESPONSE") {
      const content = e.content.trim();
      if (content) responses.push(content);
    }
  }
  return { reply: responses.join("\n\n").trim(), found: responses.length > 0 };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── Full run transcript (turns / thinking / tool calls / tool results) ───────
// To render a rich transcript like the gemini/claude adapters, we extract EVERY
// agy brain entry for THIS run (after the turnMarker USER_INPUT) and normalize it
// into a compact line the UI parser (parseAntigravityStdoutLine) maps to a
// TranscriptEntry. agy entry types: USER_INPUT · PLANNER_RESPONSE (thinking +
// tool_calls + optional content) · VIEW_FILE / RUN_COMMAND / CODE_ACTION (tool
// results) · EPHEMERAL_MESSAGE / SYSTEM_MESSAGE / CONVERSATION_HISTORY (skipped).

export interface AntigravityNormEntry {
  agyKind: "user" | "thinking" | "tool_call" | "tool_result" | "assistant";
  text?: string;
  name?: string;
  input?: unknown;
  content?: string;
  isError?: boolean;
}

export interface AntigravityBackgroundTaskInfo {
  taskId: string;
  kind: "command" | "timer";
  isDaemon: boolean;
  status: "running" | "done";
  description: string;
}

export interface AntigravityTurnBackgroundState {
  unfinishedCommandTasks: AntigravityBackgroundTaskInfo[];
  unfinishedTimerTasks: AntigravityBackgroundTaskInfo[];
  lastToolObservedRunning: boolean;
  lastToolRunningSignal: string | null;
  finalResponseToolCalls: number;
}

export function emptyAntigravityTurnBackgroundState(): AntigravityTurnBackgroundState {
  return {
    unfinishedCommandTasks: [],
    unfinishedTimerTasks: [],
    lastToolObservedRunning: false,
    lastToolRunningSignal: null,
    finalResponseToolCalls: 0,
  };
}

const BG_TASK_START_RE = /Tool is running as a background task with task id:\s*([0-9a-f-]+\/task-\d+|task-\d+)/i;
const BG_TIMER_DESC_RE = /Task Description:\s*(?:Timer|Cron):/i;
const BG_TASK_DESC_LINE_RE = /Task Description:\s*([^\r\n]+)/i;
const BG_MANAGE_STATUS_RE = /Task:\s*([0-9a-f-]+\/task-\d+|task-\d+)\s*\r?\nStatus:\s*(\w+)/gi;
const BG_MANAGE_KILL_RE = /(?:Task\s+"([0-9a-f-]+\/task-\d+|task-\d+)"\s+cancell?ed|cannot kill task\s+"([0-9a-f-]+\/task-\d+|task-\d+)":\s*task is not running)/gi;
const BG_SYS_SENDER_RE = /sender=([0-9a-f-]+\/task-\d+|task-\d+)/i;
const BG_SYS_STILL_RUNNING_RE = /Background command is still running after/i;
const BG_SYS_TERMINAL_RE = /(?:finished with result:|was cancell?ed with result:)/i;
const BG_SYS_TASKID_TERM_RE = /Task id\s+["']?([0-9a-f-]+\/task-\d+|task-\d+)["']?\s+(?:finished with result:|was cancell?ed with result:)/gi;

function detectLastToolRunningSignal(toolOutputs: string[]): string | null {
  if (toolOutputs.length === 0) return null;
  const joined = toolOutputs.join("\n");
  if (/Task:\s*[0-9a-f-]+\/task-\d+\s*\r?\nStatus:\s*RUNNING\b/i.test(joined)) {
    return "manage_task_running";
  }
  if (/"status"\s*:\s*"running"/i.test(joined) && /(?:push_detached|"hashes"\s*:|"pid"\s*:)/i.test(joined)) {
    return "push_detached_running";
  }
  if (/(?:Unable to create '[^']*index\.lock'|index\.lock[^\n]{0,80}(?:exists|File exists|sống|đang))/i.test(joined)) {
    return "git_index_lock";
  }
  if (/heavy-git-lock/i.test(joined) && /(?:wait|queue|hàng đợi|running|đang)/i.test(joined)) {
    return "heavy_git_lock";
  }
  if (/một lần auto-rescue khác đang chạy|another auto-rescue[^\n]{0,40}running/i.test(joined)) {
    return "auto_rescue_running";
  }
  return null;
}

const TRUNC_CONTENT = 4000;
const TRUNC_THINK = 6000;
function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}\n…[+${s.length - n} ký tự bị cắt]` : s;
}

export function parseAntigravityRunEntries(
  raw: string,
  turnMarker: string,
): { entries: AntigravityNormEntry[]; reply: string; found: boolean; backgroundState: AntigravityTurnBackgroundState } {
  const objs: Array<Record<string, unknown>> = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const d = parseJson(line);
    if (d) objs.push(d);
  }
  let startIdx = -1;
  for (let i = 0; i < objs.length; i++) {
    if (asString(objs[i].type, "").trim() === "USER_INPUT" && asString(objs[i].content, "").includes(turnMarker)) {
      startIdx = i;
    }
  }
  if (startIdx < 0) return { entries: [], reply: "", found: false, backgroundState: emptyAntigravityTurnBackgroundState() };

  const entries: AntigravityNormEntry[] = [];
  const replies: string[] = [];
  const tasksMap = new Map<string, AntigravityBackgroundTaskInfo>();
  let pendingToolOutputs: string[] = [];
  let lastToolsBeforeFinalReply: string[] = [];
  let pendingDaemonFlags: boolean[] = [];
  let finalResponseToolCalls = 0;

  const userText = asString(objs[startIdx].content, "").trim();
  if (userText) entries.push({ agyKind: "user", text: truncate(userText, TRUNC_CONTENT) });

  for (let i = startIdx + 1; i < objs.length; i++) {
    const d = objs[i];
    const type = asString(d.type, "").trim();
    if (type === "USER_INPUT") break; // our turn ended
    const source = asString(d.source, "").trim();
    if (type === "PLANNER_RESPONSE" && source === "MODEL") {
      const thinking = asString(d.thinking, "").trim();
      if (thinking) entries.push({ agyKind: "thinking", text: truncate(thinking, TRUNC_THINK) });
      const tcs = Array.isArray(d.tool_calls) ? d.tool_calls : [];
      finalResponseToolCalls = tcs.length;
      if (tcs.length > 0) {
        pendingToolOutputs = [];
        pendingDaemonFlags = [];
      }
      for (const tcRaw of tcs) {
        const tc = parseObject(tcRaw);
        const tcName = asString(tc.name, "tool");
        const tcInput = tc.args ?? tc.input ?? {};
        entries.push({ agyKind: "tool_call", name: tcName, input: tcInput });
        const tcArgs = parseObject(tcInput);
        const rawDaemon = tcArgs.IsDaemon;
        const isDaemon =
          tcName.trim().toLowerCase() === "run_command" &&
          (rawDaemon === true || (typeof rawDaemon === "string" && rawDaemon.replace(/^"|"$/g, "").toLowerCase() === "true"));
        pendingDaemonFlags.push(isDaemon);
      }
      const content = asString(d.content, "").trim();
      if (content) {
        entries.push({ agyKind: "assistant", text: content });
        replies.push(content);
        lastToolsBeforeFinalReply = [...pendingToolOutputs];
      }
    } else if (source === "MODEL" && (type === "VIEW_FILE" || type === "RUN_COMMAND" || type === "CODE_ACTION" || type === "GENERIC")) {
      const rawContent = asString(d.content, "");
      const trimmedContent = rawContent.trim();
      if (type !== "GENERIC") {
        entries.push({
          agyKind: "tool_result",
          name: type.toLowerCase(),
          content: truncate(trimmedContent, TRUNC_CONTENT),
          isError: asString(d.status, "").toLowerCase() === "error",
        });
      }
      pendingToolOutputs.push(rawContent.slice(0, 1200));
      const isDaemon = pendingDaemonFlags.length > 0 ? (pendingDaemonFlags.shift() ?? false) : false;

      if (rawContent.includes("background task with task id:")) {
        const mStart = BG_TASK_START_RE.exec(rawContent);
        if (mStart?.[1]) {
          const tid = mStart[1];
          const isTimer = BG_TIMER_DESC_RE.test(rawContent);
          const mDesc = BG_TASK_DESC_LINE_RE.exec(rawContent);
          tasksMap.set(tid, {
            taskId: tid,
            kind: isTimer ? "timer" : "command",
            isDaemon,
            status: "running",
            description: mDesc?.[1]?.trim().slice(0, 140) ?? "",
          });
        }
      }
      if (rawContent.includes("Task:") && rawContent.includes("Status:")) {
        BG_MANAGE_STATUS_RE.lastIndex = 0;
        let mSt: RegExpExecArray | null;
        while ((mSt = BG_MANAGE_STATUS_RE.exec(rawContent)) !== null) {
          const tid = mSt[1];
          const st = mSt[2].toUpperCase();
          const existing = tasksMap.get(tid);
          if (existing) {
            existing.status = st === "RUNNING" ? "running" : "done";
          }
        }
      }
      if (/task/i.test(rawContent)) {
        BG_MANAGE_KILL_RE.lastIndex = 0;
        let mKill: RegExpExecArray | null;
        while ((mKill = BG_MANAGE_KILL_RE.exec(rawContent)) !== null) {
          const tid = mKill[1] ?? mKill[2];
          const existing = tid ? tasksMap.get(tid) : undefined;
          if (existing) existing.status = "done";
        }
      }
      if (/No background tasks are currently running/i.test(rawContent)) {
        for (const t of tasksMap.values()) t.status = "done";
      }
    } else if (type === "SYSTEM_MESSAGE") {
      const rawContent = asString(d.content, "");
      if (/All your subagents and background tasks have been stopped/i.test(rawContent)) {
        for (const t of tasksMap.values()) t.status = "done";
      }
      const mSender = BG_SYS_SENDER_RE.exec(rawContent);
      if (mSender?.[1]) {
        const existing = tasksMap.get(mSender[1]);
        if (existing) {
          if (BG_SYS_STILL_RUNNING_RE.test(rawContent)) {
            existing.status = "running";
          } else if (BG_SYS_TERMINAL_RE.test(rawContent) || existing.kind === "timer") {
            existing.status = "done";
          }
        }
      }
      BG_SYS_TASKID_TERM_RE.lastIndex = 0;
      let mTerm: RegExpExecArray | null;
      while ((mTerm = BG_SYS_TASKID_TERM_RE.exec(rawContent)) !== null) {
        const existing = tasksMap.get(mTerm[1]);
        if (existing) existing.status = "done";
      }
    }
    // EPHEMERAL_MESSAGE / CONVERSATION_HISTORY → skip (noise)
  }

  const allTasks = [...tasksMap.values()];
  const unfinishedCommandTasks = allTasks.filter((t) => t.kind === "command" && !t.isDaemon && t.status === "running");
  const unfinishedTimerTasks = allTasks.filter((t) => t.kind === "timer" && t.status === "running");
  const lastToolRunningSignal = detectLastToolRunningSignal(lastToolsBeforeFinalReply);
  return {
    entries,
    reply: replies.join("\n\n").trim(),
    found: true,
    backgroundState: {
      unfinishedCommandTasks,
      unfinishedTimerTasks,
      lastToolObservedRunning: lastToolRunningSignal !== null,
      lastToolRunningSignal,
      finalResponseToolCalls,
    },
  };
}

// GEM-1307 — agy tools that only READ (no side effect). A heartbeat run whose every
// tool_call is in this set "planned but never acted" (run d5ca8b44 07/10: Yinyang
// read its prompt, printed the SPEC-LOCK table, ended the turn → slot left empty yet
// marked succeeded). Unknown tool names count as ACTION (fail-open toward success:
// a new agy write tool must never make real work look like a no-op).
export const ANTIGRAVITY_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "view_file",
  "read_file", // agy ≥1.4 name for view_file (GEM-1307 tái phát 22/10, run 2f7855e4)
  "view_file_outline",
  "view_code_item",
  "view_content_chunk",
  "list_dir",
  "find_by_name",
  "grep_search",
  "codebase_search",
  "read_url_content",
  "search_web",
  "read_resource",
  "list_resources",
]);

export function countAntigravityActionCalls(entries: AntigravityNormEntry[]): number {
  let n = 0;
  for (const e of entries ?? []) {
    if (e.agyKind !== "tool_call") continue;
    const name = (e.name ?? "").trim().toLowerCase();
    if (!ANTIGRAVITY_READ_ONLY_TOOLS.has(name)) n++;
  }
  return n;
}

// GEM-1307 (tái phát 22/10) — run 2f7855e4 (Kiểm Định UX): 23 run_command chỉ đo/đọc
// (grep, Test-Path, eslint) nên countAntigravityActionCalls > 0, nhưng model in SPEC-LOCK
// rồi kết thúc lượt bằng "Bây giờ em tiến hành tự sửa từng file…" — 0 file được ghi.
// run_command không phân biệt đọc/ghi được, nên bắt theo CÂU HỨA ở đoạn cuối + 0 tool ghi.
// File-mutation tools = allowlist ngược lại: chỉ tool ghi file / gọi MCP rõ ràng.
export const ANTIGRAVITY_MUTATION_TOOL_RE =
  /^(?:write_file|write_to_file|replace_file_content|multi_replace_file_content|edit_file|call_mcp_tool|mcp_.+)$/;

export function countAntigravityMutationCalls(entries: AntigravityNormEntry[]): number {
  let n = 0;
  for (const e of entries ?? []) {
    if (e.agyKind !== "tool_call") continue;
    if (ANTIGRAVITY_MUTATION_TOOL_RE.test((e.name ?? "").trim().toLowerCase())) n++;
  }
  return n;
}

// Promise-to-continue phrasing, matched ONLY against the closing paragraph of the reply.
export const ANTIGRAVITY_UNFINISHED_PROMISE_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:bây\s+giờ|tiếp\s+theo|sau\s+đây|giờ\s+đây|ngay\s+bây\s+giờ)\s*,?\s*em\s+(?:sẽ\s+|xin\s+phép\s+)?(?:tiến\s+hành|bắt\s+đầu|bắt\s+tay|thực\s+hiện|chuyển\s+sang|đi\s+vào|làm\s+tiếp|sửa)/i,
  /\bem\s+(?:sẽ|xin\s+phép)\s+(?:tiến\s+hành|bắt\s+đầu|bắt\s+tay\s+vào|thực\s+hiện\s+ngay)/i,
  // GEM-1307 tái phát 04/11 (run 0bf866b4 Kiểm Định Vận Hành 10:10): "Dạ em bắt đầu thực thi Slot S1
  // ngay bây giờ ạ!" — mốc giờ đứng SAU động từ + động từ "thực thi" chưa có. Backtest 1.422 lượt agy /
  // 20 ngày: thêm 4 lượt (đều 0 tool ghi, đều lượt rỗng thật), 0 bắt oan.
  /\bem\s+(?:xin\s+phép\s+)?(?:bắt\s+đầu|tiến\s+hành|bắt\s+tay\s+vào)\s+(?:thực\s+thi|thực\s+hiện|triển\s+khai|làm|chạy|sửa|xử\s+lý)/i,
  /\b(?:now|next),?\s+I(?:'ll|\s+will|\s+am\s+going\s+to|'m\s+going\s+to)\s+(?:proceed|start|begin|implement|fix|apply|edit|write|make)/i,
  /\blet\s+me\s+(?:now\s+)?(?:proceed|start|begin)\b/i,
  /\bI(?:'ll|\s+will)\s+now\s+(?:proceed|start|begin|implement|fix|apply|edit|write)/i,
];

export function closingParagraph(reply: string | null | undefined): string {
  const blocks = (reply ?? "")
    .trim()
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  return blocks.length ? blocks[blocks.length - 1].slice(-400) : "";
}

export function isAntigravityUnfinishedPromise(reply: string | null | undefined): boolean {
  const tail = closingParagraph(reply);
  if (!tail) return false;
  return ANTIGRAVITY_UNFINISHED_PROMISE_PATTERNS.some((p) => p.test(tail));
}

// GEM-2381 — lượt kết thúc bằng câu TIẾN ĐỘ "đang chạy… em sẽ xử lý khi lệnh hoàn tất": model đẩy
// lệnh kiểm tra/build ra nền rồi kết thúc lượt; agy `-p` không gọi model lại khi lệnh xong, nên phần
// việc sau (build, đối chiếu, xuất báo cáo, commit) không bao giờ chạy. Khác ANTIGRAVITY_UNFINISHED_*
// (0 tool ghi): ở đây agent ĐÃ sửa file, vẫn mất sản phẩm (17/11 run d0a25d20 Kiểm Định UX — mất báo
// cáo S3; 16/11 run 268a25e0). Backtest 422 lượt agy / 7 ngày: bắt đúng 2 lượt đó, 0 bắt oan.
export const ANTIGRAVITY_WAIT_PROMISE_PATTERNS: ReadonlyArray<RegExp> = [
  // Đoạn cuối MỞ ĐẦU bằng "(Hiện tại) Đang chạy/kiểm/chờ…" = câu báo tiến độ, không phải báo cáo kết quả.
  /^(?:dạ\s*,?\s*)?(?:hiện(?:\s+tại)?\s+)?(?:em\s+|tôi\s+)?đang\s+(?:chạy|kiểm|đợi|chờ|build|đẩy|thực\s+thi|xử\s+lý|tiến\s+hành)/i,
  // "… khi/ngay khi/sau khi lệnh|tác vụ|kiểm tra… hoàn tất/xong" — hẹn làm tiếp sau khi lệnh nền trả.
  /(?:khi|ngay\s+khi|sau\s+khi)\s+(?:các\s+|bộ\s+|lệnh\s+)?(?:lệnh|tác\s+vụ|tiến\s+trình|kiểm\s+tra|build|kiểm\s+thử)[^.;\n]{0,60}?(?:hoàn\s+tất|xong|kết\s+thúc|trả\s+kết\s+quả)/i,
  /\b(?:once|when|after)\s+(?:the\s+)?(?:command|task|build|checks?|tests?|run)\s+(?:has\s+)?(?:finish|complete|return)/i,
  /^(?:now\s+)?(?:running|waiting\s+for)\b/i,
  // GEM-3367 (9509432a / ccd26c5d): "Chờ kết thúc rồi sẽ tiếp tục..." / "chờ task hoàn tất trước khi chốt kết quả"
  /(?:^|[.!?\n]\s*)(?:(?:em|tôi)\s+)?(?:tiếp\s+tục\s+|đang\s+)?chờ\s+(?:kết\s+thúc|hoàn\s+tất|xong|(?:lệnh|task|tác\s+vụ|tiến\s+trình)[^.\n]{0,45}?(?:kết\s+thúc|hoàn\s+tất|xong))\s*(?:rồi\s+(?:sẽ\s+)?(?:tiếp\s+tục|chạy|làm|kiểm\s+tra|chốt|đóng)|trước\s+khi\s+(?:chốt|chạy|đóng|tiếp\s+tục|ghi))/i,
];

export const ANTIGRAVITY_IN_TURN_TIMER_WAIT_PATTERNS: ReadonlyArray<RegExp> = [
  // GEM-3367 (7fae90cd, 4830bf67, ba286ab6, 6c3153d1, c84c9a81, 0ae33842, 027d2729, 4645bbe0):
  // Model quên phát tool `schedule` hoặc `run_command` mà viết câu đặt hẹn N giây/phút để kiểm tra lại trong lượt.
  /(?:đặt\s+(?:hẹn(?:\s+giờ)?|timer)|đợi|chờ)\s+\d+\s*(?:giây|phút|s\b|sec\b|seconds?|m\b|min\b)[^.\n]{0,90}?(?:để\s+(?:chờ|kiểm\s+tra|thử\s+lại|xác\s+nhận)|rồi\s+(?:kiểm\s+tra|thử\s+lại|tiếp\s+tục)|trước\s+khi)/i,
  /\b(?:waiting\s+for\s+(?:it|the\s+(?:command|task|push|build|job))\s+to\s+(?:finish|complete)|set(?:ting)?\s+a\s+\d+\s*(?:s|sec|seconds?)\s+timer\s+to\s+(?:recheck|check|retry))\b/i,
  /(?:^|[.!?\n]\s*)(?:(?:em|tôi)\s+)?(?:tiếp\s+tục\s+|đang\s+)?chờ\s+(?:kết\s+thúc|hoàn\s+tất|xong|(?:lệnh|task|tác\s+vụ|tiến\s+trình)[^.\n]{0,45}?(?:kết\s+thúc|hoàn\s+tất|xong))\s*(?:rồi\s+(?:sẽ\s+)?(?:tiếp\s+tục|chạy|làm|kiểm\s+tra|chốt|đóng)|trước\s+khi\s+(?:chốt|chạy|đóng|tiếp\s+tục|ghi))/i,
];

export const ANTIGRAVITY_CROSS_RUN_HANDOFF_RE =
  /(?:scheduledWakeAt|--scheduled-wake-at|chuyển\s+`?backlog`?|Wake\s*2|lượt\s+(?:sau|kế\s+tiếp)\s+sẽ|ca\s+(?:S\d\s+)?kế\s+tiếp|lịch\s+deploy\s+tự\s+động|thoát\s+sạch|kết\s+thúc\s+(?:lượt|phiên)\s+(?:làm\s+việc|chạy)?\s*(?:sạch|tại\s+đây)?)/i;

export function isAntigravityInTurnBackgroundWait(reply: string | null | undefined): boolean {
  const tail = closingParagraph(reply);
  if (!tail) return false;
  if (ANTIGRAVITY_CROSS_RUN_HANDOFF_RE.test(tail) || isAntigravityCleanExitProse(tail)) return false;
  return ANTIGRAVITY_IN_TURN_TIMER_WAIT_PATTERNS.some((p) => p.test(tail));
}

export function isAntigravityWaitPromise(reply: string | null | undefined): boolean {
  const tail = closingParagraph(reply);
  if (!tail) return false;
  if (ANTIGRAVITY_CROSS_RUN_HANDOFF_RE.test(tail) || isAntigravityCleanExitProse(tail)) return false;
  return ANTIGRAVITY_WAIT_PROMISE_PATTERNS.some((p) => p.test(tail));
}

const ANTIGRAVITY_COMPLETED_REPORT_RE =
  /(?:đã\s+hoàn\s+(?:tất|thành)(?:\s+toàn\s+bộ|\s+và\s+đóng\s+vé|\s+phiên|\s+lượt)?|đã\s+đóng\s+vé|status\s*=\s*done|done_verified|kết\s+thúc\s+(?:lượt|phiên)\s+(?:làm\s+việc|chạy)?\s*sạch)/i;

export function isAntigravityCompletedReportProse(reply: string | null | undefined): boolean {
  const text = (reply ?? "").trim();
  if (!text) return false;
  return ANTIGRAVITY_COMPLETED_REPORT_RE.test(text);
}

export interface AntigravityUnfinishedBackgroundTurnResult {
  unfinished: boolean;
  kind: "active_background_task" | "corroborated_background_wait" | "wait_promise" | null;
  reason: string | null;
  unfinishedTaskIds: string[];
}

export function detectAntigravityUnfinishedBackgroundTurn(input: {
  proseReply: string | null | undefined;
  entries: AntigravityNormEntry[] | null | undefined;
  backgroundState: AntigravityTurnBackgroundState | null | undefined;
}): AntigravityUnfinishedBackgroundTurnResult {
  const reply = (input.proseReply ?? "").trim();
  const bg = input.backgroundState ?? emptyAntigravityTurnBackgroundState();
  const stepsProgress = getAntigravityLastStepsProgress(input.entries);

  if (bg.unfinishedCommandTasks.length > 0 && !isAntigravityCleanExitProse(reply)) {
    const taskIds = bg.unfinishedCommandTasks.map((t) => t.taskId);
    const mentionsRunningTask = taskIds.some((id) => {
      const shortId = id.includes("/") ? (id.split("/").pop() ?? id) : id;
      return shortId.length > 0 && reply.includes(shortId);
    });
    const waitingOnActiveTask =
      reply.length === 0 ||
      stepsProgress.unfinished > 0 ||
      isAntigravityWaitPromise(reply) ||
      isAntigravityInTurnBackgroundWait(reply) ||
      (mentionsRunningTask && !isAntigravityCompletedReportProse(reply));
    if (waitingOnActiveTask) {
      return {
        unfinished: true,
        kind: "active_background_task",
        unfinishedTaskIds: taskIds,
        reason:
          `agy kết thúc lượt khi trong brain vẫn còn ${taskIds.length} tác vụ nền chưa xong ` +
          `(${taskIds.slice(0, 3).join(", ")})`,
      };
    }
  }

  if (
    (bg.lastToolObservedRunning || stepsProgress.unfinished > 0) &&
    bg.finalResponseToolCalls === 0 &&
    isAntigravityInTurnBackgroundWait(reply)
  ) {
    const cues: string[] = [];
    if (bg.lastToolRunningSignal) cues.push(bg.lastToolRunningSignal);
    if (stepsProgress.unfinished > 0) cues.push(`${stepsProgress.unfinished}/${stepsProgress.total} bước dở`);
    return {
      unfinished: true,
      kind: "corroborated_background_wait",
      unfinishedTaskIds: [],
      reason:
        `agy dừng giữa chừng khi tác vụ nền/khóa ngoài vẫn đang chạy (${cues.join(", ")}) ` +
        `và đặt hẹn chờ trong lượt nhưng không gọi công cụ`,
    };
  }

  if (isAntigravityWaitPromise(reply) || (bg.finalResponseToolCalls === 0 && isAntigravityInTurnBackgroundWait(reply))) {
    return {
      unfinished: true,
      kind: "wait_promise",
      unfinishedTaskIds: [],
      reason:
        `agy kết thúc lượt bằng câu tiến độ chờ lệnh nền/hẹn giờ ngắn trong lượt — ` +
        `phần việc sau chưa chạy`,
    };
  }

  return {
    unfinished: false,
    kind: null,
    reason: null,
    unfinishedTaskIds: [],
  };
}

// GEM-1892 — agy `-p` keeps the process alive after the model's final answer while any
// run_command it pushed to the background is still running ("root agent idle; waiting up
// to 24h0m0s for N background task(s)"). Run 1d6ead3f (Giám Sát Hệ Thống, 07/11) answered
// at 23:52 and held the fleet's run slot until 11:42 next day because one backgrounded
// audit command never returned. GEM-1627 only detached push_via_worktree; any other
// backgrounded command still pinned the run. Watchdog: when the LAST transcript entry is
// an assistant message and nothing new (entry or process output) arrived for idleSec, the
// turn is over — reap the process tree and finish the run on its answer.
// A mid-run "đang chờ tác vụ nền" message followed by a short wait (2 min in that same
// run) stays well under the default 30 min.
export const ANTIGRAVITY_IDLE_AFTER_ANSWER_DEFAULT_SEC = 1800;

export function shouldReapAntigravityIdleAfterAnswer(input: {
  lastEntryKind: string | null | undefined;
  lastActivityMs: number;
  nowMs: number;
  idleSec: number;
}): boolean {
  if (!(input.idleSec > 0)) return false;
  if (input.lastEntryKind !== "assistant") return false;
  return input.nowMs - input.lastActivityMs >= input.idleSec * 1000;
}

// Windows reports a killed process (taskkill /F) as 0xFFFFFFFF = 4294967295, which
// overflows the int4 heartbeat_runs.exit_code column and failed the whole finalize write
// ("value \"4294967295\" is out of range for type integer"). Map to signed 32-bit.
export function normalizeProcessExitCode(code: number | null | undefined): number | null {
  if (code == null || !Number.isFinite(code)) return null;
  return Math.trunc(code) | 0;
}

// GEM-1316 — Clean-exit prose patterns. When an agent wakes up via timer / heartbeat / retry
// and finds that its slot has already posted (idempotency gate), is outside the active time window,
// or has no actionable tasks in the backlog, it MUST exit cleanly without calling side-effect tools
// (doing so would cause duplicate posts or unwanted mutations).
// Such runs have countAntigravityActionCalls === 0, but are legitimate successes, NOT antigravity_no_action bugs.
export const ANTIGRAVITY_CLEAN_EXIT_PATTERNS: ReadonlyArray<RegExp> = [
  // 1. Thoát sạch (tiếng Việt phổ biến nhất trong hệ)
  /thoát\s+sạch/i,
  // 2. Không có task / issue / việc cần làm → thoát
  /(?:không\s+có\s+(?:task|issue|việc|backlog)|0\s+(?:task|issue|việc)|chưa\s+có\s+(?:task|issue)).*?(?:thoát|kết\s+thúc|dừng|exit)/i,
  // 3. Idempotency / chống đăng đôi / đã đăng
  /(?:idempotent|idempotency(?:\s+gate)?|chống\s+đăng\s+đôi|tránh\s+đăng\s+đôi|không\s+đăng\s+đôi)/i,
  /(?:slot\s+.*?đã\s+(?:đăng|posted|xong)|đã\s+đăng\s+đủ\s+slot|mọi\s+slot\s+.*?đã)/i,
  // 4. Khung giờ / cửa sổ thời gian
  /(?:ngoài\s+khung\s+giờ|chưa\s+(?:tới|đến)\s+khung\s+giờ|ngoài\s+cửa\s+sổ|chưa\s+(?:tới|đến)\s+giờ)/i,
  // 5. English clean exit / no assigned task
  /\b(?:clean\s+exit|exit(?:ing)?\s+cleanly|idempotent\s+exit)\b/i,
  /\bno\s+(?:assigned\s+)?(?:tasks?|issues?).*?\b(?:exit|done|stop)\b/i,
  /\balready\s+posted\b/i,
];

export function isAntigravityCleanExitProse(reply: string | null | undefined): boolean {
  if (!reply) return false;
  const text = reply.trim();
  if (!text) return false;
  return ANTIGRAVITY_CLEAN_EXIT_PATTERNS.some((pattern) => pattern.test(text));
}

// Synthesize a concise work-summary for a run that did real work (tool calls /
// reasoning) but produced NO closing prose PLANNER_RESPONSE.content — common for
// heartbeat WORK runs that end on a tool action. Returns "" when there is nothing
// meaningful to report, so a genuinely empty run still surfaces as a failure.
export interface AntigravityStepsProgress {
  hasSteps: boolean;
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  skipped: number;
  failed: number;
  unfinished: number;
  unfinishedTitles: string[];
}

function parseUpdateStepsPayload(input: unknown): Array<{ status: string; title: string }> | null {
  let root: unknown = input;
  if (typeof root === "string") {
    try {
      root = JSON.parse(root);
    } catch {
      return null;
    }
  }
  let rawSteps: unknown = null;
  if (Array.isArray(root)) {
    rawSteps = root;
  } else if (root && typeof root === "object") {
    rawSteps = (root as Record<string, unknown>).steps;
  }
  if (typeof rawSteps === "string") {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawSteps)) return null;
  if (rawSteps.length === 0) return [];
  const parsed: Array<{ status: string; title: string }> = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.status !== "string" || rec.status.trim().length === 0) continue;
    parsed.push({
      status: rec.status.trim().toLowerCase(),
      title: typeof rec.title === "string" ? rec.title.trim() : "",
    });
  }
  return parsed.length > 0 ? parsed : null;
}

export function getAntigravityLastStepsProgress(
  entries: AntigravityNormEntry[] | null | undefined,
): AntigravityStepsProgress {
  let lastSteps: Array<{ status: string; title: string }> | null = null;
  for (const e of entries ?? []) {
    if (e.agyKind !== "tool_call") continue;
    if ((e.name ?? "").trim().toLowerCase() !== "update_steps") continue;
    const parsed = parseUpdateStepsPayload(e.input);
    if (parsed !== null) lastSteps = parsed;
  }
  if (lastSteps === null) {
    return {
      hasSteps: false,
      total: 0,
      done: 0,
      inProgress: 0,
      pending: 0,
      skipped: 0,
      failed: 0,
      unfinished: 0,
      unfinishedTitles: [],
    };
  }
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let skipped = 0;
  let failed = 0;
  const unfinishedTitles: string[] = [];
  for (const st of lastSteps) {
    if (st.status === "done") done++;
    else if (st.status === "in_progress") {
      inProgress++;
      if (st.title) unfinishedTitles.push(st.title);
    } else if (st.status === "pending") {
      pending++;
      if (st.title) unfinishedTitles.push(st.title);
    } else if (st.status === "skipped") skipped++;
    else if (st.status === "failed") failed++;
  }
  return {
    hasSteps: true,
    total: lastSteps.length,
    done,
    inProgress,
    pending,
    skipped,
    failed,
    unfinished: inProgress + pending,
    unfinishedTitles,
  };
}

export function hasAntigravityUnfinishedSteps(entries: AntigravityNormEntry[] | null | undefined): boolean {
  return getAntigravityLastStepsProgress(entries).unfinished > 0;
}

export function isAntigravityNoProseUnfinishedSteps(input: {
  proseReply: string | null | undefined;
  entries: AntigravityNormEntry[] | null | undefined;
}): boolean {
  if (typeof input.proseReply === "string" && input.proseReply.trim().length > 0) return false;
  return hasAntigravityUnfinishedSteps(input.entries);
}

export function summarizeAntigravityWork(entries: AntigravityNormEntry[]): string {
  if (!entries || entries.length === 0) return "";
  const toolCounts = new Map<string, number>();
  let lastThinking = "";
  for (const e of entries) {
    if (e.agyKind === "tool_call") {
      const name = (e.name ?? "tool").trim() || "tool";
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
    } else if (e.agyKind === "thinking" && e.text) {
      lastThinking = e.text;
    }
  }
  const tally = [...toolCounts.entries()].map(([name, count]) => `${name} ×${count}`).join(", ");
  if (!tally && !lastThinking) return "";
  const stepsProgress = getAntigravityLastStepsProgress(entries);
  if (stepsProgress.unfinished > 0) {
    const actionPart = tally ? ` Hành động: ${tally}.` : "";
    return `⚠️ agy dừng giữa kế hoạch (không có tóm tắt prose; còn ${stepsProgress.inProgress} bước đang làm, ${stepsProgress.pending} bước chưa làm / ${stepsProgress.total} bước).${actionPart}`;
  }
  const head = tally
    ? `⚙️ agy đã hoàn thành phiên làm việc (không có tóm tắt prose). Hành động: ${tally}.`
    : `⚙️ agy đã chạy nhưng chỉ suy luận, chưa thực thi hành động nào.`;
  // Only attach the raw reasoning when there are NO tool actions — when a tool tally
  // exists it already tells the story and the chain-of-thought is just noise.
  const note = !tally && lastThinking
    ? `\n\nGhi chú: ${lastThinking.replace(/\s+/g, " ").trim().slice(0, 300)}`
    : "";
  return `${head}${note}`;
}

// Scan brains (newest first) for the one holding THIS run's turnMarker and return
// its full normalized run entries + reply + the real brain id.
// GEMRAL 26/10 (Paperclip DB-pool wedge): brains are resumed across heartbeats, so
// transcripts grow to several MB; the live poller called this every 1.2s and JSON-parsed
// up to 30 whole transcripts per tick, starving the event loop until postgres.js timed
// out. `modifiedSinceMs` keeps only brains written since the run started, and a plain
// `includes(turnMarker)` check skips files that cannot hold this run before any parsing.
export async function findAntigravityRunByTurnMarker(
  turnMarker: string,
  opts: {
    attempts?: number;
    delayMs?: number;
    scanLimit?: number;
    modifiedSinceMs?: number;
    knownBrainId?: string;
    fromOffset?: number;
  } = {},
): Promise<{
  brainId: string;
  entries: AntigravityNormEntry[];
  reply: string;
  found: boolean;
  turnOffset: number;
  backgroundState: AntigravityTurnBackgroundState;
}> {
  if (!turnMarker) {
    return {
      brainId: "",
      entries: [],
      reply: "",
      found: false,
      turnOffset: 0,
      backgroundState: emptyAntigravityTurnBackgroundState(),
    };
  }
  const attempts = opts.attempts ?? 8;
  const delayMs = opts.delayMs ?? 700;
  const scanLimit = opts.scanLimit ?? 25;
  const root = antigravityBrainRoot();
  // A heartbeat WORK run (e.g. "run the full SOP") frequently ends on a tool action
  // with NO closing prose PLANNER_RESPONSE.content → r.reply is empty even though the
  // run did real work. We keep retrying so a prose reply has time to flush, but if it
  // never appears we must still return the brain we DID match by turnMarker (with its
  // entries) instead of "not found" — otherwise the caller misreports a successful
  // work run as an empty-reply failure. Lesson: evolution-log/01-paperclip.md.
  let matchedNoReply: {
    brainId: string;
    entries: AntigravityNormEntry[];
    turnOffset: number;
    backgroundState: AntigravityTurnBackgroundState;
  } | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const pinnedBrainId: string = matchedNoReply?.brainId || opts.knownBrainId || "";
    const pinnedOffset: number = matchedNoReply ? matchedNoReply.turnOffset : (opts.fromOffset ?? 0);
    if (pinnedBrainId) {
      const direct = await readAntigravityRunEntries(pinnedBrainId, turnMarker, pinnedOffset);
      if (direct.found && direct.reply) {
        return {
          brainId: pinnedBrainId,
          entries: direct.entries,
          reply: direct.reply,
          found: true,
          turnOffset: direct.turnOffset,
          backgroundState: direct.backgroundState,
        };
      }
      if (direct.found) {
        matchedNoReply = {
          brainId: pinnedBrainId,
          entries: direct.entries,
          turnOffset: direct.turnOffset,
          backgroundState: direct.backgroundState,
        };
        if (attempt < attempts - 1) await sleep(delayMs);
        continue;
      }
    }
    try {
      const dirs = (await fs.readdir(root, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
      const withMtime: Array<{ name: string; mtime: number }> = [];
      for (const name of dirs) {
        try {
          const st = await fs.stat(path.join(root, name, ".system_generated", "logs", "transcript.jsonl"));
          if (opts.modifiedSinceMs && st.mtimeMs < opts.modifiedSinceMs) continue;
          withMtime.push({ name, mtime: st.mtimeMs });
        } catch { /* no transcript */ }
      }
      withMtime.sort((a, b) => b.mtime - a.mtime);
      for (const { name } of withMtime.slice(0, scanLimit)) {
        try {
          const buf = await fs.readFile(
            path.join(root, name, ".system_generated", "logs", "transcript.jsonl"),
          );
          if (!buf.includes(turnMarker)) continue;
          const turnOffset = turnLineOffset(buf, turnMarker);
          const slice = buf.subarray(turnOffset).toString("utf8");
          const r = parseAntigravityRunEntries(slice, turnMarker);
          if (r.found && r.reply) {
            return { brainId: name, entries: r.entries, reply: r.reply, found: true, turnOffset, backgroundState: r.backgroundState };
          }
          // turnMarker matched but no prose yet — remember the freshest entries in case
          // no prose ever arrives (work run). Overwrite each pass for the fullest set.
          if (r.found) matchedNoReply = { brainId: name, entries: r.entries, turnOffset, backgroundState: r.backgroundState };
        } catch { /* skip */ }
      }
    } catch { /* brain root missing */ }
    if (attempt < attempts - 1) await sleep(delayMs);
  }
  // No brain ever produced a prose reply. If we DID match the turnMarker (work run
  // with no prose), return that brain + its entries so the caller can synthesize a
  // work-summary. Only a never-matched turnMarker is a genuine "not found".
  if (matchedNoReply) {
    return {
      brainId: matchedNoReply.brainId,
      entries: matchedNoReply.entries,
      reply: "",
      found: true,
      turnOffset: matchedNoReply.turnOffset,
      backgroundState: matchedNoReply.backgroundState,
    };
  }
  return {
    brainId: "",
    entries: [],
    reply: "",
    found: false,
    turnOffset: 0,
    backgroundState: emptyAntigravityTurnBackgroundState(),
  };
}

// Read + normalize ONE known brain's run entries (used by the live transcript poller
// once the run's brain id is resolved, so it doesn't rescan every brain each tick).
//
// `fromOffset` (GEMRAL 26/10): byte offset of the line that starts THIS run's turn, as
// returned in `turnOffset` by a previous call. When given, only the bytes from there to
// EOF are read and parsed (this run's turn), instead of the whole multi-MB transcript of
// a resumed brain. Falls back to a full read if the slice no longer holds the turn.
export async function readAntigravityRunEntries(
  brainId: string,
  turnMarker: string,
  fromOffset = 0,
): Promise<{
  brainId: string;
  entries: AntigravityNormEntry[];
  reply: string;
  found: boolean;
  turnOffset: number;
  backgroundState: AntigravityTurnBackgroundState;
}> {
  if (!brainId) {
    return {
      brainId: "",
      entries: [],
      reply: "",
      found: false,
      turnOffset: 0,
      backgroundState: emptyAntigravityTurnBackgroundState(),
    };
  }
  const file = path.join(antigravityBrainRoot(), brainId, ".system_generated", "logs", "transcript.jsonl");
  try {
    if (fromOffset > 0) {
      const slice = await readFrom(file, fromOffset);
      if (slice !== null) {
        const r = parseAntigravityRunEntries(slice, turnMarker);
        if (r.found) return { brainId, entries: r.entries, reply: r.reply, found: true, turnOffset: fromOffset, backgroundState: r.backgroundState };
      }
    }
    const buf = await fs.readFile(file);
    const r = parseAntigravityRunEntries(buf.toString("utf8"), turnMarker);
    return {
      brainId,
      entries: r.entries,
      reply: r.reply,
      found: r.found,
      turnOffset: r.found ? turnLineOffset(buf, turnMarker) : 0,
      backgroundState: r.backgroundState,
    };
  } catch {
    return {
      brainId: "",
      entries: [],
      reply: "",
      found: false,
      turnOffset: 0,
      backgroundState: emptyAntigravityTurnBackgroundState(),
    };
  }
}

/** Bytes from `offset` to EOF as utf8, or null when the file is not longer than `offset`. */
async function readFrom(file: string, offset: number): Promise<string | null> {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    if (size <= offset) return null;
    const buf = Buffer.alloc(size - offset);
    await fh.read(buf, 0, buf.length, offset);
    return buf.toString("utf8");
  } finally {
    await fh.close();
  }
}

/** Start of the line holding the first occurrence of `turnMarker` (unique per run). */
export function turnLineOffset(buf: Buffer, turnMarker: string): number {
  const idx = buf.indexOf(turnMarker);
  if (idx < 0) return 0;
  const nl = buf.lastIndexOf(0x0a, idx);
  return nl < 0 ? 0 : nl + 1;
}

function antigravityBrainRoot(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
}

// CRITICAL (verified 2026-06-16): agy `-p --conversation <id>` does NOT honour the
// id we pass when that brain does NOT exist — it silently CREATES a brand-new brain
// with ITS OWN auto-generated id and runs there. So reading the transcript at the
// id we passed returns empty. Instead we SCAN the brain dirs (newest first) and find
// the brain whose transcript's USER_INPUT contains THIS run's turnMarker → that is
// the real brain agy used. Returns the real brain id + the reply so the caller can
// persist the correct id for the next resume.
export async function findAntigravityReplyByTurnMarker(
  turnMarker: string,
  opts: { attempts?: number; delayMs?: number; scanLimit?: number } = {},
): Promise<{ brainId: string; reply: string; found: boolean }> {
  if (!turnMarker) return { brainId: "", reply: "", found: false };
  const attempts = opts.attempts ?? 8;
  const delayMs = opts.delayMs ?? 700;
  const scanLimit = opts.scanLimit ?? 25;
  const root = antigravityBrainRoot();

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      // sort by transcript mtime desc (newest brains first) — the run that just
      // finished is almost certainly at/near the top.
      const withMtime: Array<{ name: string; mtime: number }> = [];
      for (const name of dirs) {
        try {
          const st = await fs.stat(path.join(root, name, ".system_generated", "logs", "transcript.jsonl"));
          withMtime.push({ name, mtime: st.mtimeMs });
        } catch {
          // no transcript — skip
        }
      }
      withMtime.sort((a, b) => b.mtime - a.mtime);
      for (const { name } of withMtime.slice(0, scanLimit)) {
        try {
          const buf = await fs.readFile(
            path.join(root, name, ".system_generated", "logs", "transcript.jsonl"),
          );
          if (!buf.includes(turnMarker)) continue;
          const slice = buf.subarray(turnLineOffset(buf, turnMarker)).toString("utf8");
          const result = parseReplyOnce(slice, turnMarker);
          if (result.found) return { brainId: name, reply: result.reply, found: true };
        } catch {
          // unreadable — skip
        }
      }
    } catch {
      // brain root missing — fall through to retry
    }
    if (attempt < attempts - 1) await sleep(delayMs);
  }
  return { brainId: "", reply: "", found: false };
}

export async function readAntigravityReplyFromTranscript(
  conversationId: string,
  turnMarker: string,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<{ reply: string; found: boolean }> {
  if (!conversationId) return { reply: "", found: false };
  const attempts = opts.attempts ?? 8;
  const delayMs = opts.delayMs ?? 700;
  const transcriptPath = antigravityTranscriptPath(conversationId);
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const buf = await fs.readFile(transcriptPath);
      const slice = turnMarker && buf.includes(turnMarker)
        ? buf.subarray(turnLineOffset(buf, turnMarker)).toString("utf8")
        : buf.toString("utf8");
      const result = parseReplyOnce(slice, turnMarker);
      if (result.found) return result;
    } catch {
      // transcript not written yet — fall through to retry.
    }
    if (attempt < attempts - 1) await sleep(delayMs);
  }
  return { reply: "", found: false };
}

export async function readAntigravityTranscriptUsage(
  conversationId: string,
  fromOffset = 0,
): Promise<{ usage: AntigravityUsage; costUsd: number | null }> {
  const usage: AntigravityUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let costUsd: number | null = null;
  if (!conversationId) return { usage, costUsd };
  const file = antigravityTranscriptPath(conversationId);
  try {
    let raw: string | null = null;
    if (fromOffset > 0) {
      raw = await readFrom(file, fromOffset);
    }
    if (raw === null) {
      raw = await fs.readFile(file, "utf8");
    }
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!line.includes("usage") && !line.includes("cost")) continue;
      const event = parseJson(line);
      if (!event) continue;
      if (event.usage || event.usageMetadata) {
        accumulateUsage(usage, event.usage ?? event.usageMetadata);
      }
      const cost = asNumber(
        event.total_cost_usd,
        asNumber(event.cost_usd, asNumber(event.cost, Number.NaN)),
      );
      if (Number.isFinite(cost) && cost > 0) costUsd = (costUsd ?? 0) + cost;
    }
  } catch {
    // transcript missing/unreadable — usage stays zero (optional).
  }
  return { usage, costUsd };
}

// ── Error / auth / quota detection (text-based, provider-agnostic enough) ────
// agy auth + quota errors surface as plain text on stdout/stderr.

const AUTH_REQUIRED_RE =
  /(?:not\s+authenticated|please\s+authenticate|authentication\s+required|unauthorized|invalid\s+credentials|not\s+logged\s+in|login\s+required|consent\s+could\s+not\s+be\s+obtained|invalid\s+authorization\s+code|requires\s+authentication)/i;
// `credits balance is too low` = Gemini 3.8 Flash prepaid-credit wall (GEM-1178: 8 runs of 5
// agents failed 02:30-03:50 on 03/10, window reopened by itself; no 429/quota word in the line).
const QUOTA_EXHAUSTED_RE =
  /(?:resource_exhausted|quota|rate[-\s]?limit|too many requests|\b429\b|billing details|no capacity available|usage limit|credits? balance (?:is )?too low)/i;
// agy's streaming link to its agent dropped mid-response ("the connection to the agent
// was interrupted … subscriber fell behind updates, stalled for 10s"). Same prompt
// succeeds on a fresh run minutes later (GEM-1017: 11 runs/day by 27/09).
const TRANSIENT_DISCONNECT_RE =
  /(?:connection to the agent was interrupted|subscriber fell behind updates|stalled for \d+s)/i;
// GEM-2818 (27/11/2026): agy kiểm tài khoản với Google TRƯỚC khi gọi model (oauth2/userinfo, ảnh đại diện,
// loadCodeAssist). Đo 60 ngày: 14 lượt `adapter_failed` — 9 lỗi 5xx (`UNAVAILABLE (code 503)`, `code 502`,
// `500 Internal Server Error`), 2 `…/userinfo": EOF`, 2 `dial tcp …: connectex`; 0 lượt 4xx. Cùng lớp với
// đứt luồng: lỗi phía mạng/Google, lượt mới chạy được. 4xx (401/403) là lỗi tài khoản thật → KHÔNG nhận.
const ELIGIBILITY_TRANSIENT_RE =
  /Eligibility check failed:.*(?:\(code 5\d\d\)|\b5\d\d (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b|\bUNAVAILABLE\b|:\s*EOF\b|connection reset|i\/o timeout|TLS handshake timeout|\bdial tcp\b|\bconnectex\b)/i;
const ELIGIBILITY_CLIENT_ERROR_RE = /\(code 4\d\d\)|\b4\d\d (?:Unauthorized|Forbidden|Bad Request|Not Found)\b|PERMISSION_DENIED|UNAUTHENTICATED/i;
// GEM-2887 (28/11/2026): agy đứt stream/HTTP2/TLS giữa lượt với AGY_ERROR retryable hoặc thông báo
// mạng (9a085424/1dc339bc stream idle timeout, 70626eb4 http2 GOAWAY, 26b9cb37 TLS handshake timeout).
const AGENT_EXECUTOR_TRANSIENT_RE =
  /(?:stream idle timeout\b.*context deadline exceeded|http2:\s*server sent GOAWAY|network issue connecting to the server|net\/http:\s*TLS handshake timeout|"status"\s*:\s*"DEADLINE_EXCEEDED"[^}]*"retryable"\s*:\s*true)/i;

function isTransientDisconnectLine(line: string): boolean {
  if (TRANSIENT_DISCONNECT_RE.test(line)) return true;
  if (AGENT_EXECUTOR_TRANSIENT_RE.test(line) && !ELIGIBILITY_CLIENT_ERROR_RE.test(line)) return true;
  return ELIGIBILITY_TRANSIENT_RE.test(line) && !ELIGIBILITY_CLIENT_ERROR_RE.test(line);
}

function scanLines(stdout: string, stderr: string): string[] {
  return `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function detectAntigravityAuthRequired(input: {
  stdout: string;
  stderr: string;
}): { requiresAuth: boolean } {
  const requiresAuth = scanLines(input.stdout, input.stderr).some((line) => AUTH_REQUIRED_RE.test(line));
  return { requiresAuth };
}

// Quota is read from agy's STDERR only. stdout carries the run transcript (the
// agent's own prose + tool output as JSONL) — an agent that WRITES "Reddit rate
// limit 45s" or "quota target caps" is not out of quota. Scanning stdout marked
// 71/78 exit-0 successful runs as antigravity_quota_exhausted (GEM-1004, measured
// 26/09); every real hit (7/7) was an stderr line `error: RESOURCE_EXHAUSTED
// (code 429)`. `stdout` stays in the signature for caller compatibility.
export function detectAntigravityQuotaExhausted(input: {
  stdout: string;
  stderr: string;
}): { exhausted: boolean } {
  const exhausted = scanLines("", input.stderr)
    .filter((line) => !line.startsWith("[paperclip]"))
    .some((line) => QUOTA_EXHAUSTED_RE.test(line));
  return { exhausted };
}

/** STDERR-only, like quota: stdout is the agent's own transcript prose. */
export function detectAntigravityTransientDisconnect(input: { stderr: string }): { transient: boolean } {
  const transient = scanLines("", input.stderr)
    .filter((line) => !line.startsWith("[paperclip]"))
    .some(isTransientDisconnectLine);
  return { transient };
}

// GEM-1741 (31/10/2026): agy ≥1.4.9 (lần đầu 29/10 00:25, 0 lần trong log 22–28/10) đôi khi chết
// ngay bước tuần tự hoá trajectory đầu tiên của cascade: "maxMessageTokens must be positive, got 0"
// (agentexecutor.go:387, binary Google). Đo 7 ngày: 4/371 lượt agy; trajectory cho thấy lỗi nổ TRƯỚC
// khi gọi model hay chạy công cụ (0 token, 0 tool) và lượt kế tiếp trên CÙNG phiên luôn chạy được.
const ZERO_TOKEN_BUDGET_RE = /serializing trajectory: maxMessageTokens must be positive, got 0/i;

/** STDERR-only: agy hỏng trước khi làm gì (ngân sách token = 0) → chạy lại an toàn cùng model/phiên. */
export function detectAntigravityZeroTokenBudget(input: { stderr: string }): { zeroBudget: boolean } {
  const zeroBudget = scanLines("", input.stderr)
    .filter((line) => !line.startsWith("[paperclip]"))
    .some((line) => ZERO_TOKEN_BUDGET_RE.test(line));
  return { zeroBudget };
}

// GEM-2389 (18/11/2026): máy chủ Google trả về mã hội thoại rỗng lúc agy mở hội thoại —
// `error: failed to start conversation: backend returned an empty conversation id` (stderr 1 dòng,
// exit ≠ 0, chưa gọi model). Đo 14 ngày: 6 lượt failed (17/11 11:59 → 18/11 11:38 giờ VN), 6/6 lượt kế
// tiếp cùng agent chạy được → lỗi tạm phía máy chủ, chạy lại an toàn cùng model/tài khoản/phiên.
const EMPTY_CONVERSATION_ID_RE = /failed to start conversation:.*empty conversation id/i;

/** STDERR-only: agy không mở được hội thoại vì máy chủ trả mã rỗng → lỗi tạm, chạy lại 1 lần. */
export function detectAntigravityEmptyConversationId(input: { stderr?: string | null }): {
  emptyConversationId: boolean;
} {
  const emptyConversationId = scanLines("", input.stderr ?? "")
    .filter((line) => !line.startsWith("[paperclip]"))
    .some((line) => EMPTY_CONVERSATION_ID_RE.test(line));
  return { emptyConversationId };
}

// GEM-2265 (15/11/2026): Google khoá tài khoản — `PERMISSION_DENIED (code 403): This service has been
// disabled in this account for violation of Terms of Service. Please submit an appeal…`. Đo 15/11: 44 lượt
// của 14 agent (08:56→13:05) trên jesspham9378@, bị ghi `adapter_failed` chung chung. KHÁC hết quota: không
// có giờ hồi, chạy lại vô ích, xoay hàng loạt sang tài khoản khác có rủi ro khoá dây chuyền.
const ACCOUNT_DISABLED_RE =
  /(?:service has been disabled in this account|violation of terms of service|submit an appeal to continue)/i;

/** STDERR-only: tài khoản Google đang dùng bị khoá vì vi phạm Điều khoản dịch vụ. */
export function detectAntigravityAccountDisabled(input: { stderr?: string | null }): {
  disabled: boolean;
  line: string | null;
} {
  const line =
    scanLines("", input.stderr ?? "")
      .filter((l) => !l.startsWith("[paperclip]"))
      .find((l) => ACCOUNT_DISABLED_RE.test(l)) ?? null;
  return { disabled: line !== null, line };
}

// GEM-3488 (06/12/2026): Google đòi xác minh tài khoản — `Eligibility check failed: Your current account is not
// eligible for Antigravity. Verify your account to continue.` + link `accounts.google.com … flowName=GlifWebSignIn`.
// Đo 05/12 14:31–14:32: 3 lượt (Gem Kỹ Sư ×1, Gem Kỹ Sư 2 ×2) trên maow390@ (log `cli-20261205_1431*.log`), bị ghi
// `adapter_failed`. KHÁC lỗi 5xx/EOF (ELIGIBILITY_TRANSIENT_RE): chạy lại CÙNG tài khoản vẫn hỏng tới khi chủ tài
// khoản đăng nhập xác minh trên trình duyệt. KHÁC khoá ToS: tài khoản còn dùng được sau khi xác minh.
const ACCOUNT_NEEDS_VERIFICATION_RE =
  /(?:not eligible for Antigravity|verify your account to continue|verify your account in your browser)/i;

/** STDERR-only: tài khoản Google đang dùng bị đòi xác minh trên trình duyệt trước khi dùng tiếp Antigravity. */
export function detectAntigravityAccountNeedsVerification(input: { stderr?: string | null }): {
  needsVerification: boolean;
  line: string | null;
} {
  const line =
    scanLines("", input.stderr ?? "")
      .filter((l) => !l.startsWith("[paperclip]"))
      .find((l) => ACCOUNT_NEEDS_VERIFICATION_RE.test(l)) ?? null;
  return { needsVerification: line !== null, line };
}

/** Lượt chạy hỏng vì hết credits/quota (stderr) và KHÔNG phải lỗi đăng nhập → đáng thử model kế. */
export function shouldAntigravityFallback(input: { stdout?: string; stderr: string }): boolean {
  if (detectAntigravityAccountDisabled({ stderr: input.stderr }).disabled) return false;
  if (detectAntigravityAccountNeedsVerification({ stderr: input.stderr }).needsVerification) return false;
  if (!detectAntigravityQuotaExhausted({ stdout: "", stderr: input.stderr }).exhausted) return false;
  return !detectAntigravityAuthRequired({ stdout: "", stderr: input.stderr }).requiresAuth;
}

// GEM-1763 (01/11/2026): agy từ chối model ngay lúc khởi động — `invalid model selection
// (--model "X" …): model X is not recognized as a known model or custom model in settings`.
// Đo 01/11 trên ~700 log agy 20/10→01/11: lỗi CHẶN lượt chỉ xảy ra khi tài khoản Google đang
// active là gói PRO + model chỉ có ở gói ULTRA (Gemini 4 Argon) — 3/3 lượt; tài khoản ULTRA
// chạy Argon 134 lượt không hỏng lượt nào. Tức là danh sách model phụ thuộc gói tài khoản.
const MODEL_NOT_AVAILABLE_RE =
  /invalid model selection \(--model "([^"]+)"[^)]*\):[^\n]*not recognized as a known model/i;

/** agy từ chối model vì không có trong danh sách model của tài khoản đang đăng nhập. */
export function detectAntigravityModelNotAvailable(input: { stderr?: string | null }): {
  notAvailable: boolean;
  model: string | null;
} {
  const lines = scanLines("", input.stderr ?? "").filter((line) => !line.startsWith("[paperclip]"));
  for (const line of lines) {
    const m = MODEL_NOT_AVAILABLE_RE.exec(line);
    if (m) return { notAvailable: true, model: m[1] ?? null };
  }
  return { notAvailable: false, model: null };
}

// GEM-2887 (28/11/2026): lỗi HTTP 400/404 chung giữa hội thoại (13250442 INVALID_ARGUMENT,
// 0cd3d78c NOT_FOUND) làm kẹt session hiện tại nhưng lượt mới chạy được ngay. Loại trừ lỗi
// schema tĩnh (GenerateContentRequest.tools / function_declarations / cannot be empty).
const INVALID_REQUEST_GENERIC_RE =
  /(?:INVALID_ARGUMENT\s*\(code 400\):\s*Request contains an invalid argument\b|NOT_FOUND\s*\(code 404\):\s*Requested entity was not found\b)/i;
const STATIC_SCHEMA_ERROR_RE =
  /(?:GenerateContentRequest\.tools|function_declarations|cannot be empty)/i;

export function detectAntigravityInvalidRequest(input: { stderr?: string | null }): {
  invalidRequest: boolean;
  line: string | null;
} {
  const lines = scanLines("", input.stderr ?? "").filter((line) => !line.startsWith("[paperclip]"));
  if (lines.some((line) => STATIC_SCHEMA_ERROR_RE.test(line))) {
    return { invalidRequest: false, line: null };
  }
  const line = lines.find((l) => INVALID_REQUEST_GENERIC_RE.test(l)) ?? null;
  return { invalidRequest: line !== null, line };
}

export async function inspectAntigravityRunState(
  turnMarker: string,
  opts: { knownBrainId?: string | null; modifiedSinceMs?: number } = {},
): Promise<{
  found: boolean;
  brainId: string;
  lastEntryKind: AntigravityNormEntry["agyKind"] | null;
  lastActivityMs: number | null;
  reply: string;
  unfinishedStepsCount: number;
  unfinishedBackgroundTasksCount: number;
  unfinishedBackgroundTaskIds: string[];
  unfinishedBackgroundReason: string | null;
}> {
  try {
    const res = await findAntigravityRunByTurnMarker(turnMarker, {
      attempts: 1,
      delayMs: 0,
      scanLimit: 25,
      modifiedSinceMs: opts.modifiedSinceMs,
      knownBrainId: opts.knownBrainId || undefined,
    });
    if (!res.found) {
      return {
        found: false,
        brainId: "",
        lastEntryKind: null,
        lastActivityMs: null,
        reply: "",
        unfinishedStepsCount: 0,
        unfinishedBackgroundTasksCount: 0,
        unfinishedBackgroundTaskIds: [],
        unfinishedBackgroundReason: null,
      };
    }
    let lastActivityMs: number | null = null;
    if (res.brainId) {
      try {
        const st = await fs.stat(antigravityTranscriptPath(res.brainId));
        lastActivityMs = st.mtimeMs;
      } catch {
        // ignore stat errors
      }
    }
    const last = res.entries.length > 0 ? res.entries[res.entries.length - 1] : null;
    const unfinishedBg = detectAntigravityUnfinishedBackgroundTurn({
      proseReply: res.reply,
      entries: res.entries,
      backgroundState: res.backgroundState,
    });
    return {
      found: true,
      brainId: res.brainId,
      lastEntryKind: last?.agyKind ?? null,
      lastActivityMs,
      reply: res.reply,
      unfinishedStepsCount: getAntigravityLastStepsProgress(res.entries).unfinished,
      unfinishedBackgroundTasksCount: res.backgroundState.unfinishedCommandTasks.length,
      unfinishedBackgroundTaskIds: res.backgroundState.unfinishedCommandTasks.map((t) => t.taskId),
      unfinishedBackgroundReason: unfinishedBg.unfinished ? unfinishedBg.reason : null,
    };
  } catch {
    return {
      found: false,
      brainId: "",
      lastEntryKind: null,
      lastActivityMs: null,
      reply: "",
      unfinishedStepsCount: 0,
      unfinishedBackgroundTasksCount: 0,
      unfinishedBackgroundTaskIds: [],
      unfinishedBackgroundReason: null,
    };
  }
}
