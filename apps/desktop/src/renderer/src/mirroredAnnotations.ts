import { planSelection, planTextRange, type TextAnnotationPlacement } from "@read/reader";
import type { Annotation, MaterialViewId } from "../../shared/contracts";
import type { ReaderAnchor, ReaderCue, ReaderPassage, ReaderSelections } from "../../shared/reader-output";
import { annotationView } from "./materialViews";
import { rangeForMediaTime } from "./transcriptAnchors";

/** A note belongs to one material and one view. Never mirror the same words
 * from another surface, including PDF regions, without explicit alignment. */
export function resolveViewAnnotations(
  annotations: readonly Annotation[],
  view: MaterialViewId,
  primaryView: MaterialViewId,
  materialId: string,
): Annotation[] {
  return annotations.filter((a) => a.materialId === materialId && annotationView(a, primaryView) === view);
}

export function capturePassage(root: HTMLElement, selection: Selection, host?: ReaderSelections) {
  if (!host) return;
  const parts = planSelection(root, selection);
  if (!parts) return;
  const capture = host.capture(parts);
  if (capture && planTextRange(root, parts)?.toString() === capture.quote) return capture;
}

export function passageRange(root: HTMLElement, passage?: ReaderPassage) {
  if (!passage) return;
  const range = planTextRange(root, passage.ranges);
  return range?.toString() === passage.text ? range : undefined;
}

export function anchorPlacement(
  root: HTMLElement, host: ReaderSelections | undefined, anchor: ReaderAnchor, cues: readonly ReaderCue[],
): TextAnnotationPlacement {
  const located = host?.resolve(anchor);
  if (located && "ranges" in located) {
    const range = passageRange(root, located);
    if (range) return { range, status: "current" };
  } else if (located) {
    const range = rangeForMediaTime(root, cues, located.time);
    if (range) return { range, status: "stale" };
  }
  return { status: "unplaced" };
}
