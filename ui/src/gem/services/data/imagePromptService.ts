// ============================================================================
// Image Prompt CRUD Service
// GEM Content Control Center
// ============================================================================

import { getSupabase } from '../api/supabase';
import type {
  CcImagePromptsRow,
  CcImagePromptsInsert,
  CcImagePromptsUpdate,
  ImagePromptStatus,
} from '@gem/types';
import type { ServiceResponse } from '@gem/types';

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export const imagePromptService = {
  /** List image prompts */
  async list(params: {
    status?: ImagePromptStatus;
    purpose?: string;
    page?: number;
    pageSize?: number;
  } = {}): Promise<ServiceResponse<{ prompts: CcImagePromptsRow[]; total: number }>> {
    try {
      const supabase = getSupabase();
      const page = params.page ?? 1;
      const pageSize = params.pageSize ?? 20;
      const offset = (page - 1) * pageSize;

      let query = supabase
        .from('cc_image_prompts')
        .select('*', { count: 'exact' });

      if (params.status) query = query.eq('status', params.status);
      if (params.purpose) query = query.eq('purpose', params.purpose as CcImagePromptsRow['purpose']);

      query = query
        .order('created_at', { ascending: false })
        .range(offset, offset + pageSize - 1);

      const { data, error, count } = await query;

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return {
        data: { prompts: (data ?? []) as CcImagePromptsRow[], total: count ?? 0 },
        error: null,
        success: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải prompt hình ảnh';
      return { data: null, error: message, success: false };
    }
  },

  /** Get by ID */
  async getById(id: string): Promise<ServiceResponse<CcImagePromptsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_image_prompts')
        .select('*')
        .eq('id', id)
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcImagePromptsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải prompt';
      return { data: null, error: message, success: false };
    }
  },

  /** Create image prompt */
  async create(prompt: CcImagePromptsInsert): Promise<ServiceResponse<CcImagePromptsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_image_prompts')
        .insert(prompt)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcImagePromptsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo prompt hình ảnh';
      return { data: null, error: message, success: false };
    }
  },

  /** Update image prompt */
  async update(id: string, updates: CcImagePromptsUpdate): Promise<ServiceResponse<CcImagePromptsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_image_prompts')
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcImagePromptsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi cập nhật prompt';
      return { data: null, error: message, success: false };
    }
  },

  /** Update status */
  async updateStatus(id: string, status: ImagePromptStatus): Promise<ServiceResponse<CcImagePromptsRow>> {
    return this.update(id, { status });
  },

  /** Select image from generated options */
  async selectImage(id: string, imageIndex: number): Promise<ServiceResponse<CcImagePromptsRow>> {
    return this.update(id, {
      selected_image_index: imageIndex,
      status: 'approved',
    });
  },

  /** Delete prompt */
  async remove(id: string): Promise<ServiceResponse<null>> {
    try {
      const supabase = getSupabase();
      const { error } = await supabase
        .from('cc_image_prompts')
        .delete()
        .eq('id', id);

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: null, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi xóa prompt';
      return { data: null, error: message, success: false };
    }
  },

  /** Get prompts for a script */
  async getByScriptId(scriptId: string): Promise<ServiceResponse<CcImagePromptsRow[]>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_image_prompts')
        .select('*')
        .eq('script_id', scriptId)
        .order('created_at', { ascending: false });

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: (data ?? []) as CcImagePromptsRow[], error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải prompt hình ảnh';
      return { data: null, error: message, success: false };
    }
  },
};
