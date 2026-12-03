// ============================================================================
// Notification Service (cc_notifications)
// GEM Content Control Center
// ============================================================================

import type {
  Notification,
  NotificationInsert,
  CcNotificationsInsert,
  ServiceResponse,
} from "@gem/types";
import { getSupabase } from "../api/supabase";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function client() {
  return getSupabase();
}

function serviceError<T>(message: string): ServiceResponse<T> {
  return { data: null, error: message, success: false };
}

function serviceOk<T>(data: T): ServiceResponse<T> {
  return { data, error: null, success: true };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Tạo thông báo mới cho người dùng.
 */
export async function create(
  notification: NotificationInsert
): Promise<ServiceResponse<Notification>> {
  try {
    const { data, error } =
      await client()
        ?.from("cc_notifications")
        ?.insert(notification as unknown as CcNotificationsInsert)
        ?.select("*")
        ?.single() ?? { data: null, error: null };

    if (error) {
      return serviceError(
        error?.message ?? "Không thể tạo thông báo. Vui lòng thử lại."
      );
    }

    if (!data) {
      return serviceError("Tạo thông báo thành công nhưng không nhận được dữ liệu trả về.");
    }

    return serviceOk(data as Notification);
  } catch (err: unknown) {
    const message =
      (err as Error)?.message ?? "Đã xảy ra lỗi không xác định khi tạo thông báo.";
    return serviceError(message);
  }
}

// ---------------------------------------------------------------------------
// Get Unread
// ---------------------------------------------------------------------------

/**
 * Lấy danh sách thông báo chưa đọc của người dùng, mới nhất trước.
 */
export async function getUnread(
  userId: string
): Promise<ServiceResponse<Notification[]>> {
  try {
    const { data, error } =
      await client()
        ?.from("cc_notifications")
        ?.select("*")
        ?.eq("user_id", userId)
        ?.eq("is_read", false)
        ?.order("created_at", { ascending: false }) ?? { data: null, error: null };

    if (error) {
      return serviceError(
        error?.message ?? "Không thể tải thông báo chưa đọc."
      );
    }

    return serviceOk((data as Notification[]) ?? []);
  } catch (err: unknown) {
    const message =
      (err as Error)?.message ??
      "Đã xảy ra lỗi không xác định khi tải thông báo chưa đọc.";
    return serviceError(message);
  }
}

// ---------------------------------------------------------------------------
// Mark As Read
// ---------------------------------------------------------------------------

/**
 * Đánh dấu một thông báo đã đọc.
 */
export async function markAsRead(
  id: string
): Promise<ServiceResponse<Notification>> {
  try {
    const { data, error } =
      await client()
        ?.from("cc_notifications")
        ?.update({ is_read: true })
        ?.eq("id", id)
        ?.select("*")
        ?.single() ?? { data: null, error: null };

    if (error) {
      return serviceError(
        error?.message ?? "Không thể đánh dấu thông báo đã đọc."
      );
    }

    if (!data) {
      return serviceError("Không tìm thấy thông báo cần cập nhật.");
    }

    return serviceOk(data as Notification);
  } catch (err: unknown) {
    const message =
      (err as Error)?.message ??
      "Đã xảy ra lỗi không xác định khi đánh dấu thông báo đã đọc.";
    return serviceError(message);
  }
}

// ---------------------------------------------------------------------------
// Mark All Read
// ---------------------------------------------------------------------------

/**
 * Đánh dấu tất cả thông báo của người dùng là đã đọc.
 */
export async function markAllRead(
  userId: string
): Promise<ServiceResponse<null>> {
  try {
    const { error } =
      await client()
        ?.from("cc_notifications")
        ?.update({ is_read: true })
        ?.eq("user_id", userId)
        ?.eq("is_read", false) ?? { error: null };

    if (error) {
      return serviceError(
        error?.message ??
          "Không thể đánh dấu tất cả thông báo là đã đọc."
      );
    }

    return serviceOk(null);
  } catch (err: unknown) {
    const message =
      (err as Error)?.message ??
      "Đã xảy ra lỗi không xác định khi đánh dấu tất cả thông báo đã đọc.";
    return serviceError(message);
  }
}

// ---------------------------------------------------------------------------
// Get Unread Count
// ---------------------------------------------------------------------------

/**
 * Đếm số thông báo chưa đọc của người dùng.
 */
export async function getCount(
  userId: string
): Promise<ServiceResponse<number>> {
  try {
    const { count, error } =
      await client()
        ?.from("cc_notifications")
        ?.select("id", { count: "exact", head: true })
        ?.eq("user_id", userId)
        ?.eq("is_read", false) ?? { count: null, error: null };

    if (error) {
      return serviceError(
        error?.message ?? "Không thể đếm số thông báo chưa đọc."
      );
    }

    return serviceOk(count ?? 0);
  } catch (err: unknown) {
    const message =
      (err as Error)?.message ??
      "Đã xảy ra lỗi không xác định khi đếm thông báo chưa đọc.";
    return serviceError(message);
  }
}
