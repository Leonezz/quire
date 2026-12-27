import { useLayoutEffect, useRef, useState } from "react";
import { Thumbnail } from "react-pdf";
import { capturePageBitmap } from "./pdf-zoom-snapshot";

export const THUMBNAIL_WIDTH = 124;

export type ThumbnailSource = Readonly<{
  canvas: HTMLCanvasElement;
  rotation: number;
}>;

function ThumbnailBitmap({ bitmap }: { bitmap: HTMLCanvasElement }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    bitmap.style.width = `${THUMBNAIL_WIDTH}px`;
    bitmap.style.display = "block";
    host.current?.replaceChildren(bitmap);
    return () => bitmap.remove();
  }, [bitmap]);
  return <span ref={host} />;
}

export function PdfNavigationThumbnail({
  current,
  onActivate,
  onElement,
  page,
  pending,
  source,
  visible,
}: Readonly<{
  current: boolean;
  onActivate: (page: number) => void;
  onElement: (element: HTMLDivElement | null) => void;
  page: number;
  pending: boolean;
  source?: ThumbnailSource;
  visible: boolean;
}>) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const accessibleLabel = `Go to page ${page}`;

  // react-pdf's default thumbnail first cleans the shared page, potentially
  // decoding a full-resolution image twice. Copy only visible thumbnails and
  // keep the small bitmap if the main page scrolls away. Null means fallback.
  const [bitmap, setBitmap] = useState<HTMLCanvasElement | null>();
  useLayoutEffect(() => {
    if (!visible) {
      if (bitmap !== undefined) setBitmap(undefined);
    } else if (source && bitmap === undefined) {
      const { canvas, rotation } = source;
      const width = rotation % 180 ? canvas.height : canvas.width;
      const ratio = THUMBNAIL_WIDTH * window.devicePixelRatio / width;
      setBitmap(capturePageBitmap(canvas, ratio, rotation) ?? null);
    }
  }, [bitmap, source, visible]);
  const waiting = pending || (source !== undefined && bitmap === undefined);

  // react-pdf renders the thumbnail as a bare anchor; give it a name and the
  // current-page state so the sidebar reads as a page list.
  useLayoutEffect(() => {
    const link = wrapperRef.current?.querySelector<HTMLAnchorElement>(
      "a.react-pdf__Thumbnail",
    );
    if (!link) return;
    link.setAttribute("aria-label", accessibleLabel);
    if (current) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }, [accessibleLabel, current, visible]);

  return (
    <div
      className={`pdf-canvas-viewer__thumbnail${current ? " is-current" : ""}`}
      data-pdf-thumbnail-page={page}
      ref={(element) => {
        wrapperRef.current = element;
        onElement(element);
      }}
    >
      {visible ? (
        <Thumbnail
          onItemClick={() => onActivate(page)}
          pageNumber={page}
          renderMode={bitmap || waiting ? "none" : "canvas"}
          width={THUMBNAIL_WIDTH}
        >
          {bitmap ? (
            <ThumbnailBitmap bitmap={bitmap} />
          ) : waiting ? (
            <span className="pdf-canvas-viewer__thumbnail-placeholder" style={{ width: THUMBNAIL_WIDTH }} />
          ) : null}
        </Thumbnail>
      ) : (
        <button
          aria-current={current ? "page" : undefined}
          aria-label={accessibleLabel}
          className="pdf-canvas-viewer__thumbnail-placeholder"
          onClick={() => onActivate(page)}
          type="button"
        />
      )}
      <span className="pdf-canvas-viewer__thumbnail-meta">
        <span>{page}</span>
      </span>
    </div>
  );
}
