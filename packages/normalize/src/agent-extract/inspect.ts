import { parseHTML } from "linkedom";

import { decodeHtmlBytes } from "../article/decode";
import {
  bakeStylesheetImageWidthCaps,
  collectRawStyleBlocks,
} from "../image-geometry";
import { stripOutlookClassPrefixes } from "../platforms/email/outlook";
import type {
  CaptureBlockEntry,
  CaptureHeadSummary,
  CaptureInspectionResult,
  CaptureScriptPayloadSummary,
} from "./types";

const HIDDEN_CAPTURE_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|opacity\s*:\s*0(?:\s|;|$|!)|(?:max-)?height\s*:\s*0(?:px)?(?:\s|;|$|!)|(?:font-size|line-height)\s*:\s*0(?:px)?(?:\s|;|$|!))/iu;
const WEB_VERSION_LINK_LABEL_RE =
  /^(?:view\s+(?:this\s+(?:email|post)\s+)?(?:it\s+)?(?:in|on)\s+(?:your\s+|a\s+)?(?:web\s+)?browser|read\s+(?:it\s+|this\s+)?on\s+(?:the\s+)?web|view\s+online|read\s+(?:it\s+)?online|view\s+on\s+(?:the\s+)?web|web\s+version|open\s+in\s+browser|在浏览器中?(?:查看|打开|阅读)|网页版|在线阅读)$/iu;
const TRACKING_IMAGE_SRC_RE =
  /(?:\/open\/\d+\/|\/track\/open\b|list-manage\.com\/track\/open|sendgrid\.net\/wf\/open|mailchimp\.com\/track|convertkit-mail\d*\.com\/o\/|substack\.com\/open\b|[?&](?:upn|mi_u)=)/iu;

function parseInlinePxDim(
  attr: string | null,
  style: string,
  prop: "width" | "height",
): number | undefined {
  if (attr) {
    const trimmed = attr.trim();
    if (/^\d+(?:px)?$/iu.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  const match = new RegExp(
    `(?:^|;)\\s*${prop}\\s*:\\s*(\\d+(?:\\.\\d+)?)px\\b`,
    "iu",
  ).exec(style);
  return match ? Number.parseFloat(match[1]!) : undefined;
}

export function prepareCapturedHtmlDocument(
  rawHtml: string,
  sourceUrl: string,
): { document: Document; isEmailCapture: boolean } {
  const uncommented = rawHtml.replace(/<!--[\s\S]*?-->/gu, "");
  const styleBlocks = collectRawStyleBlocks(uncommented);
  const isEmailByScheme = sourceUrl.trim().toLowerCase().startsWith("quire-mail://");
  const hasEmailMarkup =
    isEmailByScheme ||
    /\bmso-hide\s*:\s*all\b/iu.test(uncommented) ||
    /\bclass\s*=\s*["'][^"']*\b(?:x_)?(?:preheader|mcnPreviewText|el-splitbar|el-masthead)\b/iu.test(
      uncommented,
    );

  const { document } = parseHTML(rawHtml);
  const body = document.body ?? document.documentElement;
  if (!body) {
    return { document, isEmailCapture: hasEmailMarkup };
  }

  if (styleBlocks.length > 0) {
    bakeStylesheetImageWidthCaps(body, styleBlocks);
  }
  if (stripOutlookClassPrefixes(body) && styleBlocks.length > 0) {
    bakeStylesheetImageWidthCaps(body, styleBlocks);
  }

  for (const el of Array.from(body.querySelectorAll("*"))) {
    if (!el.parentNode) continue;
    const id = (el.getAttribute("id") ?? "").toLowerCase().replace(/^x_/u, "");
    const cls = (el.getAttribute("class") ?? "").toLowerCase();
    const style = el.getAttribute("style") ?? "";
    const isHiddenEmailBlock =
      id === "preview" ||
      id === "signature" ||
      id === "appendonsend" ||
      id === "divrplyfwdmsg" ||
      /(?:^|\s)(?:x_)?(?:preheader|mcnpreviewtext)\b/u.test(cls);
    const isHiddenByAttrOrStyle =
      (el.hasAttribute("hidden") || HIDDEN_CAPTURE_STYLE_RE.test(style)) &&
      !el.querySelector("pre, code");
    if (isHiddenEmailBlock || isHiddenByAttrOrStyle) {
      if (id === "divrplyfwdmsg" && el.previousElementSibling?.tagName === "HR") {
        el.previousElementSibling.remove();
      }
      el.remove();
    }
  }

  for (const img of Array.from(body.querySelectorAll("img"))) {
    const src = (img.getAttribute("src") ?? "").trim();
    const style = img.getAttribute("style") ?? "";
    const w = parseInlinePxDim(img.getAttribute("width"), style, "width");
    const h = parseInlinePxDim(img.getAttribute("height"), style, "height");
    if (
      TRACKING_IMAGE_SRC_RE.test(src) ||
      (w !== undefined && w <= 2 && h !== undefined && h <= 2)
    ) {
      img.remove();
    }
  }

  if (hasEmailMarkup) {
    for (const a of Array.from(body.querySelectorAll("a[href]"))) {
      const label = squeeze(a.textContent);
      if (WEB_VERSION_LINK_LABEL_RE.test(label)) {
        const parent = a.parentElement;
        a.remove();
        if (
          parent &&
          (parent.textContent ?? "").replace(/[\s|·•—–-]+/gu, "") === "" &&
          !parent.querySelector("img")
        ) {
          parent.remove();
        }
      }
    }
  }

  return { document, isEmailCapture: hasEmailMarkup };
}

const DROP_FROM_SKELETON = new Set(["script", "style", "noscript", "svg", "template", "head", "meta", "link"]);
const LEAF_BLOCK_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "pre",
  "figure",
  "table",
  "ul",
  "ol",
  "dl",
  "blockquote",
  "aside",
  "hr",
]);
const STRUCTURAL_CONTAINER_TAGS = new Set([
  "body",
  "main",
  "article",
  "section",
  "div",
  "header",
  "footer",
  "nav",
]);
const MAX_SKELETON_DEPTH = 5;
const MAX_SKELETON_LINES = 85;
const MAX_INDEXED_BLOCKS = 180;

function squeeze(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/gu, " ").trim();
}

export function countWordUnits(text: string): number {
  const clean = squeeze(text);
  if (!clean) return 0;
  const cjk = (clean.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? []).length;
  const nonCjk = clean
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu, " ")
    .trim();
  const latinWords = nonCjk ? nonCjk.split(/\s+/u).filter(Boolean).length : 0;
  return latinWords + Math.ceil(cjk / 2);
}

function linkDensityOf(el: Element): number {
  const total = squeeze(el.textContent).length;
  if (total === 0) return 0;
  let linked = 0;
  for (const a of Array.from(el.querySelectorAll("a[href]"))) {
    linked += squeeze(a.textContent).length;
  }
  return Math.min(1, Math.round((linked / total) * 100) / 100);
}

function conciseSelectorOf(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = squeeze(el.getAttribute("id")).replace(/^x_/u, "");
  if (id && /^[A-Za-z][\w-]{0,48}$/u.test(id)) {
    return `${tag}#${id}`;
  }
  const rawClass = squeeze(el.getAttribute("class"));
  if (rawClass) {
    const classes = rawClass
      .split(/\s+/u)
      .map((c) => c.replace(/^(?:x_)+/u, ""))
      .filter((c) => /^[A-Za-z_-][\w-]{1,40}$/u.test(c) && !/^(?:mt-|mb-|mx-|my-|pt-|pb-|px-|py-|text-|bg-|flex|grid|w-|h-|min-|max-|overflow-|relative|block|inline)/u.test(c))
      .slice(0, 2);
    if (classes.length > 0) {
      return `${tag}.${classes.join(".")}`;
    }
  }
  const role = squeeze(el.getAttribute("role"));
  if (role) return `${tag}[role='${role}']`;
  const itemprop = squeeze(el.getAttribute("itemprop"));
  if (itemprop) return `${tag}[itemprop='${itemprop}']`;
  return tag;
}

function selectorPathHint(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.tagName.toLowerCase() !== "html" && parts.length < 4) {
    const tag = cur.tagName.toLowerCase();
    if (tag === "body") break;
    parts.unshift(conciseSelectorOf(cur));
    if (cur.getAttribute("id")) break;
    cur = cur.parentElement;
  }
  return parts.join(" > ") || el.tagName.toLowerCase();
}

function extractHeadSummary(document: Document): CaptureHeadSummary {
  const meta = (sel: string) => squeeze(document.querySelector(sel)?.getAttribute("content")) || undefined;
  const jsonLdTypes: string[] = [];
  for (const s of Array.from(document.querySelectorAll("script[type='application/ld+json']"))) {
    try {
      const parsed = JSON.parse(s.textContent ?? "") as unknown;
      const collect = (v: unknown, depth: number) => {
        if (!v || typeof v !== "object" || depth > 3) return;
        if (Array.isArray(v)) {
          v.forEach((item) => collect(item, depth + 1));
          return;
        }
        const rec = v as Record<string, unknown>;
        if (typeof rec["@type"] === "string") jsonLdTypes.push(rec["@type"]);
        else if (Array.isArray(rec["@type"])) {
          for (const t of rec["@type"]) if (typeof t === "string") jsonLdTypes.push(t);
        }
        if (Array.isArray(rec["@graph"])) collect(rec["@graph"], depth + 1);
      };
      collect(parsed, 0);
    } catch {
      // ignore malformed JSON-LD
    }
  }
  const canonical = squeeze(document.querySelector("link[rel='canonical']")?.getAttribute("href")) || undefined;
  const docTitle =
    squeeze(document.title) || squeeze(document.querySelector("title")?.textContent);
  return {
    ...(docTitle ? { title: docTitle.slice(0, 240) } : {}),
    ...(meta("meta[property='og:title'], meta[name='twitter:title']")
      ? { ogTitle: meta("meta[property='og:title'], meta[name='twitter:title']")!.slice(0, 240) }
      : {}),
    ...(meta("meta[property='og:type']") ? { ogType: meta("meta[property='og:type']") } : {}),
    ...(meta("meta[name='generator']") ? { generator: meta("meta[name='generator']") } : {}),
    ...(canonical ? { canonical } : {}),
    ...(meta("meta[name='author'], meta[property='article:author']")
      ? { authorMeta: meta("meta[name='author'], meta[property='article:author']") }
      : {}),
    ...(meta("meta[property='article:published_time'], meta[name='date'], meta[itemprop='datePublished']")
      ? {
          publishedMeta: meta(
            "meta[property='article:published_time'], meta[name='date'], meta[itemprop='datePublished']",
          ),
        }
      : {}),
    jsonLdTypes: [...new Set(jsonLdTypes)].slice(0, 8),
  };
}

/**
 * Deterministic candidate block enumerator shared between `inspectCapturedHtml` and `Mode B (blocks)`
 * execution so `B0..Bn` indices match 1:1.
 */
export function enumerateCandidateBlocks(document: Document): Element[] {
  const root = document.body ?? document.documentElement;
  if (!root) return [];
  const blocks: Element[] = [];

  const visit = (el: Element) => {
    if (blocks.length >= MAX_INDEXED_BLOCKS) return;
    const tag = el.tagName.toLowerCase();
    if (DROP_FROM_SKELETON.has(tag)) return;
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return;

    if (LEAF_BLOCK_TAGS.has(tag)) {
      const hasMedia = tag === "figure" || el.querySelector("img, picture, video, pre, math") !== null;
      if (hasMedia || squeeze(el.textContent).length > 0) {
        blocks.push(el);
      }
      return;
    }

    const childElements = Array.from(el.children).filter(
      (c) => !DROP_FROM_SKELETON.has(c.tagName.toLowerCase()),
    );
    const hasBlockChild = childElements.some((c) => {
      const ct = c.tagName.toLowerCase();
      return LEAF_BLOCK_TAGS.has(ct) || STRUCTURAL_CONTAINER_TAGS.has(ct);
    });

    if (!hasBlockChild) {
      const text = squeeze(el.textContent);
      const hasImg = tag === "img" || el.querySelector("img, picture") !== null;
      if (text.length >= 8 || hasImg) {
        blocks.push(el);
      }
      return;
    }

    for (const child of childElements) {
      visit(child);
    }
  };

  visit(root);
  return blocks;
}

function buildDomSkeleton(document: Document, blockMap: ReadonlyMap<Element, number>): string {
  const body = document.body ?? document.documentElement;
  if (!body) return "(empty document)";
  const lines: string[] = [];

  const blockSpanOf = (el: Element): string | undefined => {
    let min = Number.POSITIVE_INFINITY;
    let max = -1;
    const own = blockMap.get(el);
    if (own !== undefined) {
      min = own;
      max = own;
    }
    for (const [node, idx] of blockMap.entries()) {
      if (el.contains(node)) {
        if (idx < min) min = idx;
        if (idx > max) max = idx;
      }
    }
    if (max < 0) return undefined;
    return min === max ? `B${min}` : `B${min}..B${max}`;
  };

  const renderNode = (el: Element, depth: number) => {
    if (lines.length >= MAX_SKELETON_LINES) return;
    const tag = el.tagName.toLowerCase();
    if (DROP_FROM_SKELETON.has(tag)) return;
    const words = countWordUnits(el.textContent ?? "");
    const imgs = el.querySelectorAll("img").length + (tag === "img" ? 1 : 0);
    const pres = el.querySelectorAll("pre").length + (tag === "pre" ? 1 : 0);
    const tables = el.querySelectorAll("table").length + (tag === "table" ? 1 : 0);
    const maths = el.querySelectorAll("math, .katex, .MathJax").length;
    if (words === 0 && imgs === 0 && pres === 0 && tables === 0) return;

    const ld = linkDensityOf(el);
    const span = blockSpanOf(el);
    const richParts = [
      span,
      `w=${words}`,
      ld > 0.05 ? `ld=${ld}` : undefined,
      imgs > 0 ? `img=${imgs}` : undefined,
      pres > 0 ? `pre=${pres}` : undefined,
      tables > 0 ? `tbl=${tables}` : undefined,
      maths > 0 ? `math=${maths}` : undefined,
    ].filter(Boolean);

    const text = squeeze(el.textContent);
    const snippet =
      depth >= MAX_SKELETON_DEPTH || LEAF_BLOCK_TAGS.has(tag) || words <= 28
        ? ` "${text.slice(0, 68)}${text.length > 68 ? "…" : ""}"`
        : "";

    lines.push(`${"  ".repeat(depth)}${conciseSelectorOf(el)} [${richParts.join(", ")}]${snippet}`);

    if (depth >= MAX_SKELETON_DEPTH || LEAF_BLOCK_TAGS.has(tag)) return;

    // Group consecutive identical conciseSelector leaf children so 40 <p> tags collapse into `p×40`.
    const children = Array.from(el.children).filter(
      (c) => !DROP_FROM_SKELETON.has(c.tagName.toLowerCase()),
    );
    let i = 0;
    while (i < children.length && lines.length < MAX_SKELETON_LINES) {
      const cur = children[i]!;
      const curSel = conciseSelectorOf(cur);
      const curLeaf = LEAF_BLOCK_TAGS.has(cur.tagName.toLowerCase());
      if (curLeaf) {
        let j = i + 1;
        let groupWords = countWordUnits(cur.textContent ?? "");
        while (
          j < children.length &&
          LEAF_BLOCK_TAGS.has(children[j]!.tagName.toLowerCase()) &&
          conciseSelectorOf(children[j]!) === curSel
        ) {
          groupWords += countWordUnits(children[j]!.textContent ?? "");
          j += 1;
        }
        if (j - i >= 3) {
          const firstIdx = blockMap.get(cur);
          const lastIdx = blockMap.get(children[j - 1]!);
          const rangeLabel =
            firstIdx !== undefined && lastIdx !== undefined ? `B${firstIdx}..B${lastIdx}, ` : "";
          const firstText = squeeze(cur.textContent).slice(0, 48);
          const lastText = squeeze(children[j - 1]!.textContent).slice(0, 48);
          lines.push(
            `${"  ".repeat(depth + 1)}${curSel}×${j - i} [${rangeLabel}w=${groupWords}] "${firstText}…" .. "${lastText}…"`,
          );
          i = j;
          continue;
        }
      }
      renderNode(cur, depth + 1);
      i += 1;
    }
  };

  renderNode(body, 0);
  return lines.join("\n");
}

function inspectScriptPayloads(document: Document): CaptureScriptPayloadSummary[] {
  const summaries: CaptureScriptPayloadSummary[] = [];
  const scripts = Array.from(document.querySelectorAll("script"));

  scripts.forEach((script, scriptIndex) => {
    const raw = (script.textContent ?? "").trim();
    if (raw.length < 300) return;
    const type = squeeze(script.getAttribute("type")).toLowerCase();
    const id = squeeze(script.getAttribute("id")) || undefined;
    const isJsonScript =
      type === "application/json" ||
      type === "application/ld+json" ||
      id === "__NEXT_DATA__" ||
      id === "__NUXT_DATA__" ||
      raw.startsWith("{") ||
      raw.startsWith("[");
    if (!isJsonScript) return;

    try {
      const parsed = JSON.parse(raw) as unknown;
      const topKeys =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? Object.keys(parsed as Record<string, unknown>).slice(0, 10)
          : [];
      const richTextPaths: { path: string; length: number; preview: string }[] = [];
      const walk = (node: unknown, path: string, depth: number) => {
        if (depth > 6 || richTextPaths.length >= 6 || node === null || node === undefined) return;
        if (typeof node === "string") {
          if (node.length >= 280) {
            richTextPaths.push({
              path,
              length: node.length,
              preview: squeeze(node).slice(0, 90),
            });
          }
          return;
        }
        if (Array.isArray(node)) {
          node.slice(0, 5).forEach((item, idx) => walk(item, `${path}[${idx}]`, depth + 1));
          return;
        }
        if (typeof node === "object") {
          for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
            walk(v, path ? `${path}.${k}` : k, depth + 1);
          }
        }
      };
      walk(parsed, "", 0);
      if (richTextPaths.length > 0 || id === "__NEXT_DATA__") {
        summaries.push({
          scriptIndex,
          ...(id ? { id } : {}),
          ...(type ? { type } : {}),
          byteLength: raw.length,
          topKeys,
          richTextPaths,
        });
      }
    } catch {
      // ignore non-JSON scripts
    }
  });

  return summaries.slice(0, 6);
}

export function decodeCaptureBytesToHtml(bytes: Uint8Array | string): string {
  if (typeof bytes === "string") return bytes;
  const headAscii = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 2048)));
  const charsetMatch =
    /<meta\b[^>]*charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)/iu.exec(headAscii) ??
    /charset=([A-Za-z0-9._-]+)/iu.exec(headAscii);
  const label = charsetMatch?.[1]?.toLowerCase() ?? "utf-8";
  try {
    return decodeHtmlBytes(bytes, new TextDecoder(label));
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function inspectCapturedHtml(input: {
  bytes: Uint8Array | string;
  url: string;
}): CaptureInspectionResult {
  const html = decodeCaptureBytesToHtml(input.bytes);
  const { document } = prepareCapturedHtmlDocument(html, input.url);
  const head = extractHeadSummary(document);
  const candidateElements = enumerateCandidateBlocks(document);
  const blockMap = new Map<Element, number>();
  candidateElements.forEach((el, idx) => blockMap.set(el, idx));

  const blocks: CaptureBlockEntry[] = candidateElements.map((el, idx) => {
    const tag = el.tagName.toLowerCase();
    const text = squeeze(el.textContent);
    return {
      id: `B${idx}`,
      tag,
      selectorHint: selectorPathHint(el),
      words: countWordUnits(text),
      linkDensity: linkDensityOf(el),
      images: el.querySelectorAll("img").length + (tag === "img" ? 1 : 0),
      codeBlocks: el.querySelectorAll("pre").length + (tag === "pre" ? 1 : 0),
      tables: el.querySelectorAll("table").length + (tag === "table" ? 1 : 0),
      snippet: text.slice(0, 90),
    };
  });

  return {
    url: input.url,
    head,
    domSkeleton: buildDomSkeleton(document, blockMap),
    blockCount: blocks.length,
    blocks,
    scriptPayloads: inspectScriptPayloads(document),
  };
}
