import type {
  ReaderDocumentV2,
  ReaderV2CalloutKind,
  ReaderV2FlowNode,
  ReaderV2Image,
  ReaderV2PhrasingNode,
  ReaderV2Table,
  ReaderV2TableCell,
  ReaderV2TableRow,
} from "./reader-document-v2-contract";

export interface SerializeReaderV2GfmOptions {
  /** Optional document title prepended as `# Title` when the AST does not already lead with an identical h1. */
  title?: string;
}

type InlineContext = {
  atLineStart: boolean;
  inTableCell: boolean;
};

const CALLOUT_GFM_TAG: Record<ReaderV2CalloutKind, string> = {
  caution: "CAUTION",
  important: "IMPORTANT",
  "key-point": "IMPORTANT",
  note: "NOTE",
  tip: "TIP",
  warning: "WARNING",
};

function maxBacktickRun(value: string): number {
  let max = 0;
  for (const match of value.matchAll(/`+/gu)) {
    if (match[0].length > max) max = match[0].length;
  }
  return max;
}

function wrapInlineMarker(inner: string, marker: string): string {
  if (!inner) return "";
  const leading = /^\s+/u.exec(inner)?.[0] ?? "";
  const trailing = /\s+$/u.exec(inner)?.[0] ?? "";
  const core = inner.slice(leading.length, inner.length - trailing.length);
  if (!core) return inner;
  return `${leading}${marker}${core}${marker}${trailing}`;
}

function escapeMarkdownUrl(url: string): string {
  return url.replaceAll("(", "%28").replaceAll(")", "%29");
}

function formatTitleAttr(title: string | null | undefined): string {
  if (!title) return "";
  const cleaned = title.replace(/["\r\n]+/gu, " ").trim();
  return cleaned ? ` "${cleaned}"` : "";
}

function imageToGfm(image: ReaderV2Image): string {
  const alt = image.alt.replace(/[[\]\r\n]+/gu, " ").trim();
  return `![${alt}](${escapeMarkdownUrl(image.url)}${formatTitleAttr(image.title)})`;
}

function inlineCodeToGfm(value: string, ctx: InlineContext): string {
  const normalized = ctx.inTableCell ? value.replace(/\r?\n/gu, " ").replaceAll("|", "\\|") : value.replace(/\r?\n/gu, " ");
  const fence = "`".repeat(Math.max(1, maxBacktickRun(normalized) + 1));
  const needsPadding =
    normalized.startsWith("`") ||
    normalized.endsWith("`") ||
    (normalized.startsWith(" ") && normalized.endsWith(" ") && normalized.trim().length > 0);
  return needsPadding ? `${fence} ${normalized} ${fence}` : `${fence}${normalized}${fence}`;
}

function escapeLiteralGfmText(raw: string, ctx: InlineContext): string {
  let text = ctx.inTableCell ? raw.replace(/\r?\n/gu, " ") : raw;
  // Prevent literal text nodes from forging HTML tags, Markdown links, or table pipes.
  text = text
    .replace(/<(?=[A-Za-z!/?])/gu, "\\<")
    .replace(/\[(?=[^\n\]]*\])/gu, "\\[")
    .replace(/\]\(/gu, "]\\(");
  if (ctx.inTableCell) {
    text = text.replaceAll("|", "\\|");
  }
  const escapeLineLead = (line: string) =>
    line.replace(/^(\s*)(#{1,6}(?=\s|$)|>|[-+*](?=\s)|(\d+)\.(?=\s))/u, (_m, ws: string, token: string, digits?: string) =>
      digits ? `${ws}${digits}\\.` : `${ws}\\${token}`,
    );
  if (ctx.inTableCell) return text;
  const lines = text.split("\n");
  return lines
    .map((line, index) => (index === 0 ? (ctx.atLineStart ? escapeLineLead(line) : line) : escapeLineLead(line)))
    .join("\n");
}

function phrasingNodeToGfm(node: ReaderV2PhrasingNode, ctx: InlineContext): string {
  switch (node.type) {
    case "text":
      return escapeLiteralGfmText(node.value, ctx);
    case "break":
      return ctx.inTableCell ? " " : "  \n";
    case "inlineCode":
      return inlineCodeToGfm(node.value, ctx);
    case "strong":
      return wrapInlineMarker(phrasingListToGfm(node.children, { ...ctx, atLineStart: false }), "**");
    case "emphasis":
    case "cite":
      return wrapInlineMarker(phrasingListToGfm(node.children, { ...ctx, atLineStart: false }), "*");
    case "delete":
      return wrapInlineMarker(phrasingListToGfm(node.children, { ...ctx, atLineStart: false }), "~~");
    case "quote":
      return `"${phrasingListToGfm(node.children, { ...ctx, atLineStart: false })}"`;
    case "anchor":
    case "abbreviation":
    case "insert":
    case "keyboard":
    case "mark":
    case "subscript":
    case "superscript":
      return phrasingListToGfm(node.children, ctx);
    case "link": {
      const normalized = phrasingListToGfm(node.children, { atLineStart: false, inTableCell: true })
        .replace(/\s*\n\s*/gu, " ")
        .replace(/[ \t]+/gu, " ");
      const leadingSpace = normalized.startsWith(" ") ? " " : "";
      const trailingSpace = normalized.endsWith(" ") ? " " : "";
      const label = normalized.trim();
      if (!label) return "";
      return `${leadingSpace}[${label}](${escapeMarkdownUrl(node.url)}${formatTitleAttr(node.title)})${trailingSpace}`;
    }
    case "image":
      return imageToGfm(node);
    case "math": {
      const expr = node.value.trim();
      if (!expr) return "";
      const clean = ctx.inTableCell ? expr.replace(/\r?\n/gu, " ").replaceAll("|", "\\|") : expr;
      return clean.includes("$") ? `\\(${clean}\\)` : `$${clean}$`;
    }
    case "footnoteReference":
      return `[^${node.identifier}]`;
  }
}

function phrasingListToGfm(nodes: readonly ReaderV2PhrasingNode[], ctx: InlineContext): string {
  let out = "";
  let atLineStart = ctx.atLineStart;
  for (const node of nodes) {
    const chunk = phrasingNodeToGfm(node, { ...ctx, atLineStart });
    out += chunk;
    if (chunk.length > 0) {
      atLineStart = chunk.endsWith("\n");
    }
  }
  return out;
}

function cellToGfm(cell: ReaderV2TableCell): string {
  const parts = cell.children
    .map((block) => flowNodeToGfm(block, true).replace(/\s*\n+\s*/gu, " ").trim())
    .filter(Boolean);
  return parts.join(" ").replaceAll("\n", " ").trim();
}

function alignMarker(align: "center" | "left" | "right" | null | undefined): string {
  if (align === "left") return ":---";
  if (align === "right") return "---:";
  if (align === "center") return ":---:";
  return "---";
}

function expandRowCells(row: ReaderV2TableRow): { text: string; align: "center" | "left" | "right" | null }[] {
  const out: { text: string; align: "center" | "left" | "right" | null }[] = [];
  for (const cell of row.children) {
    const text = cellToGfm(cell);
    const span = Math.max(1, cell.colSpan || 1);
    out.push({ align: cell.align, text });
    for (let i = 1; i < span; i += 1) {
      out.push({ align: cell.align, text: "" });
    }
  }
  return out;
}

function tableToGfm(table: ReaderV2Table): string {
  const headRows = table.head?.children ?? [];
  const bodyRows = table.bodies.flatMap((section) => section.children);
  const footRows = table.foot?.children ?? [];
  const allRows = [...headRows, ...bodyRows, ...footRows];
  if (allRows.length === 0) return "";

  const expanded = allRows.map(expandRowCells);
  const colCount = Math.max(0, ...expanded.map((row) => row.length));
  if (colCount === 0) return "";

  const hasExplicitHead = headRows.length > 0;
  const headerCells = hasExplicitHead ? expanded[0]! : expanded[0]!;
  const dataRows = expanded.slice(1);

  const alignments = Array.from({ length: colCount }, (_, col) => {
    for (const row of expanded) {
      const align = row[col]?.align;
      if (align) return align;
    }
    return null;
  });

  const formatRow = (cells: { text: string }[]) => {
    const padded = Array.from({ length: colCount }, (_, col) => cells[col]?.text ?? "");
    return `| ${padded.join(" | ")} |`;
  };

  const lines = [
    formatRow(headerCells),
    `| ${alignments.map(alignMarker).join(" | ")} |`,
    ...dataRows.map(formatRow),
  ];

  const caption = phrasingListToGfm(table.caption, { atLineStart: false, inTableCell: false }).trim();
  return caption ? `${lines.join("\n")}\n\n*${caption}*` : lines.join("\n");
}

function indentLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `${prefix}${line}` : ""))
    .join("\n");
}

function flowNodeToGfm(node: ReaderV2FlowNode, inTableCell = false): string {
  const ctx: InlineContext = { atLineStart: !inTableCell, inTableCell };
  switch (node.type) {
    case "heading": {
      const text = phrasingListToGfm(node.children, { atLineStart: false, inTableCell }).replace(/\s*\n+\s*/gu, " ").trim();
      return text ? `${"#".repeat(node.depth)} ${text}` : "";
    }
    case "paragraph":
      return phrasingListToGfm(node.children, ctx).trim();
    case "section":
      return flowListToGfm(node.children);
    case "blockquote": {
      const inner = flowListToGfm(node.children);
      const bodyLines = inner
        ? inner.split("\n").map((line) => (line.length > 0 ? `> ${line}` : ">"))
        : [];
      if (node.callout) {
        const tag = CALLOUT_GFM_TAG[node.callout];
        return [`> [!${tag}]`, ...bodyLines].join("\n");
      }
      return bodyLines.join("\n");
    }
    case "list": {
      const start = node.start ?? 1;
      const items = node.children
        .map((item, idx) => {
          const marker = node.ordered ? `${start + idx}. ` : "- ";
          const pad = " ".repeat(marker.length);
          const body = flowListToGfm(item.children);
          if (!body) return "";
          const [first = "", ...rest] = body.split("\n");
          if (rest.length === 0) return `${marker}${first}`;
          return `${marker}${first}\n${rest.map((line) => (line.length > 0 ? `${pad}${line}` : "")).join("\n")}`;
        })
        .filter(Boolean);
      return items.join(node.spread ? "\n\n" : "\n");
    }
    case "algorithm": {
      const caption = phrasingListToGfm(node.caption, { atLineStart: false, inTableCell: false })
        .replace(/\s*\n+\s*/gu, " ")
        .trim();
      const lines = node.children.map((line) => {
        const text = phrasingListToGfm(line.children, { atLineStart: false, inTableCell: false })
          .replace(/\s*\n+\s*/gu, " ")
          .trim();
        const pad = "  ".repeat(line.indent);
        const prefix = line.number ? `${line.number} ` : "";
        return `> ${prefix}${pad}${text}`.trimEnd();
      });
      return caption ? [`> ${caption}`, ">", ...lines].join("\n") : lines.join("\n");
    }
    case "code": {
      const body = node.value.replace(/\n$/u, "");
      const fence = "`".repeat(Math.max(3, maxBacktickRun(body) + 1));
      const info = [node.lang, node.meta].filter(Boolean).join(" ").trim();
      const block = `${fence}${info}\n${body}\n${fence}`;
      const caption = node.caption
        ? phrasingListToGfm(node.caption, ctx).replace(/\s*\n+\s*/gu, " ").trim()
        : "";
      return caption ? `${block}\n\n${caption.includes("*") ? caption : `*${caption}*`}` : block;
    }
    case "descriptionList": {
      const lines: string[] = [];
      for (const item of node.children) {
        if (item.type === "descriptionTerm") {
          const term = phrasingListToGfm(item.children, { atLineStart: false, inTableCell }).replace(/\s*\n+\s*/gu, " ").trim();
          if (term) lines.push(lines.length ? `\n**${term}**` : `**${term}**`);
        } else {
          const body = flowListToGfm(item.children);
          if (body) lines.push(indentLines(body, ":   ").replace(/^:   /u, ": "));
        }
      }
      return lines.join("\n");
    }
    case "figure": {
      const images = node.media.map(imageToGfm);
      const caption = phrasingListToGfm(node.caption, ctx).replace(/\s*\n+\s*/gu, " ").trim();
      const credit = phrasingListToGfm(node.credit, ctx).replace(/\s*\n+\s*/gu, " ").trim();
      const parts = [...images];
      if (caption) parts.push(caption.includes("*") ? caption : `*${caption}*`);
      if (credit) parts.push(credit);
      return parts.join("\n\n");
    }
    case "math": {
      const expr = node.value.trim();
      if (!expr) return "";
      if (!node.display) return expr.includes("$") ? `\\(${expr}\\)` : `$${expr}$`;
      return `$$\n${expr}\n$$`;
    }
    case "table":
      return tableToGfm(node);
    case "footnoteDefinition": {
      const body = flowListToGfm(node.children);
      if (!body) return "";
      const [first = "", ...rest] = body.split("\n");
      const tail = rest.length > 0 ? `\n${indentLines(rest.join("\n"), "    ")}` : "";
      return `[^${node.identifier}]: ${first}${tail}`;
    }
    case "thematicBreak":
      return "---";
  }
}

function flowListToGfm(nodes: readonly ReaderV2FlowNode[]): string {
  return nodes
    .map((node) => flowNodeToGfm(node, false))
    .filter((chunk) => chunk.length > 0)
    .join("\n\n");
}

function comparableHeading(value: string): string {
  return value.replace(/\s+/gu, " ").trim().toLowerCase();
}

function leadingHeadingText(nodes: readonly ReaderV2FlowNode[]): string | undefined {
  const first = nodes[0];
  if (!first) return undefined;
  if (first.type === "heading" && first.depth === 1) {
    return phrasingNodeListToPlain(first.children).trim();
  }
  if (first.type === "section") return leadingHeadingText(first.children);
  return undefined;
}

/**
 * Pure serializer from `ReaderDocumentV2` to GitHub-Flavored Markdown (`agent.gfm.v1`).
 * Eliminates any secondary HTML-to-Markdown DOM parser (`turndown`).
 */
export function readerDocumentV2ToGfm(
  document: ReaderDocumentV2,
  options: SerializeReaderV2GfmOptions = {},
): string {
  const body = flowListToGfm(document.children).trim();
  const title = options.title?.replace(/\s+/gu, " ").trim();
  if (!title) return body;
  const firstH1 = leadingHeadingText(document.children);
  if (firstH1 && comparableHeading(firstH1) === comparableHeading(title)) {
    return body;
  }
  return body ? `# ${title}\n\n${body}` : `# ${title}`;
}

function phrasingNodeToPlain(node: ReaderV2PhrasingNode): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
      return node.value;
    case "math":
      return node.value;
    case "break":
      return "\n";
    case "image":
      return node.alt;
    case "footnoteReference":
      return node.label.startsWith("[") && node.label.endsWith("]") ? node.label : `[${node.label}]`;
    case "anchor":
    case "abbreviation":
    case "cite":
    case "delete":
    case "emphasis":
    case "insert":
    case "keyboard":
    case "link":
    case "mark":
    case "quote":
    case "strong":
    case "subscript":
    case "superscript":
      return phrasingNodeListToPlain(node.children);
  }
}

function phrasingNodeListToPlain(nodes: readonly ReaderV2PhrasingNode[]): string {
  return nodes.map(phrasingNodeToPlain).join("");
}

function flowNodeToPlain(node: ReaderV2FlowNode): string {
  switch (node.type) {
    case "heading":
    case "paragraph":
      return phrasingNodeListToPlain(node.children).trim();
    case "section":
    case "blockquote":
    case "footnoteDefinition":
      return flowListToPlain(node.children);
    case "list":
      return node.children
        .map((item) => flowListToPlain(item.children))
        .filter(Boolean)
        .join("\n");
    case "algorithm": {
      const caption = phrasingNodeListToPlain(node.caption).trim();
      const lines = node.children.map((line) => {
        const text = phrasingNodeListToPlain(line.children).trim();
        const pad = "  ".repeat(line.indent);
        const prefix = line.number ? `${line.number} ` : "";
        return `${prefix}${pad}${text}`.trimEnd();
      });
      return [caption, ...lines].filter(Boolean).join("\n");
    }
    case "code": {
      const body = node.value.trim();
      const caption = node.caption ? phrasingNodeListToPlain(node.caption).trim() : "";
      return [body, caption].filter(Boolean).join("\n");
    }
    case "descriptionList":
      return node.children
        .map((item) =>
          item.type === "descriptionTerm"
            ? phrasingNodeListToPlain(item.children).trim()
            : flowListToPlain(item.children),
        )
        .filter(Boolean)
        .join("\n");
    case "math":
      return node.value.trim();
    case "figure": {
      const mediaAlt = node.media.map((img) => img.alt.trim()).filter(Boolean).join(" ");
      const caption = phrasingNodeListToPlain(node.caption).trim();
      const credit = phrasingNodeListToPlain(node.credit).trim();
      return [mediaAlt, caption, credit].filter(Boolean).join("\n");
    }
    case "table": {
      const rows = [
        ...(node.head?.children ?? []),
        ...node.bodies.flatMap((section) => section.children),
        ...(node.foot?.children ?? []),
      ];
      const rowLines = rows
        .map((row) =>
          row.children
            .map((cell) => flowListToPlain(cell.children).replace(/\s+/gu, " ").trim())
            .join(" | ")
            .trim(),
        )
        .filter(Boolean);
      const caption = phrasingNodeListToPlain(node.caption).trim();
      return [caption, ...rowLines].filter(Boolean).join("\n");
    }
    case "thematicBreak":
      return "";
  }
}

function flowListToPlain(nodes: readonly ReaderV2FlowNode[]): string {
  return nodes
    .map(flowNodeToPlain)
    .filter((chunk) => chunk.length > 0)
    .join("\n\n");
}

/**
 * Pure serializer from `ReaderDocumentV2` to readable plain text (`selection.text.v1`).
 */
export function readerDocumentV2ToPlainText(document: ReaderDocumentV2): string {
  return flowListToPlain(document.children).trim();
}
