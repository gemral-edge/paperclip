import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SERVER_ONLY_ENV_KEYS, runChildProcess } from "@paperclipai/adapter-utils/server-utils";
import { createLocalAgentJwt, verifyLocalAgentJwt } from "../agent-auth-jwt.js";
import { readServerSecret, sealServerSecrets } from "../server-only-secrets.js";

// GEM-3186: the JWT signing key reached agent run logs 3 times because children inherited process.env whole.
const PRINT_KEYS = `process.stdout.write(JSON.stringify(${JSON.stringify(SERVER_ONLY_ENV_KEYS)}.filter((k) => k in process.env)))`;

// Generous timeout: the suite spawns node and reads the whole source tree while the machine may be busy.
describe("server-only secrets", { timeout: 60_000 }, () => {
  const original = new Map(SERVER_ONLY_ENV_KEYS.map((key) => [key, process.env[key]]));

  beforeEach(() => {
    for (const key of SERVER_ONLY_ENV_KEYS) process.env[key] = `test-${key}`;
  });

  afterEach(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("control: a plain child sees every key before sealing", () => {
    const child = spawnSync(process.execPath, ["-e", PRINT_KEYS], { encoding: "utf8" });
    expect(JSON.parse(child.stdout)).toEqual([...SERVER_ONLY_ENV_KEYS]);
  });

  it("sealing hides the keys from any child while the server still signs and verifies", () => {
    const before = createLocalAgentJwt("agent-1", "company-1", "claude_local", "run-1")!;
    expect(sealServerSecrets()).toEqual([...SERVER_ONLY_ENV_KEYS]);

    const child = spawnSync(process.execPath, ["-e", PRINT_KEYS], { encoding: "utf8", env: { ...process.env } });
    expect(JSON.parse(child.stdout)).toEqual([]);

    for (const key of SERVER_ONLY_ENV_KEYS) expect(readServerSecret(key)).toBe(`test-${key}`);
    expect(verifyLocalAgentJwt(before)?.sub).toBe("agent-1");
    expect(verifyLocalAgentJwt(createLocalAgentJwt("agent-2", "company-1", "claude_local", "run-2")!)?.sub).toBe("agent-2");
  });

  it("runChildProcess drops the keys even when they are unsealed or passed in explicitly, and keeps the run token", async () => {
    const result = await runChildProcess(
      "run-env-test",
      process.execPath,
      ["-e", `${PRINT_KEYS};process.stdout.write("|" + process.env.PAPERCLIP_API_KEY)`],
      {
        cwd: process.cwd(),
        env: { PAPERCLIP_API_KEY: "run-token", PAPERCLIP_AGENT_JWT_SECRET: "explicit" },
        timeoutSec: 30,
        graceSec: 1,
        onLog: async () => {},
      },
    );
    expect(result.stdout).toBe("[]|run-token");
  });

  it("no server source reads these keys from process.env directly (it would be undefined after boot)", () => {
    const srcRoot = resolve(fileURLToPath(import.meta.url), "../..");
    const direct = new RegExp(`process\.env(?:\.|\[["'])(?:${SERVER_ONLY_ENV_KEYS.join("|")})(?![A-Z_])`);
    const offenders = readdirSync(srcRoot, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.includes("__tests__"))
      .filter((file) => direct.test(readFileSync(join(srcRoot, file), "utf8")));
    expect(offenders).toEqual([]);
  });
});
