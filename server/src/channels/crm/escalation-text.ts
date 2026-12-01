/**
 * Đổi tin khách thô thành câu người đọc được cho tin báo Telegram (01/12, chị Jennie):
 * webhook FB/IG ghi tệp đính kèm dạng `[image: https://scontent...]`, Zalo/CSKH ghi
 * `[Hình ảnh]` hoặc JSON `{"fileName","href"}` — dán nguyên vào Telegram thì chỉ thấy link dài.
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
const BRACKET_ATTACHMENT = /\[([a-z_]+):\s*[^\]]*\]/gi;
// `[Hình ảnh]` / `[image]` do Zalo, CSKH, facebook-web ghi.
const BRACKET_IMAGE_WORD = /\[(?:hình ảnh|image)\]/gi;
const URL_RE = /https?:\/\/[^\s)\]]+/gi;

export function describeCustomerMessage(raw: string, maxLen = 300): string {
  const counts = new Map<string, number>();
  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  let text = (raw ?? '').trim();

  // JSON tệp đính kèm của CSKH/Zalo: {"fileName":"x.pdf","href":"https://..."}
  if (text.startsWith('{')) {
    try {
      const j = JSON.parse(text) as { fileName?: string };
      if (j && typeof j.fileName === 'string') return `📎 Khách gửi tệp: ${j.fileName}`;
    } catch { /* không phải JSON — đọc như chữ thường */ }
  }

  text = text.replace(BRACKET_ATTACHMENT, (_m, type: string) => {
    bump(ATTACHMENT_LABEL[type.toLowerCase()] ? type.toLowerCase() : 'file');
    return ' ';
  });
  text = text.replace(BRACKET_IMAGE_WORD, () => { bump('image'); return ' '; });
  // Link trần còn lại: chỉ giữ tên miền.
  text = text.replace(URL_RE, (u) => {
    try { return `(link ${new URL(u).hostname.replace(/^www\./, '')})`; } catch { return '(link)'; }
  });
  text = text.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

  const parts: string[] = [];
  for (const [type, n] of counts) {
    const { icon, noun } = ATTACHMENT_LABEL[type];
    parts.push(`${icon} Khách gửi ${n} ${noun}`);
  }
  const attachLine = parts.join(', ');
  if (text.length > maxLen) text = `${text.slice(0, maxLen)}…`;

  if (attachLine && text) return `${attachLine}, kèm lời nhắn: "${text}"`;
  if (attachLine) return `${attachLine} (không kèm chữ) — xem trong Hộp thư`;
  return text || '(tin trống)';
}
