import { squeeze } from "../../platforms/recipe-compiler";
import { createMarkdownRepresentations } from "../../representations";
import { countWordUnits } from "../inspect";
import {
  buildMaterialization,
  failAgentExtraction,
  fallbackBylineOf,
  fallbackPublishedOf,
  fallbackTitleOf,
  normalizedIsoDate,
  type ParsedAgentCaptureContext,
  summarizeContent,
} from "../report";
import type { AgentExtractionApplyOutcome, GuardedMarkdownSpec } from "../types";

function collectAllowedUrls(document: Document, rawHtml: string, baseUrl: string): Set<string> {
  const allowed = new Set<string>();
  const addRaw = (raw: string | null | undefined) => {
    const trimmed = squeeze(raw);
    if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("#")) return;
    allowed.add(trimmed);
    try {
      allowed.add(new URL(trimmed, baseUrl).toString());
    } catch {
      // ignore invalid URLs
    }
  };
  addRaw(baseUrl);
  for (const el of Array.from(document.querySelectorAll("[href], [src], [data-src], [poster]"))) {
    addRaw(el.getAttribute("href"));
    addRaw(el.getAttribute("src"));
    addRaw(el.getAttribute("data-src"));
    addRaw(el.getAttribute("poster"));
  }
  for (const m of rawHtml.matchAll(/https?:\/\/[^\s"'<>\\)]+/gu)) {
    addRaw(m[0]);
  }
  return allowed;
}

function validateGuardedMarkdown(
  spec: GuardedMarkdownSpec,
  document: Document,
  rawHtml: string,
  baseUrl: string,
): string | undefined {
  const words = countWordUnits(spec.markdown);
  if (words < 20) {
    return `Markdown content is too short (${words} word units); provide the full extracted article without summarising.`;
  }
  const rawBodyWords = countWordUnits(document.body?.textContent ?? rawHtml);
  if (rawBodyWords > 0 && words > Math.max(rawBodyWords * 1.35, rawBodyWords + 120)) {
    return `Markdown length (${words} word units) exceeds raw page text (${rawBodyWords} word units); do not invent content.`;
  }

  const allowedUrls = collectAllowedUrls(document, rawHtml, baseUrl);
  for (const m of spec.markdown.matchAll(/!?\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gu)) {
    const target = m[1]!;
    let normalized = target;
    try {
      normalized = new URL(target, baseUrl).toString();
    } catch {
      // keep raw
    }
    if (!allowedUrls.has(target) && !allowedUrls.has(normalized)) {
      return `URL "${target}" does not appear anywhere in the captured page; never invent or rewrite URLs.`;
    }
  }
  return undefined;
}

export function executeMarkdownMode(
  ctx: ParsedAgentCaptureContext,
  spec: GuardedMarkdownSpec,
): AgentExtractionApplyOutcome {
  const guardError = validateGuardedMarkdown(spec, ctx.document, ctx.rawHtml, ctx.safeBaseUrl);
  if (guardError) return failAgentExtraction(guardError);

  const title =
    spec.metadata?.title?.trim() ||
    /^#\s+(.+)$/mu.exec(spec.markdown)?.[1]?.trim() ||
    fallbackTitleOf(ctx.document, ctx.sourceUrl, {
      rawHtml: ctx.rawHtml,
      ...(ctx.fallbackTitle ? { fallbackTitle: ctx.fallbackTitle } : {}),
    });
  const byline = spec.metadata?.byline?.trim() || fallbackBylineOf(ctx.document);
  const publishedAt =
    normalizedIsoDate(spec.metadata?.publishedAt) ?? fallbackPublishedOf(ctx.document);

  const repResult = createMarkdownRepresentations({
    baseUri: ctx.safeBaseUrl,
    ...(ctx.sourceId ? { sourceId: ctx.sourceId } : {}),
    content: spec.markdown,
    maxDepth: ctx.budget.maxDepth,
    maxNodes: ctx.budget.maxNodes,
    maxOutputBytes: ctx.budget.maxOutputBytes,
    outputBudgetErrorCode: "SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED",
  });

  const report = summarizeContent(repResult.representations, {
    origin: "agent_markdown",
    reusableForDomain: false,
    title,
    sourceUrl: ctx.sourceUrl,
    ...(ctx.headTitle ? { headTitle: ctx.headTitle } : {}),
    ...(byline ? { byline } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    rawPreCount: ctx.rawPreCount,
    rawDataTableCount: ctx.rawDataTableCount,
  });
  if (!report.ok) return failAgentExtraction(report.error ?? "Invalid content document.");

  return {
    ok: true,
    origin: "agent_markdown",
    reusableForDomain: false,
    title,
    ...(byline ? { byline } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(ctx.rawLang ? { lang: ctx.rawLang } : {}),
    ...(ctx.rawDir ? { dir: ctx.rawDir } : {}),
    materialization: buildMaterialization({
      bytes: ctx.bytes,
      representations: repResult.representations,
      rulesApplied: ["article.agent.guarded-markdown@1", ...repResult.rulesApplied],
      sourcePath: "article.extractor.agent-markdown",
    }),
    problems: [],
    report,
  };
}
