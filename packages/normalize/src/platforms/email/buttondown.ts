import { squeeze } from "../recipe-compiler";
import type { EmailPlatformAdapter } from "../types";
import { hostMatches } from "./outlook";

/**
 * Buttondown email newsletters: clean Markdown-rendered `.email-body` / Buttondown footer chrome.
 */
export const buttondownEmailAdapter: EmailPlatformAdapter = {
  key: "buttondown",
  match({ body, baseUrl, rawHtml }) {
    return (
      hostMatches(baseUrl, "buttondown.email") ||
      hostMatches(baseUrl, "buttondown.com") ||
      /buttondown\.(?:email|com)/iu.test(rawHtml) ||
      body.querySelector(".buttondown-footer, a[href*='buttondown.email'], a[href*='buttondown.com/refer']") !== null
    );
  },
  transform({ body }) {
    const rulesApplied = ["email.platform.buttondown@1"];
    let webUrl: string | undefined;

    for (const a of Array.from(body.querySelectorAll("a[href]"))) {
      const href = squeeze(a.getAttribute("href"));
      const text = squeeze(a.textContent);
      if (
        /^https:\/\/(?:buttondown\.(?:com|email)\/[^/]+\/archive\/|[^/]+\/archive\/)/iu.test(href) ||
        (/^https:\/\//iu.test(href) && /^(?:view|read)\s+(?:in\s+browser|online|on\s+the\s+web)$/iu.test(text))
      ) {
        webUrl = href;
        break;
      }
    }

    for (const el of Array.from(
      body.querySelectorAll(
        ".buttondown-footer, .unsubscribe, .powered-by-buttondown",
      ),
    )) {
      el.remove();
    }

    for (const a of Array.from(body.querySelectorAll("a[href*='buttondown.']"))) {
      const text = squeeze(a.textContent);
      if (/powered\s+by\s+buttondown|unsubscribe/iu.test(text)) {
        const block = a.closest("p, div, td");
        if (block && squeeze(block.textContent).length < 220) block.remove();
        else a.remove();
      }
    }

    return {
      key: "buttondown",
      rulesApplied,
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
