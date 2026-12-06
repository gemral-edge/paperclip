import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import opsRoutes, {
  buildPlannerDelegateCeoTask,
  getPaperclipLocalBaseUrl,
  getPaperclipPort,
  RETIRED_SCRIPTS,
  SCRIPTS_CONFIG,
} from "../channels/ops-routes.js";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/ops", opsRoutes);
  return app;
}

describe("ops-routes SCRIPTS_CONFIG & execute guard (GEM-3343, GEM-3391)", () => {
  it("removes retired daily_push, weekly_plan, weekly_queue and dead script paths from SCRIPTS_CONFIG", () => {
    expect(SCRIPTS_CONFIG).not.toHaveProperty("daily_push");
    expect(SCRIPTS_CONFIG).not.toHaveProperty("weekly_plan");
    expect(SCRIPTS_CONFIG).not.toHaveProperty("weekly_queue");
    for (const [key, cfg] of Object.entries(SCRIPTS_CONFIG)) {
      expect(cfg.path, `SCRIPTS_CONFIG.${key} must not reference retired scripts`).not.toMatch(
        /daily_pipeline_orchestrator\.py|process_email_queue\.py|weekly_content_queue\.py/,
      );
      if (fs.existsSync(cfg.cwd)) {
        const resolved = path.resolve(cfg.cwd, cfg.path);
        expect(fs.existsSync(resolved), `SCRIPTS_CONFIG.${key} missing on disk: ${resolved}`).toBe(true);
      }
    }
  });

  it("points compose_images to the real social-media-manager script path", () => {
    expect(SCRIPTS_CONFIG.compose_images?.path).toBe(
      "agents/social-media-manager/scripts/social_image_composer.py",
    );
  });

  it("returns HTTP 410 Gone when executing retired daily_push", async () => {
    expect(RETIRED_SCRIPTS.daily_push).toBeDefined();
    const res = await request(buildApp())
      .post("/api/ops/content-pipeline/execute/daily_push")
      .send({});
    expect(res.status).toBe(410);
    expect(res.body.retired).toBe(true);
    expect(res.body.retiredAt).toBe("2026-12-03");
    expect(String(res.body.error || "")).toContain("GEM-3299");
  });

  it("returns HTTP 410 Gone when executing retired weekly_plan and weekly_queue (GEM-3391)", async () => {
    const app = buildApp();
    for (const key of ["weekly_plan", "weekly_queue"] as const) {
      expect(RETIRED_SCRIPTS[key]).toBeDefined();
      const res = await request(app)
        .post(`/api/ops/content-pipeline/execute/${key}`)
        .send({});
      expect(res.status).toBe(410);
      expect(res.body.retired).toBe(true);
      expect(res.body.retiredAt).toBe("2026-05-05");
      expect(String(res.body.error || "")).toContain("GEM-3391");
      expect(String(res.body.replacement || "").length).toBeGreaterThan(0);
    }
  });

  it("exposes schedule_profile_jennie and rejects legacy schedule_profile with 400", async () => {
    expect(SCRIPTS_CONFIG).toHaveProperty("schedule_profile_jennie");
    const res = await request(buildApp())
      .post("/api/ops/content-pipeline/execute/schedule_profile")
      .send({});
    expect(res.status).toBe(400);
    expect(String(res.body.error || "")).toContain("schedule_profile_jennie");
    expect(String(res.body.error || "")).not.toMatch(/\bweekly_plan\b|\bweekly_queue\b/);
  });

  it("returns HTTP 400 when req.body.args is not a valid string array", async () => {
    const app = buildApp();
    const badString = await request(app)
      .post("/api/ops/content-pipeline/execute/daily_post")
      .send({ args: "not-an-array" });
    expect(badString.status).toBe(400);

    const badNul = await request(app)
      .post("/api/ops/content-pipeline/execute/daily_post")
      .send({ args: ["bad\0arg"] });
    expect(badNul.status).toBe(400);
  });
});

describe("ops-routes Paperclip port resolution & anti-3101 guard (GEM-3578)", () => {
  const ORIG_LISTEN_PORT = process.env.PAPERCLIP_LISTEN_PORT;
  const ORIG_PORT = process.env.PORT;

  afterEach(() => {
    vi.restoreAllMocks();
    if (ORIG_LISTEN_PORT === undefined) delete process.env.PAPERCLIP_LISTEN_PORT;
    else process.env.PAPERCLIP_LISTEN_PORT = ORIG_LISTEN_PORT;
    if (ORIG_PORT === undefined) delete process.env.PORT;
    else process.env.PORT = ORIG_PORT;
  });

  it("resolves port with SSOT precedence PAPERCLIP_LISTEN_PORT > PORT > 3100", () => {
    expect(getPaperclipPort({})).toBe("3100");
    expect(getPaperclipLocalBaseUrl("127.0.0.1", {})).toBe("http://127.0.0.1:3100");
    expect(getPaperclipPort({ PORT: "3299" })).toBe("3299");
    expect(getPaperclipPort({ PAPERCLIP_LISTEN_PORT: "3301", PORT: "3299" })).toBe("3301");
    expect(getPaperclipPort({ PORT: "3100/evil" })).toBe("3100");
  });

  it("buildPlannerDelegateCeoTask uses resolved port and never hardcodes 3101", () => {
    const defaultTask = buildPlannerDelegateCeoTask("plan-abc_1", {});
    expect(defaultTask).not.toContain(":3101");
    expect(defaultTask).toContain("http://localhost:3100/api/ops/content-pipeline/planner/generate");
    expect(defaultTask).toContain("http://localhost:3100/api/ops/content-pipeline/planner/progress?plan_id=plan-abc_1");
    expect(defaultTask).toContain("http://localhost:3100/api/ops/content-pipeline/planner/bulk-approve");

    const customTask = buildPlannerDelegateCeoTask("plan-xyz", { PORT: "3250" });
    expect(customTask).toContain("http://localhost:3250/api/ops/content-pipeline/planner/generate");
    expect(customTask).toContain("http://localhost:3250/api/ops/content-pipeline/planner/progress?plan_id=plan-xyz");
    expect(customTask).toContain("http://localhost:3250/api/ops/content-pipeline/planner/bulk-approve");

    const listenTask = buildPlannerDelegateCeoTask("plan-xyz", {
      PAPERCLIP_LISTEN_PORT: "3255",
      PORT: "3250",
    });
    expect(listenTask).toContain("http://localhost:3255/api/ops/content-pipeline/planner/generate");
  });

  it("GET /content-pipeline/agents fetches from resolved port and logs errors", async () => {
    delete process.env.PAPERCLIP_LISTEN_PORT;
    delete process.env.PORT;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify([
          { slug: "ceo", display_name: "CEO" },
          { slug: "other", display_name: "Other" },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const resDefault = await request(buildApp()).get("/api/ops/content-pipeline/agents");
    expect(resDefault.status).toBe(200);
    expect(resDefault.body.agents).toEqual([{ slug: "ceo", display_name: "CEO" }]);
    expect(fetchSpy).toHaveBeenCalledWith("http://127.0.0.1:3100/api/channels/agent-configs");

    process.env.PORT = "3299";
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await request(buildApp()).get("/api/ops/content-pipeline/agents");
    expect(fetchSpy).toHaveBeenLastCalledWith("http://127.0.0.1:3299/api/channels/agent-configs");

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchSpy.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const resFail = await request(buildApp()).get("/api/ops/content-pipeline/agents");
    expect(resFail.status).toBe(200);
    expect(resFail.body).toEqual({ agents: [] });
    expect(errSpy).toHaveBeenCalled();
  });

  it("POST /content-pipeline/planner/delegate-ceo rejects missing or invalid plan_id", async () => {
    const missing = await request(buildApp())
      .post("/api/ops/content-pipeline/planner/delegate-ceo")
      .send({});
    expect(missing.status).toBe(400);

    const invalid = await request(buildApp())
      .post("/api/ops/content-pipeline/planner/delegate-ceo")
      .send({ plan_id: 'bad"id;whoami' });
    expect(invalid.status).toBe(400);
    expect(String(invalid.body.error || "")).toContain("không hợp lệ");
  });

  it("server/src/channels has zero non-comment hardcoded 3101 references", () => {
    const channelsDir = path.resolve(__dirname, "../channels");
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name !== "__tests__" && ent.name !== "node_modules") walk(p, out);
        } else if (/\.(ts|tsx|js|jsx|mjs|cjs|py)$/.test(ent.name) && !/\.(test|spec)\./.test(ent.name)) {
          out.push(p);
        }
      }
      return out;
    };

    const hits: string[] = [];
    for (const filePath of walk(channelsDir)) {
      const raw = fs.readFileSync(filePath, "utf8");
      const cleaned = filePath.endsWith(".py")
        ? raw.replace(/^\s*#.*$/gm, "")
        : raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      if (/(?:127\.0\.0\.1|localhost):3101\b/.test(cleaned) || /\b(?:PAPERCLIP_LISTEN_PORT|PORT)\s*(?:\|\||\?\?)\s*['"]?3101\b/.test(cleaned)) {
        hits.push(path.relative(channelsDir, filePath).replace(/\\/g, "/"));
      }
    }
    expect(hits, `Legacy port 3101 found in: ${hits.join(", ")}`).toEqual([]);
  });
});
