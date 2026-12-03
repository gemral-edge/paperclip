// ============================================================================
// Planner Service — CRUD + Realtime for cc_planner_items
// Cross-device sync for Content Planner Sidebar
// ============================================================================

import { getSupabase } from '../api/supabase';

export interface PlannerItem {
  id: string;
  scheduled_date: string;
  time_slot: string;
  content_type: string;
  title: string;
  brief: string;
  source: string;
  status: string;
  scheduled_content: Record<string, unknown>;
  sort_order: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlannerItemInsert {
  id?: string;
  scheduled_date: string;
  time_slot?: string;
  content_type?: string;
  title: string;
  brief?: string;
  source?: string;
  status?: string;
  scheduled_content?: Record<string, unknown>;
  sort_order?: number;
  created_by?: string;
}

export interface ServiceResponse<T> {
  data: T | null;
  error: string | null;
  success: boolean;
}

function ok<T>(data: T): ServiceResponse<T> {
  return { data, error: null, success: true };
}

function err<T>(message: string): ServiceResponse<T> {
  return { data: null, error: message, success: false };
}

export const plannerService = {
  /**
   * Get all planner items for a date range
   */
  async getByDateRange(startDate: string, endDate: string): Promise<ServiceResponse<PlannerItem[]>> {
    try {
      const supabase = getSupabase();
      if (!supabase) return err('Supabase not initialized');

      const { data, error } = await supabase
        .from('cc_planner_items')
        .select('*')
        .gte('scheduled_date', startDate)
        .lte('scheduled_date', endDate)
        .order('scheduled_date', { ascending: true })
        .order('sort_order', { ascending: true });

      if (error) return err(error.message);
      return ok(data as PlannerItem[]);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : 'Lỗi tải planner');
    }
  },

  /**
   * Get all planner items (no date filter — for full sync)
   */
  async getAll(): Promise<ServiceResponse<PlannerItem[]>> {
    try {
      const supabase = getSupabase();
      if (!supabase) return err('Supabase not initialized');

      const { data, error } = await supabase
        .from('cc_planner_items')
        .select('*')
        .order('scheduled_date', { ascending: true })
        .order('sort_order', { ascending: true });

      if (error) return err(error.message);
      return ok(data as PlannerItem[]);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : 'Lỗi tải planner');
    }
  },

  /**
   * Create a single planner item
   */
  async create(item: PlannerItemInsert): Promise<ServiceResponse<PlannerItem>> {
    try {
      const supabase = getSupabase();
      if (!supabase) return err('Supabase not initialized');

      const { data, error } = await supabase
        .from('cc_planner_items')
        .insert(item)
        .select()
        .single();

      if (error) return err(error.message);
      return ok(data as PlannerItem);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : 'Lỗi tạo planner item');
    }
  },

  /**
   * Batch create (for imports)
   */
  async createMany(items: PlannerItemInsert[]): Promise<ServiceResponse<PlannerItem[]>> {
    try {
      const supabase = getSupabase();
      if (!supabase) return err('Supabase not initialized');

      const { data, error } = await supabase
        .from('cc_planner_items')
        .insert(items)
        .select();

      if (error) return err(error.message);
      return ok(data as PlannerItem[]);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : 'Lỗi import planner items');
    }
  },

  /**
   * Update a planner item
   */
  async update(id: string, updates: Partial<PlannerItemInsert>): Promise<ServiceResponse<PlannerItem>> {
    try {
      const supabase = getSupabase();
      if (!supabase) return err('Supabase not initialized');

      const { data, error } = await supabase
        .from('cc_planner_items')
        .update(updates)
        .eq('id', id)
        .select()
        .single();

      if (error) return err(error.message);
      return ok(data as PlannerItem);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : 'Lỗi cập nhật planner item');
    }
  },

  /**
   * Claim a scheduled item before sending it. Only one tab/device gets `true`,
   * so the 60s auto-send poll cannot send the same email twice.
   */
  async claimScheduled(id: string): Promise<boolean> {
    const { data, error } = await getSupabase()
      .from('cc_planner_items')
      .update({ status: 'sending' })
      .eq('id', id)
      .eq('status', 'scheduled')
      .select('id');
    if (error) {
      console.error('[planner] claim failed:', error.message);
      return false;
    }
    return (data?.length ?? 0) === 1;
  },

  /**
   * Delete a planner item
   */
  async remove(id: string): Promise<ServiceResponse<null>> {
    try {
      const supabase = getSupabase();
      if (!supabase) return err('Supabase not initialized');

      const { error } = await supabase
        .from('cc_planner_items')
        .delete()
        .eq('id', id);

      if (error) return err(error.message);
      return ok(null);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : 'Lỗi xóa planner item');
    }
  },

  /**
   * Delete all items for a date (used when replacing/clearing a day)
   */
  async removeByDate(date: string): Promise<ServiceResponse<null>> {
    try {
      const supabase = getSupabase();
      if (!supabase) return err('Supabase not initialized');

      const { error } = await supabase
        .from('cc_planner_items')
        .delete()
        .eq('scheduled_date', date);

      if (error) return err(error.message);
      return ok(null);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : 'Lỗi xóa planner items');
    }
  },

  /**
   * Subscribe to realtime changes on cc_planner_items.
   * Returns unsubscribe function.
   */
  subscribe(onChange: (payload: { eventType: string; new: PlannerItem | null; old: { id: string } | null }) => void) {
    const supabase = getSupabase();
    if (!supabase) return () => {};

    const channel = supabase
      .channel('cc_planner_items_changes')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'cc_planner_items' },
        (payload) => {
          onChange({
            eventType: payload.eventType,
            new: (payload.new as PlannerItem) || null,
            old: (payload.old as { id: string }) || null,
          });
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  },

  // ─── Conversion helpers ────────────────────────────────
  // Convert between flat DB rows and the { [date]: items[] } format used by the sidebar

  /**
   * Convert DB rows → plannerData object { "2026-03-10": [item, ...], ... }
   */
  rowsToMap(rows: PlannerItem[]): Record<string, Array<{
    id: string; time: string; type: string; title: string; brief: string;
    source: string; status?: string; scheduledContent?: Record<string, unknown>;
  }>> {
    const map: Record<string, Array<{
      id: string; time: string; type: string; title: string; brief: string;
      source: string; status?: string; scheduledContent?: Record<string, unknown>;
    }>> = {};
    for (const row of rows) {
      const date = row.scheduled_date;
      if (!map[date]) map[date] = [];
      map[date].push({
        id: row.id,
        time: row.time_slot || '',
        type: row.content_type || 'other',
        title: row.title,
        brief: row.brief || '',
        source: row.source || 'manual',
        status: row.status,
        scheduledContent: row.scheduled_content && Object.keys(row.scheduled_content).length > 0
          ? row.scheduled_content : undefined,
      });
    }
    return map;
  },

  /**
   * Convert a single sidebar item → DB insert payload
   */
  itemToRow(date: string, item: { time?: string; type?: string; title: string; brief?: string; source?: string; status?: string; scheduledContent?: Record<string, unknown> }): PlannerItemInsert {
    return {
      scheduled_date: date,
      time_slot: item.time || '',
      content_type: item.type || 'other',
      title: item.title,
      brief: item.brief || '',
      source: item.source || 'manual',
      status: item.status || 'planned',
      scheduled_content: item.scheduledContent || {},
    };
  },
};
