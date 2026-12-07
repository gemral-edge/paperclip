const LOCALHOST_BASE_RE =
  /<base\b[^>]*href\s*=\s*["']https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?[^"']*["'][^>]*>/gi;
const DATA_EDT_BASE_RE = /<base\b[^>]*data-edt-base\b[^>]*>/gi;
const DATA_EDT_STYLE_RE = /<style\b[^>]*data-edt-style\b[^>]*>[\s\S]*?<\/style>/gi;
const EDITOR_STYLE_RE =
  /<style\b[^>]*>[\s\S]*?(?:\.edt-drop-line|\.edt-del-btn|\.edt-edit-mode)[\s\S]*?<\/style>/gi;
const EDITOR_CLASS_TOKENS = new Set(["edt-active", "edt-hover", "edt-edit-mode"]);

/**
 * Strip transient iframe editor artifacts (<base>, editor <style>, .edt-* classes,
 * contenteditable, data-edt-*) before persisting, copying, downloading, or sending email HTML.
 */
export function stripEmailEditorArtifacts(html: unknown): string {
  if (typeof html !== "string" || !html) return "";
  let out = html
    .replace(DATA_EDT_BASE_RE, "")
    .replace(LOCALHOST_BASE_RE, "")
    .replace(DATA_EDT_STYLE_RE, "")
    .replace(EDITOR_STYLE_RE, "");

  out = out.replace(/\sclass\s*=\s*(["'])([^"']*)\1/gi, (_m, quote: string, val: string) => {
    const kept = val
      .split(/\s+/)
      .filter((t) => t && !EDITOR_CLASS_TOKENS.has(t));
    return kept.length ? ` class=${quote}${kept.join(" ")}${quote}` : "";
  });

  out = out
    .replace(/\s+contenteditable(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, "")
    .replace(/\s+data-edt-(?:base|style|pos|ovf)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, "");

  return out;
}
