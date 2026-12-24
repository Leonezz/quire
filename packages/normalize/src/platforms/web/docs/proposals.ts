import type { ArticlePlatformExtractor } from "../../types";
import { normalizeRfcDate, serializeSvgToImage } from "./rfc";

const PEP_KEY = "python-pep";
const EIP_KEY = "ethereum-eip";
const XEP_KEY = "xmpp-xep";
const RUST_RFC_KEY = "rust-rfc";

const SHORT_MONTHS: Record<string, string> = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12",
};

const PEP_KEEP_FIELDS = new Set([
  "status",
  "type",
  "topic",
  "requires",
  "python-version",
  "superseded-by",
  "replaces",
  "resolution",
  "bdfl-delegate",
  "pep-delegate",
]);

const EIP_KEEP_FIELDS = new Set([
  "status",
  "type",
  "category",
  "requires",
  "replaces",
  "superseded-by",
  "discussions-to",
]);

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

function normalizeProposalDate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const ddMonYyyy = /^(\d{1,2})-([A-Za-z]{3,9})-(\d{4})$/u.exec(trimmed);
  if (ddMonYyyy) {
    const month = SHORT_MONTHS[ddMonYyyy[2]!.toLowerCase()];
    if (month) {
      const iso = `${ddMonYyyy[3]}-${month}-${ddMonYyyy[1]!.padStart(2, "0")}T00:00:00.000Z`;
      return Number.isFinite(Date.parse(iso)) ? iso : undefined;
    }
  }
  return normalizeRfcDate(trimmed);
}

function stripEmailAuthors(raw: string): string[] {
  return raw
    .replace(/<[^>]*>/gu, "")
    .replace(/\s*\([^)]*\)/gu, "")
    .split(",")
    .map((part) => squeeze(part))
    .filter(Boolean);
}

function unwrapElement(el: Element): void {
  el.replaceWith(...Array.from(el.childNodes));
}

function convertInlineSvgs(document: Document, root: Element): void {
  for (const svg of Array.from(root.querySelectorAll("svg"))) {
    const style = (svg.getAttribute("style") ?? "").replace(/\s+/gu, "").toLowerCase();
    if (style.includes("display:none") || svg.querySelector("symbol")) {
      svg.remove();
      continue;
    }
    const img = serializeSvgToImage(document, svg);
    if (img) svg.replaceWith(img);
  }
}

function metaAll(document: Document, selector: string): string[] {
  return Array.from(document.querySelectorAll(selector))
    .map((el) => el.getAttribute("content")?.trim() ?? "")
    .filter(Boolean);
}

function parseDlRows(dl: Element): Array<{ term: string; dd: Element }> {
  const rows: Array<{ term: string; dd: Element }> = [];
  const children = Array.from(dl.children);
  for (let i = 0; i < children.length; i += 1) {
    const dt = children[i]!;
    if (dt.tagName.toLowerCase() !== "dt") continue;
    const dd = children[i + 1];
    if (!dd || dd.tagName.toLowerCase() !== "dd") continue;
    i += 1;
    const dtClone = dt.cloneNode(true) as Element;
    dtClone.querySelectorAll("span.colon").forEach((s) => s.remove());
    const term = squeeze(dtClone.textContent).replace(/:$/u, "");
    if (term) rows.push({ term, dd });
  }
  return rows;
}

export const pythonPepAdapter: ArticlePlatformExtractor = {
  key: PEP_KEY,
  version: "1",
  apply({ document, source }) {
    if (source.hostname !== "peps.python.org") return undefined;
    const match = /^\/pep-(\d{1,5})\/?$/iu.exec(source.pathname);
    if (!match) return undefined;

    const rawRoot = document.querySelector("section#pep-content, article");
    if (!rawRoot) return undefined;
    const root = rawRoot.cloneNode(true) as Element;

    const rawTitle = squeeze(root.querySelector("h1.page-title, h1")?.textContent);
    const pepNum = String(Number(match[1]));
    const title = rawTitle || `PEP ${pepNum}`;

    let byline: string | undefined;
    let publishedAt: string | undefined;

    const rfcDl = root.querySelector("dl.rfc2822");
    if (rfcDl) {
      const keptItems: string[] = [];
      for (const { term, dd } of parseDlRows(rfcDl)) {
        const lower = term.toLowerCase();
        const text = squeeze(dd.textContent);
        if (lower === "author" || lower === "authors") {
          const authors = stripEmailAuthors(text);
          if (authors.length) byline = authors.join(", ");
          continue;
        }
        if (lower === "created") {
          publishedAt = normalizeProposalDate(text) ?? publishedAt;
          continue;
        }
        if (!PEP_KEEP_FIELDS.has(lower) || !text) continue;
        const ddClone = dd.cloneNode(true) as Element;
        ddClone.querySelectorAll("abbr").forEach(unwrapElement);
        keptItems.push(`<dt>${escapeHtml(term)}</dt><dd>${ddClone.innerHTML.trim() || escapeHtml(text)}</dd>`);
      }

      const next = rfcDl.nextElementSibling;
      if (next && next.tagName.toLowerCase() === "hr") {
        next.remove();
      }
      if (keptItems.length) {
        const replacement = document.createElement("dl");
        replacement.setAttribute("data-variant", "metadata");
        replacement.innerHTML = keptItems.join("");
        rfcDl.replaceWith(replacement);
      } else {
        rfcDl.remove();
      }
    }

    // Remove title, TOC, anchor links, scripts, and styles.
    root.querySelector("h1.page-title, h1")?.remove();
    root.querySelectorAll("section#contents, #pep-page-toc, a.headerlink, script, style").forEach((el) => el.remove());
    for (const details of Array.from(root.querySelectorAll("details"))) {
      const summary = squeeze(details.querySelector("summary")?.textContent);
      if (/^table of contents$/iu.test(summary)) details.remove();
    }

    // Move section ids onto headings and unwrap toc-backref links inside headings.
    for (const section of Array.from(root.querySelectorAll("section[id]"))) {
      const id = section.getAttribute("id");
      const first = section.firstElementChild;
      if (id && first && /^h[2-6]$/iu.test(first.tagName) && !first.getAttribute("id")) {
        first.setAttribute("id", id);
        section.removeAttribute("id");
      }
    }
    for (const backref of Array.from(root.querySelectorAll("h1 a.toc-backref, h2 a.toc-backref, h3 a.toc-backref, h4 a.toc-backref, h5 a.toc-backref, h6 a.toc-backref"))) {
      unwrapElement(backref);
    }

    convertInlineSvgs(document, root);

    return {
      key: PEP_KEY,
      version: "1",
      skipTailPrune: true,
      title,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="python-pep">${root.innerHTML}</article>`,
    };
  },
};

export const ethereumEipAdapter: ArticlePlatformExtractor = {
  key: EIP_KEY,
  version: "1",
  apply({ document, source }) {
    if (source.hostname !== "eips.ethereum.org" && source.hostname !== "ercs.ethereum.org") {
      return undefined;
    }
    if (!/^\/(?:EIPS|ERCS)\/(?:eip|erc)-\d+\/?$/iu.test(source.pathname)) return undefined;

    const rawRoot = document.querySelector("main.page-content .wrapper, main .wrapper, main");
    if (!rawRoot) return undefined;
    if (!rawRoot.querySelector("table.preamble") && !rawRoot.querySelector("h1.page-heading")) {
      return undefined;
    }
    const root = rawRoot.cloneNode(true) as Element;

    const h1 = root.querySelector("h1.page-heading, h1");
    let title = "";
    if (h1) {
      const h1Clone = h1.cloneNode(true) as Element;
      h1Clone.querySelectorAll("a, svg").forEach((el) => el.remove());
      title = squeeze(h1Clone.textContent);
    }
    if (!title) return undefined;

    const badgeTexts = Array.from(root.querySelectorAll(".home .badge, .badge"))
      .map((el) => squeeze(el.textContent).replace(/^[^\p{L}\p{N}]+/u, "").trim())
      .filter(Boolean);
    const badgeStatus = badgeTexts[0];
    const badgeCategory = badgeTexts[1];

    let byline: string | undefined;
    let publishedAt: string | undefined;
    const dlItems: Array<{ term: string; html: string }> = [];
    const seenTerms = new Set<string>();

    const preamble = root.querySelector("table.preamble");
    if (preamble) {
      for (const tr of Array.from(preamble.querySelectorAll("tr"))) {
        const th = tr.querySelector("th");
        const td = tr.querySelector("td");
        if (!th || !td) continue;
        const term = squeeze(th.textContent).replace(/:$/u, "");
        const lower = term.toLowerCase();
        const text = squeeze(td.textContent);
        if (lower === "author" || lower === "authors") {
          const authors = stripEmailAuthors(text);
          if (authors.length) byline = authors.join(", ");
          continue;
        }
        if (lower === "created") {
          publishedAt = normalizeProposalDate(text) ?? publishedAt;
          continue;
        }
        if (!EIP_KEEP_FIELDS.has(lower) || !text) continue;
        seenTerms.add(lower);
        dlItems.push({ term, html: td.innerHTML.trim() || escapeHtml(text) });
      }
    }

    const prefixItems: Array<{ term: string; html: string }> = [];
    if (badgeStatus && !seenTerms.has("status")) {
      prefixItems.push({ term: "Status", html: escapeHtml(badgeStatus) });
    }
    if (badgeCategory && !seenTerms.has("category") && !seenTerms.has("type")) {
      prefixItems.push({ term: "Category", html: escapeHtml(badgeCategory) });
    }
    const allDlItems = [...prefixItems, ...dlItems];

    const dlHtml = allDlItems.length
      ? `<dl data-variant="metadata">${allDlItems.map((it) => `<dt>${escapeHtml(it.term)}</dt><dd>${it.html}</dd>`).join("")}</dl>`
      : "";

    if (preamble) {
      if (dlHtml) {
        const dlEl = document.createElement("dl");
        dlEl.setAttribute("data-variant", "metadata");
        dlEl.innerHTML = allDlItems.map((it) => `<dt>${escapeHtml(it.term)}</dt><dd>${it.html}</dd>`).join("");
        preamble.replaceWith(dlEl);
      } else {
        preamble.remove();
      }
    }

    // Remove sprite SVGs, badges, title heading, empty h3, TOC, anchor links, and scripts/styles.
    root.querySelectorAll(".home > span.h5, .badge, h1.page-heading, div.toc, a.anchor-link, a.anchorjs-link, a.headerlink, script, style").forEach((el) => el.remove());
    for (const h3 of Array.from(root.querySelectorAll("h3"))) {
      if (!squeeze(h3.textContent)) h3.remove();
    }
    convertInlineSvgs(document, root);

    const home = root.querySelector(":scope > div.home");
    if (home) unwrapElement(home);
    if (!preamble && dlHtml) {
      root.insertAdjacentHTML("afterbegin", dlHtml);
    }
    while (root.firstElementChild && root.firstElementChild.tagName.toLowerCase() === "br") {
      root.firstElementChild.remove();
    }

    return {
      key: EIP_KEY,
      version: "1",
      skipTailPrune: true,
      title,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="ethereum-eip">${root.innerHTML}</article>`,
    };
  },
};

export const xmppXepAdapter: ArticlePlatformExtractor = {
  key: XEP_KEY,
  version: "1",
  apply({ document, source }) {
    if (source.hostname !== "xmpp.org" && source.hostname !== "www.xmpp.org") return undefined;
    if (!/^\/extensions\/xep-\d{4}\.html$/iu.test(source.pathname)) return undefined;
    if (!document.body) return undefined;

    const root = document.body.cloneNode(true) as Element;

    const title =
      squeeze(root.querySelector(":scope > h1, h1")?.textContent) ||
      squeeze(metaAll(document, 'meta[name="title"]')[0]) ||
      squeeze(metaAll(document, 'meta[name="DC.Title"]')[0]);
    if (!title) return undefined;

    const dcCreators = metaAll(document, 'meta[name="DC.Creator"]');
    const domCreators = Array.from(root.querySelectorAll("dl#docmeta ul.authors li"))
      .map((el) => squeeze(el.textContent))
      .filter(Boolean);
    const byline = (dcCreators.length ? dcCreators : domCreators).join(", ") || undefined;
    const publishedAt = normalizeProposalDate(metaAll(document, 'meta[name="DC.Date"]')[0]);

    let abstractText = "";
    let statusNotice = "";
    const dlRows: string[] = [];

    const docmetaWrap = root.querySelector("div.docmeta-wrap");
    if (docmetaWrap) {
      statusNotice = squeeze(docmetaWrap.querySelector("#status-notice")?.textContent);
      const docmetaDl = docmetaWrap.querySelector("dl#docmeta");
      if (docmetaDl) {
        for (const { term, dd } of parseDlRows(docmetaDl)) {
          const lower = term.toLowerCase();
          if (lower === "abstract") {
            abstractText = squeeze(dd.textContent);
          } else if (lower === "status") {
            const statusClone = dd.cloneNode(true) as Element;
            statusClone.querySelector("#status-notice")?.remove();
            const val = squeeze(statusClone.textContent);
            if (val) dlRows.push(`<dt>Status</dt><dd>${escapeHtml(val)}</dd>`);
          } else if (lower === "type" || lower === "version") {
            const val = squeeze(dd.textContent);
            if (val) dlRows.push(`<dt>${escapeHtml(term)}</dt><dd>${escapeHtml(val)}</dd>`);
          }
        }
      }
      docmetaWrap.remove();
    }

    root.querySelector(":scope > h1, h1")?.remove();
    root.querySelectorAll("nav#toc, .toc, a.anchor-link, script, style").forEach((el) => el.remove());

    // Unwrap xmpp: links to plain text so the sanitizer does not report UNSAFE_LINK_DROPPED losses.
    for (const anchor of Array.from(root.querySelectorAll("a[href]"))) {
      const href = anchor.getAttribute("href")?.trim() ?? "";
      if (/^xmpp:/iu.test(href)) {
        anchor.replaceWith(document.createTextNode(anchor.textContent ?? ""));
      }
    }

    convertInlineSvgs(document, root);

    const headerParts: string[] = [];
    if (dlRows.length) headerParts.push(`<dl data-variant="metadata">${dlRows.join("")}</dl>`);
    if (statusNotice) {
      headerParts.push(`<blockquote data-callout="warning"><p>${escapeHtml(statusNotice)}</p></blockquote>`);
    }
    if (abstractText) {
      headerParts.push(`<h2>Abstract</h2>\n<p>${escapeHtml(abstractText)}</p>`);
    }

    return {
      key: XEP_KEY,
      version: "1",
      skipTailPrune: true,
      title,
      ...(byline ? { byline } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="xmpp-xep">${headerParts.join("\n")}\n${root.innerHTML}</article>`,
    };
  },
};

export const rustRfcAdapter: ArticlePlatformExtractor = {
  key: RUST_RFC_KEY,
  version: "1",
  apply({ document, source }) {
    if (source.hostname !== "rust-lang.github.io") return undefined;
    const match = /^\/rfcs\/(\d{4})-([^/]+)\.html$/iu.exec(source.pathname);
    if (!match) return undefined;

    const rawRoot = document.querySelector("#mdbook-content main, #content main, main");
    if (!rawRoot) return undefined;
    const root = rawRoot.cloneNode(true) as Element;

    const rfcNum = match[1]!;
    const slug = match[2]!;
    let featureName = "";
    let publishedAt: string | undefined;

    const firstEl = root.firstElementChild;
    if (firstEl && firstEl.tagName.toLowerCase() === "ul") {
      const text = firstEl.textContent ?? "";
      if (/\b(?:Feature Name|Start Date)\s*:/iu.test(text)) {
        const dlItems: string[] = [];
        for (const li of Array.from(firstEl.querySelectorAll(":scope > li"))) {
          const liClone = li.cloneNode(true) as Element;
          const liText = squeeze(liClone.textContent);
          const colonIdx = liText.indexOf(":");
          if (colonIdx <= 0) continue;
          const key = liText.slice(0, colonIdx).trim();
          const val = liText.slice(colonIdx + 1).trim();
          if (!key || !val) continue;
          const lower = key.toLowerCase();
          if (lower === "feature name") featureName = val;
          if (lower === "start date") publishedAt = normalizeProposalDate(val) ?? publishedAt;

          // Preserve inline links inside li (e.g. RFC PR, Rust Issue).
          const rawHtml = liClone.innerHTML.trim();
          const htmlColon = rawHtml.indexOf(":");
          const valHtml = htmlColon > 0 ? rawHtml.slice(htmlColon + 1).trim() : escapeHtml(val);
          dlItems.push(`<dt>${escapeHtml(key)}</dt><dd>${valHtml}</dd>`);
        }
        if (dlItems.length) {
          const dl = document.createElement("dl");
          dl.setAttribute("data-variant", "metadata");
          dl.innerHTML = dlItems.join("");
          firstEl.replaceWith(dl);
        }
      }
    }

    root.querySelectorAll(".nav-chapters, .nav-wide-wrapper, .buttons, .fa-copy, button, pre > code > span.boring, a.headerlink, a.anchor-link").forEach((el) => el.remove());
    for (const hLink of Array.from(root.querySelectorAll("h1 > a.header, h2 > a.header, h3 > a.header, h4 > a.header, h5 > a.header, h6 > a.header"))) {
      unwrapElement(hLink);
    }

    const title = `Rust RFC ${rfcNum}: ${featureName || slug}`;

    return {
      key: RUST_RFC_KEY,
      version: "1",
      skipTailPrune: true,
      title,
      ...(publishedAt ? { publishedAt } : {}),
      content: `<article data-source-format="rust-rfc">${root.innerHTML}</article>`,
    };
  },
};
