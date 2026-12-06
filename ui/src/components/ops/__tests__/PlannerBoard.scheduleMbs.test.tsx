// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PlannerBoard,
  SCHEDULE_ALL_EXECUTE_URL,
  runPipelineExecuteScript,
} from "../PlannerBoard";

const pushToastMock = vi.fn();
const confirmMock = vi.fn();

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: pushToastMock }),
}));

vi.mock("@/components/ConfirmDialog", () => ({
  useConfirm: () => confirmMock,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function sseStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

describe("PlannerBoard Lên Lịch MBS — POST SSE thay cho window.open GET (GEM-3530)", () => {
  const realFetch = globalThis.fetch;
  let container: HTMLDivElement;

  beforeEach(() => {
    pushToastMock.mockReset();
    confirmMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    container.remove();
    vi.restoreAllMocks();
  });

  it("runPipelineExecuteScript gửi POST + đọc SSE chia chunk tới exit 0", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        sseStreamFromChunks([
          'data: {"type":"start","script":"schedule_all"}\n\ndata: {"type":"std',
          'out","text":"Đã lên lịch 3 bài\\n"}\n\ndata: {"type":"stderr","text":"warn"}\n\n',
          'data: {"type":"exit","code":0,"script":"schedule_all"}\n\n',
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const lines: string[] = [];
    const onExit = vi.fn();
    const res = await runPipelineExecuteScript("schedule_all", {
      onLine: (l) => lines.push(l),
      onExit,
    });

    expect(res.exitCode).toBe(0);
    expect(onExit).toHaveBeenCalledWith(0);
    expect(lines).toEqual([
      "Bắt đầu chạy schedule_all...",
      "Đã lên lịch 3 bài",
      "warn",
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      SCHEDULE_ALL_EXECUTE_URL,
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
      }),
    );
  });

  it("runPipelineExecuteScript xử lý exit!=0, error event và ném lỗi khi HTTP 404/410/400", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        sseStreamFromChunks([
          'data: {"type":"error","message":"Script lỗi"}\n\n',
          'data: {"type":"exit","code":2}\n\n',
        ]),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const onError = vi.fn();
    const onExit = vi.fn();
    const res = await runPipelineExecuteScript("schedule_all", {
      onLine: () => {},
      onError,
      onExit,
    });
    expect(res.exitCode).toBe(2);
    expect(onError).toHaveBeenCalledWith("Script lỗi");
    expect(onExit).toHaveBeenCalledWith(2);

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "API route not found" }), { status: 404 }),
    ) as unknown as typeof fetch;

    await expect(
      runPipelineExecuteScript("schedule_all", { onLine: () => {} }),
    ).rejects.toThrow("API route not found");
  });

  it("bấm nút Lên Lịch MBS trên PlannerBoard gọi POST SSE và KHÔNG gọi window.open", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === SCHEDULE_ALL_EXECUTE_URL) {
        return new Response(
          sseStreamFromChunks([
            'data: {"type":"stdout","text":"Xong lịch MBS"}\n\n',
            'data: {"type":"exit","code":0}\n\n',
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (url.includes("/planner/plans")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes("/planner?")) {
        return new Response(JSON.stringify({ calendar: {}, unassigned: [], total_assigned: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <PlannerBoard />
        </QueryClientProvider>,
      );
    });

    const btn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Lên Lịch MBS"),
    );
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(openSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      SCHEDULE_ALL_EXECUTE_URL,
      expect.objectContaining({ method: "POST" }),
    );
    const dialog = container.querySelector('[role="dialog"][aria-label="Lên Lịch Meta Business Suite"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain("Xong lịch MBS");
    expect(pushToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ tone: "success" }),
    );

    await act(async () => {
      root.unmount();
    });
  });
});
