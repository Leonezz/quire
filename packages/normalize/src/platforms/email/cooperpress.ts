import {
  matchesCooperpressIssue,
  transformCooperpressIssueDom,
} from "../producers/cooperpress";
import type { EmailPlatformAdapter } from "../types";

/**
 * Cooperpress newsletters (React Status, JavaScript Weekly, Node Weekly, Postgres Weekly,
 * Golang Weekly, Ruby Weekly, Frontend Focus): delegates to the shared Cooperpress producer
 * contract used across both Email MIME and Web issue archive pages.
 */
export const cooperpressEmailAdapter: EmailPlatformAdapter = {
  key: "cooperpress",
  match({ body, baseUrl }) {
    return matchesCooperpressIssue(body, baseUrl);
  },
  transform({ body, document }) {
    const { webUrl } = transformCooperpressIssueDom(body, document);
    return {
      key: "cooperpress",
      rulesApplied: ["email.platform.cooperpress@1"],
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
