// GEM-3083: Bảo vệ 2 lớp chống nội suy class Tailwind động trong paperclip/ui/src
// (1) Tiền tố động: `bg-${c}-500/10`, `border-l-${x}`, `text-${c}`, ...
// (2) Hậu tố opacity động trong className: `${bgColor}/10`, `${track.borderColor}/30`
// (3) Phép nối chuỗi: `'bg-' + c`, `bgColor + '/10'`
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  WAR_ROOM_CHANNEL_COLOR_CLASSES,
  WAR_ROOM_CHANNEL_COLOR_OPTIONS,
  getWarRoomChannelColorClasses,
  normalizeWarRoomChannelColor,
} from "../../components/war-room/channelColors";

const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

const DYN_TAILWIND_PREFIX_RE =
  /(?:^|[\s"'`])(?:!?(?:[a-z0-9[\]-]+:)*)(?:bg|text|border(?:-[trblxy])?|from|to|via|ring(?:-offset)?|outline|divide|decoration|accent|caret|fill|stroke|shadow)-(?:[a-z0-9]+-)?$/;
const DYN_SUFFIX_OPACITY_RE = /^\/\d+(?:\b|[\s"'`])/;

const NON_CLASS_KEYS = new Set([
  "id",
  "key",
  "slug",
  "href",
  "src",
  "url",
  "path",
  "to",
  "name",
  "label",
  "title",
  "description",
  "message",
  "placeholder",
  "alt",
  "htmlFor",
  "ariaLabel",
  "testId",
  "dataTestId",
]);

function getClassAttrContext(node: ts.Node): { inAttr: boolean; isClassAttr: boolean } {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isJsxAttribute(cur)) {
      const attrName = ts.isIdentifier(cur.name) ? cur.name.text : "";
      return { inAttr: true, isClassAttr: /className$/i.test(attrName) || attrName === "class" };
    }
    cur = cur.parent;
  }
  return { inAttr: false, isClassAttr: false };
}

function isNonClassContext(node: ts.Node): boolean {
  const attrCtx = getClassAttrContext(node);
  if (attrCtx.inAttr && !attrCtx.isClassAttr) return true;

  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isPropertyAssignment(cur)) {
      const k = ts.isIdentifier(cur.name) || ts.isStringLiteral(cur.name) ? cur.name.text : "";
      if (NON_CLASS_KEYS.has(k)) return true;
    }
    if (ts.isTaggedTemplateExpression(cur)) return true;
    if (ts.isCallExpression(cur)) {
      if (ts.isIdentifier(cur.expression) && /^(fetch|t|Error|RegExp|URL)$/.test(cur.expression.text)) {
        return true;
      }
      if (
        ts.isPropertyAccessExpression(cur.expression) &&
        ts.isIdentifier(cur.expression.expression) &&
        cur.expression.expression.text === "console"
      ) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

export interface DynamicTailwindHit {
  line: number;
  kind: "prefix" | "suffix-opacity" | "concat";
  snippet: string;
}

export function findDynamicTailwindInterpolations(
  source: string,
  fileName = "test.tsx",
): DynamicTailwindHit[] {
  const kind = fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const hits: DynamicTailwindHit[] = [];

  function visit(node: ts.Node) {
    if (ts.isTemplateExpression(node) && !isNonClassContext(node)) {
      const { isClassAttr } = getClassAttrContext(node);
      if (DYN_TAILWIND_PREFIX_RE.test(node.head.text)) {
        const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push({ line: ln, kind: "prefix", snippet: node.head.text.slice(-40) });
      }
      for (let i = 0; i < node.templateSpans.length; i++) {
        const span = node.templateSpans[i];
        const tail = span.literal.text;
        const ln = sf.getLineAndCharacterOfPosition(span.expression.getStart(sf)).line + 1;
        if (isClassAttr && DYN_SUFFIX_OPACITY_RE.test(tail)) {
          hits.push({
            line: ln,
            kind: "suffix-opacity",
            snippet: `\${${span.expression.getText(sf)}}${tail.slice(0, 12)}`,
          });
        }
        if (i < node.templateSpans.length - 1 && DYN_TAILWIND_PREFIX_RE.test(tail)) {
          hits.push({ line: ln, kind: "prefix", snippet: tail.slice(-40) });
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      !isNonClassContext(node)
    ) {
      const { isClassAttr } = getClassAttrContext(node);
      if (ts.isStringLiteral(node.left) && DYN_TAILWIND_PREFIX_RE.test(node.left.text)) {
        const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push({ line: ln, kind: "concat", snippet: node.getText(sf) });
      } else if (isClassAttr && ts.isStringLiteral(node.right) && DYN_SUFFIX_OPACITY_RE.test(node.right.text)) {
        const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push({ line: ln, kind: "concat", snippet: node.getText(sf) });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return hits;
}

function walkUiSrc(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "node_modules" || name === "__tests__") continue;
    if (statSync(p).isDirectory()) walkUiSrc(p, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(name) && !/\.(test|spec)\./.test(name)) out.push(p);
  }
  return out;
}

describe("GEM-3083: 0 nội suy class Tailwind động trong paperclip/ui/src", () => {
  it("findDynamicTailwindInterpolations bắt đúng prefix, suffix-opacity trong className và concat", () => {
    expect(
      findDynamicTailwindInterpolations(
        'const A = ({ c }: any) => <button className={`bg-${c}-500/10 text-${c}-600 dark:text-${c}-400`} />;',
      ).map((h) => h.kind),
    ).toEqual(["prefix", "prefix", "prefix"]);

    expect(
      findDynamicTailwindInterpolations(
        'const A = ({ x }: any) => <div className={`border-l-${x}`} />;',
      ).map((h) => h.kind),
    ).toEqual(["prefix"]);

    expect(
      findDynamicTailwindInterpolations(
        'const A = ({ bgColor, borderColor }: any) => <div className={`${bgColor}/10 ${borderColor}/30`} />;',
      ).map((h) => h.kind),
    ).toEqual(["suffix-opacity", "suffix-opacity"]);

    expect(
      findDynamicTailwindInterpolations(
        "const A = ({ c }: any) => <div className={'bg-' + c} />;",
      ).map((h) => h.kind),
    ).toEqual(["concat"]);

    // Thả đúng các ngữ cảnh hợp lệ (SVG gradient id, url(#...), text UI, fetch)
    expect(
      findDynamicTailwindInterpolations(
        'const Spark = ({ color }: any) => <svg><linearGradient id={`spark-fill-${color}`} /><path fill={`url(#spark-fill-${color})`} /></svg>;',
      ),
    ).toEqual([]);

    expect(
      findDynamicTailwindInterpolations(
        'const Score = ({ score }: any) => <p>{`${score}/100 điểm`}</p>;',
      ),
    ).toEqual([]);

    expect(
      findDynamicTailwindInterpolations(
        'const A = ({ cls, id }: any) => { fetch(`/api/text-${id}`); return <div className={`${cls} rounded-lg`} />; };',
      ),
    ).toEqual([]);
  });

  it("channelColors.ts đủ 8 màu picker, normalize đúng và không chứa ${", () => {
    expect(WAR_ROOM_CHANNEL_COLOR_OPTIONS).toHaveLength(8);
    for (const opt of WAR_ROOM_CHANNEL_COLOR_OPTIONS) {
      const cls = getWarRoomChannelColorClasses(opt.value);
      expect(cls.swatch).toBe(opt.cls);
      expect(cls.activeButton).toContain("dark:text-");
      expect(cls.activeIcon).toMatch(/^text-[a-z]+-500$/);
    }
    for (const [key, cls] of Object.entries(WAR_ROOM_CHANNEL_COLOR_CLASSES)) {
      expect(cls.swatch).toBe(`bg-${key}-500`);
      expect(cls.swatch.includes("${")).toBe(false);
      expect(cls.activeButton.includes("${")).toBe(false);
      expect(cls.activeIcon.includes("${")).toBe(false);
    }
    expect(normalizeWarRoomChannelColor("BLUE")).toBe("blue");
    expect(normalizeWarRoomChannelColor(" bg-purple-500 ")).toBe("purple");
    expect(normalizeWarRoomChannelColor(null)).toBe("amber");
    expect(normalizeWarRoomChannelColor("unknown-color")).toBe("amber");
  });

  it("toàn bộ paperclip/ui/src có 0 nội suy class Tailwind động", () => {
    const offenders: string[] = [];
    for (const f of walkUiSrc(SRC)) {
      const rel = relative(SRC, f).replace(/\\/g, "/");
      const hits = findDynamicTailwindInterpolations(readFileSync(f, "utf8"), f);
      for (const h of hits) {
        offenders.push(`${rel}:${h.line} [${h.kind}] ${h.snippet}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
