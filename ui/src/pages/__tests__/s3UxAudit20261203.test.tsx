// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmProvider } from "@/components/ConfirmDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const navigateMock = vi.fn();
vi.mock("react-router-dom", () => ({
  useNavigate: () => navigateMock,
}));

const apiGetMock = vi.fn();
const apiPutMock = vi.fn();
vi.mock("@/api/client", () => ({
  api: {
    get: (...args: unknown[]) => apiGetMock(...args),
    put: (...args: unknown[]) => apiPutMock(...args),
  },
}));

const getStatsMock = vi.fn();
const listSessionsMock = vi.fn();
vi.mock("@/api/channels", () => ({
  channelsApi: {
    getStats: (...args: unknown[]) => getStatsMock(...args),
    listSessions: (...args: unknown[]) => listSessionsMock(...args),
  },
}));

import { AgentFilesTab } from "../agents/AgentFilesTab";
import { ChannelsOverview } from "../channels/ChannelsOverview";

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
}

describe("S3 UX Audit 2026-12-03 — Paperclip UI pages", () => {
  const containers: HTMLElement[] = [];

  afterEach(() => {
    vi.clearAllMocks();
    while (containers.length > 0) {
      containers.pop()?.remove();
    }
  });

  it("AgentFilesTab renders QueryErrorState with Retry on load error and handles reload + aria-label", async () => {
    apiGetMock.mockRejectedValueOnce(new Error("Agent files offline"));
    const el = document.createElement("div");
    document.body.appendChild(el);
    containers.push(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        <QueryClientProvider client={makeClient()}>
          <ConfirmProvider>
            <AgentFilesTab slug="ux-auditor" />
          </ConfirmProvider>
        </QueryClientProvider>,
      );
    });

    await waitForCondition(() => Boolean(el.querySelector('[role="alert"]')));
    const alertEl = el.querySelector('[role="alert"]');
    expect(alertEl).not.toBeNull();
    expect(alertEl?.textContent).toContain("Agent files offline");
    expect(el.textContent).toContain("Retry");

    apiGetMock.mockResolvedValueOnce({
      files: [{ name: "SOUL.md", missing: false, size: 12, content: "hello", updatedAt: "bad-date" }],
    });

    const retryBtn = Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Retry");
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn?.click();
    });

    await waitForCondition(() => Boolean(el.querySelector("textarea")));
    const textarea = el.querySelector("textarea");
    expect(textarea?.getAttribute("aria-label")).toContain("SOUL.md");
    expect(el.textContent).not.toContain("Invalid Date");

    act(() => root.unmount());
  });

  it("ChannelsOverview shows QueryErrorState on stats/sessions failure and navigates via keyboard Enter", async () => {
    getStatsMock.mockRejectedValueOnce(new Error("Stats offline"));
    listSessionsMock.mockRejectedValueOnce(new Error("Sessions offline"));

    const el = document.createElement("div");
    document.body.appendChild(el);
    containers.push(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        <QueryClientProvider client={makeClient()}>
          <ChannelsOverview />
        </QueryClientProvider>,
      );
    });

    await waitForCondition(() => el.querySelectorAll('[role="alert"]').length >= 2);
    const alerts = el.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBeGreaterThanOrEqual(2);
    expect(el.textContent).toContain("Stats offline");
    expect(el.textContent).toContain("Sessions offline");

    const zaloCard = Array.from(el.querySelectorAll('[role="button"]')).find((node) =>
      node.getAttribute("aria-label")?.includes("Zalo"),
    );
    expect(zaloCard).toBeDefined();
    act(() => {
      zaloCard?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(navigateMock).toHaveBeenCalledWith("../channels/zalo-personal");

    act(() => root.unmount());
  });
});
