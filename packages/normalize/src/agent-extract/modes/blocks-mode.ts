import { parseHTML } from "linkedom";

import { preextractArticleDocument } from "../../article-preextract";
import { unwrapLayoutTables } from "../../layout-tables";
import { squeeze } from "../../platforms/recipe-compiler";
import { createRepresentations } from "../../representations";
import { enumerateCandidateBlocks } from "../inspect";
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
import type { AgentExtractionApplyOutcome, BlockSelectionSpec } from "../types";

function parseBlockIndexToken(token: string): number | undefined {
  const m = /^B?(\d+)$/iu.exec(token.trim());
  if (!m) return undefined;
  return Number.parseInt(m[1]!, 10);
}

function resolveBlockIndices(
  spec: BlockSelectionSpec,
  total: number,
): { ok: true; indices: number[] } | { ok: false; error: string } {
  if (!Array.isArray(spec.keepRanges) || spec.keepRanges.length === 0) {
    return {
      ok: false,
      error: 'Block selection requires non-empty keepRanges (e.g. ["B4..B38"]).',
    };
  }
  const dropSet = new Set<number>();
  for (const raw of spec.dropBlocks ?? []) {
    const idx = parseBlockIndexToken(raw);
    if (idx === undefined) return { ok: false, error: `Invalid block id in dropBlocks: "${raw}".` };
    dropSet.add(idx);
  }

  const selected = new Set<number>();
  for (const rangeStr of spec.keepRanges) {
    const parts = rangeStr.trim().split(/\s*\.\.\s*|\s*-\s*/u);
    if (parts.length === 1) {
      const idx = parseBlockIndexToken(parts[0]!);
      if (idx === undefined || idx < 0 || idx >= total) {
        return {
          ok: false,
          error: `Block "${rangeStr}" is out of range (valid: B0..B${Math.max(0, total - 1)}).`,
        };
      }
      if (!dropSet.has(idx)) selected.add(idx);
    } else if (parts.length === 2) {
      const start = parseBlockIndexToken(parts[0]!);
      const end = parseBlockIndexToken(parts[1]!);
      if (start === undefined || end === undefined || start > end || start < 0 || end >= total) {
        return {
          ok: false,
          error: `Block range "${rangeStr}" is invalid or out of range (valid: B0..B${Math.max(0, total - 1)}).`,
        };
      }
      for (let i = start; i <= end; i += 1) {
        if (!dropSet.has(i)) selected.add(i);
      }
    } else {
      return { ok: false, error: `Malformed block range "${rangeStr}". Use "B4..B20" or "B7".` };
    }
  }
  const ordered = [...selected].sort((a, b) => a - b);
  if (ordered.length === 0) {
    return { ok: false, error: "Selected block set is empty after applying dropBlocks." };
  }
  return { ok: true, indices: ordered };
}

export function executeBlocksMode(
  ctx: ParsedAgentCaptureContext,
  spec: BlockSelectionSpec,
): AgentExtractionApplyOutcome {
  const blocks = enumerateCandidateBlocks(ctx.document);
  const resolved = resolveBlockIndices(spec, blocks.length);
  if (!resolved.ok) return failAgentExtraction(resolved.error);

  const { document: outDoc } = parseHTML(
    "<!doctype html><html><body><article></article></body></html>",
  );
  const articleEl = outDoc.querySelector("article")!;

  if (spec.leadImageBlock) {
    const idx = parseBlockIndexToken(spec.leadImageBlock);
    if (idx !== undefined && blocks[idx]) {
      articleEl.appendChild(blocks[idx]!.cloneNode(true));
    }
  }
  if (spec.leadSubtitleBlock) {
    const idx = parseBlockIndexToken(spec.leadSubtitleBlock);
    if (idx !== undefined && blocks[idx]) {
      const p = outDoc.createElement("p");
      const em = outDoc.createElement("em");
      em.textContent = squeeze(blocks[idx]!.textContent);
      p.appendChild(em);
      articleEl.appendChild(p);
    }
  }

  const chosenNodes = resolved.indices.map((i) => blocks[i]!);
  for (const node of chosenNodes) {
    if (chosenNodes.some((other) => other !== node && other.contains(node))) continue;
    articleEl.appendChild(node.cloneNode(true));
  }

  const preRules = preextractArticleDocument(outDoc, ctx.safeBaseUrl);
  if (
    unwrapLayoutTables(outDoc, articleEl, ctx.isEmailCapture ? "email" : "web-safe") > 0
  ) {
    preRules.push(
      ctx.isEmailCapture
        ? "email.unwrap-layout-tables@1"
        : "article.preextract.layout-tables@1",
    );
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

  const repResult = createRepresentations({
    baseUri: ctx.safeBaseUrl,
    ...(ctx.sourceId ? { sourceId: ctx.sourceId } : {}),
    content: articleEl.outerHTML,
    maxDepth: ctx.budget.maxDepth,
    maxNodes: ctx.budget.maxNodes,
    maxOutputBytes: ctx.budget.maxOutputBytes,
    mediaType: "text/html",
    outputBudgetErrorCode: "SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED",
    producerKey: "generic",
    title,
  });

  const report = summarizeContent(repResult.representations, {
    origin: "agent_blocks",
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
  if (report.words < 15 && (report.counts?.images ?? 0) === 0) {
    return failAgentExtraction(
      `Selected blocks contain almost no readable content (${report.words} words).`,
    );
  }

  return {
    ok: true,
    origin: "agent_blocks",
    reusableForDomain: false,
    title,
    ...(byline ? { byline } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(ctx.rawLang ? { lang: ctx.rawLang } : {}),
    ...(ctx.rawDir ? { dir: ctx.rawDir } : {}),
    materialization: buildMaterialization({
      bytes: ctx.bytes,
      representations: repResult.representations,
      rulesApplied: ["article.agent.blocks@1", ...preRules, ...repResult.rulesApplied],
      sourcePath: "article.extractor.agent-blocks",
    }),
    problems: repResult.problems,
    report,
  };
}
