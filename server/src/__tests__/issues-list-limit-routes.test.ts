import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";

const companyId = "22222222-2222-4222-8222-222222222222";
const mockList = vi.hoisted(() => vi.fn(async () => []));

vi.mock("../services/index.js", () => ({
  accessService: () => ({}),
  agentService: () => ({}),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  goalService: () => ({}),
  heartbeatService: () => ({}),
  issueApprovalService: () => ({}),
  issueService: () => ({ list: mockList }),
  logActivity: vi.fn(async () => undefined),
  projectService: () => ({}),
  routineService: () => ({}),
  workProductService: () => ({}),
}));

function createApp() {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes({} as any, {} as any));
  app.use(errorHandler);
  return app;
}

// GEM-3189: the list route used to drop `limit` silently and return every issue.
describe("GET /companies/:companyId/issues limit", () => {
  beforeEach(() => mockList.mockClear());

  it("passes limit to the service, and leaves it unset when absent", async () => {
    await request(createApp()).get(`/api/companies/${companyId}/issues?limit=25&status=todo`).expect(200);
    expect(mockList).toHaveBeenLastCalledWith(companyId, expect.objectContaining({ limit: 25, status: "todo" }));
    await request(createApp()).get(`/api/companies/${companyId}/issues`).expect(200);
    expect(mockList).toHaveBeenLastCalledWith(companyId, expect.objectContaining({ limit: undefined }));
  });

  it.each(["0", "-1", "1.5", "abc", "", "99999999999"])("rejects limit=%j instead of returning everything", async (limit) => {
    await request(createApp()).get(`/api/companies/${companyId}/issues?limit=${limit}`).expect(400);
    expect(mockList).not.toHaveBeenCalled();
  });
});
