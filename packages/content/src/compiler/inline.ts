import type { Dest, Inline, Link, Span, XRef } from "../document";
import type { Box, Style } from "../plan";
import { hasVisibleCopy } from "../plan-validation";
import type { ReaderBinding } from "../projection";
import { walkContent } from "../semantic";
import { emitEquation, emitImage, type EnclosingControl } from "./media";
import { language, PlanWriter } from "./writer";

type Tag = readonly [Box["element"], Style];
const marks = {
  emph: ["em", "italic"], strong: ["strong", "bold"], strike: ["s", "strike"],
  sub: ["sub", "lowered"], super: ["sup", "raised"], highlight: ["mark", "highlight"],
} as const satisfies Record<string, Tag>;
const spans: Record<NonNullable<Span["meaning"]>, Tag> = {
  insert: ["ins", "normal"], delete: ["del", "strike"], keyboard: ["kbd", "key"],
  cite: ["cite", "normal"], quote: ["q", "normal"], abbreviation: ["abbr", "normal"],
  time: ["time", "normal"], term: ["dfn", "normal"], "bidi-isolate": ["bdi", "bidi"],
  "bidi-override": ["bdo", "bidi"], other: ["span", "normal"],
};

/** Plain labels for the outline and accessibility tree only. Never used as a selector. */
export function inlineLabel(nodes: readonly Inline[], inactive?: ReadonlySet<string>): string {
  return nodes.map((n): string => {
    if (inactive?.has(n.id)) return "";
    switch (n.func) {
      case "text": case "raw": return n.text;
      case "image": return n.alt ?? n.title ?? "Image";
      case "math.equation": return n.alt ?? n.numberText ?? "Formula";
      case "linebreak": return " ";
      case "link": return n.name;
      case "q.inline-ext": return inlineLabel(n.fallback, inactive);
      default: return inlineLabel(n.body, inactive);
    }
  }).join("");
}

export function destination(w: PlanWriter, node: string, dest: Dest): ReaderBinding | undefined {
  if (dest.kind === "node") return { type: "jump", target: w.target(dest.target) };
  if (dest.kind === "moment") return { type: "seek", media: dest.media, atMs: dest.atMs };
  if (dest.kind === "unresolved" && !dest.fallbackUrl) return undefined;
  return { type: "open", link: node, dest };
}

function referenceLabel(w: PlanWriter, ref: XRef) {
  const target = ref.dest.kind === "node" ? w.policy.nodes.get(ref.dest.target) : undefined;
  return inlineLabel(ref.body).trim() || ref.numberText?.trim() || target?.numberText?.trim() || "Reference";
}

function linkContent(node: Link | XRef) {
  let firstImage: string | undefined;
  let hasText = false;
  walkContent(node.body, (child) => {
    if (child.func === "image") firstImage ??= child.id;
    // Keep every leaf in the output, including spaces around linked images.
    // Only a visible label can replace the image fallback on failure.
    if (child.func === "text" || child.func === "raw") hasText ||= hasVisibleCopy(child.text);
    if (child.func === "math.equation") {
      const first = child.forms[0];
      if (first?.format === "image") firstImage ??= first.id;
      else hasText ||= hasVisibleCopy(first?.value);
    }
  });
  return { hasText, firstImage };
}

export function emitLink(w: PlanWriter, node: Link | XRef, inActions = false): string {
  const binding = destination(w, node.id, node.dest);
  const label = node.func === "link" ? node.name : referenceLabel(w, node);
  const name = w.copy(label);
  const { hasText, firstImage } = linkContent(node);
  const after = node.body.length > 0 && !hasText &&
    (!firstImage || (inActions && node.func === "link" && node.purpose !== "share"));
  const control: EnclosingControl = { name, fallbackImage: after || hasText ? undefined : firstImage };
  const children = node.body.length ? inlines(w, node.body, binding ? control : undefined) : [w.text(label)];
  if (!binding) {
    w.decide(node.id, "unavailable", "unresolved-link");
    w.warn(node.id, "UNRESOLVED_LINK", "The destination was not resolved.");
    if (node.body.length && !hasText) children.push(w.field(node.id, label));
    return w.box(node.id, "span", "unresolved", children, { name, ...language(node) });
  }
  const target = w.emit(node.id, {
    op: "control", as: binding.type === "seek" ? "button" : "anchor",
    style: binding.type === "seek" ? "time" : inActions ? "compact-link" : "link",
    name, nameDisplay: after ? "after" : "accessible", children, action: w.action(binding),
    ...(node.func === "link" && node.title !== undefined ? { title: w.copy(node.title) } : {}),
  });
  if (node.func === "ref" && node.kind === "footnote") {
    return w.box(undefined, "sup", "raised", [target], language(node));
  }
  return localize(w, node, target);
}

function localize(w: PlanWriter, node: Inline, op: string) {
  return node.lang || node.dir ? w.box(undefined, "span", "normal", [op], language(node)) : op;
}

export function inlines(w: PlanWriter, nodes: readonly Inline[], control?: EnclosingControl): string[] {
  return nodes.map((node) => {
    const { id } = node;
    switch (node.func) {
      case "text": return localize(w, node, w.text(node.text, id));
      case "linebreak": return w.emit(id, { op: "break", kind: "line" });
      case "link": case "ref": return emitLink(w, node);
      case "image": return localize(w, node, emitImage(w, node, control));
      case "math.equation": return emitEquation(w, node, control);
      case "raw":
        return w.box(undefined, "code", "code", [w.text(node.text, id)], language(node));
      case "q.span": {
        const [tag, style] = spans[node.meaning ?? "other"];
        return w.box(id, tag, style, inlines(w, node.body, control), {
          ...language(node),
          ...(tag === "time" && node.value ? { datetime: node.value } : {}),
          ...(tag === "abbr" && node.value ? { description: w.copy(node.value) } : {}),
        });
      }
      case "q.ruby": {
        const body = inlines(w, node.body, control);
        const rt = w.box(undefined, "rt", "pronunciation", inlines(w, node.reading, control));
        return w.box(id, "ruby", "ruby", [...body, rt], language(node));
      }
      case "q.inline-ext":
        w.decide(id, "fallback", "unsupported-inline-extension");
        w.warn(id, "EXTENSION_FALLBACK", "Showing the supplied alternative to an inline extension.");
        return w.box(id, "span", "normal", inlines(w, node.fallback, control), language(node));
      default: {
        const [tag, style] = marks[node.func];
        return w.box(id, tag, style, inlines(w, node.body, control), language(node));
      }
    }
  });
}
