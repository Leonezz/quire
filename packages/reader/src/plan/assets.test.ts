import { afterEach, describe, expect, it, vi } from "vitest";
import { PlanAssets, readerAssetLimits } from "./assets";

afterEach(() => vi.useRealTimers());

describe("plan-local asset capabilities", () => {
  it("accepts only authorized local transports and bounded image data", async () => {
    const pool = new PlanAssets(async (binding) => binding, ["quire-image:"]);
    for (const source of ["blob:local", "quire-image://cache/image", "data:image/png;base64,aW1n"]) {
      expect(await pool.acquire(source).result).toBe(source);
    }
    for (const source of ["https://example.org/private", "//example.org/private", "file:///private", "other:abc",
      "javascript:alert()", "data:text/html;base64,aW1n", "quire-image://abc\n", "blob:" + "a".repeat(2048)]) {
      expect(await pool.acquire(source).result).toBeUndefined();
    }
    for (const scheme of ["https:", "file:", "ws:", "blob:", "data:", "bad", "mal formed:"]) {
      expect(() => new PlanAssets(undefined, [scheme])).toThrow(/scheme/);
    }
  });

  it("shares work only inside one plan and cancels after the last consumer", async () => {
    const signals: AbortSignal[] = [];
    const resolver = vi.fn((_id: string, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<string | undefined>(() => undefined);
    });
    const pool = new PlanAssets(resolver);
    const a = pool.acquire("b");
    const b = pool.acquire("b");
    const other = new PlanAssets(resolver).acquire("b");
    expect(resolver).toHaveBeenCalledTimes(2);
    a.release();
    a.release();
    expect(signals[0]!.aborted).toBe(false);
    b.release();
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    other.release();
    await expect(Promise.all([a.result, b.result, other.result])).resolves.toEqual([undefined, undefined, undefined]);
  });

  it("limits global work, drops abandoned requests and releases stuck slots", async () => {
    vi.useFakeTimers();
    const resolver = vi.fn(() => new Promise<string | undefined>(() => undefined));
    const pool = new PlanAssets(resolver);
    const blocked = Array.from({ length: readerAssetLimits.concurrent }, (_, i) => pool.acquire("b" + i));
    const skipped = pool.acquire("skip");
    skipped.release();
    const follow = vi.fn(async () => "blob:later");
    const next = new PlanAssets(follow).acquire("b");
    expect(follow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(readerAssetLimits.timeoutMs);
    expect(await next.result).toBe("blob:later");
    expect(resolver).toHaveBeenCalledTimes(readerAssetLimits.concurrent);
    expect(await Promise.all(blocked.map(({ result }) => result))).toEqual(blocked.map(() => undefined));
  });

  it("bounds pending and per-plan counts while allowing a failed handle to retry", async () => {
    const resolver = vi.fn(async () => undefined);
    const pool = new PlanAssets(resolver);
    const requests = Array.from({ length: readerAssetLimits.perSurface }, (_, i) => pool.acquire("b" + i));
    const other = vi.fn(async () => "blob:other");
    const next = new PlanAssets(other);
    expect(await next.acquire("pending-overflow").result).toBeUndefined();
    expect(other).not.toHaveBeenCalled();
    await Promise.all(requests.map(({ result }) => result));
    expect(await next.acquire("pending-overflow").result).toBe("blob:other");
    await pool.acquire("overflow").result;
    expect(resolver).toHaveBeenCalledTimes(readerAssetLimits.perSurface);
    await pool.acquire("b0").result;
    expect(resolver).toHaveBeenCalledTimes(readerAssetLimits.perSurface + 1);
  });

  it("never retains more than the per-plan character budget", async () => {
    const prefix = "data:image/jpeg;base64,";
    const large = prefix + "a".repeat(readerAssetLimits.sourceCharacters - prefix.length);
    const pool = new PlanAssets(async (id) => id === "too-large" ? large + "a" : large);
    expect(await pool.acquire("too-large").result).toBeUndefined();
    expect((await pool.acquire("a").result)?.length).toBe(large.length);
    expect((await pool.acquire("b").result)?.length).toBe(large.length);
    expect(await pool.acquire("c").result).toBeUndefined();
    pool.evict("a", large);
    expect((await pool.acquire("c").result)?.length).toBe(large.length);
  });
});
