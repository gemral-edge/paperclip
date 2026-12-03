import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import { isRemoteRequest } from "../middleware/remote-api-key-guard.js";

const DEFAULT_PUBLIC_BASE = (
  process.env.PAPERCLIP_TEMP_MEDIA_PUBLIC_BASE || "https://gemops.gemcapitalholding.com"
).replace(/\/+$/, "");

const ALLOWED_MEDIA_EXTS: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
};

const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 64;
const DEFAULT_TTL_SEC = 1800;
const MAX_TTL_SEC = 3600;
const TOKEN_FILE_RE = /^([0-9a-f]{32})\.(jpg|jpeg|png|webp|gif|mp4|mov)$/;
const TOKEN_ONLY_RE = /^[0-9a-f]{32}$/;
const RANGE_RE = /^bytes=(\d+)-(\d*)$/;

const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const BLOCKED_SEGMENTS = [
  /^\.env(?:\.|$)/i,
  /^\.ssh$/i,
  /^\.paperclip$/i,
  /^\.git$/i,
  /credentials/i,
  /secrets?/i,
];

interface TempMediaEntry {
  filePath: string;
  ext: string;
  contentType: string;
  size: number;
  expiresAt: number;
}

function isLoopbackOnly(req: Request): boolean {
  if (isRemoteRequest(req)) return false;
  const remoteAddr = req.socket?.remoteAddress;
  if (remoteAddr && !LOOPBACK_ADDRS.has(remoteAddr)) return false;
  const origin = req.header("origin");
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function hasBlockedPathSegment(resolved: string): boolean {
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  return segments.some((seg) => BLOCKED_SEGMENTS.some((rx) => rx.test(seg)));
}

function hasValidMediaMagic(ext: string, buf: Buffer): boolean {
  if (ext === ".jpg" || ext === ".jpeg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === ".png") {
    return (
      buf.length >= 8 &&
      buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    );
  }
  if (ext === ".webp") {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  if (ext === ".gif") {
    const hdr = buf.subarray(0, 6).toString("ascii");
    return buf.length >= 6 && (hdr === "GIF87a" || hdr === "GIF89a");
  }
  if (ext === ".mp4" || ext === ".mov") {
    return (
      buf.length >= 12 &&
      ["ftyp", "moov", "mdat", "wide", "free"].includes(buf.subarray(4, 8).toString("ascii"))
    );
  }
  return false;
}

export function createTempMediaRoutes(opts?: { publicBase?: string; now?: () => number }) {
  const publicBase = (opts?.publicBase || DEFAULT_PUBLIC_BASE).replace(/\/+$/, "");
  const now = opts?.now || Date.now;
  const entries = new Map<string, TempMediaEntry>();

  const pruneExpired = () => {
    const current = now();
    for (const [k, v] of entries.entries()) {
      if (v.expiresAt <= current) entries.delete(k);
    }
  };

  const timer = setInterval(pruneExpired, 60_000);
  timer.unref();

  const tempMediaLocalRoutes = Router();
  tempMediaLocalRoutes.post("/register", (req: Request, res: Response) => {
    if (!isLoopbackOnly(req)) {
      res.status(403).json({ error: "Local access only" });
      return;
    }
    const rawPath = typeof req.body?.path === "string" ? req.body.path.trim() : "";
    if (!rawPath) {
      res.status(400).json({ error: "Missing path" });
      return;
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(rawPath);
    } catch {
      res.status(404).json({ error: "File not found" });
      return;
    }

    if (hasBlockedPathSegment(realPath)) {
      res.status(403).json({ error: "Blocked path segment" });
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(realPath);
    } catch {
      res.status(404).json({ error: "File not found" });
      return;
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MEDIA_BYTES) {
      res.status(400).json({ error: "Invalid media file size" });
      return;
    }

    const ext = path.extname(realPath).toLowerCase();
    const contentType = ALLOWED_MEDIA_EXTS[ext];
    if (!contentType) {
      res.status(400).json({ error: "Unsupported media extension" });
      return;
    }

    const headBuf = Buffer.alloc(16);
    let bytesRead = 0;
    try {
      const fd = fs.openSync(realPath, "r");
      try {
        bytesRead = fs.readSync(fd, headBuf, 0, 16, 0);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      res.status(404).json({ error: "Unable to read media file" });
      return;
    }

    if (!hasValidMediaMagic(ext, headBuf.subarray(0, bytesRead))) {
      res.status(400).json({ error: "Invalid media file signature" });
      return;
    }

    pruneExpired();
    if (entries.size >= MAX_ENTRIES) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey) entries.delete(oldestKey);
    }

    const token = crypto.randomBytes(16).toString("hex");
    const ttlSec = Math.min(Math.max(Number(req.body?.ttlSec) || DEFAULT_TTL_SEC, 60), MAX_TTL_SEC);
    const expiresAt = now() + ttlSec * 1000;
    entries.set(token, {
      filePath: realPath,
      ext,
      contentType,
      size: stat.size,
      expiresAt,
    });

    res.json({
      token,
      url: `${publicBase}/temp-media/${token}${ext}`,
      size: stat.size,
      contentType,
      expiresAt,
    });
  });

  tempMediaLocalRoutes.delete("/:token", (req: Request, res: Response) => {
    if (!isLoopbackOnly(req)) {
      res.status(403).json({ error: "Local access only" });
      return;
    }
    const token = String(req.params.token || "");
    if (!TOKEN_ONLY_RE.test(token)) {
      res.status(400).json({ error: "Invalid token" });
      return;
    }
    const deleted = entries.delete(token);
    res.json({ deleted });
  });

  const tempMediaPublicRoutes = Router();
  const serveMedia = (req: Request, res: Response) => {
    const tokenFile = String(req.params.tokenFile || "");
    const m = TOKEN_FILE_RE.exec(tokenFile);
    if (!m) {
      res.status(404).end();
      return;
    }
    const [, token, extRaw] = m;
    const entry = entries.get(token);
    if (!entry || entry.ext !== `.${extRaw}`) {
      res.status(404).end();
      return;
    }
    if (now() >= entry.expiresAt || !fs.existsSync(entry.filePath)) {
      entries.delete(token);
      res.status(404).end();
      return;
    }

    res.setHeader("Content-Type", entry.contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");

    const rangeHdr = req.header("range");
    let start = 0;
    let end = entry.size - 1;
    let isPartial = false;

    if (rangeHdr) {
      const rm = RANGE_RE.exec(rangeHdr.trim());
      if (!rm) {
        res.status(416).setHeader("Content-Range", `bytes */${entry.size}`).end();
        return;
      }
      start = Number(rm[1]);
      end = rm[2] ? Math.min(Number(rm[2]), entry.size - 1) : entry.size - 1;
      if (start >= entry.size || end < start) {
        res.status(416).setHeader("Content-Range", `bytes */${entry.size}`).end();
        return;
      }
      isPartial = true;
    }

    const contentLength = end - start + 1;
    res.status(isPartial ? 206 : 200);
    if (isPartial) {
      res.setHeader("Content-Range", `bytes ${start}-${end}/${entry.size}`);
    }
    res.setHeader("Content-Length", String(contentLength));

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const stream = fs.createReadStream(entry.filePath, { start, end });
    stream.on("error", () => {
      if (!res.headersSent) res.status(404).end();
      else res.destroy();
    });
    stream.pipe(res);
  };

  tempMediaPublicRoutes.get("/:tokenFile", serveMedia);
  tempMediaPublicRoutes.head("/:tokenFile", serveMedia);

  const dispose = () => {
    clearInterval(timer);
    entries.clear();
  };

  return { tempMediaLocalRoutes, tempMediaPublicRoutes, dispose };
}
