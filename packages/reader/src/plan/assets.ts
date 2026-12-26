/** Asset handles are meaningful only to the host that issued this plan. */
export type AssetResolver = (binding: string, signal: AbortSignal) => Promise<string | undefined>;

export const readerAssetLimits = Object.freeze({
  concurrent: 6,
  pending: 400,
  perSurface: 400,
  timeoutMs: 15_000,
  retainedCharacters: 24_000_000,
  sourceCharacters: 12_000_000,
});

const blockedSchemes = new Set(["http:", "https:", "ws:", "wss:", "file:", "ftp:", "data:", "blob:", "javascript:"]);

/** This transport check happens after host authorization. The view never fetches a source URL. */
function localSource(value: string | undefined, schemes: readonly string[]): string | undefined {
  if (typeof value !== "string" || !value || value.length > readerAssetLimits.sourceCharacters) return undefined;
  if (/^data:image\/(?:avif|gif|jpeg|png|svg\+xml|webp);base64,[a-z\d+/=\s]+$/i.test(value)) return value;
  if (value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return undefined;
  if (value.startsWith("blob:")) return value;
  const colon = value.indexOf(":");
  if (colon > 0 && schemes.includes(value.slice(0, colon + 1).toLowerCase())) return value;
  return undefined;
}

const pending = new Set<() => void>();
let running = 0;

function pump() {
  while (running < readerAssetLimits.concurrent && pending.size > 0) {
    const next = pending.values().next().value!;
    pending.delete(next);
    next();
  }
}

/** Global backpressure also applies when switching between mounted readers. */
function enqueue(resolver: AssetResolver, binding: string, controller: AbortController) {
  if (pending.size + running >= readerAssetLimits.pending) return Promise.resolve(undefined);
  return new Promise<string | undefined>((resolve) => {
    let status: "queued" | "running" | "done" = "queued";
    let timeout: ReturnType<typeof setTimeout>;
    const { signal } = controller;
    const abort = () => finish(undefined);
    function finish(value: string | undefined) {
      if (status === "done") return;
      if (status === "running") {
        running--;
        clearTimeout(timeout);
      } else {
        pending.delete(start);
      }
      status = "done";
      signal.removeEventListener("abort", abort);
      resolve(value);
      queueMicrotask(pump);
    }
    function start() {
      status = "running";
      running++;
      timeout = setTimeout(() => controller.abort(), readerAssetLimits.timeoutMs);
      try {
        void resolver(binding, signal).then(finish, abort);
      } catch {
        abort();
      }
    }
    signal.addEventListener("abort", abort, { once: true });
    pending.add(start);
    pump();
  });
}

interface Request {
  controller: AbortController;
  result: Promise<string | undefined>;
  users: number;
}

/**
 * One pool per plan and host. Neither requests nor cached answers can cross a
 * revision boundary even if the next compiler reuses every binding ID.
 */
export class PlanAssets {
  private readonly inflight = new Map<string, Request>();
  private readonly requested = new Set<string>();
  private readonly cache = new Map<string, string>();
  private readonly schemes: readonly string[];
  private retained = 0;

  constructor(
    private readonly resolver: AssetResolver | undefined,
    schemes: readonly string[] = [],
  ) {
    for (const scheme of schemes) {
      if (!/^[a-z][a-z\d+.-]*:$/.test(scheme) || blockedSchemes.has(scheme)) {
        throw new Error("Invalid host asset scheme: " + scheme);
      }
    }
    this.schemes = [...schemes];
  }

  evict(binding: string, source: string) {
    if (this.cache.get(binding) !== source) return;
    this.cache.delete(binding);
    this.retained -= source.length;
  }

  acquire(binding: string) {
    const cached = this.cache.get(binding);
    if (cached) return { result: Promise.resolve(cached), release() {} };
    let request = this.inflight.get(binding);
    if (!request) {
      if (!this.resolver || (this.requested.size >= readerAssetLimits.perSurface && !this.requested.has(binding))) {
        return { result: Promise.resolve(undefined), release() {} };
      }
      this.requested.add(binding);
      const controller = new AbortController();
      const result = enqueue(this.resolver, binding, controller)
        .then((answer) => {
          const source = localSource(answer, this.schemes);
          if (controller.signal.aborted || !source || this.retained + source.length > readerAssetLimits.retainedCharacters) {
            return undefined;
          }
          this.retained += source.length;
          this.cache.set(binding, source);
          return source;
        })
        .finally(() => {
          if (this.inflight.get(binding)?.controller === controller) this.inflight.delete(binding);
        });
      request = { controller, result, users: 0 };
      this.inflight.set(binding, request);
    }
    const shared = request;
    shared.users++;
    let released = false;
    return {
      result: shared.result,
      release: () => {
        if (released) return;
        released = true;
        if (--shared.users === 0) {
          if (this.inflight.get(binding) === shared) this.inflight.delete(binding);
          shared.controller.abort();
        }
      },
    };
  }
}
