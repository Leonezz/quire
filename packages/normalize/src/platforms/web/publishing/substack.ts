import { compileDeclarativeRecipe, squeeze } from "../../recipe-compiler";

export const substackWebAdapter = compileDeclarativeRecipe({
  key: "substack",
  version: "1",
  match: ({ document }) =>
    document.querySelector(
      ".available-content .body.markup, article.newsletter-post .body.markup",
    ) !== null,
  rootSelectors: [".available-content .body.markup", "article.newsletter-post .body.markup"],
  metadataSelectors: {
    title: ["h1.post-title", "article.newsletter-post h1"],
    byline: [
      ".post-header .profile-hover-card-target a",
      ".byline-wrapper a[href*='substack.com']",
      ".post-header a[href*='/@']",
    ],
  },
  leadSelectors: {
    subtitle: ["h3.subtitle", ".post-header .subtitle"],
  },
  removeSelectors: [
    "[data-component-name='SubscribeWidget']",
    "[data-component-name='SubscriptionWidget']",
    "[data-component-name='ButtonCreateButton']",
    "[data-component-name='ShareButton']",
    "[data-component-name='LikeButton']",
    ".subscription-widget-wrap",
    ".button-wrapper",
    ".post-ufi",
    ".comments-page",
    ".image-link-expand",
    "button.restack-image",
    "button.view-image",
  ],
  transform(root, doc) {
    // Substack can leave a heading containing only the copy-link control.
    for (const control of Array.from(root.querySelectorAll(".header-anchor-post > .header-anchor-parent:only-child"))) {
      const heading = control.parentElement;
      if (heading && !squeeze(heading.textContent)) heading.remove();
    }
    for (const fig of Array.from(root.querySelectorAll("figure"))) {
      for (const btn of Array.from(fig.querySelectorAll("button, .image-link-expand"))) btn.remove();
      const link = fig.querySelector("a.image-link");
      if (link && link.parentElement === fig) {
        const pic = link.querySelector("picture") ?? link.querySelector("img");
        if (pic) {
          fig.insertBefore(pic, link);
          link.remove();
        }
      }
    }
    for (const embed of Array.from(
      root.querySelectorAll(".digest-post-embed, [data-component-name='PostPreviewEmbed']"),
    )) {
      const link = embed.querySelector("a[href]");
      const href = link?.getAttribute("href");
      const cardTitle = squeeze(
        embed.querySelector(".digest-post-embed-title, h4, h3, strong")?.textContent ??
          link?.textContent,
      );
      if (href && cardTitle) {
        const bq = doc.createElement("blockquote");
        const p = doc.createElement("p");
        const a = doc.createElement("a");
        a.setAttribute("href", href);
        a.textContent = cardTitle;
        p.appendChild(a);
        bq.appendChild(p);
        embed.replaceWith(bq);
      }
    }
  },
  skipTailPrune: true,
});
