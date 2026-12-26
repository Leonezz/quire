import { OUTPUT_LIMITS } from "../decode";
import type { ContentDocument, Range } from "../document";
import { sha256Hex, utf8ByteCount } from "../identity";
import type { ContentProjection } from "../projection";
import { isFigureUrl, isWebUrl, walkContent, type ContentNode } from "../semantic";

export interface TextWriterOptions {
  /** An external title is used only for documents without a declared title node. */
  title?: string;
  /** Opt in to local figure URIs for consumers that can resolve them. */
  includeFigures?: boolean;
}

export interface TextOutput {
  text: string;
  projection: ContentProjection;
}

export class TextWriterError extends Error {
  constructor(readonly code: "OUTPUT_LIMIT" | "INVALID_TABLE", detail: string) {
    super(detail);
    this.name = "TextWriterError";
  }
}

type Mapping = ContentProjection["map"][number];
type Decision = ContentProjection["decisions"][number];
type Mode = Exclude<Mapping["mode"], "generated">;
type Target = "markdown" | "plain" | "typst";

/** A bounded append-only buffer. All offsets are assigned as the final characters
 * are written, including prefixes and escaped text. No search through the result. */
export class Output {
  private readonly chunks: string[] = [];
  private readonly map: Mapping[] = [];
  private readonly decisions = new Map<string, Decision>();
  private readonly diagnostics: ContentProjection["diagnostics"] = [];
  private readonly boundaries = new Map<string, Set<number>>();
  private readonly urls = new Map<string, string>();
  private readonly markers: string[] = [];
  private opened = 0;
  private readonly spaces: { value: string; node: string | undefined; mode: Mode | undefined; range: Range | undefined }[] = [];
  readonly starts = new Map<string, number>();
  readonly nodes = new Map<string, ContentNode>();
  readonly anchors = new Set<string>();
  readonly footnotes = new Map<string, string>();
  readonly duplicates = new Set<string>();
  readonly markdown: boolean;
  readonly title: string | undefined;
  private prefix = "";
  private bytes = 0;
  private offset = 0;
  inCell = false;

  constructor(readonly doc: ContentDocument, private readonly target: Target, private readonly options: TextWriterOptions) {
    this.markdown = target === "markdown";
    this.title = doc.meta.titleNode ? undefined : options.title;
    for (const n of doc.body) this.decisions.set(n.id, { node: n.id, disposition: "shown" });
    walkContent(doc.body, (n) => {
      this.nodes.set(n.id, n);
      if (n.func === "q.footnote") this.footnotes.set(n.id, String(this.footnotes.size + 1));
      if ("dest" in n && n.dest?.kind === "node" && !(n.func === "ref" && n.kind === "footnote")) {
        this.anchors.add(n.dest.target);
      }
    });
    for (const r of doc.relations) {
      if (r.kind === "timed" && r.range) {
        let cuts = this.boundaries.get(r.from);
        if (!cuts) this.boundaries.set(r.from, cuts = new Set());
        cuts.add(r.range.start);
        cuts.add(r.range.end);
      } else if (r.kind === "timed" && (!doc.meta.primaryMedia || r.media === doc.meta.primaryMedia)) {
        this.starts.set(r.from, Math.min(this.starts.get(r.from) ?? Infinity, r.startMs));
      } else if (target === "plain" && r.kind === "sameMeaning" && r.field === "alt" &&
          this.nodes.get(r.from)?.func === "image" && this.nodes.get(r.to)?.func === "text") {
        // An explicit equivalence can replace an image's spoken alternative.
        // Equal strings, image positions and caption proximity never suffice.
        this.duplicates.add(r.from);
      }
    }
    if (this.markdown) {
      for (const resource of doc.resources) {
        for (const { locator } of resource.variants) {
          if ((locator.kind === "remote" && isWebUrl(locator.url)) ||
              (options.includeFigures && locator.kind === "figure" && isFigureUrl(locator.url))) {
            this.urls.set(resource.id, locator.url);
            break;
          }
        }
      }
    }
  }

  url(id: string) { return this.urls.get(id); }

  decide(node: string, disposition: Exclude<Decision["disposition"], "shown">, reason: string) {
    this.decisions.set(node, { node, disposition, reason });
  }

  warn(node: string, code: string, detail: string) {
    this.diagnostics.push({ node, stage: "project", code, severity: "warning", detail });
  }

  get atLineStart() { return (this.spaces.at(-1)?.value ?? this.chunks.at(-1))?.endsWith("\n") ?? true; }
  get length() { return this.offset; }
  get mark() { return this.chunks.length; }
  since(mark: number) { return this.chunks.slice(mark).join(""); }

  checkCapacity(count: number) {
    // Each mapping owns at least its input list, output record and output range.
    if (count > OUTPUT_LIMITS.maxRecords / 4 - this.map.length) {
      throw new TextWriterError("OUTPUT_LIMIT", "Text projection mapping budget exceeded");
    }
  }

  private record(start: number, node?: string, mode: Mode = "normalize", range?: Range) {
    this.checkCapacity(1);
    this.map.push({
      inputs: node ? [{ node, ...(range ? { range } : {}) }] : [],
      output: { kind: "text", range: { unit: "utf16", start, end: this.offset } },
      mode: node ? mode : "generated",
    });
  }

  /** Object ranges coexist with leaf ranges, e.g. the exact span of an utterance. */
  object(id: string, write: () => void, allowEmpty = false) {
    const start = this.offset;
    write();
    if (allowEmpty || this.offset > start) this.record(start, id, "object");
  }

  private emit(value: string, node?: string, mode?: Mode, range?: Range) {
    if (value === "" && mode !== "expand") return;
    const start = this.offset;
    this.bytes += utf8ByteCount(value);
    if (this.bytes > OUTPUT_LIMITS.maxBytes) {
      throw new TextWriterError("OUTPUT_LIMIT", "Text projection byte budget exceeded");
    }
    this.offset += value.length;
    if (value) this.chunks.push(value);
    this.record(start, node, mode, range);
  }

  private flushSpaces() {
    for (const { value, node, mode, range } of this.spaces) this.emit(value, node, mode, range);
    this.spaces.length = 0;
  }

  /** GFM delimiters must touch non-whitespace. Delay opening until a real
   * character arrives and close before trailing space, even through nested marks.
   * Spaces keep their own source ranges and offsets are assigned only on emit. */
  emphasis(token: "*" | "**" | "~~", write: () => void) {
    if (!this.markdown) return write();
    this.markers.push(token);
    write();
    if (this.opened === this.markers.length) {
      this.emit(token);
      this.opened--;
    }
    this.markers.pop();
    if (!this.markers.length) this.flushSpaces();
  }

  private append(value: string, node?: string, mode?: Mode, range?: Range) {
    if (this.markers.length) {
      if (!value.trim()) {
        this.checkCapacity(this.spaces.length + 1);
        this.spaces.push({ value, node, mode, range });
        return;
      }
      this.flushSpaces();
      while (this.opened < this.markers.length) this.emit(this.markers[this.opened++]!);
    }
    this.emit(value, node, mode, range);
  }

  write(value: string, node?: string, mode?: Mode) {
    if (this.inCell) value = value.replace(/[\r\n]+/gu, " ");
    if (!this.prefix || !value) {
      this.append(value, node, mode);
      return;
    }
    let at = 0;
    while (at < value.length) {
      const newline = value.indexOf("\n", at);
      const end = newline === -1 ? value.length : newline + 1;
      if (this.atLineStart) this.append(this.prefix);
      this.append(value.slice(at, end), node, mode);
      at = end;
    }
  }

  /** Split only at source scalar boundaries. A timed subrange consequently
   * has a direct mapping even if a preceding emoji takes two UTF-16 units. */
  leaf(id: string, text: string, encode: (value: string) => string = (s) => s, split?: (ch: string) => boolean) {
    if (!text) return;
    const cuts = this.boundaries.get(id);
    const multiline = !!this.prefix && text.includes("\n");
    const left = this.markers.length ? text.length - text.trimStart().length : 0;
    const right = this.markers.length ? text.trimEnd().length : text.length;
    const flush = (part: string, range?: Range) => {
      let value = encode(part);
      if (this.inCell) value = value.replace(/[\r\n]+/gu, " ");
      if (this.prefix && this.atLineStart) this.append(this.prefix);
      this.append(value, id, value === part ? "copy" : "normalize", range);
    };
    if (!cuts && !multiline && !split && (!left && right === text.length || right === 0)) {
      flush(text);
      return;
    }
    let scalar = 0;
    let start = 0;
    let from = 0;
    let position = 0;
    for (const ch of text) {
      const isolated = split?.(ch);
      if (isolated && position !== from) {
        flush(text.slice(from, position), { unit: "scalar", start, end: scalar });
        start = scalar;
        from = position;
      }
      position += ch.length;
      scalar++;
      if (isolated || cuts?.has(scalar) || (multiline && ch === "\n") ||
          position === left || position === right || position === text.length) {
        flush(text.slice(from, position), { unit: "scalar", start, end: scalar });
        start = scalar;
        from = position;
      }
    }
  }

  indent(prefix: string, write: () => void) {
    const previous = this.prefix;
    this.prefix += prefix;
    write();
    this.prefix = previous;
  }

  /** Empty children (e.g. a suppressed duplicate alt) do not add blank lines. */
  join<T>(items: readonly T[], separator: string, render: (item: T, index: number) => void) {
    let separated = false;
    items.forEach((item, index) => {
      const { mark, bytes, offset } = this;
      const mapping = this.map.length;
      if (separated) this.write(separator);
      const start = this.offset;
      render(item, index);
      if (start !== this.offset) {
        separated = true;
      } else {
        this.bytes = bytes;
        this.offset = offset;
        this.chunks.length = mark;
        this.map.length = mapping;
      }
    });
  }

  finish(): TextOutput {
    const text = this.chunks.join("");
    const { documentId, revision } = this.doc;
    const target = this.target;
    const dependencies = sha256Hex(JSON.stringify([this.title, this.markdown && !!this.options.includeFigures]));
    const writerVersion = "1";
    const policyVersion = "1";
    const projectionId = "p." + sha256Hex(JSON.stringify(
      [documentId, revision, target, "full", policyVersion, writerVersion, dependencies],
    ));
    return { text, projection: {
      schema: "content.projection.v1", documentId, revision, projectionId, target, writerVersion,
      policy: "full", policyVersion, dependencies, state: this.diagnostics.length ? "partial" : "complete",
      outputIdentity: "sha256:" + sha256Hex(text), decisions: [...this.decisions.values()],
      map: this.map, diagnostics: this.diagnostics,
    } };
  }
}
