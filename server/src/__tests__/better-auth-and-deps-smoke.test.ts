import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import axios from "axios";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";
import sharp from "sharp";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import {
  createBetterAuthHandler,
  createBetterAuthInstance,
  deriveAuthTrustedOrigins,
} from "../auth/better-auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAPERCLIP_ROOT = path.resolve(__dirname, "../../..");

function parseLockPackages(lockText: string): Map<string, Set<string>> {
  const sec = lockText.split("\npackages:\n")[1]?.split("\nsnapshots:\n")[0] ?? "";
  const out = new Map<string, Set<string>>();
  for (const rawLine of sec.split(/\r?\n/)) {
    if (!rawLine.startsWith("  ") || rawLine.startsWith("   ") || !rawLine.endsWith(":")) {
      continue;
    }
    const key = rawLine.trim().slice(0, -1).replace(/^['"]|['"]$/g, "");
    const idx = key.lastIndexOf("@");
    if (idx <= 0) continue;
    const name = key.slice(0, idx);
    const ver = key.slice(idx + 1).split("(")[0];
    if (!out.has(name)) out.set(name, new Set());
    out.get(name)!.add(ver);
  }
  return out;
}

function cmpSemver(a: string, b: string): number {
  const pa = a.split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

describe("GEM-3656 upgraded production dependencies smoke", () => {
  it("initializes better-auth@1.7.x with drizzleAdapter and node handler", () => {
    const fakeConfig = {
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "http://127.0.0.1:3100",
      deploymentMode: "authenticated",
      allowedHostnames: ["localhost"],
      authDisableSignUp: false,
    } as Parameters<typeof createBetterAuthInstance>[1];

    const origins = deriveAuthTrustedOrigins(fakeConfig);
    expect(origins).toContain("http://127.0.0.1:3100");
    expect(origins).toContain("https://localhost");

    const auth = createBetterAuthInstance({} as Parameters<typeof createBetterAuthInstance>[0], fakeConfig, origins);
    expect(auth).toBeTruthy();
    const handler = createBetterAuthHandler(auth);
    expect(typeof handler).toBe("function");
  });

  it("sanitizes nested form/template XSS payloads with dompurify@3.5+", () => {
    const dom = new JSDOM("");
    try {
      const purify = createDOMPurify(dom.window as unknown as Parameters<typeof createDOMPurify>[0]);
      const dirty = '<svg onload="alert(1)"><form><math><mtext></form><script>alert(1)</script></mtext></math></form><circle cx="10" cy="10" r="5"/></svg>';
      const clean = purify.sanitize(dirty, {
        USE_PROFILES: { svg: true, svgFilters: true, html: false },
        FORBID_TAGS: ["script", "foreignObject", "form"],
        FORBID_CONTENTS: ["script", "foreignObject"],
      });
      expect(clean).not.toContain("<script");
      expect(clean).not.toContain("onload=");
      expect(clean).toContain("<circle");
    } finally {
      dom.window.close();
    }
  });

  it("processes in-memory PNG via sharp@0.35+ native addon", async () => {
    const buf = await sharp({
      create: {
        width: 4,
        height: 4,
        channels: 4,
        background: { r: 255, g: 0, b: 0, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const meta = await sharp(buf).metadata();
    expect(meta.width).toBe(4);
    expect(meta.height).toBe(4);
    expect(meta.format).toBe("png");
  });

  it("instantiates @modelcontextprotocol/sdk@1.32+ Server and schemas", () => {
    const server = new Server(
      { name: "gem3656-smoke", version: "0.0.1" },
      { capabilities: { tools: {} } },
    );
    expect(server).toBeTruthy();
    expect(typeof StdioServerTransport).toBe("function");
    expect(CallToolRequestSchema).toBeTruthy();
    expect(ListToolsRequestSchema).toBeTruthy();
  });

  it("creates axios@1.20+ client", () => {
    const client = axios.create({ timeout: 1000 });
    expect(typeof client.get).toBe("function");
    expect(typeof client.post).toBe("function");
  });

  it("enforces GEM-3656 security version floors in pnpm-lock.yaml", () => {
    const lockPath = path.join(PAPERCLIP_ROOT, "pnpm-lock.yaml");
    const lockText = fs.readFileSync(lockPath, "utf8");
    const pkgs = parseLockPackages(lockText);

    const floors: Record<string, string> = {
      "better-auth": "1.7.7",
      "cross-spawn": "7.1.1",
      "drizzle-orm": "0.45.2",
      "react-router": "7.18.5",
      "react-router-dom": "7.18.5",
      "undici": "7.30.1",
      "axios": "1.20.0",
      "@modelcontextprotocol/sdk": "1.32.0",
      "dompurify": "3.5.0",
      "multer": "2.5.0",
      "sharp": "0.35.5",
      "ws": "8.23.0",
      "form-data": "4.0.6",
      "proxy-addr": "2.0.8",
      "body-parser": "2.4.0",
      "path-to-regexp": "8.4.0",
      "fast-uri": "3.1.7",
      "js-yaml": "4.3.2",
      "kysely": "0.28.17",
      "defu": "6.1.5",
      "hono": "4.12.25",
      "ip-address": "10.3.1",
      "fast-xml-parser": "5.5.6",
      "lodash-es": "4.18.0",
      "postcss": "8.5.18",
      "nanoid": "3.3.18",
      "picomatch": "4.0.4",
      "rollup": "4.59.0",
      "source-map-js": "1.2.2",
      "vitest": "3.2.6",
    };

    for (const [name, minVer] of Object.entries(floors)) {
      const versions = pkgs.get(name);
      expect(versions, `Missing ${name} in pnpm-lock.yaml`).toBeTruthy();
      for (const ver of versions!) {
        expect(cmpSemver(ver, minVer), `${name}@${ver} < ${minVer}`).toBeGreaterThanOrEqual(0);
      }
    }

    for (const badTinypool of pkgs.get("tinypool") ?? []) {
      expect(cmpSemver(badTinypool, "2.1.2")).toBeGreaterThanOrEqual(0);
    }
    for (const badFtp of pkgs.get("basic-ftp") ?? []) {
      expect(cmpSemver(badFtp, "6.2.1")).toBeGreaterThanOrEqual(0);
    }
    for (const badZip of pkgs.get("extract-zip") ?? []) {
      expect(cmpSemver(badZip, "2.0.1")).toBeGreaterThan(0);
    }
    for (const v of pkgs.get("vite") ?? []) {
      if (cmpSemver(v, "6.0.0") >= 0 && cmpSemver(v, "7.0.0") < 0) {
        expect(cmpSemver(v, "6.4.4")).toBeGreaterThanOrEqual(0);
      } else if (cmpSemver(v, "7.0.0") >= 0 && cmpSemver(v, "8.0.0") < 0) {
        expect(cmpSemver(v, "7.3.7")).toBeGreaterThanOrEqual(0);
      }
    }
    for (const v of pkgs.get("zod") ?? []) {
      if (cmpSemver(v, "4.0.0") >= 0) {
        expect(cmpSemver(v, "4.6.6")).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
