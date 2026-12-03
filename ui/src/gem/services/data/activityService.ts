// ============================================================================
// Activity Logging Service (cc_activity_log)
// GEM Content Control Center
// ============================================================================

import type {
  CcActivityLogRow,
  ActivityLogParams,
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
// Log Activity
// ---------------------------------------------------------------------------

/**
 * Ghi lại một hoạt động vào bảng `cc_activity_log`.
 *
 * Tất cả các hoạt động quan trọng (tạo, sửa, xoá, phê duyệt, v.v.)
 * nên được ghi lại thông qua hàm này.
 */
export async function log(
  params: ActivityLogParams
): Promise<ServiceResponse<CcActivityLogRow>> {
  try {
    const { data, error } =
      await client()
        ?.from("cc_activity_log")
        ?.insert({
          user_id: params?.user_id,
          action: params?.action,
          entity_type: params?.entity_type as CcActivityLogRow['entity_type'],
          entity_id: params?.entity_id ?? '',
          metadata: (params?.metadata ?? {}) as Record<string, unknown>,
          ip_address: params?.ip_address ?? null,
        } as never)
        ?.select("*")
        ?.single() ?? { data: null, error: null };

    if (error) {
      return serviceError(
        error?.message ?? "Không thể ghi nhật ký hoạt động. Vui lòng thử lại."
      );
    }

    if (!data) {
      return serviceError(
        "Ghi nhật ký thành công nhưng không nhận được dữ liệu trả về."
      );
    }

    return serviceOk(data as CcActivityLogRow);
  } catch (err: unknown) {
    const message =
      (err as Error)?.message ??
      "Đã xảy ra lỗi không xác định khi ghi nhật ký hoạt động.";
    return serviceError(message);
  }
}
