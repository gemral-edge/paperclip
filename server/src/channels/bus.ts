// Channel-Agent Auto-Reply — Message Bus
// EventEmitter + Supabase persistence for inbound/outbound message routing

import { EventEmitter } from 'node:events';
import { supabase } from './zalo-personal/supabase.js';
import { dbEvents } from './db-events.js';
import type { InboundMessage, OutboundMessage, PeerKind } from './types.js';

class MessageBus extends EventEmitter {
  private offPendingMessage: (() => void) | null = null;

  constructor() {
    super();
    this.setMaxListeners(50);
  }

  /**
   * Publish an inbound message: persist to channel_pending_messages, then emit locally.
   */
  async publishInbound(msg: InboundMessage): Promise<string | null> {
    const dedupeKey = msg.dedupeKey
      || `${msg.channel}:${msg.chatId}:${msg.senderId}:${msg.timestamp.getTime()}`;

    const sessionKey = `${msg.channel}:${msg.chatId}:${msg.senderId}`;

    // Guard: skip DB persist if channel_instances row doesn't exist.
    // Avoids FK violation flood that exhausts the PgBouncer connection pool.
    const { data: channelRow } = await supabase
      .from('channel_instances')
      .select('name')
      .eq('name', msg.channel)
      .maybeSingle();

    if (!channelRow) {
      // Channel not registered — emit locally for in-memory routing but don't persist.
      this.emit('inbound', msg);
      return null;
    }

    const { data, error } = await supabase.from('channel_pending_messages').insert({
      channel_name: msg.channel,
      thread_id: msg.chatId,
      thread_type: msg.peerKind === 'group' ? 'group' : msg.peerKind === 'comment' ? 'comment' : 'dm',
      from_uid: msg.senderId,
      sender_name: msg.senderName,
      message_id: msg.id,
      body: msg.content,
      content_type: msg.contentType,
      media: msg.media?.map(m => m.url || m.path).filter(Boolean) || null,
      metadata: msg.metadata || {},
      status: 'pending',
      peer_kind: msg.peerKind,
      session_key: sessionKey,
      dedupe_key: dedupeKey,
      ts: msg.timestamp.toISOString(),
    }).select('id').single();

    if (error) {
      console.error('[Bus] Failed to persist inbound message:', error.message);
      // Still emit locally so in-memory consumers aren't starved.
      this.emit('inbound', msg);
      return null;
    }

    this.emit('inbound', msg);
    return data?.id || null;
  }

  /**
   * Publish an outbound message: emit for channel dispatch.
   */
  publishOutbound(msg: OutboundMessage): void {
    this.emit('outbound', msg);
  }

  /**
   * Bridge tin khách do edge function ghi thẳng vào DB (kênh cskh*) → 'inbound:realtime'.
   *
   * Kênh IN-PROCESS (zalo/facebook/facebook-web/youtube) đã tự emit('inbound') ngay khi nhận tin → nếu
   * phát lại lần nữa thì consumer xử lý CÙNG tin 2 LẦN → bản thứ 2 bị deduplicator coi 'duplicate' →
   * markHandled('skipped') đè lên chính row đang chờ reply → bot không trả lời (BUG Zalo 2026-07-18).
   * → CHỈ kênh edge-ingested: điều kiện `channel_name LIKE 'cskh%'` nằm ở trigger DB
   * trg_paperclip_pending_message. Kênh edge-ingested MỚI (ngoài cskh) → sửa trigger đó.
   */
  subscribeRealtime(): void {
    if (this.offPendingMessage) return;
    this.offPendingMessage = dbEvents.on('pending_message', ({ id }) => { void this.emitPendingById(id); });
    dbEvents.start();
  }

  /** Sự kiện DB chỉ mang id (không đưa nội dung khách qua Realtime) → đọc dòng rồi phát cho consumer. */
  private async emitPendingById(id: string): Promise<void> {
    const { data: row, error } = await supabase
      .from('channel_pending_messages')
      .select('id, message_id, channel_name, thread_id, from_uid, sender_name, body, content_type, media, peer_kind, metadata, ts, created_at, dedupe_key, status')
      .eq('id', id)
      .maybeSingle();
    if (error) {
      console.error(`[Bus] Không đọc được tin chờ ${id} (sẽ quét lại):`, error.message);
      dbEvents.markMissed();
      return;
    }
    if (!row || row.status !== 'pending') return;
    const msg: InboundMessage = {
      id: row.message_id || row.id,
      channel: row.channel_name,
      channelType: 'zalo_personal', // Will be resolved by consumer
      chatId: row.thread_id,
      senderId: row.from_uid,
      senderName: row.sender_name || row.from_uid,
      content: row.body || '',
      contentType: (row.content_type || 'text') as InboundMessage['contentType'],
      // Map cột media (text[] URL) → MediaFile[] để router attach _media cho agy vision
      // (khách gửi ảnh → agy view_file). Trước đây bị drop → agy không "thấy" ảnh.
      media: Array.isArray(row.media) && row.media.length > 0
        ? row.media.map((u: string) => ({
            url: u,
            mimeType: /\.png(\?|$)/i.test(u) ? 'image/png' : /\.webp(\?|$)/i.test(u) ? 'image/webp' : 'image/jpeg',
          }))
        : undefined,
      peerKind: (row.peer_kind || 'direct') as PeerKind,
      metadata: row.metadata || {},
      timestamp: new Date(row.ts || row.created_at),
      dedupeKey: row.dedupe_key,
    };
    this.emit('inbound:realtime', msg, row.id);
  }

  unsubscribeRealtime(): void {
    this.offPendingMessage?.();
    this.offPendingMessage = null;
  }

  /**
   * Mark a pending message as handled.
   */
  async markHandled(
    pendingId: string,
    handledBy: string,
    status: 'handled' | 'failed' | 'skipped' = 'handled',
    skipReason?: string
  ): Promise<void> {
    const updatePayload: Record<string, any> = {
      status,
      handled_by: handledBy,
      handled_at: new Date().toISOString(),
    };
    if (skipReason) updatePayload.skip_reason = skipReason;

    const { error } = await supabase
      .from('channel_pending_messages')
      .update(updatePayload)
      .eq('id', pendingId);

    if (error) {
      console.error('[Bus] Failed to mark message handled:', error.message);
    }
  }
}

// Singleton instance
export const bus = new MessageBus();
