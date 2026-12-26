import { parseHTML } from "linkedom";

import { withArticleHead } from "../../article-head";
import { pruneArticleChrome } from "../../article-prune";
import { unwrapLayoutTables } from "../../layout-tables";
import { createRepresentations } from "../../representations";
import {
  compileSerializableRecipe,
  isSpecificDomainRecipe,
  validateSerializableRecipeSelectors,
} from "../recipe";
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
import type { AgentExtractionApplyOutcome, SerializableExtractionRecipe } from "../types";

export function executeRecipeMode(
  ctx: ParsedAgentCaptureContext,
  spec: SerializableExtractionRecipe & { mode: "recipe" },
): AgentExtractionApplyOutcome {
  const selectorErr = validateSerializableRecipeSelectors(ctx.document, spec);
  if (selectorErr) return failAgentExtraction(selectorErr);

  const compiled = compileSerializableRecipe(spec, spec.key ?? "agent-recipe");
  const applied = compiled.apply({ document: ctx.document, source: new URL(ctx.safeBaseUrl) });
  if (!applied) {
    return failAgentExtraction(
      `None of rootSelectors (${spec.rootSelectors.join(", ")}) matched an element with sufficient content.`,
    );
  }

  const title =
    applied.title ??
    fallbackTitleOf(ctx.document, ctx.sourceUrl, {
      rawHtml: ctx.rawHtml,
      ...(ctx.fallbackTitle ? { fallbackTitle: ctx.fallbackTitle } : {}),
    });
  const byline = applied.byline ?? fallbackBylineOf(ctx.document);
  const publishedAt = normalizedIsoDate(applied.publishedAt) ?? fallbackPublishedOf(ctx.document);
  let extractedContent = applied.content;
  const extraRules: string[] = [];
  if (ctx.isEmailCapture && /<table\b/iu.test(extractedContent)) {
    const emailSandbox = parseHTML(`<!doctype html><html><body>${extractedContent}</body></html>`).document;
    if (unwrapLayoutTables(emailSandbox, emailSandbox.body, "email") > 0) {
      extractedContent = emailSandbox.body.innerHTML;
      extraRules.push("email.unwrap-layout-tables@1");
    }
  }
  const pruned = pruneArticleChrome(extractedContent, {
    title,
    siteNames: new Set(),
    ...(byline ? { byline } : {}),
    source: ctx.safeBaseUrl,
    skipTailPrune: spec.skipTailPrune ?? true,
  });
  const head = withArticleHead({
    content: pruned.content,
    document: ctx.document,
    source: ctx.safeBaseUrl,
    title,
  });
  const repResult = createRepresentations({
    baseUri: ctx.safeBaseUrl,
    ...(ctx.sourceId ? { sourceId: ctx.sourceId } : {}),
    content: head.content,
    maxDepth: ctx.budget.maxDepth,
    maxNodes: ctx.budget.maxNodes,
    maxOutputBytes: ctx.budget.maxOutputBytes,
    mediaType: "text/html",
    outputBudgetErrorCode: "SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED",
    producerKey: "generic",
    title,
  });

  const reusable = isSpecificDomainRecipe(spec);
  const report = summarizeContent(repResult.representations, {
    origin: "agent_recipe",
    reusableForDomain: reusable,
    title,
    sourceUrl: ctx.sourceUrl,
    ...(ctx.headTitle ? { headTitle: ctx.headTitle } : {}),
    ...(byline ? { byline } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    rawPreCount: ctx.rawPreCount,
    rawDataTableCount: ctx.rawDataTableCount,
  });
  if (!report.ok) return failAgentExtraction(report.error ?? "Invalid content document.");
  if (report.words < 20 && (report.counts?.images ?? 0) === 0) {
    return failAgentExtraction(
      `Extracted content is nearly empty (${report.words} words). Choose a broader rootSelector.`,
    );
  }

  const rules = [
    "article.agent.recipe@1",
    ...(applied.preextractionRules ?? []),
    ...extraRules,
    ...pruned.rulesApplied,
    ...head.rulesApplied,
    ...repResult.rulesApplied,
  ];
  const recipeToSave: SerializableExtractionRecipe = {
    ...(spec.key ? { key: spec.key } : {}),
    ...(spec.guardSelector ? { guardSelector: spec.guardSelector } : {}),
    rootSelectors: [...spec.rootSelectors],
    ...(spec.excludeRootSelector ? { excludeRootSelector: spec.excludeRootSelector } : {}),
    ...(spec.metadataSelectors ? { metadataSelectors: spec.metadataSelectors } : {}),
    ...(spec.leadSelectors ? { leadSelectors: spec.leadSelectors } : {}),
    ...(spec.removeSelectors ? { removeSelectors: spec.removeSelectors } : {}),
    ...(spec.transforms ? { transforms: spec.transforms } : {}),
    skipTailPrune: spec.skipTailPrune ?? true,
  };

  return {
    ok: true,
    origin: "agent_recipe",
    reusableForDomain: reusable,
    ...(reusable ? { recipeToSave } : {}),
    title,
    ...(byline ? { byline } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(ctx.rawLang ? { lang: ctx.rawLang } : {}),
    ...(ctx.rawDir ? { dir: ctx.rawDir } : {}),
    materialization: buildMaterialization({
      bytes: ctx.bytes,
      representations: repResult.representations,
      rulesApplied: rules,
      sourcePath: "article.extractor.agent-recipe",
    }),
    problems: repResult.problems,
    report,
  };
}
