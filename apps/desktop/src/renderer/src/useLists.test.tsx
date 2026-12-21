// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemRecord } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { useLists } from "./useLists";

const item = (id: string, sourceId: string): ItemRecord => ({
  id,
  sourceId,
  sourceTitle: sourceId,
  sourceKind: "feed",
  title: `Item ${id}`,
  gist: "",
  link: `https://example.test/${id}`,
  publishedAt: "2026-09-18T00:00:00.000Z",
  fetchedAt: "2026-09-18T00:00:00.000Z",
  readingMinutes: 1,
  signals: {},
  summaryOnly: false,
});

afterEach(() => { vi.restoreAllMocks(); });

describe("useLists", () => {
  it("caches sourceItems per source across scope switches while revalidating in the background", async () => {
    const first = [item("a1", "s1")];
    const refreshed = [item("a1", "s1"), item("a2", "s1")];
    let resolveRevalidate: ((items: ItemRecord[]) => void) | undefined;
    let revalidating = false;
    const listSourceItems = vi.fn(() => {
      if (revalidating) {
        return new Promise<ItemRecord[]>((resolve) => { resolveRevalidate = resolve; });
      }
      return Promise.resolve(first);
    });

    api.read = mockRead({
      listInbox: vi.fn(async () => []),
      listQueue: vi.fn(async () => []),
      listSources: vi.fn(async () => []),
      listSourceItems,
      onSourcesChanged: vi.fn(() => () => undefined),
    });

    const { result, rerender } = renderHook(({ sourceId }) => useLists(sourceId), {
      initialProps: { sourceId: "s1" as string | undefined },
    });
    await act(flush);
    expect(result.current.sourceItems).toEqual(first);
    const initialCalls = listSourceItems.mock.calls.length;
    expect(initialCalls).toBeGreaterThanOrEqual(1);

    rerender({ sourceId: undefined });
    expect(result.current.sourceItems).toBeUndefined();

    revalidating = true;
    rerender({ sourceId: "s1" });
    expect(result.current.sourceItems).toEqual(first);
    expect(listSourceItems).toHaveBeenCalledTimes(initialCalls + 1);
    expect(listSourceItems).toHaveBeenLastCalledWith("s1");

    await act(async () => { resolveRevalidate?.(refreshed); await flush(); });
    expect(result.current.sourceItems).toEqual(refreshed);
  });
});
