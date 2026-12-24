import { parseHTML } from "linkedom";

import type { DocumentLike } from "./types";

export function normalizedOptionalString(value: string | null | undefined, maxLength: number) {
  const normalized = value?.replace(/\s+/gu, " ").trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}

export function normalizedPublishedAt(value: string | null | undefined) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}

export function normalizedDirection(value: string | null | undefined) {
  const normalized = value?.trim().toLowerCase();
  return normalized === "ltr" || normalized === "rtl" ? normalized : undefined;
}

export type StructuredDataMetadata = { author?: string; datePublished?: string };

function authorName(value: unknown): string | undefined {
  if (typeof value === "string") return normalizedOptionalString(value, 200);
  if (Array.isArray(value)) {
    const names = value.map(authorName).filter((name): name is string => !!name);
    return names.length ? names.slice(0, 5).join(", ") : undefined;
  }
  if (value && typeof value === "object") {
    return normalizedOptionalString((value as { name?: unknown }).name as string | undefined, 200);
  }
  return undefined;
}

/** JSON-LD is the one place most CMSs (WordPress, Ghost, Substack, Medium) state the date and author reliably. */
export function structuredDataMetadata(document: DocumentLike): StructuredDataMetadata {
  const ARTICLE_TYPES =
    /Article|BlogPosting|NewsArticle|TechArticle|ScholarlyArticle|Report|WebPage|SocialMediaPosting/;
  const found: StructuredDataMetadata = {};
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || depth > 4) return;
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    const record = value as Record<string, unknown>;
    if (Array.isArray(record["@graph"])) visit(record["@graph"], depth + 1);
    const type = Array.isArray(record["@type"])
      ? record["@type"].join(" ")
      : String(record["@type"] ?? "");
    if (!ARTICLE_TYPES.test(type)) return;
    if (!found.datePublished && typeof record.datePublished === "string") {
      found.datePublished = record.datePublished;
    }
    if (!found.author) found.author = authorName(record.author);
  };
  for (const script of document.querySelectorAll("script[type='application/ld+json']")) {
    const text = script.textContent?.trim();
    if (!text || text.length > 200_000) continue;
    try {
      visit(JSON.parse(text), 0);
    } catch {
      /* malformed JSON-LD is common and carries no article data */
    }
    if (found.datePublished && found.author) break;
  }
  return found;
}

export function publishedAtFromUrlOrText(source: string, text: string) {
  const fromUrl = publishedAtFromUrl(source);
  const fromText = publishedAtFromText(text);
  if (!fromUrl) return fromText;
  if (!fromText) return fromUrl;
  const urlHasDay =
    /\/(?:19|20)\d{2}[/-](?:0[1-9]|1[0-2])[/-](?:0[1-9]|[12]\d|3[01])(?:\/|$|-)/u.test(
      new URL(source).pathname,
    ) || /\/(?:19|20)\d{2}\/[A-Z][a-z]{2}\/\d{1,2}\//u.test(new URL(source).pathname);
  if (urlHasDay) return fromUrl;
  return fromText.slice(0, 7) === fromUrl.slice(0, 7) ? fromText : fromUrl;
}

function publishedAtFromUrl(source: string): string | undefined {
  const path = new URL(source).pathname;
  const numeric =
    /\/((?:19|20)\d{2})[/-](0[1-9]|1[0-2])(?:[/-](0[1-9]|[12]\d|3[01]))?(?:\/|$|-)/u.exec(path);
  if (numeric) {
    const [, year, month, day] = numeric;
    return normalizedPublishedAt(`${year}-${month}-${day ?? "01"}T00:00:00Z`);
  }
  const named =
    /\/((?:19|20)\d{2})\/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\/(\d{1,2})\//u.exec(
      path,
    );
  if (!named) return undefined;
  const [, year, monthName, day] = named;
  const month =
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(
      monthName!,
    ) + 1;
  return normalizedPublishedAt(
    `${year}-${String(month).padStart(2, "0")}-${day!.padStart(2, "0")}T00:00:00Z`,
  );
}

const MONTHS = [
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
const LEADING_TEXT_CHARACTERS = 4000;
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);
const IN_WORD_TAGS = new Set([
  "abbr",
  "b",
  "code",
  "em",
  "i",
  "mark",
  "q",
  "s",
  "small",
  "strong",
  "sub",
  "sup",
  "u",
  "wbr",
]);

const SKIP_LEADING_TEXT_TAGS = new Set(["script", "style", "noscript", "nav", "footer"]);

function shouldSkipLeadingElement(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (SKIP_LEADING_TEXT_TAGS.has(tag)) return true;
  if (element.getAttribute("role") === "navigation") return true;
  return (element.getAttribute("class") ?? "").includes("comment");
}

function separatedText(root: Node, limit: number) {
  const parts: string[] = [];
  let length = 0;
  const visit = (node: Node) => {
    if (length > limit) return;
    if (node.nodeType === 3) {
      const text = node.textContent ?? "";
      parts.push(text);
      length += text.length;
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (shouldSkipLeadingElement(element)) return;
    const tag = element.tagName.toLowerCase();
    const separator = BLOCK_TAGS.has(tag) ? "\n" : IN_WORD_TAGS.has(tag) ? "" : " ";
    parts.push(separator);
    for (const child of Array.from(element.childNodes)) visit(child);
    parts.push(separator);
  };
  visit(root);
  return parts.join("");
}

export function leadingText(document: DocumentLike) {
  const text = (document.body ? separatedText(document.body, LEADING_TEXT_CHARACTERS * 2) : "")
    .replace(/[ \t]+/gu, " ")
    .replace(/ ?\n[\s]*/gu, "\n")
    .trim();
  return text.slice(0, LEADING_TEXT_CHARACTERS);
}

export function timeDatetime(document: DocumentLike) {
  for (const time of Array.from(document.querySelectorAll("time"))) {
    if (time.closest("[class*='comment'], [id*='comment']")) continue;
    const value = time.getAttribute("datetime") ?? time.getAttribute("dateTime");
    if (value?.trim()) return value;
  }
  return undefined;
}

export function declaredPublishedAt(
  candidates: readonly (string | null | undefined)[],
  shown: string | undefined,
) {
  const dates = candidates
    .map(normalizedPublishedAt)
    .filter((date): date is string => date !== undefined);
  const shownDay = shown ? Date.parse(shown.slice(0, 10)) : Number.NaN;
  const onShownDay = Number.isFinite(shownDay)
    ? dates.find((date) => Math.abs(Date.parse(date.slice(0, 10)) - shownDay) <= 86_400_000)
    : undefined;
  return onShownDay ?? dates[0];
}

function monthNumber(name: string) {
  const index = MONTHS.findIndex((month) => month.startsWith(name.toLowerCase().slice(0, 3)));
  return index >= 0 ? index + 1 : undefined;
}

export function publishedAtFromText(text: string): string | undefined {
  // Ignore the IETF Trust copyright boilerplate date ("...before November 10, 2008").
  const scrubbed = text.replace(
    /published or made publicly available before\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(?:19|20)\d{2}/giu,
    " ",
  );
  const cjk = /((?:19|20)\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/u.exec(scrubbed);
  if (cjk) {
    return normalizedPublishedAt(
      `${cjk[1]}-${cjk[2]!.padStart(2, "0")}-${cjk[3]!.padStart(2, "0")}T00:00:00Z`,
    );
  }
  const iso = /\b((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/u.exec(scrubbed);
  if (iso) return normalizedPublishedAt(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`);
  const mdy =
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+((?:19|20)\d{2})\b/u.exec(
      scrubbed,
    );
  if (mdy) {
    const month = monthNumber(mdy[1]!);
    if (month) {
      return normalizedPublishedAt(
        `${mdy[3]}-${String(month).padStart(2, "0")}-${mdy[2]!.padStart(2, "0")}T00:00:00Z`,
      );
    }
  }
  const dmy =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?\s+((?:19|20)\d{2})\b/u.exec(
      scrubbed,
    );
  if (dmy) {
    const month = monthNumber(dmy[2]!);
    if (month) {
      return normalizedPublishedAt(
        `${dmy[3]}-${String(month).padStart(2, "0")}-${dmy[1]!.padStart(2, "0")}T00:00:00Z`,
      );
    }
  }
  const monthYear =
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+((?:19|20)\d{2})\b/u.exec(
      scrubbed.slice(0, 300),
    );
  if (monthYear) {
    const month = monthNumber(monthYear[1]!);
    if (month) {
      return normalizedPublishedAt(`${monthYear[2]}-${String(month).padStart(2, "0")}-01T00:00:00Z`);
    }
  }
  return undefined;
}

export function bylineFromText(text: string): string | undefined {
  const head = text.slice(0, 2500);
  const labelled =
    /(?:^|\n|\d{4}\s*|[·•|]\s*)(?:by|written by|posted by|author|作者)[\s:：]+([^\n|·•—–]{2,60}?)\s*(?:\n|$|\s{2,}|[·•|])/iu.exec(
      head,
    );
  if (labelled) return cleanByline(labelled[1]);
  const afterDate =
    /(?:\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2},? \d{4}|\d{4}-\d{2}-\d{2})\s*[·•|—–-]\s*([A-Z][^\n·•|]{2,50}?)\s*(?:\n|$|[·•|])/u.exec(
      head,
    );
  if (afterDate && !/min read|comments?|share|tweet|\d/iu.test(afterDate[1]!)) {
    return cleanByline(afterDate[1]);
  }
  return undefined;
}

const NOT_THE_ARTICLE_AUTHOR = "[class*='comment'], [id*='comment'], footer, nav";

export function bylineFromMarkup(document: DocumentLike): string | undefined {
  const paperAuthors = latexmlAuthors(document);
  if (paperAuthors) return paperAuthors;
  for (const selector of [
    "a[rel~='author']",
    "[itemprop~='author'] [itemprop~='name']",
    "[itemprop~='author']",
    ".author-name",
    ".byline .author",
    "[class~='byline'] a",
    "[class~='byline']",
    "[class~='author']",
    "[class*='post-author']",
    "[class*='author-name']",
  ]) {
    for (const element of Array.from(document.querySelectorAll(selector))) {
      if (element.closest(NOT_THE_ARTICLE_AUTHOR)) continue;
      const text = cleanByline(normalizedOptionalString(element.textContent, 160));
      if (text) return text;
    }
  }
  return avatarAuthorName(document);
}

function latexmlAuthors(document: DocumentLike) {
  const names = Array.from(document.querySelectorAll(".ltx_authors .ltx_personname")).flatMap(
    (element) => {
      const clean = element.cloneNode(true) as Element;
      clean
        .querySelectorAll(".ltx_note, .ltx_tag, .ltx_author_notes, .ltx_role_affiliation, sup")
        .forEach((n) => n.remove());
      const lines: string[] = [];
      for (const node of Array.from(clean.childNodes)) {
        if (node.nodeType === 1 && (node as Element).tagName.toLowerCase() === "br") break;
        lines.push(node.textContent ?? "");
      }
      const name = normalizedOptionalString(lines.join(""), 120);
      return name ? [name] : [];
    },
  );
  return names.length ? names.slice(0, 5).join(", ") : undefined;
}

function avatarAuthorName(document: DocumentLike) {
  for (const image of Array.from(document.querySelectorAll("[class*='author'] img[alt]"))) {
    if (image.closest(NOT_THE_ARTICLE_AUTHOR)) continue;
    const name = normalizedOptionalString(image.getAttribute("alt"), 120);
    const block = image.parentElement?.closest("[class*='author']");
    if (!name || !block || name.split(" ").length > 5) continue;
    if ((block.textContent ?? "").replace(/\s+/gu, " ").includes(name)) return cleanByline(name);
  }
  return undefined;
}

export function cleanByline(value: string | undefined) {
  if (!value) return undefined;
  const cleaned = value
    .replace(/^(by|author|posted by|written by|作者)[:：\s]+/iu, "")
    .replace(
      /[,\s]*(view all posts.*|all posts by.*|posted (on|in).*|\d{1,2}\s+\w+\s+\d{4}.*|\w+\s+\d{1,2},\s+\d{4}.*)$/iu,
      "",
    )
    .trim();
  return cleaned.length >= 2 && cleaned.length <= 120 && !/^(by|author)$/iu.test(cleaned)
    ? cleaned
    : undefined;
}

function headingOwnText(element: Element) {
  const clone = element.cloneNode(true) as Element;
  clone
    .querySelectorAll(
      "button, [role='button'], svg, [aria-hidden='true'], [class*='tooltip'], [class*='devsite-'], input, select",
    )
    .forEach((node) => node.remove());
  return normalizedOptionalString(clone.textContent, 500);
}

const MAX_TEXT_BEFORE_TITLE = 500;

function textLengthBefore(root: Node, target: Node, limit: number) {
  let count = 0;
  let reached = false;
  const visit = (node: Node) => {
    if (reached || count > limit) return;
    if (node === target) {
      reached = true;
      return;
    }
    if (node.nodeType === 3) {
      count += (node.textContent ?? "").replace(/\s+/gu, " ").trim().length;
      return;
    }
    for (const child of Array.from(node.childNodes)) visit(child);
  };
  visit(root);
  return count;
}

function lettersOnly(value: string) {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function headingStatesTitle(heading: string, declared: string) {
  const text = lettersOnly(heading);
  const name = lettersOnly(declared);
  return name.length > 0 && text.includes(name);
}

function isSectionH1(heading: Element, title: string, declared: readonly string[]) {
  if (declared.length === 0 || declared.some((name) => headingStatesTitle(title, name))) {
    return false;
  }
  const region = heading.closest("article, main, [role='main']") ?? heading.ownerDocument?.body;
  return (
    !!region && textLengthBefore(region, heading, MAX_TEXT_BEFORE_TITLE) > MAX_TEXT_BEFORE_TITLE
  );
}

export function preferredArticleTitle(document: DocumentLike, declared: readonly string[] = []) {
  for (const selector of ["article h1", "main h1", "[role='main'] h1", "h1"]) {
    for (const heading of Array.from(document.querySelectorAll(selector))) {
      const title = headingOwnText(heading);
      if (title && !isSectionH1(heading, title, declared)) return title;
    }
  }
  return undefined;
}

const TITLE_SEPARATOR = /\s+(?:\||–|—|-|·|»|::)\s+/u;
const SITE_WORDS =
  /\b(blog|log|weblog|magazine|journal|news|newsletter|home)\b|\.(com|net|io|org|dev|me|co|ai)\b/iu;

export function metaContent(document: DocumentLike, selectors: readonly string[]) {
  for (const selector of selectors) {
    const value = normalizedOptionalString(
      document.querySelector(selector)?.getAttribute("content"),
      500,
    );
    if (value) return value;
  }
  return undefined;
}

export function siteNames(document: DocumentLike, source: string) {
  const names = new Set<string>();
  const add = (value: string | null | undefined) => {
    const v = value?.replace(/\s+/gu, " ").trim().toLowerCase();
    if (v && v.length >= 2) names.add(v);
  };
  add(metaContent(document, ["meta[property='og:site_name']", "meta[name='application-name']"]));
  for (const selector of [
    "[class*='site-title']",
    "[class*='site-name']",
    "[class*='logo'] a",
    "#logo",
    ".brand",
    "a[rel~='home']",
  ]) {
    add(normalizedOptionalString(document.querySelector(selector)?.textContent, 120));
  }
  const page = new URL(source);
  for (const link of Array.from(document.querySelectorAll("a[href]")).slice(0, 200)) {
    const href = link.getAttribute("href") ?? "";
    let target: URL | undefined;
    try {
      target = new URL(href, source);
    } catch {
      continue;
    }
    if (target.origin !== page.origin) continue;
    if (target.pathname === page.pathname || target.hash || target.search) continue;
    const segments = target.pathname.split("/").filter(Boolean);
    if (segments.length === 0 || (segments.length === 1 && link.closest("h1"))) {
      add(normalizedOptionalString(link.textContent, 120));
    }
  }
  const host = new URL(source).hostname.replace(/^www\./u, "");
  add(host);
  add(host.split(".")[0]);
  return names;
}

function hostLabel(source: string) {
  return lettersOnly(new URL(source).hostname.replace(/^www\./u, "").split(".")[0] ?? "");
}

function stripTitleAnchors(value: string) {
  return value.replace(/[\s¶#🔗]+$/u, "").replace(/^[\s¶#🔗]+/u, "").trim();
}

function isNumberedIssue(value: string, label: string) {
  const letters = lettersOnly(value);
  return label.length >= 4 && letters.includes(label) && /^\d+$/u.test(letters.replace(label, ""));
}

function isSiteLike(value: string, names: ReadonlySet<string>, label: string) {
  const lower = value.toLowerCase();
  if (names.has(lower) || /^\d+$/u.test(value) || value.length < 3) return true;
  if (isNumberedIssue(value, label)) return false;
  const letters = lettersOnly(value);
  return label.length >= 6 && letters.length <= label.length + 8 && letters.includes(label);
}

function isSiteSide(part: string, names: ReadonlySet<string>, label: string) {
  if (names.has(part.toLowerCase())) return true;
  if (isNumberedIssue(part, label)) return false;
  const words = part.split(/\s+/u).length;
  return words <= 4 && (SITE_WORDS.test(part) || (label.length >= 4 && lettersOnly(part).includes(label)));
}

function withoutSiteSuffix(value: string, names: ReadonlySet<string>, label: string) {
  const parts = value
    .split(TITLE_SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return value;
  const kept = parts.filter((part) => !isSiteSide(part, names, label));
  if (kept.length === parts.length || kept.length === 0) return value;
  return kept.join(" – ");
}

export function declaredTitles(
  document: DocumentLike,
  source: string,
  names: ReadonlySet<string>,
) {
  const label = hostLabel(source);
  return [
    metaContent(document, ["meta[property='og:title']", "meta[name='twitter:title']"]),
    normalizedOptionalString(document.title, 500),
  ]
    .map((value) =>
      value ? stripTitleAnchors(withoutSiteSuffix(stripTitleAnchors(value), names, label)) : "",
    )
    .filter((value) => value.length > 0 && !isSiteLike(value, names, label));
}

export function chooseArticleTitle(
  source: string,
  siteNameSet: ReadonlySet<string>,
  candidates: readonly (string | undefined)[],
  byline?: string,
) {
  const bylineNames = (byline?.split(/,|&| and /u) ?? [])
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length >= 4);
  const names = new Set([...siteNameSet, ...bylineNames]);
  const label = hostLabel(source);
  const cleanedCandidates = candidates
    .map((candidate) =>
      candidate
        ? stripTitleAnchors(withoutSiteSuffix(stripTitleAnchors(candidate), names, label))
        : "",
    )
    .filter(Boolean);
  const chosen = cleanedCandidates.find((cleaned) => !isSiteLike(cleaned, names, label));
  if (chosen) {
    const shorter = cleanedCandidates.find(
      (other) =>
        other !== chosen &&
        other.length >= 8 &&
        !/^rfc\s+\d+$/iu.test(other) &&
        chosen.startsWith(other),
    );
    return (shorter ?? chosen).slice(0, 500);
  }
  return candidates.find((candidate) => !!candidate)?.slice(0, 500) ?? new URL(source).hostname;
}

export function firstHeadingText(html: string, tag: "h2" | "h3") {
  const document = parseHTML(`<html><body>${html}</body></html>`).document as unknown as DocumentLike;
  return normalizedOptionalString(document.querySelector(tag)?.textContent, 500);
}

export function preferredExtractedTitle(html: string, declared: readonly string[] = []) {
  const document = parseHTML(`<html><body>${html}</body></html>`).document as unknown as DocumentLike;
  return preferredArticleTitle(document, declared);
}

export function sameTitle(a: string | undefined, b: string | undefined) {
  if (!a || !b) return false;
  const norm = (value: string) => value.replace(/\s+/gu, " ").trim().toLowerCase();
  return norm(a) === norm(b);
}
