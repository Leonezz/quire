import type { EmailPlatformAdapter, EmailPlatformContext, EmailPlatformResult } from "../types";
import { beehiivEmailAdapter } from "./beehiiv";
import { buttondownEmailAdapter } from "./buttondown";
import { cooperpressEmailAdapter } from "./cooperpress";
import { stripOutlookClassPrefixes } from "./outlook";
import { substackEmailAdapter } from "./substack";

export const EMAIL_PLATFORM_ADAPTERS: readonly EmailPlatformAdapter[] = [
  cooperpressEmailAdapter,
  substackEmailAdapter,
  beehiivEmailAdapter,
  buttondownEmailAdapter,
];

export function applyEmailPlatformAdapter(
  ctx: EmailPlatformContext,
): EmailPlatformResult | undefined {
  const unprefixed = stripOutlookClassPrefixes(ctx.body);
  for (const adapter of EMAIL_PLATFORM_ADAPTERS) {
    if (adapter.match(ctx)) {
      const result = adapter.transform(ctx);
      if (unprefixed) {
        result.rulesApplied.unshift("email.platform.unprefix-outlook@1");
      }
      return result;
    }
  }
  return undefined;
}
