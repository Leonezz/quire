import type { ItemRecord, ItemSignals, MaterialSummary, SourceRecord } from "../../shared/contracts";

/** "09:12" — the time of day, for rows grouped by day. */
export function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** "16:20" for today, "Dec 13" within the current year, or "Dec 13, 2025" for earlier years. */
export function shortDateTime(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const current = new Date(now);
  if (
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  ) {
    return timeOf(iso);
  }
  if (date.getFullYear() === current.getFullYear()) {
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", or the date beyond a week. */
export function relativeTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return new Date(iso).toLocaleDateString();
}

const dayMs = 86_400_000;
function startOfDay(at: number): number { const date = new Date(at); date.setHours(0, 0, 0, 0); return date.getTime(); }

/** "Today", "Yesterday", the weekday within a week, the date beyond. */
export function dayLabel(iso: string, now = Date.now()): string {
  const day = startOfDay(new Date(iso).getTime());
  const today = startOfDay(now);
  const diff = Math.round((today - day) / dayMs);
  if (diff <= 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff < 7) return new Date(iso).toLocaleDateString(undefined, { weekday: "long" });
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long" });
}

export function signalsOf(signals: ItemSignals): string[] {
  const out: string[] = [];
  if (signals.media) out.push(signals.media);
  if (signals.hasTranscript) out.push("transcript");
  if (signals.code) out.push("code");
  if (signals.math) out.push("math");
  if (signals.figures) out.push("figures");
  if (signals.lang) out.push(signals.lang);
  return out;
}

/** "1h 42m", "48 min", or "45s" for spoken audio/video duration. */
export function durationLabel(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  const hours = Math.floor(whole / 3600);
  const mins = Math.round((whole % 3600) / 60);
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${Math.max(1, Math.round(whole / 60))} min`;
}

export function sourceKindLabel(kind: SourceRecord["kind"]): string {
  switch (kind) {
    case "arxiv": return "arXiv";
    case "podcast": return "podcast";
    case "youtube": return "YouTube";
    case "email": return "email";
    default: return "RSS";
  }
}

export interface OriginBadge {
  label: string;
  tone: "accent" | "neutral";
}

/** Compact channel badge for an Inbox / Queue item row. */
export function itemOriginBadge(item: Pick<ItemRecord, "sourceKind" | "signals">): OriginBadge {
  if (item.sourceKind === "email") return { label: "Email", tone: "accent" };
  if (item.sourceKind === "arxiv") return { label: "arXiv", tone: "neutral" };
  if (item.sourceKind === "podcast" || item.signals.media === "audio") return { label: "Podcast", tone: "neutral" };
  if (item.sourceKind === "youtube" || item.signals.media === "video") return { label: "YouTube", tone: "neutral" };
  return { label: "RSS", tone: "neutral" };
}

/** Compact provenance badge for a Library / Reader material. */
export function materialOriginBadge(material: Pick<MaterialSummary, "origin">): OriginBadge {
  switch (material.origin) {
    case "email": return { label: "Email", tone: "accent" };
    case "feed": return { label: "RSS", tone: "neutral" };
    case "file": return { label: "File", tone: "neutral" };
    case "agent": return { label: "Agent", tone: "neutral" };
    case "web": return { label: "Web", tone: "neutral" };
  }
}

/** Local documents often have the generic bibliographic kind "webpage". */
export function fileFormat(mediaType: string): string {
  switch (mediaType) {
    case "text/markdown": case "text/x-markdown": return "Markdown";
    case "text/plain": return "Plain text";
    case "text/html": case "application/xhtml+xml": return "HTML";
    case "application/pdf": return "PDF";
    default: return "Document";
  }
}

/** The host of a feed URL, the arXiv category, or the newsletter sender key. */
export function sourceLocatorLabel(source: SourceRecord): string {
  if (source.kind === "arxiv") return source.locator;
  if (source.kind === "email") return source.locator.replace(/^email:/, "");
  try { return new URL(source.locator).hostname; } catch { return source.locator; }
}

export function weeklyRateLabel(rate: number): string { return `~${rate < 1 ? rate.toFixed(1) : Math.round(rate)} / week`; }

export type SourceHealth = { tone: "ok" | "paused" | "failing"; text: string };
export function sourceHealth(source: SourceRecord, now = Date.now()): SourceHealth {
  if (source.pausedAt) return { tone: "paused", text: "paused" };
  if (source.kind === "email") {
    return { tone: "ok", text: source.lastSuccessAt ? `last issue ${relativeTime(source.lastSuccessAt, now)}` : "waiting for mail" };
  }
  if (source.failureCount > 0) return { tone: "failing", text: source.lastError ?? `${source.failureCount} failed syncs` };
  const stale = source.lastSuccessAt ? now - new Date(source.lastSuccessAt).getTime() > 3 * source.intervalMinutes * 60_000 : true;
  return { tone: "ok", text: stale ? (source.lastSuccessAt ? "waiting for the next sync" : "not synced yet") : "healthy" };
}

/** At most `max` characters, ending in an ellipsis when cut; whitespace collapsed. */
export function truncate(text: string, max = 40): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

const MAX_EXTERNAL_URL_LENGTH = 8_192;
const UNSAFE_URL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Normalizes allowed external URLs (`http:`, `https:`, `mailto:`) and rejects credential-bearing or unsafe schemes. */
export function safeExternalUrl(value: string | undefined): string | undefined {
  if (!value || value.length > MAX_EXTERNAL_URL_LENGTH || UNSAFE_URL_CHARACTERS.test(value)) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol) || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Safari/WKWebView can fire composition-confirming Enter after compositionend with keyCode 229 (WebKit bug 165004). */
export function isImeComposing(event: {
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  nativeEvent?: { isComposing?: boolean | undefined; keyCode?: number | undefined } | undefined;
}): boolean {
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}

// Autocomplete forwards key events to its listbox while the input still has focus.
// Scope shortcuts by the active overlay, including synthetic events from its controls.
export function blocksBackgroundShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || isImeComposing(event)) return true;
  return document.querySelector('[role="menu"], [role="alertdialog"], [role="dialog"]') !== null;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest("input, textarea, select, [role='textbox'], [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']") !== null;
}

const ARXIV_ARCHIVES = ["astro-ph", "cond-mat", "cs", "econ", "eess", "gr-qc", "hep-ex", "hep-lat", "hep-ph", "hep-th", "math", "math-ph", "nlin", "nucl-ex", "nucl-th", "physics", "q-bio", "q-fin", "quant-ph", "stat"];
const ARXIV_CAT_PARTS = /^([a-z-]+)(?:\.([a-z-]+))?$/i;
const ARXIV_LONG_SUBCAT = /^[a-z]{3,}(?:-[a-z]+)?$/;

/** Canonicalizes "cs.cl" -> "cs.CL", "cond-mat.mtrl-sci" -> "cond-mat.mtrl-sci", etc. */
export function normalizeArxivCategory(input: string): string | undefined {
  const match = ARXIV_CAT_PARTS.exec(input.trim());
  if (!match) return undefined;
  const archive = (match[1] ?? "").toLowerCase();
  if (!ARXIV_ARCHIVES.includes(archive)) return undefined;
  const sub = match[2];
  if (!sub) return archive;
  if (sub.length === 2 && /^[a-z]{2}$/i.test(sub)) {
    return `${archive}.${sub.toUpperCase()}`;
  }
  const lowerSub = sub.toLowerCase();
  if ((archive === "cond-mat" || archive === "physics") && ARXIV_LONG_SUBCAT.test(lowerSub)) {
    return `${archive}.${lowerSub}`;
  }
  return undefined;
}

/** "cs.CL", "stat.ML", "hep-th": an arXiv category, recognised without the network. */
export function isArxivCategory(input: string): boolean {
  return normalizeArxivCategory(input) !== undefined;
}
