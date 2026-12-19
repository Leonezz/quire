import { squeeze } from "../recipe-compiler";

/**
 * This Week In React (`thisweekinreact.com`): one producer contract shared by the ConvertKit-delivered
 * email and the Docusaurus web archive (`thisweekinreact.com/newsletter/<issue>`).
 */

export const THIS_WEEK_IN_REACT_HOST = "thisweekinreact.com";

const ISSUE_TITLE_RE = /\bThis\s+Week\s+In\s+React\s+#(\d+)\b/iu;
const ISSUE_PATH_RE = /\/newsletter\/(\d+)(?:\/|[?#]|$)/iu;
const SPONSOR_HEADING_RE =
  /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\p{So}\s]*)?sponsor(?:ed)?$/iu;
const READ_ONLINE_RE =
  /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\p{So}\s]*)?(?:read\s+online|view\s+online|read\s+on\s+the\s+web)$/iu;

export function isThisWeekInReactUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === THIS_WEEK_IN_REACT_HOST || host.endsWith(`.${THIS_WEEK_IN_REACT_HOST}`);
  } catch {
    return false;
  }
}

export function thisWeekInReactIssueNumber(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const fromTitle = ISSUE_TITLE_RE.exec(input);
  if (fromTitle?.[1]) return fromTitle[1];
  const fromPath = ISSUE_PATH_RE.exec(input);
  return fromPath?.[1];
}

export function normalizeThisWeekInReactTitle(rawTitle: string | undefined): string | undefined {
  if (!rawTitle) return undefined;
  const match = ISSUE_TITLE_RE.exec(rawTitle);
  return match?.[1] ? `This Week In React #${match[1]}` : undefined;
}

export function thisWeekInReactIssueUrl(issueNumber: string | undefined): string | undefined {
  return issueNumber ? `https://${THIS_WEEK_IN_REACT_HOST}/newsletter/${issueNumber}` : undefined;
}

function headingLevel(el: Element): number | undefined {
  const tag = el.tagName.toLowerCase();
  return /^h[1-6]$/u.test(tag) ? Number(tag[1]) : undefined;
}

/**
 * Shared body cleanup: remove `💸 Sponsor` sections (from the heading up to the next sibling heading
 * of equal or higher level), social icon bars, unsubscribe/advertise footers, and any leftover
 * `🌐 Read Online` utility line.
 */
export function transformThisWeekInReactDom(root: Element): void {
  // 1. Strip `💸 Sponsor` sections.
  for (const heading of Array.from(root.querySelectorAll("h2, h3"))) {
    if (!heading.parentNode || !root.contains(heading)) continue;
    const text = squeeze(heading.textContent);
    if (!SPONSOR_HEADING_RE.test(text)) continue;
    const level = headingLevel(heading) ?? 2;
    let cursor: Element | null = heading.nextElementSibling;
    heading.remove();
    while (cursor) {
      const next: Element | null = cursor.nextElementSibling;
      const curLevel = headingLevel(cursor);
      if (curLevel !== undefined && curLevel <= level) break;
      cursor.remove();
      cursor = next;
    }
  }

  // 2. Strip social icon row & footer blocks.
  for (const el of Array.from(root.querySelectorAll(".footer-social, .footer"))) {
    el.remove();
  }
  for (const el of Array.from(root.querySelectorAll("div, table"))) {
    if (!el.parentNode || !root.contains(el)) continue;
    if (el.querySelector("h1, h2, h3, pre, blockquote")) continue;
    const hasSocialIcons =
      el.querySelector("img[src*='thisweekinreact.com/social/']") !== null &&
      squeeze(el.textContent).length <= 120;
    const hasAdvertiseFooter =
      el.querySelector("a[href*='thisweekinreact.com/sponsor']") !== null &&
      /\badvertise\b|\bunsubscribe\b/iu.test(squeeze(el.textContent)) &&
      squeeze(el.textContent).length <= 240;
    if (hasSocialIcons || hasAdvertiseFooter) {
      el.remove();
    }
  }

  // 3. Strip any leftover leading "🌐 Read Online" utility paragraph.
  for (const p of Array.from(root.querySelectorAll("p"))) {
    if (!p.parentNode || !root.contains(p)) continue;
    if (p.querySelector("img")) continue;
    if (READ_ONLINE_RE.test(squeeze(p.textContent))) {
      p.remove();
    }
  }
}
