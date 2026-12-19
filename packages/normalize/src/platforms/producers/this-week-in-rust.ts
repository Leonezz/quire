/**
 * This Week in Rust (`this-week-in-rust.org`): one producer contract shared by the Web issue page
 * (`article.post-content`) and the Mailchimp-delivered email (`td.rust-container`). Both channels
 * render the same Markdown source, so the body cleanup lives here once.
 */

export const TWIR_HOST = "this-week-in-rust.org";

const TWIR_ISSUE_PATH = /^\/blog\/\d{4}\/\d{2}\/\d{2}\/this-week-in-rust-\d+\/?$/u;

export function isTwirUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === TWIR_HOST || host.endsWith(`.${TWIR_HOST}`);
  } catch {
    return false;
  }
}

/** Whether the document links to the TWiR site at all (the issue's own links may already be consumed). */
export function linksToTwir(root: ParentNode): boolean {
  return Array.from(root.querySelectorAll("a[href]")).some((a) => isTwirUrl(a.getAttribute("href") ?? undefined));
}

/** The issue's canonical web page among an email's links ("Read this e-mail on the Web"). */
export function twirIssueUrlIn(root: ParentNode): string | undefined {
  for (const a of Array.from(root.querySelectorAll("a[href]"))) {
    const href = (a.getAttribute("href") ?? "").trim();
    try {
      const url = new URL(href);
      if (isTwirUrl(href) && TWIR_ISSUE_PATH.test(url.pathname)) return url.toString();
    } catch {
      // not an absolute URL
    }
  }
  return undefined;
}

/**
 * Shared body cleanup: TWiR wraps every section heading in a self-link (`<a class="toclink" href="#id">`),
 * which would render each heading as a link to itself; keep the heading text and its `id`.
 */
export function transformTwirIssueBody(root: Element): void {
  for (const link of Array.from(root.querySelectorAll("a.toclink"))) {
    const parent = link.parentNode;
    if (!parent) continue;
    while (link.firstChild) parent.insertBefore(link.firstChild, link);
    link.remove();
  }
}
