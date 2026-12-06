import { squeeze } from "../recipe-compiler";
import type { EmailPlatformAdapter } from "../types";
import { hostMatches } from "./outlook";

/**
 * Substack HTML emails: extract `.body.markup` or `.email-body-container`, preserve subtitle & footnotes,
 * and strip "Read in App", subscribe CTAs, like/comment UFI bars, and footer chrome.
 */
export const substackEmailAdapter: EmailPlatformAdapter = {
  key: "substack-email",
  match({ body, rawHtml, baseUrl }) {
    return (
      hostMatches(baseUrl, "substack.com") ||
      rawHtml.includes("substackcdn.com") ||
      body.querySelector(".email-body-container, .post.typography .body.markup") !== null
    );
  },
  transform({ body, document }) {
    const rulesApplied = ["email.platform.substack@1"];
    let webUrl: string | undefined;

    for (const a of Array.from(
      body.querySelectorAll("a[href*='substack.com/p/'], a.view-in-browser[href]"),
    )) {
      const href = squeeze(a.getAttribute("href"));
      if (/^https:\/\//iu.test(href)) {
        webUrl = href.split("?")[0] ?? href;
        break;
      }
    }

    for (const chrome of Array.from(
      body.querySelectorAll(
        ".subscription-widget-wrap, .button-wrapper, .post-ufi, .email-ufi, .footer, .footer-wrap, .app-upsell, [class*='subscribe-btn'], a[href*='substack.com/app-link']",
      ),
    )) {
      const btnRow =
        chrome.tagName.toLowerCase() === "a" &&
        /read in app|subscribe/iu.test(squeeze(chrome.textContent))
          ? chrome.closest("table") ?? chrome
          : chrome;
      btnRow.remove();
    }

    const markup = body.querySelector(".body.markup");
    if (markup && squeeze(markup.textContent).length >= 80) {
      const subtitle = squeeze(body.querySelector("h3.subtitle, .subtitle")?.textContent);
      const container = document.createElement("div");
      if (subtitle) {
        const p = document.createElement("p");
        const em = document.createElement("em");
        em.textContent = subtitle;
        p.appendChild(em);
        container.appendChild(p);
      }
      container.innerHTML += markup.innerHTML;
      body.innerHTML = container.innerHTML;
    }

    return {
      key: "substack-email",
      rulesApplied,
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
