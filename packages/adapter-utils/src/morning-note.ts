import { promises as fs } from "node:fs";
import path from "node:path";

export const MAX_MORNING_NOTE_BYTES = 4096;

const VALID_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const MORNING_HEADING_RE = /^##[ \t]+☀\uFE0F?[ \t]*Sáng nay nhớ(?:$|[ \t(:—–-][^\n]*)$/i;
const NEXT_H2_RE = /^##[ \t]+/;
const HR_RE = /^---+[ \t]*$/;

export interface AgentMorningNote {
  slug: string;
  filePath: string;
  relativePath: string;
  content: string;
  truncated: boolean;
}

export function resolveAgentSlugFromInstructions(
  instructionsFilePath: string | null | undefined,
  fallbackSlug?: string | null,
): string | null {
  const rawIfp = typeof instructionsFilePath === "string" ? instructionsFilePath.trim() : "";
  if (rawIfp.length > 0) {
    const normalized = rawIfp.replace(/[\\/]+$/, "");
    const dir = path.dirname(normalized);
    if (dir && dir !== "." && dir !== normalized) {
      const base = path.basename(dir);
      if (VALID_SLUG_RE.test(base) && base !== "." && base !== "..") {
        return base;
      }
    }
  }
  const rawFallback = typeof fallbackSlug === "string" ? fallbackSlug.trim() : "";
  if (rawFallback.length > 0 && VALID_SLUG_RE.test(rawFallback) && rawFallback !== "." && rawFallback !== "..") {
    return rawFallback;
  }
  return null;
}

export function sanitizeForJsonbPrompt(text: string): string {
  return text
    .replace(/\x00/g, "")
    .replace(/\\u(?![0-9a-fA-F]{4})/g, "\\\\u");
}

export function truncateUtf8Safe(
  text: string,
  maxBytes: number,
  suffix: string,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  let acc = "";
  let accBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (accBytes + chBytes > budget) break;
    acc += ch;
    accBytes += chBytes;
  }
  let out = acc.trimEnd() + suffix;
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    // Fallback if suffix itself is near maxBytes
    let fallback = "";
    let fbBytes = 0;
    for (const ch of out) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (fbBytes + chBytes > maxBytes) break;
      fallback += ch;
      fbBytes += chBytes;
    }
    out = fallback;
  }
  return { text: out, truncated: true };
}

export function extractMorningNoteBlock(
  rawMarkdown: string,
  opts?: { maxBytes?: number; relativePath?: string },
): { content: string; truncated: boolean } | null {
  if (typeof rawMarkdown !== "string" || rawMarkdown.length === 0) {
    return null;
  }
  const normalized = rawMarkdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const startIdx = lines.findIndex((line) => MORNING_HEADING_RE.test(line));
  if (startIdx < 0) {
    return null;
  }

  const bodyLines: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") break;
    if (NEXT_H2_RE.test(line)) break;
    if (HR_RE.test(line)) break;
    bodyLines.push(line.trimEnd());
  }

  if (bodyLines.length === 0) {
    return null;
  }

  const rawBlock = [lines[startIdx].trimEnd(), ...bodyLines].join("\n").trim();
  const relPath = opts?.relativePath ?? "memory/agents/<slug>/MEMORY.md";
  const maxBytes = opts?.maxBytes ?? MAX_MORNING_NOTE_BYTES;
  const suffix = `\n... [đã cắt ở trần 4KB; đọc đầy đủ tại ${relPath}]`;
  const truncatedResult = truncateUtf8Safe(rawBlock, maxBytes, suffix);
  return {
    content: sanitizeForJsonbPrompt(truncatedResult.text),
    truncated: truncatedResult.truncated,
  };
}

export async function loadAgentMorningNote(opts: {
  cwd: string;
  instructionsFilePath?: string | null;
  fallbackSlug?: string | null;
  maxBytes?: number;
}): Promise<AgentMorningNote | null> {
  const cwd = typeof opts.cwd === "string" ? opts.cwd.trim() : "";
  if (!cwd) return null;

  const slug = resolveAgentSlugFromInstructions(opts.instructionsFilePath, opts.fallbackSlug);
  if (!slug) return null;

  const agentsMemRoot = path.resolve(cwd, "memory", "agents");
  const filePath = path.resolve(agentsMemRoot, slug, "MEMORY.md");
  if (!filePath.startsWith(agentsMemRoot + path.sep)) {
    return null;
  }

  const relativePath = `memory/agents/${slug}/MEMORY.md`;
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }

  const extracted = extractMorningNoteBlock(raw, {
    maxBytes: opts.maxBytes ?? MAX_MORNING_NOTE_BYTES,
    relativePath,
  });
  if (!extracted) return null;

  return {
    slug,
    filePath,
    relativePath,
    content: extracted.content,
    truncated: extracted.truncated,
  };
}

export function formatMorningNoteMemoryBlock(note: AgentMorningNote): string {
  return (
    `### ☀️ VIỆC PHẢI LÀM TRƯỚC HÔM NAY — Sáng nay nhớ (${note.relativePath})\n\n` +
    `> Đọc và thực hiện các gạch đầu dòng dưới đây TRƯỚC mọi bước khác trong lượt này.\n\n` +
    `${note.content}`
  );
}

export function formatMorningNotePromptSection(note: AgentMorningNote): string {
  return (
    `## ☀️ VIỆC PHẢI LÀM TRƯỚC HÔM NAY — Sáng nay nhớ (${note.relativePath})\n\n` +
    `> Đọc và thực hiện các gạch đầu dòng dưới đây TRƯỚC mọi bước khác trong lượt này.\n\n` +
    `${note.content}`
  );
}
