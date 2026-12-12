import { FALLBACK_DROP_SELECTOR } from "../article-content-stats";
import type { ArticleNormalizationOutcome, NormalizationProblem } from "../model";
import { latin1String, utf8ByteCount } from "../sha256";
import { type DocumentLike, type HtmlDecodeResult, problem } from "./types";

export const MAX_FALLBACK_TEXT_BYTES = 64 * 1024;

type CharsetEvidence = {
  label: string;
  source: "bom" | "http" | "meta";
};

function charsetParameter(value: string) {
  const marker = /(?:^|;)\s*charset\s*=/iu.exec(value);
  if (!marker) return undefined;
  const remainder = value.slice(marker.index + marker[0].length);
  const match = /^\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/u.exec(remainder);
  return (match?.slice(1).find((candidate) => candidate !== undefined) ?? "").trim();
}

function bomCharset(bytes: Uint8Array): CharsetEvidence | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { label: "utf-8", source: "bom" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { label: "utf-16le", source: "bom" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { label: "utf-16be", source: "bom" };
  }
  return undefined;
}

function htmlAttribute(tag: string, name: string) {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, "iu");
  const match = pattern.exec(tag);
  return match
    ? (match.slice(1).find((candidate) => candidate !== undefined) ?? "").trim()
    : undefined;
}

function metaCharset(bytes: Uint8Array): CharsetEvidence | undefined {
  const prescan = latin1String(bytes.subarray(0, 1_024));
  for (const match of prescan.matchAll(/<meta\b[^>]*>/giu)) {
    const tag = match[0];
    const direct = htmlAttribute(tag, "charset");
    if (direct !== undefined) return { label: direct, source: "meta" };
    const httpEquiv = htmlAttribute(tag, "http-equiv")?.toLowerCase();
    const content = htmlAttribute(tag, "content");
    if (httpEquiv === "content-type" && content !== undefined) {
      const label = charsetParameter(content);
      if (label !== undefined) return { label, source: "meta" };
    }
  }
  return undefined;
}

export function decodeHtmlBytes(bytes: Uint8Array, decoder: TextDecoder): string {
  // Node 22.14's one-shot Windows-1252 decoder maps 0x80–0x9f to control
  // characters. The streaming path respects the encoding, including aliases.
  if (decoder.encoding === "windows-1252") {
    return decoder.decode(bytes, { stream: true }) + decoder.decode();
  }
  return decoder.decode(bytes);
}

function fallbackDecode(
  bytes: Uint8Array,
  problems: NormalizationProblem[],
  prefixRules: string[] = [],
): HtmlDecodeResult {
  try {
    return {
      html: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      problems,
      rulesApplied: [...prefixRules, "article.decode.fallback.utf-8"],
    };
  } catch {
    problems.push(
      problem("SOURCE_ARTICLE_CHARSET_GUESSED", "warning", "generic-fallback", "capture"),
    );
    return {
      html: decodeHtmlBytes(bytes, new TextDecoder("windows-1252")),
      problems,
      rulesApplied: [...prefixRules, "article.decode.fallback.windows-1252"],
    };
  }
}

export function decodeHtml(bytes: Uint8Array, mediaType: string): HtmlDecodeResult {
  const httpCharset = charsetParameter(mediaType);
  const evidence =
    bomCharset(bytes) ??
    (httpCharset !== undefined ? { label: httpCharset, source: "http" as const } : undefined) ??
    metaCharset(bytes);
  if (!evidence) {
    try {
      return {
        html: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        problems: [],
        rulesApplied: ["article.decode.default.utf-8"],
      };
    } catch {
      return fallbackDecode(bytes, [], ["article.decode.default.invalid-utf-8"]);
    }
  }

  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(evidence.label, { fatal: true });
  } catch {
    return fallbackDecode(
      bytes,
      [problem("SOURCE_ARTICLE_CHARSET_UNSUPPORTED", "warning", "generic-fallback", "capture")],
      [`article.decode.${evidence.source}.unsupported`],
    );
  }
  const canonicalEncoding = decoder.encoding;
  try {
    return {
      html: decodeHtmlBytes(bytes, decoder),
      problems: [],
      rulesApplied: [`article.decode.${evidence.source}.${canonicalEncoding}`],
    };
  } catch {
    return {
      html: decodeHtmlBytes(bytes, new TextDecoder(canonicalEncoding)),
      problems: [
        problem("SOURCE_ARTICLE_DECODING_REPLACED", "warning", "generic-fallback", "capture"),
      ],
      rulesApplied: [`article.decode.${evidence.source}.${canonicalEncoding}.replacement`],
    };
  }
}

export function serializedBytes(value: unknown) {
  return utf8ByteCount(JSON.stringify(value));
}

export function truncateUtf8(value: string, maxBytes: number) {
  if (utf8ByteCount(value) <= maxBytes) return value;
  const characters: string[] = [];
  let bytes = 0;
  for (const character of value) {
    const characterBytes = utf8ByteCount(character);
    if (bytes + characterBytes > maxBytes) break;
    characters.push(character);
    bytes += characterBytes;
  }
  return characters.join("").trimEnd();
}

function normalizedFallbackText(value: string | null | undefined) {
  return (
    value
      ?.replace(/[\u0000-\u001f\u007f]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim() ?? ""
  );
}

function fallbackIdentity(value: string) {
  return value.normalize("NFKC").toLowerCase();
}

export function plainTextFallbackFromDocument(
  sourceDocument: DocumentLike,
  maxOutputBytes: number,
) {
  try {
    const document = sourceDocument.cloneNode(true) as unknown as DocumentLike;
    for (const element of document.querySelectorAll(FALLBACK_DROP_SELECTOR)) element.remove();
    const title = normalizedFallbackText(document.title);
    const body = normalizedFallbackText(
      document.body?.innerText || document.body?.textContent || document.documentElement?.textContent,
    );
    const text =
      title && body && !fallbackIdentity(body).startsWith(fallbackIdentity(title))
        ? `${title} ${body}`
        : body || title;
    const byteLimit = Math.min(MAX_FALLBACK_TEXT_BYTES, Math.max(1, Math.floor(maxOutputBytes / 4)));
    return truncateUtf8(text, byteLimit) || undefined;
  } catch {
    return undefined;
  }
}

export function articleFailure(
  problems: NormalizationProblem[],
  maxOutputBytes: number,
  fallbackText?: string,
): ArticleNormalizationOutcome {
  const withoutFallback = { ok: false, problems } as const;
  if (!fallbackText) return withoutFallback;
  let candidate = fallbackText;
  while (candidate) {
    const outcome = { fallbackText: candidate, ok: false, problems } as const;
    if (serializedBytes(outcome) <= maxOutputBytes) return outcome;
    candidate = truncateUtf8(candidate, Math.floor(utf8ByteCount(candidate) / 2));
  }
  return withoutFallback;
}

export function isByteArray(value: unknown): value is Uint8Array {
  return (
    ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]"
  );
}

export function safeSourceUrl(value: string) {
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}
