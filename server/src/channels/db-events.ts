// Sự kiện từ Supabase DB → server, qua Broadcast do trigger DB phát (GEM-3224).
//
// KHÔNG dùng 'postgres_changes' ở server: còn 1 nơi nghe là Realtime phải đọc và giải mã toàn bộ WAL của DB
// 24/7 (đo 12/11–04/12: 17% tổng thời gian SQL) để lấy vài chục sự kiện mỗi ngày.
// Trigger: crypto-pattern-scanner/supabase/migrations/20261204034100_paperclip_db_events_broadcast.sql.
// Payload chỉ có khoá tra cứu. Thêm sự kiện = 1 trigger ở migration + 1 dbEvents.on().

import { EventEmitter } from 'node:events';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { supabase } from './zalo-personal/supabase.js';

export const DB_EVENTS_TOPIC = 'paperclip:db-events';
export const GAP_CHECK_MS = 60_000;
const REOPEN_DELAY_MS = 10_000;

export interface DbEventMap {
  pending_message: { id: string };
  session_unpaused: { session_key: string; bot_unpaused_at: string };
  publish_queue: { id: number | string; script_id: string | null; trigger_type: string; channel_target: string | null };
}

/** Quét lại việc có thể đã lỡ. 'reconnected' = kênh vừa nối lại; 'gap' = kênh đang đứt. Ném lỗi = quét hỏng, sẽ gọi lại. */
export type CatchUp = (reason: 'reconnected' | 'gap') => Promise<void>;

export class DbEvents {
  private readonly emitter = new EventEmitter();
  private readonly catchUps = new Set<CatchUp>();
  private channel: RealtimeChannel | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private connected = false;
  private hadGap = false;
  private fullScanDue = false;
  private missedPossible = false;
  private catchingUp = false;
  private lastStatus = '';

  constructor(private readonly client: Pick<SupabaseClient, 'channel' | 'removeChannel'>) {
    this.emitter.setMaxListeners(50);
  }

  on<K extends keyof DbEventMap>(event: K, handler: (payload: DbEventMap[K]) => void): () => void {
    this.emitter.on(event, handler);
    return () => { this.emitter.off(event, handler); };
  }

  onCatchUp(fn: CatchUp): () => void {
    this.catchUps.add(fn);
    return () => { this.catchUps.delete(fn); };
  }

  /** Nơi xử lý không làm được (vd đọc dòng theo id bị lỗi) → nhịp kế tiếp quét lại dù kênh đang nối. full = quét đủ. */
  markMissed(full = false): void {
    this.missedPossible = true;
    if (full) this.fullScanDue = true;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.connected || this.missedPossible) void this.catchUp();
    }, GAP_CHECK_MS);
    this.timer.unref?.();
    this.open();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.reopenTimer) clearTimeout(this.reopenTimer);
    this.timer = null;
    this.reopenTimer = null;
    this.connected = false;
    const ch = this.channel;
    this.channel = null;
    if (ch) await this.client.removeChannel(ch);
  }

  private open(): void {
    try {
      const ch = this.client.channel(DB_EVENTS_TOPIC, { config: { private: true } });
      this.channel = ch;
      ch.on('broadcast', { event: '*' }, (msg: { event: string; payload?: unknown }) => {
        this.emitter.emit(msg.event, msg.payload ?? {});
      }).subscribe((status: string, err?: Error) => {
        if (this.channel === ch) this.onStatus(status, err);
      });
    } catch (err: any) {
      this.channel = null;
      this.onStatus('CLOSED', err);
    }
  }

  private onStatus(status: string, err?: Error): void {
    if (status !== this.lastStatus) {
      const line = `[DbEvents] ${DB_EVENTS_TOPIC}: ${status}${err ? ` (${err.message})` : ''}`;
      if (status === 'SUBSCRIBED') console.log(line);
      else console.warn(`${line} — quét dự phòng mỗi ${GAP_CHECK_MS / 1000}s tới khi nối lại`);
      this.lastStatus = status;
    }
    if (status === 'SUBSCRIBED') {
      this.connected = true;
      // Lần nối đầu suôn sẻ đã có lượt quét lúc khởi động; chỉ quét khi trước đó từng đứt.
      // Đang quét dở thì lượt đó đọc TRƯỚC khi kênh nối: cờ giữ lại để nhịp sau quét đủ.
      if (this.hadGap) {
        this.hadGap = false;
        this.markMissed(true);
        void this.catchUp();
      }
      return;
    }
    this.connected = false;
    this.hadGap = true;
    // CHANNEL_ERROR/TIMED_OUT: realtime-js tự nối lại kênh. CLOSED: kênh đã bị gỡ khỏi socket, phải mở kênh mới.
    if (status === 'CLOSED' && this.timer && !this.reopenTimer) {
      this.channel = null;
      this.reopenTimer = setTimeout(() => {
        this.reopenTimer = null;
        if (this.timer) this.open();
      }, REOPEN_DELAY_MS);
      this.reopenTimer.unref?.();
    }
  }

  private async catchUp(): Promise<void> {
    if (this.catchingUp) return;
    this.catchingUp = true;
    const reason = this.connected && this.fullScanDue ? 'reconnected' : 'gap';
    this.missedPossible = false;
    if (reason === 'reconnected') this.fullScanDue = false;
    try {
      const results = await Promise.allSettled([...this.catchUps].map((fn) => fn(reason)));
      if (results.some((r) => r.status === 'rejected')) this.markMissed(reason === 'reconnected');
      for (const r of results) {
        if (r.status === 'rejected') console.error('[DbEvents] quét lại hỏng:', r.reason?.message || r.reason);
      }
    } finally {
      this.catchingUp = false;
    }
  }
}

export const dbEvents = new DbEvents(supabase);
