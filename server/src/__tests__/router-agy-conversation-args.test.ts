import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agyConversationArgs } from "../channels/router.js";

// 01/12: agy 1.5.20 thoát 1 với `error: conversation "<id>" not found` khi id lạ → CSKH
// (sales-closer Zalo, jennie-support FB) và Gem Master trả lời RỖNG 10/10 lượt từ 29/11.
describe("CSKH router chỉ truyền --conversation khi brain agy có thật", () => {
  it("khoá phiên khách (chưa có brain) → không truyền cờ, agy tự tạo brain mới", () => {
    expect(agyConversationArgs("zalo-personal-1784368397779:859:859", () => false)).toEqual([]);
    expect(agyConversationArgs("training:gem-master:gemmaster:4d5e", () => false)).toEqual([]);
  });

  it("brain có thật → giữ resume", () => {
    expect(agyConversationArgs("0026585f-0b8a-497d-9114-d3d1efc87aba", () => true)).toEqual([
      "--conversation",
      "0026585f-0b8a-497d-9114-d3d1efc87aba",
    ]);
  });

  it("id rỗng hoặc có ký tự đường dẫn → không bao giờ truyền", () => {
    expect(agyConversationArgs("  ", () => true)).toEqual([]);
    expect(agyConversationArgs("../x", () => true)).toEqual([]);
    expect(agyConversationArgs("a/b", () => true)).toEqual([]);
  });

  it("runViaAntigravity không còn truyền '--conversation', conversationId trần", () => {
    const src = readFileSync(resolve(__dirname, "../channels/router.ts"), "utf8");
    expect(src).not.toMatch(/'--conversation',\s*conversationId/);
    expect((src.match(/\.\.\.conversationArgs/g) ?? []).length).toBe(2);
  });
});
