import type { ArticlePlatformExtractor } from "../../types";
import { normalizeRfcDate } from "./rfc";

const IACR_KEY = "iacr-eprint";
const ACL_KEY = "acl-anthology";
const NIST_KEY = "nist-csrc";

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
  skipTerm: (term: string, dt: Element, dd: Element) => boolean,
): string {
  if (!dl) return "";
  const items: string[] = [];
  const children = Array.from(dl.children);
  for (let i = 0; i < children.length; i += 1) {
    const dt = children[i]!;
    if (dt.tagName.toLowerCase() !== "dt") continue;
    const dd = children[i + 1];
    if (!dd || dd.tagName.toLowerCase() !== "dd") continue;
    i += 1;
    const term = squeeze(dt.textContent).replace(/:$/u, "");
    const valueText = squeeze(dd.textContent);
    if (!term || !valueText || skipTerm(term, dt, dd)) continue;
    const clone = dd.cloneNode(true) as Element;
    clone.querySelectorAll("button, svg, img, .btn, .badge").forEach((n) => {
      if (n.tagName.toLowerCase() === "button" || n.tagName.toLowerCase() === "svg" || n.tagName.toLowerCase() === "img") {
        n.remove();
      }
    });
    const inner =
      clone.classList.contains("keywords") && clone.querySelectorAll("a").length > 1
        ? Array.from(clone.querySelectorAll("a"))
            .map((a) => a.outerHTML)
            .join(", ")
        : clone.innerHTML.trim() || escapeHtml(valueText);
    items.push(`<dt>${escapeHtml(term)}</dt><dd>${inner}</dd>`);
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

    const rawDl = document.querySelector("#metadata dl");
    const extraDl = buildFilteredDl(rawDl, (term) =>
      /^(?:available format|bibtex|cite|citation|download)/iu.test(term),
    );
    const metaDl = `<dl data-variant="metadata"><dt>Paper</dt><dd>IACR ePrint ${escapeHtml(paperId)}</dd>${extraDl.replace(/^<dl[^>]*>|<\/dl>$/gu, "")}</dl>`;

    const sections: string[] = [];
    if (abstractHtml) sections.push(`<h2>Abstract</h2>\n${abstractHtml}`);
    sections.push(metaDl);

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
    if (source.hostname !== "aclanthology.org" && source.hostname !== "www.aclanthology.org") {
      return undefined;
    }
    const main = document.querySelector("section#main");
    if (!main) return undefined;
    if (!document.querySelector(".acl-abstract") && !metaAll(document, 'meta[name="citation_pdf_url"]').length) {
      return undefined;
    }

    const title =
      squeeze(metaAll(document, 'meta[name="citation_title"]')[0]) ||
      squeeze(document.querySelector("#title")?.textContent) ||
      undefined;
    if (!title) return undefined;

    const byline = metaAll(document, 'meta[name="citation_author"]').join(", ") || undefined;
    const publishedAt = normalizeYearMonthDate(
      metaAll(document, 'meta[name="citation_publication_date"]')[0],
    );

    const absContainer = document.querySelector(".acl-abstract");
    let abstractHtml = "";
    if (absContainer) {
      const clone = absContainer.cloneNode(true) as Element;
      clone.querySelectorAll("h5.card-title, .card-title").forEach((el) => el.remove());
      const ps = Array.from(clone.querySelectorAll("p"));
      if (ps.length) {
        abstractHtml = ps.map((p) => `<p>${p.innerHTML.trim()}</p>`).join("\n");
      } else {
        abstractHtml = paragraphsFromPlainText(clone.textContent ?? "");
      }
    }

    const dl = buildFilteredDl(
      main.querySelector("dl"),
      (term, dt, dd) =>
        dt.classList.contains("acl-button-row") ||
        dd.classList.contains("acl-button-row") ||
        /^(?:bibkey|cite|pdf|bibtex|video|code|software|data)/iu.test(term),
    );

    const sections: string[] = [];
    if (abstractHtml) sections.push(`<h2>Abstract</h2>\n${abstractHtml}`);
    if (dl) sections.push(dl);
    if (!sections.length) return undefined;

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
    const pdfHref = document.querySelector("#pub-local-download-link")?.getAttribute("href")?.trim();
    if (pdfHref) {
      rows.push(`<dt>PDF</dt><dd><a href="${escapeHtml(pdfHref)}">${escapeHtml(pdfHref)}</a></dd>`);
    }

    const sections: string[] = [];
    if (abstractHtml) sections.push(`<h2>Abstract</h2>\n${abstractHtml}`);
    if (rows.length) sections.push(`<dl data-variant="metadata">${rows.join("")}</dl>`);
    if (!sections.length) return undefined;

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
