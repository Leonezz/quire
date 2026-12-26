import { isWebUrl } from "@read/content";
import type { ArticlePlatformExtractor } from "../../types";
import { normalizeRfcDate } from "./rfc";

const IACR_KEY = "iacr-eprint";
const ACL_KEY = "acl-anthology";
const NIST_KEY = "nist-csrc";

/** Only the publisher's record for this work can declare its full text. A
 * citation in the abstract, even to another paper on the same site, cannot. */
export function scholarlyPage(format: string, source: URL) {
  if (!isWebUrl(source.href) || source.port) return;
  const host = source.hostname.replace(/^www\./u, "");
  const path = source.pathname.replace(/\/$/u, "");
  if (format === "arxiv-abs" && (host === "arxiv.org" || host === "export.arxiv.org")) {
    const paper = /^\/abs\/(\d{4}\.\d{4,5}|[a-z-]+\/\d{7})(v\d+)?$/iu.exec(path);
    if (paper) return {
      workKind: "preprint" as const,
      pdf: (url: URL) => {
        if (!["arxiv.org", "www.arxiv.org", "export.arxiv.org"].includes(url.hostname)) return false;
        const path = url.pathname.replace(/\.pdf$/iu, "");
        // A versioned landing page must never silently open the latest revision.
        return paper[2] ? path === "/pdf/" + paper[1] + paper[2] : path.replace(/v\d+$/u, "") === "/pdf/" + paper[1];
      },
    };
  }
  if (format === ACL_KEY && host === "aclanthology.org" && /^\/(?:[a-z]\d{2}-\d{4}|\d{4}\.[\w.-]+\.\d+)$/iu.test(path)) {
    return {
      workKind: "paper" as const,
      pdf: (url: URL) => url.hostname.replace(/^www\./u, "") === host && url.pathname === path + ".pdf",
    };
  }
  if (format === NIST_KEY && host === "csrc.nist.gov" && path.startsWith("/pubs/")) {
    return {
      workKind: "report" as const,
      pdf: (url: URL) => (url.hostname === "nvlpubs.nist.gov" || url.hostname === host) && /\.pdf$/iu.test(url.pathname),
    };
  }
  if (format === IACR_KEY && host === "eprint.iacr.org" && /^\/\d{4}\/\d{1,6}$/u.test(path)) {
    return { workKind: "paper" as const, pdf: (url: URL) => url.hostname === host && url.pathname === path + ".pdf" };
  }
}

export function scholarlyPdf(page: NonNullable<ReturnType<typeof scholarlyPage>>, source: URL, raw: string) {
  if (!raw || !URL.canParse(raw, source)) return;
  const url = new URL(raw, source);
  if (isWebUrl(url.href) && !url.port && page.pdf(url)) return url.href;
}

function pdfTarget(url: string, format: string) {
  if (format !== "arxiv-abs") return url;
  // arXiv serves both /pdf/id and /pdf/id.pdf. Retain the revision, query
  // and fragment: each may lead to a different version or passage.
  const target = new URL(url);
  target.pathname = target.pathname.replace(/\.pdf$/iu, "");
  return target.href;
}

/** A dedicated child of the publication record, consumed before body nodes
 * are produced. Keep the originating declaration for the evidence trail. */
export function publicationPdf(document: Document, source: URL, format: string, links: string) {
  const page = scholarlyPage(format, source);
  if (!page) return;
  for (const selector of ['head meta[name="citation_pdf_url"]', links]) {
    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (el.closest("blockquote.abstract, .acl-abstract")) continue;
      const meta = el.tagName.toLowerCase() === "meta";
      const url = scholarlyPdf(page, source, el.getAttribute(meta ? "content" : "href")?.trim() ?? "");
      if (!url) continue;
      const target = pdfTarget(url, format);
      return {
        html: `<div role="group" data-group="${meta ? "citation-pdf" : "download-pdf"}"><a href="${escapeHtml(url)}" download>PDF</a></div>`,
        duplicates(link: Element) {
          if (link.children.length || link.hasAttribute("id") || link.hasAttribute("name")) return false;
          const raw = link.getAttribute("href")?.trim() ?? "";
          const dest = scholarlyPdf(page, source, raw);
          if (!dest || pdfTarget(dest, format) !== target) return false;
          // Authored labels and annotations are useful even when their URL is identical.
          return [link.textContent, link.getAttribute("aria-label"), link.getAttribute("title")].map(squeeze)
            .every((label) => !label || label === raw || label === dest || /^(?:download|(?:(?:view|download|read) )?pdf)$/iu.test(label));
        },
      };
    }
  }
}

function squeeze(value: string | null | undefined): string {
  return value?.replace(/\s+/gu, " ").trim() ?? "";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function metaAll(document: Document, selector: string): string[] {
  return Array.from(document.querySelectorAll(selector))
    .map((el) => el.getAttribute("content")?.trim() ?? "")
    .filter(Boolean);
}

function normalizeYearMonthDate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const ym = /^(\d{4})\/(\d{1,2})$/u.exec(trimmed);
  if (ym) {
    return `${ym[1]}-${ym[2]!.padStart(2, "0")}-01T00:00:00.000Z`;
  }
  return normalizeRfcDate(trimmed);
}

function paragraphsFromPlainText(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .split(/\n{2,}/u)
    .map((chunk) => chunk.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join("\n");
}

function buildFilteredDl(
  dl: Element | null,
  skipTerm: RegExp,
  pdf: ReturnType<typeof publicationPdf>,
): string {
  if (!dl) return "";
  const items: string[] = [];
  const children = Array.from(dl.children);
  for (let i = 0; i < children.length; i += 1) {
    const dt = children[i]!;
    if (dt.tagName.toLowerCase() !== "dt") continue;
    const term = squeeze(dt.textContent).replace(/:$/u, "");
    if (!term || skipTerm.test(term)) continue;
    // A format row can contain multiple downloads, including multiple dd
    // siblings. Remove only a plain duplicate of the promoted primary PDF.
    const values: string[] = [];
    while (children[i + 1]?.tagName.toLowerCase() === "dd") {
      const clone = children[++i]!.cloneNode(true) as Element;
      if (pdf) clone.querySelectorAll("a[href]").forEach((link) => {
        if (pdf.duplicates(link)) link.remove();
      });
      clone.querySelectorAll("button, svg, img").forEach((n) => n.remove());
      if (!squeeze(clone.textContent)) continue;
      const inner = clone.classList.contains("keywords") && clone.querySelectorAll("a").length > 1
        ? Array.from(clone.querySelectorAll("a")).map((a) => a.outerHTML).join(", ")
        : clone.innerHTML.trim();
      values.push(`<dd>${inner}</dd>`);
    }
    if (values.length) items.push(`<dt>${escapeHtml(term)}</dt>${values.join("")}`);
  }
  return items.length ? `<dl data-variant="metadata">${items.join("")}</dl>` : "";
}

export const iacrEprintAdapter: ArticlePlatformExtractor = {
  key: IACR_KEY,
  version: "1",
  apply({ document, source }) {
    if (source.hostname !== "eprint.iacr.org") return undefined;
    const m = /^\/(\d{4})\/(\d{1,6})\/?$/u.exec(source.pathname);
    if (!m) return undefined;
    const paperId = `${m[1]}/${m[2]}`;

    // Never read <h1>: IACR places a hidden honeypot heading ("What a lovely hat") in h1.
    const title =
      squeeze(metaAll(document, 'meta[name="citation_title"]')[0]) ||
      squeeze(document.querySelector("main h3")?.textContent) ||
      undefined;
    if (!title) return undefined;

    const metaAuthors = metaAll(document, 'meta[name="citation_author"]');
    const domAuthors = Array.from(document.querySelectorAll("main .author .authorName"))
      .map((el) => squeeze(el.textContent))
      .filter(Boolean);
    const byline = (metaAuthors.length ? metaAuthors : domAuthors).join(", ") || undefined;

    const publishedAt =
      normalizeYearMonthDate(metaAll(document, 'meta[property="article:published_time"]')[0]) ??
      normalizeYearMonthDate(metaAll(document, 'meta[name="citation_publication_date"]')[0]);

    const main = document.querySelector("main");
    let abstractHtml = "";
    const absHeading = Array.from(main?.querySelectorAll("h4, h5") ?? []).find((h) =>
      /^abstract$/iu.test(squeeze(h.textContent)),
    );
    const absPara = absHeading?.nextElementSibling;
    if (absPara && absPara.tagName.toLowerCase() === "p") {
      abstractHtml = paragraphsFromPlainText(absPara.textContent ?? "");
    } else {
      const ogDesc = metaAll(document, 'meta[property="og:description"]')[0];
      if (ogDesc) abstractHtml = paragraphsFromPlainText(ogDesc);
    }

    const pdf = publicationPdf(document, source, IACR_KEY, "main h3 a[href], #metadata a[href]");
    const extraDl = buildFilteredDl(document.querySelector("#metadata dl"), /^(?:bibtex|cite|citation)\b/iu, pdf);
    const metaDl = `<dl data-variant="metadata"><dt>Paper</dt><dd>IACR ePrint ${escapeHtml(paperId)}</dd>${extraDl.replace(/^<dl[^>]*>|<\/dl>$/gu, "")}</dl>`;

    const sections: string[] = [];
    if (abstractHtml) sections.push(`<section role="doc-abstract"><h2>Abstract</h2>\n${abstractHtml}</section>`);
    sections.push(metaDl);
    if (pdf) sections.push(pdf.html);

    return {
      key: IACR_KEY,
      version: "1",
      skipTailPrune: true,
      title,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="iacr-eprint">${sections.join("\n")}</article>`,
    };
  },
};

export const aclAnthologyAdapter: ArticlePlatformExtractor = {
  key: ACL_KEY,
  version: "1",
  apply({ document, source }) {
    if (!scholarlyPage(ACL_KEY, source)) return undefined;
    const main = document.querySelector("section#main");
    if (!main) return undefined;
    const absContainer = main.querySelector(".acl-abstract");
    if (!absContainer) return undefined;

    const title =
      squeeze(metaAll(document, 'meta[name="citation_title"]')[0]) ||
      squeeze(document.querySelector("#title")?.textContent) ||
      undefined;
    if (!title) return undefined;

    const byline = metaAll(document, 'meta[name="citation_author"]').join(", ") || undefined;
    const publishedAt = normalizeYearMonthDate(
      metaAll(document, 'meta[name="citation_publication_date"]')[0],
    );

    const clone = absContainer.cloneNode(true) as Element;
    clone.querySelectorAll(".card-title").forEach((el) => el.remove());
    if (!squeeze(clone.textContent)) return undefined;
    const ps = Array.from(clone.querySelectorAll("p"));
    const abstractHtml = ps.length ? ps.map((p) => `<p>${p.innerHTML.trim()}</p>`).join("\n")
      : paragraphsFromPlainText(clone.textContent ?? "");

    const pdf = publicationPdf(document, source, ACL_KEY, "#main .acl-button-row a[href], #main a.acl-paper-link, #main dl a[href]");
    const dl = buildFilteredDl(main.querySelector("dl"), /^(?:bibkey|cite|bibtex)\b/iu, pdf);

    const sections = [`<section role="doc-abstract"><h2>Abstract</h2>\n${abstractHtml}</section>`];
    if (dl) sections.push(dl);
    if (pdf) sections.push(pdf.html);

    return {
      key: ACL_KEY,
      version: "1",
      skipTailPrune: true,
      title,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="acl-anthology">${sections.join("\n")}</article>`,
    };
  },
};

function shortenNistPrefix(reportNumber: string): string {
  const fips = /\b(FIPS)\s*\)?\s*(\d+)/iu.exec(reportNumber);
  if (fips) return `FIPS ${fips[2]}`;
  const sp = /\b(SP)\s+(\d+-\d+[A-Za-z0-9-]*)/iu.exec(reportNumber);
  if (sp) return `NIST SP ${sp[2]}`;
  return reportNumber;
}

export const nistPubAdapter: ArticlePlatformExtractor = {
  key: NIST_KEY,
  version: "1",
  apply({ document, source }) {
    if (source.hostname !== "csrc.nist.gov" || !/^\/pubs\//iu.test(source.pathname)) {
      return undefined;
    }
    const reportNumber = squeeze(metaAll(document, 'meta[name="citation_technical_report_number"]')[0]);
    if (
      !reportNumber &&
      !document.querySelector("#pub-detail-abstract-info, #pub-detail-abstract-all")
    ) {
      return undefined;
    }

    const rawTitle =
      squeeze(metaAll(document, 'meta[name="citation_title"]')[0]) ||
      squeeze(document.querySelector("h1#pub-title, main h1")?.textContent) ||
      undefined;
    if (!rawTitle) return undefined;

    const shortPrefix = reportNumber ? shortenNistPrefix(reportNumber) : "";
    const title =
      shortPrefix && !rawTitle.toLowerCase().startsWith(shortPrefix.toLowerCase())
        ? `${shortPrefix}: ${rawTitle}`
        : rawTitle;
    const byline = metaAll(document, 'meta[name="citation_author"]').join(", ") || undefined;
    const publishedAt = normalizeYearMonthDate(
      metaAll(document, 'meta[name="citation_publication_date"]')[0] ??
        metaAll(document, 'meta[name="dcterms.date.created"]')[0],
    );

    const absEl = document.querySelector("#pub-detail-abstract-all, #pub-detail-abstract-info");
    let abstractHtml = "";
    if (absEl) {
      const clone = absEl.cloneNode(true) as Element;
      clone.querySelectorAll("h4, h5, button, a.toggle, script, style").forEach((n) => n.remove());
      const ps = Array.from(clone.querySelectorAll("p"));
      abstractHtml = ps.length
        ? ps.map((p) => `<p>${escapeHtml(squeeze(p.textContent))}</p>`).join("\n")
        : paragraphsFromPlainText(clone.textContent ?? "");
    } else {
      const desc = metaAll(document, 'meta[name="dcterms.description"]')[0];
      if (desc) abstractHtml = paragraphsFromPlainText(desc);
    }

    const rows: string[] = [];
    if (reportNumber) rows.push(`<dt>Series</dt><dd>${escapeHtml(reportNumber)}</dd>`);
    const doi = metaAll(document, 'meta[name="citation_doi"]')[0];
    if (doi) {
      const href = doi.startsWith("http") ? doi : `https://doi.org/${doi}`;
      rows.push(`<dt>DOI</dt><dd><a href="${escapeHtml(href)}">${escapeHtml(doi)}</a></dd>`);
    }
    const pubDate = metaAll(document, 'meta[name="citation_publication_date"]')[0];
    if (pubDate) rows.push(`<dt>Published</dt><dd>${escapeHtml(pubDate)}</dd>`);
    const keywords = metaAll(document, 'meta[name="citation_keywords"]')[0];
    if (keywords) {
      rows.push(`<dt>Keywords</dt><dd>${escapeHtml(keywords.replace(/,\s*/gu, ", "))}</dd>`);
    }
    const sections: string[] = [];
    if (abstractHtml) sections.push(`<section role="doc-abstract"><h2>Abstract</h2>\n${abstractHtml}</section>`);
    if (rows.length) sections.push(`<dl data-variant="metadata">${rows.join("")}</dl>`);
    if (!sections.length) return undefined;
    const pdf = publicationPdf(document, source, NIST_KEY, "#pub-local-download-link");
    if (pdf) sections.push(pdf.html);

    return {
      key: NIST_KEY,
      version: "1",
      skipTailPrune: true,
      title,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="nist-csrc">${sections.join("\n")}</article>`,
    };
  },
};
