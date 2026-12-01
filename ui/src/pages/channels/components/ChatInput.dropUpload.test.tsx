// @vitest-environment jsdom
// Kéo-thả / chọn nhiều ảnh trong Hộp thư (01/12): mỗi ảnh gửi 1 lần, đúng thứ tự, lọc tệp không phải ảnh.

import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInput, acceptsFile, type ChatInputHandle } from "./ChatInput";

const uploadImageMock = vi.fn();

vi.mock("@/api/channels", () => ({
  channelsApi: { uploadImage: (...args: unknown[]) => uploadImageMock(...args) },
}));
vi.mock("@/lib/prompt-dialog", () => ({ promptDialog: vi.fn() }));

const img = (name: string) => new File(["x"], name, { type: "image/png" });
const pdf = (name: string) => new File(["x"], name, { type: "application/pdf" });

describe("ChatInput multi-image upload", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    uploadImageMock.mockReset();
  });

  afterEach(() => {
    container.remove();
  });

  async function mount(channelName: string) {
    const ref = createRef<ChatInputHandle>();
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ChatInput ref={ref} onSend={vi.fn()} channelName={channelName} threadId="t1" threadType="dm" />,
      );
    });
    return ref;
  }

  it("sends every image in order and skips non-images on Zalo", async () => {
    uploadImageMock.mockResolvedValue({ success: true });
    const ref = await mount("zalo-personal-1");
    await act(async () => {
      await ref.current!.uploadFiles([img("a.png"), pdf("b.pdf"), img("c.png")]);
    });
    expect(uploadImageMock.mock.calls.map((c) => (c[2] as File).name)).toEqual(["a.png", "c.png"]);
    expect(container.textContent).toContain("Bỏ qua 1 tệp không phải ảnh");
  });

  it("keeps sending after one image fails and reports the failure", async () => {
    uploadImageMock
      .mockResolvedValueOnce({ success: false, error: "lỗi Zalo" })
      .mockResolvedValueOnce({ success: true });
    const ref = await mount("zalo-personal-1");
    await act(async () => {
      await ref.current!.uploadFiles([img("a.png"), img("b.png")]);
    });
    expect(uploadImageMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("a.png: lỗi Zalo");
  });

  it("CSKH channel accepts any file type", () => {
    expect(acceptsFile("cskh-app", pdf("x.pdf"))).toBe(true);
    expect(acceptsFile("zalo-personal-1", pdf("x.pdf"))).toBe(false);
  });
});
