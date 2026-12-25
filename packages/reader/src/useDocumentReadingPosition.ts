import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { rememberRevisionReadingProgress } from "./reading-progress";
import type { HorizontalReadingPosition } from "./reveal-article-range";

export type StoredDocumentReadingPosition = Readonly<{
  progress: number;
  scrollHeight: number;
  top: number;
  version: 1;
}>;

const storagePrefix = "research-workbench:document-reader:";
const saveDelayMs = 180;

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function documentReadingPositionKey(identity: string): string {
  return `${storagePrefix}${identity}`;
}

export function readDocumentReadingPosition(
  identity: string,
): StoredDocumentReadingPosition | undefined {
  try {
    const stored = window.localStorage.getItem(
      documentReadingPositionKey(identity),
    );
    if (!stored) return undefined;
    const value = JSON.parse(stored) as Partial<StoredDocumentReadingPosition>;
    const top = finiteNonNegative(value.top);
    const scrollHeight = finiteNonNegative(value.scrollHeight);
    const progress = finiteNonNegative(value.progress);
    if (
      value.version !== 1 ||
      top === undefined ||
      scrollHeight === undefined ||
      progress === undefined ||
      progress > 1
    ) {
      return undefined;
    }
    return { progress, scrollHeight, top, version: 1 };
  } catch {
    return undefined;
  }
}

function positionFor(viewport: HTMLDivElement): StoredDocumentReadingPosition {
  const top = Math.max(0, viewport.scrollTop);
  const scrollHeight = Math.max(0, viewport.scrollHeight);
  const maximumTop = Math.max(0, scrollHeight - viewport.clientHeight);
  return {
    progress: maximumTop > 0 ? Math.min(1, top / maximumTop) : 0,
    scrollHeight,
    top,
    version: 1,
  };
}

function storeDocumentReadingPosition(
  identity: string,
  position: StoredDocumentReadingPosition,
): void {
  try {
    window.localStorage.setItem(
      documentReadingPositionKey(identity),
      JSON.stringify(position),
    );
  } catch {
    // Reading-position persistence must never prevent an immutable revision
    // from opening.
  }
}

function restoredTop(
  stored: StoredDocumentReadingPosition,
  viewport: HTMLDivElement,
): number {
  const maximumTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  if (!maximumTop) return stored.top;
  const heightChanged =
    stored.scrollHeight > 0 &&
    Math.abs(viewport.scrollHeight - stored.scrollHeight) /
      stored.scrollHeight >
      0.08;
  return Math.min(
    maximumTop,
    heightChanged ? stored.progress * maximumTop : stored.top,
  );
}

export function useDocumentReadingPosition(
  viewportRef: RefObject<HTMLDivElement | null>,
  identity: string | undefined,
  options: {
    resourceRevisionId?: string | undefined;
    representationIdentity?: string | undefined;
    /** Earlier readers could replace the saved location with the top of a quoted passage. */
    resumeProgress?: number | undefined;
    /** The current place in this navigation entry, including non-durable passage jumps. */
    positions?: Map<string, StoredDocumentReadingPosition> | undefined;
    persist?: boolean;
  } = {},
): DocumentReadingReturn & { readingIntent: RefObject<boolean> } {
  const { resourceRevisionId, representationIdentity, resumeProgress, positions, persist = true } = options;
  const readingReturn = useDocumentReadingReturn(viewportRef, identity);
  const { previewing, clear } = readingReturn;
  const readingIntent = useRef(false);
  useEffect(() => {
    readingIntent.current = false;
    const viewport = viewportRef.current;
    if (!viewport || !identity) return;

    const current = positions?.get(identity);
    const stored = current ?? (persist ? readDocumentReadingPosition(identity) : undefined);
    const recover = !current && stored?.top === 0 && stored.progress === 0 &&
      resumeProgress !== undefined && resumeProgress > 0 && resumeProgress < 1;
    let initialized = false;
    let userMoved = false;
    let restoring = false;
    let latestPosition: StoredDocumentReadingPosition | undefined;
    let saveTimer: number | undefined;
    let restoreGuardFrame: number | undefined;
    let secondRestoreFrame: number | undefined;

    const restore = () => {
      if (userMoved || previewing.current) return;
      restoring = true;
      viewport.scrollTop = recover
        ? Math.max(0, viewport.scrollHeight - viewport.clientHeight) * resumeProgress
        : stored ? restoredTop(stored, viewport) : 0;
      latestPosition = positionFor(viewport);
      initialized = true;
      if (persist && stored && resourceRevisionId && representationIdentity)
        rememberRevisionReadingProgress(
          resourceRevisionId,
          representationIdentity,
          recover ? resumeProgress : stored.progress,
        );
      if (restoreGuardFrame !== undefined)
        window.cancelAnimationFrame(restoreGuardFrame);
      restoreGuardFrame = window.requestAnimationFrame(() => {
        restoring = false;
      });
    };
    restore();
    secondRestoreFrame = window.requestAnimationFrame(restore);

    const save = () => {
      if (!initialized || !persist) return;
      if (latestPosition) {
        storeDocumentReadingPosition(identity, latestPosition);
        if (resourceRevisionId && representationIdentity)
          rememberRevisionReadingProgress(
            resourceRevisionId,
            representationIdentity,
            latestPosition.progress,
          );
      }
    };
    const markUserIntent = (event: Event) => {
      // Text selection, copying and pinch zoom don't mean the reader moved on.
      if (event.type === "pointerdown" && (event.target !== viewport || (event as PointerEvent).pointerType === "touch")) return;
      if (event instanceof KeyboardEvent && !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
      if (event instanceof WheelEvent && (event.ctrlKey || event.metaKey)) return;
      if (event.type === "touchmove" && (event as TouchEvent).touches?.length > 1) return;
      if (previewing.current) clear();
      readingIntent.current = true;
      userMoved = true;
      restoring = false;
    };
    const handleScroll = () => {
      if (!initialized) return;
      const position = positionFor(viewport);
      positions?.set(identity, position);
      if (restoring || previewing.current) return;
      userMoved = true;
      latestPosition = position;
      if (!persist) return;
      if (saveTimer !== undefined) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(save, saveDelayMs);
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    viewport.addEventListener("load", restore, true);
    viewport.addEventListener("keydown", markUserIntent);
    viewport.addEventListener("pointerdown", markUserIntent, { passive: true });
    viewport.addEventListener("wheel", markUserIntent, { passive: true });
    viewport.addEventListener("touchmove", markUserIntent, { passive: true });

    return () => {
      viewport.removeEventListener("scroll", handleScroll);
      viewport.removeEventListener("load", restore, true);
      viewport.removeEventListener("keydown", markUserIntent);
      viewport.removeEventListener("pointerdown", markUserIntent);
      viewport.removeEventListener("wheel", markUserIntent);
      viewport.removeEventListener("touchmove", markUserIntent);
      if (restoreGuardFrame !== undefined)
        window.cancelAnimationFrame(restoreGuardFrame);
      if (secondRestoreFrame !== undefined)
        window.cancelAnimationFrame(secondRestoreFrame);
      if (saveTimer !== undefined) window.clearTimeout(saveTimer);
      if (userMoved) save();
    };
  }, [identity, representationIdentity, resourceRevisionId, viewportRef, resumeProgress, previewing, clear, positions, persist]);
  return { ...readingReturn, readingIntent };
}

export type DocumentReadingReturn = Readonly<{
  canReturn: boolean;
  previewing: RefObject<boolean>;
  previousProgress: number | undefined;
  clear: () => void;
  rememberCurrent: (horizontalPositions?: readonly HorizontalReadingPosition[]) => void;
  returnToPrevious: () => boolean;
}>;

/**
 * Keeps the transient origin of an explicit deep-link jump separate from the
 * durable reading position. This lets a note or annotation take the reader to
 * evidence without replacing the place they were reading beforehand.
 */
export function useDocumentReadingReturn(
  viewportRef: RefObject<HTMLDivElement | null>,
  identity: string | undefined,
): DocumentReadingReturn {
  const [previousPosition, setPreviousPosition] = useState<{
    identity: string;
    viewport: HTMLDivElement;
    position: StoredDocumentReadingPosition;
    horizontal: readonly HorizontalReadingPosition[];
  }>();

  // Scroll events can fire before React commits the new state, including during smooth jumps.
  const previewing = useRef(false);
  const clear = useCallback(() => {
    previewing.current = false;
    setPreviousPosition(undefined);
  }, []);
  useEffect(clear, [identity, clear]);

  const rememberCurrent = useCallback((horizontal: readonly HorizontalReadingPosition[] = []) => {
    const viewport = viewportRef.current;
    if (!identity || !viewport || previewing.current) return;
    previewing.current = true;
    setPreviousPosition({ identity, viewport, position: positionFor(viewport), horizontal });
  }, [identity, viewportRef]);

  const returnToPrevious = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || previousPosition?.identity !== identity || previousPosition?.viewport !== viewport) {
      clear();
      return false;
    }
    for (const { element, left } of previousPosition.horizontal) {
      if (element.isConnected && viewport.contains(element))
        element.scrollTo({ left, behavior: "instant" });
    }
    viewport.scrollTop = restoredTop(previousPosition.position, viewport);
    clear();
    return true;
  }, [identity, previousPosition, viewportRef, clear]);

  return {
    canReturn: previousPosition !== undefined && previousPosition.identity === identity,
    previousProgress: previousPosition?.identity === identity ? previousPosition?.position.progress : undefined,
    previewing,
    clear,
    rememberCurrent,
    returnToPrevious,
  };
}
