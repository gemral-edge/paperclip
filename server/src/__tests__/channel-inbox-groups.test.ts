import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../channels/zalo-personal/supabase.js", () => ({ supabase: {} }));
import { check, isInboxGroup } from "../channels/policy.js";

// 01/12/2026: kênh Zalo cá nhân đặt group_policy='disabled' ⇒ group "Photo" với nhân viên kho bị loại
// (policy_rejected) trước khi vào hộp thư. `config.inbox_groups` cho group được chọn hiện trong hộp thư,
// nhưng bot KHÔNG BAO GIỜ tự trả lời vào group đó.
const cfg = (inbox: string[] = []) => ({
  group_policy: "disabled", dm_policy: "open", allow_from: [], paired_users: [],
  config: { inbox_groups: inbox },
}) as never;
const groupMsg = (chatId: string) => ({ peerKind: "group", chatId, senderId: "u1", channel: "c" }) as never;

describe("inbox_groups: group được chọn vào hộp thư, chỉ-đọc với bot", () => {
  it("group trong danh sách → qua, inboxOnly", async () => {
    expect(await check(groupMsg("6970900086781934907"), cfg(["6970900086781934907"])))
      .toEqual({ pass: true, inboxOnly: true });
  });

  it("group khác vẫn bị chặn như cũ", async () => {
    const r = await check(groupMsg("123"), cfg(["6970900086781934907"]));
    expect(r.pass).toBe(false);
  });

  it("DM không bị ảnh hưởng, không gắn inboxOnly", async () => {
    const r = await check({ peerKind: "direct", chatId: "6970900086781934907", senderId: "u1" } as never,
      cfg(["6970900086781934907"]));
    expect(r).toEqual({ pass: true });
  });

  it("không có config / sai kiểu → false", () => {
    expect(isInboxGroup("1", { config: null } as never)).toBe(false);
    expect(isInboxGroup(undefined, cfg(["1"]))).toBe(false);
  });

  it("consumer tắt auto-reply cho inbox_groups (khoá nguồn)", () => {
    const src = readFileSync(resolve(__dirname, "../channels/consumer.ts"), "utf8");
    expect(src).toMatch(/let suppressAutoReply = merged\.peerKind === 'group' && policy\.isInboxGroup\(merged\.chatId, channelConfig\);/);
    expect(src).toMatch(/const agentSlug = suppressAutoReply \? undefined/);
  });
});
