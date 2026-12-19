import {
  isThisWeekInReactUrl,
  normalizeThisWeekInReactTitle,
  thisWeekInReactIssueNumber,
  thisWeekInReactIssueUrl,
  transformThisWeekInReactDom,
} from "../producers/this-week-in-react";
import type { EmailPlatformAdapter } from "../types";

const ISSUE_IMAGE_PATH_RE = /thisweekinreact\.com\/emails\/issues\/(\d+)\//giu;

function fallbackIssueFromRawHtml(rawHtml: string): string | undefined {
  let best: number | undefined;
  for (const match of rawHtml.matchAll(ISSUE_IMAGE_PATH_RE)) {
    const num = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(num) && (best === undefined || num > best)) {
      best = num;
    }
  }
  return best !== undefined ? String(best) : undefined;
}

/**
 * This Week In React issues delivered via ConvertKit: body lives in `.message-content`,
 * sponsor sections and social/unsubscribe footers are stripped by the shared producer,
 * and titles normalize to `This Week In React #<issue>`.
 */
export const thisWeekInReactEmailAdapter: EmailPlatformAdapter = {
  key: "this-week-in-react",
  match({ body, baseUrl, rawHtml, title }) {
    const identifiesPublication =
      isThisWeekInReactUrl(baseUrl) ||
      /\bthisweekinreact\.com\b/iu.test(rawHtml) ||
      rawHtml.includes("dGhpc3dlZWtpbnJlYWN0LmNvbQ") ||
      normalizeThisWeekInReactTitle(title) !== undefined;
    if (!identifiesPublication) return false;
    return (
      body.querySelector(".message-content") !== null ||
      /thisweekinreact\.com\/emails\/issues\//iu.test(rawHtml) ||
      /thisweekinreact\.com\/social\//iu.test(rawHtml)
    );
  },
  transform({ body, title, rawHtml }) {
    const container = body.querySelector(".message-content") ?? body;
    const issueNumber =
      thisWeekInReactIssueNumber(title) ?? fallbackIssueFromRawHtml(rawHtml);
    transformThisWeekInReactDom(container);
    if (container !== body) {
      body.innerHTML = container.innerHTML;
    }
    const normalizedTitle = normalizeThisWeekInReactTitle(title);
    const webUrl =
      thisWeekInReactIssueUrl(issueNumber) ?? "https://thisweekinreact.com/newsletter";
    return {
      key: "this-week-in-react",
      rulesApplied: ["email.platform.this-week-in-react@1"],
      webUrl,
      ...(normalizedTitle ? { title: normalizedTitle } : {}),
    };
  },
};
