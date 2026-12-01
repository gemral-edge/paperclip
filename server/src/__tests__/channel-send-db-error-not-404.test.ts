import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// 01/12: Supabase "fetch failed" lúc 14:55 → POST /send báo 'Kênh "zalo-personal-…" không tồn tại'
// dù kênh vẫn còn. Lỗi truy vấn phải ra 503 "thử lại", chỉ 0 row mới ra 404.
describe("channels/routes.ts phân biệt lỗi DB với kênh không có", () => {
  const src = readFileSync(resolve(__dirname, "../channels/routes.ts"), "utf8");

  it("POST /send đọc error và trả 503 trước nhánh 404", () => {
    const send = src.slice(src.indexOf("router.post('/send'"), src.indexOf("router.post('/send'") + 2500);
    expect(send).toMatch(/error:\s*instError/);
    expect(send).toMatch(/\.maybeSingle\(\)/);
    expect(send.indexOf("status(503)")).toBeGreaterThan(-1);
    expect(send.indexOf("status(503)")).toBeLessThan(send.indexOf("status(404)"));
  });

  it("GET /settings/:channelName không gộp error vào 404", () => {
    expect(src).not.toMatch(/if \(error \|\| !data\) \{\s*return res\.status\(404\)\.json\(\{ error: 'Channel not found' \}\)/);
  });
});
