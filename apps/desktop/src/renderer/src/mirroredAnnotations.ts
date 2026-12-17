import type { Annotation, MaterialViewId } from "../../shared/contracts";
import { annotationView } from "./materialViews";
import { fallbackQuoteForTimeRange, locateQuote, type TranscriptViewSource } from "./transcriptAnchors";

/**
 * The annotations a reader anchors in its body: those made in `view`, re-anchoring transcript
 * notes by timestamp when transcript prose was cleaned up.
 */
export function resolveViewAnnotations(
  annotations: readonly Annotation[],
  view: MaterialViewId,
  primaryView: MaterialViewId,
  transcriptContent?: TranscriptViewSource | undefined,
): Annotation[] {
  return annotations.flatMap((annotation) => {
    const from = annotationView(annotation, primaryView);
    if (from !== view) return [];
    if (
      view === "transcript" &&
      annotation.timeRange &&
      transcriptContent?.plain &&
      transcriptContent.timeAnchors?.length &&
      !locateQuote(transcriptContent.plain, annotation)
    ) {
      const recovered = fallbackQuoteForTimeRange(transcriptContent, annotation.timeRange);
      if (recovered) return [{ ...annotation, locator: recovered.locator, quote: recovered.quote }];
    }
    return [annotation];
  });
}
