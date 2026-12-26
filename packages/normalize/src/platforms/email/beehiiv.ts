import {
  minDefinedCap,
  parseHtmlPixelAttr,
  resolveAncestorMaxDisplayWidth,
} from "../../image-geometry";
import { squeeze } from "../recipe-compiler";
import type { EmailPlatformAdapter } from "../types";
import { hostMatches } from "./outlook";

const CANONICAL_TEXT_URL_RE =
  /(?:view|read)\s+(?:the\s+|this\s+)?(?:post|email|issue)\s+online\s*:?\s*(https:\/\/[^\s<>()]+)/iu;
const READ_ONLINE_LABEL_RE = /^(?:read\s+online|view\s+online)$/iu;
const PARTNER_BANNER_RE =
  /^(?:in\s+partnership\s+with|presented\s+by|sponsored\s+by|together\s+with)$/iu;
const COPYRIGHT_LINE_RE = /^(?:copyright\s*)?©/iu;
const BACK_TO_TOP_RE = /^back\s+to\s+top$/iu;
const SENDGRID_TOKEN_RE =
  /^https:\/\/link\.mail\.beehiiv\.com\/ss\/c\/(u001\.[^/?#]+)/iu;
const AD_NETWORK_QUERY_RE = /[?&](?:_bhiiv=opp_|bhcl_id=)/iu;
const WORD_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const EMOJI_OR_SYMBOL_RE = /[\p{Extended_Pictographic}\p{So}]/u;
const SOCIAL_IMG_SELECTOR =
  "img[src*='/static_assets/header/'], img[alt^='share on ' i], img[src*='/static_assets/'][src*='_dark.png'], img[src*='bluesky_black.png']";

const MIN_SENDGRID_TOKEN_LEN = 120;
const MIN_AD_SHARED_PREFIX_LEN = 64;
const MAX_PARTNER_LOGO_WIDTH = 320;
const MAX_AD_SPAN_GAP = 4;
const MAX_AD_SPAN_ROWS = 14;
const MAX_AD_SPAN_TEXT = 2000;

function isTrackingBeehiivUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "link.mail.beehiiv.com" || host.endsWith(".link.mail.beehiiv.com");
  } catch {
    return false;
  }
}

function extractCanonicalWebUrlFromText(rawText: string | undefined): string | undefined {
  if (!rawText) return undefined;
  const match = CANONICAL_TEXT_URL_RE.exec(rawText);
  const candidate = match?.[1]?.trim();
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
    if (isTrackingBeehiivUrl(parsed.toString())) return undefined;
    if (/\/unsubscribe(?:\/|$)/iu.test(parsed.pathname)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function findReadOnlineHref(body: Element): string | undefined {
  let fallback: string | undefined;
  for (const a of Array.from(body.querySelectorAll("a[href]"))) {
    const href = squeeze(a.getAttribute("href"));
    if (!/^https:\/\//iu.test(href)) continue;
    const isReadOnline =
      a.hasAttribute("data-read-online-tooltip") ||
      READ_ONLINE_LABEL_RE.test(squeeze(a.textContent));
    if (!isReadOnline) continue;
    if (!isTrackingBeehiivUrl(href)) return href;
    fallback ??= href;
  }
  return fallback;
}

function findHeaderSubtitle(header: Element, title: string | undefined): string | undefined {
  const normalizedTitle = squeeze(title).toLowerCase();
  for (const el of Array.from(header.querySelectorAll("h2, .subtitle"))) {
    if (el.closest(".f, .social-mobile")) continue;
    const text = squeeze(el.textContent);
    if (!text) continue;
    if (normalizedTitle && text.toLowerCase() === normalizedTitle) continue;
    return text;
  }
  return undefined;
}

function directTableRows(table: Element): Element[] {
  const rows: Element[] = [];
  for (const child of Array.from(table.children)) {
    const tag = child.tagName.toUpperCase();
    if (tag === "TR") {
      rows.push(child);
    } else if (tag === "TBODY" || tag === "THEAD" || tag === "TFOOT") {
      for (const grand of Array.from(child.children)) {
        if (grand.tagName.toUpperCase() === "TR") rows.push(grand);
      }
    }
  }
  return rows;
}

function getTopLevelRows(root: Element): Element[] {
  const directTables = Array.from(root.children).filter(
    (c) => c.tagName.toUpperCase() === "TABLE",
  );
  if (directTables.length !== 1) return [];
  return directTableRows(directTables[0]!);
}

function extractSendgridToken(href: string): string | undefined {
  const match = SENDGRID_TOKEN_RE.exec(href.trim());
  const token = match?.[1];
  return token && token.length >= MIN_SENDGRID_TOKEN_LEN ? token : undefined;
}

function sharedPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function isAdNetworkHref(href: string, adTokens: readonly string[]): boolean {
  if (AD_NETWORK_QUERY_RE.test(href)) return true;
  if (adTokens.length === 0) return false;
  const token = extractSendgridToken(href);
  if (!token) return false;
  return adTokens.some(
    (adToken) => sharedPrefixLength(token, adToken) >= MIN_AD_SHARED_PREFIX_LEN,
  );
}

function isSponsorLogoStripRow(row: Element): boolean {
  if (row.querySelector("h1, h2, h3, h4, h5, h6, ul, ol, pre, blockquote")) return false;
  const imgs = Array.from(row.querySelectorAll("img"));
  if (imgs.length === 0) return false;

  for (const img of imgs) {
    const link = img.closest("a[href]");
    if (!link || !row.contains(link)) return false;
    if ((img.getAttribute("alt") ?? "").trim().length > 40) return false;
    const widthCap = minDefinedCap(
      parseHtmlPixelAttr(img.getAttribute("width")),
      resolveAncestorMaxDisplayWidth(img, row),
    );
    if (widthCap === undefined || widthCap > MAX_PARTNER_LOGO_WIDTH) return false;
  }

  const text = squeeze(row.textContent);
  if (!text) return true;
  if (text.length > 120) return false;

  const paragraphs = Array.from(row.querySelectorAll("p"))
    .map((p) => squeeze(p.textContent))
    .filter(Boolean);
  if (paragraphs.length > 0) {
    return paragraphs.every((line) => COPYRIGHT_LINE_RE.test(line));
  }
  const lines = (row.textContent ?? "")
    .split(/\r?\n/u)
    .map((line) => squeeze(line))
    .filter(Boolean);
  return lines.length > 0 && lines.every((line) => COPYRIGHT_LINE_RE.test(line));
}

/** Preserve the authored links and copy together, without letting tracking
 * wrappers turn them into independent full-width figures. */
function sponsorGroup(rows: Element[]) {
  const first = rows[0];
  if (!first?.parentElement) return;
  const document = first.ownerDocument;
  const group = document.createElement("aside");
  group.setAttribute("data-group", "sponsor");
  for (const row of rows) {
    const line = document.createElement("div");
    line.setAttribute("data-flow", "row");
    for (const cell of Array.from(row.children)) {
      while (cell.firstChild) line.appendChild(cell.firstChild);
    }
    group.appendChild(line);
    if (row !== first) row.remove();
  }
  const cell = document.createElement("td");
  cell.appendChild(group);
  first.replaceChildren(cell);
}

function identifyAdNetworkBlocks(body: Element): void {
  const adNetworkTokens: string[] = [];
  const topRows = getTopLevelRows(body);
  const bannerToRemove = new Set<Element>();

  for (let i = 0; i < topRows.length; i += 1) {
    const row = topRows[i]!;
    if (row.querySelector("h1, h2, ul, ol")) break;
    if (row.querySelector("h3")) continue;
    const text = squeeze(row.textContent);
    if (text.length > 120) continue;

    const hasAdLogo = row.querySelector("img[src*='/uploads/ad_network/']") !== null;
    const hasPartnerLabelAndLogo =
      PARTNER_BANNER_RE.test(text) && row.querySelector("a[href] img") !== null;
    if (!hasAdLogo && !hasPartnerLabelAndLogo) continue;

    for (const a of Array.from(row.querySelectorAll("a[href]"))) {
      const token = extractSendgridToken(a.getAttribute("href") ?? "");
      if (token) adNetworkTokens.push(token);
    }
    bannerToRemove.add(row);

    const nextRow = topRows[i + 1];
    if (nextRow && isSponsorLogoStripRow(nextRow)) {
      bannerToRemove.add(nextRow);
      i += 1;
    }
  }

  const banners = [...bannerToRemove];

  // Strip matching Beehiiv Ad Network native sponsored sections (e.g. Jira Product Discovery).
  const rows = getTopLevelRows(body).filter((row) => !bannerToRemove.has(row));
  const matchedIndices: number[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.querySelector("h1, ul, ol, pre, blockquote")) continue;
    const hasAdLink = Array.from(row.querySelectorAll("a[href]")).some((a) =>
      isAdNetworkHref(a.getAttribute("href") ?? "", adNetworkTokens),
    );
    if (hasAdLink) matchedIndices.push(i);
  }

  const spans: Array<[number, number]> = [];
  for (const idx of matchedIndices) {
    const prev = spans.at(-1);
    if (prev && idx - prev[1] <= MAX_AD_SPAN_GAP) {
      let safeGap = true;
      for (let g = prev[1] + 1; g < idx; g += 1) {
        if (rows[g]!.querySelector("h1, ul, ol, pre, blockquote")) {
          safeGap = false;
          break;
        }
      }
      if (safeGap) {
        prev[1] = idx;
        continue;
      }
    }
    spans.push([idx, idx]);
  }

  for (const [firstIdx, lastIdx] of spans) {
    let startIdx = firstIdx;
    if (firstIdx > 0) {
      const leading = rows[firstIdx - 1]!;
      const leadingText = squeeze(leading.textContent);
      if (
        leading.querySelector("h2, h3, h4") &&
        !leading.querySelector("h1, ul, ol, pre, blockquote, img") &&
        leadingText.length <= 160
      ) {
        startIdx = firstIdx - 1;
      }
    }

    const rowCount = lastIdx - startIdx + 1;
    if (rowCount > MAX_AD_SPAN_ROWS) continue;
    let totalText = 0;
    let hasProtected = false;
    for (let i = startIdx; i <= lastIdx; i += 1) {
      const row = rows[i]!;
      if (row.querySelector("h1, ul, ol, pre, blockquote")) {
        hasProtected = true;
        break;
      }
      totalText += squeeze(row.textContent).length;
    }
    if (hasProtected || totalText > MAX_AD_SPAN_TEXT) continue;

    sponsorGroup(rows.slice(startIdx, lastIdx + 1));
  }
  if (banners.length) sponsorGroup(banners);
}

/** Beehiiv often wraps each header icon in a nested table inside an anchor.
 * Capture that one action row before selecting #content-blocks. */
function headerActions(body: Element, document: Document) {
  const header = body.querySelector("#header");
  if (!header) return;
  const row = document.createElement("div");
  row.setAttribute("data-flow", "row");
  row.setAttribute("data-group", "share");
  const seen = new Set<string>();
  for (const image of Array.from(header.querySelectorAll("a[href] img"))) {
    const name = squeeze(image.getAttribute("alt"));
    const href = image.closest("a")?.getAttribute("href")?.trim();
    if (!href || !/^share on \S/iu.test(name) || seen.has(href)) continue;
    seen.add(href);
    const link = document.createElement("a");
    link.setAttribute("href", href);
    link.setAttribute("aria-label", name);
    const copy = image.cloneNode(true) as Element;
    copy.setAttribute("class", "social-icon");
    link.appendChild(copy);
    row.appendChild(link);
  }
  return row.children.length ? row : undefined;
}

function convertQuoteBlocks(body: Element, document: Document): void {
  for (const table of Array.from(body.querySelectorAll("table.d, table.d2, table.d3"))) {
    if (!table.parentNode || !body.contains(table)) continue;
    if (table.querySelector("h1, h2, h3, ul, ol, blockquote")) continue;
    const quoteCell = table.querySelector("td.i, td.i2, td.i3");
    if (!quoteCell) continue;

    const blockquote = document.createElement("blockquote");
    const quoteParagraphs = Array.from(quoteCell.querySelectorAll("p"));
    if (quoteParagraphs.length > 0) {
      for (const p of quoteParagraphs) {
        if (squeeze(p.textContent)) blockquote.appendChild(p);
      }
    } else if (squeeze(quoteCell.textContent)) {
      const p = document.createElement("p");
      for (const node of Array.from(quoteCell.childNodes)) {
        p.appendChild(node);
      }
      blockquote.appendChild(p);
    }
    if (blockquote.childNodes.length === 0) continue;

    const attrCell = table.querySelector("td.h, td.h2, td.h3");
    const attrText = squeeze(attrCell?.textContent);
    if (attrCell && attrText) {
      const attrP = document.createElement("p");
      if (attrCell.querySelector("a")) {
        attrP.appendChild(document.createTextNode("— "));
        for (const node of Array.from(attrCell.childNodes)) {
          attrP.appendChild(node);
        }
      } else {
        attrP.appendChild(document.createTextNode("— "));
        const em = document.createElement("em");
        em.textContent = attrText;
        attrP.appendChild(em);
      }
      blockquote.appendChild(attrP);
    }

    table.replaceWith(blockquote);
  }
}

function removeBackToTopLinks(body: Element): void {
  for (const p of Array.from(body.querySelectorAll("p"))) {
    if (!p.parentNode || !body.contains(p)) continue;
    if (p.querySelector("img")) continue;
    const anchors = Array.from(p.querySelectorAll("a[href^='#']"));
    if (anchors.length !== 1) continue;
    const pText = squeeze(p.textContent);
    const aText = squeeze(anchors[0]!.textContent);
    if (!BACK_TO_TOP_RE.test(pText) || pText !== aText) continue;
    const row = p.closest("tr");
    p.remove();
    if (
      row &&
      row.parentNode &&
      squeeze(row.textContent) === "" &&
      !row.querySelector("img")
    ) {
      row.remove();
    }
  }
}

function unwrapElement(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  el.remove();
}

function findFirstBrWithContext(root: Element): { br: Element; before: string; after: string } | undefined {
  let br: Element | undefined;
  let before = "";
  let after = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      if (br) after += node.nodeValue ?? "";
      else before += node.nodeValue ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (!br && el.tagName.toUpperCase() === "BR") {
      br = el;
      return;
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };
  walk(root);
  return br ? { br, before, after } : undefined;
}

function normalizeHeadings(body: Element, document: Document, demoteH1: boolean): void {
  for (const heading of Array.from(body.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    const brInfo = findFirstBrWithContext(heading);
    if (
      brInfo &&
      !WORD_OR_DIGIT_RE.test(brInfo.before) &&
      EMOJI_OR_SYMBOL_RE.test(brInfo.before) &&
      squeeze(brInfo.after).length > 0
    ) {
      brInfo.br.replaceWith(document.createTextNode(" "));
    }

    for (const b of Array.from(heading.querySelectorAll("b, strong"))) {
      if (squeeze(b.textContent) === "") {
        unwrapElement(b);
      }
    }

    const clone = heading.cloneNode(true) as Element;
    for (const b of Array.from(clone.querySelectorAll("b, strong"))) {
      b.remove();
    }
    if (!WORD_OR_DIGIT_RE.test(clone.textContent ?? "")) {
      for (const b of Array.from(heading.querySelectorAll("b, strong")).reverse()) {
        unwrapElement(b);
      }
    }

    if (demoteH1 && heading.tagName.toUpperCase() === "H1") {
      const h2 = document.createElement("h2");
      const id = heading.getAttribute("id")?.trim();
      if (id) h2.setAttribute("id", id);
      while (heading.firstChild) h2.appendChild(heading.firstChild);
      heading.replaceWith(h2);
    }
  }
}

function promoteCategoryHeadings(body: Element, document: Document): void {
  for (const p of Array.from(body.querySelectorAll("p"))) {
    if (!p.parentNode || !body.contains(p)) continue;
    if (p.closest("li, blockquote, a")) continue;
    if (p.querySelector("a, img, br")) continue;

    const hasHighlightedBold = Array.from(
      p.querySelectorAll("span[style*='background-color']"),
    ).some(
      (span) =>
        span.querySelector("b, strong") !== null || span.closest("b, strong") !== null,
    );
    if (!hasHighlightedBold) continue;

    const text = squeeze(p.textContent);
    if (text.length < 2 || text.length > 80 || /[.?!]$/u.test(text)) continue;

    const clone = p.cloneNode(true) as Element;
    for (const b of Array.from(clone.querySelectorAll("b, strong"))) {
      b.remove();
    }
    if (WORD_OR_DIGIT_RE.test(clone.textContent ?? "")) continue;

    const h3 = document.createElement("h3");
    const id = p.getAttribute("id")?.trim();
    if (id) h3.setAttribute("id", id);
    h3.textContent = text;
    p.replaceWith(h3);
  }
}

function cleanupFallbackChrome(body: Element): void {
  const header = body.querySelector("#header");
  if (header) {
    const outsideLen =
      squeeze(body.textContent).length - squeeze(header.textContent).length;
    if (outsideLen >= 80) {
      header.remove();
    }
  }

  for (const el of Array.from(body.querySelectorAll(".social-mobile, [data-open-tracking]"))) {
    el.remove();
  }

  for (const a of Array.from(body.querySelectorAll("a[href]"))) {
    if (!a.parentNode || !body.contains(a)) continue;
    const text = squeeze(a.textContent);
    const isReadOnline =
      a.hasAttribute("data-read-online-tooltip") || READ_ONLINE_LABEL_RE.test(text);
    if (!isReadOnline) continue;
    const bar = a.closest("tr, p, div");
    if (bar && bar !== body && squeeze(bar.textContent).length <= 120) {
      bar.remove();
    } else {
      a.remove();
    }
  }

  for (const img of Array.from(body.querySelectorAll(SOCIAL_IMG_SELECTOR))) {
    if (!img.parentNode || !body.contains(img)) continue;
    const row = img.closest("tr, table");
    if (row && row !== body && squeeze(row.textContent).length <= 20) {
      row.remove();
    } else {
      const link = img.closest("a");
      if (link && link !== body && squeeze(link.textContent).length <= 20) {
        link.remove();
      } else {
        img.remove();
      }
    }
  }

  for (const el of Array.from(body.querySelectorAll(".copyright"))) {
    if (!el.parentNode || !body.contains(el)) continue;
    el.closest("tr")?.remove() ?? el.remove();
  }
  for (const el of Array.from(body.querySelectorAll("table, div, p, tr"))) {
    if (!el.parentNode || !body.contains(el)) continue;
    const text = squeeze(el.textContent);
    if (
      text.length > 0 &&
      text.length <= 420 &&
      /\bpowered\s+by\s+beehiiv\b|\bupdate\s+your\s+email\s+preferences\b/iu.test(text) &&
      !el.querySelector("h1, h2, h3, pre, blockquote")
    ) {
      el.remove();
    }
  }
}

/**
 * Beehiiv HTML emails (e.g. The Embedded Rustacean, TLDR-style Beehiiv publications):
 * scope to `#content-blocks` when present, recover the canonical post URL from `text/plain`,
 * identify Beehiiv sponsor banners and matched native ads, convert quote boxes and
 * category labels into semantic blocks, clean up emoji-`<br>` headings, and remove utility chrome.
 */
export const beehiivEmailAdapter: EmailPlatformAdapter = {
  key: "beehiiv-email",
  match({ rawHtml, baseUrl }) {
    return hostMatches(baseUrl, "beehiiv.com") || /beehiiv\.com/iu.test(rawHtml);
  },
  transform({ body, document, rawText, title }) {
    const rulesApplied = ["email.platform.beehiiv@1"];
    const actions = headerActions(body, document);
    const webUrl = extractCanonicalWebUrlFromText(rawText) ?? findReadOnlineHref(body);

    const contentBlocks = body.querySelector("#content-blocks");
    const scopedToContentBlocks = Boolean(
      contentBlocks &&
        (squeeze(contentBlocks.textContent).length >= 40 ||
          contentBlocks.querySelectorAll("p, h1, h2, h3, h4, ul, ol, img").length >= 2),
    );

    if (scopedToContentBlocks && contentBlocks) {
      const header = body.querySelector("#header");
      const subtitle = header ? findHeaderSubtitle(header, title) : undefined;
      const innerCell =
        Array.from(contentBlocks.children).find((c) => c.tagName.toUpperCase() === "TD") ??
        contentBlocks;
      const nodes = Array.from(innerCell.childNodes);
      while (body.firstChild) body.firstChild.remove();
      if (subtitle) {
        const p = document.createElement("p");
        const em = document.createElement("em");
        em.textContent = subtitle;
        p.appendChild(em);
        body.appendChild(p);
      }
      for (const node of nodes) {
        body.appendChild(node);
      }
    } else {
      cleanupFallbackChrome(body);
    }

    identifyAdNetworkBlocks(body);
    if (actions && !body.querySelector("#header")) {
      body.prepend(actions);
      rulesApplied.push("email.platform.beehiiv.actions@1");
    }
    convertQuoteBlocks(body, document);
    removeBackToTopLinks(body);
    normalizeHeadings(body, document, scopedToContentBlocks);
    promoteCategoryHeadings(body, document);

    return {
      key: "beehiiv-email",
      rulesApplied,
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
