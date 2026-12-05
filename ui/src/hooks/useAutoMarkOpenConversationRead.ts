// Chat đang mở + chị đang nhìn trang ⇒ tin mới vào ĐÚNG cuộc đó tự tính là đã đọc (như Messenger/Zalo).
// Gốc lỗi 05/12: Hộp thư chỉ đánh dấu đã đọc lúc BẤM chọn hội thoại (handleSelect). Tin đến khi cuộc
// chat đã mở sẵn làm unread_count tăng lại, chấm đỏ + số ở menu bên trái đứng mãi, chị phải bấm lại
// đúng dòng đó trong danh sách mới tắt.
import { useEffect } from "react";

export function shouldAutoMarkRead(input: {
  selectedKey: string | null;
  unreadCount: number;
  visible: boolean;
  focused: boolean;
}): boolean {
  // Tab ẩn / cửa sổ khác đang được dùng ⇒ chị chưa thấy tin ⇒ giữ chưa đọc để còn báo.
  return Boolean(input.selectedKey) && input.unreadCount > 0 && input.visible && input.focused;
}

export function useAutoMarkOpenConversationRead(
  selectedKey: string | null,
  unreadCount: number,
  markRead: (key: string) => Promise<unknown>,
): void {
  useEffect(() => {
    if (!selectedKey || unreadCount <= 0) return;
    let done = false;
    const markIfViewing = () => {
      if (done) return;
      const ok = shouldAutoMarkRead({
        selectedKey,
        unreadCount,
        visible: document.visibilityState === "visible",
        focused: document.hasFocus(),
      });
      if (!ok) return;
      done = true;
      markRead(selectedKey).catch(() => {
        done = false; // lỗi mạng ⇒ lần focus/ tin kế tiếp thử lại
      });
    };
    markIfViewing();
    // Tin đến lúc chị đang ở tab khác: quay lại trang là tự đánh dấu.
    window.addEventListener("focus", markIfViewing);
    document.addEventListener("visibilitychange", markIfViewing);
    return () => {
      window.removeEventListener("focus", markIfViewing);
      document.removeEventListener("visibilitychange", markIfViewing);
    };
  }, [selectedKey, unreadCount, markRead]);
}
