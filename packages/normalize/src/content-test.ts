import { decodeDocument, DOCUMENT_SCHEMA, walkContent, type ContentDocument, type ContentNode } from "@read/content";

/** Exercise the same serialized representation and semantic checks as a reader. */
export function readDocument(representations: readonly { schema: string; content: string }[]): ContentDocument {
  const matches = representations.filter((r) => r.schema === DOCUMENT_SCHEMA);
  if (matches.length !== 1) throw new Error(`Expected one ${DOCUMENT_SCHEMA}, got ${matches.length}`);
  const decoded = decodeDocument(matches[0]!.content);
  if (!decoded.ok) throw new Error(`${decoded.stage}: ${decoded.errors.join(", ")}`);
  return decoded.value;
}

export function contentNodes(body: readonly ContentNode[]): ContentNode[] {
  const nodes: ContentNode[] = [];
  walkContent(body, (node) => nodes.push(node));
  return nodes;
}
