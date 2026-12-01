import { describe, expect, it } from 'vitest';
import { describeCustomerMessage } from '../channels/crm/escalation-text.js';

describe('describeCustomerMessage (tin báo Telegram dễ đọc)', () => {
  it('ảnh Facebook không chữ → câu tiếng Việt, không còn link', () => {
    const out = describeCustomerMessage(
      '[image: https://scontent.xx.fbcdn.net/v/t39.1997-6/39178562_1505_n.png?stp=cp0_dst&_nc_cat=1]',
    );
    expect(out).toBe('📷 Khách gửi 1 ảnh (không kèm chữ) — xem trong Hộp thư');
    expect(out).not.toMatch(/https?:|fbcdn/);
  });

  it('nhiều ảnh kèm chữ', () => {
    const out = describeCustomerMessage('[image: https://a/1.png] [image: https://a/2.png] giá bao nhiêu ạ');
    expect(out).toBe('📷 Khách gửi 2 ảnh, kèm lời nhắn: "giá bao nhiêu ạ"');
  });

  it('[Hình ảnh] của Zalo + video + audio', () => {
    expect(describeCustomerMessage('[Hình ảnh]')).toContain('📷 Khách gửi 1 ảnh');
    expect(describeCustomerMessage('[video: https://x/v.mp4]')).toContain('🎬 Khách gửi 1 video');
    expect(describeCustomerMessage('[audio: https://x/a.m4a]')).toContain('🎤 Khách gửi 1 tin nhắn thoại');
  });

  it('JSON tệp của CSKH → tên tệp', () => {
    expect(describeCustomerMessage('{"fileName":"don-hang.pdf","href":"https://x/y.pdf"}'))
      .toBe('📎 Khách gửi tệp: don-hang.pdf');
  });

  it('link trần trong chữ chỉ giữ tên miền; chữ thường giữ nguyên', () => {
    expect(describeCustomerMessage('xem giúp em https://www.shopee.vn/abc_def?x=1 nhé'))
      .toBe('xem giúp em (link shopee.vn) nhé');
    expect(describeCustomerMessage('Em muốn mua khóa Tier 1')).toBe('Em muốn mua khóa Tier 1');
  });
});
