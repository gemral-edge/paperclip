// ============================================================================
// Social Post CRUD Service
// GEM Content Control Center
// ============================================================================

import { getSupabase } from '../api/supabase';
import type {
  CcSocialPostsRow,
  CcSocialPostsInsert,
  CcSocialPostsUpdate,
  SocialPlatform,
  SocialPostStatus,
  ContentType,
} from '@gem/types';
import type { ServiceResponse } from '@gem/types';

// ---------------------------------------------------------------------------
// Filter params
// ---------------------------------------------------------------------------

export interface SocialPostListParams {
  readonly platform?: SocialPlatform;
  readonly status?: SocialPostStatus;
  readonly contentType?: ContentType;
  readonly scriptId?: string;
  readonly search?: string;
  readonly page?: number;
  readonly pageSize?: number;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export const socialPostService = {
  /** List posts with filters */
  async list(params: SocialPostListParams = {}): Promise<ServiceResponse<{
    posts: CcSocialPostsRow[];
    total: number;
  }>> {
    try {
      const supabase = getSupabase();
      const page = params.page ?? 1;
      const pageSize = params.pageSize ?? 20;
      const offset = (page - 1) * pageSize;

      let query = supabase
        .from('cc_social_posts')
        .select('*', { count: 'exact' });

      if (params.platform) query = query.eq('platform', params.platform);
      if (params.status) query = query.eq('status', params.status);
      if (params.contentType) query = query.eq('content_type', params.contentType);
      if (params.scriptId) query = query.eq('script_id', params.scriptId);
      if (params.search) query = query.ilike('content', `%${params.search}%`);

      query = query
        .order('created_at', { ascending: false })
        .range(offset, offset + pageSize - 1);

      const { data, error, count } = await query;

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return {
        data: { posts: (data ?? []) as CcSocialPostsRow[], total: count ?? 0 },
        error: null,
        success: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải bài đăng';
      return { data: null, error: message, success: false };
    }
  },

  /** Get single post */
  async getById(id: string): Promise<ServiceResponse<CcSocialPostsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_social_posts')
        .select('*')
        .eq('id', id)
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcSocialPostsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải bài đăng';
      return { data: null, error: message, success: false };
    }
  },

  /** Create a post */
  async create(post: CcSocialPostsInsert): Promise<ServiceResponse<CcSocialPostsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_social_posts')
        .insert(post)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcSocialPostsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo bài đăng';
      return { data: null, error: message, success: false };
    }
  },

  /** Create multiple posts (batch campaign) */
  async createBatch(posts: CcSocialPostsInsert[]): Promise<ServiceResponse<CcSocialPostsRow[]>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_social_posts')
        .insert(posts)
        .select();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: (data ?? []) as CcSocialPostsRow[], error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tạo chiến dịch';
      return { data: null, error: message, success: false };
    }
  },

  /** Update a post */
  async update(id: string, updates: CcSocialPostsUpdate): Promise<ServiceResponse<CcSocialPostsRow>> {
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('cc_social_posts')
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: data as CcSocialPostsRow, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi cập nhật bài đăng';
      return { data: null, error: message, success: false };
    }
  },

  /** Schedule a post */
  async schedule(id: string, scheduledAt: string): Promise<ServiceResponse<CcSocialPostsRow>> {
    return this.update(id, { status: 'scheduled', scheduled_at: scheduledAt });
  },

  /** Mark as published */
  async markPublished(
    id: string,
    externalPostId?: string,
    externalUrl?: string,
  ): Promise<ServiceResponse<CcSocialPostsRow>> {
    return this.update(id, {
      status: 'published',
      published_at: new Date().toISOString(),
      external_post_id: externalPostId ?? null,
      external_post_url: externalUrl ?? null,
    });
  },

  /** Delete a post */
  async remove(id: string): Promise<ServiceResponse<null>> {
    try {
      const supabase = getSupabase();
      const { error } = await supabase
        .from('cc_social_posts')
        .delete()
        .eq('id', id);

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: null, error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi xóa bài đăng';
      return { data: null, error: message, success: false };
    }
  },

  /** Get posts for a campaign (grouped by date range) */
  async getCampaignPosts(
    startDate: string,
    endDate: string,
    platform?: SocialPlatform,
  ): Promise<ServiceResponse<CcSocialPostsRow[]>> {
    try {
      const supabase = getSupabase();
      let query = supabase
        .from('cc_social_posts')
        .select('*')
        .gte('scheduled_at', startDate)
        .lte('scheduled_at', endDate);

      if (platform) query = query.eq('platform', platform);

      query = query.order('scheduled_at', { ascending: true });

      const { data, error } = await query;

      if (error) {
        return { data: null, error: error.message, success: false };
      }

      return { data: (data ?? []) as CcSocialPostsRow[], error: null, success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi tải chiến dịch';
      return { data: null, error: message, success: false };
    }
  },
};
