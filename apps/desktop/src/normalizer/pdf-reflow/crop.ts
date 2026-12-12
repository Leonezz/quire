import type { PdfDocument } from "../pdf";
import type { Rect } from "./types";

// Offset the viewport so only the selected region lands on the canvas. Limit the
// longest edge for oversized posters and slides before allocating pixel buffers.

export const CROP_SCALE = 2;
const MAX_CROP_EDGE = 2048;

export interface CropResult { png: Uint8Array; width: number; height: number }

export interface FigureRenderer {
  render: (page: number, rect: Rect) => Promise<CropResult>;
}

/** PDF.js can resolve render() with a white canvas when a bitmap failed to decode. */
export function hasVisibleInk(pixels: Uint8ClampedArray): boolean {
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3]! > 0 && Math.min(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!) < 250) return true;
  }
  return false;
}

interface CropCanvas {
  encode?: (format: "png") => Promise<Uint8Array> | Uint8Array;
  toBuffer?: (mime: "image/png") => Uint8Array;
  convertToBlob?: (options: ImageEncodeOptions) => Promise<Blob>;
}

interface CanvasFactoryLike {
  create: (width: number, height: number) => { canvas: CropCanvas; context: CanvasRenderingContext2D };
  destroy?: (entry: { canvas: CropCanvas; context: CanvasRenderingContext2D }) => void;
}

function canvasFactoryOf(doc: PdfDocument): CanvasFactoryLike {
  const factory = (doc as { canvasFactory?: unknown }).canvasFactory;
  if (!factory || typeof (factory as CanvasFactoryLike).create !== "function") throw new Error("pdf.js exposes no canvas factory in this process.");
  return factory as CanvasFactoryLike;
}

async function encodePng(canvas: CropCanvas): Promise<Uint8Array> {
  if (canvas.convertToBlob) return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  if (typeof canvas.encode === "function") return canvas.encode("png");
  if (typeof canvas.toBuffer === "function") return canvas.toBuffer("image/png");
  throw new Error("The canvas cannot encode PNG.");
}

// PDF.js also uses the factory for temporary canvases while downsampling scans. The
// normalizer worker's HTML parser supplies a document, but it has no canvas backend.
export class WorkerCanvasFactory {
  create(width: number, height: number) {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("OffscreenCanvas 2d context is unavailable.");
    return { canvas, context };
  }

  reset({ canvas }: { canvas: OffscreenCanvas }, width: number, height: number) {
    canvas.width = width;
    canvas.height = height;
  }

  destroy(entry: { canvas: OffscreenCanvas }) {
    this.reset(entry, 0, 0);
  }
}

/**
 * A renderer for the document, or the reason none is possible. Uses OffscreenCanvas in browser/worker
 * runtimes (zero native addons) and falls back to pdf.js's Node canvasFactory in Node tests.
 */
export function figureRendererOf(doc: PdfDocument): { renderer: FigureRenderer } | { error: string } {
  let factory: CanvasFactoryLike;
  try {
    factory = canvasFactoryOf(doc);
    const probe = factory.create(1, 1);
    const available = probe.context && (probe.canvas.convertToBlob || probe.canvas.encode || probe.canvas.toBuffer);
    factory.destroy?.(probe);
    if (!available) throw new Error("No canvas with PNG support.");
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  return {
    renderer: {
      async render(pageNumber, rect) {
        const page = await doc.getPage(pageNumber);
        const scale = Math.min(CROP_SCALE, MAX_CROP_EDGE / Math.max(rect.w, rect.h));
        const width = Math.max(1, Math.round(rect.w * scale));
        const height = Math.max(1, Math.round(rect.h * scale));
        const viewport = page.getViewport({ scale, offsetX: -rect.x * scale, offsetY: -rect.y * scale });
        const entry = factory.create(width, height);
        try {
          // A worker has no animation frame loop. Use the print intent for a static crop.
          await page.render({ canvas: null, canvasContext: entry.context, viewport, intent: "print", background: "#ffffff" }).promise;
          if (!hasVisibleInk(entry.context.getImageData(0, 0, width, height).data)) throw new Error("PDF crop is blank.");
          return { png: await encodePng(entry.canvas), width, height };
        } finally {
          factory.destroy?.(entry);
        }
      },
    },
  };
}
