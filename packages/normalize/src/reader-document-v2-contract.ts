import { z } from "zod";

export type ReaderV2Text = { type: "text"; value: string };

export type ReaderV2PhrasingParent = {
  children: ReaderV2PhrasingNode[];
  type:
    | "cite"
    | "delete"
    | "emphasis"
    | "insert"
    | "keyboard"
    | "mark"
    | "quote"
    | "strong"
    | "subscript"
    | "superscript";
};

export type ReaderV2Abbreviation = {
  children: ReaderV2PhrasingNode[];
  title: string | null;
  type: "abbreviation";
};

export type ReaderV2Link = {
  children: ReaderV2PhrasingNode[];
  targetAnchor?: string | null;
  title: string | null;
  type: "link";
  url: string;
};

export type ReaderV2Image = {
  alt: string;
  /** Authored pixel density descriptor (> 1, e.g. 2 or 3 from `srcset="... 2x"` or `@2x` URLs) used to scale natural pixels to 1x logical CSS pixels when no explicit width/maxDisplayWidth was declared. */
  dpr?: number;
  /** Intrinsic pixel size when the source declared both dimensions; reserves aspect ratio before load. */
  height?: number;
  /** Authored CSS/HTML pixel width cap (`style="width/max-width: Npx"` or single-sided `width="N"`). */
  maxDisplayWidth?: number;
  title: string | null;
  type: "image";
  url: string;
  width?: number;
};

export type ReaderV2Math = {
  display: boolean;
  format: "mathml" | "tex";
  label: string | null;
  type: "math";
  value: string;
};

export type ReaderV2FootnoteReference = {
  identifier: string;
  label: string;
  type: "footnoteReference";
};

export type ReaderV2PhrasingNode =
  | ReaderV2Abbreviation
  | { type: "anchor"; anchor: string; children: ReaderV2PhrasingNode[] }
  | ReaderV2FootnoteReference
  | ReaderV2Image
  | ReaderV2Link
  | ReaderV2Math
  | ReaderV2PhrasingParent
  | ReaderV2Text
  | { type: "break" }
  | { type: "inlineCode"; value: string };

export type ReaderV2Heading = {
  anchor?: string | null;
  children: ReaderV2PhrasingNode[];
  depth: 1 | 2 | 3 | 4 | 5 | 6;
  type: "heading";
};

export type ReaderV2Paragraph = {
  children: ReaderV2PhrasingNode[];
  type: "paragraph";
};

export type ReaderV2Section = {
  anchor?: string | null;
  children: ReaderV2FlowNode[];
  type: "section";
};

/** What a callout box says it is; the reader labels the box by it. */
export const READER_V2_CALLOUT_KINDS = ["note", "tip", "important", "key-point", "warning", "caution"] as const;
export type ReaderV2CalloutKind = (typeof READER_V2_CALLOUT_KINDS)[number];

export type ReaderV2Blockquote = {
  /** Set when the source drew the block as a callout (a note, a key point, a warning) rather than a quotation. */
  callout?: ReaderV2CalloutKind;
  children: ReaderV2FlowNode[];
  type: "blockquote";
};

export type ReaderV2List = {
  children: ReaderV2ListItem[];
  ordered: boolean;
  spread: boolean;
  start: number | null;
  type: "list";
};

export type ReaderV2ListItem = {
  anchor?: string;
  children: ReaderV2FlowNode[];
  spread: boolean;
  type: "listItem";
};

export type ReaderV2AlgorithmLine = {
  children: ReaderV2PhrasingNode[];
  indent: number;
  number: string | null;
  type: "algorithmLine";
};

export type ReaderV2Algorithm = {
  anchor?: string | null;
  caption: ReaderV2PhrasingNode[];
  children: ReaderV2AlgorithmLine[];
  type: "algorithm";
};

export type ReaderV2Code = {
  lang: string | null;
  meta: string | null;
  type: "code";
  value: string;
};

export type ReaderV2Figure = {
  caption: ReaderV2PhrasingNode[];
  credit: ReaderV2PhrasingNode[];
  media: ReaderV2Image[];
  type: "figure";
};

export type ReaderV2TableCell = {
  align: "center" | "left" | "right" | null;
  children: ReaderV2FlowNode[];
  colSpan: number;
  header: boolean;
  rowSpan: number;
  scope: "col" | "colgroup" | "row" | "rowgroup" | null;
  type: "tableCell";
};

export type ReaderV2TableRow = {
  children: ReaderV2TableCell[];
  type: "tableRow";
};

export type ReaderV2TableSection = {
  children: ReaderV2TableRow[];
  type: "tableSection";
};

export type ReaderV2Table = {
  bodies: ReaderV2TableSection[];
  caption: ReaderV2PhrasingNode[];
  foot: ReaderV2TableSection | null;
  head: ReaderV2TableSection | null;
  type: "table";
};

export type ReaderV2FootnoteDefinition = {
  children: ReaderV2FlowNode[];
  identifier: string;
  label: string;
  type: "footnoteDefinition";
};

export type ReaderV2FlowNode =
  | ReaderV2Algorithm
  | ReaderV2Blockquote
  | ReaderV2Code
  | ReaderV2Figure
  | ReaderV2FootnoteDefinition
  | ReaderV2Heading
  | ReaderV2List
  | ReaderV2Math
  | ReaderV2Paragraph
  | ReaderV2Section
  | ReaderV2Table
  | { type: "thematicBreak" };

export type ReaderV2Loss = {
  code: string;
  fallback: "children" | "omitted" | "text";
  sourcePath: string;
  sourceTag: string;
};

export type ReaderDocumentV2 = {
  children: ReaderV2FlowNode[];
  losses: ReaderV2Loss[];
  type: "root";
};

/** Figure crops of a PDF's text view, served by the app itself (`quire-figure://<materialId>/<n>.png`). */
const FIGURE_PROTOCOL = "quire-figure:";

/** One figure a page embeds as base64 (harvard-annotated-transformer's PNGs) can be at most this large, decoded. */
export const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
/** Raster types only: an SVG is a document of its own, and a page's embedded one is never trusted. */
const INLINE_IMAGE_URL = /^data:image\/(?:avif|gif|jpeg|png|webp);base64,[A-Za-z\d+/]+={0,2}$/u;

/** A base64 data: URL of a raster image within MAX_INLINE_IMAGE_BYTES, written without whitespace. */
export function isInlineImageUrl(value: string) {
  return value.length <= Math.ceil((MAX_INLINE_IMAGE_BYTES * 4) / 3) + 64 && INLINE_IMAGE_URL.test(value);
}

function isAllowedUrl(value: string, purpose: "image" | "link") {
  if (purpose === "image" && value.startsWith("data:")) return isInlineImageUrl(value);
  try {
    const parsed = new URL(value);
    if (purpose === "link" && parsed.protocol === "mailto:") return true;
    if (purpose === "image" && parsed.protocol === FIGURE_PROTOCOL) return parsed.username === "" && parsed.password === "";
    return ["http:", "https:"].includes(parsed.protocol) && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

const titleSchema = z.string().nullable();
const nonEmptyString = z.string().min(1);
type ReaderV2AnyNode = ReaderV2AlgorithmLine | ReaderV2FlowNode | ReaderV2ListItem | ReaderV2PhrasingNode | ReaderV2TableCell | ReaderV2TableRow | ReaderV2TableSection;
const readerV2NodeSchema: z.ZodType<unknown> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), value: z.string() }).strict(),
    z.object({ type: z.literal("break") }).strict(),
    z.object({ type: z.literal("thematicBreak") }).strict(),
    z.object({ type: z.literal("inlineCode"), value: z.string() }).strict(),
    z.object({
      alt: z.string(),
      dpr: z.number().gt(1).max(8).optional(),
      height: z.number().int().min(1).max(20_000).optional(),
      maxDisplayWidth: z.number().int().min(1).max(20_000).optional(),
      title: titleSchema,
      type: z.literal("image"),
      url: z.string().refine((value) => isAllowedUrl(value, "image")),
      width: z.number().int().min(1).max(20_000).optional(),
    }).strict(),
    z.object({
      children: z.array(readerV2NodeSchema),
      targetAnchor: nonEmptyString.nullable().optional(),
      title: titleSchema,
      type: z.literal("link"),
      url: z.string().refine((value) => isAllowedUrl(value, "link")),
    }).strict(),
    ...(["cite", "delete", "emphasis", "insert", "keyboard", "mark", "quote", "strong", "subscript", "superscript"] as const).map((type) =>
      z.object({ children: z.array(readerV2NodeSchema), type: z.literal(type) }).strict(),
    ),
    z.object({ children: z.array(readerV2NodeSchema), title: titleSchema, type: z.literal("abbreviation") }).strict(),
    z.object({ anchor: nonEmptyString, children: z.array(readerV2NodeSchema), type: z.literal("anchor") }).strict(),
    z.object({
      display: z.boolean(),
      format: z.enum(["mathml", "tex"]),
      label: titleSchema,
      type: z.literal("math"),
      value: z.string(),
    }).strict(),
    z.object({ identifier: nonEmptyString, label: nonEmptyString, type: z.literal("footnoteReference") }).strict(),
    z.object({
      anchor: nonEmptyString.nullable().optional(),
      children: z.array(readerV2NodeSchema),
      depth: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6)]),
      type: z.literal("heading"),
    }).strict(),
    z.object({ children: z.array(readerV2NodeSchema), type: z.literal("paragraph") }).strict(),
    z.object({
      anchor: nonEmptyString.nullable().optional(),
      children: z.array(readerV2NodeSchema),
      type: z.literal("section"),
    }).strict(),
    z.object({ callout: z.enum(READER_V2_CALLOUT_KINDS).optional(), children: z.array(readerV2NodeSchema), type: z.literal("blockquote") }).strict(),
    z.object({
      children: z.array(readerV2NodeSchema),
      ordered: z.boolean(),
      spread: z.boolean(),
      start: z.number().int().nullable(),
      type: z.literal("list"),
    }).strict(),
    z.object({ anchor: nonEmptyString.optional(), children: z.array(readerV2NodeSchema), spread: z.boolean(), type: z.literal("listItem") }).strict(),
    z.object({
      children: z.array(readerV2NodeSchema),
      indent: z.number().int().min(0).max(16),
      number: titleSchema,
      type: z.literal("algorithmLine"),
    }).strict(),
    z.object({
      anchor: nonEmptyString.nullable().optional(),
      caption: z.array(readerV2NodeSchema),
      children: z.array(readerV2NodeSchema).min(1),
      type: z.literal("algorithm"),
    }).strict(),
    z.object({ lang: titleSchema, meta: titleSchema, type: z.literal("code"), value: z.string() }).strict(),
    z.object({
      caption: z.array(readerV2NodeSchema),
      credit: z.array(readerV2NodeSchema),
      media: z.array(readerV2NodeSchema).min(1),
      type: z.literal("figure"),
    }).strict(),
    z.object({
      align: z.enum(["center", "left", "right"]).nullable(),
      children: z.array(readerV2NodeSchema),
      colSpan: z.number().int().min(1).max(1_000),
      header: z.boolean(),
      rowSpan: z.number().int().min(1).max(1_000),
      scope: z.enum(["col", "colgroup", "row", "rowgroup"]).nullable(),
      type: z.literal("tableCell"),
    }).strict(),
    z.object({ children: z.array(readerV2NodeSchema), type: z.literal("tableRow") }).strict(),
    z.object({ children: z.array(readerV2NodeSchema), type: z.literal("tableSection") }).strict(),
    z.object({
      bodies: z.array(readerV2NodeSchema),
      caption: z.array(readerV2NodeSchema),
      foot: readerV2NodeSchema.nullable(),
      head: readerV2NodeSchema.nullable(),
      type: z.literal("table"),
    }).strict(),
    z.object({
      children: z.array(readerV2NodeSchema),
      identifier: nonEmptyString,
      label: nonEmptyString,
      type: z.literal("footnoteDefinition"),
    }).strict(),
  ]),
);

function isPhrasing(node: ReaderV2AnyNode) {
  return ["abbreviation", "anchor", "break", "cite", "delete", "emphasis", "footnoteReference", "image", "inlineCode", "insert", "keyboard", "link", "mark", "quote", "strong", "subscript", "superscript", "text"].includes(node.type) || (node.type === "math" && !node.display);
}

function isFlow(node: ReaderV2AnyNode): node is ReaderV2FlowNode {
  return ["algorithm", "blockquote", "code", "figure", "footnoteDefinition", "heading", "list", "paragraph", "section", "table", "thematicBreak"].includes(node.type) || (node.type === "math" && node.display);
}

function phrasingChildrenAreValid(children: readonly ReaderV2AnyNode[], insideLink: boolean) {
  return children.every((child) => isPhrasing(child) && nodeHasValidGrammar(child, insideLink));
}

function flowChildrenAreValid(children: readonly ReaderV2AnyNode[]) {
  return children.every((child) => isFlow(child) && nodeHasValidGrammar(child, false));
}

function nodeHasValidGrammar(node: ReaderV2AnyNode, insideLink: boolean): boolean {
  if (node.type === "link" && insideLink) return false;
  switch (node.type) {
    case "abbreviation":
    case "anchor":
    case "cite":
    case "delete":
    case "emphasis":
    case "heading":
    case "insert":
    case "keyboard":
    case "mark":
    case "paragraph":
    case "quote":
    case "strong":
    case "subscript":
    case "superscript":
      return phrasingChildrenAreValid(node.children, insideLink);
    case "link":
      return phrasingChildrenAreValid(node.children, true);
    case "blockquote":
    case "footnoteDefinition":
    case "listItem":
    case "section":
    case "tableCell":
      return flowChildrenAreValid(node.children);
    case "algorithm":
      return phrasingChildrenAreValid(node.caption, false) &&
        node.children.length > 0 &&
        node.children.every((child) => child.type === "algorithmLine" && nodeHasValidGrammar(child, false));
    case "algorithmLine":
      return phrasingChildrenAreValid(node.children, false);
    case "list":
      return node.children.every((child) => child.type === "listItem" && nodeHasValidGrammar(child, false));
    case "figure":
      return node.media.every((child) => child.type === "image" && nodeHasValidGrammar(child, false)) &&
        phrasingChildrenAreValid(node.caption, false) && phrasingChildrenAreValid(node.credit, false);
    case "table":
      return (node.head === null || (node.head.type === "tableSection" && nodeHasValidGrammar(node.head, false))) &&
        node.bodies.every((section) => section.type === "tableSection" && nodeHasValidGrammar(section, false)) &&
        (node.foot === null || (node.foot.type === "tableSection" && nodeHasValidGrammar(node.foot, false))) &&
        phrasingChildrenAreValid(node.caption, false) &&
        (node.head !== null || node.bodies.length > 0 || node.foot !== null);
    case "tableSection":
      return node.children.every((child) => child.type === "tableRow" && nodeHasValidGrammar(child, false));
    case "tableRow":
      return node.children.every((child) => child.type === "tableCell" && nodeHasValidGrammar(child, false));
    case "math":
      return node.value.length > 0;
    default:
      return true;
  }
}

/** Resolve against what survived extraction, including forward references inside figures and tables.
 * Zod has already cloned the nodes, so this also repairs older stored payloads without changing them. */
function resolveReferences(children: ReaderV2FlowNode[]) {
  const anchors = new Set<string>();
  const definitions = new Set<string>();
  const links: ReaderV2Link[] = [];
  const references: { nodes: ReaderV2AnyNode[]; index: number; note: ReaderV2FootnoteReference }[] = [];
  let unique = true;
  function visit(nodes: ReaderV2AnyNode[]) {
    nodes.forEach((node, index) => {
      if ("anchor" in node && node.anchor) anchors.add(node.anchor);
      if (node.type === "link" && node.targetAnchor) links.push(node);
      if (node.type === "footnoteReference") references.push({ nodes, index, note: node });
      if (node.type === "footnoteDefinition") {
        if (definitions.has(node.identifier)) unique = false;
        definitions.add(node.identifier);
      }
      if ("children" in node) visit(node.children);
      if (node.type === "figure") {
        visit(node.caption);
        visit(node.credit);
      } else if (node.type === "algorithm") {
        visit(node.caption);
      } else if (node.type === "table") {
        visit(node.caption);
        if (node.head) visit(node.head.children);
        visit(node.bodies);
        if (node.foot) visit(node.foot.children);
      }
    });
  }
  visit(children);
  // A missing fragment still has its absolute source link. A legacy note has only its label.
  for (const link of links) if (link.targetAnchor && !anchors.has(link.targetAnchor)) delete link.targetAnchor;
  for (const { nodes, index, note } of references) {
    if (!definitions.has(note.identifier)) {
      nodes[index] = { type: "superscript", children: [{ type: "text", value: note.label }] };
    }
  }
  return unique;
}

const rawReaderDocumentV2Schema = z
  .object({
    children: z.array(readerV2NodeSchema),
    losses: z.array(z.object({
      code: nonEmptyString,
      fallback: z.enum(["children", "omitted", "text"]),
      sourcePath: nonEmptyString,
      sourceTag: nonEmptyString,
    }).strict()),
    type: z.literal("root"),
  })
  .strict()
  .transform((document, context) => {
    const children = document.children as ReaderV2AnyNode[];
    if (!flowChildrenAreValid(children)) {
      context.addIssue({ code: "custom", message: "Document nodes do not follow the Reader Document v2 grammar." });
    } else if (!resolveReferences(children as ReaderV2FlowNode[])) {
      context.addIssue({ code: "custom", message: "Footnote definition identifiers must be unique." });
    }
    return document;
  });

export const readerDocumentV2Schema = rawReaderDocumentV2Schema as unknown as z.ZodType<ReaderDocumentV2>;
