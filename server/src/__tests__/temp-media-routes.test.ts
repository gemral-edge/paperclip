import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { remoteApiKeyGuard } from "../middleware/remote-api-key-guard.js";
import { createTempMediaRoutes } from "../routes/temp-media.js";

const KEY = "secret-key";
const REMOTE = { "cf-ray": "test-ray" };

describe("temp-media routes", () => {
  let tmpDir = "";
  let jpgPath = "";
  let mp4Path = "";
  let badJpgPath = "";
  let envPath = "";
  let nowMs = 1_700_000_000_000;
  let disposeFn: () => void = () => {};

  function buildApp() {
    const { tempMediaLocalRoutes, tempMediaPublicRoutes, dispose } = createTempMediaRoutes({
      publicBase: "https://gemops.gemcapitalholding.com",
      now: () => nowMs,
    });
    disposeFn = dispose;
    const app = express();
    app.use(express.json());
    const api = express.Router();
    api.use(remoteApiKeyGuard(KEY));
    api.use("/temp-media", tempMediaLocalRoutes);
    app.use("/temp-media", tempMediaPublicRoutes);
    app.use("/api", api);
    return app;
  }

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "temp-media-test-"));
    jpgPath = path.join(tmpDir, "sample.jpg");
    fs.writeFileSync(jpgPath, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("JPEGDATA123456")]));
    mp4Path = path.join(tmpDir, "clip.mp4");
    fs.writeFileSync(mp4Path, Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftypisom"), Buffer.from("MP4DATA")]));
    badJpgPath = path.join(tmpDir, "fake.jpg");
    fs.writeFileSync(badJpgPath, "not a real jpeg");
    envPath = path.join(tmpDir, ".env.local");
    fs.writeFileSync(envPath, "SECRET=123");
  });

  afterAll(() => {
    disposeFn();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks remote register even with API key and blocks evil Origin locally", async () => {
    const app = buildApp();
    const r1 = await request(app).post("/api/temp-media/register").set(REMOTE).send({ path: jpgPath });
    expect(r1.status).toBe(401);

    const r2 = await request(app)
      .post("/api/temp-media/register")
      .set({ ...REMOTE, authorization: `Bearer ${KEY}` })
      .send({ path: jpgPath });
    expect(r2.status).toBe(403);

    const r3 = await request(app)
      .post("/api/temp-media/register")
      .set({ origin: "https://evil.example" })
      .send({ path: jpgPath });
    expect(r3.status).toBe(403);
  });

  it("blocks .env paths and invalid magic-byte signatures", async () => {
    const app = buildApp();
    const rEnv = await request(app).post("/api/temp-media/register").send({ path: envPath });
    expect(rEnv.status).toBe(403);

    const rBad = await request(app).post("/api/temp-media/register").send({ path: badJpgPath });
    expect(rBad.status).toBe(400);
  });

  it("registers valid JPEG and MP4, serves remotely without API key, supports Range, TTL, and DELETE", async () => {
    const app = buildApp();
    const regJpg = await request(app).post("/api/temp-media/register").send({ path: jpgPath, ttlSec: 120 });
    expect(regJpg.status).toBe(200);
    expect(regJpg.body.url).toMatch(/^https:\/\/gemops\.gemcapitalholding\.com\/temp-media\/[0-9a-f]{32}\.jpg$/);

    const tokenJpg = String(regJpg.body.token);
    const headRes = await request(app).head(`/temp-media/${tokenJpg}.jpg`).set(REMOTE);
    expect(headRes.status).toBe(200);
    expect(headRes.headers["content-type"]).toBe("image/jpeg");
    expect(headRes.headers["cache-control"]).toBe("no-store");
    expect(headRes.headers["x-robots-tag"]).toBe("noindex, nofollow");

    const rangeRes = await request(app).get(`/temp-media/${tokenJpg}.jpg`).set({ ...REMOTE, range: "bytes=0-3" });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers["content-range"]).toBe(`bytes 0-3/${regJpg.body.size}`);

    const wrongExt = await request(app).get(`/temp-media/${tokenJpg}.png`).set(REMOTE);
    expect(wrongExt.status).toBe(404);

    const regMp4 = await request(app).post("/api/temp-media/register").send({ path: mp4Path });
    expect(regMp4.status).toBe(200);
    const tokenMp4 = String(regMp4.body.token);
    const getMp4 = await request(app).get(`/temp-media/${tokenMp4}.mp4`).set(REMOTE);
    expect(getMp4.status).toBe(200);
    expect(getMp4.headers["content-type"]).toBe("video/mp4");

    const remDel = await request(app).delete(`/api/temp-media/${tokenJpg}`).set(REMOTE);
    expect(remDel.status).toBe(401);

    const locDel = await request(app).delete(`/api/temp-media/${tokenJpg}`);
    expect(locDel.status).toBe(200);
    expect(locDel.body.deleted).toBe(true);
    expect((await request(app).get(`/temp-media/${tokenJpg}.jpg`).set(REMOTE)).status).toBe(404);

    nowMs += 3_700_000;
    expect((await request(app).get(`/temp-media/${tokenMp4}.mp4`).set(REMOTE)).status).toBe(404);
  });
});
