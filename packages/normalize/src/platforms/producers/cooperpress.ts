import {
  mergeMaxDisplayWidthAttr,
  resolveAncestorMaxDisplayWidth,
} from "../../image-geometry";
import { unwrapLayoutTables } from "../../layout-tables";
import { squeeze } from "../recipe-compiler";

const COOPERPRESS_DOMAINS = [
  "cooperpress.com",
  "javascriptweekly.com",
  "react.statuscode.com",
  "statuscode.com",
  "nodeweekly.com",
  "postgresweekly.com",
  "golangweekly.com",
  "rubyweekly.com",
  "frontendfoc.us",
  "dbweekly.com",
  "mobiledevweekly.com",
  "serverless.email",
] as const;

const COOPERPRESS_PUBLICATION_BY_DOMAIN: Readonly<Record<string, string>> = {
  "javascriptweekly.com": "JavaScript Weekly",
  "react.statuscode.com": "React Status",
  "nodeweekly.com": "Node Weekly",
  "postgresweekly.com": "Postgres Weekly",
  "golangweekly.com": "Golang Weekly",
  "rubyweekly.com": "Ruby Weekly",
  "frontendfoc.us": "Frontend Focus",
  "dbweekly.com": "DB Weekly",
  "mobiledevweekly.com": "Mobile Dev Weekly",
  "serverless.email": "Serverless Status",
};

export function cooperpressPublicationOf(hostname: string): string | undefined {
  const lower = hostname.trim().toLowerCase().replace(/^www\./u, "");
  return COOPERPRESS_PUBLICATION_BY_DOMAIN[lower];
}

export function isCooperpressHost(hostnameOrUrl: string | undefined): boolean {
  if (!hostnameOrUrl) return false;
  let host = hostnameOrUrl.trim().toLowerCase();
  if (host.includes("://")) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      return false;
    }
  }
  return COOPERPRESS_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

export function hasCooperpressDomFingerprint(root: ParentNode): boolean {
  return (
    root.querySelector("table.el-item") !== null &&
    root.querySelector(
      "table.el-heading, table.masthead, table.el-masthead, table.el-splitbar",
    ) !== null
  );
}

export function matchesCooperpressIssue(
  root: ParentNode,
  hostOrUrl?: string,
): boolean {
  if (root.querySelector("table.el-item") === null) return false;
  return isCooperpressHost(hostOrUrl) || hasCooperpressDomFingerprint(root);
}

/**
 * Shared producer normalizer for Cooperpress newsletter issues across both
 * Email MIME bodies and Web issue archive pages (`javascriptweekly.com/issues/...`, etc.).
 */
export function transformCooperpressIssueDom(
  root: Element,
  document: Document,
): { webUrl?: string } {
  let webUrl: string | undefined;

  for (const a of Array.from(
    root.querySelectorAll("table.el-splitbar a[href], .noarchive a[href]"),
  )) {
    const href = squeeze(a.getAttribute("href"));
    const text = squeeze(a.textContent);
    if (/^https:\/\//iu.test(href) && /web|online|issue|browser/iu.test(text)) {
      webUrl = href;
      break;
    }
  }

  // Strip sponsored item cards (.tag-sponsor, span.som "sponsor", or author line "sponsor").
  for (const item of Array.from(root.querySelectorAll("table.el-item"))) {
    if (item.classList.contains("tag-sponsor")) {
      item.remove();
      continue;
    }
    const hasSponsorBadge = Array.from(
      item.querySelectorAll(".tag-sponsor, span.som"),
    ).some(
      (badge) =>
        badge.classList.contains("tag-sponsor") ||
        /^sponsor(?:ed)?$/iu.test(squeeze(badge.textContent)),
    );
    const authorText = squeeze(item.querySelector("p.name")?.textContent);
    if (hasSponsorBadge || /^sponsor(?:ed)?$/iu.test(authorText)) {
      item.remove();
    }
  }

  // Strip top "Together with <Sponsor Logo>" and publication-name masthead blocks placed above the first editorial item.
  const publicationNames = new Set(
    Object.values(COOPERPRESS_PUBLICATION_BY_DOMAIN).map((n) => n.toLowerCase()),
  );
  const firstItem = root.querySelector("table.el-item, table.el-heading");
  for (const candidate of Array.from(
    root.querySelectorAll("table.el-together, table.together, table, div, p"),
  )) {
    if (!candidate.parentNode) continue;
    if (
      candidate.classList.contains("el-together") ||
      candidate.classList.contains("together")
    ) {
      candidate.remove();
      continue;
    }
    if (
      firstItem &&
      !(candidate.compareDocumentPosition(firstItem) & 4) // DOCUMENT_POSITION_FOLLOWING
    ) {
      continue;
    }
    if (candidate.querySelector("table.el-item, table.el-heading")) continue;
    const text = squeeze(candidate.textContent);
    if (
      (/^together\s+with\b/iu.test(text) && text.length <= 120) ||
      publicationNames.has(text.toLowerCase()) ||
      /^#\d+\s*[—–-]\s*[A-Za-z]+\s+\d{1,2},\s*\d{4}$/u.test(text)
    ) {
      // If "Together with" sits in its own text line right above a standalone sponsor logo block, drop that adjacent logo block too.
      if (/^together\s+with$/iu.test(text)) {
        const next = candidate.nextElementSibling;
        if (
          next &&
          (!firstItem || Boolean(next.compareDocumentPosition(firstItem) & 4)) &&
          !next.querySelector("table.el-item, table.el-heading") &&
          squeeze(next.textContent).length <= 40 &&
          next.querySelectorAll("img").length === 1
        ) {
          next.remove();
        }
      }
      candidate.remove();
    }
  }

  // Strip masthead logos, splitbars, preheaders, web archive nav/subscribe forms, and classifieds.
  for (const chrome of Array.from(
    root.querySelectorAll(
      "table.el-splitbar, table.masthead, table.el-masthead, table.el-header, table.el-footer, .preheader, .noarchive, .norss, .classifieds, .tag-sponsor, #subscribe, .subscribe, header, nav, footer, form",
    ),
  )) {
    chrome.remove();
  }

  // Convert section banner tables into semantic <h2> headings.
  for (const headingTable of Array.from(
    root.querySelectorAll("table.el-heading"),
  )) {
    const text = squeeze(headingTable.textContent);
    if (!text) {
      headingTable.remove();
      continue;
    }
    const h2 = document.createElement("h2");
    h2.textContent = text;
    headingTable.replaceWith(h2);
  }

  // Convert editorial item tables into semantic <h3> + prose blocks.
  for (const itemTable of Array.from(root.querySelectorAll("table.el-item"))) {
    const wrapper = document.createElement("div");
    const mainLinkSpan = itemTable.querySelector(".mainlink");
    const mainAnchor = mainLinkSpan?.querySelector("a[href]");
    const authorEl = itemTable.querySelector("p.name");
    const authorText = squeeze(authorEl?.textContent);
    authorEl?.remove();

    if (mainLinkSpan && mainAnchor) {
      const h3 = document.createElement("h3");
      const cleanLink = document.createElement("a");
      cleanLink.setAttribute("href", mainAnchor.getAttribute("href") ?? "");
      cleanLink.textContent = squeeze(mainAnchor.textContent);
      h3.appendChild(cleanLink);
      wrapper.appendChild(h3);

      const descParent = mainLinkSpan.parentElement;
      mainLinkSpan.remove();
      if (descParent) {
        const firstNode = descParent.firstChild;
        if (firstNode && firstNode.nodeType === 3) {
          firstNode.nodeValue = (firstNode.nodeValue ?? "").replace(
            /^\s*(?:—|–|-|:)\s*/u,
            "",
          );
        }
      }
    }

    // Stamp any ancestor cell/table width caps onto images inside `itemTable` before extracting `<p>`/`<figure>` blocks out of the table layout.
    for (const img of Array.from(itemTable.querySelectorAll("img"))) {
      const cap = resolveAncestorMaxDisplayWidth(img, itemTable);
      if (cap !== undefined) {
        mergeMaxDisplayWidthAttr(img, cap);
      }
    }

    for (const block of Array.from(
      itemTable.querySelectorAll("p, ul, ol, blockquote, pre, figure"),
    )) {
      if (
        block.closest("p, ul, ol, blockquote, pre, figure") !== block
      ) {
        continue;
      }
      if (squeeze(block.textContent) || block.querySelector("img")) {
        wrapper.appendChild(block.cloneNode(true));
      }
    }

    // Preserve standalone editorial feature images inside an item card that were not wrapped in <p>/<figure>.
    if (!wrapper.querySelector("img")) {
      for (const img of Array.from(itemTable.querySelectorAll("img"))) {
        const fig = document.createElement("figure");
        const link = img.closest("a[href]");
        if (link && itemTable.contains(link) && squeeze(link.textContent) === "") {
          fig.appendChild(link.cloneNode(true));
        } else {
          fig.appendChild(img.cloneNode(true));
        }
        wrapper.appendChild(fig);
      }
    }

    if (authorText && !/^sponsor(?:ed)?$/iu.test(authorText)) {
      const metaP = document.createElement("p");
      const em = document.createElement("em");
      em.textContent = authorText;
      metaP.appendChild(em);
      wrapper.appendChild(metaP);
    }

    if (wrapper.childNodes.length > 0) {
      itemTable.replaceWith(wrapper);
    }
  }

  unwrapLayoutTables(document, root, "email");

  return webUrl ? { webUrl } : {};
}
