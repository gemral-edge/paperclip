import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ANTIGRAVITY_FALLBACK_MODELS,
  DEFAULT_ANTIGRAVITY_MODEL,
  ORCHESTRATOR_PLANNER_LEVELS,
  label as adapterLabel,
  models as l1Models,
  orchestratorVirtualModelIds,
  resolveAntigravityModel,
} from "@paperclipai/adapter-antigravity-local";
import { PROVIDER_MODELS } from "../channels/types.js";
import { listAdapterModels } from "../adapters/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function extractUiAgentConfigAntigravityModels(): string[] {
  const filePath = path.join(REPO_ROOT, "ui/src/api/agentConfigs.ts");
  const src = fs.readFileSync(filePath, "utf8");
  const match = /antigravity:\s*\[([\s\S]*?)\]\s*,/.exec(src);
  expect(match).not.toBeNull();
  const body = match![1].replace(/\/\/[^\n]*/g, "");
  return Array.from(body.matchAll(/"([^"]+)"/g), (m) => m[1]);
}

describe("GEM-3380 antigravity model sync (agy 1.5.23)", () => {
  const l1Ids = l1Models.map((m) => m.id);
  const l2Ids = [...PROVIDER_MODELS.antigravity];
  const l3Ids = extractUiAgentConfigAntigravityModels();

  it("L1, L2 và L3 khớp nhau đúng 21 model và không chứa 12 model đã gỡ", () => {
    expect(l1Ids).toHaveLength(21);
    expect(new Set(l1Ids).size).toBe(21);
    expect(new Set(l1Ids)).toEqual(new Set(l2Ids));
    expect(new Set(l1Ids)).toEqual(new Set(l3Ids));

    const forbidden = [
      "Gemini 3.8 Flash",
      "Gemini 4 Argon (",
      "Orchestrator (Argon ·",
      "Claude Sonnet 4.6 (Thinking)",
      "Claude Opus 4.6 (Thinking)",
      "GPT-OSS 120B (Medium)",
    ];
    for (const id of l1Ids) {
      for (const bad of forbidden) {
        expect(id).not.toContain(bad);
      }
    }
    expect(l1Ids).toContain("Orchestrator (Argon)");
  });

  it("DEFAULT_ANTIGRAVITY_MODEL và phần tử đầu L3 dùng Gemini 4 Hydrogen (High)", () => {
    expect(DEFAULT_ANTIGRAVITY_MODEL).toBe("Gemini 4 Hydrogen (High)");
    expect(DEFAULT_ANTIGRAVITY_MODEL).not.toContain("Gemini 3.8 Flash");
    expect(l1Ids).toContain(DEFAULT_ANTIGRAVITY_MODEL);
    expect(l2Ids).toContain(DEFAULT_ANTIGRAVITY_MODEL);
    expect(l3Ids[0]).toBe(DEFAULT_ANTIGRAVITY_MODEL);
  });

  it("listAdapterModels('antigravity_local') trả đúng danh sách L1", async () => {
    const listed = await listAdapterModels("antigravity_local");
    expect(listed).toEqual(l1Models);
  });

  it("orchestratorVirtualModelIds và resolveAntigravityModel đồng bộ Neon/Carbon, giữ plain Orchestrator (Argon)", () => {
    expect(Object.keys(ORCHESTRATOR_PLANNER_LEVELS)).toEqual(["Neon", "Carbon"]);
    const virtuals = orchestratorVirtualModelIds();
    expect(virtuals).toHaveLength(7);

    for (const vid of virtuals) {
      expect(l1Ids).toContain(vid);
      const resolved = resolveAntigravityModel(vid);
      expect(l1Ids).toContain(resolved.model);
      expect(resolved.settings).not.toBeNull();
      const parsed = JSON.parse(resolved.settings!);
      expect(l1Ids).toContain(parsed.orchestrator.planner);
    }

    const argonPlain = resolveAntigravityModel("Orchestrator (Argon)", "Medium");
    expect(argonPlain).toEqual({
      model: "Orchestrator (Argon)",
      settings: JSON.stringify({ orchestrator: { executor: "Gemini 4 Hydrogen (Medium)" } }),
    });

    const argonRemovedVirtual = resolveAntigravityModel("Orchestrator (Argon · High)");
    expect(argonRemovedVirtual.settings).toBeNull();
  });

  it("DEFAULT_ANTIGRAVITY_FALLBACK_MODELS rỗng và label không còn Gemini 3.8 Flash", () => {
    expect(DEFAULT_ANTIGRAVITY_FALLBACK_MODELS).toEqual([]);
    expect(adapterLabel).not.toContain("Gemini 3.8 Flash");
    const uiAdapterSrc = fs.readFileSync(
      path.join(REPO_ROOT, "ui/src/adapters/antigravity-local/index.ts"),
      "utf8",
    );
    expect(uiAdapterSrc).not.toContain("Gemini 3.8 Flash");
  });
});
