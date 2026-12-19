import type {
  EmailEspCleaner,
  EmailPlatformAdapter,
  EmailPlatformContext,
  EmailPlatformResult,
} from "../types";
import { beehiivEmailAdapter } from "./beehiiv";
import { buttondownEmailAdapter } from "./buttondown";
import { convertkitEspCleaner } from "./convertkit";
import { cooperpressEmailAdapter } from "./cooperpress";
import { mailchimpEspCleaner } from "./mailchimp";
import { stripOutlookClassPrefixes } from "./outlook";
import { substackEmailAdapter } from "./substack";
import { thisWeekInReactEmailAdapter } from "./this-week-in-react";
import { thisWeekInRustEmailAdapter } from "./this-week-in-rust";

/** Layer 1: delivery-service chrome (every matching cleaner runs). */
export const EMAIL_ESP_CLEANERS: readonly EmailEspCleaner[] = [
  mailchimpEspCleaner,
  convertkitEspCleaner,
];

/** Layer 2: template / producer contracts (the first match owns the body). */
export const EMAIL_PLATFORM_ADAPTERS: readonly EmailPlatformAdapter[] = [
  cooperpressEmailAdapter,
  thisWeekInRustEmailAdapter,
  thisWeekInReactEmailAdapter,
  substackEmailAdapter,
  beehiivEmailAdapter,
  buttondownEmailAdapter,
];

export interface EmailLayersResult {
  /** The template/producer contract that matched, if any (undefined: no deterministic contract). */
  platform?: EmailPlatformResult;
  rulesApplied: string[];
  webUrl?: string;
  title?: string;
}

/**
 * Runs the email extraction layers in order: Outlook prefix repair, ESP chrome cleanup, then the
 * template/producer contract. A producer's own web link wins over the ESP's archive link.
 */
export function applyEmailLayers(ctx: EmailPlatformContext): EmailLayersResult {
  const rulesApplied: string[] = [];
  if (stripOutlookClassPrefixes(ctx.body)) rulesApplied.push("email.platform.unprefix-outlook@1");

  let webUrl: string | undefined;
  // Identify the contract on the document as delivered, before any cleanup removes its signals.
  const contract = EMAIL_PLATFORM_ADAPTERS.find((adapter) => adapter.match(ctx));
  for (const cleaner of EMAIL_ESP_CLEANERS) {
    if (!cleaner.match(ctx)) continue;
    const cleaned = cleaner.clean(ctx);
    rulesApplied.push(...cleaned.rulesApplied);
    webUrl ??= cleaned.webUrl;
  }

  if (contract) {
    const platform = contract.transform(ctx);
    // The contract rule leads so provenance names the producer, not the ESP.
    rulesApplied.unshift(...platform.rulesApplied);
    const resolvedWebUrl = platform.webUrl ?? webUrl;
    return {
      platform,
      rulesApplied,
      ...(resolvedWebUrl ? { webUrl: resolvedWebUrl } : {}),
      ...(platform.title ? { title: platform.title } : {}),
    };
  }
  return { rulesApplied, ...(webUrl ? { webUrl } : {}) };
}

/** Back-compat single-result view used by callers that only need the contract. */
export function applyEmailPlatformAdapter(
  ctx: EmailPlatformContext,
): EmailPlatformResult | undefined {
  const layers = applyEmailLayers(ctx);
  return layers.platform
    ? { ...layers.platform, rulesApplied: layers.rulesApplied, ...(layers.webUrl ? { webUrl: layers.webUrl } : {}) }
    : undefined;
}
