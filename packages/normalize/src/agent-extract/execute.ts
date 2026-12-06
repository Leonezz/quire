import { parseHTML } from "linkedom";

import { squeeze } from "../platforms/recipe-compiler";
import { decodeCaptureBytesToHtml } from "./inspect";
import { executeBlocksMode } from "./modes/blocks-mode";
import { executeMarkdownMode } from "./modes/markdown-mode";
import { executeRecipeMode } from "./modes/recipe-mode";
import { executeScriptPayloadMode } from "./modes/script-payload-mode";
import type { ParsedAgentCaptureContext } from "./report";
import type {
  AgentExtractionApplyInput,
  AgentExtractionApplyOutcome,
  AgentExtractionTestReport,
} from "./types";

export {
  compileSerializableRecipe,
  isSpecificDomainRecipe,
  validateSerializableRecipeSelectors,
} from "./recipe";

function resolveSafeBaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {
    // non-http URL like quire-mail://
  }
  return "https://capture.local/";
}

export function applyAgentExtractionSpec(
  input: AgentExtractionApplyInput,
): AgentExtractionApplyOutcome {
  const safeBaseUrl = resolveSafeBaseUrl(input.url);
  const rawHtml = decodeCaptureBytesToHtml(input.bytes);
  const { document } = parseHTML(rawHtml);
  const rawPreCount = document.querySelectorAll("pre").length;
  const rawLang = squeeze(document.documentElement?.getAttribute("lang")).slice(0, 64) || undefined;
  const rawDirAttr = squeeze(document.documentElement?.getAttribute("dir")).toLowerCase();
  const rawDir = rawDirAttr === "ltr" || rawDirAttr === "rtl" ? rawDirAttr : undefined;

  const ctx: ParsedAgentCaptureContext = {
    bytes: input.bytes,
    rawHtml,
    document,
    safeBaseUrl,
    rawPreCount,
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

export function testAgentExtractionSpec(
  input: AgentExtractionApplyInput,
): AgentExtractionTestReport {
  return applyAgentExtractionSpec(input).report;
}
