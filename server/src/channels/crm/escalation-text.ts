/**
 * Đổi tin khách thô thành câu người đọc được cho tin báo Telegram (01/12, chị Jennie):
 * - webhook FB/IG ghi tệp đính kèm dạng `[image: https://scontent...]`;
 * - Zalo ghi ảnh dạng JSON `{"title","description","href","thumb",...}` (title = chữ khách gõ kèm ảnh);
 * - CSKH ghi `[Hình ảnh]` hoặc JSON `{"fileName","href"}`.
 * Tin nhiều dòng = nhiều tin khách gom lại (debounce nối bằng "\n") → đọc TỪNG dòng, không cắt
 * cả cụm ở 300 ký tự (cắt cũ làm JSON ảnh Zalo nuốt mất câu chữ khách gửi sau ảnh).
 */

const ATTACHMENT_LABEL: Record<string, { icon: string; noun: string }> = {
  image: { icon: '📷', noun: 'ảnh' },
  photo: { icon: '📷', noun: 'ảnh' },
  video: { icon: '🎬', noun: 'video' },
  audio: { icon: '🎤', noun: 'tin nhắn thoại' },
  voice: { icon: '🎤', noun: 'tin nhắn thoại' },
  file: { icon: '📎', noun: 'tệp' },
  sticker: { icon: '🙂', noun: 'sticker' },
  fallback: { icon: '🔗', noun: 'link chia sẻ' },
  share: { icon: '🔗', noun: 'link chia sẻ' },
};

// `[image: url]`, `[video: no-url]` … do webhook Facebook/Instagram sinh ra.
const BRACKET_ATTACHMENT = /\[([a-z_]+):\s*([^\]]*)\]/gi;
// `[Hình ảnh]` / `[image]` do Zalo, CSKH, facebook-web ghi.
const BRACKET_IMAGE_WORD = /\[(?:hình ảnh|image)\]/gi;
const URL_RE = /https?:\/\/[^\s)\]"]+/gi;

export interface ParsedCustomerMessage {
  /** Câu chữ khách gõ (đã bỏ link/mã tệp đính kèm). */
  text: string;
  /** Link ảnh khách gửi (để Telegram hiện ảnh xem trước). */
  imageUrls: string[];
  /** Đếm tệp đính kèm theo loại (image/video/file…). */
  counts: Map<string, number>;
  fileNames: string[];
}

function isHttpUrl(s: unknown): s is string {
  return typeof s === 'string' && /^https?:\/\//i.test(s.trim());
}

export function parseCustomerMessage(raw: string): ParsedCustomerMessage {
  const counts = new Map<string, number>();
  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const imageUrls: string[] = [];
  const fileNames: string[] = [];
  const textParts: string[] = [];

  for (const line of String(raw ?? '').split('\n')) {
    let t = line.trim();
    if (!t) continue;

    if (t.startsWith('{')) {
      let j: Record<string, unknown> | null = null;
      try { j = JSON.parse(t) as Record<string, unknown>; } catch { j = null; }
      if (j && typeof j === 'object') {
        if (typeof j.fileName === 'string') {
          bump('file');
          fileNames.push(j.fileName);
          continue;
        }
        const img = isHttpUrl(j.href) ? j.href : isHttpUrl(j.thumb) ? j.thumb : null;
        if (img) {
          bump('image');
          imageUrls.push(img);
          const caption = [j.title, j.description]
            .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
            .join(' ');
          if (caption) textParts.push(caption.trim());
          continue;
        }
        // JSON lạ: lấy chữ đọc được nếu có, không dán cả khối.
        const words = [j.title, j.description, j.msg, j.text]
          .filter((x): x is string => typeof x === 'string' && x.trim() !== '');
        if (words.length) textParts.push(words.join(' '));
        else bump('file');
        continue;
      }
    }

    t = t.replace(BRACKET_ATTACHMENT, (_m, type: string, url: string) => {
      const key = ATTACHMENT_LABEL[type.toLowerCase()] ? type.toLowerCase() : 'file';
      bump(key);
      if ((key === 'image' || key === 'photo') && isHttpUrl(url)) imageUrls.push(url.trim());
      return ' ';
    });
    t = t.replace(BRACKET_IMAGE_WORD, () => { bump('image'); return ' '; });
    // Link trần còn lại: chỉ giữ tên miền.
    t = t.replace(URL_RE, (u) => {
      try { return `(link ${new URL(u).hostname.replace(/^www\./, '')})`; } catch { return '(link)'; }
    });
    t = t.replace(/\s+/g, ' ').trim();
    if (t) textParts.push(t);
  }

  return { text: textParts.join('\n'), imageUrls, counts, fileNames };
}

export function describeCustomerMessage(raw: string, maxLen = 600): string {
  const p = parseCustomerMessage(raw);
  const parts: string[] = [];
  for (const [type, n] of p.counts) {
    const { icon, noun } = ATTACHMENT_LABEL[type];
    if (type === 'file' && p.fileNames.length) {
      parts.push(`${icon} Khách gửi tệp: ${p.fileNames.join(', ')}`);
    } else {
      parts.push(`${icon} Khách gửi ${n} ${noun}`);
    }
  }
  const attachLine = parts.join(', ');
  let text = p.text;
  if (text.length > maxLen) text = `${text.slice(0, maxLen)}…`;

  if (attachLine && text) return `${attachLine}, kèm lời nhắn:\n"${text}"`;
  if (attachLine) return `${attachLine} (không kèm chữ)`;
  return text || '(tin trống)';
}
