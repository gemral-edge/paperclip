// GEM-3257: whole channel prefixes were exempt from the tunnel guard, so anyone with the URL could read project
// files through /channels/zalo-personal/media, list encrypted logins, send messages and delete channels.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

vi.mock("../channels/zalo-personal/supabase.js", () => ({ supabase: {} }));
vi.mock("../channels/zalo-personal/channel.js", () => ({ ZaloPersonalChannel: class {} }));

import { channelEncryptionKey, withoutCredentials } from "../channels/channel-credentials.js";
import zaloRoutes from "../channels/zalo-personal/routes.js";
import { remoteApiKeyGuard } from "../middleware/remote-api-key-guard.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { setupTrainingWebSocket } from "../training/training-routes.js";

const KEY = "secret-key";
const REMOTE = { "cf-ray": "test" };

function app(key = KEY) {
  const a = express();
  a.use(remoteApiKeyGuard(key));
  a.all(/.*/, (_req, res) => void res.json({ reached: true }));
  return a;
}

async function readCookie(key = KEY): Promise<string> {
  const res = await request(app(key)).get("/companies").set({ ...REMOTE, "x-paperclip-api-key": key });
  return String(res.headers["set-cookie"]?.[0] ?? "");
}

describe("remoteApiKeyGuard exempt list", () => {
  it.each([
    ["get", "/channels/zalo-personal"],
    ["get", "/channels/zalo-personal/media?path=x.png"],
    ["get", "/channels/zalo-personal/connect"],
    ["post", "/channels/zalo-personal/send"],
    ["delete", "/channels/zalo-personal/some-channel"],
    ["get", "/channels/facebook-web"],
    ["post", "/channels/facebook-web/setup"],
    ["post", "/channels/youtube/poll"],
    ["get", "/channels/youtube/oauth/callback"],
    ["get", "/channels/facebook/oauth/start"],
    ["get", "/channels/facebook/webhook-anything"],
    ["get", "/healthz"],
  ] as const)("remote %s %s without a key is refused", async (method, path) => {
    expect((await request(app())[method](path).set(REMOTE)).status).toBe(401);
  });

  it.each(["/health", "/channels/facebook/webhook", "/channels/facebook/oauth/callback", "/channels/threads/oauth/callback"])(
    "remote %s stays open",
    async (path) => {
      expect((await request(app()).get(path).set(REMOTE)).status).toBe(200);
    },
  );

  it("refuses every remote request when no key is configured", async () => {
    const res = await request(app("")).get("/companies").set({ ...REMOTE, "x-paperclip-api-key": "" });
    expect(res.status).toBe(401);
  });
});

describe("remote read cookie", () => {
  it("is issued to the dashboard only, hardened, and does not contain the key", async () => {
    const cookie = await readCookie();
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Strict$/);
    expect(cookie).not.toContain(KEY);
    const bearer = await request(app()).get("/companies").set({ ...REMOTE, authorization: `Bearer ${KEY}` });
    expect(bearer.status).toBe(200);
    expect(bearer.headers["set-cookie"]).toBeUndefined();
  });

  it("opens reads, never writes, and dies with the key", async () => {
    const cookie = (await readCookie()).split(";")[0]!;
    const media = "/channels/zalo-personal/media?path=x.png";
    expect((await request(app()).get(media).set({ ...REMOTE, cookie })).status).toBe(200);
    expect((await request(app()).post("/channels/zalo-personal/send").set({ ...REMOTE, cookie })).status).toBe(401);
    expect((await request(app("rotated-key")).get(media).set({ ...REMOTE, cookie })).status).toBe(401);
  });
});

describe("zalo media endpoint", () => {
  const a = express().use("/z", zaloRoutes);
  const root = "C:/Users/Jennie Chu/Desktop/Projects/crypto-pattern-scanner";

  it.each([".env", ".env.local", "package.json", "scripts/pc.py"])("never serves %s, even locally", async (file) => {
    expect((await request(a).get("/z/media").query({ path: `${root}/${file}` })).status).toBe(403);
  });

  it("still resolves images inside the allowed roots", async () => {
    expect((await request(a).get("/z/media").query({ path: `${root}/does-not-exist.png` })).status).toBe(404);
  });
});

describe("websockets over the tunnel", () => {
  const original = process.env.PAPERCLIP_REMOTE_API_KEY;
  const servers: Server[] = [];

  beforeAll(() => { process.env.PAPERCLIP_REMOTE_API_KEY = KEY; });
  afterAll(() => {
    if (original === undefined) delete process.env.PAPERCLIP_REMOTE_API_KEY;
    else process.env.PAPERCLIP_REMOTE_API_KEY = original;
    for (const server of servers) server.close();
  });

  function connect(server: Server, path: string, headers: Record<string, string>): Promise<string> {
    const port = (server.address() as AddressInfo).port;
    return new Promise((done) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      ws.on("open", () => { ws.terminate(); done("open"); });
      ws.on("unexpected-response", (_req, res) => { res.resume(); ws.terminate(); done(String(res.statusCode)); });
      ws.on("error", () => {});
    });
  }

  it.each(["/api/companies/c1/events/ws", "/api/training/live/s1"])(
    "%s: refused without the cookie, open with it, localhost untouched",
    async (path) => {
      const server = createServer();
      servers.push(server);
      setupLiveEventsWebSocketServer(server, {} as never, { deploymentMode: "local_trusted" });
      setupTrainingWebSocket(server);
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      expect(await connect(server, path, REMOTE)).toBe("403");
      expect(await connect(server, path, { ...REMOTE, cookie: (await readCookie()).split(";")[0]! })).toBe("open");
      expect(await connect(server, path, {})).toBe("open");
    },
  );
});

describe("channel credentials", () => {
  const original = process.env.ZALO_ENCRYPTION_KEY;
  beforeEach(() => { delete process.env.ZALO_ENCRYPTION_KEY; });
  afterEach(() => { if (original !== undefined) process.env.ZALO_ENCRYPTION_KEY = original; });

  it("has no built-in fallback key", () => {
    expect(() => channelEncryptionKey("ZALO_ENCRYPTION_KEY")).toThrow(/not set/);
  });

  it("drops the encrypted login from rows sent to the dashboard", () => {
    expect(withoutCredentials({ name: "z", credentials_encrypted: "a", credentials_iv: "b", credentials_tag: "c" })).toEqual({ name: "z" });
  });
});
