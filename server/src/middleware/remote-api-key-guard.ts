import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Request, RequestHandler } from "express";

/**
 * Remote API-key guard.
 *
 * Paperclip runs in `local_trusted` mode: every local request is treated as a
 * trusted board actor with no auth. That is fine for `localhost:3100` (the owner's
 * machine), but the server is ALSO exposed publicly through a Cloudflare tunnel
 * (gemops.gemcapitalholding.com → localhost:3100). Without this guard, anyone who
 * knows the URL can hit the control plane unauthenticated (run agents, read configs,
 * CRM, chat history). See HARD RULE #0 ("Paperclip access ONLY via localhost").
 *
 * This guard requires a shared `PAPERCLIP_API_KEY` for REMOTE requests only:
 *   - Local (loopback) requests        → pass (the UI + local tooling, trusted).
 *   - Remote, self-authenticating paths → pass (webhooks verify their own signatures,
 *     health is harmless): see EXEMPT_PATHS.
 *   - Remote, everything else          → require a valid PAPERCLIP_API_KEY, else 401.
 *   - Remote GET from the dashboard     → the read cookie below also works, because <img>, EventSource and
 *     WebSocket cannot send a custom header.
 *
 * "Remote" is detected via `cf-connecting-ip` / `cf-ray`, which Cloudflare ALWAYS
 * adds on the tunnel and a client cannot strip, so it cannot be spoofed by sending a
 * fake `Host: localhost` header. A non-loopback Host is also treated as remote.
 *
 * Fail-closed: if PAPERCLIP_API_KEY is unset, ALL non-exempt remote requests are
 * rejected (the hole stays closed even when misconfigured).
 */

// Exact paths (relative to the /api mount) that must stay reachable without the API key.
// GEM-3257: list single endpoints, never a channel prefix. "/channels/zalo-personal" used to be here as
// "webhook" (Zalo has none, it dials out over WebSocket) and opened file reads, sending and deleting to anyone.
const EXEMPT_PATHS = new Set([
  "/health",
  // Meta calls in: GET handshake checks the verify token, POST checks the X-Hub-Signature.
  "/channels/facebook/webhook",
  // Browser redirects back from Meta / Threads: they carry a one-time state, not the key.
  // The matching /oauth/start stays closed, it is only used from localhost.
  "/channels/facebook/oauth/callback",
  "/channels/threads/oauth/callback",
]);

const READ_COOKIE = "paperclip_remote_read";
const READ_COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60;

function headerValue(req: IncomingMessage, name: string): string {
  const raw = req.headers[name];
  return (Array.isArray(raw) ? raw[0] : raw) ?? "";
}

export function isRemoteRequest(req: IncomingMessage): boolean {
  // Cloudflare adds these on every tunnel request; a client cannot remove them.
  if (headerValue(req, "cf-connecting-ip") || headerValue(req, "cf-ray")) return true;
  const raw = (headerValue(req, "x-forwarded-host").split(",")[0] || headerValue(req, "host"))
    .trim()
    .toLowerCase();
  const host = raw.replace(/:\d+$/, "");
  return Boolean(host) && host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]";
}

export function isExemptRemotePath(path: string): boolean {
  return EXEMPT_PATHS.has(path.length > 1 ? path.replace(/\/+$/, "") : path);
}

function extractApiKey(req: Request): string {
  const auth = req.header("authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return (req.header("x-paperclip-api-key") || "").trim();
}

function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return a.length > 0 && b.length > 0 && timingSafeEqual(digest(a), digest(b));
}

/** Derived from the key, so rotating the key also ends every cookie. The key itself never reaches the cookie. */
function readCookieValue(apiKey: string): string {
  return createHmac("sha256", apiKey).update("paperclip-remote-read-v1").digest("hex");
}

export function hasRemoteReadCookie(req: IncomingMessage, apiKey: string): boolean {
  if (!apiKey) return false;
  const pair = headerValue(req, "cookie")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${READ_COOKIE}=`));
  return sameSecret(pair?.slice(READ_COOKIE.length + 1) ?? "", readCookieValue(apiKey));
}

/** Express middleware never sees a WebSocket upgrade, so every `server.on("upgrade")` handler must ask this first. */
export function isUnauthorizedRemoteUpgrade(req: IncomingMessage, apiKey: string | undefined): boolean {
  return isRemoteRequest(req) && !hasRemoteReadCookie(req, apiKey ?? "");
}

export function remoteApiKeyGuard(apiKey: string): RequestHandler {
  return (req, res, next) => {
    if (!isRemoteRequest(req)) return next(); // local UI / tooling — trusted
    if (isExemptRemotePath(req.path)) return next(); // self-authenticating webhooks + health
    if (sameSecret(extractApiKey(req), apiKey)) {
      // Only the dashboard sends this header; server-to-server callers use Bearer and need no cookie.
      if (req.header("x-paperclip-api-key") && !hasRemoteReadCookie(req, apiKey)) {
        res.append(
          "Set-Cookie",
          `${READ_COOKIE}=${readCookieValue(apiKey)}; Path=/api; Max-Age=${READ_COOKIE_MAX_AGE_SEC}; HttpOnly; Secure; SameSite=Strict`,
        );
      }
      return next();
    }
    if ((req.method === "GET" || req.method === "HEAD") && hasRemoteReadCookie(req, apiKey)) return next();
    res.status(401).json({ error: "Unauthorized: API key required for remote access" });
  };
}
