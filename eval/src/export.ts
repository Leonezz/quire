// Review material (eval/out/<slug>/{source.txt,extracted.md,summary.json}) and the browsable preview
// corpus the renderer reads (apps/desktop/src/renderer/public/dev/corpus/{<id>.json,index.json}).
// A full export (no slugs) rewrites both trees; a partial export rewrites the selected slugs and merges
// their entries into the existing index, so `render <slug>` stays cheap.
import { compileReaderPlan, DOCUMENT_SCHEMA, validateReaderPlan, validateReaderProjection, walkContent, type ContentDocument } from "@read/content";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseHTML } from "../../packages/normalize/node_modules/linkedom";
import { extractPage } from "../../apps/desktop/src/normalizer/metadata";
import { readingMinutes } from "../../apps/desktop/src/normalizer/reading-time";
import { creatorsText } from "../../apps/desktop/src/renderer/src/materialMeta";
import { ROOT, normalizeSnapshot, snapshots, type Snapshot } from "./corpus";
import { imageNodesOf, type PayloadImage } from "../render/images";
import type { PlanLink } from "../render/page-facts";
import { readArticleContent, summarize } from "./summarize";

export const OUT = join(ROOT, "out");
export const PREVIEW = join(ROOT, "..", "apps", "desktop", "src", "renderer", "public", "dev", "corpus");

export interface IndexEntry { id: string; slug: string; [key: string]: unknown }
interface CaptureInventory { imageNodes: PayloadImage[]; links: PlanLink[] }
export interface ExportResult { exported: { slug: string; id: string; inventory: CaptureInventory }[]; failed: { slug: string; problems: string[] }[] }

/** The harness uses the default policy. Keep its binding lookup here on the host.
 * DOM controls carry opaque operation IDs, never their private source locators. */
export function captureInventory(doc: ContentDocument): CaptureInventory {
  const { plan, projection, bindings } = compileReaderPlan(doc);
  const errors = [...validateReaderPlan(plan), ...validateReaderProjection(doc, plan, projection, bindings)];
  if (errors.length) throw new Error(errors.join(", "));
  const operations = new Map<string, string>();
  for (const { inputs, output, mode } of projection.map) {
    if (output.kind !== "node" || mode === "normalize") continue;
    for (const input of inputs) operations.set(input.node, output.path);
  }
  const imageNodes = imageNodesOf(doc, walkContent, operations);
  const actions = new Map(plan.actions.map((a) => [a.id, bindings[a.binding]]));
  const resources = new Map(doc.resources.map((r) => [r.id, r]));
  const copy = new Map(plan.copy.map((c) => [c.id, c.value]));
  const links: PlanLink[] = [];
  for (const op of plan.ops) {
    if (op.op !== "control") continue;
    const action = actions.get(op.action);
    if (action?.type === "jump") {
      links.push({ op: op.id, target: action.target, label: copy.get(op.name)?.slice(0, 80) ?? op.id });
      continue;
    }
    const dest = action?.type === "open" ? action.dest
      : action?.type === "companion" ? doc.meta.companions?.[action.entry]?.dest : undefined;
    if (!dest) continue;
    if (dest.kind === "node") {
      const target = operations.get(dest.target);
      if (target) links.push({ op: op.id, target, label: copy.get(op.name)?.slice(0, 80) ?? op.id });
      continue;
    }
    if (dest.kind === "url") links.push({ op: op.id, url: dest.url });
    if (dest.kind === "unresolved" && dest.fallbackUrl) links.push({ op: op.id, url: dest.fallbackUrl });
    if (dest.kind === "resource") {
      const variant = resources.get(dest.target)?.variants.find((v) => v.locator.kind === "remote");
      if (variant?.locator.kind === "remote") links.push({ op: op.id, url: variant.locator.url });
    }
  }
  return { imageNodes, links };
}

/** The preview corpus id of a page: a short hash of its final URL. */
export function previewId(finalUrl: string): string {
  return createHash("sha256").update(finalUrl).digest("hex").slice(0, 16);
}

function visibleText(html: string) {
  const { document } = parseHTML(html);
  document.querySelectorAll("script, style, noscript, svg, template").forEach((node) => node.remove());
  const text = (document.body?.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  return text.slice(0, 300_000);
}

type Exported = { ok: true; slug: string; id: string; entry: IndexEntry; inventory: CaptureInventory } | { ok: false; slug: string; problems: string[] };

function exportOne(snapshot: Snapshot): Exported {
  const outcome = normalizeSnapshot(snapshot);
  const content = readArticleContent(outcome);
  const summary = summarize(outcome, content);
  let inventory: CaptureInventory | undefined;
  if (content.ok) {
    try { inventory = captureInventory(content.document); }
    catch (error) {
      summary.ok = false;
      summary.problems.push("CONTENT_PROJECTION_INVALID", String(error));
    }
  }
  const dir = join(OUT, snapshot.slug);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "source.txt"), visibleText(new TextDecoder().decode(snapshot.bytes)));
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ slug: snapshot.slug, url: snapshot.finalUrl, framework: snapshot.framework, tags: snapshot.tags, ...summary }, null, 2));
  if (!outcome.ok || !content.ok || !inventory) {
    const problems = summary.problems;
    writeFileSync(join(dir, "extracted.md"), `(extraction failed: ${problems.join(", ")})\n`);
    rmSync(join(PREVIEW, `${previewId(snapshot.finalUrl)}.json`), { force: true });
    return { ok: false, slug: snapshot.slug, problems };
  }
  const reps = outcome.article.materialization.representations;
  const by = (schema: string) => reps.find((r) => r.schema === schema)?.content;
  const markdown = by("agent.gfm.v1") ?? "";
  writeFileSync(join(dir, "extracted.md"), markdown);
  const id = previewId(snapshot.finalUrl);
  const plain = by("selection.text.v1");
  const { meta } = extractPage({
    html: snapshot.bytes, url: snapshot.finalUrl, mediaType: "text/html", origin: "web",
    fetchedAt: snapshot.fetchedAt, fallback: outcome.article,
  });
  const byline = creatorsText(meta.creators);
  const record = {
    id, url: snapshot.url, finalUrl: snapshot.finalUrl, title: meta.title ?? outcome.article.title,
    extracted: meta, meta, lang: outcome.article.lang, dir: outcome.article.dir,
    ...(byline ? { byline } : {}),
    ...(meta.date ? { publishedAt: meta.date } : {}),
    fetchedAt: snapshot.fetchedAt, readingMinutes: readingMinutes(plain ?? markdown), origin: "web", mediaType: "text/html",
    reader: { schema: DOCUMENT_SCHEMA, payload: content.payload },
    markdown, ...(plain ? { plain } : {}),
    quality: outcome.article.materialization.quality, problems: outcome.problems,
  };
  writeFileSync(join(PREVIEW, `${id}.json`), JSON.stringify(record));
  const { reader: _reader, markdown: _md, plain: _plain, problems: _problems, meta: _meta, extracted: _extracted, ...listed } = record;
  return { ok: true, slug: snapshot.slug, id, inventory, entry: { ...listed, slug: snapshot.slug } };
}

function readIndex(): IndexEntry[] {
  const path = join(PREVIEW, "index.json");
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, "utf8")) as IndexEntry[];
}

/** Exports every snapshot (no slugs) or only the named ones; unknown or unsnapshotted slugs throw. */
export function exportCorpus(options: { slugs?: readonly string[] } = {}): ExportResult {
  const all = snapshots();
  const selected = options.slugs?.length ? new Set(options.slugs) : undefined;
  if (selected) {
    const missing = [...selected].filter((slug) => !all.some((s) => s.slug === slug));
    if (missing.length) throw new Error(`No snapshot for ${missing.join(", ")} (not in eval/corpus.json or not fetched; run \`pnpm --filter @read/eval fetch\`).`);
  } else {
    rmSync(OUT, { recursive: true, force: true });
    rmSync(PREVIEW, { recursive: true, force: true });
  }
  mkdirSync(PREVIEW, { recursive: true });
  const chosen = selected ? all.filter((s) => selected.has(s.slug)) : all;
  const results = chosen.map(exportOne);
  const fresh = new Map(results.flatMap((r) => (r.ok ? [[r.slug, r.entry] as const] : [])));
  const kept = selected ? readIndex().filter((entry) => !selected.has(entry.slug)) : [];
  const order = new Map(all.map((s, index) => [s.slug, index]));
  const index = [...kept, ...fresh.values()].sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
  writeFileSync(join(PREVIEW, "index.json"), JSON.stringify(index));
  return {
    exported: results.flatMap((r) => (r.ok ? [{ slug: r.slug, id: r.id, inventory: r.inventory }] : [])),
    failed: results.flatMap((r) => (r.ok ? [] : [{ slug: r.slug, problems: r.problems }])),
  };
}
