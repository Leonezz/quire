import { squeeze } from "../recipe-compiler";
import type { EmailEspCleaner } from "../types";

const CONVERTKIT_FINGERPRINT =
  /\bconvertkit-mail\d*\.com\b|\bck-link\b|\bkit-image-link\b/iu;
const CONVERTKIT_CLICK_HOST = /^(?:[^.]+\.)?click\.convertkit-mail\d*\.com$/iu;
const CONVERTKIT_OPEN_SRC = /\/open\.convertkit-mail\d*\.com\b|open\.convertkit-mail\d*\.com/iu;
const CONVERTKIT_FOOTER_LINK =
  /^https?:\/\/(?:[^/]*\.)?(?:unsubscribe|preferences)\.convertkit-mail\d*\.com\b/iu;
const WEB_VERSION_LABEL =
  /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\p{So}\s]+)?(?:view\s+(?:this\s+(?:email|post|issue)\s+)?(?:it\s+)?(?:in|on)\s+(?:your\s+|a\s+)?(?:web\s+)?browser|read\s+(?:it\s+|this\s+(?:e-?mail\s+|issue\s+|post\s+|newsletter\s+)?)?(?:on\s+(?:the\s+)?web|online)|view\s+online|web\s+version|open\s+in\s+browser)$/iu;
const MAX_FOOTER_TEXT = 600;

/**
 * Decodes a ConvertKit click-tracking URL (`https://<id>.click.convertkit-mail4.com/.../<base64url>`)
 * back to its real destination URL using Web-Worker-safe `atob` + `TextDecoder`.
 */
export function unwrapConvertkitClickUrl(rawHref: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawHref.trim());
  } catch {
    return undefined;
  }
  if (!CONVERTKIT_CLICK_HOST.test(parsed.hostname)) return undefined;
  const segments = parsed.pathname.split("/").filter(Boolean);
  const encoded = segments[segments.length - 1];
  if (!encoded) return undefined;
  try {
    const b64 = encoded.replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const decoded = new TextDecoder().decode(bytes).trim();
    if (!/^https?:\/\//iu.test(decoded)) return undefined;
    const target = new URL(decoded);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
      return undefined;
    }
    return target.toString();
  } catch {
    return undefined;
  }
}

/**
 * ConvertKit / Kit delivery chrome. Unwraps click-tracking redirects, extracts/removes the
 * "Read Online" utility bar, drops open-tracking pixels, and strips ConvertKit unsubscribe/preferences
 * footers. Not an extraction contract (`email.esp.convertkit@1` never counts as `platform_adapter`).
 */
export const convertkitEspCleaner: EmailEspCleaner = {
  key: "convertkit",
  match({ rawHtml, baseUrl }) {
    return (
      CONVERTKIT_FINGERPRINT.test(rawHtml) ||
      Boolean(baseUrl && /convertkit-mail\d*\.com/iu.test(baseUrl))
    );
  },
  clean({ body }) {
    let webUrl: string | undefined;

    for (const a of Array.from(body.querySelectorAll("a[href]"))) {
      const href = squeeze(a.getAttribute("href"));
      const unwrapped = unwrapConvertkitClickUrl(href);
      if (unwrapped) {
        a.setAttribute("href", unwrapped);
      }
      const effectiveHref = unwrapped ?? href;
      const label = squeeze(a.textContent);
      if (
        /^https:\/\//iu.test(effectiveHref) &&
        WEB_VERSION_LABEL.test(label)
      ) {
        webUrl ??= effectiveHref;
        const parent = a.parentElement;
        a.remove();
        if (
          parent &&
          parent !== body &&
          squeeze(parent.textContent).replace(/[\s|·•—–-]+/gu, "") === "" &&
          !parent.querySelector("img")
        ) {
          parent.remove();
        }
      }
    }

    for (const img of Array.from(body.querySelectorAll("img[src]"))) {
      const src = squeeze(img.getAttribute("src"));
      if (CONVERTKIT_OPEN_SRC.test(src)) {
        img.remove();
      }
    }

    const bodyText = squeeze(body.textContent).length;
    const isChromeSized = (el: Element) => {
      const length = squeeze(el.textContent).length;
      return length <= MAX_FOOTER_TEXT && length * 2 < bodyText;
    };
    for (const a of Array.from(body.querySelectorAll("a[href]"))) {
      if (!a.parentNode || !body.contains(a)) continue;
      if (!CONVERTKIT_FOOTER_LINK.test(squeeze(a.getAttribute("href")))) continue;
      let block: Element | null = a.closest("tr, td, p, div, small");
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
      key: "convertkit",
      rulesApplied: ["email.esp.convertkit@1"],
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
