export interface OutlineEntry {
  id: string;
  label: string;
  level: number;
  summary?: string | undefined;
}

const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);
const SKIP_SUBTREE_TAGS = new Set(["SCRIPT", "STYLE", "SVG", "NAV", "ASIDE", "FIGURE", "FIGCAPTION", "PRE", "TABLE"]);
const NESTED_PROSE_PARENTS = new Set(["LI", "BLOCKQUOTE"]);
const MAX_SUMMARY_PARTS = 3;
const MAX_SUMMARY_CHARS = 220;

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function hasAncestorTag(el: Element, root: HTMLElement, tags: ReadonlySet<string>): boolean {
  let cur: Element | null = el.parentElement;
  while (cur && cur !== root) {
    if (tags.has(cur.tagName)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function ownListItemText(li: Element): string {
  let out = "";
  for (const child of li.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const tag = (child as Element).tagName;
      if (tag === "UL" || tag === "OL" || SKIP_SUBTREE_TAGS.has(tag)) continue;
    }
    out += child.textContent ?? "";
  }
  return normalizeText(out);
}

function nextElementAfter(el: Element, root: HTMLElement, descend: boolean): Element | null {
  if (descend && el.firstElementChild) return el.firstElementChild;
  let cur: Element | null = el;
  while (cur && cur !== root) {
    if (cur.nextElementSibling) return cur.nextElementSibling;
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Pulls a short prose preview from the elements between `heading` and the next heading in `root`.
 * Lists keep a leading bullet so the TOC card mirrors the section's opening structure.
 * Skips descending into math, code, figure, table, and already-consumed prose subtrees.
 */
function extractSectionSummary(heading: HTMLHeadingElement, root: HTMLElement): string | undefined {
  const parts: string[] = [];
  let totalChars = 0;
  let el: Element | null = nextElementAfter(heading, root, false);

  while (el) {
    const tag = el.tagName;
    if (HEADING_TAGS.has(tag)) break;
    if (SKIP_SUBTREE_TAGS.has(tag) || el.hasAttribute("data-reader-math")) {
      el = nextElementAfter(el, root, false);
      continue;
    }

    let snippet = "";
    let descend = true;
    if (tag === "P" || tag === "DD" || tag === "BLOCKQUOTE") {
      if (!hasAncestorTag(el, root, NESTED_PROSE_PARENTS)) {
        snippet = normalizeText(el.textContent ?? "");
      }
      descend = false;
    } else if (tag === "LI") {
      const text = ownListItemText(el);
      if (text) snippet = `• ${text}`;
      // Only nested lists inside an LI can contribute additional bullets.
      descend = el.querySelector(":scope > ul, :scope > ol") !== null;
    }

    if (snippet) {
      parts.push(snippet);
      totalChars += snippet.length;
      if (parts.length >= MAX_SUMMARY_PARTS || totalChars >= MAX_SUMMARY_CHARS) break;
    }

    el = nextElementAfter(el, root, descend);
  }

  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** Headings in the rendered document become the Contents list; ids are assigned once per render. */
export function outlineOf(root: HTMLElement | null): OutlineEntry[] {
  if (!root) return [];
  const entries: OutlineEntry[] = [];
  root.querySelectorAll<HTMLHeadingElement>("h2, h3, h4").forEach((heading, index) => {
    const label = heading.textContent?.trim();
    if (!label) return;
    if (!heading.id) heading.id = `s-${index}-${label.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-").slice(0, 40)}`;
    const summary = extractSectionSummary(heading, root);
    entries.push({ id: heading.id, label, level: Number(heading.tagName.slice(1)), ...(summary ? { summary } : {}) });
  });
  return entries;
}
