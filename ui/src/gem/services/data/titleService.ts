// ============================================================================
// Title CRUD Service
// GEM Content Control Center
// ============================================================================

import { getSupabase } from '../api/supabase';
import type {
  CcTitlesRow,
  CcTitlesInsert,
  CcTitlesUpdate,
  ContentType,
} from '@gem/types';
import type { ServiceResponse } from '@gem/types';

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export const titleService = {
  /** Get titles for a script */
  async getByScriptId(scriptId: string): Promise<ServiceResponse<CcTitlesRow[]>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_titles')
        .select('*')
        .eq('script_id', scriptId)
        .order('created_at', { ascending: false });

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: (data ?? []) as CcTitlesRow[], error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải tiêu đề';
      return { data: null, error: message, success: false };
    }
  },

  /** List all titles with optional filters */
  async list(params: {
    contentType?: ContentType;
    page?: number;
    pageSize?: number;
    search?: string;
  } = {}): Promise<ServiceResponse<{ titles: CcTitlesRow[]; total: number }>> {
    try {
      const supabase = getSupabase();
      const page = params.page ?? 1;
      const pageSize = params.pageSize ?? 20;
      const offset = (page - 1) * pageSize;

      let query = supabase
        .from('cc_titles')
        .select('*', { count: 'exact' });

      if (params.contentType) query = query.eq('content_type', params.contentType);
      if (params.search) query = query.ilike('title_text', `%${params.search}%`);

      query = query
        .order('created_at', { ascending: false })
        .range(offset, offset + pageSize - 1);

      const { data, error, count } = await query;

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return {
        data: { titles: (data ?? []) as CcTitlesRow[], total: count ?? 0 },
        error: null,
        success: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải danh sách tiêu đề';
      return { data: null, error: message, success: false };
    }
  },

  /** Create a new title */
  async create(title: CcTitlesInsert): Promise<ServiceResponse<CcTitlesRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_titles')
        .insert(title)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcTitlesRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo tiêu đề';
      return { data: null, error: message, success: false };
    }
  },

  /** Create multiple titles at once */
  async createBatch(titles: CcTitlesInsert[]): Promise<ServiceResponse<CcTitlesRow[]>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_titles')
        .insert(titles)
        .select();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: (data ?? []) as CcTitlesRow[], error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo tiêu đề hàng loạt';
      return { data: null, error: message, success: false };
    }
  },

  /** Update a title */
  async update(id: string, updates: CcTitlesUpdate): Promise<ServiceResponse<CcTitlesRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_titles')
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcTitlesRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi cập nhật tiêu đề';
      return { data: null, error: message, success: false };
    }
  },

  /** Select a title as the chosen one for a script */
  async selectTitle(id: string, scriptId: string): Promise<ServiceResponse<CcTitlesRow>> {
    try {
      const supabase = getSupabase();

      // Deselect all existing titles for this script
      await supabase
        .from('cc_titles')
        .update({ is_selected: false })
        .eq('script_id', scriptId);

      // Select the chosen title
      const { data, error } = await supabase
        .from('cc_titles')
        .update({ is_selected: true, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcTitlesRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi chọn tiêu đề';
      return { data: null, error: message, success: false };
    }
  },

  /** Delete a title */
  async remove(id: string): Promise<ServiceResponse<null>> {
    try {
      const supabase = getSupabase();
      const { error } = await supabase
        .from('cc_titles')
        .delete()
        .eq('id', id);

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: null, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi xóa tiêu đề';
      return { data: null, error: message, success: false };
    }
  },
};
