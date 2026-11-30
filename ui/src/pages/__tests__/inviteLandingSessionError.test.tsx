// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getSessionMock = vi.fn();
const getHealthMock = vi.fn();
const getInviteMock = vi.fn();

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [k: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  useParams: () => ({ token: "tok-invite-1" }),
}));

vi.mock("../../api/auth", () => ({
  authApi: {
    getSession: (...args: unknown[]) => getSessionMock(...args),
  },
}));

vi.mock("../../api/health", () => ({
  healthApi: {
    get: (...args: unknown[]) => getHealthMock(...args),
  },
}));

vi.mock("../../api/access", () => ({
  accessApi: {
    getInvite: (...args: unknown[]) => getInviteMock(...args),
    acceptInvite: vi.fn(),
  },
}));

import { InviteLandingPage } from "../InviteLanding";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function renderWithClient(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("GEM-3077 — InviteLandingPage query error recovery & date guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getHealthMock.mockResolvedValue({ deploymentMode: "authenticated" });
    getInviteMock.mockResolvedValue({
      id: "inv-1",
      companyName: "Gemral",
      inviteType: "member",
      allowedJoinTypes: "both",
      expiresAt: "2026-12-31T00:00:00Z",
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("hiển thị QueryErrorState với Retry khi sessionQuery.error xảy ra thay vì báo nhầm Sign in required", async () => {
    getSessionMock.mockRejectedValueOnce(new Error("session gateway down"));

    const { container, unmount } = renderWithClient(<InviteLandingPage />);
    await flush();
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("session gateway down");
    expect(container.textContent).not.toContain("Sign in or create an account");

    getSessionMock.mockResolvedValueOnce({ user: { id: "u-1" } });
    const retryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    await flush();
    expect(getSessionMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Join Gemral");
    unmount();
  });

  it("hiển thị QueryErrorState với Retry khi healthQuery.error xảy ra", async () => {
    getHealthMock.mockRejectedValueOnce(new Error("health check failed"));
    getSessionMock.mockResolvedValue({ user: { id: "u-1" } });

    const { container, unmount } = renderWithClient(<InviteLandingPage />);
    await flush();
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("health check failed");

    getHealthMock.mockResolvedValueOnce({ deploymentMode: "authenticated" });
    const retryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    await flush();
    expect(getHealthMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Join Gemral");
    unmount();
  });

  it("không hiển thị Invalid Date khi invite.expiresAt không hợp lệ", async () => {
    getSessionMock.mockResolvedValue({ user: { id: "u-1" } });
    getInviteMock.mockResolvedValueOnce({
      id: "inv-2",
      companyName: "Gemral",
      inviteType: "member",
      allowedJoinTypes: "both",
      expiresAt: "bad-date",
    });

    const { container, unmount } = renderWithClient(<InviteLandingPage />);
    await flush();
    await flush();

    expect(container.textContent).toContain("Invite expires —.");
    expect(container.textContent).not.toContain("Invalid Date");
    unmount();
  });

  it("hiển thị alert với nút Retry >=44px khi inviteQuery.error xảy ra", async () => {
    getSessionMock.mockResolvedValue({ user: { id: "u-1" } });
    getInviteMock.mockRejectedValueOnce(new Error("invite expired"));

    const { container, unmount } = renderWithClient(<InviteLandingPage />);
    await flush();
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("invite expired");
    const retryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    expect(retryBtn!.className).toContain("min-h-[44px]");
    unmount();
  });
});
