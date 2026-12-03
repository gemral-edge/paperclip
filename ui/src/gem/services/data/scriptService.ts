// ============================================================================
// Script CRUD Service
// GEM Content Control Center
// ============================================================================

import { getSupabase } from '../api/supabase';
import type {
  CcScriptsRow,
  CcScriptsInsert,
  CcScriptsUpdate,
  ContentType,
  Track,
  Pillar,
  PersonaType,
  WritingMode,
  ScriptStatus,
} from '@gem/types';
import type { ServiceResponse } from '@gem/types';

// ---------------------------------------------------------------------------
// Filter params
// ---------------------------------------------------------------------------

export interface ScriptListParams {
  readonly contentType?: ContentType;
  readonly track?: Track;
  readonly pillar?: Pillar;
  readonly persona?: PersonaType;
  readonly writingMode?: WritingMode;
  readonly status?: ScriptStatus;
  readonly search?: string;
  readonly page?: number;
  readonly pageSize?: number;
  readonly sortBy?: keyof CcScriptsRow;
  readonly sortOrder?: 'asc' | 'desc';
  readonly createdBy?: string;
}

export interface ScriptListResult {
  readonly scripts: CcScriptsRow[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly totalPages: number;
}

// ---------------------------------------------------------------------------
// Dashboard stats
// ---------------------------------------------------------------------------

export interface DashboardStats {
  readonly totalScripts: number;
  readonly publishedScripts: number;
  readonly pendingReview: number;
  readonly drafts: number;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export const scriptService = {
  /** Fetch paginated, filtered script list */
  async list(params: ScriptListParams = {}): Promise<ServiceResponse<ScriptListResult>> {
    try {
      const supabase = getSupabase();
      const page = params.page ?? 1;
      const pageSize = params.pageSize ?? 20;
      const offset = (page - 1) * pageSize;

      let query = supabase
        .from('cc_scripts')
        .select('*', { count: 'exact' });

      if (params.contentType) query = query.eq('content_type', params.contentType);
      if (params.track) query = query.eq('track', params.track);
      if (params.pillar) query = query.eq('pillar', params.pillar);
      if (params.persona) query = query.eq('persona', params.persona);
      if (params.writingMode) query = query.eq('writing_mode', params.writingMode);
      if (params.status) query = query.eq('status', params.status);
      if (params.createdBy) query = query.eq('created_by', params.createdBy);
      if (params.search) query = query.ilike('title', `%${params.search}%`);

      const sortBy = params.sortBy ?? 'created_at';
      const sortOrder = params.sortOrder ?? 'desc';
      query = query
        .order(sortBy, { ascending: sortOrder === 'asc' })
        .range(offset, offset + pageSize - 1);

      const { data, error, count } = await query;

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      const total = count ?? 0;
      return {
        data: {
          scripts: (data ?? []) as CcScriptsRow[],
          total,
          page,
          pageSize,
          totalPages: Math.ceil(total / pageSize),
        },
        error: null,
        success: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải danh sách kịch bản';
      return { data: null, error: message, success: false };
    }
  },

  /** Get single script by ID */
  async getById(id: string): Promise<ServiceResponse<CcScriptsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_scripts')
        .select('*')
        .eq('id', id)
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcScriptsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải kịch bản';
      return { data: null, error: message, success: false };
    }
  },

  /** Create a new script */
  async create(script: CcScriptsInsert): Promise<ServiceResponse<CcScriptsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_scripts')
        .insert(script)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcScriptsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo kịch bản';
      return { data: null, error: message, success: false };
    }
  },

  /** Update an existing script.
   *  Uses maybeSingle() instead of single() — RLS policy `scripts_update` only
   *  permits the script's creator or owner/admin/manager roles. When neither
   *  is true (e.g. anonymous session), the UPDATE silently affects 0 rows and
   *  single() would surface a confusing 406 PGRST116 "Cannot coerce ... 0 rows"
   *  to the user. maybeSingle() returns data=null in that case, which we map
   *  to a clear permission error. */
  async update(id: string, updates: CcScriptsUpdate): Promise<ServiceResponse<CcScriptsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_scripts')
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .maybeSingle();

      if (error) {
        return { data: null, error: error.message, success: false };
      }
      if (!data) {
        return {
          data: null,
          error: 'Không có quyền cập nhật kịch bản này (cần đăng nhập với tài khoản tạo script hoặc role owner/admin/manager)',
          success: false,
        };
      }

      return { data: data as CcScriptsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi cập nhật kịch bản';
      return { data: null, error: message, success: false };
    }
  },

  /** Delete a script (soft delete → set status to archived) */
  async archive(id: string): Promise<ServiceResponse<CcScriptsRow>> {
    return this.update(id, { status: 'archived' });
  },

  /** Hard delete a script */
  async remove(id: string): Promise<ServiceResponse<null>> {
    try {
      const supabase = getSupabase();
      const { error } = await supabase
        .from('cc_scripts')
        .delete()
        .eq('id', id);

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: null, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi xóa kịch bản';
      return { data: null, error: message, success: false };
    }
  },

  /** Update script status */
  async updateStatus(
    id: string,
    status: ScriptStatus,
    userId: string,
  ): Promise<ServiceResponse<CcScriptsRow>> {
    const updates: CcScriptsUpdate = { status, updated_by: userId };

    if (status === 'approved') {
      (updates as Record<string, unknown>).approved_by = userId;
      (updates as Record<string, unknown>).approved_at = new Date().toISOString();
    }

    return this.update(id, updates);
  },

  /** Get dashboard stats */
  async getDashboardStats(): Promise<ServiceResponse<DashboardStats>> {
    try {
      const supabase = getSupabase();

      const [totalRes, publishedRes, reviewRes, draftRes] = await Promise.all([
        supabase.from('cc_scripts').select('id', { count: 'exact', head: true }),
        supabase.from('cc_scripts').select('id', { count: 'exact', head: true }).eq('status', 'published'),
        supabase.from('cc_scripts').select('id', { count: 'exact', head: true }).eq('status', 'review'),
        supabase.from('cc_scripts').select('id', { count: 'exact', head: true }).eq('status', 'draft'),
      ]);

      return {
        data: {
          totalScripts: totalRes.count ?? 0,
          publishedScripts: publishedRes.count ?? 0,
          pendingReview: reviewRes.count ?? 0,
          drafts: draftRes.count ?? 0,
        },
        error: null,
        success: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải thống kê';
      return { data: null, error: message, success: false };
    }
  },

  /** Duplicate a script (creates new version) */
  async duplicate(
    id: string,
    userId: string,
  ): Promise<ServiceResponse<CcScriptsRow>> {
    const { data: original, error } = await this.getById(id);
    if (error || !original) {
      return { data: null, error: error ?? 'Không tìm thấy kịch bản gốc', success: false };
    }

    const newScript: CcScriptsInsert = {
      title: `${original.title} (Bản sao)`,
      content_type: original.content_type,
      track: original.track,
      pillar: original.pillar,
      persona: original.persona,
      writing_mode: original.writing_mode,
      status: 'draft',
      body: original.body,
      sections: original.sections,
      emotional_arc: original.emotional_arc,
      word_count: original.word_count,
      estimated_duration_seconds: original.estimated_duration_seconds,
      hook: original.hook,
      cta: original.cta,
      tags: original.tags,
      version: 1,
      parent_script_id: original.id,
      notes: `Bản sao từ "${original.title}"`,
      metadata: original.metadata,
      created_by: userId,
    };

    return this.create(newScript);
  },
};
