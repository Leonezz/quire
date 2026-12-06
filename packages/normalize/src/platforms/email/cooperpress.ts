import { squeeze } from "../recipe-compiler";
import type { EmailPlatformAdapter } from "../types";
import { hostMatches } from "./outlook";

/**
 * Cooperpress newsletters (React Status, JavaScript Weekly, Node Weekly, Postgres Weekly,
 * Golang Weekly, Ruby Weekly, Frontend Focus): table-based `.el-heading` + `.el-item` layout.
 */
export const cooperpressEmailAdapter: EmailPlatformAdapter = {
  key: "cooperpress",
  match({ body, baseUrl }) {
    return (
      hostMatches(baseUrl, "cooperpress.com") ||
      (body.querySelector("table.el-item") !== null &&
        body.querySelector(
          "table.el-heading, table.masthead, table.el-masthead, table.el-splitbar",
        ) !== null)
    );
  },
  transform({ body, document }) {
    const rulesApplied = ["email.platform.cooperpress@1"];
    let webUrl: string | undefined;

    for (const a of Array.from(
      body.querySelectorAll("table.el-splitbar a[href], .noarchive a[href]"),
    )) {
      const href = squeeze(a.getAttribute("href"));
      const text = squeeze(a.textContent);
      if (/^https:\/\//iu.test(href) && /web|online|issue|browser/iu.test(text)) {
        webUrl = href;
        break;
      }
    }

    for (const badge of Array.from(
      body.querySelectorAll("table.el-item .tag-sponsor, table.el-item span.som"),
    )) {
      if (
        badge.classList.contains("tag-sponsor") ||
        /^sponsor(?:ed)?$/iu.test(squeeze(badge.textContent))
      ) {
        badge.closest("table.el-item")?.remove();
      }
    }

    for (const chrome of Array.from(
      body.querySelectorAll(
        "table.el-splitbar, table.masthead, table.el-masthead, .preheader, .noarchive, .norss, .classifieds, .tag-sponsor",
      ),
    )) {
      chrome.remove();
    }

    for (const headingTable of Array.from(body.querySelectorAll("table.el-heading"))) {
      const text = squeeze(headingTable.textContent);
      if (!text) {
        headingTable.remove();
        continue;
      }
      const h2 = document.createElement("h2");
      h2.textContent = text;
      headingTable.replaceWith(h2);
    }

    for (const itemTable of Array.from(body.querySelectorAll("table.el-item"))) {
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
            firstNode.nodeValue = (firstNode.nodeValue ?? "").replace(/^\s*(?:—|–|-|:)\s*/u, "");
          }
        }
      }

      for (const p of Array.from(itemTable.querySelectorAll("p, ul, ol, blockquote"))) {
        if (squeeze(p.textContent)) {
          wrapper.appendChild(p.cloneNode(true));
        }
      }
      if (authorText && !/^sponsor$/iu.test(authorText)) {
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

    return {
      key: "cooperpress",
      rulesApplied,
      ...(webUrl ? { webUrl } : {}),
    };
  },
};
