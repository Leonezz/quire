import type { ArticlePlatformExtractor } from "../../types";

const RFC_EDITOR_KEY = "rfc-editor-xml2rfc";
const RFC_MARKUP_KEY = "rfc-markup";

const RFC_EDITOR_HOSTS = new Set(["rfc-editor.org", "www.rfc-editor.org"]);
const DATATRACKER_HOSTS = new Set(["datatracker.ietf.org", "tools.ietf.org"]);
const IETF_HOSTS = new Set(["ietf.org", "www.ietf.org"]);

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function uniqueJoined(values: readonly (string | null | undefined)[]): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const cleaned = raw?.replace(/\s+/gu, " ").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out.length ? out.join(", ") : undefined;
}

export function normalizeRfcDate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const slashDate = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/u.exec(trimmed);
  if (slashDate) {
    const iso = `${slashDate[1]}-${slashDate[2]!.padStart(2, "0")}-${slashDate[3]!.padStart(2, "0")}T00:00:00.000Z`;
    return Number.isFinite(Date.parse(iso)) ? iso : undefined;
  }
  const isoDay = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/u.exec(trimmed);
  if (isoDay) {
    const iso = `${isoDay[1]}-${isoDay[2]}-${isoDay[3]}T00:00:00.000Z`;
    return Number.isFinite(Date.parse(iso)) ? iso : undefined;
  }
  const isoMonth = /^(\d{4})-(\d{2})$/u.exec(trimmed);
  if (isoMonth) {
    const iso = `${isoMonth[1]}-${isoMonth[2]}-01T00:00:00.000Z`;
    return Number.isFinite(Date.parse(iso)) ? iso : undefined;
  }
  const monthYear =
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+((?:19|20)\d{2})\b/iu.exec(
      trimmed,
    );
  if (monthYear) {
    const month = MONTH_NAMES.indexOf(monthYear[1]!.toLowerCase()) + 1;
    if (month > 0) {
      return `${monthYear[2]}-${String(month).padStart(2, "0")}-01T00:00:00.000Z`;
    }
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function cleanRfcTitle(raw: string | null | undefined, rfcNumber?: string): string | undefined {
  let cleaned = raw?.replace(/\s+/gu, " ").trim();
  if (!cleaned) return undefined;
  cleaned = cleaned.replace(/\s*\|\s*RFC Editor\s*$/iu, "").trim();
  cleaned = cleaned.replace(/^RFC\s+\d+\s*:\s*(?:(?:STD|BCP|FYI)\s+\d+\s*:\s*)?/iu, "").trim();
  if (!cleaned) return undefined;
  return rfcNumber ? `RFC ${rfcNumber}: ${cleaned}` : cleaned;
}

function metaValues(document: Document, selector: string): string[] {
  return Array.from(document.querySelectorAll(selector))
    .map((el) => el.getAttribute("content")?.trim() ?? "")
    .filter(Boolean);
}

function formatXml2RfcAuthors(document: Document, container: Element): string | undefined {
  const fromMeta = [
    ...metaValues(document, 'meta[name="author"]'),
    ...metaValues(document, 'meta[property="article:author"]'),
  ];
  if (fromMeta.length) return uniqueJoined(fromMeta);
  const fromCitation = metaValues(document, 'meta[name="citation_author"]');
  if (fromCitation.length) return uniqueJoined(fromCitation);
  const fromDom = Array.from(
    document.querySelectorAll("#external-metadata .author-name, .authors .author-name"),
  ).map((el) => el.textContent);
  const domAuthors = uniqueJoined(fromDom);
  if (domAuthors) return domAuthors;
  const fromAddress = Array.from(container.querySelectorAll("address.vcard .fn")).map(
    (el) => el.textContent,
  );
  return uniqueJoined(fromAddress);
}

function formatXml2RfcDate(document: Document, container: Element): string | undefined {
  const publishedTime = document.querySelector("time.published[datetime]");
  if (publishedTime) {
    const parsed = normalizeRfcDate(publishedTime.getAttribute("datetime"));
    if (parsed) return parsed;
  }
  const citationDate = metaValues(document, 'meta[name="citation_publication_date"]')[0];
  if (citationDate) {
    const parsed = normalizeRfcDate(citationDate);
    if (parsed) return parsed;
  }
  const articleDate = metaValues(document, 'meta[property="article:published_time"]')[0];
  if (articleDate) {
    const parsed = normalizeRfcDate(articleDate);
    if (parsed) return parsed;
  }
  for (const el of Array.from(document.querySelectorAll("time[datetime]"))) {
    if (el.classList.contains("refDate")) continue;
    if (container.contains(el) && el.closest(".references, #section-references")) continue;
    const parsed = normalizeRfcDate(el.getAttribute("datetime"));
    if (parsed) return parsed;
  }
  return undefined;
}

function svgAltText(svg: Element): string {
  const figure = svg.closest("figure");
  const figcaption = figure?.querySelector("figcaption");
  const captionText = figcaption?.textContent?.replace(/\s+/gu, " ").trim();
  if (captionText) return captionText;
  const titleEl = svg.querySelector("title");
  const titleText = titleEl?.textContent?.replace(/\s+/gu, " ").trim();
  if (titleText) return titleText;
  return "RFC diagram";
}

export function serializeSvgToImage(document: Document, svg: Element): Element | undefined {
  const pad = 8;
  const rect = document.createElement("rect");
  let viewBox = svg.getAttribute("viewBox")?.trim();
  const widthAttr = Number.parseFloat(svg.getAttribute("width") ?? "");
  const heightAttr = Number.parseFloat(svg.getAttribute("height") ?? "");

  let imgWidth: number | undefined;
  let imgHeight: number | undefined;

  if (viewBox) {
    const parts = viewBox.split(/[\s,]+/u).map(Number.parseFloat);
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      const [x, y, w, h] = parts as [number, number, number, number];
      rect.setAttribute("x", String(x - pad));
      rect.setAttribute("y", String(y - pad));
      rect.setAttribute("width", String(w + pad * 2));
      rect.setAttribute("height", String(h + pad * 2));
      rect.setAttribute("rx", "6");
      rect.setAttribute("fill", "#ffffff");
      viewBox = `${x - pad} ${y - pad} ${w + pad * 2} ${h + pad * 2}`;
      svg.setAttribute("viewBox", viewBox);
      if (Number.isFinite(widthAttr) && widthAttr > 0) {
        imgWidth = Math.round(widthAttr + pad * 2);
        svg.setAttribute("width", String(imgWidth));
      } else {
        imgWidth = Math.round(w + pad * 2);
      }
      if (Number.isFinite(heightAttr) && heightAttr > 0) {
        imgHeight = Math.round(heightAttr + pad * 2);
        svg.setAttribute("height", String(imgHeight));
      } else {
        imgHeight = Math.round(h + pad * 2);
      }
    }
  } else if (Number.isFinite(widthAttr) && widthAttr > 0 && Number.isFinite(heightAttr) && heightAttr > 0) {
    rect.setAttribute("x", "0");
    rect.setAttribute("y", "0");
    rect.setAttribute("width", String(widthAttr));
    rect.setAttribute("height", String(heightAttr));
    rect.setAttribute("rx", "6");
    rect.setAttribute("fill", "#ffffff");
    imgWidth = Math.round(widthAttr);
    imgHeight = Math.round(heightAttr);
  }

  if (!svg.getAttribute("xmlns")) {
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  if (rect.getAttribute("width")) {
    svg.insertBefore(rect, svg.firstChild);
  }

  const rawSvg = svg.outerHTML;
  if (!rawSvg || !/<svg\b/iu.test(rawSvg)) return undefined;
  const dataUrl = `data:image/svg+xml;base64,${encodeUtf8Base64(rawSvg)}`;
  const img = document.createElement("img");
  img.setAttribute("src", dataUrl);
  img.setAttribute("alt", svgAltText(svg));
  if (imgWidth && imgWidth > 0 && imgWidth <= 20_000) img.setAttribute("width", String(imgWidth));
  if (imgHeight && imgHeight > 0 && imgHeight <= 20_000) img.setAttribute("height", String(imgHeight));
  return img;
}

function unwrapSelfRefs(container: Element) {
  for (const heading of Array.from(
    container.querySelectorAll("h1, h2, h3, h4, h5, h6, figcaption, caption"),
  )) {
    for (const link of Array.from(
      heading.querySelectorAll("a.selfRef, a.section-number, a.section-name"),
    )) {
      const isSectionNumber = link.classList.contains("section-number");
      const next = link.nextSibling;
      const frag = link.ownerDocument.createDocumentFragment();
      while (link.firstChild) frag.appendChild(link.firstChild);
      if (isSectionNumber) {
        const nextText = next?.textContent ?? "";
        if (nextText && !/^\s/u.test(nextText)) {
          frag.appendChild(link.ownerDocument.createTextNode(" "));
        }
      }
      link.replaceWith(frag);
    }
    for (const numSpan of Array.from(heading.querySelectorAll("span.section-number"))) {
      const nextText = numSpan.nextSibling?.textContent ?? "";
      if (nextText && !/^\s/u.test(nextText)) {
        numSpan.after(heading.ownerDocument.createTextNode(" "));
      }
    }
  }
}

function normalizeXml2RfcSourceBlocks(container: Element) {
  for (const pre of Array.from(container.querySelectorAll("pre"))) {
    const sourceWrapper = pre.closest(".sourcecode");
    if (sourceWrapper) {
      const langClass = Array.from(sourceWrapper.classList).find((cls) => cls.startsWith("lang-"));
      const lang = langClass?.slice(5).trim();
      pre.removeAttribute("class");
      if (lang && lang !== "none" && lang !== "text" && lang !== "plaintext") {
        const existingCode = pre.querySelector("code");
        if (existingCode) {
          existingCode.classList.add(`language-${lang}`);
        } else {
          const code = pre.ownerDocument.createElement("code");
          code.className = `language-${lang}`;
          while (pre.firstChild) code.appendChild(pre.firstChild);
          pre.appendChild(code);
        }
      }
      continue;
    }
    if (pre.closest(".artwork")) {
      pre.removeAttribute("class");
      pre.setAttribute("data-meta", "artwork");
    }
  }
}

function normalizeXml2RfcSemanticTags(document: Document, container: Element) {
  for (const wbr of Array.from(container.querySelectorAll("wbr"))) {
    wbr.remove();
  }
  for (const aside of Array.from(container.querySelectorAll("aside"))) {
    const bq = document.createElement("blockquote");
    const id = aside.getAttribute("id");
    if (id) bq.setAttribute("id", id);
    while (aside.firstChild) bq.appendChild(aside.firstChild);
    aside.replaceWith(bq);
  }
  for (const time of Array.from(container.querySelectorAll("time"))) {
    const frag = document.createDocumentFragment();
    while (time.firstChild) frag.appendChild(time.firstChild);
    time.replaceWith(frag);
  }
  for (const address of Array.from(container.querySelectorAll("address"))) {
    const lines = Array.from(address.querySelectorAll("div, p"))
      .map((el) => el.textContent?.replace(/\s+/gu, " ").trim() ?? "")
      .filter(Boolean);
    const textLines = lines.length
      ? lines
      : (address.textContent ?? "")
          .split(/\r?\n/u)
          .map((line) => line.replace(/\s+/gu, " ").trim())
          .filter(Boolean);
    if (!textLines.length) {
      address.remove();
      continue;
    }
    const p = document.createElement("p");
    const id = address.getAttribute("id");
    if (id) p.setAttribute("id", id);
    textLines.forEach((line, index) => {
      if (index > 0) p.appendChild(document.createElement("br"));
      p.appendChild(document.createTextNode(line));
    });
    address.replaceWith(p);
  }
}

function matchXml2RfcContainer(
  document: Document,
  source: URL,
): { container: Element; rfcNumber?: string } | undefined {
  if (RFC_EDITOR_HOSTS.has(source.host)) {
    const rfcMatch = /^\/rfc\/rfc(\d+)\.html?$/iu.exec(source.pathname);
    if (rfcMatch) {
      const generators = document.querySelectorAll('meta[name="generator"]');
      const numbers = document.querySelectorAll('meta[name="rfc.number"]');
      const titles = document.querySelectorAll("h1#title");
      if (
        generators.length === 1 &&
        generators[0]?.getAttribute("content")?.trim().startsWith("xml2rfc ") &&
        numbers.length === 1 &&
        numbers[0]?.getAttribute("content")?.trim() === rfcMatch[1] &&
        titles.length === 1 &&
        document.body
      ) {
        return { container: document.body, rfcNumber: rfcMatch[1] };
      }
      return undefined;
    }
    const infoMatch = /^\/info\/rfc(\d+)\/?$/iu.exec(source.pathname);
    if (infoMatch) {
      const content = document.querySelector("#rfc-content.rfc-content-type-xml2rfc");
      if (content) {
        return { container: content, rfcNumber: infoMatch[1] };
      }
    }
    return undefined;
  }

  if (DATATRACKER_HOSTS.has(source.host)) {
    const dtMatch = /^\/doc\/html\/(?:rfc(\d+)|draft-[a-z0-9-]+)$/iu.exec(source.pathname);
    if (dtMatch) {
      const xml2rfc = document.querySelector(".rfchtml .xml2rfc");
      const title = xml2rfc?.querySelector("h1#title");
      if (xml2rfc && title) {
        return { container: xml2rfc, rfcNumber: dtMatch[1] };
      }
    }
    return undefined;
  }

  if (IETF_HOSTS.has(source.host)) {
    const draftMatch = /^\/archive\/id\/(draft-[a-z0-9-]+)\.html?$/iu.exec(source.pathname);
    if (draftMatch) {
      const generators = document.querySelectorAll('meta[name="generator"]');
      const titles = document.querySelectorAll("h1#title");
      if (
        generators.length === 1 &&
        generators[0]?.getAttribute("content")?.trim().startsWith("xml2rfc ") &&
        titles.length === 1 &&
        document.body
      ) {
        return { container: document.body };
      }
    }
  }
  return undefined;
}

export const rfcEditorAdapter: ArticlePlatformExtractor = {
  key: RFC_EDITOR_KEY,
  version: "1",
  apply({ document, source }) {
    const matched = matchXml2RfcContainer(document, source);
    if (!matched) return undefined;

    const rfcNumber =
      matched.rfcNumber ??
      metaValues(document, 'meta[name="rfc.number"]')[0] ??
      /RFC\s+(\d+)/iu.exec(
        metaValues(document, 'meta[name="citation_technical_report_number"]')[0] ?? "",
      )?.[1];

    const rawTitle =
      document.querySelector("h1#title")?.textContent ??
      metaValues(document, 'meta[name="citation_title"]')[0] ??
      document.title;
    const title = cleanRfcTitle(rawTitle, rfcNumber);
    const byline = formatXml2RfcAuthors(document, matched.container);
    const publishedAt = formatXml2RfcDate(document, matched.container);

    const cloned = matched.container.cloneNode(true) as Element;

    // Preserve concise lineage/track metadata from #internal-metadata before stripping chrome.
    const RFC_META_KEEP = new Set(["stream", "category", "obsoletes", "updates", "bcp", "std", "fyi"]);
    const metaRows: string[] = [];
    const identifiersDl = cloned.querySelector("#internal-metadata dl#identifiers");
    if (identifiersDl) {
      const children = Array.from(identifiersDl.children);
      for (let i = 0; i < children.length; i += 1) {
        const dt = children[i]!;
        if (dt.tagName.toLowerCase() !== "dt") continue;
        const dd = children[i + 1];
        if (!dd || dd.tagName.toLowerCase() !== "dd") continue;
        i += 1;
        const label = (dt.textContent ?? "").replace(/\s+/gu, " ").trim().replace(/:$/u, "");
        const lower = label.toLowerCase();
        if (!RFC_META_KEEP.has(lower)) continue;
        const ddClone = dd.cloneNode(true) as Element;
        for (const a of Array.from(ddClone.querySelectorAll("a"))) {
          a.classList.remove("selfRef");
          const txt = (a.textContent ?? "").replace(/\s+/gu, " ").trim();
          if ((lower === "obsoletes" || lower === "updates") && /^\d+$/u.test(txt)) {
            a.textContent = `RFC ${txt}`;
          }
        }
        const valueText = (ddClone.textContent ?? "").replace(/\s+/gu, " ").trim();
        if (!valueText) continue;
        metaRows.push(`<dt>${escapeHtml(label)}</dt><dd>${ddClone.innerHTML.trim()}</dd>`);
      }
    }

    cloned
      .querySelectorAll(
        "script, style, nav, table.ears, #external-metadata, #internal-metadata, #rfcnum, #toc, #section-toc, .docInfo, .author-list, a.pilcrow, .toc-link-back, .noprint",
      )
      .forEach((el) => el.remove());

    unwrapSelfRefs(cloned);
    if (metaRows.length) {
      const metaDl = document.createElement("dl");
      metaDl.setAttribute("data-variant", "metadata");
      metaDl.innerHTML = metaRows.join("");
      cloned.insertBefore(metaDl, cloned.firstChild);
    }
    for (const svg of Array.from(cloned.querySelectorAll("svg"))) {
      const img = serializeSvgToImage(document, svg);
      if (img) svg.replaceWith(img);
      else svg.remove();
    }
    normalizeXml2RfcSourceBlocks(cloned);
    normalizeXml2RfcSemanticTags(document, cloned);

    return {
      key: RFC_EDITOR_KEY,
      version: "1",
      skipTailPrune: true,
      ...(title ? { title } : {}),
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="xml2rfc">${cloned.innerHTML}</article>`,
    };
  },
};

/* -------------------------------------------------------------------------- */
/* Legacy rfcmarkup & plain-text RFC conversion                               */
/* -------------------------------------------------------------------------- */

const WELL_KNOWN_HEADINGS = new Set([
  "abstract",
  "status of this memo",
  "copyright notice",
  "table of contents",
  "acknowledgements",
  "acknowledgments",
  "references",
  "normative references",
  "informative references",
  "security considerations",
  "iana considerations",
  "author's address",
  "authors' addresses",
  "full copyright statement",
  "intellectual property statement",
]);

const MASTHEAD_PREFIX_RE =
  /^(?:Network Working Group|Internet Engineering Task Force|Independent Submission|Internet Research Task Force|Request for Comments:|Category:|Obsoletes:|Updates:|BCP:|STD:|FYI:|ISSN:|Internet-Draft|Intended status:|Expires:|Work in Progress)\b/iu;

const PAGE_FOOTER_RE = /^\S.*\s+\[Page\s+\d+\]\s*$/u;
const PAGE_HEADER_RE =
  /^(?:RFC\s+\d+|Internet-Draft)\s+.*\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}\s*$/iu;

const TOKEN_START = "\uE000L";
const TOKEN_END = "\uE001";
const HEADING_MARKER_RE = /^\s*\uE000H([1-6])\uE001(.*)$/u;

type RfcLink = { href?: string; anchor?: string; label: string };
type LinkStore = {
  byToken: Map<string, RfcLink>;
  nextId: number;
};

function stripLinkTokensToLabel(text: string, links: LinkStore): string {
  return text.replace(
    /\uE000L(\d+)\uE001/gu,
    (_m, id: string) => links.byToken.get(`${TOKEN_START}${id}${TOKEN_END}`)?.label ?? "",
  );
}

function resolveRfcHref(rawHref: string, baseUri: string): string | undefined {
  const trimmed = rawHref.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const resolved = new URL(trimmed, baseUri);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

function renderTextWithLinks(
  text: string,
  links: LinkStore,
  anchors: ReadonlySet<string>,
  autoLink: boolean,
): string {
  const parts: string[] = [];
  const tokenRe = /\uE000L(\d+)\uE001/gu;
  let cursor = 0;
  const appendPlain = (segment: string) => {
    if (!autoLink) {
      parts.push(escapeHtml(segment));
      return;
    }
    const pattern =
      /(https?:\/\/[^\s<>()[\]"']+[A-Za-z0-9/+=_-])|(\[RFC\s*(\d{1,5})\])|\b(Section\s+(\d+(?:\.\d+)*))/giu;
    let last = 0;
    for (const match of segment.matchAll(pattern)) {
      const start = match.index ?? 0;
      parts.push(escapeHtml(segment.slice(last, start)));
      if (match[1]) {
        const url = match[1];
        parts.push(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
      } else if (match[2] && match[3]) {
        const num = match[3];
        parts.push(
          `<a href="https://www.rfc-editor.org/rfc/rfc${num}">${escapeHtml(match[2])}</a>`,
        );
      } else if (match[4] && match[5]) {
        const id = `section-${match[5]}`;
        if (anchors.has(id)) {
          parts.push(`<a href="#${escapeHtml(id)}">${escapeHtml(match[4])}</a>`);
        } else {
          parts.push(escapeHtml(match[4]));
        }
      }
      last = start + match[0].length;
    }
    parts.push(escapeHtml(segment.slice(last)));
  };

  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    appendPlain(text.slice(cursor, start));
    const entry = links.byToken.get(match[0]);
    const id = entry?.anchor ? ` id="${escapeHtml(entry.anchor)}"` : "";
    if (entry?.href) {
      parts.push(`<a${id} href="${escapeHtml(entry.href)}">${escapeHtml(entry.label)}</a>`);
    } else if (entry?.anchor) {
      parts.push(`<span${id}>${escapeHtml(entry.label)}</span>`);
    }
    cursor = start + match[0].length;
  }
  appendPlain(text.slice(cursor));
  return parts.join("");
}

function sectionAnchorOf(headingText: string): string | undefined {
  const numMatch = /^(\d+(?:\.\d+)*)\.?\s+/u.exec(headingText);
  if (numMatch?.[1]) return `section-${numMatch[1]}`;
  const appMatch = /^(?:Appendix\s+([A-Z](?:\.\d+)*)|([A-Z](?:\.\d+)+)|([A-Z])\.)\.?\s+/u.exec(headingText);
  const appId = appMatch?.[1] ?? appMatch?.[2] ?? appMatch?.[3];
  if (appId) return `appendix-${appId}`;
  const lower = headingText.toLowerCase();
  if (lower === "abstract") return "abstract";
  if (lower === "normative references") return "normative-references";
  if (lower === "informative references") return "informative-references";
  if (lower === "author's address" || lower === "authors' addresses") return "authors-address";
  if (WELL_KNOWN_HEADINGS.has(lower)) {
    return lower.replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
  }
  return undefined;
}

function extractMastheadMeta(
  lines: readonly string[],
  links: LinkStore,
): {
  bodyStartIndex: number;
  byline?: string;
  publishedAt?: string;
  rfcNumber?: string;
  title?: string;
} {
  let cursor = 0;
  while (cursor < lines.length && !stripLinkTokensToLabel(lines[cursor]!, links).trim()) {
    cursor += 1;
  }

  const mastheadLines: string[] = [];
  while (cursor < lines.length) {
    const raw = lines[cursor]!;
    const line = stripLinkTokensToLabel(raw, links);
    if (!line.trim()) break;
    if (HEADING_MARKER_RE.test(raw)) break;
    if (!MASTHEAD_PREFIX_RE.test(line.trim()) && mastheadLines.length === 0) break;
    if (mastheadLines.length > 0 && !/^\S/u.test(line) && !/ {3,}\S/u.test(line)) break;
    mastheadLines.push(line);
    cursor += 1;
  }

  let rfcNumber: string | undefined;
  let publishedAt: string | undefined;
  const authorCandidates: string[] = [];
  for (const line of mastheadLines) {
    const rfcMatch = /Request for Comments:\s*(\d+)/iu.exec(line);
    if (rfcMatch?.[1]) rfcNumber = rfcMatch[1];
    const columns = line.trim().split(/\s{3,}/u);
    if (columns.length >= 2) {
      const right = columns.at(-1)!.trim();
      const dateMatch = normalizeRfcDate(right);
      if (dateMatch && !publishedAt) {
        publishedAt = dateMatch;
      } else if (
        !/^(?:RFC|BCP|STD|FYI|ISSN|Category|Obsoletes|Updates|Intended|Expires|Work)\b/iu.test(
          right,
        ) &&
        !/\b(?:University|Corporation|Mozilla|Google|Microsoft|Apple|Cisco|Cloudflare|Inc\.?|Ltd\.?|Labs?|Networks?|Systems?)\b/iu.test(
          right,
        ) &&
        /^[A-Z]\.\s*[A-Za-z]/u.test(right)
      ) {
        authorCandidates.push(right);
      }
    }
  }

  while (cursor < lines.length && !stripLinkTokensToLabel(lines[cursor]!, links).trim()) {
    cursor += 1;
  }

  let title: string | undefined;
  const titleLines: string[] = [];
  if (cursor < lines.length) {
    const firstMarker = HEADING_MARKER_RE.exec(lines[cursor]!);
    if (firstMarker && firstMarker[1] === "1") {
      while (cursor < lines.length) {
        const marker = HEADING_MARKER_RE.exec(lines[cursor]!);
        if (!marker || marker[1] !== "1") break;
        const part = stripLinkTokensToLabel(marker[2]!, links).trim();
        if (part) titleLines.push(part);
        cursor += 1;
      }
      if (titleLines.length) title = titleLines.join(" ");
    } else if (mastheadLines.length > 0) {
      while (cursor < lines.length) {
        const raw = stripLinkTokensToLabel(lines[cursor]!, links);
        if (!raw.trim()) break;
        if (!raw.startsWith("   ") && WELL_KNOWN_HEADINGS.has(raw.trim().toLowerCase())) break;
        titleLines.push(raw.trim());
        cursor += 1;
      }
      if (titleLines.length) title = titleLines.join(" ");
    }
  }

  return {
    bodyStartIndex: cursor,
    byline: uniqueJoined(authorCandidates),
    publishedAt,
    rfcNumber,
    title: cleanRfcTitle(title, rfcNumber),
  };
}

// Legacy RFCs print ABNF in the same <pre> as prose. A production can be
// followed by aligned continuations and comments, even across blank lines.
function isAbnfBlock(lines: readonly string[], mentionsAbnf: boolean): boolean {
  // A rule name, = or =/, then the start of an element or repetition.
  // Exclude e.g. arithmetic assignments even in documents mentioning ABNF.
  const rule = /^(\s*)[a-z][a-z0-9-]*\s*=\/?\s*\d*(?=[a-z"%*\[(<;])/iu;
  const first = rule.exec(lines[0]!);
  if (!first) return false;
  if (!mentionsAbnf && !lines.some((line) => /%[xbd][0-9a-f]|=\/|\b(?:CRLF|DQUOTE|WSP)\b/iu.test(line))) return false;
  const indent = first[1]!.length;
  return lines.every((line) => rule.test(line) || /^\s*;/u.test(line) || line.search(/\S/u) > indent);
}

// CRLF is literal notation in a record example, but can also be the last
// word on a wrapped line of prose. Require record structure as well.
function isRecordExample(lines: readonly string[], afterExample: boolean): boolean {
  if (!lines.every((line) => /^\s/u.test(line))) return false;
  const marked = lines.length > 1 && lines.slice(0, -1).every((line) => /\sCRLF$/u.test(line));
  if (marked) return lines.some((line) => /\S,\S/u.test(line));
  return afterExample && lines.every((line) => /^\s+[^,\s]+,\S+(?:\s+CRLF)?$/u.test(line));
}

function isArtworkBlock(lines: readonly string[]): boolean {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (!nonEmpty.length) return false;
  if (
    nonEmpty.some(
      (line) =>
        /^\s*\+[-=+]{3,}\+/u.test(line) ||
        /^\s*\|.*\|\s*$/u.test(line) ||
        /^\s*[-=+]{5,}\s*$/u.test(line),
    )
  ) {
    return true;
  }
  const minIndent = nonEmpty.reduce((min, line) => Math.min(min, line.search(/\S/u)), Infinity);
  const stripped = nonEmpty.map((line) => line.slice(minIndent));

  let columnGapLines = 0;
  let arrowLines = 0;
  let syntaxLines = 0;
  let hasBraceOpen = false;
  let hasBraceClose = false;
  let hasBnf = false;

  for (const line of stripped) {
    if (/\S {3,}\S/u.test(line)) columnGapLines += 1;
    if (/<--|-->|==>|\/\\|\\\//u.test(line)) arrowLines += 1;
    if (/[;{}]/u.test(line)) syntaxLines += 1;
    if (line.includes("{")) hasBraceOpen = true;
    if (line.includes("}")) hasBraceClose = true;
    if (line.includes("::=")) hasBnf = true;
  }
  if (hasBnf || (hasBraceOpen && hasBraceClose && syntaxLines >= 2)) return true;
  if (arrowLines >= 2) return true;
  if (columnGapLines >= 2 && columnGapLines >= nonEmpty.length * 0.4) return true;
  if (stripped.length >= 2 && stripped.filter((l) => /;\s*$/u.test(l)).length >= 2) return true;
  return false;
}

function dedentLines(lines: readonly string[]): string[] {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (!nonEmpty.length) return [];
  const minIndent = nonEmpty.reduce((min, line) => Math.min(min, line.search(/\S/u)), Infinity);
  return lines.map((line) => (line.length >= minIndent ? line.slice(minIndent) : "")).map((line) => line.trimEnd());
}

function parsePlainHeading(
  plainLine: string,
): { depth: number; rest?: string; title: string } | undefined {
  if (!plainLine.trim() || /^\s/u.test(plainLine)) return undefined;
  const trimmed = plainLine.trim();

  // RFC 2119 style run-in heading: "1. MUST   This word, or the terms..."
  const runIn = /^(\d+(?:\.\d+)*\.)\s+([A-Z][A-Z0-9 -]{1,24}?)\s{2,}(.+)$/u.exec(trimmed);
  if (runIn) {
    const depth = Math.min(6, 1 + runIn[1]!.split(".").filter(Boolean).length);
    return { depth, rest: runIn[3]!.trim(), title: `${runIn[1]} ${runIn[2]!.trim()}` };
  }

  if (WELL_KNOWN_HEADINGS.has(trimmed.toLowerCase())) {
    const isSubRef =
      trimmed.toLowerCase() === "normative references" ||
      trimmed.toLowerCase() === "informative references";
    return { depth: isSubRef ? 3 : 2, title: trimmed };
  }

  const numbered = /^(\d+(?:\.\d+)*)\.?\s{1,4}([A-Z][^\n]{1,92})$/u.exec(trimmed);
  if (numbered && !/\.$/u.test(numbered[2]!) && !/\.{4,}/u.test(numbered[2]!)) {
    const depth = Math.min(6, 1 + numbered[1]!.split(".").length);
    return { depth, title: `${numbered[1]}. ${numbered[2]!.trim()}` };
  }

  const appendix = /^(Appendix\s+[A-Z]|[A-Z](?:\.\d+)+)\.?\s{1,4}([A-Z][^\n]{1,92})$/u.exec(trimmed);
  if (appendix && !/\.$/u.test(appendix[2]!) && !/\.{4,}/u.test(appendix[2]!)) {
    const depth = appendix[1]!.includes(".") ? 3 : 2;
    return { depth, title: `${appendix[1]}. ${appendix[2]!.trim()}` };
  }

  return undefined;
}

function joinWrappedProse(lines: readonly string[]): string {
  return lines
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/[ \t]+/gu, " ");
}

function convertRfcLinesToHtml(
  rawLines: readonly string[],
  links: LinkStore,
): {
  byline?: string;
  html: string;
  publishedAt?: string;
  rfcNumber?: string;
  title?: string;
} {
  // Strip page headers/footers and collapse runs of blank lines left at page seams.
  const cleanedLines: string[] = [];
  let mentionsAbnf = false;
  for (const raw of rawLines) {
    const line = raw.replace(/\f/gu, "").trimEnd();
    const plain = stripLinkTokensToLabel(line, links);
    if (PAGE_FOOTER_RE.test(plain) || PAGE_HEADER_RE.test(plain)) continue;
    mentionsAbnf ||= /\bABNF\b/iu.test(plain);
    cleanedLines.push(line);
  }

  const masthead = extractMastheadMeta(cleanedLines, links);
  const bodyLines = cleanedLines.slice(masthead.bodyStartIndex);

  type Block =
    | { anchor?: string; depth: number; kind: "heading"; raw: string; title: string }
    | { kind: "paragraph"; lines: string[]; indent: number }
    | { kind: "pre"; format: "abnf" | "example" | "artwork"; lines: string[] }
    | { kind: "list"; ordered: boolean; items: string[] }
    | { kind: "references"; entries: { id: string; label: string; lines: string[] }[] }
    | { kind: "address"; lines: string[] };

  const blocks: Block[] = [];
  const pageStarts = new Map<number, string>();
  const anchors = new Set<string>();
  let inToc = false;
  let inReferences = false;
  let inAddress = false;
  let index = 0;

  const isTocLine = (plain: string) =>
    /(?:\.\s*){4}\d*$/u.test(plain.trimEnd()) ||
    /^\s*(?:Appendix\s+[A-Z]|[A-Z](?:\.\d+)*|\d+(?:\.\d+)*)\.?\s+.+\s+\d+\s*$/u.test(plain);

  while (index < bodyLines.length) {
    const rawLine = bodyLines[index]!;
    const plainLine = stripLinkTokensToLabel(rawLine, links);
    if (!plainLine.trim()) {
      const page = links.byToken.get(rawLine.trim())?.anchor;
      if (page) pageStarts.set(blocks.length, page);
      index += 1;
      continue;
    }

    const marker = HEADING_MARKER_RE.exec(rawLine);
    let heading: { depth: number; rest?: string; title: string } | undefined;
    if (marker) {
      const title = stripLinkTokensToLabel(marker[2]!, links).trim();
      const depth = Math.max(2, Number(marker[1]));
      heading = { depth, title };
    } else {
      heading = parsePlainHeading(plainLine);
    }

    if (heading) {
      const lower = heading.title.toLowerCase();
      if (lower === "table of contents") {
        inToc = true;
        index += 1;
        continue;
      }
      if (inToc) {
        if (marker || lower === "abstract" || !isTocLine(plainLine)) {
          inToc = false;
        } else {
          index += 1;
          continue;
        }
      }
      inReferences = /\breferences$/iu.test(lower);
      inAddress = lower === "author's address" || lower === "authors' addresses";
      const anchor = sectionAnchorOf(heading.title);
      if (anchor) anchors.add(anchor);
      blocks.push({ anchor, depth: heading.depth, kind: "heading", raw: heading.title, title: heading.title });
      index += 1;
      if (heading.rest) {
        const restLines = [heading.rest];
        while (index < bodyLines.length) {
          const nextRaw = bodyLines[index]!;
          const nextPlain = stripLinkTokensToLabel(nextRaw, links);
          if (!nextPlain.trim() || HEADING_MARKER_RE.test(nextRaw) || parsePlainHeading(nextPlain)) break;
          restLines.push(nextRaw);
          index += 1;
        }
        blocks.push({ indent: 3, kind: "paragraph", lines: restLines });
      }
      continue;
    }

    if (inToc) {
      if (isTocLine(plainLine)) {
        index += 1;
        continue;
      }
      inToc = false;
    }

    const group: string[] = [];
    while (index < bodyLines.length) {
      const curRaw = bodyLines[index]!;
      const curPlain = stripLinkTokensToLabel(curRaw, links);
      if (!curPlain.trim()) break;
      if (group.length > 0 && (HEADING_MARKER_RE.test(curRaw) || parsePlainHeading(curPlain))) break;
      group.push(curRaw);
      index += 1;
    }
    if (!group.length) continue;

    if (inAddress) {
      blocks.push({ kind: "address", lines: group });
      continue;
    }

    // Preserve real page destinations on the next retained block, without
    // manufacturing text or allowing a merge to swallow the destination.
    const prev = pageStarts.has(blocks.length) ? undefined : blocks.at(-1);
    if (inReferences) {
      const plainFirst = stripLinkTokensToLabel(group[0]!, links);
      const refMatch = /^\s{0,6}\[([^\]]+)\](?:\s+(.+))?$/u.exec(plainFirst);
      if (refMatch && (refMatch[2] || group.length > 1)) {
        const rawFirst = group[0]!;
        const afterBracket = rawFirst.indexOf("]") + 1;
        const firstBody = rawFirst.slice(afterBracket).trimStart();
        const label = refMatch[1]!.trim();
        const token = rawFirst.slice(rawFirst.indexOf("[") + 1, afterBracket - 1);
        const id = links.byToken.get(token)?.anchor ?? `ref-${label.replace(/[^A-Za-z0-9._-]+/gu, "-")}`;
        anchors.add(id);
        const entries = [{ id, label, lines: [firstBody, ...group.slice(1)] }];
        if (prev?.kind === "references") {
          prev.entries.push(...entries);
        } else {
          blocks.push({ kind: "references", entries });
        }
        continue;
      }
    }

    const plainGroup = group.map((line) => stripLinkTokensToLabel(line, links));
    const previousAbnf = prev?.kind === "pre" && prev.format === "abnf";
    if (isAbnfBlock(plainGroup, mentionsAbnf || previousAbnf) ||
        (previousAbnf && plainGroup.every((line) => /^\s*;/u.test(line)))) {
      if (previousAbnf) {
        prev.lines.push("");
        for (const line of group) prev.lines.push(line);
      } else {
        blocks.push({ kind: "pre", format: "abnf", lines: group });
      }
      continue;
    }
    const afterExample = prev?.kind === "paragraph" && /\bexample:\s*$/iu.test(prev.lines.at(-1)!);
    const record = isRecordExample(plainGroup, afterExample);
    if (record || isArtworkBlock(plainGroup)) {
      blocks.push({ kind: "pre", format: record ? "example" : "artwork", lines: group });
      continue;
    }

    // Check bullet or numbered lists within the group
    const bulletRe = /^\s{2,6}(?:[-*]|o)\s{1,3}(.+)$/u;
    if (bulletRe.test(plainGroup[0]!)) {
      const items: string[] = [];
      for (let i = 0; i < group.length; i += 1) {
        const plain = plainGroup[i]!;
        const m = bulletRe.exec(plain);
        if (m) {
          const rawItem = group[i]!.replace(/^\s{2,6}(?:[-*]|o)\s{1,3}/u, "");
          items.push(rawItem.trim());
        } else if (items.length) {
          items[items.length - 1] += ` ${group[i]!.trim()}`;
        }
      }
      if (items.length) {
        blocks.push({ kind: "list", ordered: false, items });
        continue;
      }
    }

    const indent = /^\s*/u.exec(plainGroup[0]!)![0].length;
    blocks.push({ indent, kind: "paragraph", lines: group });
  }

  const parts: string[] = [];
  for (const [i, block] of blocks.entries()) {
    const page = pageStarts.get(i);
    if (page) parts.push(`<div id="${escapeHtml(page)}">`);
    switch (block.kind) {
      case "heading": {
        const idAttr = block.anchor ? ` id="${escapeHtml(block.anchor)}"` : "";
        parts.push(`<h${block.depth}${idAttr}>${escapeHtml(block.title)}</h${block.depth}>`);
        break;
      }
      case "pre": {
        const rendered = dedentLines(block.lines)
          .map((line) => renderTextWithLinks(line, links, anchors, false))
          .join("\n");
        const attr = block.format === "abnf" ? ' data-language="abnf"'
          : block.format === "artwork" ? ' data-meta="artwork"' : "";
        parts.push(`<pre${attr}>${rendered}</pre>`);
        break;
      }
      case "references": {
        const items = block.entries
          .map((entry) => {
            const body = renderTextWithLinks(joinWrappedProse(entry.lines), links, anchors, true);
            return `<dt id="${escapeHtml(entry.id)}">[${escapeHtml(entry.label)}]</dt><dd><p>${body}</p></dd>`;
          })
          .join("");
        parts.push(`<dl class="references">${items}</dl>`);
        break;
      }
      case "address": {
        const rendered = block.lines
          .map((line) => renderTextWithLinks(line.trim(), links, anchors, true))
          .join("<br>");
        parts.push(`<p>${rendered}</p>`);
        break;
      }
      case "list": {
        const tag = block.ordered ? "ol" : "ul";
        const items = block.items
          .map((item) => `<li><p>${renderTextWithLinks(item, links, anchors, true)}</p></li>`)
          .join("");
        parts.push(`<${tag}>${items}</${tag}>`);
        break;
      }
      case "paragraph": {
        const rendered = renderTextWithLinks(joinWrappedProse(block.lines), links, anchors, true);
        if (block.indent >= 6) {
          parts.push(`<blockquote><p>${rendered}</p></blockquote>`);
        } else {
          parts.push(`<p>${rendered}</p>`);
        }
        break;
      }
    }
    if (page) parts.push("</div>");
  }

  return {
    byline: masthead.byline,
    html: `<article data-source-format="rfcmarkup">${parts.join("\n")}</article>`,
    publishedAt: masthead.publishedAt,
    rfcNumber: masthead.rfcNumber,
    title: masthead.title,
  };
}

function extractLinesFromRfcMarkupPre(
  preElements: readonly Element[],
  baseUri: string,
): { lines: string[]; links: LinkStore } {
  const links: LinkStore = { byToken: new Map(), nextId: 0 };
  const chunks: string[] = [];
  const store = (entry: RfcLink) => {
    const token = `${TOKEN_START}${links.nextId++}${TOKEN_END}`;
    links.byToken.set(token, entry);
    return token;
  };

  const walk = (node: Node): string => {
    if (node.nodeType === 3) return node.nodeValue ?? "";
    if (node.nodeType !== 1) return "";
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === "br") return "\n";
    if (el.classList.contains("grey") || el.classList.contains("noprint")) return "";
    const anchor = el.getAttribute("id") || el.getAttribute("name") || undefined;
    if ((tag === "span" || tag === "a") && !el.hasAttribute("href") && anchor && /^page-\d+$/iu.test(anchor)) {
      return `\n${store({ anchor, label: "" })}\n${Array.from(el.childNodes, walk).join("")}`;
    }
    if (tag === "span" && /^h([1-6])$/iu.test(el.getAttribute("class") ?? "")) {
      const level = el.getAttribute("class")!.slice(1);
      const clone = el.cloneNode(true) as Element;
      clone.querySelectorAll("a.selflink").forEach((a) => {
        const frag = el.ownerDocument.createTextNode(a.textContent ?? "");
        a.replaceWith(frag);
      });
      const text = (clone.textContent ?? "").replace(/\s+/gu, " ").trim();
      return `\uE000H${level}\uE001${text}\n`;
    }
    if (tag === "a") {
      if (el.classList.contains("selflink")) return el.textContent ?? "";
      const label = el.textContent ?? "";
      const href = resolveRfcHref(el.getAttribute("href") ?? "", baseUri);
      if ((href || anchor) && label) return store({ href, anchor, label });
      return label;
    }
    return Array.from(el.childNodes, walk).join("");
  };

  for (const pre of preElements) {
    chunks.push(walk(pre));
  }
  return {
    lines: chunks.join("\n").replace(/\r\n?/gu, "\n").split("\n"),
    links,
  };
}

export function isPlainTextRfc(text: string): boolean {
  const head = text.slice(0, 4000).split(/\r?\n/u).slice(0, 80).join("\n");
  const hasRfcMarker =
    /Request for Comments:\s*\d+/iu.test(head) ||
    (/\bInternet-Draft\b/iu.test(head) && /\bExpires:/iu.test(head));
  if (!hasRfcMarker) return false;
  return /\b(?:Category|BCP|STD|FYI|ISSN|Intended status|Obsoletes|Updates|Network Working Group|Internet Engineering Task Force)\b|Status of [Tt]his Memo/iu.test(
    head,
  );
}

export function convertRfcPlainText(text: string): {
  byline?: string;
  html: string;
  publishedAt?: string;
  title?: string;
} {
  const links: LinkStore = { byToken: new Map(), nextId: 0 };
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  return convertRfcLinesToHtml(lines, links);
}

export const rfcMarkupAdapter: ArticlePlatformExtractor = {
  key: RFC_MARKUP_KEY,
  version: "1",
  apply({ document, source }) {
    let pres: Element[] = [];
    let pathRfcNumber: string | undefined;

    if (DATATRACKER_HOSTS.has(source.host)) {
      const m = /^\/doc\/html\/(?:rfc(\d+)|draft-[a-z0-9-]+)$/iu.exec(source.pathname);
      if (!m) return undefined;
      pathRfcNumber = m[1];
      pres = Array.from(document.querySelectorAll(".rfcmarkup pre"));
    } else if (RFC_EDITOR_HOSTS.has(source.host)) {
      const rfcMatch = /^\/rfc\/rfc(\d+)\.html?$/iu.exec(source.pathname);
      const infoMatch = /^\/info\/rfc(\d+)\/?$/iu.exec(source.pathname);
      if (rfcMatch) {
        if (
          document
            .querySelector('meta[name="generator"]')
            ?.getAttribute("content")
            ?.trim()
            .startsWith("xml2rfc ")
        ) {
          return undefined;
        }
        pathRfcNumber = rfcMatch[1];
        pres = Array.from(document.querySelectorAll("pre"));
      } else if (infoMatch) {
        pathRfcNumber = infoMatch[1];
        pres = Array.from(document.querySelectorAll("#rfc-content.rfc-content-type-plaintext pre"));
      } else {
        return undefined;
      }
    } else {
      return undefined;
    }

    if (!pres.length) return undefined;
    const firstText = pres[0]?.textContent?.slice(0, 2000) ?? "";
    if (!/Request for Comments:\s*\d+|\bInternet-Draft\b/iu.test(firstText)) return undefined;

    const extracted = extractLinesFromRfcMarkupPre(pres, source.toString());
    const converted = convertRfcLinesToHtml(extracted.lines, extracted.links);
    const title = converted.title ?? cleanRfcTitle(document.title, pathRfcNumber ?? converted.rfcNumber);

    return {
      key: RFC_MARKUP_KEY,
      version: "1",
      skipTailPrune: true,
      ...(title ? { title } : {}),
      ...(converted.byline ? { byline: converted.byline } : {}),
      ...(converted.publishedAt ? { publishedAt: converted.publishedAt } : {}),
      content: converted.html,
    };
  },
};
