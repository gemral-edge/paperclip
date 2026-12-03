// ============================================================================
// Generation Job CRUD Service
// GEM Content Control Center
// ============================================================================

import { getSupabase } from '../api/supabase';
import type {
  CcGenerationJobsRow,
  CcGenerationJobsInsert,
  CcGenerationJobsUpdate,
  Json,
} from '@gem/types';
import type { ServiceResponse } from '@gem/types';

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export const generationJobService = {
  /** Create a new generation job */
  async create(job: CcGenerationJobsInsert): Promise<ServiceResponse<CcGenerationJobsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_generation_jobs')
        .insert(job)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcGenerationJobsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo công việc';
      return { data: null, error: message, success: false };
    }
  },

  /** Get a job by ID */
  async getById(id: string): Promise<ServiceResponse<CcGenerationJobsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_generation_jobs')
        .select('*')
        .eq('id', id)
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcGenerationJobsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải công việc';
      return { data: null, error: message, success: false };
    }
  },

  /** Update job status + metadata */
  async update(id: string, updates: CcGenerationJobsUpdate): Promise<ServiceResponse<CcGenerationJobsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_generation_jobs')
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcGenerationJobsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi cập nhật công việc';
      return { data: null, error: message, success: false };
    }
  },

  /** Mark job as processing */
  async markProcessing(id: string): Promise<ServiceResponse<CcGenerationJobsRow>> {
    return this.update(id, {
      status: 'processing',
      started_at: new Date().toISOString(),
    });
  },

  /** Mark job as completed with output */
  async markCompleted(
    id: string,
    outputData: Json,
    tokenUsage?: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      generationTimeMs: number;
      modelUsed: string;
    },
  ): Promise<ServiceResponse<CcGenerationJobsRow>> {
    const updates: CcGenerationJobsUpdate = {
      status: 'completed',
      output_data: outputData,
      completed_at: new Date().toISOString(),
    };

    if (tokenUsage) {
      (updates as Record<string, unknown>).prompt_tokens = tokenUsage.promptTokens;
      (updates as Record<string, unknown>).completion_tokens = tokenUsage.completionTokens;
      (updates as Record<string, unknown>).total_tokens = tokenUsage.totalTokens;
      (updates as Record<string, unknown>).generation_time_ms = tokenUsage.generationTimeMs;
      (updates as Record<string, unknown>).model_used = tokenUsage.modelUsed;
    }

    return this.update(id, updates);
  },

  /** Mark job as failed */
  async markFailed(
    id: string,
    errorMessage: string,
    errorCode?: string,
  ): Promise<ServiceResponse<CcGenerationJobsRow>> {
    return this.update(id, {
      status: 'failed',
      error_message: errorMessage,
      error_code: errorCode ?? null,
      completed_at: new Date().toISOString(),
    });
  },

  /** Cancel a job */
  async cancel(id: string): Promise<ServiceResponse<CcGenerationJobsRow>> {
    return this.update(id, {
      status: 'cancelled',
      completed_at: new Date().toISOString(),
    });
  },

  /** Get recent jobs for a user */
  async listByUser(
    userId: string,
    limit = 20,
  ): Promise<ServiceResponse<CcGenerationJobsRow[]>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_generation_jobs')
        .select('*')
        .eq('created_by', userId)
        .order('created_at', { ascending: false })
        .limit(limit);

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: (data ?? []) as CcGenerationJobsRow[], error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải danh sách công việc';
      return { data: null, error: message, success: false };
    }
  },

  /** Create an iterate job (sửa script trong cùng session) */
  async createIterate(
    parentJobId: string,
    sessionId: string,
    instruction: string,
    userId: string,
  ): Promise<ServiceResponse<CcGenerationJobsRow>> {
    try {
      const parentJob = await this.getById(parentJobId);
      if (!parentJob.success || !parentJob.data) {
        return { data: null, error: 'Không tìm thấy job gốc', success: false };
      }

      const parent = parentJob.data;
      const inputParams = {
        ...(parent.input_params as Record<string, unknown>),
        action: 'iterate',
        session_id: sessionId,
        instruction,
        parent_job_id: parentJobId,
      };

      return this.create({
        job_type: parent.job_type,
        input_params: inputParams as Json,
        content_type: parent.content_type,
        track: parent.track,
        pillar: parent.pillar,
        persona: parent.persona,
        writing_mode: parent.writing_mode,
        created_by: userId,
        source: 'web_iterate',
        metadata: { parent_job_id: parentJobId, session_id: sessionId } as Json,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo iterate job';
      return { data: null, error: message, success: false };
    }
  },

  /** Create a submit_final job (gửi bản final để AI học) */
  async createSubmitFinal(
    sessionId: string,
    draftBody: string,
    finalBody: string,
    userNotes: string,
    userId: string,
  ): Promise<ServiceResponse<CcGenerationJobsRow>> {
    try {
      const inputParams = {
        action: 'submit_final',
        session_id: sessionId,
        draft_body: draftBody.slice(0, 5000),
        final_body: finalBody.slice(0, 5000),
        user_notes: userNotes,
      };

      return this.create({
        job_type: 'analysis',
        input_params: inputParams as Json,
        created_by: userId,
        source: 'web_feedback',
        metadata: { session_id: sessionId, feedback: true } as Json,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo feedback job';
      return { data: null, error: message, success: false };
    }
  },

  /** Get active (queued/processing) jobs count */
  async getActiveCount(userId: string): Promise<ServiceResponse<number>> {
    try {
      const supabase = getSupabase();
      const { count, error } = await supabase
        .from('cc_generation_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('created_by', userId)
        .in('status', ['queued', 'processing']);

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: count ?? 0, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi đếm công việc';
      return { data: null, error: message, success: false };
    }
  },
};
