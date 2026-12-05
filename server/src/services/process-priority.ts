/**
 * Process priority guard — GEMRAL 05/12.
 *
 * Máy chủ Paperclip phục vụ chị Jennie trực tiếp (Hộp thư, dashboard) nên KHÔNG được chạy ở
 * mức ưu tiên thấp. Gốc sự cố 05/12: pm2 được tác vụ hẹn giờ Windows ("PM2-Resurrect",
 * "PM2_AutoResurrect") bật lên với Priority mặc định 7 = BelowNormal, nên pm2 và MỌI app nó
 * sinh ra (có máy chủ này) chạy BelowNormal. Khi bộ kiểm trước khi đẩy code chạy hàng chục
 * tiến trình song song và đẩy CPU 16 nhân lên 100%, máy chủ bị bỏ đói CPU: vòng lặp sự kiện
 * đứng tới 21,7 giây (event-loop-monitor), Hộp thư hiện khung xám rất lâu.
 *
 * Tự nâng về Normal lúc khởi động để không phụ thuộc việc ai/cách nào bật pm2. Nâng từ
 * BelowNormal lên Normal không cần quyền quản trị trên Windows.
 */
import { constants, getPriority, setPriority } from "node:os";

export type PriorityApi = {
  get: () => number;
  set: (priority: number) => void;
};

const defaultApi: PriorityApi = {
  get: () => getPriority(0),
  set: (p) => setPriority(0, p),
};

/**
 * Trả về mô tả việc đã làm. Trong libuv, số càng LỚN = ưu tiên càng THẤP
 * (PRIORITY_BELOW_NORMAL = 10 > PRIORITY_NORMAL = 0). Chỉ nâng khi đang thấp hơn Normal;
 * không bao giờ hạ máy chủ đang chạy cao hơn.
 */
export function ensureNormalPriority(api: PriorityApi = defaultApi): { before: number; after: number; changed: boolean } {
  const normal = constants.priority.PRIORITY_NORMAL;
  const before = api.get();
  if (before <= normal) return { before, after: before, changed: false };
  api.set(normal);
  return { before, after: api.get(), changed: true };
}
