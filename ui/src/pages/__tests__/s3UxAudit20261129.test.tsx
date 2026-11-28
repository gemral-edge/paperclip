// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";

const orgApiMock = vi.fn();
const pluginsListMock = vi.fn();
const pluginsExamplesMock = vi.fn();
const execWorkspaceGetMock = vi.fn();
const execWorkspaceOpsMock = vi.fn();
const projectGetMock = vi.fn();
const issuesListMock = vi.fn();

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [k: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  useParams: () => ({ workspaceId: "ws-1" }),
}));

vi.mock("../../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "cmp-1", selectedCompany: { name: "Gemral" }, setSelectedCompanyId: vi.fn() }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "cmp-1", selectedCompany: { name: "Gemral" }, setSelectedCompanyId: vi.fn() }),
}));

vi.mock("../../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../../api/agents", () => ({
  agentsApi: { org: (...args: unknown[]) => orgApiMock(...args) },
}));

vi.mock("@/api/plugins", () => ({
  pluginsApi: {
    list: (...args: unknown[]) => pluginsListMock(...args),
    listExamples: (...args: unknown[]) => pluginsExamplesMock(...args),
    install: vi.fn(),
    uninstall: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
  },
}));

vi.mock("../../api/execution-workspaces", () => ({
  executionWorkspacesApi: {
    get: (...args: unknown[]) => execWorkspaceGetMock(...args),
    listWorkspaceOperations: (...args: unknown[]) => execWorkspaceOpsMock(...args),
    update: vi.fn(),
    controlRuntimeServices: vi.fn(),
  },
}));

vi.mock("../../api/projects", () => ({
  projectsApi: { get: (...args: unknown[]) => projectGetMock(...args) },
}));

vi.mock("../../api/issues", () => ({
  issuesApi: {
    get: vi.fn(),
    list: (...args: unknown[]) => issuesListMock(...args),
  },
}));

vi.mock("../../components/ExecutionWorkspaceCloseDialog", () => ({
  ExecutionWorkspaceCloseDialog: () => null,
}));

import { Org } from "../Org";
import { PluginManager } from "../PluginManager";
import { ExecutionWorkspaceDetail } from "../ExecutionWorkspaceDetail";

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

describe("S3 UX Audit 2026-11-29 — Paperclip UI Pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("Org renders non-nested expand button + Link and displays role=alert with Retry button on error", async () => {
    orgApiMock.mockRejectedValueOnce(new Error("org timeout"));
    const view1 = renderWithProviders(<Org />);
    await flush();
    await flush();

    const alertEl = view1.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("org timeout");
    const retryBtn = Array.from(view1.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();

    orgApiMock.mockResolvedValueOnce([
      {
        id: "a1",
        name: "CEO",
        role: "ceo",
        status: "active",
        reports: [{ id: "a2", name: "UX", role: "qa", status: "active", reports: [] }],
      },
    ]);
    await act(async () => {
      retryBtn!.click();
    });
    await flush();

    // Ensure no <button> is nested inside an <a>
    const nestedButtons = view1.container.querySelectorAll("a button");
    expect(nestedButtons.length).toBe(0);
    view1.cleanup();
  });

  it("PluginManager shows role=alert + Retry on plugins error and fixes Dark Mode contrast & icon aria-labels", async () => {
    pluginsListMock.mockRejectedValueOnce(new Error("plugins unavailable"));
    pluginsExamplesMock.mockResolvedValue([]);
    const view = renderWithProviders(<PluginManager />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("plugins unavailable");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();
    view.cleanup();

    const src = fs.readFileSync(path.resolve(__dirname, "..", "PluginManager.tsx"), "utf8");
    expect(src).toContain("text-amber-700 dark:text-amber-300");
    expect(src).toContain("dark:text-emerald-300");
    expect(src).toContain("aria-label={`Uninstall");
  });

  it("ExecutionWorkspaceDetail renders role=alert + Retry on load error and enforces http(s) protocol in Repo URL & service URL", async () => {
    execWorkspaceGetMock.mockRejectedValueOnce(new Error("workspace offline"));
    const view = renderWithProviders(<ExecutionWorkspaceDetail />);
    await flush();
    await flush();

    const alertEl = view.container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("workspace offline");
    const retryBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeTruthy();
    view.cleanup();

    const src = fs.readFileSync(path.resolve(__dirname, "..", "ExecutionWorkspaceDetail.tsx"), "utf8");
    expect(src).toContain("if (repoUrl && !isSafeExternalUrl(repoUrl))");
    expect(src).toContain("service.url && isSafeExternalUrl(service.url)");
    expect(src).toContain('PageSkeleton variant="detail"');
  });
});
