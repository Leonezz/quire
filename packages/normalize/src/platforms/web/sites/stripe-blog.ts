import { compileDeclarativeRecipe, hostIs, squeeze } from "../../recipe-compiler";

/** Stripe Engineering Blog (`stripe.com/blog/...`). */
export const stripeBlogAdapter = compileDeclarativeRecipe({
  key: "stripe-blog",
  version: "1",
  match: ({ document, source }) =>
    hostIs(source, "stripe.com") &&
    source.pathname.startsWith("/blog/") &&
    document.querySelector("section.BlogPost__body, article.BlogPost") !== null,
  rootSelectors: ["section.BlogPost__body", "article.BlogPost"],
  metadataSelectors: {
    title: ["h1.BlogPost__title"],
    byline: [".BlogPost__authorName", ".BlogPost__authorList a", ".BlogPost__authorList"],
    publishedAt: ["time.BlogPostDate[datetime]", "time[datetime]"],
  },
  removeSelectors: [
    ".BlogPost__sidebar",
    ".BlogPost__footer",
    "aside",
    "nav",
    "form",
    "button",
  ],
  transform(root, doc) {
    // Stripe renders code blocks inside `<div class="CodeEditor" aria-hidden="true">` with raw source in `[data-js-target='CodeEditor.finalCode']`.
    for (const editor of Array.from(root.querySelectorAll(".CodeEditor"))) {
      const lang = squeeze(editor.getAttribute("data-js-language-mode")).toLowerCase();
      const finalCode = editor.querySelector("[data-js-target='CodeEditor.finalCode']");
      const rawCode = (finalCode?.textContent ?? "").replace(/^\n+|\s+$/gu, "");
      if (!rawCode) continue;
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      if (lang) code.setAttribute("class", `language-${lang}`);
      code.textContent = rawCode;
      pre.appendChild(code);
      (editor.closest(".BlogBodyCodeSnippet") ?? editor).replaceWith(pre);
    }
  },
  skipTailPrune: true,
});
