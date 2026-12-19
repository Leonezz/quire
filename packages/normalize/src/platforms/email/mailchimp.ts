import { squeeze } from "../recipe-compiler";
import type { EmailEspCleaner } from "../types";

const MAILCHIMP_FINGERPRINT =
  /\blist-manage\.com\b|\bmcsv\.net\b|\bcampaign-archive\.com\b|\bmcnTextContent\b|\bmcnPreviewText\b|\btemplatePreheader\b/iu;
const MAILCHIMP_ACCOUNT_LINK =
  /^https?:\/\/[^/]*list-manage\.com\/(?:unsubscribe|profile|about|vcard)\b/iu;
/** A footer block holding account links is chrome only while it stays this short. */
const MAX_FOOTER_TEXT = 600;

/**
 * Mailchimp delivery chrome. Mailchimp sends arbitrary templates, so this layer only removes what
 * Mailchimp itself injects (preheader, "view in browser" bar, account links footer, tracking) and
 * finds the archive link. It is not an extraction contract: the body boundary still comes from a
 * template/producer adapter, a learned recipe, or the generic path.
 */
export const mailchimpEspCleaner: EmailEspCleaner = {
  key: "mailchimp",
  match({ rawHtml }) {
    return MAILCHIMP_FINGERPRINT.test(rawHtml);
  },
  clean({ body }) {
    let webUrl: string | undefined;
    for (const a of Array.from(body.querySelectorAll("a[href*='campaign-archive.com']"))) {
      const href = squeeze(a.getAttribute("href"));
      if (/^https:\/\//iu.test(href)) {
        webUrl = href;
        break;
      }
    }

    for (const el of Array.from(
      body.querySelectorAll("#templatePreheader, .mcnPreviewText, #awesomebar, #templateFooter"),
    )) {
      el.remove();
    }

    const bodyText = squeeze(body.textContent).length;
    const isChromeSized = (el: Element) => {
      const length = squeeze(el.textContent).length;
      return length <= MAX_FOOTER_TEXT && length * 2 < bodyText;
    };
    for (const a of Array.from(body.querySelectorAll("a[href]"))) {
      if (!a.parentNode || !body.contains(a)) continue;
      if (!MAILCHIMP_ACCOUNT_LINK.test(squeeze(a.getAttribute("href")))) continue;
      let block: Element | null = a.closest("tr, td, p, div, small");
      // Climb to the widest ancestor that is still only footer chrome.
      while (block?.parentElement && block.parentElement !== body) {
        const parent = block.parentElement;
        if (!isChromeSized(parent)) break;
        if (parent.querySelector("h1, h2, h3, pre, blockquote, img[width]:not([width='1'])")) break;
        block = parent;
      }
      if (block && block !== body && isChromeSized(block)) {
        block.remove();
      } else {
        a.remove();
      }
    }

    return {
      key: "mailchimp",
      rulesApplied: ["email.esp.mailchimp@1"],
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
