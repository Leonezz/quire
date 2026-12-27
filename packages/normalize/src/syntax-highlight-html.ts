import { parseHTML } from "linkedom";

const DECORATION_CLASSES = new Set([
  "artwork",
  "ascii",
  "chroma",
  "code",
  "codehilite",
  "copy",
  "highlight",
  "highlighter-rouge",
  "highlighttable",
  "line",
  "lntable",
  "lntd",
  "newpage",
  "nohighlight",
  "notranslate",
  "plain",
  "plaintext",
  "prod",
  "rouge-code",
  "rouge-gutter",
  "rouge-table",
  "sourcecode",
  "text",
]);

function classNames(element: Element) {
  return Array.from(element.classList, (value) => value.toLowerCase());
}

function languageFromElements(elements: readonly (Element | null | undefined)[]) {
  for (const candidate of elements) {
    if (!candidate) continue;
    const dataLang = candidate.getAttribute("data-lang") ?? candidate.getAttribute("data-language");
    if (dataLang && /^[a-z][a-z0-9_+-]{0,31}$/iu.test(dataLang.trim())) {
      return dataLang.trim().toLowerCase();
    }
    for (const value of classNames(candidate)) {
      const match = /^(?:language-|lang-|highlight-source-|brush:)([a-z0-9_+-]+)$/u.exec(value);
      if (match?.[1]) return match[1];
    }
  }
  for (const candidate of elements) {
    if (!candidate) continue;
    const candidates = classNames(candidate).filter(
      (value) =>
        !DECORATION_CLASSES.has(value) &&
        !/^[a-z]{1,2}$/u.test(value) && // Ignore obfuscated 1-2 letter CSS-in-JS classes (e.g. Medium's "pp pq pr")
        /^[a-z][a-z0-9_+-]{1,31}$/u.test(value),
    );
    if (candidates.length === 1) return candidates[0];
  }
  return undefined;
}

/** A code block's text with each <br> as a line end, the way the page shows it. */
export function textWithBreaks(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (node.nodeType === 1 && (node as Element).tagName.toLowerCase() === "br")
    return "\n";
  return Array.from(node.childNodes, (child) => textWithBreaks(child)).join("");
}

function stripInlineCodeChrome(pre: Element): boolean {
  let stripped = false;
  // Remove inline line-number spans (Hugo Chroma .ln/.lnt) and copy buttons inside <pre>.
  for (const chrome of Array.from(
    pre.querySelectorAll("button, .copy-code-button, span.ln, span.lnt, span.line-number, [data-line-number]"),
  )) {
    // Only strip a span.ln/.lnt if its text is purely digits + whitespace.
    if (chrome.tagName.toLowerCase() === "span" && !/^\s*\d+\s*$/u.test(chrome.textContent ?? "")) {
      continue;
    }
    chrome.remove();
    stripped = true;
  }
  return stripped;
}

function codeText(pre: Element) {
  stripInlineCodeChrome(pre);
  // Inline code fragments in a grammar or example do not own the whole pre.
  const code = Array.from(pre.children).find((child) => child.tagName.toLowerCase() === "code");
  const codeRoot = code && Array.from(pre.childNodes).every((n) => n === code || !n.textContent?.trim()) ? code : pre;
  const lines = Array.from(codeRoot.children).filter((child) =>
    child.classList.contains("line"),
  );
  const value = lines.length
    ? lines.map((line) => textWithBreaks(line).replace(/\n$/u, "")).join("\n")
    : textWithBreaks(codeRoot);
  return value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) =>
      line.replace(/^[\t \u00a0]+/u, (indentation) =>
        indentation.replaceAll("\u00a0", " "),
      ),
    )
    .join("\n")
    .replace(/\n$/u, "");
}

function isPureLineNumberPre(pre: Element): boolean {
  const text = (pre.textContent ?? "").trim();
  return text.length > 0 && /^\d+(?:[\s\r\n]+\d+)*$/u.test(text);
}

function buildCleanPre(document: Document, original: Element, source: string, language?: string) {
  const pre = document.createElement("pre");
  if (original.id) pre.id = original.id;
  const code = document.createElement("code");
  if (language) code.classList.add(`language-${language}`);
  code.textContent = source;
  // Keep the identifiers of definitions flattened into this literal. They
  // resolve against the raw block during document construction.
  for (const target of original.querySelectorAll("[id], a[name]")) {
    const id = target.id || target.getAttribute("name");
    if (!id) continue;
    const marker = document.createElement("span");
    marker.id = id;
    code.append(marker);
  }
  pre.append(code);
  return pre;
}

function hasPreNeedingNormalization(html: string): boolean {
  const lower = html.toLowerCase();
  let index = 0;
  while (index < lower.length) {
    const start = lower.indexOf("<pre", index);
    if (start < 0) return false;
    const next = lower[start + 4];
    if (next && !/[\s>]/u.test(next)) {
      index = start + 4;
      continue;
    }
    const tagEnd = lower.indexOf(">", start);
    if (tagEnd < 0) return false;
    if (/\bclass\s*=/iu.test(html.slice(start, tagEnd))) return true;
    const close = lower.indexOf("</pre>", tagEnd);
    const body = close < 0 ? html.slice(tagEnd + 1) : html.slice(tagEnd + 1, close);
    if (/<(?:br|button|span)\b/iu.test(body)) return true;
    index = close < 0 ? lower.length : close + 6;
  }
  return false;
}

export function normalizeSyntaxHighlightingHtml(html: string) {
  const looksHighlightable =
    /(?:\b(?:gutter|rouge-gutter|rouge-code|lntable|highlighttable|highlighter-rouge|sourceCode|codehilite|copy-code-button|line-number)\b|data-line-number|data-lang(?:uage)?=)/iu.test(
      html,
    ) || hasPreNeedingNormalization(html);
  if (!looksHighlightable) return { html, replacements: 0 };
  const document = parseHTML(`<html><body>${html}</body></html>`).document;
  let replacements = 0;

  // 1. Two-column syntax-highlight tables:
  //    - Hexo: figure.highlight / div.highlight > table (td.gutter + td.code)
  //    - Hugo Chroma: div.highlight > div.chroma > table.lntable (2x td.lntd)
  //    - Jekyll Rouge: div.highlighter-rouge table.rouge-table (td.rouge-gutter + td.rouge-code)
  for (const table of Array.from(document.body.querySelectorAll("table"))) {
    const cells = Array.from(table.querySelectorAll("td, th"));
    if (cells.length !== 2) continue;

    let codeCell: Element | undefined;
    if (cells[0]!.classList.contains("gutter") && cells[1]!.classList.contains("code")) {
      codeCell = cells[1]!;
    } else if (cells[0]!.classList.contains("rouge-gutter") && cells[1]!.classList.contains("rouge-code")) {
      codeCell = cells[1]!;
    } else if (
      (table.classList.contains("lntable") || table.classList.contains("highlighttable")) &&
      cells[0]!.querySelector("pre") &&
      cells[1]!.querySelector("pre") &&
      isPureLineNumberPre(cells[0]!.querySelector("pre")!)
    ) {
      codeCell = cells[1]!;
    }
    if (!codeCell) continue;

    const preElements = Array.from(codeCell.querySelectorAll("pre"));
    if (preElements.length !== 1) continue;
    const rawPre = preElements[0]!;
    const wrapper =
      table.closest("figure.highlight, div.highlighter-rouge, div.highlight, div.codehilite") ?? table;
    const captions =
      wrapper !== table
        ? Array.from(wrapper.children).filter((child) => child.tagName.toLowerCase() === "figcaption")
        : [];
    if (
      wrapper !== table &&
      captions.length > 0 &&
      Array.from(wrapper.children).some((child) => !child.contains(table) && !captions.includes(child))
    ) {
      continue;
    }

    const language = languageFromElements([
      rawPre.querySelector("code"),
      rawPre,
      codeCell,
      table,
      wrapper,
      wrapper.parentElement,
    ]);
    const source = codeText(rawPre);
    if (!source.trim()) continue;

    const cleanPre = buildCleanPre(document, rawPre, source, language);
    if (captions.length > 0) {
      table.replaceWith(cleanPre);
    } else {
      wrapper.replaceWith(cleanPre);
    }
    replacements += 1;
  }

  // 2. Standalone <pre> normalization:
  //    - Strip copy buttons & inline line-number spans
  //    - Convert <br>-delimited <pre> (Medium / Shiki) into newline-delimited <pre><code>
  //    - Propagate language classes from <pre class="python"> / .highlighter-rouge / .sourceCode onto <code>
  for (const pre of Array.from(document.body.querySelectorAll("pre"))) {
    if (pre.querySelector("pre")) continue;
    const hadBr = pre.querySelector("br") !== null;
    const strippedChrome = stripInlineCodeChrome(pre);
    const codeChild = Array.from(pre.children).find((c) => c.tagName.toLowerCase() === "code");
    const wrapper = pre.closest("div.highlighter-rouge, div.sourceCode, div.highlight");
    const language = languageFromElements([codeChild, pre, wrapper]);
    const codeAlreadyHasLang = codeChild
      ? classNames(codeChild).some((cls) => cls.startsWith("language-") || cls.startsWith("lang-"))
      : false;

    if (hadBr || strippedChrome || (language && !codeAlreadyHasLang)) {
      const source = codeText(pre);
      const cleanPre = buildCleanPre(document, pre, source, language);
      pre.replaceWith(cleanPre);
      replacements += 1;
    }
  }

  return {
    html: replacements > 0 ? document.body.innerHTML : html,
    replacements,
  };
}
