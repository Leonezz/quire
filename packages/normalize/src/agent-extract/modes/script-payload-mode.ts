import { createMarkdownRepresentations, createRepresentations } from "../../representations";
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
import type { AgentExtractionApplyOutcome, ScriptPayloadSpec } from "../types";

function resolveJsonPath(root: unknown, path: string): unknown {
  const tokens = path
    .replace(/\[(\d+)\]/gu, ".$1")
    .split(".")
    .map((s) => s.trim())
    .filter(Boolean);
  let cur: unknown = root;
  for (const token of tokens) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number.parseInt(token, 10);
      if (!Number.isFinite(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[token];
    }
  }
  return cur;
}

export function executeScriptPayloadMode(
  ctx: ParsedAgentCaptureContext,
  spec: ScriptPayloadSpec,
): AgentExtractionApplyOutcome {
  const scripts = Array.from(ctx.document.querySelectorAll("script"));
  const targetScript = scripts[spec.scriptIndex];
  if (!targetScript) {
    return failAgentExtraction(
      `scriptIndex ${spec.scriptIndex} does not exist (page has ${scripts.length} <script> elements).`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse((targetScript.textContent ?? "").trim());
  } catch (err) {
    return failAgentExtraction(
      `<script>[${spec.scriptIndex}] is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const val = resolveJsonPath(parsedJson, spec.jsonPath);
  if (typeof val !== "string" || val.trim().length < 40) {
    return failAgentExtraction(`jsonPath "${spec.jsonPath}" did not resolve to a non-trivial string.`);
  }

  const title =
    spec.metadata?.title?.trim() ||
    fallbackTitleOf(ctx.document, ctx.sourceUrl, {
      rawHtml: ctx.rawHtml,
      ...(ctx.fallbackTitle ? { fallbackTitle: ctx.fallbackTitle } : {}),
    });
  const byline = spec.metadata?.byline?.trim() || fallbackBylineOf(ctx.document);
  const publishedAt =
    normalizedIsoDate(spec.metadata?.publishedAt) ?? fallbackPublishedOf(ctx.document);
  const format =
    spec.format ??
    (/<(?:p|div|h[1-6]|ul|ol|pre|article|section)\b/iu.test(val) ? "html" : "markdown");

  const repResult =
    format === "html"
      ? createRepresentations({
          baseUri: ctx.safeBaseUrl,
          ...(ctx.sourceId ? { sourceId: ctx.sourceId } : {}),
          content: `<article>${val}</article>`,
          maxDepth: ctx.budget.maxDepth,
          maxNodes: ctx.budget.maxNodes,
          maxOutputBytes: ctx.budget.maxOutputBytes,
          mediaType: "text/html",
          outputBudgetErrorCode: "SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED",
          producerKey: "generic",
          title,
        })
      : {
          ...createMarkdownRepresentations({
            baseUri: ctx.safeBaseUrl,
            ...(ctx.sourceId ? { sourceId: ctx.sourceId } : {}),
            content: val,
            maxDepth: ctx.budget.maxDepth,
            maxNodes: ctx.budget.maxNodes,
            maxOutputBytes: ctx.budget.maxOutputBytes,
            outputBudgetErrorCode: "SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED",
          }),
          problems: [],
        };

  const report = summarizeContent(repResult.representations, {
    origin: "agent_payload",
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
    origin: "agent_payload",
    reusableForDomain: false,
    title,
    ...(byline ? { byline } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(ctx.rawLang ? { lang: ctx.rawLang } : {}),
    ...(ctx.rawDir ? { dir: ctx.rawDir } : {}),
    materialization: buildMaterialization({
      bytes: ctx.bytes,
      representations: repResult.representations,
      rulesApplied: ["article.agent.script-payload@1", ...repResult.rulesApplied],
      sourcePath: "article.extractor.agent-payload",
    }),
    problems: repResult.problems,
    report,
  };
}
