import type { Annotation, MaterialViewId } from "../../shared/contracts";
import { annotationView } from "./materialViews";

/** A note is scoped to its original view. The reader resolves its target against
 * the mounted plan and may use a host-provided time range when text changed. */
export function resolveViewAnnotations(
  annotations: readonly Annotation[],
  view: MaterialViewId,
  primaryView: MaterialViewId,
): Annotation[] {
  return annotations.filter((annotation) => annotationView(annotation, primaryView) === view);
}
