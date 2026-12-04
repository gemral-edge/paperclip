import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import opsRoutes, { RETIRED_SCRIPTS, SCRIPTS_CONFIG } from "../channels/ops-routes.js";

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
