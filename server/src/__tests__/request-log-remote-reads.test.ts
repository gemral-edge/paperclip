// GEM-3257: project files were readable through the public tunnel and the log could not say whether anyone had done it,
// because every GET was skipped. The same debug log also kept callers' keys in clear text.
import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import { pinoHttp } from "pino-http";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { LOG_REDACT, skipRequestLog } from "../middleware/logger.js";

const REMOTE = { "cf-ray": "test", "cf-connecting-ip": "203.0.113.7" };

function build() {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const app = express();
  app.use(pinoHttp({ logger: pino({ redact: LOG_REDACT }, sink), autoLogging: { ignore: skipRequestLog } }));
  app.use((_req, res) => void res.setHeader("set-cookie", "paperclip_remote_read=cookie-secret").json({ ok: true }));
  return { app, lines };
}

describe("request log", () => {
  it("records a remote file read with the caller address", async () => {
    const { app, lines } = build();
    await request(app).get("/api/channels/zalo-personal/media?path=x.env").set(REMOTE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("/api/channels/zalo-personal/media?path=x.env");
    expect(lines[0]).toContain("203.0.113.7");
  });

  it.each([
    ["local polling", "/api/companies", {}],
    ["remote static asset", "/assets/index.js", REMOTE],
    ["remote health check", "/api/health", REMOTE],
    ["webhook handshake with its verify token", "/api/channels/facebook/webhook?hub.verify_token=s", REMOTE],
    ["OAuth callback with its one-time code", "/api/channels/threads/oauth/callback/?code=s", REMOTE],
  ])("skips %s", async (_name, url, headers) => {
    const { app, lines } = build();
    await request(app).get(url).set({ host: "localhost", ...headers });
    expect(lines).toHaveLength(0);
  });

  it("never writes keys or cookies", async () => {
    const { app, lines } = build();
    await request(app).post("/api/x").set({
      ...REMOTE,
      authorization: "Bearer bearer-secret",
      "x-paperclip-api-key": "header-secret",
      cookie: "a=cookie-secret",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/bearer-secret|header-secret|cookie-secret/);
    expect(lines[0]).toContain("[redacted]");
  });
});
