// ============================================================================
// Sync Service — Desktop ↔ Web Realtime Sync
// GEM Content Control Center
// ============================================================================

import { getSupabase } from '../api/supabase';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface QueuedAction {
  id: string;
  entity_type: 'script' | 'calendar_event' | 'social_post' | 'title' | 'image_prompt';
  entity_id: string;
  action: 'create' | 'update' | 'delete';
  payload: Record<string, unknown>;
  queued_at: number;
}

export interface SyncConflict {
  action: QueuedAction;
  serverVersion: Record<string, unknown>;
  resolution: string;
}

export interface SyncResult {
  success: number;
  failed: number;
  conflicts: SyncConflict[];
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Sync Service
// ---------------------------------------------------------------------------

const QUEUE_KEY = 'gem_offline_queue';

export const syncService = {
  offlineQueue: [] as QueuedAction[],

  /**
   * Queue an action for sync (used when offline)
   */
  async queueAction(action: Omit<QueuedAction, 'id' | 'queued_at'>): Promise<void> {
    const queuedAction: QueuedAction = {
      ...action,
      id: crypto.randomUUID(),
      queued_at: Date.now(),
    };

    if (typeof navigator !== 'undefined' && navigator.onLine) {
      await this.executeAction(queuedAction);
    } else {
      this.offlineQueue.push(queuedAction);
      await this.persistQueue();
    }
  },

  /**
   * Execute a single queued action against Supabase
   */
  async executeAction(action: QueuedAction): Promise<void> {
    const supabase = getSupabase();
    const table = this.getTableName(action.entity_type);

    // Dynamic table access requires type assertion since table name is computed at runtime
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const from = (t: string) => supabase.from(t as any);

    switch (action.action) {
      case 'create': {
        const { error } = await from(table).insert(action.payload as never);
        if (error) throw error;
        break;
      }
      case 'update': {
        const { error } = await from(table)
          .update({ ...action.payload, updated_at: new Date().toISOString() } as never)
          .eq('id', action.entity_id);
        if (error) throw error;
        break;
      }
      case 'delete': {
        const { error } = await from(table).delete().eq('id', action.entity_id);
        if (error) throw error;
        break;
      }
    }
  },

  /**
   * Sync all queued actions when coming back online
   */
  async syncOnReconnect(): Promise<SyncResult> {
    const queue = await this.loadQueue();
    const results: SyncResult = {
      success: 0,
      failed: 0,
      conflicts: [],
      timestamp: new Date().toISOString(),
    };

    for (const action of queue) {
      try {
        // Check for conflicts (someone edited while we were offline)
        if (action.action === 'update') {
          const current = await this.fetchCurrent(action.entity_type, action.entity_id);
          if (current) {
            const serverUpdatedAt = new Date(current.updated_at as string).getTime();
            if (serverUpdatedAt > action.queued_at) {
              results.conflicts.push({
                action,
                serverVersion: current,
                resolution: 'Phiên bản máy chủ mới hơn. Giữ phiên bản nào?',
              });
              continue;
            }
          }
        }

        await this.executeAction(action);
        results.success++;
      } catch {
        results.failed++;
      }
    }

    // Clear queue after sync
    this.offlineQueue = [];
    await this.persistQueue();

    return results;
  },

  /**
   * Fetch current version from server for conflict detection
   */
  async fetchCurrent(
    entityType: QueuedAction['entity_type'],
    entityId: string,
  ): Promise<Record<string, unknown> | null> {
    const table = this.getTableName(entityType);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await getSupabase()
      .from(table as any)
      .select('*')
      .eq('id', entityId)
      .single();
    return data as Record<string, unknown> | null;
  },

  /**
   * Subscribe to realtime changes for a table
   */
  subscribeToChanges(
    entityType: QueuedAction['entity_type'],
    callback: (payload: Record<string, unknown>) => void,
  ): { unsubscribe: () => void } {
    const table = this.getTableName(entityType);
    const channel = getSupabase()
      .channel(`sync-${table}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        (payload) => {
          callback(payload as unknown as Record<string, unknown>);
        },
      )
      .subscribe();

    return {
      unsubscribe: () => {
        channel.unsubscribe();
      },
    };
  },

  /**
   * Setup online/offline listeners
   */
  setupConnectionListeners(onSync: (result: SyncResult) => void): () => void {
    if (typeof window === 'undefined') return () => {};

    const handleOnline = async () => {
      if (this.offlineQueue.length > 0) {
        const result = await this.syncOnReconnect();
        onSync(result);
      }
    };

    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('online', handleOnline);
    };
  },

  /**
   * Get queue length
   */
  getQueueLength(): number {
    return this.offlineQueue.length;
  },

  /**
   * Check if online
   */
  isOnline(): boolean {
    if (typeof navigator === 'undefined') return true;
    return navigator.onLine;
  },

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  getTableName(entityType: QueuedAction['entity_type']): string {
    const tableMap: Record<QueuedAction['entity_type'], string> = {
      script: 'cc_scripts',
      calendar_event: 'cc_calendar_events',
      social_post: 'cc_social_posts',
      title: 'cc_titles',
      image_prompt: 'cc_image_prompts',
    };
    return tableMap[entityType];
  },

  async persistQueue(): Promise<void> {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(this.offlineQueue));
    }
  },

  async loadQueue(): Promise<QueuedAction[]> {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(QUEUE_KEY);
      if (stored) {
        this.offlineQueue = JSON.parse(stored) as QueuedAction[];
      }
    }
    return this.offlineQueue;
  },
};
