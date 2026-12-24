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
  anchor?: string | null;
  caption?: ReaderV2PhrasingNode[];
  lang: string | null;
  meta: string | null;
  type: "code";
  value: string;
};

export type ReaderV2DescriptionTerm = {
  anchor?: string | null;
  children: ReaderV2PhrasingNode[];
  type: "descriptionTerm";
};

export type ReaderV2DescriptionDetails = {
  anchor?: string | null;
  children: ReaderV2FlowNode[];
  type: "descriptionDetails";
};

export const READER_V2_DESCRIPTION_LIST_VARIANTS = ["metadata"] as const;
export type ReaderV2DescriptionListVariant =
  (typeof READER_V2_DESCRIPTION_LIST_VARIANTS)[number];

export type ReaderV2DescriptionList = {
  anchor?: string | null;
  children: (ReaderV2DescriptionDetails | ReaderV2DescriptionTerm)[];
  type: "descriptionList";
  variant?: ReaderV2DescriptionListVariant;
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
  | ReaderV2DescriptionList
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
/** Raster types and static vector diagrams sanitized before embedding; active SVG markup is never trusted. */
const INLINE_IMAGE_URL = /^data:image\/(?:avif|gif|jpeg|png|svg\+xml|webp);base64,[A-Za-z\d+/]+={0,2}$/u;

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
type ReaderV2AnyNode =
  | ReaderV2AlgorithmLine
  | ReaderV2DescriptionDetails
  | ReaderV2DescriptionTerm
  | ReaderV2FlowNode
  | ReaderV2ListItem
  | ReaderV2PhrasingNode
  | ReaderV2TableCell
  | ReaderV2TableRow
  | ReaderV2TableSection;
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
    z.object({
      anchor: nonEmptyString.nullable().optional(),
      caption: z.array(readerV2NodeSchema).optional(),
      lang: titleSchema,
      meta: titleSchema,
      type: z.literal("code"),
      value: z.string(),
    }).strict(),
    z.object({
      anchor: nonEmptyString.nullable().optional(),
      children: z.array(readerV2NodeSchema),
      type: z.literal("descriptionTerm"),
    }).strict(),
    z.object({
      anchor: nonEmptyString.nullable().optional(),
      children: z.array(readerV2NodeSchema),
      type: z.literal("descriptionDetails"),
    }).strict(),
    z.object({
      anchor: nonEmptyString.nullable().optional(),
      children: z.array(readerV2NodeSchema).min(1),
      type: z.literal("descriptionList"),
      variant: z.enum(READER_V2_DESCRIPTION_LIST_VARIANTS).optional(),
    }).strict(),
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
  return ["algorithm", "blockquote", "code", "descriptionList", "figure", "footnoteDefinition", "heading", "list", "paragraph", "section", "table", "thematicBreak"].includes(node.type) || (node.type === "math" && node.display);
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
    case "descriptionTerm":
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
    case "descriptionDetails":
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
    case "code":
      return node.caption === undefined || phrasingChildrenAreValid(node.caption, false);
    case "descriptionList":
      return node.children.length > 0 &&
        node.children.every((child) =>
          (child.type === "descriptionTerm" || child.type === "descriptionDetails") &&
          nodeHasValidGrammar(child, false),
        );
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
      } else if (node.type === "code" && node.caption) {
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

const CALLOUT_KIND_SET = new Set<string>(READER_V2_CALLOUT_KINDS);
const LOSS_FALLBACK_SET = new Set<string>(["children", "omitted", "text"]);
const ALIGN_SET = new Set<string>(["center", "left", "right"]);
const SCOPE_SET = new Set<string>(["col", "colgroup", "row", "rowgroup"]);
const PHRASING_PARENT_TYPES = new Set<string>([
  "cite",
  "delete",
  "emphasis",
  "insert",
  "keyboard",
  "mark",
  "quote",
  "strong",
  "subscript",
  "superscript",
]);
const hasOwn = Object.prototype.hasOwnProperty;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNonEmptyString(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length > 0);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isValidOptional(
  obj: Record<string, unknown>,
  key: string,
  check: (value: unknown) => boolean,
): number {
  if (!hasOwn.call(obj, key)) return 0;
  const value = obj[key];
  return value === undefined || check(value) ? 1 : -1;
}

type ParseRefs = {
  anchors: Set<string>;
  definitions: Set<string>;
  links: ReaderV2Link[];
  references: { nodes: ReaderV2AnyNode[]; index: number; note: ReaderV2FootnoteReference }[];
};

function validateImage(node: Record<string, unknown>): boolean {
  if (
    node.type !== "image" ||
    typeof node.alt !== "string" ||
    !isNullableString(node.title) ||
    typeof node.url !== "string" ||
    !isAllowedUrl(node.url, "image")
  ) {
    return false;
  }
  const dpr = isValidOptional(node, "dpr", (v) => typeof v === "number" && Number.isFinite(v) && v > 1 && v <= 8);
  const height = isValidOptional(node, "height", (v) => isIntInRange(v, 1, 20_000));
  const maxDisplayWidth = isValidOptional(node, "maxDisplayWidth", (v) => isIntInRange(v, 1, 20_000));
  const width = isValidOptional(node, "width", (v) => isIntInRange(v, 1, 20_000));
  if (dpr < 0 || height < 0 || maxDisplayWidth < 0 || width < 0) return false;
  return Object.keys(node).length === 4 + dpr + height + maxDisplayWidth + width;
}

function validatePhrasingList(
  value: unknown,
  insideLink: boolean,
  refs: ParseRefs,
): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const child = value[i];
    if (!isPlainRecord(child)) return false;
    const type = child.type;
    if (typeof type !== "string") return false;
    switch (type) {
      case "text":
      case "inlineCode":
        if (typeof child.value !== "string" || Object.keys(child).length !== 2) return false;
        break;
      case "break":
        if (Object.keys(child).length !== 1) return false;
        break;
      case "image":
        if (!validateImage(child)) return false;
        break;
      case "footnoteReference":
        if (
          !isNonEmptyString(child.identifier) ||
          !isNonEmptyString(child.label) ||
          Object.keys(child).length !== 3
        ) {
          return false;
        }
        refs.references.push({
          nodes: value as ReaderV2AnyNode[],
          index: i,
          note: child as unknown as ReaderV2FootnoteReference,
        });
        break;
      case "math":
        if (
          child.display !== false ||
          (child.format !== "mathml" && child.format !== "tex") ||
          !isNullableString(child.label) ||
          !isNonEmptyString(child.value) ||
          Object.keys(child).length !== 5
        ) {
          return false;
        }
        break;
      case "abbreviation":
        if (
          !isNullableString(child.title) ||
          Object.keys(child).length !== 3 ||
          !validatePhrasingList(child.children, insideLink, refs)
        ) {
          return false;
        }
        break;
      case "anchor":
        if (
          !isNonEmptyString(child.anchor) ||
          Object.keys(child).length !== 3 ||
          !validatePhrasingList(child.children, insideLink, refs)
        ) {
          return false;
        }
        refs.anchors.add(child.anchor);
        break;
      case "link": {
        if (insideLink) return false;
        if (
          !isNullableString(child.title) ||
          typeof child.url !== "string" ||
          !isAllowedUrl(child.url, "link")
        ) {
          return false;
        }
        const targetAnchor = isValidOptional(child, "targetAnchor", isNullableNonEmptyString);
        if (targetAnchor < 0 || Object.keys(child).length !== 4 + targetAnchor) return false;
        if (!validatePhrasingList(child.children, true, refs)) return false;
        if (typeof child.targetAnchor === "string") {
          refs.links.push(child as unknown as ReaderV2Link);
        }
        break;
      }
      default:
        if (!PHRASING_PARENT_TYPES.has(type)) return false;
        if (Object.keys(child).length !== 2 || !validatePhrasingList(child.children, insideLink, refs)) {
          return false;
        }
        break;
    }
  }
  return true;
}

function validateTableSection(value: unknown, refs: ParseRefs): boolean {
  if (!isPlainRecord(value) || value.type !== "tableSection" || Object.keys(value).length !== 2) {
    return false;
  }
  const rows = value.children;
  if (!Array.isArray(rows)) return false;
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    if (!isPlainRecord(row) || row.type !== "tableRow" || Object.keys(row).length !== 2) {
      return false;
    }
    const cells = row.children;
    if (!Array.isArray(cells)) return false;
    for (let c = 0; c < cells.length; c += 1) {
      const cell = cells[c];
      if (!isPlainRecord(cell) || cell.type !== "tableCell" || Object.keys(cell).length !== 7) {
        return false;
      }
      if (
        (cell.align !== null && (typeof cell.align !== "string" || !ALIGN_SET.has(cell.align))) ||
        !isIntInRange(cell.colSpan, 1, 1_000) ||
        typeof cell.header !== "boolean" ||
        !isIntInRange(cell.rowSpan, 1, 1_000) ||
        (cell.scope !== null && (typeof cell.scope !== "string" || !SCOPE_SET.has(cell.scope))) ||
        !validateFlowList(cell.children, refs)
      ) {
        return false;
      }
    }
  }
  return true;
}

function validateFlowList(value: unknown, refs: ParseRefs): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const child = value[i];
    if (!isPlainRecord(child)) return false;
    const type = child.type;
    if (typeof type !== "string") return false;
    switch (type) {
      case "thematicBreak":
        if (Object.keys(child).length !== 1) return false;
        break;
      case "paragraph":
        if (Object.keys(child).length !== 2 || !validatePhrasingList(child.children, false, refs)) {
          return false;
        }
        break;
      case "heading": {
        if (!isIntInRange(child.depth, 1, 6)) return false;
        const anchor = isValidOptional(child, "anchor", isNullableNonEmptyString);
        if (anchor < 0 || Object.keys(child).length !== 3 + anchor) return false;
        if (!validatePhrasingList(child.children, false, refs)) return false;
        if (typeof child.anchor === "string") refs.anchors.add(child.anchor);
        break;
      }
      case "section": {
        const anchor = isValidOptional(child, "anchor", isNullableNonEmptyString);
        if (anchor < 0 || Object.keys(child).length !== 2 + anchor) return false;
        if (!validateFlowList(child.children, refs)) return false;
        if (typeof child.anchor === "string") refs.anchors.add(child.anchor);
        break;
      }
      case "blockquote": {
        const callout = isValidOptional(
          child,
          "callout",
          (v) => typeof v === "string" && CALLOUT_KIND_SET.has(v),
        );
        if (callout < 0 || Object.keys(child).length !== 2 + callout) return false;
        if (!validateFlowList(child.children, refs)) return false;
        break;
      }
      case "code": {
        if (
          !isNullableString(child.lang) ||
          !isNullableString(child.meta) ||
          typeof child.value !== "string"
        ) {
          return false;
        }
        const anchor = isValidOptional(child, "anchor", isNullableNonEmptyString);
        const caption = isValidOptional(child, "caption", (v) =>
          validatePhrasingList(v, false, refs),
        );
        if (anchor < 0 || caption < 0 || Object.keys(child).length !== 4 + anchor + caption) {
          return false;
        }
        if (typeof child.anchor === "string") refs.anchors.add(child.anchor);
        break;
      }
      case "descriptionList": {
        const anchor = isValidOptional(child, "anchor", isNullableNonEmptyString);
        const variant = isValidOptional(child, "variant", (v) => v === "metadata");
        if (
          anchor < 0 ||
          variant < 0 ||
          Object.keys(child).length !== 2 + anchor + variant ||
          !Array.isArray(child.children) ||
          child.children.length < 1
        ) {
          return false;
        }
        for (let j = 0; j < child.children.length; j += 1) {
          const item = child.children[j];
          if (!isPlainRecord(item)) return false;
          if (item.type === "descriptionTerm") {
            const itemAnchor = isValidOptional(item, "anchor", isNullableNonEmptyString);
            if (
              itemAnchor < 0 ||
              Object.keys(item).length !== 2 + itemAnchor ||
              !validatePhrasingList(item.children, false, refs)
            ) {
              return false;
            }
            if (typeof item.anchor === "string") refs.anchors.add(item.anchor);
          } else if (item.type === "descriptionDetails") {
            const itemAnchor = isValidOptional(item, "anchor", isNullableNonEmptyString);
            if (
              itemAnchor < 0 ||
              Object.keys(item).length !== 2 + itemAnchor ||
              !validateFlowList(item.children, refs)
            ) {
              return false;
            }
            if (typeof item.anchor === "string") refs.anchors.add(item.anchor);
          } else {
            return false;
          }
        }
        if (typeof child.anchor === "string") refs.anchors.add(child.anchor);
        break;
      }
      case "math":
        if (
          child.display !== true ||
          (child.format !== "mathml" && child.format !== "tex") ||
          !isNullableString(child.label) ||
          !isNonEmptyString(child.value) ||
          Object.keys(child).length !== 5
        ) {
          return false;
        }
        break;
      case "list": {
        if (
          typeof child.ordered !== "boolean" ||
          typeof child.spread !== "boolean" ||
          (child.start !== null && !(typeof child.start === "number" && Number.isInteger(child.start))) ||
          Object.keys(child).length !== 5 ||
          !Array.isArray(child.children)
        ) {
          return false;
        }
        for (let j = 0; j < child.children.length; j += 1) {
          const item = child.children[j];
          if (!isPlainRecord(item) || item.type !== "listItem" || typeof item.spread !== "boolean") {
            return false;
          }
          const anchor = isValidOptional(item, "anchor", isNonEmptyString);
          if (anchor < 0 || Object.keys(item).length !== 3 + anchor) return false;
          if (!validateFlowList(item.children, refs)) return false;
          if (typeof item.anchor === "string") refs.anchors.add(item.anchor);
        }
        break;
      }
      case "algorithm": {
        const anchor = isValidOptional(child, "anchor", isNullableNonEmptyString);
        if (
          anchor < 0 ||
          Object.keys(child).length !== 3 + anchor ||
          !validatePhrasingList(child.caption, false, refs) ||
          !Array.isArray(child.children) ||
          child.children.length < 1
        ) {
          return false;
        }
        for (let j = 0; j < child.children.length; j += 1) {
          const line = child.children[j];
          if (
            !isPlainRecord(line) ||
            line.type !== "algorithmLine" ||
            !isIntInRange(line.indent, 0, 16) ||
            !isNullableString(line.number) ||
            Object.keys(line).length !== 4 ||
            !validatePhrasingList(line.children, false, refs)
          ) {
            return false;
          }
        }
        if (typeof child.anchor === "string") refs.anchors.add(child.anchor);
        break;
      }
      case "figure": {
        if (
          Object.keys(child).length !== 4 ||
          !Array.isArray(child.media) ||
          child.media.length < 1
        ) {
          return false;
        }
        for (let j = 0; j < child.media.length; j += 1) {
          const img = child.media[j];
          if (!isPlainRecord(img) || !validateImage(img)) return false;
        }
        if (
          !validatePhrasingList(child.caption, false, refs) ||
          !validatePhrasingList(child.credit, false, refs)
        ) {
          return false;
        }
        break;
      }
      case "table": {
        if (Object.keys(child).length !== 5) return false;
        if (!validatePhrasingList(child.caption, false, refs)) return false;
        if (child.head !== null && !validateTableSection(child.head, refs)) return false;
        if (!Array.isArray(child.bodies)) return false;
        for (let j = 0; j < child.bodies.length; j += 1) {
          if (!validateTableSection(child.bodies[j], refs)) return false;
        }
        if (child.foot !== null && !validateTableSection(child.foot, refs)) return false;
        if (child.head === null && child.bodies.length === 0 && child.foot === null) return false;
        break;
      }
      case "footnoteDefinition":
        if (
          !isNonEmptyString(child.identifier) ||
          !isNonEmptyString(child.label) ||
          Object.keys(child).length !== 4 ||
          refs.definitions.has(child.identifier)
        ) {
          return false;
        }
        refs.definitions.add(child.identifier);
        if (!validateFlowList(child.children, refs)) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/**
 * Single-pass strict validator matching `readerDocumentV2Schema` without Zod object cloning.
 * When `cloneOnRepair` is true, caller-owned objects are cloned only if reference repair mutates them.
 */
export function parseReaderDocumentV2(
  value: unknown,
  options?: { cloneOnRepair?: boolean },
): ReaderDocumentV2 | undefined {
  if (!isPlainRecord(value) || value.type !== "root" || Object.keys(value).length !== 3) {
    return undefined;
  }
  if (!Array.isArray(value.losses)) return undefined;
  for (let i = 0; i < value.losses.length; i += 1) {
    const loss = value.losses[i];
    if (
      !isPlainRecord(loss) ||
      Object.keys(loss).length !== 4 ||
      !isNonEmptyString(loss.code) ||
      typeof loss.fallback !== "string" ||
      !LOSS_FALLBACK_SET.has(loss.fallback) ||
      !isNonEmptyString(loss.sourcePath) ||
      !isNonEmptyString(loss.sourceTag)
    ) {
      return undefined;
    }
  }

  const refs: ParseRefs = {
    anchors: new Set(),
    definitions: new Set(),
    links: [],
    references: [],
  };
  if (!validateFlowList(value.children, refs)) return undefined;

  let needsRepair = false;
  for (const link of refs.links) {
    if (link.targetAnchor && !refs.anchors.has(link.targetAnchor)) {
      needsRepair = true;
      break;
    }
  }
  if (!needsRepair) {
    for (const ref of refs.references) {
      if (!refs.definitions.has(ref.note.identifier)) {
        needsRepair = true;
        break;
      }
    }
  }

  if (needsRepair) {
    if (options?.cloneOnRepair) {
      return parseReaderDocumentV2(structuredClone(value), { cloneOnRepair: false });
    }
    for (const link of refs.links) {
      if (link.targetAnchor && !refs.anchors.has(link.targetAnchor)) delete link.targetAnchor;
    }
    for (const { nodes, index, note } of refs.references) {
      if (!refs.definitions.has(note.identifier)) {
        nodes[index] = { type: "superscript", children: [{ type: "text", value: note.label }] };
      }
    }
  }

  return value as unknown as ReaderDocumentV2;
}
