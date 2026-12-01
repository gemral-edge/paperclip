import { describe, expect, it } from 'vitest';
import { describeCustomerMessage, parseCustomerMessage } from '../channels/crm/escalation-text.js';

const ZALO_PHOTO = JSON.stringify({
  title: '',
  description: '',
  href: 'https://photo-stal-36.zdn.vn/no/jpg/48d2/2aOb.jpg',
  thumb: 'https://photo-stal-36.zdn.vn/no/jpg/48d2/2aOb.jpg',
  childnumber: 0,
  action: '',
  params: JSON.stringify({ thumb_height: 720, thumb_width: 960 }),
});

describe('describeCustomerMessage (tin báo Telegram dễ đọc)', () => {
  it('ảnh Facebook không chữ → câu tiếng Việt, không còn link', () => {
    const raw = '[image: https://scontent.xx.fbcdn.net/v/t39.1997-6/39178562_1505_n.png?stp=cp0_dst&_nc_cat=1]';
    const out = describeCustomerMessage(raw);
    expect(out).toBe('📷 Khách gửi 1 ảnh (không kèm chữ)');
    expect(out).not.toMatch(/https?:|fbcdn/);
    expect(parseCustomerMessage(raw).imageUrls).toHaveLength(1);
  });

  it('ảnh Zalo (JSON) + câu chữ gửi sau → hiện cả 2, chữ không bị JSON nuốt mất', () => {
    const raw = `${ZALO_PHOTO}\nviên này giá bao nhiêu vậy shop`;
    expect(describeCustomerMessage(raw)).toBe('📷 Khách gửi 1 ảnh, kèm lời nhắn:\n"viên này giá bao nhiêu vậy shop"');
    expect(parseCustomerMessage(raw).imageUrls).toEqual(['https://photo-stal-36.zdn.vn/no/jpg/48d2/2aOb.jpg']);
  });

  it('ảnh Zalo có chú thích (title) → lấy chú thích làm lời nhắn', () => {
    const raw = JSON.stringify({ title: 'thạch anh tím này còn không', href: 'https://photo.zdn.vn/a.jpg' });
    expect(describeCustomerMessage(raw)).toContain('"thạch anh tím này còn không"');
  });

  it('nhiều ảnh kèm chữ', () => {
    const out = describeCustomerMessage('[image: https://a/1.png] [image: https://a/2.png] giá bao nhiêu ạ');
    expect(out).toBe('📷 Khách gửi 2 ảnh, kèm lời nhắn:\n"giá bao nhiêu ạ"');
  });

  it('[Hình ảnh] của Zalo + video + audio', () => {
    expect(describeCustomerMessage('[Hình ảnh]')).toContain('📷 Khách gửi 1 ảnh');
    expect(describeCustomerMessage('[video: https://x/v.mp4]')).toContain('🎬 Khách gửi 1 video');
    expect(describeCustomerMessage('[audio: https://x/a.m4a]')).toContain('🎤 Khách gửi 1 tin nhắn thoại');
  });

  it('JSON tệp của CSKH → tên tệp', () => {
    expect(describeCustomerMessage('{"fileName":"don-hang.pdf","href":"https://x/y.pdf"}'))
      .toBe('📎 Khách gửi tệp: don-hang.pdf (không kèm chữ)');
  });

  it('link trần trong chữ chỉ giữ tên miền; chữ thường giữ nguyên', () => {
    expect(describeCustomerMessage('xem giúp em https://www.shopee.vn/abc_def?x=1 nhé'))
      .toBe('xem giúp em (link shopee.vn) nhé');
    expect(describeCustomerMessage('Em muốn mua khóa Tier 1')).toBe('Em muốn mua khóa Tier 1');
  });
});
