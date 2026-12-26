import { parseHTML } from "linkedom";

import { compileSerializableRecipe } from "./agent-extract/recipe";
import type { SerializableExtractionRecipe } from "./agent-extract/types";
import {
  bakeStylesheetImageWidthCaps,
  collectRawStyleBlocks,
} from "./image-geometry";
import { unwrapLayoutTables } from "./layout-tables";
import type { ContentMaterialization, ContentRepresentation, NormalizationProblem } from "./model";
import { applyEmailLayers } from "./platforms/registry";
import { createRepresentations, sha256Identity } from "./representations";

export interface EmailNormalizeBudget {
  maxDepth: number;
  maxNodes: number;
  maxOutputBytes: number;
}

export interface EmailNormalizeInput {
  sourceId?: string;
  inlineParts?: readonly import("./html-source").InlinePart[];
  inlinePartIssues?: readonly import("./html-source").InlinePartIssue[];
  html?: string;
  text?: string;
  title: string;
  baseUrl?: string;
  budget: EmailNormalizeBudget;
  learnedRecipes?: readonly SerializableExtractionRecipe[];
}

export interface EmailNormalizeResult {
  materialization: ContentMaterialization;
  title?: string;
  webUrl?: string;
  lang?: string;
  rulesApplied: string[];
  problems: NormalizationProblem[];
}

const ZERO_WIDTH_RE = /[\u200B\u200C\u200D\uFEFF\u034F\u2060]+/gu;
const HTML_COMMENTS_RE = /<!--[\s\S]*?-->/g;

const WEB_VERSION_LABEL_RE =
  /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\p{So}\s]+)?(?:view\s+(?:this\s+(?:email|post)\s+)?(?:it\s+)?(?:in|on)\s+(?:your\s+|a\s+)?(?:web\s+)?browser|read\s+(?:it\s+|this\s+(?:e-?mail\s+|issue\s+|post\s+|newsletter\s+)?)?on\s+(?:the\s+)?web|view\s+online|read\s+(?:it\s+)?online|view\s+on\s+(?:the\s+)?web|web\s+version|open\s+in\s+browser|在浏览器中?(?:查看|打开|阅读)|网页版|在线阅读)$/iu;

const HIDDEN_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|opacity\s*:\s*0(?:\s|;|$|!)|(?:max-)?height\s*:\s*0(?:px)?(?:\s|;|$|!)|(?:font-size|line-height)\s*:\s*0(?:px)?(?:\s|;|$|!))/iu;

const TINY_FONT_STYLE_RE = /(?:^|;)\s*font-size\s*:\s*[01](?:\.0+)?px(?:\s|;|$|!)/iu;

const TRACKING_SRC_RE =
  /(?:\/open\/\d+\/|\/track\/open\b|list-manage\.com\/track\/|\/wf\/open\b|[?&](?:upn|trk)=|\/pixel(?:\.gif|\.png)?(?:\?|$)|\/beacon(?:\.gif|\.png)?(?:\?|$))/iu;

const SUBSCRIPTION_ACTION_RE =
  /^(?:unsubscribe(?: here| from this (?:newsletter|email))?|stop getting this (?:newsletter|email)|change your email address|(?:manage|update) (?:your )?(?:email )?(?:preferences|subscription)|email preferences|opt[ -]out|why did i get this|(?:点击)?(?:退订|取消订阅|管理订阅))[.?!。？]?$/iu;

function subscriptionFooter(block: Element, text: string): boolean {
  if (text.length > 420 || !block.querySelector("a[href]")) return false;
  // Match the entire utility row. A link named "Unsubscribe" in a report
  // about subscriptions does not make the surrounding prose disposable.
  return text.split(/\s*(?:[|·•]|\bor\b|\band\b|或)\s*/iu).every((part) => SUBSCRIPTION_ACTION_RE.test(part));
}

const COPYRIGHT_FOOTER_RE = /^(?:(?:copyright\s*)?©\uFE0F?\s*|copyright\s+)\d{4}\b/iu;

const TRACKING_WEB_URL_RE = /(?:convertkit-mail\d*|link\.mail\.beehiiv)\.com/iu;
const TRAILING_SEP_RE = /[\s\u00A0]*[|·•—–-]+[\s\u00A0]*$/u;
const LEADING_SEP_RE = /^[\s\u00A0]*[|·•—–-]+[\s\u00A0]*/u;

function safeHttpBase(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
  } catch {
    // non-HTTP scheme such as quire-mail://
  }
  return undefined;
}

function pxDimension(attr: string | null, style: string, prop: "width" | "height"): number | undefined {
  if (attr) {
    const trimmed = attr.trim();
    if (/^\d+(?:px)?$/iu.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  const match = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*(\\d+(?:\\.\\d+)?)px\\b`, "iu").exec(style);
  return match ? Number.parseFloat(match[1]!) : undefined;
}

function isTrackingImage(img: Element): boolean {
  const src = (img.getAttribute("src") ?? "").trim();
  if (!src) return true;
  if (TRACKING_SRC_RE.test(src)) return true;
  const style = img.getAttribute("style") ?? "";
  if (HIDDEN_STYLE_RE.test(style)) return true;
  const w = pxDimension(img.getAttribute("width"), style, "width");
  const h = pxDimension(img.getAttribute("height"), style, "height");
  if ((w !== undefined && w <= 4) || (h !== undefined && h <= 4)) return true;
  return false;
}

export function preprocessEmailHtml(
  rawHtml: string,
  baseUrl?: string,
  learnedRecipes?: readonly SerializableExtractionRecipe[],
  title?: string,
  rawText?: string,
): {
  cleanedHtml: string;
  plainFallback: string;
  title?: string;
  webUrl?: string;
  lang?: string;
  rulesApplied: string[];
} {
  const rulesApplied: string[] = [];
  const langMatch = /<html\b[^>]*?\blang\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/iu.exec(rawHtml);
  const rawLang = (langMatch?.[1] ?? langMatch?.[2] ?? langMatch?.[3] ?? "").trim();
  const lang = rawLang ? rawLang.slice(0, 32) : undefined;

  // Capture `<style>` blocks before stripping `<head>` / `<style>` (linkedom@0.18 mishandles
  // empty `<style></style>` and XHTML/VML heads, so we bake image width caps onto the parsed DOM).
  const styleBlocks = collectRawStyleBlocks(rawHtml.replace(HTML_COMMENTS_RE, ""));
  const stripped = rawHtml
    .replace(HTML_COMMENTS_RE, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, "")
    .replace(/<xml\b[^>]*>[\s\S]*?<\/xml>/giu, "")
    .replace(ZERO_WIDTH_RE, "");

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(stripped);
  const innerBody = (bodyMatch ? bodyMatch[1]! : stripped).replace(/<\/?(?:html|body|!doctype)\b[^>]*>/giu, "");
  const { document } = parseHTML(`<!doctype html><html><body>${innerBody}</body></html>`);

  const body = document.body ?? document.documentElement;
  if (!body) {
    return { cleanedHtml: "", plainFallback: "", rulesApplied };
  }

  for (const el of [...body.querySelectorAll("script, style, head, meta, link, title, noscript, svg, form, input, button")]) {
    el.remove();
  }
  if (styleBlocks.length > 0) {
    bakeStylesheetImageWidthCaps(body, styleBlocks);
  }

  // Hidden preheaders, email client signatures / forward headers (Outlook #Signature / #divRplyFwdMsg), and invisible blocks.
  let removedHidden = 0;
  for (const el of [...body.querySelectorAll("*")]) {
    // These classifications are authored by the adapters below.
    el.removeAttribute("data-group");
    const id = (el.getAttribute("id") ?? "").toLowerCase().replace(/^x_/u, "");
    const cls = (el.getAttribute("class") ?? "").toLowerCase();
    const style = el.getAttribute("style") ?? "";
    if (
      id === "preview" ||
      id === "signature" ||
      id === "appendonsend" ||
      id === "divrplyfwdmsg" ||
      /(?:^|\s)(?:x_)?(?:preheader|mcnpreviewtext)\b/u.test(cls) ||
      el.hasAttribute("hidden") ||
      HIDDEN_STYLE_RE.test(style)
    ) {
      if (id === "divrplyfwdmsg" && el.previousElementSibling?.tagName === "HR") {
        el.previousElementSibling.remove();
      }
      el.remove();
      removedHidden += 1;
    }
  }
  if (removedHidden > 0) rulesApplied.push("email.strip-hidden-preheader@1");

  // Remove tracking pixels and 1px bot-trap / empty anchors.
  let removedTracking = 0;
  for (const img of [...body.querySelectorAll("img")]) {
    if (isTrackingImage(img)) {
      img.remove();
      removedTracking += 1;
    }
  }
  for (const a of [...body.querySelectorAll("a")]) {
    const style = a.getAttribute("style") ?? "";
    const hasMedia = Boolean(a.querySelector("img, picture"));
    const text = (a.textContent ?? "").replace(/\s+/gu, "").trim();
    if ((!hasMedia && text.length === 0) || TINY_FONT_STYLE_RE.test(style)) {
      a.remove();
      removedTracking += 1;
    }
  }
  if (removedTracking > 0) rulesApplied.push("email.strip-tracking@1");

  // Email layers before generic web-version stripping and layout-table unwrapping:
  // ESP chrome cleanup, then the template/producer contract.
  let webUrl: string | undefined;
  const layers = applyEmailLayers({
    body,
    document,
    rawHtml,
    ...(rawText ? { rawText } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(title ? { title } : {}),
  });
  if (styleBlocks.length > 0) {
    // Re-apply after `stripOutlookClassPrefixes` so unprefixed `.logo` selectors also resolve on forwarded mail.
    bakeStylesheetImageWidthCaps(body, styleBlocks);
  }
  rulesApplied.push(...layers.rulesApplied);
  if (
    layers.webUrl &&
    (!webUrl || layers.platform?.webUrl || TRACKING_WEB_URL_RE.test(webUrl))
  ) {
    // A producer contract or unwrapped ESP link beats a generic (possibly tracked) "view in browser" href.
    webUrl = layers.webUrl;
  }

  // Extract and strip any remaining generic "View in browser" / "Read on the Web" utility links
  // after platform adapters have had a chance to inspect and remove their native header bars.
  for (const a of [...body.querySelectorAll("a[href]")]) {
    if (!a.parentNode) continue;
    const label = (a.textContent ?? "").replace(/\s+/gu, " ").trim();
    const href = (a.getAttribute("href") ?? "").trim();
    if (WEB_VERSION_LABEL_RE.test(label) && /^https:\/\//iu.test(href)) {
      if (!webUrl || (TRACKING_WEB_URL_RE.test(webUrl) && !TRACKING_WEB_URL_RE.test(href))) {
        webUrl = href;
      }
      const parent = a.parentElement;
      const prev = a.previousSibling;
      const next = a.nextSibling;
      const prevText = prev?.nodeType === 3 ? prev.nodeValue ?? "" : "";
      const nextText = next?.nodeType === 3 ? next.nodeValue ?? "" : "";
      const nextHasContent =
        next !== null && (next.textContent ?? "").replace(/[\s\u00A0|·•—–-]+/gu, "") !== "";
      const prevHasText =
        prev !== null && (prev.textContent ?? "").replace(/[\s\u00A0]+/gu, "") !== "";
      const bothHaveSep = TRAILING_SEP_RE.test(prevText) && LEADING_SEP_RE.test(nextText);
      if (prev?.nodeType === 3 && (!next || !nextHasContent || bothHaveSep)) {
        prev.nodeValue = prevText.replace(TRAILING_SEP_RE, "");
      } else if (next?.nodeType === 3 && (!prev || !prevHasText)) {
        next.nodeValue = nextText.replace(LEADING_SEP_RE, "");
      }
      a.remove();
      if (
        parent &&
        parent !== body &&
        (parent.textContent ?? "").replace(/[\s\u00A0|·•—–-]+/gu, "") === "" &&
        !parent.querySelector("img")
      ) {
        parent.remove();
      }
      rulesApplied.push("email.extract-web-version@1");
    }
  }
  if (!layers.platform && learnedRecipes?.length) {
    const safeUrl = safeHttpBase(baseUrl) ?? "https://mail.local/";
    for (let i = 0; i < learnedRecipes.length; i += 1) {
      const compiled = compileSerializableRecipe(learnedRecipes[i]!, learnedRecipes[i]!.key ?? `learned-${i}`);
      const applied = compiled.apply({ document, source: new URL(safeUrl) });
      if (applied) {
        body.innerHTML = applied.content;
        rulesApplied.push(`email.learned-recipe.${applied.key}@${applied.version}`);
        break;
      }
    }
  }

  // Unwrap layout tables from innermost to outermost.
  const unwrappedTables = unwrapLayoutTables(document, body, "email");
  if (unwrappedTables > 0) rulesApplied.push("email.unwrap-layout-tables@1");

  // Only trim a contiguous footer. A standalone, undated credit may belong
  // to the article; require a subscription action or a dated notice nearby.
  const blocks = [...body.querySelectorAll("p, div")].filter((el) => !el.querySelector("p, div, table, ul, ol, pre, blockquote"));
  const footer: Element[] = [];
  let confirmed = false;
  for (let i = blocks.length - 1; i >= 0 && i >= blocks.length - 8; i--) {
    const block = blocks[i]!;
    if (block.closest("li, blockquote, pre, aside, figure") ||
        block.querySelector("img, picture, code, math, audio, video, h1, h2, h3, h4, h5, h6")) break;
    const text = (block.textContent ?? "").replace(/\s+/gu, " ").trim();
    if (!text) continue;
    if (subscriptionFooter(block, text)) confirmed = true;
    else if (text.length <= 240 && !block.querySelector("a[href]") && COPYRIGHT_FOOTER_RE.test(text)) confirmed = true;
    else if (!text.startsWith("©") || text.length > 120 || block.querySelector("a[href]")) break;
    footer.push(block);
  }
  if (confirmed) {
    for (const block of footer) block.remove();
    rulesApplied.push("email.strip-footer@1");
  }

  const plainFallback = (body.textContent ?? "").replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").replace(/[ \t]{2,}/gu, " ").trim();
  const cleanedHtml = body.innerHTML.trim();
  return {
    cleanedHtml,
    plainFallback,
    ...(layers.title ? { title: layers.title } : {}),
    ...(webUrl ? { webUrl } : {}),
    ...(lang ? { lang } : {}),
    rulesApplied,
  };
}

function buildMaterialization(
  rawSource: string,
  mediaType: "text/html" | "text/plain",
  representations: ContentRepresentation[],
  rulesApplied: string[],
  warnings: NormalizationProblem[],
  safety: ContentMaterialization["quality"]["safety"] = "safe",
): ContentMaterialization {
  const sourceIdentity = sha256Identity(rawSource);
  const missing = representations.length === 0;
  const full = !missing && safety === "safe";
  return {
    identity: representations[0]?.contentIdentity ?? sourceIdentity,
    provenance: {
      captureIdentity: sourceIdentity,
      producer: { evidence: [], key: "email", version: "1" },
      rulesApplied,
      selectedCandidate: { mediaType, role: full ? "full" : "ambiguous", sourcePath: "mime" },
    },
    quality: {
      completeness: missing ? "none" : full ? "declared_full" : "ambiguous",
      conformance: full ? "conformant" : "recoverable",
      identityConfidence: "strong",
      safety,
      warnings,
    },
    representations,
    sourceIdentity,
  };
}

function unavailableEmail(
  raw: string, mediaType: "text/html" | "text/plain", rulesApplied: string[], problems: NormalizationProblem[],
): EmailNormalizeResult {
  const warnings: NormalizationProblem[] = [
    ...problems, { code: "EMAIL_NO_READABLE_BODY", scope: "representation", severity: "warning", recoverBy: "reopen" },
  ];
  return {
    materialization: buildMaterialization(raw, mediaType, [], rulesApplied, warnings, "rejected"),
    rulesApplied, problems: warnings,
  };
}

export function normalizeEmail(input: EmailNormalizeInput): EmailNormalizeResult {
  const title = input.title.trim() || "(no subject)";
  const source = {
    kind: "mime", profile: "newsletter", sourceId: input.sourceId || input.baseUrl, extent: "full",
    coverage: "full", raw: input.html || input.text || "",
  } as const;
  const problems: NormalizationProblem[] = [];

  if (input.html && input.html.trim().length > 0) {
    const pre = preprocessEmailHtml(input.html, input.baseUrl, input.learnedRecipes, title, input.text);
    const effectiveTitle = pre.title ?? title;
    const effectiveBase = safeHttpBase(pre.webUrl) ?? safeHttpBase(input.baseUrl);
    if (pre.cleanedHtml.length > 0) {
      try {
        const built = createRepresentations({
          ...(effectiveBase ? { baseUri: effectiveBase } : {}),
          ...source, lang: pre.lang, inlineParts: input.inlineParts, inlinePartIssues: input.inlinePartIssues,
          content: pre.cleanedHtml,
          maxDepth: input.budget.maxDepth,
          maxNodes: input.budget.maxNodes,
          maxOutputBytes: input.budget.maxOutputBytes,
          mediaType: "text/html",
          outputBudgetErrorCode: "EMAIL_OUTPUT_BUDGET_EXCEEDED",
          producerKey: "email",
          title: effectiveTitle,
        });
        const sel = built.representations.find((r) => r.schema === "selection.text.v1")?.content.trim() ?? "";
        if (sel.length > 0 || built.document.body.length > 0) {
          const mergedRules = [...pre.rulesApplied, ...built.rulesApplied.filter((r) => !pre.rulesApplied.includes(r))];
          return {
            materialization: buildMaterialization(input.html, "text/html", built.representations, mergedRules, built.problems),
            ...(pre.title ? { title: pre.title } : {}),
            ...(pre.webUrl ? { webUrl: pre.webUrl } : {}),
            ...(pre.lang ? { lang: pre.lang } : {}),
            rulesApplied: mergedRules,
            problems: built.problems,
          };
        }
      } catch {
        problems.push({ code: "EMAIL_TEXT_FALLBACK", recoverBy: "none", scope: "representation", severity: "warning" });
      }
    }

    const fallbackText = (input.text?.trim() || pre.plainFallback).trim();
    if (!fallbackText) return {
      ...unavailableEmail(input.html, "text/html", pre.rulesApplied, problems),
      ...(pre.title ? { title: pre.title } : {}),
      ...(pre.webUrl ? { webUrl: pre.webUrl } : {}),
      ...(pre.lang ? { lang: pre.lang } : {}),
    };
    if (!problems.length) problems.push({ code: "EMAIL_TEXT_FALLBACK", recoverBy: "none", scope: "representation", severity: "warning" });
    const textBuilt = createRepresentations({
      ...(effectiveBase ? { baseUri: effectiveBase } : {}),
      ...source, lang: pre.lang, extent: "partial", coverage: "partial",
      content: fallbackText,
      maxDepth: input.budget.maxDepth,
      maxNodes: input.budget.maxNodes,
      maxOutputBytes: input.budget.maxOutputBytes,
      mediaType: "text/plain",
      outputBudgetErrorCode: "EMAIL_OUTPUT_BUDGET_EXCEEDED",
      producerKey: "email",
      title: effectiveTitle,
    });
    return {
      materialization: buildMaterialization(
        input.html,
        "text/plain",
        textBuilt.representations,
        [...pre.rulesApplied, ...textBuilt.rulesApplied],
        problems,
        "degraded_plaintext",
      ),
      ...(pre.title ? { title: pre.title } : {}),
      ...(pre.webUrl ? { webUrl: pre.webUrl } : {}),
      ...(pre.lang ? { lang: pre.lang } : {}),
      rulesApplied: [...pre.rulesApplied, ...textBuilt.rulesApplied],
      problems,
    };
  }

  const plain = (input.text ?? "").trim();
  if (!plain) return unavailableEmail(input.text ?? "", "text/plain", [], problems);
  const baseUri = safeHttpBase(input.baseUrl);
  const built = createRepresentations({
    ...(baseUri ? { baseUri } : {}),
    ...source, content: plain,
    maxDepth: input.budget.maxDepth,
    maxNodes: input.budget.maxNodes,
    maxOutputBytes: input.budget.maxOutputBytes,
    mediaType: "text/plain",
    outputBudgetErrorCode: "EMAIL_OUTPUT_BUDGET_EXCEEDED",
    producerKey: "email",
    title,
  });
  return {
    materialization: buildMaterialization(plain, "text/plain", built.representations, built.rulesApplied, built.problems),
    rulesApplied: built.rulesApplied,
    problems: built.problems,
  };
}
