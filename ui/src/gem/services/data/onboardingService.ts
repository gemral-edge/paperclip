// ============================================================================
// Onboarding Service — Per-screen onboarding steps
// GEM Content Control Center
// ============================================================================

import { getSupabase } from '../api/supabase';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OnboardingStep {
  target: string;
  title: string;
  body: string;
  position: 'top' | 'bottom' | 'left' | 'right';
}

export type ScreenId =
  | 'dashboard'
  | 'ai-gen'
  | 'latc'
  | 'tmt'
  | 'short-clips'
  | 'social-posts'
  | 'thumbs'
  | 'image-gen'
  | 'calendar'
  | 'analytics'
  | 'repurpose'
  | 'funnels'
  | 'brand'
  | 'settings';

// ---------------------------------------------------------------------------
// Step Definitions
// ---------------------------------------------------------------------------

export const onboardingSteps: Record<ScreenId, OnboardingStep[]> = {
  dashboard: [
    {
      target: '.stat-cards',
      title: 'Bảng Điều Khiển',
      body: '4 chỉ số quan trọng nhất: kịch bản tạo, đang chờ, tỷ lệ hoàn thành, và thời gian trung bình.',
      position: 'bottom',
    },
    {
      target: '.content-pillars',
      title: '4 Trụ Cột → 3 Track',
      body: 'Phân bổ nội dung: Wealth 30%, Wellness 30%, Integration 40%. Đảm bảo cân bằng giữa các track.',
      position: 'right',
    },
    {
      target: '.quick-actions',
      title: 'Hành Động Nhanh',
      body: 'Tạo nội dung mới chỉ với 1 click. Chọn loại nội dung và bắt đầu ngay.',
      position: 'top',
    },
  ],
  'ai-gen': [
    {
      target: '.content-type-select',
      title: 'Loại Nội Dung',
      body: 'Chọn LATC (dài), TMT (drama), Short Clip, Social Post, hoặc Image Prompt.',
      position: 'bottom',
    },
    {
      target: '.persona-select',
      title: '7 Persona',
      body: 'Mỗi persona có ngôn ngữ và pain point riêng. Gen Z Trader cần số liệu, Spiritual Seeker cần tần số.',
      position: 'right',
    },
    {
      target: '.writing-mode',
      title: 'Phong Cách Viết',
      body: 'MODE 1: Trầm Tĩnh Thủ Thỉ — Sang, Thấm, Sâu. MODE 2: Đanh Thép Provocative — Brutal Honesty.',
      position: 'bottom',
    },
    {
      target: '.generate-btn',
      title: 'Tạo Nội Dung',
      body: 'AI sẽ tự đọc framework, brand voice rules, và tạo kịch bản đầy đủ tuân thủ 10 Quy Tắc Vàng.',
      position: 'left',
    },
  ],
  latc: [
    {
      target: '.structure-section',
      title: 'Cấu Trúc LATC',
      body: 'Hook + 5 Phần Chính + CTA + Closing = 4.000-5.500 từ, 20-35 phút.',
      position: 'right',
    },
    {
      target: '.golden-rules',
      title: '10 Quy Tắc Vàng',
      body: 'Mỗi kịch bản PHẢI tuân thủ 10 quy tắc: dual examples, prose flowing, GEM tools rải đều...',
      position: 'left',
    },
    {
      target: '.gem-tools-map',
      title: 'GEM Tools Mapping',
      body: 'Rải công cụ đều trong 5 phần, KHÔNG dồn cuối. Scanner, Whale Tracker, Backtesting...',
      position: 'bottom',
    },
  ],
  tmt: [
    {
      target: '.tmt-structure',
      title: 'Cấu Trúc TMT',
      body: '9 phần: Intro → Tổng Quan → 4 Phần Chính → Climax → Closing → CTA 4 Lớp.',
      position: 'right',
    },
    {
      target: '.emotional-arc',
      title: 'Cung Cảm Xúc',
      body: 'Từ nhẹ → nặng. Phần 1 tò mò, Phần 4 sốc, Climax cực điểm, Closing touching.',
      position: 'bottom',
    },
  ],
  'short-clips': [
    {
      target: '.clip-timeline',
      title: 'Timeline 5 Bước',
      body: 'Hook (3s) → Context (5s) → Core (15-40s) → CTA (5s) → End Card (2s).',
      position: 'bottom',
    },
    {
      target: '.platform-preview',
      title: 'Preview Nền Tảng',
      body: 'Xem trước clip trên TikTok, Instagram Reels, YouTube Shorts với kích thước thực.',
      position: 'left',
    },
  ],
  'social-posts': [
    {
      target: '.campaign-grid',
      title: 'Lịch 30 Ngày',
      body: 'Lên lịch bài đăng cho 30 ngày. Tự động phân bổ theo track và persona.',
      position: 'bottom',
    },
    {
      target: '.cta-patterns',
      title: 'CTA Patterns',
      body: '30 mẫu CTA xoay vòng. Mỗi tuần dùng pattern khác nhau để tránh lặp.',
      position: 'right',
    },
  ],
  thumbs: [
    {
      target: '.title-formulas',
      title: 'Công Thức Tiêu Đề',
      body: '4 công thức LATC + 5 công thức TMT. Mỗi tiêu đề tối đa 65 ký tự.',
      position: 'bottom',
    },
    {
      target: '.ab-variants',
      title: 'A/B/C Variants',
      body: 'Tạo 3 biến thể để test. So sánh CTR dự kiến và chọn tiêu đề tốt nhất.',
      position: 'right',
    },
  ],
  'image-gen': [
    {
      target: '.category-tabs',
      title: '8 Danh Mục',
      body: 'Thumbnail, Social Banner, Story, Quote Card, và nhiều loại khác.',
      position: 'bottom',
    },
    {
      target: '.color-system',
      title: 'Design System GEM',
      body: 'Sử dụng bảng màu thương hiệu: Gold, Purple, Cyan, Emerald. Đảm bảo nhất quán.',
      position: 'left',
    },
  ],
  calendar: [
    {
      target: '.calendar-grid',
      title: 'Lịch Nội Dung',
      body: 'Kéo thả sự kiện. Mon=Wealth, Wed=Wellness, Fri=Integration, Sun=Deep content.',
      position: 'bottom',
    },
    {
      target: '.track-distribution',
      title: 'Phân Bổ Track',
      body: 'Theo dõi tỷ lệ Wealth 30% / Wellness 30% / Integration 40% mỗi tuần.',
      position: 'right',
    },
  ],
  analytics: [
    {
      target: '.connect-yt',
      title: 'Kết Nối YouTube',
      body: 'Liên kết kênh YouTube để xem phân tích chi tiết về views, CTR, retention.',
      position: 'bottom',
    },
    {
      target: '.ai-analysis',
      title: 'AI Phân Tích',
      body: 'Claude phân tích dữ liệu hàng tuần: top performers, content gaps, action plan.',
      position: 'left',
    },
  ],
  repurpose: [
    {
      target: '.script-select',
      title: 'Chọn Kịch Bản',
      body: 'Chọn 1 kịch bản YouTube → tạo content cho 5 nền tảng khác nhau.',
      position: 'bottom',
    },
    {
      target: '.target-select',
      title: 'Chọn Đích',
      body: '5 Facebook Posts, 3 Email, 4 Short Clips, 1 Landing Page, 2 Community Questions.',
      position: 'right',
    },
  ],
  funnels: [
    {
      target: '.funnel-tabs',
      title: '3 Phễu Chuyển Đổi',
      body: 'Wealth (Trading), Wellness (Tâm Thức), Integration (Kết Hợp). Mỗi phễu có 4-6 bước.',
      position: 'bottom',
    },
    {
      target: '.cta-rules',
      title: 'Quy Tắc CTA',
      body: 'CTA trước closing, không nói giá trong video, tối đa 3 sản phẩm mỗi kịch bản.',
      position: 'left',
    },
  ],
  brand: [
    {
      target: '.golden-rules',
      title: '10 Quy Tắc Vàng',
      body: 'Mọi nội dung PHẢI tuân thủ. Brand voice checker tự động kiểm tra.',
      position: 'bottom',
    },
  ],
  settings: [
    {
      target: '.api-config',
      title: 'Cấu Hình API',
      body: 'Nhập Anthropic API Key, chọn model mặc định, điều chỉnh temperature.',
      position: 'bottom',
    },
  ],
};

// ---------------------------------------------------------------------------
// Onboarding Service
// ---------------------------------------------------------------------------

export const onboardingService = {
  /**
   * Get steps for a specific screen
   */
  getSteps(screenId: ScreenId): OnboardingStep[] {
    return onboardingSteps[screenId] ?? [];
  },

  /**
   * Check if user has completed onboarding for a screen
   */
  async isCompleted(userId: string, screenId: ScreenId): Promise<boolean> {
    const { data } = await getSupabase()
      .from('profiles')
      .select('onboarding_completed')
      .eq('id', userId)
      .single();

    const completed = (data as Record<string, unknown> | null)?.onboarding_completed as Record<string, boolean> | null;
    return completed?.[screenId] ?? false;
  },

  /**
   * Mark onboarding as completed for a screen
   */
  async markCompleted(userId: string, screenId: ScreenId): Promise<void> {
    const { data } = await getSupabase()
      .from('profiles')
      .select('onboarding_completed')
      .eq('id', userId)
      .single();

    const existing = ((data as Record<string, unknown> | null)?.onboarding_completed as Record<string, boolean>) ?? {};

    await getSupabase()
      .from('profiles')
      .update({
        onboarding_completed: { ...existing, [screenId]: true },
      })
      .eq('id', userId);
  },

  /**
   * Reset onboarding for a screen (replay)
   */
  async resetScreen(userId: string, screenId: ScreenId): Promise<void> {
    const { data } = await getSupabase()
      .from('profiles')
      .select('onboarding_completed')
      .eq('id', userId)
      .single();

    const existing = ((data as Record<string, unknown> | null)?.onboarding_completed as Record<string, boolean>) ?? {};
    delete existing[screenId];

    await getSupabase()
      .from('profiles')
      .update({ onboarding_completed: existing })
      .eq('id', userId);
  },

  /**
   * Reset all onboarding
   */
  async resetAll(userId: string): Promise<void> {
    await getSupabase()
      .from('profiles')
      .update({ onboarding_completed: {} })
      .eq('id', userId);
  },

  /**
   * Get all screen IDs
   */
  getAllScreenIds(): ScreenId[] {
    return Object.keys(onboardingSteps) as ScreenId[];
  },
};
