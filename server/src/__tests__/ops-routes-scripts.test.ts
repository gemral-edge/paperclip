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

describe("ops-routes SCRIPTS_CONFIG & execute guard (GEM-3343)", () => {
  it("removes retired daily_push / daily_pipeline_orchestrator.py / process_email_queue.py from SCRIPTS_CONFIG", () => {
    expect(SCRIPTS_CONFIG).not.toHaveProperty("daily_push");
    for (const [key, cfg] of Object.entries(SCRIPTS_CONFIG)) {
      expect(cfg.path, `SCRIPTS_CONFIG.${key} must not reference retired scripts`).not.toMatch(
        /daily_pipeline_orchestrator\.py|process_email_queue\.py/,
      );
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
