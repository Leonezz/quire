import { isDataTable } from "../layout-tables";
import { squeeze } from "../platforms/recipe-compiler";
import {
  decodeCaptureBytesToHtml,
  prepareCapturedHtmlDocument,
} from "./inspect";
import { executeBlocksMode } from "./modes/blocks-mode";
import { executeMarkdownMode } from "./modes/markdown-mode";
import { executeRecipeMode } from "./modes/recipe-mode";
import { executeScriptPayloadMode } from "./modes/script-payload-mode";
import { declaredHeadTitleOf, type ParsedAgentCaptureContext } from "./report";
import type {
  AgentExtractionApplyInput,
  AgentExtractionApplyOutcome,
  AgentExtractionTestReport,
  AgentSiblingSampleReport,
} from "./types";

export {
  compileSerializableRecipe,
  isSpecificDomainRecipe,
  validateSerializableRecipeSelectors,
} from "./recipe";

const MAX_SIBLING_SAMPLES = 4;

function resolveSafeBaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {
    // non-http URL like quire-mail://
  }
  return "https://capture.local/";
}

function applySingleCapture(
  input: Omit<AgentExtractionApplyInput, "siblings">,
): AgentExtractionApplyOutcome {
  const safeBaseUrl = resolveSafeBaseUrl(input.url);
  const rawHtml = decodeCaptureBytesToHtml(input.bytes);
  const { document, isEmailCapture } = prepareCapturedHtmlDocument(
    rawHtml,
    input.url,
  );
  const rawPreCount = document.querySelectorAll("pre").length;
  const rawDataTableCount = Array.from(document.querySelectorAll("table")).filter((t) =>
    isDataTable(t, "email"),
  ).length;
  const headTitle = declaredHeadTitleOf(document, rawHtml);
  const rawLang = squeeze(document.documentElement?.getAttribute("lang")).slice(0, 64) || undefined;
  const rawDirAttr = squeeze(document.documentElement?.getAttribute("dir")).toLowerCase();
  const rawDir = rawDirAttr === "ltr" || rawDirAttr === "rtl" ? rawDirAttr : undefined;

  const ctx: ParsedAgentCaptureContext = {
    bytes: input.bytes,
    rawHtml,
    document,
    isEmailCapture,
    sourceUrl: input.url,
    ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    safeBaseUrl,
    ...(input.fallbackTitle ? { fallbackTitle: input.fallbackTitle } : {}),
    ...(headTitle ? { headTitle } : {}),
    rawPreCount,
    rawDataTableCount,
    ...(rawLang ? { rawLang } : {}),
    ...(rawDir ? { rawDir } : {}),
    budget: input.budget,
  };

  switch (input.spec.mode) {
    case "recipe":
      return executeRecipeMode(ctx, input.spec);
    case "blocks":
      return executeBlocksMode(ctx, input.spec);
    case "script_payload":
      return executeScriptPayloadMode(ctx, input.spec);
    case "markdown":
      return executeMarkdownMode(ctx, input.spec);
  }
}

function boundaryCandidatesOf(report: AgentExtractionTestReport): Set<string> {
  const out = new Set<string>();
  for (const block of [...report.firstBlocks.slice(0, 2), ...report.lastBlocks.slice(-2)]) {
    const norm = squeeze(block);
    if (norm.length >= 10) out.add(norm);
  }
  for (const m of report.mediaOutline) {
    if (m.url && (m.position === "before_first_heading" || m.position === "after_last_heading")) {
      out.add(`[media:${m.position}] ${m.url}`);
    }
  }
  return out;
}

export function applyAgentExtractionSpec(
  input: AgentExtractionApplyInput,
): AgentExtractionApplyOutcome {
  const primary = applySingleCapture(input);
  if (
    !primary.ok ||
    input.spec.mode !== "recipe" ||
    !input.siblings ||
    input.siblings.length === 0
  ) {
    return primary;
  }

  const siblingReports: AgentSiblingSampleReport[] = [];
  const successfulReports: AgentExtractionTestReport[] = [primary.report];

  for (const sib of input.siblings.slice(0, MAX_SIBLING_SAMPLES)) {
    const sibOutcome = applySingleCapture({
      bytes: sib.bytes,
      sourceId: sib.id,
      url: sib.url,
      ...(sib.title ? { fallbackTitle: sib.title } : {}),
      ...(sib.mediaType ? { mediaType: sib.mediaType } : {}),
      spec: input.spec,
      budget: input.budget,
    });
    if (sibOutcome.ok) {
      successfulReports.push(sibOutcome.report);
      siblingReports.push({
        id: sib.id,
        url: sib.url,
        ok: true,
        title: sibOutcome.title,
        words: sibOutcome.report.words,
        firstBlocks: sibOutcome.report.firstBlocks,
        lastBlocks: sibOutcome.report.lastBlocks,
      });
    } else {
      siblingReports.push({
        id: sib.id,
        url: sib.url,
        ok: false,
        error: sibOutcome.error,
        words: 0,
        firstBlocks: [],
        lastBlocks: [],
      });
    }
  }

  primary.report.siblingReports = siblingReports;

  const failedSiblings = siblingReports.filter((s) => !s.ok);
  if (failedSiblings.length > 0) {
    const msg = `Recipe failed on ${failedSiblings.length}/${siblingReports.length} sibling article(s) from the same domain (${failedSiblings.map((f) => `${f.id}: ${f.error ?? "failed"}`).join("; ")}). Generalize rootSelectors so the domain rule holds across articles.`;
    primary.report.diagnostics.push({
      code: "SIBLING_SAMPLE_FAILED",
      severity: "warning",
      message: msg,
    });
    primary.report.notes.push(msg);
  }

  if (successfulReports.length >= 2) {
    const freq = new Map<string, number>();
    for (const rep of successfulReports) {
      for (const item of boundaryCandidatesOf(rep)) {
        freq.set(item, (freq.get(item) ?? 0) + 1);
      }
    }
    const repeated = [...freq.entries()]
      .filter(([, count]) => count >= 2)
      .map(([item]) => item)
      .slice(0, 6);

    if (repeated.length > 0) {
      primary.report.repeatedBoundaryBlocks = repeated;
      const msg = `Multi-article cross-validation found ${repeated.length} identical leading/trailing boundary block(s) or media repeating across articles (${repeated.join(" | ")}). Add their container selectors to removeSelectors to strip template boilerplate.`;
      primary.report.diagnostics.push({
        code: "REPEATED_TEMPLATE_BOUNDARY",
        severity: "warning",
        message: msg,
      });
      primary.report.notes.push(msg);
    }
  }

  return primary;
}

export function testAgentExtractionSpec(
  input: AgentExtractionApplyInput,
): AgentExtractionTestReport {
  return applyAgentExtractionSpec(input).report;
}
