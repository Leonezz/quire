import {
  isFigureUrl, isWebUrl, writeMarkdown, writePlainText,
  type Block, type ContentDocument, type ContentProjection, type OutRange, type Relation,
} from "@read/content";
import { ContentDraft } from "./content-draft";
import type {
  TranscriptAnchor,
  TranscriptChapter,
  TranscriptCue,
  TranscriptKeyframe,
} from "./transcript-contract";

export type {
  TranscriptAnchor,
  TranscriptChapter,
  TranscriptCue,
  TranscriptKeyframe,
  TranscriptOrigin,
} from "./transcript-contract";

export type NormalizedTranscript = {
  anchors: TranscriptAnchor[];
  document: ContentDocument;
  markdown: string;
  plain: string;
  reader: { payload: string; schema: "content.document.v1" };
};

export type NormalizeTranscriptOptions = {
  sourceId?: string;
  mediaKind?: "audio" | "video";
  durationSec?: number;
  chapters?: readonly TranscriptChapter[];
  keyframes?: readonly TranscriptKeyframe[];
  /** When true (Agent-refined transcripts), keeps each input cue as its own paragraph instead of re-merging. */
  preserveParagraphs?: boolean;
  title?: string;
};

const NOISE_ONLY_CUE = /^(?:\[(?:music|applause|laughter|silence|inaudible|音乐|掌声|笑声)\]|♪+|🎵+)$/iu;
const SENTENCE_END = /[.?!。？！]["'”’)]?$/u;
const PAUSE_SPLIT_SEC = 1.15;
const FALLBACK_PAUSE_MIN_SEC = 0.4;
const MIN_PAUSE_WORDS = 36;
const TARGET_PARAGRAPH_WORDS = 90;
const MAX_UNPUNCTUATED_WORDS = 135;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/gu, (full, dec, hex, named) => {
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    const replacement = NAMED_ENTITIES[String(named).toLowerCase()];
    return replacement ?? full;
  });
}

function isCjk(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

/**
 * Counts reading units where 2 CJK characters equal ~1 English word so paragraph thresholds behave
 * identically across English, Chinese, and bilingual podcasts.
 */
export function transcriptWordUnits(value: string): number {
  let cjk = 0;
  let latin = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (isCjk(code)) {
      cjk += 1;
      latin += " ";
    } else {
      latin += ch;
    }
  }
  const words = latin.trim() ? latin.trim().split(/\s+/u).length : 0;
  return words + Math.ceil(cjk / 2);
}

/** Formats seconds (`278.4`) into `04:38` or `1:42:10`. */
export function formatTimestamp(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function parseClockSeconds(raw: string): number | undefined {
  const match = /^(?:(\d{1,3}):)?([0-5]?\d):([0-5]\d)(?:[.,](\d{1,3}))?$/u.exec(raw.trim());
  if (!match) return undefined;
  const [, hours, minutes, seconds, millis] = match;
  const ms = millis ? Number(millis.padEnd(3, "0")) / 1000 : 0;
  return Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds) + ms;
}

function extractLeadingSpeaker(raw: string): { speaker?: string; text: string } {
  const voiceMatch = /^<v(?:\.[^\s>]+)*\s+([^>]+)>([\s\S]*?)(?:<\/v>)?$/iu.exec(raw.trim());
  if (voiceMatch) {
    return {
      speaker: voiceMatch[1]?.replace(/\s+/gu, " ").trim() || undefined,
      text: voiceMatch[2] ?? "",
    };
  }
  const bracketSpeaker = /^(?:\[([A-Za-z\u4e00-\u9fff][\w\s.\u4e00-\u9fff-]{0,36})\]|([A-Z][A-Za-z.\s-]{1,32}|[\u4e00-\u9fff]{2,10})):\s+([\s\S]+)$/u.exec(
    raw.trim(),
  );
  if (bracketSpeaker) {
    const speaker = (bracketSpeaker[1] ?? bracketSpeaker[2] ?? "").replace(/\s+/gu, " ").trim();
    if (speaker && !/^https?$/iu.test(speaker) && !/^note$/iu.test(speaker)) {
      return { speaker, text: bracketSpeaker[3] ?? "" };
    }
  }
  return { text: raw };
}

function cleanCueText(raw: string): { speaker?: string; text: string } {
  const { speaker, text: withoutVoice } = extractLeadingSpeaker(raw);
  const stripped = decodeEntities(
    withoutVoice
      .replace(/<(?:\/?[cibuv]|ruby|rt|\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}|[^>]+)>/giu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  );
  if (!stripped || NOISE_ONLY_CUE.test(stripped)) {
    return { ...(speaker ? { speaker } : {}), text: "" };
  }
  return { ...(speaker ? { speaker } : {}), text: stripped };
}

const CUE_TIMING_LINE =
  /^((?:\d{1,3}:)?[0-5]?\d:[0-5]\d(?:[.,]\d{1,3})?)\s*-->\s*((?:\d{1,3}:)?[0-5]?\d:[0-5]\d(?:[.,]\d{1,3})?)(?:\s+.*)?$/u;

/** Parses WebVTT (`.vtt`) subtitles, including `<v Speaker>` voice spans and inline word timestamps. */
export function parseVttCues(source: string): TranscriptCue[] {
  const normalized = source.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const blocks = normalized.split(/\n{2,}/u);
  const cues: TranscriptCue[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    const head = lines[0]!;
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)\b/u.test(head)) continue;
    const timingIndex = CUE_TIMING_LINE.test(head) ? 0 : lines[1] && CUE_TIMING_LINE.test(lines[1]) ? 1 : -1;
    if (timingIndex < 0) continue;
    const match = CUE_TIMING_LINE.exec(lines[timingIndex]!);
    if (!match) continue;
    const startSec = parseClockSeconds(match[1]!);
    const endSec = parseClockSeconds(match[2]!);
    if (startSec === undefined || endSec === undefined || endSec < startSec) continue;
    const body = lines.slice(timingIndex + 1).join(" ");
    const cleaned = cleanCueText(body);
    if (!cleaned.text) continue;
    cues.push({
      startSec,
      endSec: Math.max(startSec + 0.1, endSec),
      text: cleaned.text,
      ...(cleaned.speaker ? { speaker: cleaned.speaker } : {}),
    });
  }
  return cues;
}

/** Parses SubRip (`.srt`) subtitles into normalized cues. */
export function parseSrtCues(source: string): TranscriptCue[] {
  return parseVttCues(source);
}

/**
 * Parses JSON transcript formats:
 * - Podcasting 2.0 (`{ segments: [{ startTime, endTime, body, speaker }] }`)
 * - OpenAI / Whisper `verbose_json` or `diarized_json` (`{ segments: [{ start, end, text, speaker }] }`)
 * - YouTube `json3` (`{ events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }`)
 */
export function parseJsonCues(source: string): TranscriptCue[] {
  let root: unknown;
  try {
    root = JSON.parse(source);
  } catch {
    return [];
  }
  const record = root && typeof root === "object" && !Array.isArray(root) ? (root as Record<string, unknown>) : undefined;
  const segments = Array.isArray(root)
    ? root
    : Array.isArray(record?.segments)
    ? record.segments
    : undefined;

  if (segments) {
    const cues: TranscriptCue[] = [];
    for (const item of segments) {
      if (!item || typeof item !== "object") continue;
      const seg = item as Record<string, unknown>;
      const startRaw = seg.startTime ?? seg.start;
      const endRaw = seg.endTime ?? seg.end;
      const textRaw = typeof seg.body === "string" ? seg.body : typeof seg.text === "string" ? seg.text : "";
      const startSec = typeof startRaw === "number" && Number.isFinite(startRaw) ? Math.max(0, startRaw) : undefined;
      if (startSec === undefined || !textRaw) continue;
      const endSec =
        typeof endRaw === "number" && Number.isFinite(endRaw) && endRaw >= startSec
          ? Math.max(startSec + 0.1, endRaw)
          : startSec + 2;
      const declaredSpeaker = typeof seg.speaker === "string" ? seg.speaker.trim() : undefined;
      const cleaned = cleanCueText(textRaw);
      if (!cleaned.text) continue;
      const speaker = declaredSpeaker || cleaned.speaker;
      cues.push({
        startSec,
        endSec,
        text: cleaned.text,
        ...(speaker ? { speaker } : {}),
      });
    }
    return cues;
  }

  if (Array.isArray(record?.events)) {
    const cues: TranscriptCue[] = [];
    for (const item of record.events) {
      if (!item || typeof item !== "object") continue;
      const ev = item as Record<string, unknown>;
      if (!Array.isArray(ev.segs)) continue;
      const tStartMs = typeof ev.tStartMs === "number" ? ev.tStartMs : undefined;
      if (tStartMs === undefined) continue;
      const dDurationMs = typeof ev.dDurationMs === "number" ? ev.dDurationMs : 2000;
      const rawText = ev.segs
        .map((seg) => (seg && typeof seg === "object" && typeof (seg as Record<string, unknown>).utf8 === "string" ? (seg as Record<string, unknown>).utf8 : ""))
        .join("");
      const cleaned = cleanCueText(rawText);
      if (!cleaned.text) continue;
      const startSec = Math.max(0, tStartMs / 1000);
      cues.push({
        startSec,
        endSec: Math.max(startSec + 0.1, (tStartMs + Math.max(100, dDurationMs)) / 1000),
        text: cleaned.text,
      });
    }
    return cues;
  }

  return [];
}

/**
 * Parses YouTube `srv3` XML (`<timedtext><body><p t="4120" d="3000"><s>...</s></p></body></timedtext>`)
 * and classic `<transcript><text start="4.12" dur="3.0">...</text></transcript>`.
 */
export function parseTimedTextXmlCues(source: string): TranscriptCue[] {
  const cues: TranscriptCue[] = [];
  const srv3Pattern = /<p\b([^>]*)>([\s\S]*?)<\/p>/giu;
  for (const match of source.matchAll(srv3Pattern)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const tAttr = /\bt\s*=\s*["'](\d+)["']/iu.exec(attrs)?.[1];
    if (!tAttr) continue;
    const dAttr = /\bd\s*=\s*["'](\d+)["']/iu.exec(attrs)?.[1];
    const startSec = Number(tAttr) / 1000;
    const durSec = dAttr ? Number(dAttr) / 1000 : 2;
    const textWithSpaces = body.replace(/<\/?s\b[^>]*>/giu, "");
    const cleaned = cleanCueText(textWithSpaces);
    if (!cleaned.text) continue;
    cues.push({
      startSec,
      endSec: Math.max(startSec + 0.1, startSec + Math.max(0.1, durSec)),
      text: cleaned.text,
      ...(cleaned.speaker ? { speaker: cleaned.speaker } : {}),
    });
  }
  if (cues.length > 0) return cues;

  const classicPattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/giu;
  for (const match of source.matchAll(classicPattern)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const startAttr = /\bstart\s*=\s*["']([\d.]+)["']/iu.exec(attrs)?.[1];
    if (!startAttr) continue;
    const durAttr = /\bdur\s*=\s*["']([\d.]+)["']/iu.exec(attrs)?.[1];
    const startSec = Number(startAttr);
    const durSec = durAttr ? Number(durAttr) : 2;
    if (!Number.isFinite(startSec)) continue;
    const cleaned = cleanCueText(body);
    if (!cleaned.text) continue;
    cues.push({
      startSec,
      endSec: Math.max(startSec + 0.1, startSec + (Number.isFinite(durSec) ? Math.max(0.1, durSec) : 2)),
      text: cleaned.text,
      ...(cleaned.speaker ? { speaker: cleaned.speaker } : {}),
    });
  }
  return cues;
}

/** Auto-detects or dispatches by MIME type to parse any supported transcript payload into cues. */
export function parseTranscriptCues(source: string, mediaType?: string): TranscriptCue[] {
  const essence = mediaType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const trimmed = source.replace(/^\uFEFF/u, "").trimStart();
  if (!trimmed) return [];
  if (essence === "application/json" || essence.endsWith("+json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return parseJsonCues(trimmed);
  }
  if (
    essence === "text/xml" ||
    essence === "application/xml" ||
    /^<(?:<\?xml|\?xml|timedtext|transcript)\b/iu.test(trimmed)
  ) {
    return parseTimedTextXmlCues(trimmed);
  }
  if (essence === "text/vtt" || trimmed.startsWith("WEBVTT")) {
    return parseVttCues(trimmed);
  }
  return parseSrtCues(trimmed);
}

function trimOverlappingPrefix(previous: string, current: string): string {
  const prevNorm = previous.trim();
  const currNorm = current.trim();
  if (!prevNorm || !currNorm) return currNorm;
  if (currNorm.toLowerCase() === prevNorm.toLowerCase()) return "";
  if (currNorm.toLowerCase().startsWith(prevNorm.toLowerCase())) {
    const rest = currNorm.slice(prevNorm.length).trim();
    return rest;
  }

  // Word-level suffix-to-prefix overlap (e.g. YouTube 2-line rolling captions)
  const prevWords = prevNorm.split(/\s+/u);
  const currWords = currNorm.split(/\s+/u);
  if (prevWords.length >= 2 && currWords.length >= 2) {
    const maxOverlap = Math.min(prevWords.length, currWords.length, 14);
    for (let k = maxOverlap; k >= 2; k -= 1) {
      const suffix = prevWords.slice(prevWords.length - k).join(" ").toLowerCase();
      const prefix = currWords.slice(0, k).join(" ").toLowerCase();
      if (suffix === prefix) {
        return currWords.slice(k).join(" ").trim();
      }
    }
  }

  // CJK character suffix-to-prefix overlap
  const maxChars = Math.min(prevNorm.length, currNorm.length, 24);
  for (let k = maxChars; k >= 4; k -= 1) {
    if (prevNorm.slice(prevNorm.length - k) === currNorm.slice(0, k)) {
      return currNorm.slice(k).trim();
    }
  }
  return currNorm;
}

/**
 * Eliminates rolling caption duplicates and suffix-to-prefix overlaps produced by YouTube and live ASR.
 */
export function dedupeRollingCues(cues: readonly TranscriptCue[]): TranscriptCue[] {
  const sorted = [...cues]
    .filter((cue) => cue.text.trim().length > 0 && Number.isFinite(cue.startSec))
    .sort((left, right) => left.startSec - right.startSec || left.endSec - right.endSec);

  const out: TranscriptCue[] = [];
  for (const cue of sorted) {
    const prev = out[out.length - 1];
    if (!prev || (cue.speaker && prev.speaker && cue.speaker !== prev.speaker) || cue.startSec - prev.endSec > 1.0) {
      out.push({ ...cue, text: cue.text.trim() });
      continue;
    }
    const overlapsInTime = cue.startSec <= prev.endSec + 0.05;
    if (overlapsInTime && prev.text.toLowerCase().startsWith(cue.text.trim().toLowerCase())) {
      prev.endSec = Math.max(prev.endSec, cue.endSec);
      continue;
    }
    if (!overlapsInTime && cue.text.trim().toLowerCase() === prev.text.toLowerCase()) {
      // Distinct non-overlapping sequential cues (e.g. "Right." followed 0.6s later by "Right.") stay separate.
      out.push({ ...cue, text: cue.text.trim() });
      continue;
    }
    const remainder = trimOverlappingPrefix(prev.text, cue.text);
    if (!remainder) {
      prev.endSec = Math.max(prev.endSec, cue.endSec);
      continue;
    }
    out.push({ ...cue, text: remainder });
  }
  return out;
}

/** Source text positions use Unicode scalars, independent of any output string. */
type RelativeCueSpan = {
  endSec: number;
  relEnd: number;
  relStart: number;
  startSec: number;
};

type MergedParagraph = {
  endSec: number;
  relSpans: RelativeCueSpan[];
  speaker?: string;
  startSec: number;
  text: string;
};

function flushCueBuffer(buffer: readonly TranscriptCue[]): MergedParagraph {
  const first = buffer[0]!;
  const parts: string[] = [];
  let length = 0;
  let previous = 0;
  let endSec = first.endSec;
  const relSpans: RelativeCueSpan[] = [];
  for (const cue of buffer) {
    const piece = cue.text.replace(/\s+/gu, " ").trim();
    if (!piece) continue;
    if (length && !(isCjk(previous) && isCjk(piece.codePointAt(0)!))) {
      parts.push(" ");
      length++;
    }
    const relStart = length;
    parts.push(piece);
    for (const ch of piece) {
      previous = ch.codePointAt(0)!;
      length++;
    }
    relSpans.push({ endSec: cue.endSec, relEnd: length, relStart, startSec: cue.startSec });
    endSec = Math.max(endSec, cue.endSec);
  }
  return {
    endSec, relSpans, startSec: first.startSec, text: parts.join(""),
    ...(first.speaker ? { speaker: first.speaker } : {}),
  };
}

function splitCueGroupIntoParagraphs(cues: readonly TranscriptCue[]): MergedParagraph[] {
  if (cues.length === 0) return [];
  const paragraphs: MergedParagraph[] = [];
  let buffer: TranscriptCue[] = [];
  let bufferUnits = 0;

  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index]!;
    const prev = buffer[buffer.length - 1];
    if (prev) {
      const speakerChanged = Boolean(cue.speaker && prev.speaker && cue.speaker !== prev.speaker) ||
        Boolean(cue.speaker && !prev.speaker);
      const gap = cue.startSec - prev.endSec;
      const pauseBreak = gap >= PAUSE_SPLIT_SEC && bufferUnits >= MIN_PAUSE_WORDS;
      const sentenceBreak = bufferUnits >= TARGET_PARAGRAPH_WORDS && SENTENCE_END.test(prev.text);

      if (speakerChanged || pauseBreak || sentenceBreak) {
        paragraphs.push(flushCueBuffer(buffer));
        buffer = [];
        bufferUnits = 0;
      } else if (bufferUnits >= MAX_UNPUNCTUATED_WORDS) {
        // Unpunctuated ASR fallback: cut at the largest pause (>= 0.4s) in the second half of the buffer
        let bestSplit = buffer.length;
        let bestGap = -1;
        const searchStart = Math.max(1, Math.floor(buffer.length / 2));
        for (let j = searchStart; j < buffer.length; j += 1) {
          const candidateGap = buffer[j]!.startSec - buffer[j - 1]!.endSec;
          if (candidateGap > bestGap) {
            bestGap = candidateGap;
            bestSplit = j;
          }
        }
        if (bestGap >= FALLBACK_PAUSE_MIN_SEC && bestSplit < buffer.length) {
          paragraphs.push(flushCueBuffer(buffer.slice(0, bestSplit)));
          const kept = buffer.slice(bestSplit);
          buffer = kept;
          bufferUnits = kept.reduce((sum, item) => sum + transcriptWordUnits(item.text), 0);
        } else {
          paragraphs.push(flushCueBuffer(buffer));
          buffer = [];
          bufferUnits = 0;
        }
      }
    }
    buffer.push(cue);
    bufferUnits += transcriptWordUnits(cue.text);
  }
  if (buffer.length > 0) paragraphs.push(flushCueBuffer(buffer));
  return paragraphs;
}

type Timed = Extract<Relation, { kind: "timed" }>;
type Turn = { interval: Timed; segments: Timed[]; speaker?: string };

function milliseconds(seconds: number) {
  return Math.round(seconds * 1000);
}

function validTime(seconds: number) {
  return Number.isFinite(seconds) && seconds >= 0 && Number.isSafeInteger(milliseconds(seconds) + 1);
}

function timed(media: string, from: string, interval: { startSec: number; endSec: number }): Timed {
  const startMs = milliseconds(interval.startSec);
  const endMs = Math.max(startMs + 1, milliseconds(interval.endSec));
  return { kind: "timed", media, from, startMs, endMs };
}

/** The plain-text writer owns all output offsets, including whitespace around
 * chapters, captions, and paragraphs. Never search for a repeated utterance. */
function transcriptAnchors(projection: ContentProjection, turns: readonly Turn[]): TranscriptAnchor[] {
  const objects = new Map<string, OutRange>();
  const slices = new Map<string, OutRange>();
  const sliceKey = (id: string, start: number, end: number) => id + "/" + start + "/" + end;
  for (const { inputs, mode, output } of projection.map) {
    const input = inputs[0];
    if (!input || output.kind !== "text" || output.range.unit !== "utf16") continue;
    if (mode === "object") objects.set(input.node, output.range);
    if (mode === "copy" && input.range) {
      slices.set(sliceKey(input.node, input.range.start, input.range.end), output.range);
    }
  }
  const span = ({ from, range, startMs, endMs }: Timed) => {
    const output = range ? slices.get(sliceKey(from, range.start, range.end)) : objects.get(from);
    if (!output || output.start >= output.end) throw new Error("TRANSCRIPT_ANCHOR_MISSING");
    return { start: output.start, end: output.end, startSec: startMs / 1000, endSec: endMs / 1000 };
  };
  return turns.map(({ interval, segments, speaker }, paragraphIndex) => ({
    ...span(interval), paragraphIndex,
    ...(speaker ? { speaker } : {}),
    ...(segments.length ? { segments: segments.map(span) } : {}),
  }));
}

function appendTurn(draft: ContentDraft, media: string, paragraph: MergedParagraph, turns: Turn[]): Block {
  const text = draft.text(paragraph.text);
  const id = draft.id();
  const interval = timed(media, id, paragraph);
  draft.doc.relations.push(interval);
  draft.record({ kind: "time", startMs: interval.startMs, endMs: interval.endMs }, [id, text.id]);
  const segments: Timed[] = [];
  if (paragraph.relSpans.length > 1) {
    for (const cue of paragraph.relSpans) {
      const segment = timed(media, text.id, cue);
      segment.range = { unit: "scalar", start: cue.relStart, end: cue.relEnd };
      segments.push(segment);
      draft.doc.relations.push(segment);
    }
  }
  const speaker = paragraph.speaker?.trim();
  turns.push({ interval, segments, ...(speaker ? { speaker } : {}) });
  return {
    func: "q.utterance", id, ...(speaker ? { speaker } : {}),
    body: [{ func: "par", id: draft.id(), body: [text] }],
  };
}

function keyframe(draft: ContentDraft, media: string, frame: TranscriptKeyframe, index: number, chapter?: string): Block {
  const id = draft.id();
  const label = frame.caption?.trim() || formatTimestamp(frame.timeSec) + (chapter ? " · " + chapter : "");
  const caption = draft.text(label);
  const imageId = draft.id();
  const local = isFigureUrl(frame.url);
  const remote = isWebUrl(frame.url);
  const source = draft.resource("image", [{
    mime: local ? "image/png" : "image/*",
    locator: local ? { kind: "figure", url: frame.url } : remote ? { kind: "remote", url: frame.url }
      : { kind: "missing", reason: "No supported frame locator" },
    ...(frame.width && frame.width > 0 && Number.isSafeInteger(frame.width) ? { widthPx: frame.width } : {}),
    ...(frame.height && frame.height > 0 && Number.isSafeInteger(frame.height) ? { heightPx: frame.height } : {}),
  }], frame.url);
  if (!local && !remote) {
    draft.doc.diagnostics.push({
      stage: "normalize", code: "KEYFRAME_UNAVAILABLE", node: imageId, severity: "warning",
      detail: "The image cannot be loaded. Its caption and playback time are preserved.",
    });
  }
  // Each occurrence owns its own time, even when the bitmap and labels match.
  draft.doc.relations.push(
    { kind: "depictsAt", from: id, media, atMs: milliseconds(frame.timeSec) },
    { kind: "sameMeaning", from: imageId, field: "alt", to: caption.id },
  );
  draft.record({ kind: "path", path: "keyframes[" + index + "]" }, [id, imageId, caption.id]);
  return {
    id, func: "figure", kind: "keyframe",
    body: [{ id: draft.id(), func: "par", body: [
      { id: imageId, func: "image", source, role: "keyframe", alt: label },
    ] }],
    caption: [{ id: draft.id(), func: "par", role: "caption", body: [caption] }],
  };
}

/** Build one timed document. Reading, Markdown, and plain text share its revision. */
export function normalizeTranscript(
  rawCues: readonly TranscriptCue[],
  options: NormalizeTranscriptOptions = {},
): NormalizedTranscript {
  const draft = new ContentDraft({
    kind: "transcript", profile: "transcript",
    raw: JSON.stringify({ cues: rawCues, chapters: options.chapters, keyframes: options.keyframes }),
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
  });
  const excluded = (path: string, reason: string) => {
    draft.record({ kind: "path", path }, [], "excluded", reason);
    return false;
  };
  const validCues = rawCues.filter((cue, i) =>
    (cue.text.trim() && validTime(cue.startSec) && validTime(cue.endSec) && cue.endSec >= cue.startSec) ||
    excluded("cues[" + i + "]", "Empty or invalid timed cue"));
  const cues = options.preserveParagraphs
    ? validCues.sort((a, b) => a.startSec - b.startSec)
    : dedupeRollingCues(validCues);
  const chapters = (options.chapters ?? []).map((chapter, index) => ({ chapter, index }))
    .filter(({ chapter, index }) => (chapter.title.trim() && validTime(chapter.startSec)) ||
      excluded("chapters[" + index + "]", "Chapter lacks a title or valid time"))
    .sort((a, b) => a.chapter.startSec - b.chapter.startSec);
  const frames = (options.keyframes ?? []).map((frame, index) => ({ frame, index }))
    .filter(({ frame, index }) => validTime(frame.timeSec) ||
      excluded("keyframes[" + index + "]", "Frame lacks a valid time"))
    .sort((a, b) => a.frame.timeSec - b.frame.timeSec);

  // Media is controlled by the surrounding player. This resource names its
  // clock without inventing a network URL or claiming to hold its bytes.
  const media = draft.resource(options.mediaKind ?? (frames.length ? "video" : "audio"), [{
    mime: "application/octet-stream",
    locator: { kind: "missing", reason: "Playback is provided by the host" },
  }]);
  draft.doc.meta.primaryMedia = media;
  if (options.durationSec !== undefined && validTime(options.durationSec)) {
    const durationMs = milliseconds(options.durationSec);
    const contained = cues.every((cue) => Math.max(milliseconds(cue.endSec), milliseconds(cue.startSec) + 1) <= durationMs) &&
      frames.every(({ frame }) => milliseconds(frame.timeSec) < durationMs);
    if (contained) draft.doc.resources[0]!.durationMs = durationMs;
    else draft.doc.diagnostics.push({
      stage: "normalize", code: "DURATION_CONFLICT", node: media, severity: "warning",
      detail: "The supplied duration does not cover all timed content and was left unspecified.",
    });
  }

  const body: Block[] = [];
  const turns: Turn[] = [];
  let nextCue = 0;
  let nextFrame = 0;
  // Cursors advance monotonically across chapters. Keep the half-second
  // tolerance used for inexact chapter boundaries in caption tracks.
  function appendUntil(target: Block[], endSec: number, title?: string) {
    const first = nextCue;
    while (nextCue < cues.length && cues[nextCue]!.startSec < endSec - 0.5) nextCue++;
    const group = cues.slice(first, nextCue);
    const paragraphs = options.preserveParagraphs
      ? group.map((cue) => flushCueBuffer([cue]))
      : splitCueGroupIntoParagraphs(group);
    function framesThrough(timeSec: number) {
      while (nextFrame < frames.length) {
        const { frame, index } = frames[nextFrame]!;
        if (frame.timeSec >= endSec || frame.timeSec > timeSec) break;
        target.push(keyframe(draft, media, frame, index, title));
        nextFrame++;
      }
    }
    for (const paragraph of paragraphs) {
      framesThrough(paragraph.endSec);
      target.push(appendTurn(draft, media, paragraph, turns));
    }
    framesThrough(endSec);
  }
  const firstChapter = chapters[0]?.chapter.startSec ?? Infinity;
  if (firstChapter > 3) appendUntil(body, firstChapter);
  for (const [i, { chapter, index }] of chapters.entries()) {
    const title = chapter.title.trim();
    const heading: Block = { id: draft.id(), func: "heading", level: 2, body: [draft.text(title)] };
    const section: Block[] = [heading];
    const nextStart = chapters[i + 1]?.chapter.startSec ?? Infinity;
    appendUntil(section, nextStart, title);
    const id = draft.id();
    draft.record({ kind: "path", path: "chapters[" + index + "]" }, [id, heading.id]);
    body.push({ func: "q.section", id, role: "body", body: section });
  }

  const document = draft.finish(body, "TRANSCRIPT_DOCUMENT_TOO_LARGE");
  const plain = writePlainText(document);
  const markdown = writeMarkdown(document, { includeFigures: true, ...(options.title ? { title: options.title } : {}) });
  return {
    document, plain: plain.text, markdown: markdown.text,
    anchors: transcriptAnchors(plain.projection, turns),
    reader: { schema: document.schema, payload: JSON.stringify(document) },
  };
}

/**
 * Resolves a `[start, end)` character span inside `plain` into a media `[startSec, endSec]` window,
 * interpolating proportionally within the boundary paragraphs.
 */
export function timeRangeForOffsets(
  anchors: readonly TranscriptAnchor[],
  start: number,
  end: number,
): [startSec: number, endSec: number] | undefined {
  if (end <= start || anchors.length === 0) return undefined;
  const fineSpans: { end: number; endSec: number; start: number; startSec: number }[] = [];
  for (const anchor of anchors) {
    if (anchor.end <= start || anchor.start >= end) continue;
    if (anchor.segments && anchor.segments.length > 0) {
      const sub = anchor.segments.filter((seg) => seg.start < end && seg.end > start);
      if (sub.length > 0) {
        fineSpans.push(...sub);
        continue;
      }
    }
    fineSpans.push(anchor);
  }
  if (fineSpans.length === 0) return undefined;

  const first = fineSpans[0]!;
  const last = fineSpans[fineSpans.length - 1]!;
  const firstLen = Math.max(1, first.end - first.start);
  const lastLen = Math.max(1, last.end - last.start);
  const firstRatio = Math.max(0, Math.min(1, (start - first.start) / firstLen));
  const lastRatio = Math.max(0, Math.min(1, (end - last.start) / lastLen));

  const startSec = first.startSec + (first.endSec - first.startSec) * firstRatio;
  const endSec = last.startSec + (last.endSec - last.startSec) * lastRatio;
  return [Number(startSec.toFixed(2)), Number(Math.max(startSec + 0.1, endSec).toFixed(2))];
}

/**
 * Finds the best-matching `TranscriptAnchor` for a saved `[startSec, endSec]` window (used to
 * re-anchor highlights after Agent punctuation/cleanup changes the prose wording).
 */
export function anchorForTimeRange(
  anchors: readonly TranscriptAnchor[],
  timeRange: readonly [number, number],
): TranscriptAnchor | undefined {
  if (anchors.length === 0) return undefined;
  const [targetStart, targetEnd] = timeRange;
  let best: TranscriptAnchor | undefined;
  let bestOverlap = -1;
  for (const anchor of anchors) {
    const overlap = Math.min(anchor.endSec, targetEnd) - Math.max(anchor.startSec, targetStart);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = anchor;
    }
  }
  return best;
}

export type RefinedTranscriptValidation =
  | { chapters: TranscriptChapter[]; cues: TranscriptCue[]; ok: true }
  | { issues: string[]; ok: false };

const REFINED_HEADING = /^#{2,3}\s+(.+)$/u;
const REFINED_BLOCK_START = /^(?:#{2,3}\s+|\[\d{1,3}:[0-5]\d(?::[0-5]\d)?\])/u;
const REFINED_PARAGRAPH =
  /^\[(\d{1,3}:[0-5]\d(?::[0-5]\d)?)\]\s*(?:\*\*([^*:：]{1,48}?)[*:：]*\*\*[:：]?\s*|\[([^\]\n:：]{1,48})\][:：]\s*)?([\s\S]+)$/u;

function splitRefinedBlocks(markdown: string): string[] {
  const cleaned = markdown.replace(/\r\n?/gu, "\n").replace(/^\s*#\s+[^\n]+\n+/u, "");
  const out: string[] = [];
  let current: string[] = [];
  for (const rawLine of cleaned.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (current.length > 0) {
        out.push(current.join(" ").trim());
        current = [];
      }
      continue;
    }
    if (REFINED_BLOCK_START.test(trimmed)) {
      if (current.length > 0) {
        out.push(current.join(" ").trim());
        current = [];
      }
      if (REFINED_HEADING.test(trimmed)) {
        out.push(trimmed);
      } else {
        current.push(trimmed);
      }
      continue;
    }
    current.push(trimmed);
  }
  if (current.length > 0) {
    out.push(current.join(" ").trim());
  }
  return out.filter(Boolean);
}

/**
 * Parses and validates Agent-refined transcript Markdown against the original raw cues:
 * 1. Every paragraph must carry a monotonically non-decreasing `[MM:SS]` timestamp within `[0, maxEndSec + 5]`.
 * 2. Total word/CJK units must stay within `70%–125%` of the raw cues so filler can be trimmed without summarizing away detail.
 */
export function validateRefinedTranscript(
  markdown: string,
  rawCues: readonly TranscriptCue[],
): RefinedTranscriptValidation {
  const issues: string[] = [];
  const blocks = splitRefinedBlocks(markdown);

  const chapters: TranscriptChapter[] = [];
  const parsedParagraphs: { speaker?: string; startSec: number; text: string }[] = [];
  let pendingHeading: string | undefined;
  let lastSec = -1;

  for (const block of blocks) {
    const headingMatch = REFINED_HEADING.exec(block);
    if (headingMatch) {
      pendingHeading = headingMatch[1]!.trim();
      continue;
    }
    const paraMatch = REFINED_PARAGRAPH.exec(block);
    if (!paraMatch) {
      issues.push(`Paragraph is missing a leading [MM:SS] timestamp: "${block.slice(0, 60)}…"`);
      continue;
    }
    const startSec = parseClockSeconds(paraMatch[1]!);
    if (startSec === undefined) {
      issues.push(`Invalid timestamp [${paraMatch[1]}]`);
      continue;
    }
    if (startSec < lastSec) {
      issues.push(`Timestamps must not go backwards ([${paraMatch[1]}] came after ${formatTimestamp(lastSec)}).`);
    }
    lastSec = Math.max(lastSec, startSec);
    const speaker = (paraMatch[2] ?? paraMatch[3])?.replace(/[:：*]+$/gu, "").trim() || undefined;
    const text = paraMatch[4]!.replace(/\s+/gu, " ").trim();
    if (!text) continue;
    if (pendingHeading) {
      chapters.push({ startSec, title: pendingHeading });
      pendingHeading = undefined;
    }
    parsedParagraphs.push({ startSec, text, ...(speaker ? { speaker } : {}) });
  }

  if (parsedParagraphs.length === 0) {
    issues.push("No timestamped paragraphs were found in the refined transcript.");
    return { issues, ok: false };
  }

  const dedupedRaw = dedupeRollingCues(rawCues);
  const rawMaxEnd = dedupedRaw.reduce((max, cue) => Math.max(max, cue.endSec), 0);
  if (rawMaxEnd > 0 && lastSec > rawMaxEnd + 5) {
    issues.push(
      `Timestamp ${formatTimestamp(lastSec)} exceeds the recording's end (${formatTimestamp(rawMaxEnd)}).`,
    );
  }

  const rawUnits = dedupedRaw.reduce((sum, cue) => sum + transcriptWordUnits(cue.text), 0);
  const refinedUnits = parsedParagraphs.reduce((sum, item) => sum + transcriptWordUnits(item.text), 0);
  if (rawUnits >= 50) {
    const ratio = refinedUnits / rawUnits;
    if (ratio < 0.7 || ratio > 1.25) {
      issues.push(
        `Word count drifted to ${Math.round(ratio * 100)}% of the original (${refinedUnits} vs ${rawUnits} units); keep within 70%–125% without summarizing.`,
      );
    }
  }

  if (issues.length > 0) return { issues, ok: false };

  const cues: TranscriptCue[] = parsedParagraphs.map((item, idx) => {
    const nextStart = parsedParagraphs[idx + 1]?.startSec;
    const endSec = nextStart !== undefined && nextStart > item.startSec
      ? nextStart
      : Math.max(item.startSec + 2, rawMaxEnd);
    return {
      endSec,
      startSec: item.startSec,
      text: item.text,
      ...(item.speaker ? { speaker: item.speaker } : {}),
    };
  });

  return { chapters, cues, ok: true };
}
