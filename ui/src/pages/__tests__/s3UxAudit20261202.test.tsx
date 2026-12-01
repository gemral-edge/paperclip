// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";

const getExperimentalMock = vi.fn();
const updateExperimentalMock = vi.fn();
const pluginGetMock = vi.fn();
const pluginConfigMock = vi.fn();
const projectsGetMock = vi.fn();
const useUnsavedChangesGuardMock = vi.fn();

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [k: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  Navigate: ({ to }: { to: string }) => <div data-testid="navigate" data-to={to} />,
  useParams: () => ({ companyPrefix: "GEM", pluginId: "plug-1", projectId: "proj-1", workspaceId: "ws-1" }),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/instance/settings/experimental", search: "", hash: "" }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "comp-1", issuePrefix: "GEM", name: "Gemral" }],
    selectedCompanyId: "comp-1",
    selectedCompany: { id: "comp-1", name: "Gemral" },
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("../../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "comp-1", issuePrefix: "GEM", name: "Gemral" }],
    selectedCompanyId: "comp-1",
    selectedCompany: { id: "comp-1", name: "Gemral" },
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: (...args: unknown[]) => getExperimentalMock(...args),
    updateExperimental: (...args: unknown[]) => updateExperimentalMock(...args),
  },
}));

vi.mock("@/api/plugins", () => ({
  pluginsApi: {
    get: (...args: unknown[]) => pluginGetMock(...args),
    health: vi.fn().mockResolvedValue(null),
    dashboard: vi.fn().mockResolvedValue(null),
    logs: vi.fn().mockResolvedValue([]),
    getConfig: (...args: unknown[]) => pluginConfigMock(...args),
    saveConfig: vi.fn().mockResolvedValue({}),
    testConfig: vi.fn().mockResolvedValue({ valid: true }),
  },
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, sidebarOpen: true, setSidebarOpen: vi.fn() }),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    get: (...args: unknown[]) => projectsGetMock(...args),
    updateWorkspace: vi.fn().mockResolvedValue({}),
    controlWorkspaceRuntimeServices: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("../api/projects", () => ({
  projectsApi: {
    get: (...args: unknown[]) => projectsGetMock(...args),
    updateWorkspace: vi.fn().mockResolvedValue({}),
    controlWorkspaceRuntimeServices: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("@/hooks/useUnsavedChangesGuard", () => ({
  useUnsavedChangesGuard: (...args: unknown[]) => useUnsavedChangesGuardMock(...args),
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: () => <div data-testid="plugin-slot" />,
  usePluginSlots: () => ({ slots: [] }),
}));

vi.mock("../components/PathInstructionsModal", () => ({
  ChoosePathButton: () => <button type="button">Choose</button>,
}));

import { InstanceExperimentalSettings } from "../InstanceExperimentalSettings";
import { PluginSettings } from "../PluginSettings";
import { ProjectWorkspaceDetail } from "../ProjectWorkspaceDetail";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function renderWithClient(node: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{node}</TooltipProvider>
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

describe("S3 Paperclip UI UX Audit 2026-12-02", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("InstanceExperimentalSettings exposes accessible role=switch toggles and aria-checked state", async () => {
    getExperimentalMock.mockResolvedValue({
      enableIsolatedWorkspaces: true,
      autoRestartDevServerWhenIdle: false,
    });
    updateExperimentalMock.mockResolvedValue({});

    const { container, unmount } = renderWithClient(<InstanceExperimentalSettings />);
    await flush();

    const switches = container.querySelectorAll('button[role="switch"]');
    expect(switches).toHaveLength(2);
    expect(switches[0].getAttribute("aria-checked")).toBe("true");
    expect(switches[1].getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector("code")?.textContent).toBe("pnpm dev:once");
    unmount();
  });

  it("PluginSettings avoids nested Button-inside-Link and surfaces configQuery error recovery", async () => {
    pluginGetMock.mockResolvedValue({
      id: "plug-1",
      pluginKey: "demo-plugin",
      packageName: "@gemral/demo",
      version: "1.0.0",
      status: "ready",
      categories: [],
      manifestJson: {
        displayName: "Demo Plugin",
        author: "Gemral",
        instanceConfigSchema: {
          type: "object",
          properties: { apiKey: { type: "string", title: "API Key" } },
        },
      },
    });
    pluginConfigMock.mockRejectedValue(new Error("Config fetch failed"));

    const { container, unmount } = renderWithClient(<PluginSettings />);
    await flush();
    await flush();

    const backLink = container.querySelector('a[aria-label="Back to plugins"]');
    expect(backLink).not.toBeNull();
    expect(backLink?.querySelector("button")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Config fetch failed");
    unmount();
  });

  it("ProjectWorkspaceDetail registers unsaved-changes guard, blocks javascript: service URLs, and guards invalid updatedAt", async () => {
    projectsGetMock.mockResolvedValue({
      id: "proj-1",
      urlKey: "proj-1",
      name: "Core App",
      companyId: "comp-1",
      workspaces: [
        {
          id: "ws-1",
          name: "Main Workspace",
          sourceType: "local_path",
          visibility: "default",
          isPrimary: true,
          cwd: "/workspace/core",
          updatedAt: "not-a-valid-date",
          runtimeServices: [
            {
              id: "svc-1",
              serviceName: "malicious",
              url: "javascript:alert(1)",
              status: "running",
              healthStatus: "healthy",
            },
          ],
        },
      ],
    });

    const { container, unmount } = renderWithClient(<ProjectWorkspaceDetail />);
    await flush();

    expect(useUnsavedChangesGuardMock).toHaveBeenCalled();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.textContent).toContain("javascript:alert(1)");
    expect(container.textContent).not.toContain("Invalid Date");
    unmount();
  });
});
