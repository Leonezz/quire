import { squeeze } from "../recipe-compiler";
import type { EmailPlatformAdapter } from "../types";
import { hostMatches } from "./outlook";

/**
 * Beehiiv HTML emails (e.g. The Embedded Rustacean, TLDR-style Beehiiv publications):
 * strip top "Read Online | Sign Up" utility bars, social-icon strips, and "Powered by beehiiv" footers.
 */
export const beehiivEmailAdapter: EmailPlatformAdapter = {
  key: "beehiiv-email",
  match({ rawHtml, baseUrl }) {
    return hostMatches(baseUrl, "beehiiv.com") || /beehiiv\.com/iu.test(rawHtml);
  },
  transform({ body }) {
    const rulesApplied = ["email.platform.beehiiv@1"];
    let webUrl: string | undefined;

    for (const a of Array.from(body.querySelectorAll("a[href]"))) {
      const text = squeeze(a.textContent);
      const href = squeeze(a.getAttribute("href"));
      if (/^(?:read\s+online|view\s+online)$/iu.test(text) && /^https:\/\//iu.test(href)) {
        webUrl = href;
        const bar = a.closest("tr, p, div");
        if (bar && squeeze(bar.textContent).length <= 120) {
          bar.remove();
        } else {
          a.remove();
        }
      }
    }

    for (const el of Array.from(body.querySelectorAll(".copyright"))) {
      el.closest("tr")?.remove() ?? el.remove();
    }
    for (const el of Array.from(body.querySelectorAll("table, div, p, tr"))) {
      const text = squeeze(el.textContent);
      if (
        text.length > 0 &&
        text.length <= 260 &&
        /\bpowered\s+by\s+beehiiv\b|\bupdate\s+your\s+email\s+preferences\b/iu.test(text) &&
        !el.querySelector("h1, h2, h3, pre, blockquote")
      ) {
        el.remove();
      }
    }

    return {
      key: "beehiiv-email",
      rulesApplied,
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
