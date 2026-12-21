interface ReadableStreamLike {
  getReader(): {
    read(): Promise<{ done: boolean; value?: unknown }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
}

function readableStreamValues(
  this: ReadableStreamLike,
  options?: { preventCancel?: boolean },
): AsyncIterableIterator<unknown> {
  const reader = this.getReader();
  const preventCancel = Boolean(options?.preventCancel);
  let finished = false;

  const release = () => {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released.
    }
  };

  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (finished) return { done: true, value: undefined };
      try {
        const result = await reader.read();
        if (result.done) {
          finished = true;
          release();
          return { done: true, value: undefined };
        }
        return { done: false, value: result.value };
      } catch (error) {
        finished = true;
        release();
        throw error;
      }
    },
    async return(value?: unknown) {
      if (!finished) {
        finished = true;
        try {
          if (!preventCancel) {
            await reader.cancel(value);
          }
        } finally {
          release();
        }
      }
      return { done: true, value };
    },
  };
}

/**
 * Polyfills `ReadableStream.prototype[Symbol.asyncIterator]` (and `values()`)
 * for Safari/WKWebView versions prior to Safari 27 (macOS 14.5–26), where
 * `pdfjs-dist` v6 throws `TypeError: undefined is not a function (near '...i of e...')`
 * when iterating `page.streamTextContent()` with `for await...of`.
 */
export function installReadableStreamAsyncIterator(
  streamCtor: { prototype?: object } | undefined = globalThis.ReadableStream,
): void {
  const proto = streamCtor?.prototype as Record<PropertyKey, unknown> | undefined;
  if (!proto || typeof proto[Symbol.asyncIterator] === "function") return;

  if (typeof proto.values !== "function") {
    Object.defineProperty(proto, "values", {
      configurable: true,
      writable: true,
      value: readableStreamValues,
    });
  }

  Object.defineProperty(proto, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    value: proto.values,
  });
}
