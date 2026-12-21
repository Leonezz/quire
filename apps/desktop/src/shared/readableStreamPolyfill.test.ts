import { describe, expect, it } from "vitest";
import { installReadableStreamAsyncIterator } from "./readableStreamPolyfill";

function createFakeStreamClass(options: { chunks?: unknown[]; failAfter?: number; failWith?: Error } = {}) {
  const chunks = options.chunks ?? [];
  const state = { cancelled: false, cancelReason: undefined as unknown, released: false, readCount: 0 };

  class FakeReadableStream {
    readonly state = state;
    getReader() {
      let index = 0;
      return {
        async read() {
          state.readCount += 1;
          if (options.failAfter !== undefined && index >= options.failAfter) {
            throw options.failWith ?? new Error("stream read failed");
          }
          if (index >= chunks.length) {
            return { done: true, value: undefined };
          }
          const value = chunks[index];
          index += 1;
          return { done: false, value };
        },
        async cancel(reason?: unknown) {
          state.cancelled = true;
          state.cancelReason = reason;
        },
        releaseLock() {
          state.released = true;
        },
      };
    }
  }

  return { FakeReadableStream, state };
}

describe("installReadableStreamAsyncIterator", () => {
  it("yields all chunks in order and releases the reader lock at EOF", async () => {
    const { FakeReadableStream, state } = createFakeStreamClass({ chunks: ["a", "b", "c"] });
    installReadableStreamAsyncIterator(FakeReadableStream);

    const stream = new FakeReadableStream() as unknown as AsyncIterable<unknown>;
    const collected: unknown[] = [];
    for await (const chunk of stream) {
      collected.push(chunk);
    }

    expect(collected).toEqual(["a", "b", "c"]);
    expect(state.released).toBe(true);
    expect(state.cancelled).toBe(false);
  });

  it("cancels and releases on early break, and skips cancel when preventCancel is true", async () => {
    const cancelCase = createFakeStreamClass({ chunks: [1, 2, 3] });
    installReadableStreamAsyncIterator(cancelCase.FakeReadableStream);
    const stream = new cancelCase.FakeReadableStream() as unknown as AsyncIterable<number>;
    const seen: number[] = [];
    for await (const chunk of stream) {
      seen.push(chunk);
      break;
    }
    expect(seen).toEqual([1]);
    expect(cancelCase.state.cancelled).toBe(true);
    expect(cancelCase.state.released).toBe(true);

    const keepCase = createFakeStreamClass({ chunks: [1, 2, 3] });
    installReadableStreamAsyncIterator(keepCase.FakeReadableStream);
    const keepStream = new keepCase.FakeReadableStream() as unknown as {
      values: (options?: { preventCancel?: boolean }) => AsyncIterable<number>;
    };
    const kept: number[] = [];
    for await (const chunk of keepStream.values({ preventCancel: true })) {
      kept.push(chunk);
      break;
    }
    expect(kept).toEqual([1]);
    expect(keepCase.state.cancelled).toBe(false);
    expect(keepCase.state.released).toBe(true);
  });

  it("releases the lock and propagates errors when reader.read rejects", async () => {
    const failure = new Error("boom");
    const { FakeReadableStream, state } = createFakeStreamClass({ chunks: ["first"], failAfter: 1, failWith: failure });
    installReadableStreamAsyncIterator(FakeReadableStream);

    const stream = new FakeReadableStream() as unknown as AsyncIterable<string>;
    const collected: string[] = [];
    await expect(async () => {
      for await (const chunk of stream) {
        collected.push(chunk);
      }
    }).rejects.toThrow("boom");

    expect(collected).toEqual(["first"]);
    expect(state.released).toBe(true);
  });

  it("is a no-op when Symbol.asyncIterator is already defined on the prototype", () => {
    const existing = function existingAsyncIterator() {
      return {};
    };
    class AlreadyIterable {
      [Symbol.asyncIterator] = existing;
    }
    Object.defineProperty(AlreadyIterable.prototype, Symbol.asyncIterator, {
      configurable: true,
      writable: true,
      value: existing,
    });

    installReadableStreamAsyncIterator(AlreadyIterable);
    expect(AlreadyIterable.prototype[Symbol.asyncIterator]).toBe(existing);
    expect((AlreadyIterable.prototype as unknown as { values?: unknown }).values).toBeUndefined();
  });
});
