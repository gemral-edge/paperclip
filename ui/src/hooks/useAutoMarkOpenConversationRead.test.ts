import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { shouldAutoMarkRead } from "./useAutoMarkOpenConversationRead";

// 05/12: tin mới vào chat ĐANG MỞ vẫn báo đỏ, chị phải bấm lại đúng dòng đó mới tắt.
describe("shouldAutoMarkRead", () => {
  const base = { selectedKey: "zalo:jennie:123", unreadCount: 2, visible: true, focused: true };

  it("chat đang mở, chị đang xem, có tin mới ⇒ đánh dấu đã đọc", () => {
    expect(shouldAutoMarkRead(base)).toBe(true);
  });

  it("không đánh dấu khi chị chưa thấy tin (tab ẩn / cửa sổ khác) hoặc không có gì để đánh dấu", () => {
    expect(shouldAutoMarkRead({ ...base, visible: false })).toBe(false);
    expect(shouldAutoMarkRead({ ...base, focused: false })).toBe(false);
    expect(shouldAutoMarkRead({ ...base, unreadCount: 0 })).toBe(false);
    expect(shouldAutoMarkRead({ ...base, selectedKey: null })).toBe(false);
  });

  it("Hộp thư thật sự gắn hook (không chỉ đánh dấu lúc bấm chọn)", () => {
    const src = readFileSync(resolve(__dirname, "../pages/channels/UnifiedInbox.tsx"), "utf8");
    expect(src).toMatch(/useAutoMarkOpenConversationRead\(\s*selected\?\.session_key/);
  });
});
