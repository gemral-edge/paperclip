// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfirmProvider } from "@/components/ConfirmDialog";

const getSessionMock = vi.fn();
const getCliAuthChallengeMock = vi.fn();
const getBoardClaimStatusMock = vi.fn();
const listHeartbeatsMock = vi.fn();

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [k: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  useParams: () => ({ id: "cli-1", token: "tok-1" }),
  useSearchParams: () => [new URLSearchParams("token=sec-1&code=9999"), vi.fn()],
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/instance/settings/heartbeats", search: "", hash: "" }),
}));

vi.mock("../../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../../api/auth", () => ({
  authApi: {
    getSession: (...args: unknown[]) => getSessionMock(...args),
  },
}));

vi.mock("../../api/access", () => ({
  accessApi: {
    getCliAuthChallenge: (...args: unknown[]) => getCliAuthChallengeMock(...args),
    approveCliAuthChallenge: vi.fn(),
    cancelCliAuthChallenge: vi.fn(),
    getBoardClaimStatus: (...args: unknown[]) => getBoardClaimStatusMock(...args),
    claimBoard: vi.fn(),
  },
}));

vi.mock("../../api/heartbeats", () => ({
  heartbeatsApi: {
    listInstanceSchedulerAgents: (...args: unknown[]) => listHeartbeatsMock(...args),
  },
}));

vi.mock("../../api/agents", () => ({
  agentsApi: {
    get: vi.fn(),
    update: vi.fn(),
  },
}));

import { CliAuthPage } from "../CliAuth";
import { BoardClaimPage } from "../BoardClaim";
import { InstanceSettings } from "../InstanceSettings";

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
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ConfirmProvider>{node}</ConfirmProvider>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("S3 UX Audit 2026-11-30 — Paperclip UI pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("CliAuthPage surfaces sessionQuery error with Retry instead of false Sign-in prompt", async () => {
    getSessionMock.mockRejectedValueOnce(new Error("session gateway down"));
    getCliAuthChallengeMock.mockResolvedValue({
      status: "pending",
      command: "paperclip login",
      canApprove: true,
      requiresSignIn: false,
    });

    const { container, unmount } = renderWithClient(<CliAuthPage />);
    await flush();
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("session gateway down");
    expect(container.textContent).not.toContain("Sign in required");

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
    expect(container.textContent).toContain("Approve Paperclip CLI access");
    unmount();
  });

  it("BoardClaimPage surfaces sessionQuery error with Retry instead of false Sign-in prompt", async () => {
    getSessionMock.mockRejectedValueOnce(new Error("auth rpc unreachable"));
    getBoardClaimStatusMock.mockResolvedValue({ status: "pending" });

    const { container, unmount } = renderWithClient(<BoardClaimPage />);
    await flush();
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("auth rpc unreachable");
    expect(container.textContent).not.toContain("Sign in required");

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
    expect(container.textContent).toContain("Claim Board ownership");
    unmount();
  });

  it("InstanceSettings upgrades interactive controls to >=44px on mobile and exposes accessible config link", async () => {
    listHeartbeatsMock.mockResolvedValue([
      {
        id: "ag-1",
        companyId: "comp-1",
        companyName: "Gemral Corp",
        companyIssuePrefix: "GEM",
        agentName: "UX Auditor",
        agentUrlKey: "ux-auditor",
        role: "auditor",
        title: "UX Auditor",
        schedulerActive: true,
        heartbeatEnabled: true,
        intervalSec: 3600,
        lastHeartbeatAt: null,
      },
    ]);

    const { container, unmount } = renderWithClient(<InstanceSettings />);
    await flush();
    await flush();

    const configLink = container.querySelector('a[aria-label="Open UX Auditor full config"]');
    expect(configLink).toBeTruthy();
    expect(configLink!.className).toContain("min-h-[44px]");
    expect(configLink!.className).toContain("min-w-[44px]");

    const toggleBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Disable Timer Heartbeat"),
    );
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn!.className).toContain("min-h-[44px]");
    unmount();
  });
});
