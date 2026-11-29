// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";

const activityListMock = vi.fn();
const closeReadinessMock = vi.fn();
const timetableListMock = vi.fn();
const fetchMock = vi.fn();

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [k: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  useParams: () => ({}),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/", search: "", hash: "" }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "co-1",
    companies: [{ id: "co-1", name: "GEMRAL" }],
  }),
}));

vi.mock("../context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/api/activity", () => ({
  activityApi: {
    list: (...args: unknown[]) => activityListMock(...args),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: { list: vi.fn().mockResolvedValue([]) },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: { list: vi.fn().mockResolvedValue([]) },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: { list: vi.fn().mockResolvedValue([]) },
}));

vi.mock("@/api/goals", () => ({
  goalsApi: { list: vi.fn().mockResolvedValue([]) },
}));

vi.mock("@/api/execution-workspaces", () => ({
  executionWorkspacesApi: {
    getCloseReadiness: (...args: unknown[]) => closeReadinessMock(...args),
    update: vi.fn(),
  },
}));

vi.mock("@/api/timetable", () => ({
  timetableApi: {
    list: (...args: unknown[]) => timetableListMock(...args),
    createManual: vi.fn(),
    upsertNote: vi.fn(),
  },
}));

import { TimetableAuditTab } from "../timetable/TimetableAuditTab";
import { ExecutionWorkspaceCloseDialog } from "../ExecutionWorkspaceCloseDialog";
import { SopExecutionPreview } from "../sop/SopExecutionPreview";
import { TimetableUpcomingTab } from "../timetable/TimetableUpcomingTab";
import TimetableWidget from "../timetable/TimetableWidget";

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
        <TooltipProvider>{ui}</TooltipProvider>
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

describe("GEM-3024: Paperclip UI components query error recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("TimetableAuditTab renders role=alert + Thử lại and recovers on click", async () => {
    activityListMock.mockRejectedValueOnce(new Error("audit db down"));
    activityListMock.mockResolvedValueOnce([]);
    const view = renderWithProviders(<TimetableAuditTab companyId="co-1" />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("Lỗi tải audit log: audit db down");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Thử lại",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(activityListMock).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toContain("Chưa có thay đổi nào");
    view.cleanup();
  });

  it("ExecutionWorkspaceCloseDialog renders role=alert + Retry and recovers on click", async () => {
    closeReadinessMock.mockRejectedValueOnce(new Error("git check failed"));
    closeReadinessMock.mockResolvedValueOnce({
      state: "ready",
      linkedIssues: [],
      blockingReasons: [],
      warnings: [],
      runtimeServices: [],
      plannedActions: [],
      isSharedWorkspace: false,
      isProjectPrimaryWorkspace: false,
      git: null,
    });
    const view = renderWithProviders(
      <ExecutionWorkspaceCloseDialog
        workspaceId="ws-1"
        workspaceName="test-ws"
        currentStatus="active"
        open={true}
        onOpenChange={vi.fn()}
      />,
    );
    await flush();
    await flush();

    const alertEl = document.body.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("git check failed");
    const retryBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(closeReadinessMock).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("Close is ready");
    view.cleanup();
  });

  it("SopExecutionPreview renders role=alert + Thử lại and recovers on click", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({}),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        id: "exec-1",
        sopId: "sop-1",
        status: "completed",
        steps: [{ order: 1, name: "Kiểm tra", status: "completed" }],
      }),
    });
    const view = renderWithProviders(<SopExecutionPreview executionId="exec-1" />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("Không tải được thông tin thực thi");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Thử lại",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toContain("Bước 1: Kiểm tra");
    view.cleanup();
  });

  it("TimetableUpcomingTab renders role=alert + Thử lại and recovers on click", async () => {
    timetableListMock.mockRejectedValueOnce(new Error("day 1 down"));
    timetableListMock.mockRejectedValueOnce(new Error("day 2 down"));
    timetableListMock.mockRejectedValueOnce(new Error("day 3 down"));
    timetableListMock.mockResolvedValueOnce({ rows: [] });

    const view = renderWithProviders(<TimetableUpcomingTab companyId="co-1" />);
    await flush();
    await flush();

    const alerts = view.container.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBe(3);
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Thử lại",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(timetableListMock).toHaveBeenCalledTimes(4);
    expect(view.container.querySelectorAll('[role="alert"]').length).toBe(2);
    view.cleanup();
  });

  it("TimetableWidget renders role=alert + Thử lại and recovers on click", async () => {
    timetableListMock.mockRejectedValueOnce(new Error("timetable timeout"));
    timetableListMock.mockResolvedValueOnce({ rows: [] });
    const view = renderWithProviders(<TimetableWidget />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("Lỗi tải lịch: timetable timeout");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Thử lại",
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());
    await flush();
    expect(timetableListMock).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toContain("Chưa có lịch nào hôm nay");
    view.cleanup();
  });
});
