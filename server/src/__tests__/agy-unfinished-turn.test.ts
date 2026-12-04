import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  countAntigravityActionCalls,
  countAntigravityMutationCalls,
  detectAntigravityUnfinishedBackgroundTurn,
  getAntigravityLastStepsProgress,
  hasAntigravityUnfinishedSteps,
  isAntigravityNoProseUnfinishedSteps,
  isAntigravityUnfinishedPromise,
  isAntigravityWaitPromise,
  parseAntigravityRunEntries,
  summarizeAntigravityWork,
} from "@paperclipai/adapter-antigravity-local/server";
import { planQuotaRetry, TRANSIENT_RETRY_ERROR_CODES } from "../services/quota-retry.js";

// GEM-1307 tái phát 22/10 — run 2f7855e4 (Kiểm Định UX, 05:50): read_file ×24,
// run_command ×23 (grep / Test-Path / eslint — chỉ đo), manage_task ×9 status;
// reply ends "Bây giờ em tiến hành tự sửa từng file…" → status succeeded, 0 file ghi.
const tc = (name: string) => ({ agyKind: "tool_call" as const, name, input: {} });
const run2f7855e4 = [
  ...Array.from({ length: 24 }, () => tc("read_file")),
  ...Array.from({ length: 23 }, () => tc("run_command")),
  ...Array.from({ length: 9 }, () => tc("manage_task")),
];
const reply2f7855e4 =
  "## 🔒 Bảng Giao Kèo Số (SPEC-LOCK)\n\n| # | Ràng Buộc |\n|---|---|\n| 1 | … |\n\n---\n\n" +
  "Bây giờ em tiến hành tự sửa từng file trong danh sách giao kèo ạ.\n";

describe("antigravity_unfinished_turn", () => {
  it("run 2f7855e4: lọt no_action (có run_command) nhưng bị bắt bởi nhánh mới", () => {
    expect(countAntigravityActionCalls(run2f7855e4)).toBeGreaterThan(0);
    expect(countAntigravityMutationCalls(run2f7855e4)).toBe(0);
    expect(isAntigravityUnfinishedPromise(reply2f7855e4)).toBe(true);
  });

  it("read_file là tool chỉ-đọc (agy ≥1.4)", () => {
    expect(countAntigravityActionCalls([tc("read_file"), tc("view_file")])).toBe(0);
  });

  it("có tool ghi file / MCP → không phải lượt bỏ dở", () => {
    for (const n of ["write_file", "write_to_file", "replace_file_content", "edit_file", "call_mcp_tool", "mcp_supabase_execute_sql"]) {
      expect(countAntigravityMutationCalls([tc(n)])).toBe(1);
    }
    expect(countAntigravityMutationCalls([tc("run_command"), tc("read_file"), tc("schedule")])).toBe(0);
  });

  it("câu hứa chỉ tính ở đoạn CUỐI — kế hoạch giữa bài rồi báo xong thì không bắt", () => {
    expect(
      isAntigravityUnfinishedPromise("Bây giờ em tiến hành sửa 3 file.\n\n✅ Đã sửa xong 3 file, commit abc123 ạ."),
    ).toBe(false);
    expect(isAntigravityUnfinishedPromise("Em xin phép thoát sạch phiên heartbeat này ạ!")).toBe(false);
    expect(isAntigravityUnfinishedPromise("")).toBe(false);
    expect(isAntigravityUnfinishedPromise(null)).toBe(false);
  });

  it("nhận diện câu hứa tiếng Việt + tiếng Anh", () => {
    expect(isAntigravityUnfinishedPromise("Tiếp theo em sẽ bắt đầu chạy Pha 1 ạ.")).toBe(true);
    expect(isAntigravityUnfinishedPromise("Now I'll proceed to fix each file.")).toBe(true);
    expect(isAntigravityUnfinishedPromise("Let me start with the first file.")).toBe(true);
  });

  it("04/11 run 0bf866b4: mốc giờ đứng sau + động từ 'thực thi'", () => {
    expect(isAntigravityUnfinishedPromise("| 13 | … |\n\n---\n\nDạ em bắt đầu thực thi Slot S1 ngay bây giờ ạ!")).toBe(true);
    expect(isAntigravityUnfinishedPromise("--- Dạ em bắt đầu thực thi chu trình theo bảng SPEC-LOCK trên ạ!")).toBe(true);
    expect(isAntigravityUnfinishedPromise("Em đã bắt đầu thực thi lúc 10:10 và xong cả 13 bước, commit abc123 ạ.")).toBe(false);
  });

  it("mã mới được thử lại ngắn như no_action", () => {
    expect(TRANSIENT_RETRY_ERROR_CODES.has("antigravity_unfinished_turn")).toBe(true);
    const base = { runId: "2f7855e4", issueId: null, fromTimer: true, now: new Date("2026-10-21T22:50:00Z"), random: () => 0 };
    const plan = planQuotaRetry({ ...base, errorCode: "antigravity_unfinished_turn", priorAttempts: 0 });
    expect(plan).not.toBeNull();
    expect(new Date(plan!.retryAt).getTime() - base.now.getTime()).toBe(10 * 60_000);
  });
});

// GEM-2381 — agent ĐÃ sửa file rồi đẩy lệnh kiểm tra ra nền, kết thúc lượt bằng câu tiến độ.
// agy -p không gọi lại model khi lệnh xong → mất phần build/đối chiếu/báo cáo, run vẫn "succeeded".
describe("antigravity_unfinished_turn — câu chờ lệnh nền (GEM-2381)", () => {
  it("17/11 run d0a25d20 (mất báo cáo S3) + 16/11 run 268a25e0", () => {
    expect(isAntigravityWaitPromise(
      "Đang chạy bộ kiểm tra tổng hợp (ESLint, i18n, hardcoded-text ratchet, grid/hooks audit và Vitest S3) cho 3 trang Web Admin; em sẽ xử lý bước build và đối chiếu ngay khi lệnh hoàn tất ạ.",
    )).toBe(true);
    expect(isAntigravityWaitPromise(
      "Đang chạy lại kiểm tra AST, ESLint, i18n và bộ kiểm thử hồi quy Vitest sau khi sửa xong cụm S1 ạ.",
    )).toBe(true);
    expect(isAntigravityWaitPromise("Running the full test suite now.")).toBe(true);
    expect(isAntigravityWaitPromise("I'll compare the output once the build finishes.")).toBe(true);
  });

  it("báo cáo xong việc (kể cả có đẩy nền) KHÔNG bị bắt", () => {
    // Đuôi báo cáo thật của 2 lượt thành công cùng agent (17/11 S1, S2) và lượt bị reap nhưng báo đủ.
    expect(isAntigravityWaitPromise(
      "- **Hồ sơ và đẩy mã nguồn:** Em đã đăng ký mã cải tiến `UX-1117-S2-01-5c38ef` (`done`), commit (`aef1fcc5b7`), khởi chạy đẩy 6 commit qua `push_via_worktree.py`.\n\n**Đề xuất bước tiếp theo:** ở ca S3 kế tiếp em sẽ rà soát cụm màn hình Admin ạ.",
    )).toBe(false);
    expect(isAntigravityWaitPromise(
      "Em đã phát hiện `.git/index.lock` chỉ là khóa tạm thời nên đã khởi chạy lại bước commit báo cáo kèm `--wait` ạ.",
    )).toBe(false);
    expect(isAntigravityWaitPromise("Em đang chạy rất ổn.\n\n✅ Đã xong 3 file, commit abc123 ạ.")).toBe(false);
    expect(isAntigravityWaitPromise("Em xin phép thoát sạch phiên heartbeat này ạ!")).toBe(false);
    expect(isAntigravityWaitPromise("Dừng khi lệnh chưa chạy là đúng thiết kế, kết quả đã ghi ở trên ạ.")).toBe(false);
    expect(isAntigravityWaitPromise("")).toBe(false);
    expect(isAntigravityWaitPromise(null)).toBe(false);
  });
});

// GEM-3304 — lượt agy dừng giữa kế hoạch, không có lời kết prose, update_steps cuối còn in_progress/pending.
describe("antigravity_unfinished_turn — không lời kết + update_steps còn dở (GEM-3304)", () => {
  const stepsA8aa8cef = JSON.stringify([
    { status: "done", title: "Checkout GEM-3278 và khoá SPEC-LOCK" },
    { status: "done", title: "Mở rộng fund_accounts_io.py (CAS + W1-W4 + selftest)" },
    { status: "in_progress", title: "Chuyển fund_partner_mail.py sang CAS" },
    { status: "pending", title: "Chuyển fund_inquiry_ops.py sang CAS" },
    { status: "pending", title: "Chuyển autonomous_kpi_scout.py sang CAS 2 pha" },
    { status: "pending", title: "Gia cố §6.5, evolution-log và MEMORY.md" },
    { status: "pending", title: "Chạy toàn bộ verify và rà tay thủ công" },
    { status: "pending", title: "Commit atomic, push và đóng vé GEM-3278" },
  ]);

  const steps0cb0940b = JSON.stringify([
    { status: "in_progress", title: "Checkout GEM-2956 và khóa SPEC-LOCK" },
    { status: "pending", title: "Sửa command-antigravity và auto-skill v2.9.2" },
    { status: "pending", title: "Sửa edge-physical-feed qua db_ticker()" },
    { status: "pending", title: "Sửa pinterest-pipeline PB22 và selftest" },
    { status: "pending", title: "Kiểm tra và gia cố yinyang-keywords-seo K6" },
    { status: "pending", title: "Rà tay và chạy toàn bộ verify SAU gia cố" },
    { status: "pending", title: "Commit pathspec và đẩy qua push_via_worktree" },
    { status: "pending", title: "Ghi state, memory và đóng GEM-2956" },
  ]);

  it("không lời kết + còn bước dở (a8aa8cef & 0cb0940b) -> lỗi và summary không nói 'đã hoàn thành'", () => {
    const entriesA8 = [
      tc("read_file"),
      { agyKind: "tool_call" as const, name: "update_steps", input: { steps: stepsA8aa8cef } },
      tc("edit_file"),
    ];
    expect(hasAntigravityUnfinishedSteps(entriesA8)).toBe(true);
    expect(isAntigravityNoProseUnfinishedSteps({ proseReply: "", entries: entriesA8 })).toBe(true);
    const pA8 = getAntigravityLastStepsProgress(entriesA8);
    expect(pA8).toMatchObject({ hasSteps: true, total: 8, done: 2, inProgress: 1, pending: 5, unfinished: 6 });
    const summaryA8 = summarizeAntigravityWork(entriesA8);
    expect(summaryA8).not.toContain("đã hoàn thành");
    expect(summaryA8).toContain("1 bước đang làm");
    expect(summaryA8).toContain("5 bước chưa làm");

    const entries0c = [
      { agyKind: "tool_call" as const, name: "update_steps", input: { steps: steps0cb0940b } },
      tc("write_file"),
    ];
    expect(isAntigravityNoProseUnfinishedSteps({ proseReply: null, entries: entries0c })).toBe(true);
    expect(summarizeAntigravityWork(entries0c)).not.toContain("đã hoàn thành");

    // Hỗ trợ cả dạng input.steps là mảng JS trực tiếp
    const entriesArr = [
      {
        agyKind: "tool_call" as const,
        name: "update_steps",
        input: { steps: [{ status: "done", title: "B1" }, { status: "pending", title: "B2" }] },
      },
    ];
    expect(isAntigravityNoProseUnfinishedSteps({ proseReply: "", entries: entriesArr })).toBe(true);
  });

  it("không lời kết + mọi bước xong -> thành công và giữ 'đã hoàn thành'", () => {
    const entries = [
      { agyKind: "tool_call" as const, name: "update_steps", input: { steps: stepsA8aa8cef } },
      tc("edit_file"),
      {
        agyKind: "tool_call" as const,
        name: "update_steps",
        input: {
          steps: JSON.stringify([
            { status: "done", title: "B1" },
            { status: "skipped", title: "B2" },
            { status: "failed", title: "B3" },
          ]),
        },
      },
    ];
    expect(hasAntigravityUnfinishedSteps(entries)).toBe(false);
    expect(isAntigravityNoProseUnfinishedSteps({ proseReply: "", entries })).toBe(false);
    expect(summarizeAntigravityWork(entries)).toContain("đã hoàn thành");
  });

  it("không lời kết + không dùng update_steps -> giữ hành vi cũ", () => {
    const entries = [tc("read_file"), tc("edit_file")];
    expect(getAntigravityLastStepsProgress(entries).hasSteps).toBe(false);
    expect(isAntigravityNoProseUnfinishedSteps({ proseReply: "", entries })).toBe(false);
    expect(summarizeAntigravityWork(entries)).toContain("đã hoàn thành");
  });

  it("có lời kết prose + update_steps còn dở -> không bắt oan", () => {
    const entries = [{ agyKind: "tool_call" as const, name: "update_steps", input: { steps: stepsA8aa8cef } }];
    expect(isAntigravityNoProseUnfinishedSteps({ proseReply: "Đã hoàn tất xử lý và báo cáo ạ.", entries })).toBe(false);
  });

  it("update_steps JSON hỏng / mảng rỗng -> không throw và không ghi đè state hợp lệ trước đó", () => {
    const entries = [
      { agyKind: "tool_call" as const, name: "update_steps", input: { steps: stepsA8aa8cef } },
      { agyKind: "tool_call" as const, name: "update_steps", input: { steps: "{bad json" } },
    ];
    expect(hasAntigravityUnfinishedSteps(entries)).toBe(true);

    const emptyEntries = [{ agyKind: "tool_call" as const, name: "update_steps", input: { steps: "[]" } }];
    expect(hasAntigravityUnfinishedSteps(emptyEntries)).toBe(false);
  });

  it("execute.ts nối nhánh isAntigravityNoProseUnfinishedSteps -> antigravity_unfinished_turn", () => {
    const execSrc = readFileSync(
      resolve(__dirname, "../../..", "packages/adapters/antigravity-local/src/server/execute.ts"),
      "utf8",
    );
    expect(execSrc).toMatch(/isAntigravityNoProseUnfinishedSteps\(\{\s*proseReply,\s*entries:\s*detected\.entries\s*\}\)/);
    expect(execSrc).toMatch(/detectAntigravityUnfinishedBackgroundTurn\(/);
  });
});

// GEM-3367 (04/12/2026) — mở rộng GEM-3304: bắt lượt có lời văn cuối nhưng còn lệnh nền chưa xong,
// ưu tiên đọc trạng thái tác vụ nền trong brain/transcript agy (không đoán bừa bằng từ khoá).
describe("antigravity_unfinished_turn — lời văn cuối + lệnh nền chưa xong (GEM-3367)", () => {
  it("ca thật 9509432a (jennie-shorts): quên phát tool_call ở lượt cuối và viết chờ kết thúc rồi sẽ tiếp tục", () => {
    const marker = "agy_prompt_9509432a-d8d6-412d-a91a-6fc5c91b8d71.md";
    const raw = [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: marker }),
      JSON.stringify({
        step_index: 111,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "edit_file", args: { Path: "scripts/facebook_bulk_reel_schedule.py" } }],
        content: "",
      }),
      JSON.stringify({
        step_index: 112,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Applied 5 edits (5 replacements) in scripts/facebook_bulk_reel_schedule.py.",
      }),
      JSON.stringify({
        step_index: 115,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [],
        content:
          "Đã kiểm tra ảnh thu nhỏ tiếng Anh cho cả 2 video (`n0vGktDVLcI/en.jpg` và `ku7v_xKFcWI/en.jpg`).\n\n" +
          "Đã tìm ra nguyên nhân gốc lỗi `fb_profile` tại lượt trước.\n\n" +
          "Hiện đang chạy `jennie_shorts.py retry --account fb_profile` và `jennie_shorts.py schedule --only fb_profile` ở nền để lên lịch nốt 2 slot `2026-12-09` trên trang cá nhân Jennie.Chờ kết thúc rồi sẽ tiếp tục `daily_collage.py post` và gắn 2 thumbnail tiếng Anh.",
      }),
      JSON.stringify({ step_index: 116, source: "USER_EXPLICIT", type: "USER_INPUT", content: "agy_prompt_7a297b42.md" }),
    ].join("\n");

    const parsed = parseAntigravityRunEntries(raw, marker);
    expect(parsed.found).toBe(true);
    expect(parsed.backgroundState.finalResponseToolCalls).toBe(0);
    const res = detectAntigravityUnfinishedBackgroundTurn({
      proseReply: parsed.reply,
      entries: parsed.entries,
      backgroundState: parsed.backgroundState,
    });
    expect(res.unfinished).toBe(true);
  });

  it("ca thật 7fae90cd (edge-predictive-researcher): push_detached running + update_steps 6/7 dở + đặt hẹn 20 giây", () => {
    const marker = "agy_prompt_7fae90cd-5acd-4381-94d3-4091d7215d8c.md";
    const steps7fae = JSON.stringify([
      { status: "done", title: "Checkout GEM-3315" },
      { status: "in_progress", title: "Đẩy bản định sẵn lên origin/main" },
      { status: "pending", title: "Chạy SP-REL1" },
      { status: "pending", title: "Chạy DC-PWR1" },
      { status: "pending", title: "Ghi báo cáo" },
      { status: "pending", title: "Cập nhật evolution-log" },
      { status: "pending", title: "Đóng vé" },
    ]);
    const raw = [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: marker }),
      JSON.stringify({
        step_index: 107,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "update_steps", args: { steps: steps7fae } }],
        content: "",
      }),
      JSON.stringify({
        step_index: 128,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: "Created At: 2026-12-04T06:32:07+07:00\nTool is running as a background task with task id: 3c65983e-ce82-4c50-8b6a-fce30ee199b8/task-128\nTask Description: selftest",
      }),
      JSON.stringify({
        step_index: 130,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: 'sender=3c65983e-ce82-4c50-8b6a-fce30ee199b8/task-128 content=Task id "3c65983e-ce82-4c50-8b6a-fce30ee199b8/task-128" finished with result: Command exited with code 0.',
      }),
      JSON.stringify({
        step_index: 131,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "Get-Content logs/push_detached/20261204-063154-e3a77dde0.json" } }],
        content: "",
      }),
      JSON.stringify({
        step_index: 132,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: 'Command exited with code 0.\n{\n "hashes": ["e3a77dde06cba4b57396632a3196f3a0f95b890c"],\n "status": "running",\n "pid": 48916\n}',
      }),
      JSON.stringify({
        step_index: 133,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [],
        content: "Lượt đẩy bản định sẵn `e3a77dde06` lên `origin/main` vẫn đang chạy (`pid=48916`). Tôi đặt hẹn 20 giây để chờ hoàn tất trước khi chạy nghiên cứu.",
      }),
    ].join("\n");

    const parsed = parseAntigravityRunEntries(raw, marker);
    expect(parsed.found).toBe(true);
    expect(parsed.backgroundState.unfinishedCommandTasks).toHaveLength(0);
    expect(parsed.backgroundState.lastToolObservedRunning).toBe(true);
    expect(parsed.backgroundState.lastToolRunningSignal).toBe("push_detached_running");

    const res = detectAntigravityUnfinishedBackgroundTurn({
      proseReply: parsed.reply,
      entries: parsed.entries,
      backgroundState: parsed.backgroundState,
    });
    expect(res.unfinished).toBe(true);
    expect(res.kind).toBe("corroborated_background_wait");
  });

  it("ca thật ccd26c5d / 3a50b131: tác vụ nền vẫn RUNNING trong brain (kể cả sau thông báo still running after 600s) -> bị bắt", () => {
    const marker = "agy_prompt_ccd26c5d.md";
    const raw = [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: marker }),
      JSON.stringify({
        step_index: 386,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: "Tool is running as a background task with task id: 71f54884-1b6e-4b6a-b01e-e007b45158e3/task-386\nTask Description: preview_public",
      }),
      JSON.stringify({
        step_index: 396,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "sender=71f54884-1b6e-4b6a-b01e-e007b45158e3/task-386 content=Background command is still running after 600s",
      }),
      JSON.stringify({
        step_index: 398,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Task: 71f54884-1b6e-4b6a-b01e-e007b45158e3/task-386\nStatus: RUNNING",
      }),
      JSON.stringify({
        step_index: 404,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [],
        content: "Lệnh chạy lại `preview_public` (`task-386`, PID `18392`) vẫn đang chạy tích cực, nên em tiếp tục chờ task hoàn tất trước khi chốt kết quả và ghi báo cáo.",
      }),
    ].join("\n");

    const parsed = parseAntigravityRunEntries(raw, marker);
    expect(parsed.backgroundState.unfinishedCommandTasks.map((t) => t.taskId)).toEqual([
      "71f54884-1b6e-4b6a-b01e-e007b45158e3/task-386",
    ]);
    const res = detectAntigravityUnfinishedBackgroundTurn({
      proseReply: parsed.reply,
      entries: parsed.entries,
      backgroundState: parsed.backgroundState,
    });
    expect(res.unfinished).toBe(true);
    expect(res.kind).toBe("active_background_task");
  });

  it("các lượt đã xong (timer tự huỷ, IsDaemon, đẩy nền hoàn tất, scheduledWakeAt, quên update_steps cuối) KHÔNG bị bắt nhầm", () => {
    const marker = "agy_prompt_done_run.md";
    const rawWithTimerAndDaemon = [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: marker }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "schedule", args: { DurationSeconds: 30, TimerCondition: "any" } }],
        content: "",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: "Tool is running as a background task with task id: aaa/task-2\nTask Description: Timer: 30s, Prompt: Check",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm run dev", IsDaemon: true } }],
        content: "",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: "Tool is running as a background task with task id: aaa/task-4\nTask Description: npm run dev",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [],
        content:
          "Đã hoàn tất đóng slot và commit `cd823246` (đang đẩy nền qua `push_via_worktree.py`). " +
          "Vé đã chuyển `backlog` với `scheduledWakeAt: 2026-12-04T17:00:00Z` để Wake 2 đo `P6=0/P7=0` và đóng `done` ạ.",
      }),
    ].join("\n");

    const parsed = parseAntigravityRunEntries(rawWithTimerAndDaemon, marker);
    expect(parsed.backgroundState.unfinishedCommandTasks).toHaveLength(0);
    expect(parsed.backgroundState.unfinishedTimerTasks).toHaveLength(1);
    expect(
      detectAntigravityUnfinishedBackgroundTurn({
        proseReply: parsed.reply,
        entries: parsed.entries,
        backgroundState: parsed.backgroundState,
      }).unfinished,
    ).toBe(false);

    for (const doneReply of [
      "Dạ `task-179` (`audit_all.py`) vừa hoàn tất với kết quả `✅ 9 detector OK` (exit 0) ạ.",
      "Đã commit `f25b821005` trên `main` (đang đẩy nền qua `push_via_worktree.py`); `pc.py read --issue GEM-3156` xác nhận `status=done`.",
      "Lệnh `git commit` gặp `.git/index.lock` từ tiến trình khác; nội dung bài và trạng thái `done_verified` đã hoàn tất trên production.",
      "Worker `safe_restart_paperclip.py` đang chờ; vé `GEM-3304` đã chuyển `backlog` với `scheduledWakeAt` để tự dậy đo `P6=0` và đóng `done` ạ.",
    ]) {
      expect(
        detectAntigravityUnfinishedBackgroundTurn({
          proseReply: doneReply,
          entries: [{ agyKind: "tool_call", name: "update_steps", input: { steps: [{ status: "in_progress", title: "B1" }] } }],
          backgroundState: null,
        }).unfinished,
      ).toBe(false);
    }
  });

  it("ca thật 3dc23be8: lệnh phụ ghi sổ cuối wake vẫn RUNNING nhưng model đã viết báo cáo hoàn tất và đóng vé -> KHÔNG bắt nhầm", () => {
    const marker = "agy_prompt_3dc23be8.md";
    const raw = [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: marker }),
      JSON.stringify({
        step_index: 113,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: "Tool is running as a background task with task id: 3f32c6c7-1487-4d4e-b72d-9edab6850660/task-113\nTask Description: append_today",
      }),
      JSON.stringify({
        step_index: 115,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Task: 3f32c6c7-1487-4d4e-b72d-9edab6850660/task-113\nStatus: RUNNING",
      }),
      JSON.stringify({
        step_index: 117,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [],
        content:
          "Em đã hoàn thành và đóng vé `GEM-3163` (`status=done`, commit `7453d685c5`, đang đẩy nền qua `push_via_worktree.py`) ạ.",
      }),
    ].join("\n");

    const parsed = parseAntigravityRunEntries(raw, marker);
    expect(parsed.backgroundState.unfinishedCommandTasks).toHaveLength(1);
    const res = detectAntigravityUnfinishedBackgroundTurn({
      proseReply: parsed.reply,
      entries: parsed.entries,
      backgroundState: parsed.backgroundState,
    });
    expect(res.unfinished).toBe(false);
  });

  it("lượt bị bắt chạy tiếp cùng agent, cùng model, có trần 2 lần qua planQuotaRetry", () => {
    const base = { runId: "9509432a", issueId: "issue-1", fromTimer: true, now: new Date("2026-12-04T00:00:00Z"), random: () => 0 };
    expect(planQuotaRetry({ ...base, errorCode: "antigravity_unfinished_turn", priorAttempts: 0 })?.attempt).toBe(1);
    expect(planQuotaRetry({ ...base, errorCode: "antigravity_unfinished_turn", priorAttempts: 1 })?.attempt).toBe(2);
    expect(planQuotaRetry({ ...base, errorCode: "antigravity_unfinished_turn", priorAttempts: 2 })).toBeNull();
  });
});
