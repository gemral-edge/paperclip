// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripEmailEditorArtifacts } from "./sanitizeEmailEditorHtml";

const CCAIGEN_PATH = path.resolve(__dirname, "../pages/content-center/CCAIGen.jsx");
const DRIP_EDITOR_PATH = path.resolve(
  __dirname,
  "../pages/content-center/components/DripStepHtmlEditor.jsx",
);
const RESEND_SECTION_PATH = path.resolve(
  __dirname,
  "../pages/content-center/components/ResendSendSection.jsx",
);

function extractInteractiveRuntime(src: string): { baseTag: string; scriptBody: string } {
  const baseMatch = src.match(/const baseTag = `([^`]+)`;/);
  if (!baseMatch) throw new Error("baseTag template not found in CCAIGen.jsx");
  const baseTag = baseMatch[1].replace("${window.location.origin}", "http://localhost:3100");

  const scriptMatch = src.match(/const interactiveScript = `\s*<script>([\s\S]*?)<\/script>`;/);
  if (!scriptMatch) throw new Error("interactiveScript template not found in CCAIGen.jsx");
  // Evaluate the JS template literal (has no ${...} interpolations, only escaped \\/ \\. etc.)
  // eslint-disable-next-line no-new-func
  const scriptBody = new Function(`return \`${scriptMatch[1].replace(/`/g, "\\`")}\`;`)() as string;
  return { baseTag, scriptBody };
}

describe("stripEmailEditorArtifacts & CCAIGen iframe sanitization (GEM-3628)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.documentElement.innerHTML = "<head></head><body></body>";
  });

  it("strips <base>, editor <style>, .edt-* classes, contenteditable, and data-edt-* while keeping email content", () => {
    const dirty = [
      '<!DOCTYPE html><html><head><base data-edt-base="1" href="https://any.example/"/>',
      '<base href="http://localhost:3100/"/>',
      '<meta charset="utf-8"/>',
      '<style data-edt-style="1">.custom { color: red; }</style>',
      "<style>.edt-drop-line { display:none; } .edt-edit-mode td { cursor:text; }</style>",
      "<style>p { margin: 0; }</style>",
      '</head><body class="edt-edit-mode"><table><tbody>',
      '<tr class="edt-active" data-edt-pos="1"><td contenteditable="true" data-edt-ovf="1" class="keep edt-hover">Chào {{{FIRST_NAME}}}</td></tr>',
      "</tbody></table></body></html>",
    ].join("");

    const clean = stripEmailEditorArtifacts(dirty);
    expect(clean).not.toMatch(/localhost:3100/i);
    expect(clean).not.toMatch(/<base\b/i);
    expect(clean).not.toMatch(/\.edt-drop-line/i);
    expect(clean).not.toMatch(/data-edt-style/i);
    expect(clean).not.toMatch(/data-edt-base/i);
    expect(clean).not.toMatch(/data-edt-pos/i);
    expect(clean).not.toMatch(/data-edt-ovf/i);
    expect(clean).not.toMatch(/\bedt-active\b/i);
    expect(clean).not.toMatch(/\bedt-hover\b/i);
    expect(clean).not.toMatch(/\bedt-edit-mode\b/i);
    expect(clean).not.toMatch(/contenteditable/i);
    expect(clean).toContain("<style>p { margin: 0; }</style>");
    expect(clean).toContain('class="keep"');
    expect(clean).toContain("Chào {{{FIRST_NAME}}}");

    expect(stripEmailEditorArtifacts("")).toBe("");
    expect(stripEmailEditorArtifacts(null)).toBe("");
    expect(stripEmailEditorArtifacts(undefined)).toBe("");
  });

  it("syncToParent() and saveSnapshot()/Undo/Redo in CCAIGen.jsx strip all editor artifacts in JSDOM", () => {
    vi.useFakeTimers();
    const src = fs.readFileSync(CCAIGEN_PATH, "utf8");
    const { baseTag, scriptBody } = extractInteractiveRuntime(src);

    document.documentElement.innerHTML =
      `<head>${baseTag}<style>p { margin: 0; }</style></head>` +
      `<body><table><tbody><tr><td>Chào {{{FIRST_NAME}}}</td>` +
      `<td style="position: absolute; overflow: hidden;">Giữ style gốc</td></tr></tbody></table></body>`;

    const messages: any[] = [];
    vi.spyOn(window.parent, "postMessage").mockImplementation((msg: any) => {
      messages.push(msg);
    });

    // Run the exact interactiveScript IIFE from CCAIGen.jsx
    // eslint-disable-next-line no-new-func
    new Function(scriptBody)();
    vi.advanceTimersByTime(150);

    // Live DOM should have editor artifacts injected
    expect(document.querySelectorAll("tr.edt-active").length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".edt-drop-row").length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".edt-del-btn").length).toBeGreaterThan(0);

    // Toggle edit mode on -> off (triggers saveSnapshot + syncToParent)
    window.dispatchEvent(new MessageEvent("message", { data: { type: "email-toggle-edit", editing: true } }));
    window.dispatchEvent(new MessageEvent("message", { data: { type: "email-toggle-edit", editing: false } }));

    const updatedMsgs = messages.filter((m) => m?.type === "email-content-updated");
    expect(updatedMsgs.length).toBeGreaterThan(0);
    const syncedHtml = updatedMsgs[updatedMsgs.length - 1].html as string;

    expect(syncedHtml).not.toMatch(/localhost:3100/i);
    expect(syncedHtml).not.toMatch(/<base\b/i);
    expect(syncedHtml).not.toMatch(/\.edt-drop-line/i);
    expect(syncedHtml).not.toMatch(/\.edt-del-btn/i);
    expect(syncedHtml).not.toMatch(/data-edt-style/i);
    expect(syncedHtml).not.toMatch(/data-edt-base/i);
    expect(syncedHtml).not.toMatch(/data-edt-pos/i);
    expect(syncedHtml).not.toMatch(/data-edt-ovf/i);
    expect(syncedHtml).not.toMatch(/\bedt-active\b/i);
    expect(syncedHtml).not.toMatch(/\bedt-hover\b/i);
    expect(syncedHtml).not.toMatch(/\bedt-edit-mode\b/i);
    expect(syncedHtml).not.toMatch(/contenteditable/i);

    // First <tr> and first <td> must not retain injected position: relative / overflow: visible
    const tmpDoc = new DOMParser().parseFromString(syncedHtml, "text/html");
    const firstTr = tmpDoc.querySelector("tr");
    const tds = tmpDoc.querySelectorAll("td");
    expect(firstTr?.getAttribute("style")).toBeNull();
    expect(tds[0]?.getAttribute("style")).toBeNull();
    // Second <td> had original style — must be preserved
    expect(tds[1]?.getAttribute("style")).toContain("position: absolute");
    expect(tds[1]?.getAttribute("style")).toContain("overflow: hidden");
    expect(syncedHtml).toContain("<style>p { margin: 0; }</style>");
    expect(syncedHtml).toContain("Chào {{{FIRST_NAME}}}");

    // Insert row -> Undo -> Redo must also emit clean HTML
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "email-insert-html", html: "<tr><td>Inserted</td></tr>", insertBeforeIndex: 0 },
      }),
    );
    window.dispatchEvent(new MessageEvent("message", { data: { type: "email-undo" } }));
    window.dispatchEvent(new MessageEvent("message", { data: { type: "email-redo" } }));

    const afterRedo = messages.filter((m) => m?.type === "email-content-updated").pop()?.html as string;
    expect(afterRedo).toContain("Inserted");
    expect(afterRedo).not.toMatch(/<base\b|\bedt-active\b|data-edt-/i);
  });

  it("wires stripEmailEditorArtifacts across CCAIGen, DripStepHtmlEditor, and ResendSendSection (static contract)", () => {
    const ccaiSrc = fs.readFileSync(CCAIGEN_PATH, "utf8");
    expect(ccaiSrc).toContain("stripEmailEditorArtifacts");
    expect(ccaiSrc).toContain('data-edt-base="1"');
    expect(ccaiSrc).toContain("data-edt-style");
    expect(ccaiSrc).toContain("serializeCleanHtml");
    expect(ccaiSrc).not.toMatch(/const baseTag = `<base href=/);

    const dripSrc = fs.readFileSync(DRIP_EDITOR_PATH, "utf8");
    expect(dripSrc).toContain("stripEmailEditorArtifacts");

    const resendSrc = fs.readFileSync(RESEND_SECTION_PATH, "utf8");
    expect(resendSrc).toContain("stripEmailEditorArtifacts");
  });
});
