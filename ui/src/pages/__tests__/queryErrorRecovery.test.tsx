// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfirmProvider } from "@/components/ConfirmDialog";

const getExperimentalMock = vi.fn();
const listHeartbeatsMock = vi.fn();
const projectGetMock = vi.fn();
const reloadCompaniesMock = vi.fn();
const fetchWorkflowsMock = vi.fn();

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [k: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  useParams: () => ({ projectId: "11111111-1111-4111-8111-111111111111", workspaceId: "ws-1" }),
  useNavigate: () => vi.fn(),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
  useLocation: () => ({ pathname: "/projects/proj-1/workspaces/ws-1", search: "", hash: "" }),
}));

vi.mock("../../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../../context/DialogContext", () => ({
  useDialog: () => ({ openOnboarding: vi.fn(), confirm: vi.fn() }),
}));

vi.mock("../../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [],
    selectedCompanyId: null,
    setSelectedCompanyId: vi.fn(),
    loading: false,
    error: new Error("companies offline"),
    reloadCompanies: reloadCompaniesMock,
  }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: (...args: unknown[]) => getExperimentalMock(...args),
    updateExperimental: vi.fn(),
  },
}));

vi.mock("../../api/heartbeats", () => ({
  heartbeatsApi: {
    listInstanceSchedulerAgents: (...args: unknown[]) => listHeartbeatsMock(...args),
    updateInstanceSchedulerAgent: vi.fn(),
  },
}));

vi.mock("../../api/projects", () => ({
  projectsApi: {
    get: (...args: unknown[]) => projectGetMock(...args),
    updateWorkspace: vi.fn(),
    controlRuntimeServices: vi.fn(),
  },
}));

vi.mock("../../api/companies", () => ({
  companiesApi: {
    stats: vi.fn().mockResolvedValue({}),
    update: vi.fn(),
    remove: vi.fn(),
  },
}));

import { QueryErrorState } from "../../components/QueryErrorState";
import { InstanceExperimentalSettings } from "../InstanceExperimentalSettings";
import { InstanceSettings } from "../InstanceSettings";
import { ProjectWorkspaceDetail } from "../ProjectWorkspaceDetail";
import { Companies } from "../Companies";
import { WorkflowListPage } from "../workflows/WorkflowListPage";

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

function renderWithProviders(ui: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={qc}>
        <ConfirmProvider>
          <TooltipProvider>{ui}</TooltipProvider>
        </ConfirmProvider>
      </QueryClientProvider>,
    );
  });
  return {
    container,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
      qc.clear();
    },
  };
}

describe("GEM-2999: QueryErrorState & Paperclip UI error recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchWorkflowsMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("QueryErrorState renders role=alert and invokes onRetry on click", () => {
    const onRetry = vi.fn();
    const view = renderWithProviders(
      <QueryErrorState error={new Error("boom")} onRetry={onRetry} />,
    );
    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("boom");
    const btn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(btn).toBeTruthy();
    act(() => btn!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    view.cleanup();
  });

  it("InstanceExperimentalSettings renders role=alert + Retry and recovers on click", async () => {
    getExperimentalMock.mockRejectedValueOnce(new Error("exp timeout"));
    getExperimentalMock.mockResolvedValueOnce({
      enableIsolatedWorkspaces: true,
      autoRestartDevServerWhenIdle: false,
    });
    const view = renderWithProviders(<InstanceExperimentalSettings />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("exp timeout");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(getExperimentalMock).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toContain("Enable Isolated Workspaces");
    view.cleanup();
  });

  it("InstanceSettings renders role=alert + Retry and recovers on click", async () => {
    listHeartbeatsMock.mockRejectedValueOnce(new Error("hb timeout"));
    listHeartbeatsMock.mockResolvedValueOnce([]);
    const view = renderWithProviders(<InstanceSettings />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("hb timeout");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(listHeartbeatsMock).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toContain("Scheduler Heartbeats");
    view.cleanup();
  });

  it("ProjectWorkspaceDetail renders role=alert + Retry on project load error", async () => {
    projectGetMock.mockRejectedValueOnce(new Error("ws failed"));
    const view = renderWithProviders(<ProjectWorkspaceDetail />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("ws failed");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(projectGetMock).toHaveBeenCalledTimes(2);
    view.cleanup();
  });

  it("Companies renders role=alert + Retry and calls reloadCompanies on click", async () => {
    const view = renderWithProviders(<Companies />);
    await flush();
    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("companies offline");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    expect(reloadCompaniesMock).toHaveBeenCalledTimes(1);
    view.cleanup();
  });

  it("WorkflowListPage renders role=alert + Thử lại and recovers on click", async () => {
    fetchWorkflowsMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: "wf down" }),
    });
    fetchWorkflowsMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [],
    });
    const view = renderWithProviders(<WorkflowListPage />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl).toBeTruthy();
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Thử lại",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(fetchWorkflowsMock).toHaveBeenCalledTimes(2);
    view.cleanup();
  });
});
