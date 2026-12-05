import { describe, expect, it } from "vitest";
import { constants } from "node:os";
import { ensureNormalPriority } from "../services/process-priority.js";

const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL, PRIORITY_ABOVE_NORMAL } = constants.priority;

function fakeApi(start: number) {
  let cur = start;
  const sets: number[] = [];
  return { api: { get: () => cur, set: (p: number) => { sets.push(p); cur = p; } }, sets };
}

// 05/12: pm2 bật từ tác vụ hẹn giờ Windows (Priority 7) ⇒ máy chủ chạy BelowNormal và bị bỏ đói CPU.
describe("ensureNormalPriority", () => {
  it("nâng máy chủ đang BelowNormal lên Normal", () => {
    const { api, sets } = fakeApi(PRIORITY_BELOW_NORMAL);
    const r = ensureNormalPriority(api);
    expect(r).toEqual({ before: PRIORITY_BELOW_NORMAL, after: PRIORITY_NORMAL, changed: true });
    expect(sets).toEqual([PRIORITY_NORMAL]);
  });

  it("để nguyên khi đã Normal hoặc cao hơn (không bao giờ hạ)", () => {
    for (const p of [PRIORITY_NORMAL, PRIORITY_ABOVE_NORMAL]) {
      const { api, sets } = fakeApi(p);
      expect(ensureNormalPriority(api).changed).toBe(false);
      expect(sets).toEqual([]);
    }
  });
});
