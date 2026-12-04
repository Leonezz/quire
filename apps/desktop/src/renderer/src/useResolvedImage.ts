import { useEffect, useState } from "react";
import { read } from "./api";

/**
 * Resolves a remote image URL through the local image cache (`read.resolveImage`), returning a
 * CSP-safe local/data URL. Quire's CSP blocks remote `img-src` hosts directly.
 */
export function useResolvedImage(url: string | null | undefined): string | undefined {
  const [src, setSrc] = useState<string | undefined>(undefined);
  useEffect(() => {
    setSrc(undefined);
    if (!url) return;
    let cancelled = false;
    read.resolveImage(url).then((resolved) => { if (!cancelled) setSrc(resolved); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [url]);
  return src;
}
