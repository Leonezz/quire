import type { DisplayEquation, Image, InlineEquation, Media } from "../document";
import type { Image as ImageOp } from "../plan";
import { language, PlanWriter, ReaderCompileError } from "./writer";

export interface EnclosingControl {
  name: string;
  /** At most one image supplies the control's visible fallback. */
  fallbackImage: string | undefined;
}

const roleSize: Record<Image["role"], ImageOp["size"]> = {
  icon: "glyph-s", emoji: "inline-em", avatar: "avatar-s", logo: "logo-s", badge: "glyph-s",
  photo: "fit-column", illustration: "fit-column", diagram: "fit-column", keyframe: "fit-column",
  formula: "natural", decorative: "natural", unknown: "natural",
};

function px(value: number | undefined) {
  return value === undefined ? undefined : Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.round(value)));
}

function dimensions(w: PlanWriter, image: Image) {
  const size = roleSize[image.role];
  // A font-sized icon or a badge remains small even when the source is a 3x bitmap.
  if (size !== "natural" && size !== "fit-column") return { size };
  const variants = w.policy.resources.get(image.source)?.variants;
  // When multiple variants exist their intrinsic dimensions can differ. Only
  // the authored box is reliable before the host selects a variant.
  const variant = variants?.length === 1 ? variants[0] : undefined;
  const source = image.sourceBox;
  const density = variant?.density ?? 1;
  const ratio = variant?.widthPx && variant.heightPx ? variant.widthPx / variant.heightPx : undefined;
  const widthPx = px(source?.widthPx ?? (source?.heightPx && ratio ? source.heightPx * ratio :
    variant?.widthPx && variant.widthPx / density));
  const heightPx = px(source?.heightPx ?? (source?.widthPx && ratio ? source.widthPx / ratio :
    variant?.heightPx && variant.heightPx / density));
  const maxPx = px(image.sourceBox?.maxWidthPx ?? image.sourceBox?.widthPx);
  return {
    ...(maxPx === undefined ? { size } : { size: "bounded" as const, maxPx }),
    ...(widthPx ? { widthPx } : {}), ...(heightPx ? { heightPx } : {}),
    ...(variant?.density ? { density: variant.density } : {}),
  };
}

export function emitImage(w: PlanWriter, image: Image, control?: EnclosingControl) {
  const alt = w.copy(image.alt ?? image.title ?? "Image");
  const onError: ImageOp["onError"] = control
    ? control.fallbackImage === image.id ? { kind: "label", copy: control.name } : { kind: "omit" }
    : image.role === "decorative" ? { kind: "omit" }
    : { kind: "placeholder", copy: w.copy(image.alt || image.title || "Image unavailable") };
  return w.emit(image.id, {
    op: "image", asset: w.resource(image.source), alt, onError, fit: "contain",
    ...(image.title !== undefined ? { title: w.copy(image.title) } : {}),
    ...(onError.kind === "placeholder" ? { retry: true } : {}),
    ...dimensions(w, image),
  });
}

export function emitEquation(w: PlanWriter, eq: DisplayEquation | InlineEquation, control?: EnclosingControl) {
  const style = eq.block ? "math-block" : "math-inline";
  const children: string[] = [];
  const conflict = eq.agreement === "conflict";
  if (conflict || eq.agreement === "unverified") {
    const message = conflict ? "Conflicting formula representations" : "Unverified formula representations";
    w.warn(eq.id, conflict ? "FORM_CONFLICT" : "FORM_UNVERIFIED", message);
    children.push(w.box(undefined, "span", "warning", [w.text(message)]));
  }
  for (const [index, form] of eq.forms.entries()) {
    if (eq.agreement === "equivalent" && index > 0 && !w.policy.protected.has(form.id)) {
      w.decide(form.id, "suppressed", "equivalent-form");
      continue;
    }
    if (form.format === "image") {
      children.push(emitImage(w, {
        id: form.id, func: "image", source: form.source, role: "formula", alt: eq.alt ?? "Formula",
      }, control));
    } else if (form.format === "text") {
      children.push(w.box(form.id, "span", "plain", [w.field(form.id, form.value)]));
    } else {
      children.push(w.emit(form.id, {
        op: "surface", adapter: form.format, style, label: w.copy(eq.alt ?? "Formula"),
        asset: w.asset({ type: "literal", value: form.value }), failure: w.copy(form.value),
      }));
    }
  }
  if (eq.numberText !== undefined) {
    children.push(w.box(undefined, "span", "marker", [w.field(eq.id, eq.numberText)]));
  }
  return w.box(eq.id, eq.block ? "div" : "span", "normal", children, language(eq));
}

export function emitMedia(w: PlanWriter, media: Media, fallback: string[]) {
  const kind = w.policy.resources.get(media.source)?.kind;
  if (kind !== "audio" && kind !== "video") {
    throw new ReaderCompileError("INVALID_REFERENCE", "Missing media resource");
  }
  const surface = w.emit(media.id, {
    op: "surface", style: kind, adapter: kind, asset: w.resource(media.source),
    label: w.copy(media.name), failure: w.copy(media.name),
    ...(media.poster ? { poster: w.resource(media.poster) } : {}),
  });
  // Keep a transcript, captions, links or other authored alternatives reachable
  // even when the host cannot resolve or play the primary resource.
  if (!fallback.length && !media.lang && !media.dir) return surface;
  return w.box(undefined, "div", "normal", [surface, ...fallback], language(media));
}
