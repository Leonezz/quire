import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { Image, Surface } from "@read/content/plan";
import { MathFormula } from "../MathFormula";
import { RichCodeBlock } from "../RichCodeBlock";
import type { PlanAssets } from "./assets";
import { targetProps, type Runtime } from "./runtime";

export const LoadMode = createContext<"eager" | "nearby" | "closed">("nearby");

// Share visibility observation across the current window. Host resolution is
// lazy too, so a closed disclosure cannot trigger a network-backed request.
const watching = new Map<Element, () => void>();
let observer: IntersectionObserver | undefined;

function useVisibility() {
  const mode = useContext(LoadMode);
  const placeholder = useRef<HTMLSpanElement>(null);
  const [reached, setReached] = useState(false);
  const active = mode !== "closed" && (mode === "eager" || reached || typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const node = placeholder.current;
    if (active || mode === "closed" || !node) return;
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) watching.get(entry.target)?.();
      }
    }, { rootMargin: "900px 0px" });
    watching.set(node, () => setReached(true));
    observer.observe(node);
    return () => {
      observer?.unobserve(node);
      watching.delete(node);
      if (!watching.size) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  }, [active, mode]);
  return { active, placeholder };
}

interface Resolution {
  pool: PlanAssets;
  binding: string;
  attempt: number;
  source?: string;
}

function useAsset(pool: PlanAssets, binding: string | undefined, active: boolean) {
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<Resolution>();
  useEffect(() => {
    if (!active || !binding) return;
    const request = pool.acquire(binding);
    let mounted = true;
    void request.result.then((source) => {
      if (mounted) setAnswer({ pool, binding, attempt, source });
    });
    return () => {
      mounted = false;
      request.release();
    };
  }, [pool, binding, attempt, active]);
  const current = answer?.pool === pool && answer.binding === binding && answer.attempt === attempt ? answer : undefined;
  const source = current?.source;
  const status = !active ? "deferred" : !current ? "loading" : source ? "resolved" : "unresolved";

  function failed() {
    if (current && source) {
      pool.evict(current.binding, source);
      setAnswer({ ...current, source: undefined });
    }
  }
  return { status, source: active ? source : undefined, failed, retry: () => setAttempt((n) => n + 1) };
}

export function PlanImage({ op, runtime }: { op: Image; runtime: Runtime }) {
  const { active, placeholder } = useVisibility();
  const { source, status, failed, retry } = useAsset(runtime.pool, runtime.asset(op.asset), active);
  const [measured, setMeasured] = useState<{ source: string; width: number }>();
  const title = op.title ? runtime.text(op.title) : undefined;
  const alt = runtime.text(op.alt);
  const props = {
    ...targetProps(runtime, op),
    "data-reader-image": status,
    "data-plan-size": op.size,
    title,
  };

  if (status === "unresolved") {
    if (op.onError.kind === "omit") return <span {...props} hidden />;
    return (
      <span {...props} data-plan-failure={op.onError.kind}>
        {runtime.text(op.onError.copy)}
        {op.retry && (
          <button type="button" onClick={retry} data-reader-chrome="" aria-label={"Retry image: " + alt}>Retry</button>
        )}
      </span>
    );
  }
  const intrinsic = op.widthPx && op.heightPx ? op.widthPx + " / " + op.heightPx : undefined;
  const scaled = op.widthPx && op.density ? Math.max(1, Math.round(op.widthPx / op.density))
    : measured?.source === source ? measured?.width : undefined;
  const displayCap = op.size === "natural" ? scaled : op.maxPx;
  const maxWidth = displayCap ? "min(100%, " + displayCap + "px)" : undefined;
  if (!source) {
    return (
      <span {...props} role="img" aria-label={alt} aria-busy={status === "loading"} ref={placeholder}
        style={{ aspectRatio: intrinsic, maxWidth }} />
    );
  }
  return (
    <img {...props} src={source} alt={alt} width={op.widthPx} height={op.heightPx}
      decoding="async" referrerPolicy="no-referrer"
      style={{ maxWidth, objectFit: op.fit === "natural" ? undefined : op.fit }}
      onError={failed}
      onLoad={op.size === "natural" && op.density && op.widthPx === undefined ? (event) => {
        const width = event.currentTarget.naturalWidth;
        if (width > 0) setMeasured({ source, width: Math.max(1, Math.round(width / op.density!)) });
      } : undefined}
    />
  );
}

function HostedMedia({ op, runtime }: { op: Surface; runtime: Runtime }) {
  const { active, placeholder } = useVisibility();
  const pool = op.adapter === "video" || op.adapter === "audio" ? runtime.streams : runtime.pool;
  const asset = useAsset(pool, runtime.asset(op.asset), active);
  const poster = useAsset(runtime.pool, op.poster ? runtime.asset(op.poster) : undefined, active);
  const label = runtime.text(op.label);
  if (asset.status === "unresolved") return <span data-plan-failure="placeholder">{runtime.text(op.failure)}</span>;
  if (!asset.source) return <span ref={placeholder} aria-busy={active} aria-label={label} data-plan-media={asset.status} />;

  const props = { src: asset.source, onError: asset.failed, "aria-label": label };
  switch (op.adapter) {
    case "audio": return <audio {...props} controls preload="none" />;
    case "video": return <video {...props} controls playsInline preload="none" poster={poster.source} />;
    // The host can bind an already rasterized page or equation. No document
    // scripts, typesetting language or source file are executed here.
    case "pdf-page":
    case "typst-math": return <img {...props} decoding="async" alt={label} referrerPolicy="no-referrer" />;
  }
}

function Adapter({ op, runtime }: { op: Surface; runtime: Runtime }) {
  switch (op.adapter) {
    case "mathml":
    case "tex":
    case "code-highlighter": {
      let value: string | undefined;
      try {
        value = runtime.getSource?.(runtime.asset(op.asset));
      } catch {
        // A rejected or expired literal binding has a planned failure branch.
      }
      if (value === undefined) return <span data-plan-failure="placeholder">{runtime.text(op.failure)}</span>;
      return op.adapter === "code-highlighter"
        ? <RichCodeBlock language={op.syntax ? runtime.text(op.syntax) : null} value={value} />
        : <MathFormula display={op.style === "math-block"} failure={runtime.text(op.failure)} format={op.adapter} label={runtime.text(op.label)} value={value} />;
    }
    case "audio":
    case "video":
    case "typst-math":
    case "pdf-page":
      return <HostedMedia op={op} runtime={runtime} />;
  }
}

export function PlanSurface({ op, runtime }: { op: Surface; runtime: Runtime }) {
  const Container = op.style === "math-inline" ? "span" : "div";
  return (
    <Container {...targetProps(runtime, op)} data-plan-style={op.style}>
      <Adapter op={op} runtime={runtime} />
    </Container>
  );
}
