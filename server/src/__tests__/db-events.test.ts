// GEM-3224: sự kiện DB qua Broadcast riêng tư thay postgres_changes.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ result: { data: null as any, error: null as any }, selects: 0 }));
vi.mock("../channels/zalo-personal/supabase.js", () => {
  const q: any = {
    select: () => { db.selects += 1; return q; },
    eq: () => q,
    maybeSingle: async () => db.result,
  };
  return { supabase: { from: () => q, channel: () => { throw new Error("khoá chưa nạp"); }, removeChannel: async () => "ok" } };
});

const { DbEvents, DB_EVENTS_TOPIC, GAP_CHECK_MS, dbEvents } = await import("../channels/db-events.js");
const { bus } = await import("../channels/bus.js");

function fakeClient() {
  const opened: any[] = [];
  return {
    opened,
    channel: (topic: string, opts: any) => {
      const ch: any = { topic, opts };
      ch.on = (type: string, filter: any, cb: any) => { ch.type = type; ch.filter = filter; ch.deliver = cb; return ch; };
      ch.subscribe = (cb: any) => { ch.status = cb; return ch; };
      opened.push(ch);
      return ch;
    },
    removeChannel: vi.fn(async () => "ok" as const),
  };
}

describe("DbEvents", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("mở đúng 1 kênh broadcast riêng tư dù start nhiều lần, phát sự kiện theo tên", () => {
    const c = fakeClient(); const ev = new DbEvents(c as any);
    ev.start(); ev.start();
    expect(c.opened).toHaveLength(1);
    expect(c.opened[0]).toMatchObject({ topic: DB_EVENTS_TOPIC, type: "broadcast", opts: { config: { private: true } } });
    const got: any[] = [];
    const off = ev.on("pending_message", (p) => got.push(p));
    c.opened[0].deliver({ event: "pending_message", payload: { id: "a" } });
    c.opened[0].deliver({ event: "publish_queue", payload: { id: 1 } });
    off();
    c.opened[0].deliver({ event: "pending_message", payload: { id: "b" } });
    expect(got).toEqual([{ id: "a" }]);
  });

  it("nối suôn sẻ thì không quét; đứt thì quét mỗi nhịp; nối lại thì quét đủ 1 lần rồi thôi", async () => {
    const c = fakeClient(); const ev = new DbEvents(c as any); const runs: string[] = [];
    ev.onCatchUp(async (r) => { runs.push(r); });
    ev.start(); c.opened[0].status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS * 3);
    expect(runs).toEqual([]);
    c.opened[0].status("CHANNEL_ERROR", new Error("402"));
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS * 2);
    expect(runs).toEqual(["gap", "gap"]);
    c.opened[0].status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS * 3);
    expect(runs).toEqual(["gap", "gap", "reconnected"]);
  });

  it("nối lại đúng lúc đang quét dở thì nhịp sau quét thêm (tin vào giữa hai mốc không bị sót)", async () => {
    const c = fakeClient(); const ev = new DbEvents(c as any); const runs: string[] = [];
    let release: () => void = () => {};
    ev.onCatchUp(async (r) => { runs.push(r); if (runs.length === 1) await new Promise<void>((ok) => { release = ok; }); });
    ev.start(); c.opened[0].status("CHANNEL_ERROR");
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS);
    c.opened[0].status("SUBSCRIBED");
    release();
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS * 3);
    expect(runs).toEqual(["gap", "reconnected"]);
  });

  it("quét hỏng thì gọi lại tới khi được, kể cả khi kênh đang nối", async () => {
    const c = fakeClient(); const ev = new DbEvents(c as any); let n = 0;
    ev.onCatchUp(async () => { n += 1; if (n < 3) throw new Error("402"); });
    ev.start(); c.opened[0].status("SUBSCRIBED"); ev.markMissed();
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS * 6);
    expect(n).toBe(3);
  });

  it("lượt quét đủ sau khi nối lại mà hỏng thì lần sau vẫn là quét đủ", async () => {
    const c = fakeClient(); const ev = new DbEvents(c as any); const runs: string[] = [];
    ev.onCatchUp(async (r) => { runs.push(r); if (runs.length === 1) throw new Error("402"); });
    ev.start(); c.opened[0].status("CHANNEL_ERROR"); c.opened[0].status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS * 3);
    expect(runs).toEqual(["reconnected", "reconnected"]);
  });

  it("CLOSED thì mở kênh mới đúng 1 lần; kênh cũ báo trạng thái không còn tác dụng; stop thì thôi hẳn", async () => {
    const c = fakeClient(); const ev = new DbEvents(c as any);
    ev.start(); c.opened[0].status("CLOSED"); c.opened[0].status("CLOSED");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(c.opened).toHaveLength(2);
    c.opened[0].status("CLOSED");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(c.opened).toHaveLength(2);
    await ev.stop(); c.opened[1].status("CLOSED");
    await vi.advanceTimersByTimeAsync(GAP_CHECK_MS * 2);
    expect(c.opened).toHaveLength(2);
  });
});

describe("bus: tin khách cskh đi từ sự kiện DB", () => {
  const row = { id: "row1", message_id: "m1", channel_name: "cskh-web", thread_id: "t", from_uid: "u", sender_name: null, body: "chào", content_type: "text", media: ["https://x/a.png"], peer_kind: "direct", metadata: {}, ts: "2026-12-04T00:00:00Z", created_at: "2026-12-04T00:00:00Z", dedupe_key: "d", status: "pending" };
  const seen: any[] = [];
  const fire = async () => { (dbEvents as any).emitter.emit("pending_message", { id: "row1" }); await new Promise((r) => setTimeout(r, 5)); };
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
    seen.length = 0; bus.removeAllListeners("inbound:realtime");
    bus.on("inbound:realtime", (msg: any, id: string) => seen.push([msg, id]));
    bus.subscribeRealtime(); bus.subscribeRealtime();
  });
  afterEach(async () => { bus.unsubscribeRealtime(); await dbEvents.stop(); vi.restoreAllMocks(); });

  it("đọc dòng theo id rồi phát đúng 1 lần, đủ nội dung và ảnh", async () => {
    db.result = { data: row, error: null };
    await fire();
    expect(seen).toHaveLength(1);
    expect(seen[0][1]).toBe("row1");
    expect(seen[0][0]).toMatchObject({ id: "m1", channel: "cskh-web", chatId: "t", senderId: "u", senderName: "u", content: "chào", media: [{ url: "https://x/a.png", mimeType: "image/png" }], dedupeKey: "d" });
  });

  it("tin đã có người nhận thì bỏ qua; đọc lỗi thì đánh dấu để quét lại", async () => {
    const missed = vi.spyOn(dbEvents, "markMissed");
    db.result = { data: { ...row, status: "handled" }, error: null };
    await fire();
    expect(missed).not.toHaveBeenCalled();
    db.result = { data: null, error: { message: "402" } };
    await fire();
    expect(seen).toHaveLength(0);
    expect(missed).toHaveBeenCalledTimes(1);
  });
});

it("server không còn nơi nào nghe postgres_changes (1 nơi là đủ để Realtime giải mã toàn bộ WAL 24/7)", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== "__tests__" && name !== "node_modules") walk(p); continue; }
      if (!/\.(ts|js|mjs)$/.test(name)) continue;
      const code = readFileSync(p, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
      if (/["'`]postgres_changes["'`]/.test(code)) bad.push(path.relative(root, p));
    }
  };
  walk(root);
  expect(bad).toEqual([]);
});
