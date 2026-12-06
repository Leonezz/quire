import { parseHTML } from "linkedom";

import { compileSerializableRecipe } from "./agent-extract/recipe";
import type { SerializableExtractionRecipe } from "./agent-extract/types";
import type { ContentMaterialization, ContentRepresentation, NormalizationProblem } from "./model";
import { applyEmailPlatformAdapter } from "./platforms/registry";
import { createRepresentations, sha256Identity } from "./representations";

export interface EmailNormalizeBudget {
  maxDepth: number;
  maxNodes: number;
  maxOutputBytes: number;
}

export interface EmailNormalizeInput {
  html?: string;
  text?: string;
  title: string;
  baseUrl?: string;
  budget: EmailNormalizeBudget;
  learnedRecipes?: readonly SerializableExtractionRecipe[];
}

export interface EmailNormalizeResult {
  materialization: ContentMaterialization;
  webUrl?: string;
  lang?: string;
  rulesApplied: string[];
  problems: NormalizationProblem[];
}

const ZERO_WIDTH_RE = /[\u200B\u200C\u200D\uFEFF\u034F\u2060]+/gu;
const HTML_COMMENTS_RE = /<!--[\s\S]*?-->/g;

const WEB_VERSION_LABEL_RE =
  /^(?:view\s+(?:this\s+(?:email|post)\s+)?(?:it\s+)?(?:in|on)\s+(?:your\s+|a\s+)?(?:web\s+)?browser|read\s+(?:it\s+|this\s+)?on\s+(?:the\s+)?web|view\s+online|read\s+(?:it\s+)?online|view\s+on\s+(?:the\s+)?web|web\s+version|open\s+in\s+browser|在浏览器中?(?:查看|打开|阅读)|网页版|在线阅读)$/iu;

const HIDDEN_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|opacity\s*:\s*0(?:\s|;|$|!)|(?:max-)?height\s*:\s*0(?:px)?(?:\s|;|$|!)|(?:font-size|line-height)\s*:\s*0(?:px)?(?:\s|;|$|!))/iu;

const TINY_FONT_STYLE_RE = /(?:^|;)\s*font-size\s*:\s*[01](?:\.0+)?px(?:\s|;|$|!)/iu;

const TRACKING_SRC_RE =
  /(?:\/open\/\d+\/|\/track\/open\b|list-manage\.com\/track\/|\/wf\/open\b|[?&](?:upn|trk)=|\/pixel(?:\.gif|\.png)?(?:\?|$)|\/beacon(?:\.gif|\.png)?(?:\?|$))/iu;

const UNSUBSCRIBE_TEXT_RE =
  /\b(?:unsubscribe|stop\s+getting\s+this\s+(?:newsletter|email)|change\s+your\s+email\s+address|manage\s+(?:your\s+)?(?:preferences|subscription)|update\s+(?:your\s+)?preferences|email\s+preferences|opt[\s-]out|why\s+did\s+i\s+get\s+this)\b|退订|取消订阅|管理订阅/iu;

const COPYRIGHT_FOOTER_RE = /^(?:©|copyright\b|sent\s+to\b|you\s+are\s+receiving\s+this\b|mailing\s+address\b)/iu;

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

function isDataTable(table: Element): boolean {
  const role = (table.getAttribute("role") ?? "").toLowerCase();
  if (role === "presentation" || role === "none") return false;
  if (table.querySelector("table")) return false;
  const rows = [...table.querySelectorAll("tr")];
  if (rows.length < 2) return false;
  if (table.querySelector("th, thead")) return true;
  let maxCols = 0;
  for (const row of rows) {
    const cells = [...row.children].filter((c) => c.tagName === "TD" || c.tagName === "TH");
    if (cells.length < 2) return false;
    maxCols = Math.max(maxCols, cells.length);
    for (const cell of cells) {
      if (cell.querySelector("p, div, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, hr")) return false;
    }
  }
  return maxCols >= 2;
}

function replaceWithTag(doc: Document, el: Element, tagName: string): Element {
  const replacement = doc.createElement(tagName);
  while (el.firstChild) replacement.appendChild(el.firstChild);
  el.replaceWith(replacement);
  return replacement;
}

function unwrapChildren(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  el.remove();
}

function unwrapLayoutTable(doc: Document, table: Element): void {
  for (const cell of [...table.querySelectorAll("td, th")]) {
    if (cell.closest("table") === table) replaceWithTag(doc, cell, "div");
  }
  for (const row of [...table.querySelectorAll("tr, thead, tbody, tfoot, colgroup, col")]) {
    if (row.tagName === "COLGROUP" || row.tagName === "COL") {
      row.remove();
    } else {
      unwrapChildren(row);
    }
  }
  replaceWithTag(doc, table, "div");
}

export function preprocessEmailHtml(
  rawHtml: string,
  baseUrl?: string,
  learnedRecipes?: readonly SerializableExtractionRecipe[],
): {
  cleanedHtml: string;
  plainFallback: string;
  webUrl?: string;
  lang?: string;
  rulesApplied: string[];
} {
  const rulesApplied: string[] = [];
  const langMatch = /<html\b[^>]*?\blang\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/iu.exec(rawHtml);
  const rawLang = (langMatch?.[1] ?? langMatch?.[2] ?? langMatch?.[3] ?? "").trim();
  const lang = rawLang ? rawLang.slice(0, 32) : undefined;

  // Strip comments, <head>, <style>, <script>, and MSO <xml> blocks before linkedom
  // parses the markup (linkedom@0.18 mishandles empty <style></style> and XHTML/VML heads).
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

  // Hidden preheaders, email client signatures / forward headers (Outlook #Signature / #divRplyFwdMsg), and invisible blocks.
  let removedHidden = 0;
  for (const el of [...body.querySelectorAll("*")]) {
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

  // Extract "View in browser" / "Read on the Web" before pruning chrome.
  let webUrl: string | undefined;
  for (const a of [...body.querySelectorAll("a[href]")]) {
    const label = (a.textContent ?? "").replace(/\s+/gu, " ").trim();
    const href = (a.getAttribute("href") ?? "").trim();
    if (WEB_VERSION_LABEL_RE.test(label) && /^https:\/\//iu.test(href)) {
      if (!webUrl) webUrl = href;
      const parent = a.parentElement;
      a.remove();
      if (parent && (parent.textContent ?? "").replace(/[\s|·•—–-]+/gu, "") === "" && !parent.querySelector("img")) {
        parent.remove();
      }
      rulesApplied.push("email.extract-web-version@1");
    }
  }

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

  // Apply dedicated ESP / newsletter platform adapter before generic layout-table unwrapping.
  const platformResult = applyEmailPlatformAdapter({
    body,
    document,
    rawHtml,
    ...(baseUrl ? { baseUrl } : {}),
  });
  if (platformResult) {
    rulesApplied.push(...platformResult.rulesApplied);
    if (!webUrl && platformResult.webUrl) {
      webUrl = platformResult.webUrl;
    }
  } else if (learnedRecipes?.length) {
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
  const tables = [...body.querySelectorAll("table")].reverse();
  let unwrappedTables = 0;
  for (const table of tables) {
    if (!isDataTable(table)) {
      unwrapLayoutTable(document, table);
      unwrappedTables += 1;
    }
  }
  if (unwrappedTables > 0) rulesApplied.push("email.unwrap-layout-tables@1");

  // Prune trailing unsubscribe / postal-address footer blocks.
  const blocks = [...body.querySelectorAll("p, div")].filter((el) => !el.querySelector("p, div, table, ul, ol, pre, blockquote"));
  let removedFooter = 0;
  let sawUnsubscribe = false;
  for (let i = blocks.length - 1; i >= 0 && i >= blocks.length - 8; i--) {
    const block = blocks[i]!;
    if (block.querySelector("img")) break;
    const text = (block.textContent ?? "").replace(/\s+/gu, " ").trim();
    if (!text) {
      block.remove();
      continue;
    }
    if (text.length <= 420 && UNSUBSCRIBE_TEXT_RE.test(text)) {
      block.remove();
      sawUnsubscribe = true;
      removedFooter += 1;
      continue;
    }
    if ((sawUnsubscribe || i >= blocks.length - 3) && text.length <= 240 && COPYRIGHT_FOOTER_RE.test(text)) {
      block.remove();
      removedFooter += 1;
      continue;
    }
    if (sawUnsubscribe) break;
  }
  if (removedFooter > 0) rulesApplied.push("email.strip-footer@1");

  const plainFallback = (body.textContent ?? "").replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").replace(/[ \t]{2,}/gu, " ").trim();
  const cleanedHtml = body.innerHTML.trim();
  return {
    cleanedHtml,
    plainFallback,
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
  return {
    identity: representations[0]?.contentIdentity ?? sourceIdentity,
    provenance: {
      captureIdentity: sourceIdentity,
      producer: { evidence: [], key: "email", version: "1" },
      rulesApplied,
      selectedCandidate: { mediaType, role: "full", sourcePath: "mime" },
    },
    quality: {
      completeness: "declared_full",
      conformance: "conformant",
      identityConfidence: "strong",
      safety,
      warnings,
    },
    representations,
    sourceIdentity,
  };
}

export function normalizeEmail(input: EmailNormalizeInput): EmailNormalizeResult {
  const title = input.title.trim() || "(no subject)";
  const problems: NormalizationProblem[] = [];

  if (input.html && input.html.trim().length > 0) {
    const pre = preprocessEmailHtml(input.html, input.baseUrl, input.learnedRecipes);
    const effectiveBase = safeHttpBase(pre.webUrl) ?? safeHttpBase(input.baseUrl);
    if (pre.cleanedHtml.length > 0) {
      try {
        const built = createRepresentations({
          ...(effectiveBase ? { baseUri: effectiveBase } : {}),
          content: pre.cleanedHtml,
          maxDepth: input.budget.maxDepth,
          maxNodes: input.budget.maxNodes,
          maxOutputBytes: input.budget.maxOutputBytes,
          mediaType: "text/html",
          outputBudgetErrorCode: "EMAIL_OUTPUT_BUDGET_EXCEEDED",
          producerKey: "email",
          title,
        });
        const sel = built.representations.find((r) => r.schema === "selection.text.v1")?.content.trim() ?? "";
        if (sel.length > 0 || built.representations.some((r) => r.schema === "reader.document.v2")) {
          const mergedRules = [...pre.rulesApplied, ...built.rulesApplied.filter((r) => !pre.rulesApplied.includes(r))];
          return {
            materialization: buildMaterialization(input.html, "text/html", built.representations, mergedRules, built.problems),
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
    const textBuilt = createRepresentations({
      ...(effectiveBase ? { baseUri: effectiveBase } : {}),
      content: fallbackText,
      maxDepth: input.budget.maxDepth,
      maxNodes: input.budget.maxNodes,
      maxOutputBytes: input.budget.maxOutputBytes,
      mediaType: "text/plain",
      outputBudgetErrorCode: "EMAIL_OUTPUT_BUDGET_EXCEEDED",
      producerKey: "email",
      title,
    });
    return {
      materialization: buildMaterialization(
        input.html,
        "text/plain",
        textBuilt.representations,
        [...pre.rulesApplied, ...textBuilt.rulesApplied],
        problems,
        problems.length > 0 ? "degraded_plaintext" : "safe",
      ),
      ...(pre.webUrl ? { webUrl: pre.webUrl } : {}),
      ...(pre.lang ? { lang: pre.lang } : {}),
      rulesApplied: [...pre.rulesApplied, ...textBuilt.rulesApplied],
      problems,
    };
  }

  const plain = (input.text ?? "").trim();
  const baseUri = safeHttpBase(input.baseUrl);
  if (!plain) {
    const emptyMd = `# ${title}`;
    const reps: ContentRepresentation[] = [
      { content: "", contentIdentity: sha256Identity(""), purpose: "selection", schema: "selection.text.v1" },
      { content: emptyMd, contentIdentity: sha256Identity(emptyMd), purpose: "agent", schema: "agent.gfm.v1" },
    ];
    return { materialization: buildMaterialization("", "text/plain", reps, [], []), rulesApplied: [], problems: [] };
  }
  const built = createRepresentations({
    ...(baseUri ? { baseUri } : {}),
    content: plain,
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
