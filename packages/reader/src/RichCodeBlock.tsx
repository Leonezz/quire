import type { CSSProperties } from "react";
import { memo, useEffect, useRef, useState } from "react";

const codeVisibilityObservers = new Map<
  Element | null,
  { observer: IntersectionObserver; callbacks: Map<Element, () => void> }
>();

function observeCodeVisibility(element: Element, onVisible: () => void): () => void {
  const scrollRoot = element.closest(".reader-viewport");
  let entry = codeVisibilityObservers.get(scrollRoot);
  if (!entry) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (!record.isIntersecting) continue;
          const callback = callbacks.get(record.target);
          if (!callback) continue;
          callbacks.delete(record.target);
          observer.unobserve(record.target);
          callback();
        }
        if (callbacks.size === 0) {
          observer.disconnect();
          codeVisibilityObservers.delete(scrollRoot);
        }
      },
      { root: scrollRoot, rootMargin: "900px 0px" },
    );
    entry = { observer, callbacks };
    codeVisibilityObservers.set(scrollRoot, entry);
  }
  const activeEntry = entry;
  activeEntry.callbacks.set(element, onVisible);
  activeEntry.observer.observe(element);
  return () => {
    activeEntry.callbacks.delete(element);
    activeEntry.observer.unobserve(element);
    if (activeEntry.callbacks.size === 0) {
      activeEntry.observer.disconnect();
      if (codeVisibilityObservers.get(scrollRoot) === activeEntry) {
        codeVisibilityObservers.delete(scrollRoot);
      }
    }
  };
}

const MAX_HIGHLIGHT_CHARACTERS = 80_000;
const MAX_HIGHLIGHT_CACHE_ENTRIES = 48;

type HighlightToken = {
  content: string;
  htmlStyle?: Record<string, string>;
};

type HighlightedCode = {
  lines: HighlightToken[][];
};

type SupportedLanguage = keyof typeof languageLoaders;

const languageLoaders = {
  bash: () => import("@shikijs/langs/bash").then((module) => module.default),
  c: () => import("@shikijs/langs/c").then((module) => module.default),
  cpp: () => import("@shikijs/langs/cpp").then((module) => module.default),
  css: () => import("@shikijs/langs/css").then((module) => module.default),
  diff: () => import("@shikijs/langs/diff").then((module) => module.default),
  go: () => import("@shikijs/langs/go").then((module) => module.default),
  html: () => import("@shikijs/langs/html").then((module) => module.default),
  java: () => import("@shikijs/langs/java").then((module) => module.default),
  javascript: () =>
    import("@shikijs/langs/javascript").then((module) => module.default),
  json: () => import("@shikijs/langs/json").then((module) => module.default),
  jsx: () => import("@shikijs/langs/jsx").then((module) => module.default),
  markdown: () =>
    import("@shikijs/langs/markdown").then((module) => module.default),
  python: () => import("@shikijs/langs/python").then((module) => module.default),
  rust: () => import("@shikijs/langs/rust").then((module) => module.default),
  sql: () => import("@shikijs/langs/sql").then((module) => module.default),
  tsx: () => import("@shikijs/langs/tsx").then((module) => module.default),
  typescript: () =>
    import("@shikijs/langs/typescript").then((module) => module.default),
  yaml: () => import("@shikijs/langs/yaml").then((module) => module.default),
} as const;

const languageAliases: Record<string, SupportedLanguage> = {
  cjs: "javascript",
  console: "bash",
  htm: "html",
  js: "javascript",
  json5: "json",
  md: "markdown",
  mts: "typescript",
  py: "python",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  ts: "typescript",
  yml: "yaml",
};

const highlightCache = new Map<string, Promise<HighlightedCode | undefined>>();
const languageLoadCache = new Map<SupportedLanguage, Promise<void>>();

let highlighterPromise:
  | Promise<Awaited<ReturnType<typeof import("@shikijs/core")["createHighlighterCore"]>>>
  | undefined;

async function highlighter() {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import("@shikijs/core"),
      import("@shikijs/engine-javascript"),
      import("@shikijs/themes/github-light-default"),
      import("@shikijs/themes/github-dark-default"),
    ]).then(([core, engine, light, dark]) =>
      core.createHighlighterCore({
        engine: engine.createJavaScriptRegexEngine(),
        langs: [],
        themes: [light.default, dark.default],
        warnings: false,
      }),
    );
  }
  return highlighterPromise;
}

function normalizedLanguage(language: string | null) {
  const normalized = language?.trim().toLowerCase();
  if (!normalized) return;
  if (Object.hasOwn(languageLoaders, normalized)) return normalized as SupportedLanguage;
  return Object.hasOwn(languageAliases, normalized) ? languageAliases[normalized] : undefined;
}

async function ensureLanguage(language: SupportedLanguage) {
  const existing = languageLoadCache.get(language);
  if (existing) return existing;
  const loading = Promise.all([highlighter(), languageLoaders[language]()]).then(
    async ([instance, registration]) => {
      if (!instance.getLoadedLanguages().includes(language)) {
        await instance.loadLanguage(registration);
      }
    },
  );
  languageLoadCache.set(language, loading);
  return loading;
}

function cacheHighlight(key: string, value: Promise<HighlightedCode | undefined>) {
  highlightCache.set(key, value);
  while (highlightCache.size > MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldest = highlightCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    highlightCache.delete(oldest);
  }
}

function highlight(code: string, normalized: SupportedLanguage) {
  const key = `${normalized}\0${code}`;
  const cached = highlightCache.get(key);
  if (cached) return cached;

  const pending = (async (): Promise<HighlightedCode | undefined> => {
    try {
      const instance = await highlighter();
      await ensureLanguage(normalized);
      const result = instance.codeToTokens(code, {
        defaultColor: "light-dark()",
        lang: normalized,
        themes: {
          dark: "github-dark-default",
          light: "github-light-default",
        },
        tokenizeMaxLineLength: 4_000,
        tokenizeTimeLimit: 1_000,
      });
      return { lines: result.tokens as HighlightToken[][] };
    } catch {
      return undefined;
    }
  })();
  cacheHighlight(key, pending);
  return pending;
}

export const RichCodeBlock = memo(function RichCodeBlock({
  language,
  value,
}: {
  language: string | null;
  value: string;
}) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const grammar = value.length <= MAX_HIGHLIGHT_CHARACTERS ? normalizedLanguage(language) : undefined;
  const [result, setResult] = useState<{ grammar: SupportedLanguage; value: string; highlight?: HighlightedCode }>();
  const settled = result?.grammar === grammar && result?.value === value;
  const highlighted = settled ? result.highlight : undefined;
  const [copyStatus, setCopyStatus] = useState<"Copied" | "Copy failed">();
  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(undefined), 2200);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);
  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus("Copied");
    } catch {
      setCopyStatus("Copy failed");
    }
  };

  useEffect(() => {
    let active = true;
    let cancelVisibility: (() => void) | undefined;
    if (!grammar) return;
    const startHighlight = () => {
      void highlight(value, grammar).then((tokens) => {
        if (active) setResult({ grammar, value, highlight: tokens });
      });
    };
    const element = preRef.current;
    if (
      !element ||
      typeof IntersectionObserver === "undefined" ||
      element.ownerDocument.documentElement.hasAttribute("data-render")
    ) {
      startHighlight();
    } else {
      cancelVisibility = observeCodeVisibility(element, startHighlight);
    }
    return () => {
      active = false;
      cancelVisibility?.();
    };
  }, [grammar, value]);

  const label = language ? `Scrollable ${language} code` : "Scrollable code";
  const block = (
    <pre
      aria-label={label}
      role="region"
      className="reader-document-code"
      data-language={language ?? undefined}
      data-reader-code={highlighted ? "highlighted" : "raw"}
      data-reader-code-enhancement={!grammar ? "skipped" : settled ? "settled" : "pending"}
      ref={preRef}
      tabIndex={0}
    >
      <code>
        {highlighted
          ? highlighted.lines.map((line, lineIndex) => (
              <span className="reader-code-line" key={lineIndex}>
                {line.map((token, tokenIndex) => (
                  <span
                    className="reader-code-token"
                    key={tokenIndex}
                    style={token.htmlStyle as CSSProperties | undefined}
                  >
                    {token.content}
                  </span>
                ))}
                {lineIndex < highlighted.lines.length - 1 ? "\n" : null}
              </span>
            ))
          : value}
      </code>
    </pre>
  );
  return (
    <div className="reader-code-block">
      <div className="reader-code-tools" data-reader-chrome="">
        <span>{language || "Code"}</span>
        <button type="button" onClick={() => void copyCode()} aria-label="Copy code">
          <span aria-live="polite">{copyStatus ?? "Copy"}</span>
        </button>
      </div>
      {block}
    </div>
  );
});
