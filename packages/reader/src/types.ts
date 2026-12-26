// Reader-owned types. The host maps its records onto these; the reader never
// sees storage identifiers beyond `id`.
export type TextAnnotationKind = "highlight" | "underline" | "comment" | "area";
// Hex values, shared with the host so highlight names stay stable.
export type TextAnnotationColor = "#2ea8e5" | "#5fb236" | "#a28ae5" | "#aaaaaa" | "#e56eee" | "#f19837" | "#ff6666" | "#ffd400";

export interface TextAnnotation {
  id: string;
  /** The host resolves its locator before handing over a DOM range. */
  range?: Range;
  kind?: TextAnnotationKind;
  color?: TextAnnotationColor;
  status?: "current" | "stale" | "unplaced";
}
