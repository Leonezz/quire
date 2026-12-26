import { findPlanTarget } from "@read/reader";
import type { ReaderCue } from "../../shared/reader-output";

/** The host preselects the primary clock and sorts its cues by start. A cue
 * ends at endMs, including when playback lands inside a gap between turns. */
export function indexReaderCues(cues: readonly ReaderCue[]) {
  let latest = 0;
  const endThrough = cues.map((cue) => (latest = Math.max(latest, cue.endMs)));
  return (seconds: number): ReaderCue[] => {
    const time = seconds * 1000;
    let low = 0;
    let high = cues.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (cues[mid]!.startMs <= time) low = mid + 1;
      else high = mid;
    }
    const active: ReaderCue[] = [];
    for (let i = low - 1; i >= 0 && endThrough[i]! > time; i--) {
      if (cues[i]!.endMs > time) active.push(cues[i]!);
    }
    return active;
  };
}

function cueRange(target: HTMLElement, bounds: NonNullable<ReaderCue["utf16"]>) {
  const text = target.firstChild;
  if (!text || text.nodeType !== Node.TEXT_NODE || bounds.end > (text as Text).length) return;
  const range = target.ownerDocument.createRange();
  range.setStart(text, bounds.start);
  range.setEnd(text, bounds.end);
  return range;
}

export function showReaderCues(root: HTMLElement, cues: readonly ReaderCue[]) {
  const active = new Set<HTMLElement>();
  const registry = typeof CSS === "undefined" ? undefined : CSS.highlights;
  const highlight = registry && typeof Highlight !== "undefined" ? new Highlight() : undefined;
  for (const cue of cues) {
    const target = findPlanTarget(root, cue.target);
    if (!target) continue;
    const range = cue.utf16 && cueRange(target, cue.utf16);
    if (range && highlight) highlight.add(range);
    else {
      active.add(target);
      target.dataset.activeTurn = "true";
    }
  }
  if (highlight?.size) registry?.set("read-active-cue", highlight);
  return () => {
    for (const target of active) delete target.dataset.activeTurn;
    if (highlight && registry?.get("read-active-cue") === highlight) registry.delete("read-active-cue");
  };
}

/** The nearest declared interval is usable only while it overlaps the recorded
 * time. Never place a note on an unrelated turn across a media gap. */
export function rangeForMediaTime(root: HTMLElement, cues: readonly ReaderCue[], time: readonly [number, number]) {
  const [start, end] = [time[0] * 1000, time[1] * 1000];
  let best: ReaderCue | undefined;
  let overlap = 0;
  let ambiguous = false;
  for (const cue of cues) {
    if (cue.startMs >= end) break;
    const duration = Math.min(cue.endMs, end) - Math.max(cue.startMs, start);
    if (duration > overlap || (duration > 0 && duration === overlap && cue.utf16 && !best?.utf16)) {
      best = cue;
      overlap = duration;
      ambiguous = false;
    } else if (best && duration > 0 && duration === overlap && Boolean(cue.utf16) === Boolean(best.utf16) &&
        (cue.target !== best.target || cue.utf16?.start !== best.utf16?.start || cue.utf16?.end !== best.utf16?.end)) {
      ambiguous = true;
    }
  }
  if (!best || ambiguous) return;
  const target = findPlanTarget(root, best.target);
  if (!target) return;
  if (best.utf16) return cueRange(target, best.utf16);
  const range = target.ownerDocument.createRange();
  range.selectNodeContents(target);
  return range;
}

/** Prefer precise text segments when present. No proportional timing from
 * paragraph length, and no reading of captions or timestamp strings. */
export function readerSelectionTime(root: HTMLElement, cues: readonly ReaderCue[], selection: Range): [number, number] | undefined {
  if (selection.collapsed || !root.contains(selection.commonAncestorContainer)) return;
  let start = Infinity;
  let end = 0;
  let precise = false;
  for (const cue of cues) {
    if (precise && !cue.utf16) continue;
    const target = findPlanTarget(root, cue.target);
    if (!target || !selection.intersectsNode(target)) continue;
    if (cue.utf16) {
      const segment = cueRange(target, cue.utf16);
      if (!segment || segment.comparePoint(selection.endContainer, selection.endOffset) < 0 ||
          segment.comparePoint(selection.startContainer, selection.startOffset) > 0 ||
          (selection.endContainer === segment.startContainer && selection.endOffset === segment.startOffset) ||
          (selection.startContainer === segment.endContainer && selection.startOffset === segment.endOffset)) continue;
      if (!precise) {
        start = Infinity;
        end = 0;
        precise = true;
      }
    }
    start = Math.min(start, cue.startMs);
    end = Math.max(end, cue.endMs);
  }
  return start < end ? [start / 1000, end / 1000] : undefined;
}

/** Appends a standard timestamp deep link (`?t=278` for YouTube, `#t=278` elsewhere). */
export function deepLinkWithTimestamp(rawUrl: string, startSec: number): string {
  const whole = Math.max(0, Math.floor(startSec));
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com")) {
      parsed.searchParams.set("t", String(whole));
      return parsed.toString();
    }
    parsed.hash = `t=${whole}`;
    return parsed.toString();
  } catch {
    return `${rawUrl}#t=${whole}`;
  }
}
