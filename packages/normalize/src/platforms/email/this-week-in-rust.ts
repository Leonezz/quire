import {
  isTwirUrl,
  linksToTwir,
  transformTwirIssueBody,
  twirIssueUrlIn,
} from "../producers/this-week-in-rust";
import type { EmailPlatformAdapter } from "../types";

/**
 * This Week in Rust issues as mailed (a custom template sent through Mailchimp): the authored issue
 * is the single `td.rust-container`; the "Email isn't displaying correctly?" bar, the masthead and the
 * social/unsubscribe footer sit outside it.
 */
export const thisWeekInRustEmailAdapter: EmailPlatformAdapter = {
  key: "this-week-in-rust",
  match({ body, baseUrl, rawHtml }) {
    const container = body.querySelector("td.rust-container, .rust-container");
    if (!container) return false;
    return isTwirUrl(baseUrl) || /\bthis-week-in-rust\.org\b/iu.test(rawHtml) || linksToTwir(body);
  },
  transform({ body }) {
    const webUrl = twirIssueUrlIn(body);
    const container = body.querySelector("td.rust-container, .rust-container");
    if (container) {
      transformTwirIssueBody(container);
      body.innerHTML = container.innerHTML;
    }
    return {
      key: "this-week-in-rust",
      rulesApplied: ["email.platform.this-week-in-rust@1"],
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
